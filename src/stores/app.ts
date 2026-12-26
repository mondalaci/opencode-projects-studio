import { ref } from "vue"
import type { Credentials } from "@/api/client"
import { desktopBridge, type StudioHandoff, type StudioHandoffResult } from "@/api/desktop"
import type { InstanceInfo } from "@/api/discovery"
import { isRootDirectory, sessionDirectory, type AssistantMessage, type ModelRef, type SessionInfo } from "@/api/types"
import { useChat } from "./chat"
import { useConnection } from "./connection"
import { draft, requestComposerFocus } from "./draft"
import { useFileViewer } from "./fileViewer"
import { useFiles } from "./files"
import { useHiddenProjects } from "./hiddenProjects"
import { usePrivateProjects } from "./privateProjects"
import { useSessionState } from "./sessionState"
import { useLive } from "./live"
import { showNotice } from "./notice"
import { titleMaterial } from "../../scripts/session-title-core.mjs"
import { useProjects, type ProjectEntry } from "./projects"
import { useRecentChats } from "./recentChats"
import { useServer } from "./server"
import { useSessions } from "./sessions"
import {
  clearPromptParams,
  readAutoSubmitParam,
  readQueryParam,
  readSessionParam,
  writeSessionParam,
} from "@/utils/url"

export function useApp() {
  const connection = useConnection()
  const server = useServer()
  const sessions = useSessions()
  const projects = useProjects()
  const recentChats = useRecentChats()
  const chat = useChat()
  const live = useLive()
  const files = useFiles()
  const fileViewer = useFileViewer()
  const sessionState = useSessionState()
  const hidden = useHiddenProjects()
  const privateProjects = usePrivateProjects()
  /** True while an on-demand title regeneration is in flight. */
  const retitling = ref(false)

  /** Load the conversation list and event stream for the current project. */
  async function loadScoped(client: NonNullable<typeof connection.client.value>) {
    await sessions.load(client, server.directory.value)
    // The header's cost badge is this project's whole spend; the list it was
    // just read from pages at fifty rows, so the total comes from the stats.
    // Asked for after the switch has settled rather than during it — the report
    // holds the server for the length of the project's history, and the
    // conversation being opened is still on its way over that same server.
    const directory = server.directory.value
    if (directory) projects.refreshCostSoon(client, directory)
    live.start(client, { onSessionMoved: followSessionMove })
  }

  async function connect(info: InstanceInfo, credentials?: Credentials) {
    live.stop()
    chat.reset()
    sessions.reset()
    projects.reset()
    recentChats.reset()
    server.reset()
    files.reset()
    fileViewer.close()
    sessionState.reset()
    hidden.reset()
    privateProjects.reset()

    const ok = await connection.connect(info, credentials)
    const client = connection.client.value
    if (!ok || !client) return false

    try {
      const origin = connection.connected.value?.origin ?? info.origin
      await server.load(client, origin, server.savedDirectory(origin))
      // The hidden list decides which rows the sidebar shows, and the private
      // list which conversations the cross-project views may show, so both are
      // read before anything picks a project to open.
      await Promise.all([hidden.load(), privateProjects.load()])

      // One conversation per project: fetch each project's newest conversation
      // so the sidebar can open on the most recent one by default. The
      // all-projects chat list is a single global request, so the two run
      // together.
      await Promise.all([projects.load(client), recentChats.load(client)])

      const target = projects.mostRecent.value?.directory ?? null
      // A refused switch loaded nothing, so the directory the app is on still has
      // to have its conversations and stream fetched.
      const switched = target && target !== server.directory.value ? await switchProject(target) : false
      if (!switched) await loadScoped(client)

      // One global stream keeps every project's conversation state (and the
      // attention rollup) current, not just the active project's.
      sessionState.start(client)

      await openInitialSession()
      await applyLinkParams()
      return true
    } catch (error) {
      live.stop()
      chat.reset()
      sessions.reset()
      projects.reset()
      recentChats.reset()
      server.reset()
      hidden.reset()
      connection.disconnect()
      connection.connectError.value = error instanceof Error ? error.message : String(error)
      return false
    }
  }

  function disconnect() {
    live.stop()
    chat.reset()
    sessions.reset()
    projects.reset()
    recentChats.reset()
    server.reset()
    files.reset()
    fileViewer.close()
    sessionState.reset()
    hidden.reset()
    privateProjects.reset()
    connection.disconnect()
  }

  async function selectSession(sessionID: string) {
    const client = connection.client.value
    if (!client) return
    sessions.currentID.value = sessionID
    writeSessionParam(sessionID, readSessionParam() === sessionID)
    const info = await client.getSession(sessionID, { directory: server.directory.value }).catch(() => null)
    if (info) {
      sessions.upsert(info)
      recentChats.merge(info)
      const directory = sessionDirectory(info)
      if (directory) projects.setLatest(directory, info)
    }
    // The conversation brings its own model to the picker: a choice made for
    // another conversation is not forced on this one. A model the server no
    // longer offers falls back to the default pinned in the picker.
    server.applySessionModel(info?.model)
    // After the info is in hand: publishing the view needs the conversation's
    // idle stamp, which only the fetched record carries. Marking it seen is a
    // claim about the user — that they are looking at it — so only make it when
    // the window actually has the focus. A restored window sitting on another
    // workspace is not looking at anything; the focus watcher in the state store
    // catches up when the user comes back.
    if (typeof document === "undefined" || (!document.hidden && document.hasFocus())) {
      sessionState.markSeen(sessionID)
    }
    await chat.open(client, sessionID, server.directory.value)
  }

  /** Open a session by id, switching project first if it lives elsewhere. */
  async function openSessionByID(sessionID: string) {
    const client = connection.client.value
    if (!client) return false
    const info = await client.getSession(sessionID).catch(() => null)
    if (!info) return false
    const directory = sessionDirectory(info)
    // A conversation that lives in the root placeholder is not openable: opening
    // it would make the app point at `/` and recreate the project.
    if (isRootDirectory(directory)) return false
    if (directory && directory !== server.directory.value && !(await switchProject(directory))) return false
    await selectSession(sessionID)
    return true
  }

  /**
   * Open a row of the all-projects chat list.
   *
   * The row already carries the conversation's project, so the switch needs no
   * lookup of its own — one `getSession` is saved on every click.
   */
  async function openChat(chat: SessionInfo): Promise<boolean> {
    const directory = sessionDirectory(chat)
    if (!directory) return openSessionByID(chat.id)
    if (directory !== server.directory.value && !(await switchProject(directory))) return false
    await selectSession(chat.id)
    // Choosing a conversation is the same intent as choosing its project: start
    // typing there.
    requestComposerFocus()
    return true
  }

  /**
   * The conversation shown when a project is opened: the session id in the URL
   * when it resolves, otherwise the project's newest conversation.
   */
  async function openInitialSession() {
    const id = readSessionParam()
    if (id && (await openSessionByID(id))) return
    const session = projects.latestFor(server.directory.value)
    if (session) await selectSession(session.id)
  }

  async function applyLinkParams() {
    const query = readQueryParam()
    if (query !== null) draft.value = query

    if (!readAutoSubmitParam()) return
    const text = draft.value.trim()
    clearPromptParams()
    if (!text) return
    await sendMessage(text)
    draft.value = ""
  }

  /**
   * Switch the active project (directory) and reload everything scoped to it.
   *
   * A project whose folder has been removed is refused before anything is torn
   * down. Its location cannot be resolved, so the requests that follow would fall
   * back to the server's own directory and strand the app on a project nobody
   * asked for; saying so and staying where the user was is the honest answer.
   *
   * Returns whether the switch happened.
   */
  async function switchProject(directory: string): Promise<boolean> {
    const client = connection.client.value
    if (!client) return false
    // The root is opencode's placeholder, not a project to point at.
    if (isRootDirectory(directory)) return false
    if (server.directory.value === directory) return true
    if (await server.locationMissing(client, directory)) {
      projects.markMissing(directory)
      showNotice(`${directory} no longer exists — its past conversations stay listed, but nothing new can run there.`)
      return false
    }
    projects.clearMissing(directory)
    live.stop()
    chat.reset()
    sessions.reset()
    fileViewer.close()
    server.setDirectory(directory)
    await server.load(client, connection.connected.value?.origin ?? "", directory)
    // Nothing of this project's is open yet, so the picker falls back to the
    // default pinned in the picker; opening one of its conversations seeds its
    // own model.
    server.applySessionModel(null)
    await loadScoped(client)
    // The opened project's block is discovered here rather than by sweeping
    // every project at connect, which would boot every project's MCP fleet.
    await sessionState.reconcileProject(directory)
    return true
  }

  /**
   * Adopt the project a conversation has been moved into.
   *
   * The message is published while the conversation may be running in front of
   * the reader, so unlike a project switch this must not tear the conversation
   * down: the messages already on screen stay, and only what is scoped to the
   * project — the header, the project list, the catalogs and the source-control
   * panel — is re-read for the new directory.
   */
  async function followSessionMove(sessionID: string, directory: string) {
    const client = connection.client.value
    if (!client) return
    if (isRootDirectory(directory)) return
    if (server.directory.value === directory) return
    if (await server.locationMissing(client, directory)) {
      projects.markMissing(directory)
      showNotice(`${directory} no longer exists — its past conversations stay listed, but nothing new can run there.`)
      return
    }
    projects.clearMissing(directory)
    server.setDirectory(directory)
    await server.load(client, connection.connected.value?.origin ?? "", directory)
    await sessions.load(client, directory)
    void projects.refreshCost(client, directory)
    // The list read above carries the moved conversation; fold that full row
    // into the sidebar since the event itself only names the new location.
    const info = sessions.sessions.value.find((session) => session.id === sessionID)
    if (info) {
      recentChats.merge(info)
      projects.setLatest(directory, info)
    }
    // The new project's pending permission/question lists scope its blocked dot.
    await sessionState.reconcileProject(directory)
  }

  /** The pictures a handoff carries, as the composer's own file parts. */
  function handoffFiles(request: StudioHandoff): FilePartInput[] {
    return (request.files ?? []).map((file) => ({
      type: "file" as const,
      mime: file.mime,
      url: file.dataUrl,
      filename: file.name,
      mention: file.mention,
    }))
  }

  /**
   * Open a conversation handed in from outside the window — x11launch's Enter,
   * arriving through the loopback endpoint.
   *
   * The project comes with the request rather than from whatever was on screen,
   * so the prompt lands where the caller said. A new conversation is created for
   * it even when the same project is already open: the request is "start this",
   * not "add it to the one I was reading".
   *
   * Only this path takes the screen. A `background` request — the launcher's
   * Ctrl+Enter — starts the same conversation but leaves the studio where it is;
   * see `startHandoffInBackground`.
   */
  async function openHandoff(request: StudioHandoff): Promise<StudioHandoffResult> {
    const client = connection.client.value
    if (!client) return { error: "Not connected to a server." }
    if (request.background) return startHandoffInBackground(client, request)
    // A project whose folder is gone is refused — and explained — by the switch.
    if (!(await switchProject(request.directory))) {
      return { error: `Could not open ${request.directory}.` }
    }
    // The launcher's model tag decides what the conversation starts on; a tag
    // naming a model this catalogue no longer offers is dropped by the resolve,
    // and the conversation then starts on the app's default.
    const session = await newChat(server.resolveModel(request.model) ?? server.defaultModel.value, request.title)
    if (!session) {
      showNotice("A new conversation could not be started there, so the handed-off prompt was dropped.")
      return { error: `A new conversation could not be started in ${request.directory}.` }
    }
    const text = request.query
    const files = handoffFiles(request)
    if (text || files.length) {
      try {
        await sendMessage(text, files)
      } catch (cause) {
        return { sessionID: session.id, error: cause instanceof Error ? cause.message : String(cause) }
      }
    }
    return { sessionID: session.id }
  }

  /**
   * Start a handed-off conversation without moving the studio off what it shows.
   *
   * This is the launcher's Ctrl+Enter: "start this, do not switch". The
   * conversation is created in the project the request names and the prompt is
   * sent on it, but the open project, the conversation on screen and the
   * composer all stay as they were. The new chat turns up in the sidebar, and
   * the attention policy reports its result like any other conversation's.
   *
   * The shortcut decides this, not whether the window happens to hold the focus:
   * a jump when the studio is behind another app is just as unwelcome, only
   * harder to see.
   */
  async function startHandoffInBackground(
    client: NonNullable<typeof connection.client.value>,
    request: StudioHandoff,
  ): Promise<StudioHandoffResult> {
    const directory = request.directory
    // An archived project's folder is gone, so there is nowhere to run it.
    if (projects.isArchived(directory)) {
      showNotice(`${directory} is archived — its folder no longer exists, so the handed-off prompt was dropped.`)
      return { error: `${directory} is archived — its folder no longer exists.` }
    }
    if (await server.locationMissing(client, directory)) {
      projects.markMissing(directory)
      showNotice(`${directory} no longer exists — its past conversations stay listed, but nothing new can run there.`)
      return { error: `${directory} no longer exists.` }
    }
    projects.clearMissing(directory)

    // The tagged model wins over the app's default, as it does when the
    // handoff takes the screen; an unusable tag leaves the default in place.
    const model = server.resolveModel(request.model) ?? server.defaultModel.value
    let session: SessionInfo | null
    try {
      session = await client.createSession(
        {
          ...(request.title ? { title: request.title } : {}),
          agent: server.agent,
          model: model ?? undefined,
          location: { directory },
        },
        { directory },
      )
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause)
      showNotice(`A new conversation could not be started in ${directory}: ${error}`)
      return { error }
    }
    if (!session) {
      showNotice(`A new conversation could not be started in ${directory}, so the handed-off prompt was dropped.`)
      return { error: `A new conversation could not be started in ${directory}.` }
    }

    // The all-projects list also takes the row from its `session.created` event,
    // but the record is in hand, so it need not wait for one. The open project's
    // conversation list is the only other place it belongs: a foreign row there
    // would be an orphan, so that one is left to its own load.
    recentChats.merge(session)
    projects.setLatest(directory, session)
    if (directory === server.directory.value) sessions.upsert(session)

    const files = handoffFiles(request)
    if (request.query || files.length) {
      try {
        await chat.deliver(
          client,
          session.id,
          { text: request.query, files, model, agent: server.agent },
          directory,
        )
      } catch (cause) {
        const error = cause instanceof Error ? cause.message : String(cause)
        showNotice(`The handed-off prompt could not be sent: ${error}`)
        return { sessionID: session.id, error }
      }
    }
    return { sessionID: session.id }
  }

  async function openProject(directory: string): Promise<boolean> {
    const client = connection.client.value
    if (!client) return false
    // A refused switch leaves the current project — and its conversation — alone.
    if (server.directory.value !== directory && !(await switchProject(directory))) return false
    // Only open a conversation that already exists. A project with none stays
    // empty until the first prompt creates its conversation, so simply opening
    // (or re-opening) a project never litters it with empty Untitled chats.
    const session = projects.latestFor(directory)
    if (session) await selectSession(session.id)
    requestComposerFocus()
    return true
  }

  /**
   * Move to the next (`+1`, older) or previous (`-1`, newer) conversation in the
   * all-projects list, wrapping around at either end.
   *
   * The order is the one the top half of the sidebar shows — newest first across
   * every project — so `+1` walks down toward the older conversations and `-1`
   * up toward the newer ones. It behaves like clicking the row: the conversation
   * opens, its project comes with it, and the composer takes focus.
   */
  async function cycleChat(delta: 1 | -1) {
    const list = recentChats.chats.value
    if (!list.length) return
    const index = list.findIndex((chat) => chat.id === sessions.currentID.value)
    // With nothing open (or a conversation that has aged out of the list) the
    // first press opens the newest, so a press never lands back where it started.
    if (index === -1) {
      await openChat(list[0])
      return
    }
    const target = list[(index + delta + list.length) % list.length]
    // A single conversation wraps onto itself; reopening it would only reset focus.
    if (target.id === sessions.currentID.value) return
    await openChat(target)
  }

  /**
   * Move to the next (`+1`, older) or previous (`-1`, newer) conversation in the
   * open project, wrapping around at either end. The order is the sidebar's —
   * newest first — so `-1` walks up toward the newest conversation and `+1`
   * walks down toward the oldest. It behaves like clicking a conversation row:
   * the conversation opens and the composer takes focus.
   */
  async function cycleSession(delta: 1 | -1) {
    const list = sessions.sorted.value
    if (!list.length) return
    const index = list.findIndex((item) => item.id === sessions.currentID.value)
    // With nothing open (or a stale id) the first press opens the newest, so a
    // press never lands back where it started.
    if (index === -1) {
      await selectSession(list[0].id)
      requestComposerFocus()
      return
    }
    const target = list[(index + delta + list.length) % list.length]
    // A single conversation wraps onto itself; reopening it would only reset focus.
    if (target.id === sessions.currentID.value) return
    await selectSession(target.id)
    requestComposerFocus()
  }

  /**
   * Move the app off a project it is about to stop showing.
   *
   * Any request scoped to a directory makes the server resolve — and so create —
   * that project, so the app must not keep pointing at one that has just been
   * deleted. Switching to the next visible project first, or to nothing at all,
   * is what keeps the row from coming straight back.
   */
  async function leaveProject(directory: string) {
    if (server.directory.value !== directory) return
    live.stop()
    chat.reset()
    sessions.reset()
    fileViewer.close()
    // Only a project that can actually be opened will take the app off this one,
    // and one that refuses must not leave the app on the row being removed.
    const next = projects.entries.value.find((entry) => entry.directory !== directory && !entry.archived)
    if (!next || !(await openProject(next.directory))) server.clearProject()
  }

  /** Keep a project out of the sidebar, moving off it when it is the open one. */
  async function hideProject(entry: ProjectEntry) {
    const result = await hidden.hide(entry.directory)
    if (result.ok) await leaveProject(entry.directory)
    return result
  }

  /** Show a hidden project in the sidebar again. */
  function unhideProject(directory: string) {
    return hidden.unhide(directory)
  }

  /**
   * Keep a project's conversations out of cross-project search and lists.
   *
   * Nothing moves off the project: marking it private is about where its
   * conversations may be found, not about making the project itself go away.
   */
  function markProjectPrivate(directory: string) {
    return privateProjects.mark(directory)
  }

  /** Let a private project's conversations be found from anywhere again. */
  function unmarkProjectPrivate(directory: string) {
    return privateProjects.unmark(directory)
  }

  /**
   * Delete a project and everything it owns.
   *
   * opencode has no endpoint for this, so the desktop app removes the row from
   * its own database (see electron/opencode-db.cjs). The project is left before
   * the delete, because a request scoped to its directory would recreate it.
   */
  async function deleteProject(entry: ProjectEntry) {
    const bridge = desktopBridge()
    if (!bridge?.opencode) return { ok: false, error: "Deleting a project needs the desktop app." }

    await leaveProject(entry.directory)
    const result = await bridge.opencode.deleteProject(entry.project.id)
    if (!result.ok) return result

    // If the deleted project was the remembered one, forget it, so a restart
    // does not resolve — and so recreate — the directory it named.
    if (server.savedDirectory(connection.connected.value?.origin ?? "") === entry.directory) {
      server.clearSavedDirectory()
    }
    server.removeProject(entry.directory)
    projects.forgetProject(entry.directory)
    recentChats.forgetProject(entry.directory)
    return result
  }

  /**
   * Add a project directory to the sidebar.
   *
   * opencode has no "add project" call: a directory becomes a project the moment
   * a request is scoped to it, so resolving the picked directory registers it on
   * the server. `GET /api/location` is the cheapest such request and answers with
   * the project's canonical path — the key the sidebar lists rows under — which
   * the app then opens like any other row.
   *
   * The desktop app asks the OS for the folder; in a browser the absolute path is
   * typed by hand, since a page cannot open a native folder picker.
   */
  async function addProject(): Promise<{ ok: boolean; error?: string }> {
    const client = connection.client.value
    if (!client) return { ok: false, error: "Not connected to a server." }

    const picker = desktopBridge()?.dialog
    let directory: string | null = null
    if (picker) {
      directory = await picker.pickDirectory({ title: "Add project", buttonLabel: "Add project" })
    } else if (typeof window !== "undefined") {
      directory = window.prompt("Absolute path of the project directory:")?.trim() || null
    }
    // Cancelled (or nothing typed): not an error, and nothing to say.
    if (!directory) return { ok: false }

    const location = await client.location({ directory }).catch(() => null)
    if (!location) return { ok: false, error: `opencode could not open ${directory}.` }
    const canonical = location.project?.canonical || location.directory

    // Opening the project reloads the server's project list, so the new row
    // appears, and creates its first conversation when it has none.
    await openProject(canonical)
    return { ok: true }
  }

  /**
   * A new conversation in the open project.
   *
   * The model is the app's default unless the caller names one — the launcher's
   * model tag does, through `openHandoff`. Selecting the conversation publishes
   * its own model to the picker, so the prompt that follows runs on it.
   */
  async function newChat(model: ModelRef | null = server.defaultModel.value, title?: string) {
    const client = connection.client.value
    if (!client) return null
    // An archived project's folder is gone, so there is nowhere to run a new
    // conversation. Its past conversations stay readable.
    if (projects.isArchived(server.directory.value)) return null
    const session = await sessions.create(
      client,
      { ...(title ? { title } : {}), agent: server.agent, model: model ?? undefined },
      server.directory.value,
    )
    if (server.directory.value) {
      projects.setLatest(server.directory.value, session)
      recentChats.merge(session)
    }
    await selectSession(session.id)
    requestComposerFocus()
    return session
  }

  type FilePartInput = {
    type: "file"
    mime: string
    url: string
    filename?: string
    /** Where the file sits in the text, for a composer that places it inline. */
    mention?: { start: number; end: number; text: string }
  }

  async function sendMessage(text: string, files: FilePartInput[] = []) {
    const client = connection.client.value
    if (!client) return
    // The text is kept verbatim: a file's mention is an offset into it, and
    // trimming would slide every picture out from between its words.
    const content = text.trim() ? text : ""
    if (!content && files.length === 0) return
    let sessionID = sessions.currentID.value
    if (!sessionID) {
      const session = await newChat()
      if (!session) return
      sessionID = session.id
    }
    await chat.send(
      client,
      sessionID,
      {
        text: content,
        files: files.map((file) => ({ mime: file.mime, url: file.url, filename: file.filename, mention: file.mention })),
        model: server.selectedModel.value,
        agent: server.agent,
      },
      server.directory.value,
    )
  }

  async function abort() {
    const client = connection.client.value
    const sessionID = sessions.currentID.value
    if (!client || !sessionID) return
    await chat.abort(client, sessionID, server.directory.value)
  }

  /**
   * The prompt a "Continue" sends after an output-limit stop. It is deliberately
   * explicit about not repeating the earlier text: the model sees its own cut-off
   * reply in the history and would otherwise begin again from the top.
   */
  const CONTINUE_PROMPT = "Continue from where you stopped. Do not repeat what you already wrote."

  /**
   * Carry on a reply the model was cut off on. A new turn is the only way to get
   * the rest of the text, so it goes through the same `chat.send` the composer
   * uses — but on the model and agent that produced the truncated message, not
   * whatever the picker holds now, so the continuation matches the reply it is
   * continuing.
   */
  async function continueReply(message: AssistantMessage) {
    const client = connection.client.value
    const sessionID = sessions.currentID.value
    if (!client || !sessionID) return
    await chat.send(
      client,
      sessionID,
      {
        text: CONTINUE_PROMPT,
        model: message.model,
        agent: message.agent,
      },
      server.directory.value,
    )
  }

  /**
   * The nudge the stop shortcut sends on an idle conversation.
   *
   * Short on purpose: this one is the reader's "keep going" typed as a single
   * word, not the longer prompt a reply cut off at the output limit needs —
   * that one has to forbid repeating itself, while this one only has to ask for
   * more.
   */
  const NUDGE_PROMPT = "Continue"

  /**
   * Carry the conversation onward when nothing is running.
   *
   * The stop shortcut does double duty: `Alt+X` interrupts a turn, and pressed
   * again on an idle conversation with an empty composer it asks for more
   * instead of doing nothing. The nudge goes through the composer's own send
   * path, so it runs on the model and agent the picker holds, exactly as if the
   * reader had typed the word.
   *
   * Returns whether it sent anything. An empty conversation has nothing to
   * nudge — and must not be given a first prompt behind the reader's back — and
   * one with a prompt already in flight must not be given a second.
   */
  async function continueTurn(): Promise<boolean> {
    if (chat.sending.value || chat.isBusy.value || chat.awaitingUser.value) return false
    if (chat.messages.value.length === 0) return false
    await sendMessage(NUDGE_PROMPT)
    return true
  }

  /**
   * Hand a slash command to the server.
   *
   * A command belongs to a conversation, so an empty pane gets one first —
   * exactly as `sendMessage` does — and the command then expands into the
   * prompt that opens it.
   */
  async function runCommand(name: string, text: string, files: FilePartInput[] = []) {
    const client = connection.client.value
    if (!client) return
    let sessionID = sessions.currentID.value
    if (!sessionID) {
      const session = await newChat()
      if (!session) return
      sessionID = session.id
    }
    await chat.runCommand(client, sessionID, { name, text, files }, server.directory.value)
  }

  /** Compact the open conversation, as the TUI's `/compact` does. */
  async function compact() {
    const client = connection.client.value
    const sessionID = sessions.currentID.value
    if (!client || !sessionID) return
    await chat.compact(client, sessionID, server.directory.value)
  }

  /**
   * Write the picker's current model onto the open conversation, if there is one.
   *
   * The server records a conversation's model on the conversation, so a choice
   * made while it is open belongs to it and survives switching away and back.
   * It is best effort: the next prompt sends the same model again anyway.
   */
  async function pushSessionModel() {
    const client = connection.client.value
    const sessionID = sessions.currentID.value
    const model = server.selectedModel.value
    if (!client || !sessionID || !model) return
    await client.setModel(sessionID, model, { directory: server.directory.value }).catch(() => {
      /* the next prompt carries it */
    })
  }

  /**
   * Choose the model for the open conversation.
   *
   * This changes only this conversation: a model picked while reading is not
   * written as the default for new conversations. That default is the one
   * pinned in the model picker's menu, so it moves when the user says so rather
   * than every time a conversation's model is changed.
   */
  async function setModel(model: ModelRef) {
    server.setModel(model)
    await pushSessionModel()
  }

  /** The same, for the effort (variant) of the model the conversation is on. */
  async function setVariant(variant: string) {
    server.setVariant(variant)
    await pushSessionModel()
  }

  /** Permanently delete a conversation. */
  async function deleteSession(sessionID: string, directory?: string) {
    const client = connection.client.value
    if (!client) return false
    const target = directory ?? server.directory.value
    await client.deleteSession(sessionID, { directory: target })
    sessions.forget(sessionID)
    recentChats.forget(sessionID)
    // Deleting the open conversation leaves no model to show, so the picker
    // falls back to the default pinned in the picker for the next one.
    if (!sessions.currentID.value) server.applySessionModel(null)
    projects.forgetChat(sessionID)
    if (target) await projects.refreshOne(client, target)
    return true
  }

  async function renameSession(sessionID: string, title: string, directory?: string) {
    const client = connection.client.value
    if (!client) return
    const target = directory ?? server.directory.value
    const info = await client.updateSession(sessionID, { title }, { directory: target })
    if (!info) return
    if (target === server.directory.value) sessions.upsert(info)
    recentChats.merge(info)
    const owner = sessionDirectory(info) ?? target
    if (owner) projects.setLatest(owner, info)
  }

  /**
   * Ask the title model for a fresh subject for a conversation and write it
   * back through the normal rename path. Works for the open conversation or a
   * sidebar row when a session id and directory are supplied.
   */
  async function regenerateTitle(
    sessionID: string | null = sessions.currentID.value,
    directory?: string | null,
  ): Promise<boolean> {
    const client = connection.client.value
    if (!client || !sessionID) return false
    if (retitling.value) return false
    const titles = desktopBridge()?.titles
    if (!titles) {
      showNotice("Regenerating a title needs the desktop app, where the provider credential lives.")
      return false
    }
    const target = directory ?? server.directory.value
    retitling.value = true
    try {
      const info = await client.getSession(sessionID, { directory: target }).catch(() => null)
      const currentTitle = (
        info?.title ??
        sessions.sessions.value.find((item) => item.id === sessionID)?.title ??
        ""
      ).trim()
      const messages =
        chat.currentSessionID.value === sessionID
          ? chat.messages.value
          : await client.allMessages(sessionID, { directory: target }).catch(() => [])
      const material = titleMaterial(messages)
      if (!material.transcript.trim() && !material.firstPrompt.trim()) {
        showNotice("There is not enough conversation to title yet.")
        return false
      }
      const result = await titles.generate({
        currentTitle,
        firstPrompt: material.firstPrompt,
        transcript: material.transcript,
      })
      if (!result?.ok || !result.title) {
        showNotice(`Could not regenerate title: ${result?.error ?? "the title model returned nothing"}`)
        return false
      }
      if (result.title !== currentTitle) {
        await renameSession(sessionID, result.title, target)
      }
      return true
    } catch (error) {
      showNotice(`Could not regenerate title: ${error instanceof Error ? error.message : String(error)}`)
      return false
    } finally {
      retitling.value = false
    }
  }

  async function replyPermission(sessionID: string, requestID: string, reply: "once" | "always" | "reject") {
    const client = connection.client.value
    if (!client) return
    await chat.replyPermission(client, sessionID, requestID, reply, server.directory.value)
  }

  async function replyForm(sessionID: string, formID: string, answer: Record<string, unknown>) {
    const client = connection.client.value
    if (!client) return
    await chat.replyForm(client, sessionID, formID, answer, server.directory.value)
  }

  return {
    connection,
    server,
    sessions,
    projects,
    recentChats,
    hidden,
    privateProjects,
    sessionState,
    chat,
    live,
    connect,
    disconnect,
    selectSession,
    switchProject,
    openProject,
    cycleChat,
    cycleSession,
    hideProject,
    unhideProject,
    markProjectPrivate,
    unmarkProjectPrivate,
    deleteProject,
    addProject,
    openSessionByID,
    openChat,
    openInitialSession,
    openHandoff,
    newChat,
    sendMessage,
    runCommand,
    compact,
    setModel,
    setVariant,
    abort,
    continueReply,
    continueTurn,
    deleteSession,
    renameSession,
    retitling,
    regenerateTitle,
    replyPermission,
    replyForm,
  }
}

export type AppStore = ReturnType<typeof useApp>
