# OpenCode Projects Studio

A desktop studio for **opencode** projects, built as an **Electron** app on top of
the [opencode-web-chat](https://github.com/mondalaci/opencode-web-chat) UI
(Vue 3, Vite, TypeScript, Reka UI).

> Not built by the OpenCode team and not affiliated with them in any way. The
> name follows OpenCode's own convention for projects that build on it
> (`opencode-*`); the app is an independent client for the opencode server.

It keeps the whole chat experience — streaming Markdown (with typeset LaTeX
formulas), reasoning blocks, tool calls, permissions and questions — and
reorganises it around projects instead of conversations:

- **Chats sidebar** — split in two. The top half lists the newest conversations
  of *every* project, newest first, each row naming the project it belongs to above
  the chat's own subject as an uppercase tracked eyebrow in the accent colour, so
  the project reads as the row's label rather than as a second subject, with the
  state dot centred on the two lines and the
  relative time staying readable while the pointer is on the row (the actions
  button steps in beside it rather than over it); it is one bounded request from
  the start, not a pass over each project's history. A conversation that becomes
  fresher while the list is on screen — a turn starting or ending, an answered
  block — moves to the top with its neighbours: the rows travel to their new
  places instead of snapping, so the reorder is something the eye can follow.
  That holds for one older than the newest 50 the list holds, too: replying to it
  reads its record and puts it back at the top, where an aged-out row has no
  place to move from.
  The bottom half lists only the open project's own conversations (the newest 50),
  under that project's name, below a hairline border that separates the two
  halves. Its header names the project in the same uppercase tracked accent
  eyebrow the all-projects rows wear, but the rows stay one line and carry only
  the subject — naming the same project on every row would just repeat the header
  down the list. A subagent's session is no separate conversation to hunt for: it
  is drawn under the conversation that spawned it, one column in and hung from a
  hairline, in the order the agents were started, and a chevron on the parent
  folds them away again. That chevron column only exists when the project has
  such sessions, so a project whose turns never spawn an agent keeps the flat
  list it always had. Beside the name sits the project's all-time spend, read
  from the server's usage statistics rather than summed from the listed rows,
  which page at fifty and would cap the total. That report walks the project's
  whole history to answer it and the server serves nothing else meanwhile, so it
  is asked for once the switch has settled rather than during it, and at most
  once a half minute: the figure can trail a turn by that much, which a total is
  worth. The divider between them drags to give either half more room
  (double-click evens them out, or focus it and use the arrows), and the share is
  remembered. The open project is chosen from the **project switcher** at the top
  of the bottom half (`Ctrl`+`R`, or `Alt`+`P`), which searches projects as it is
  typed and also holds **Add project**; its `⋯` menu on the bottom half's header
  hides or deletes it (behind a confirmation), and a **Hidden** section folds away
  under the split to bring one back. Every conversation's own `⋯` menu renames it
  or deletes it for good, also behind a confirmation.
- **Diff panel** — a permanent right-hand panel listing the uncommitted changes of
  the active project's repository as a flat list of file paths, with the count
  beside the title and the staged ones under their own heading. A project folder
  that is not itself a repository but holds checkouts is listed per repository
  instead, each repository's files under its name. It re-scans the
  working tree on a timer, so there is nothing to refresh by hand; the file names
  keep their two-tone scheme (a dimmer directory leading to a bright file name)
  and the status lives in the letter beside them. Its left edge is the divider
  the chats sidebar has on its right — one make of separator either side of the
  conversation: drag it, double-click it to return that panel to its default
  width, or focus it and use the arrows; the width is remembered.
- **Diffs** — clicking a file in that panel opens it in the editor area: the
  whole file on both sides, split or unified, with line numbers, syntax
  highlighting, `+n −m` statistics, a change map down the right edge and change
  bars in the gutter. Clicking an image in a conversation enlarges it to the
  window, fitted; the `1:1` button (or `1`) shows one image pixel per screen
  pixel — the display's own scaling is divided out —
  where a click on the image no longer closes the overlay and dragging pans it.
  Clicking the ground around it, or Escape, returns to the conversation.
- **Pictures in a reply** — a reply may point at a picture by path,
  `![caption](~/.local/share/opencode/artifacts/…/figure.png)` or an absolute
  one, and the conversation draws it where the sentence puts it instead of only
  inside the tool call that produced it. The file usually lives outside the
  project, so the desktop app reads it and hands the page a data URL; the tilde
  and `file://` are understood. Clicking it opens the lightbox like any other
  picture.
- **Conversation state dots** — every listed conversation carries a dot: red
  blocked, amber working, green done and not yet opened, grey idle. A project's
  own state is the most actionable of its conversations. In the all-projects half
  a conversation that waits for a human tints its whole row with the state's
  colour — green for an unread finish, red for a blocked turn — so it is visible
  without reading the dots; working and idle keep the list background. The tint is
  a wash rather than a solid fill, so the text stays in the theme's own ink and one
  blocked row does not drown the list around it. A fill that has just ended (the
  conversation was opened, or its block was answered and the turn stopped) does
  not blink out: it shrinks away to the right over six seconds. A conversation
  that goes straight back to work drops the tint at once and shows its pulsing
  amber dot instead, so a red or green sweep never plays over a running turn.
- **The open conversation** — in either half of the sidebar, the conversation on
  screen is the only row with a ring around it. A filled row would have to fight
  the red and green state tints for the same ground, so the ring sits on top of
  the tint instead: a row that is both open and waiting for a human shows both
  things at once. The ring is drawn in the theme's strongest ink, so it outranks
  the tints in contrast without spending the accent colour.
- **Compact view** — an application-wide switch in the conversation's header
  between the full transcript and the text alone: a turn's reasoning blocks and
  tool calls fold behind one line naming what they hold — all but the step the
  turn has not written over yet — and the prompts and answers read as one piece.
  The line opens the turn again, in the order it happened.
- **Attention and tray** — the app decides when to interrupt you: a chime,
  and a desktop notification when the window is not in front. A bell in the top
  bar mutes them and can play the chime once; clicking a notification opens the
  conversation it named. A tray icon carries the app's plain mark with a
  Show/Hide Studio action and Quit, so a window hidden by the shortcut stays one
  click away.
- **Launcher handoff** — a local caller can start a conversation without
  touching the app: a `POST /handoff` to the loopback endpoint (on `45998`)
  brings the window forward, switches to that
  project and opens a new conversation with the prompt already sent. The older
  `?directory=…&query=…` form carries text; a JSON body
  (`{directory, text, title?, files:[{mime, name, dataUrl, mention}], model?, background?}`)
  also carries pictures, each anchored into the text by its mention, so a
  launcher can hand over a prompt with images between its words. `title` names
  the new conversation. `model` names what the conversation runs on, as
  `{providerID, id, variant?}`, where `variant` is the reasoning effort that
  model offers; left out, it starts on the app's default model, and a model this
  catalogue no longer offers is dropped in favour of that default (as is a
  variant the model does not still offer). `background: true` (or
  `?background=1`) delivers the same prompt without raising the window or
  moving the studio: the new conversation starts and turns up in the sidebar,
  while the project and conversation on screen stay put. That is what
  x11launch's Ctrl+Enter uses; its Enter takes the screen. The reply `202`
  means the request was taken — its JSON carries the new `sessionID` once the
  conversation exists — not that the turn has finished; a failed creation
  answers with an error instead.
- **Handoff from the command line** — `studio-handoff --to DIR --title TITLE
  --prompt-file prompt.md` wraps the loopback endpoint: it prints the new
  session id (or `--json` for the full result), accepts `--background`, `--model
  provider/id[#variant]` and `--endpoint URL`, and when Studio is not running it
  falls back to creating the session and queueing the prompt through the
  OpenCode API, so the conversation is waiting when Studio opens next. The
  script lives at `scripts/handoff.mjs` and is linked as `studio-handoff`.
- **Offering its models** — the same endpoint answers `GET /models` with the
  models starred in the picker (each with the catalogue's name, its provider's
  and the `variants` effort levels it offers), plus the model a new conversation
  starts on in the same shape. The starred list is kept in the window's
  `localStorage`, so the window publishes it whenever it changes and the
  endpoint only holds the newest copy; before the first push it answers with an
  empty list. A launcher uses this to offer model and effort tags, then names
  the chosen model — and effort, as `model.variant` — in the handoff.
- **Jumping to a conversation** — the Cinnamon panel's agent tiles open their
  conversation here: a `GET /focus?session=<id>` to the same endpoint raises the
  window and opens that conversation, the path a notification click takes. When
  no window is running, the panel starts the app with `KPS_OPEN_SESSION=<id>` in
  its environment and the id is added to the URL as `?session=<id>` for the
  first load.
- **Conversation titles** — the sparkle button beside the open conversation's
  subject (`Alt`+`G`), the `/retitle` command and the row's `⋯` menu ask the
  title model (`openrouter/deepseek/deepseek-v4.1-flash` by default, using
  opencode's stored OpenRouter credential) for a fresh subject from the
  conversation's transcript and write it back through the normal rename route.
  An opencode plugin (`~/.config/opencode/plugin/retitle.ts`) makes the title
  model judge each initial auto-title once; only weak initial titles — ones
  from continuation or fragment prompts, or naming one incidental detail — are
  regenerated later after enough substantive turns. A manual rename always wins
  and is never overwritten. Optional overrides for the title model live in
  `~/.config/opencode/retitle.json` (`model`, `apiKey`, `url`, `timeoutMs`).
- **Email approval** — an agent about to send email calls its `send_email`
  tool instead of Gmail's direct send. The tool opens an editable approval card
  in the originating conversation — From (`laci@monda.hu`), To, Cc, Bcc,
  Subject, Body, and optional attachment paths — with **Approve & Send** and
  **Reject** buttons. Nothing leaves the machine until the card is approved, the
  approved field values are authoritative, and the pending/sent/rejected
  outcome stays in the conversation across reloads. See
  [Email approval](#email-approval).

Chat and diffs share the centre pane: opening a diff replaces the conversation
until you go back (the `←` button or `Esc`).

## Screenshots

Chats sidebar, chat, and the source-control panel for the active project:

![Studio](docs/screenshots/studio.png)

Clicking a changed file opens its diff in the centre pane:

![Diff](docs/screenshots/diff.png)

## Getting started

```bash
npm install
```

Development, with the Vite dev server and Electron launched together (hot reload
in the renderer):

```bash
npm run app:dev
```

Production build, then run the packaged-style app from `dist/`:

```bash
npm run build
npm run app
```

`npm run app:build` does both in one step.

An opencode server must be running for the app to connect:

```bash
opencode serve --service --port 4097
```

The app targets the opencode **v2** HTTP API (`/api/*`). That server always
requires HTTP Basic authentication; the password lives in the server's
`service.json` (its default username is `opencode`). On first launch the app scans
local ports and shows the instance picker — `4097` first, then the legacy
`4096` — asking for the password. After that the last server is restored
automatically.

Other scripts: `npm run dev` (Vite only, for UI work in a browser),
`npm run typecheck`, `npm test` (Node tests for the email-approval contract,
MIME builder and mocked Gmail send), `npm run preview`.

## Configuration

An optional runtime config is fetched from the app root as
`/opencode-projects-studio.json`. The real file is gitignored; copy the committed
template to create one:

```bash
cp public/opencode-projects-studio.example.json public/opencode-projects-studio.json
```

```json
{
  "hideProjects": ["chats", "vocab"],
  "privateProjects": ["private-chats"],
  "toggleWindowShortcut": "CommandOrControl+Shift+Space"
}
```

`hideProjects` lists projects to keep out of the sidebar. `privateProjects` is
the stronger claim: those projects' conversations are left out of conversation
search and of the app's cross-project lists, so they are found only from the
project itself. Both are pattern lists, and each entry matches either a
project's folder name (when it has no `/`) or its absolute canonical directory
(when it does); `*` matches any run of characters except `/`, and `**` matches
any run including `/`. Hidden and private projects still exist on the server —
the lists only change what this app shows — and matching is case-sensitive.

The tray icon carries the same **Show Studio** / **Hide Studio** action (its
menu on Linux, a click where the platform delivers click events), plus **Quit
OpenCode Projects Studio**. Its menu label follows whether the studio window is
in front. On Linux/X11, switching workspace while the studio window is visible
also hides it, so it does not follow you to the next workspace; the shortcut or
tray brings it back.

`toggleWindowShortcut` is an optional global keyboard shortcut in Electron
accelerator syntax (for example `CommandOrControl+Shift+Space` or
`Ctrl+Alt+Space`) that hides and reveals the studio window even while another
application is focused. When the window is in front the shortcut hides it;
otherwise it shows, restores and focuses the window. It is registered by the
desktop app's main process, takes effect without a restart when the file is
edited, and is absent when the key is omitted or empty; a browser has no global
shortcut to register. The gear in the window's top bar opens **Settings**, where
the shortcut is recorded by pressing the chord (or cleared), and a key the
system refuses is rolled back rather than saved.

The sidebar's **Hide project** action appends a project's canonical directory to
this list, and **Unhide project** removes whichever entries match it. **Mark
project private** does the same for `privateProjects`, and **Make project
public** removes it. The file can therefore be managed from the UI as well as by
hand. Writing needs the desktop app (a browser page cannot touch the file the
static server serves); in a browser the actions are disabled and the served
lists are still honoured.

Deleting a project is a different thing: opencode's HTTP API has no delete, so
**Delete project…** removes the project's row — and, by the schema's cascades,
its conversations, messages, parts, todos and event aggregates — from the local
opencode database (`~/.local/share/opencode/opencode.db`, or `$OPENCODE_DB`).
`GET /api/project` reads that table directly, so the project is gone from the
list immediately; only other clients that cached it keep it until they reload.
opencode's `global` placeholder project cannot be deleted.

Conversation search (`Alt`+`F`) runs against a **hybrid index of message text
built into the app**. Two retrievers answer the same question: FTS5/BM25 over
the words — which is what a code-heavy conversation is actually made of — and
sqlite-vec over local embeddings of the same text, which finds the thread when
the question was asked with different words than the answer used. Their
conversation rankings are fused by reciprocal rank, so agreement between the two
outranks a strong showing in either alone. The semantic half can extend a
lexical answer but cannot call a match on its own: when none of the query's
words occur in scope, its nearest neighbours are the corpus's background — an
identifier that no conversation mentions sits as far from the query as
gibberish — so they come back as a short **Closest by meaning** list, labelled
as related rather than matched. A search for `liquid` still finds the thread
that talks about water, and a search for `rp2350b` in a project that never
mentions it no longer claims ten unrelated conversations as hits. The indexed
text is what was
said and asked for: the prompts, the replies (read from `content[]` or, in newer
opencode builds, from `session_part`), the arguments of tool calls when they
describe the action — a search query, a URL, a path, a command — and tool
errors. Reasoning and tool output are left out, as are long tool arguments such
as a written file's body. The last word of the query is matched as a prefix, so
`qwen` finds a reply that says `Qwen3.8`. The index (`electron/search-service.cjs`,
loopback `127.0.0.1:27184`) is served from an Electron utility process of its own
(`search-host.cjs`), not from the main process: building and keeping it reads and
writes tens of thousands of messages, and that work must never compete with the
window for the thread that draws it. The window does not wait for it either.
The renderer reaches it under `/search-api` on its own origin — Vite forwards
that path in development, and the packaged app's static server does the same.
Nothing has to be installed or started separately. When the index cannot be
opened the view falls back to the server's own title search,
and its header says which one answered ("Hybrid search", "Content search" or
"Fallback · titles"). The scope chip beside the field chooses whether the search
covers the open project only (the default, matching the sidebar) or every
project, and it names the project while it is narrowed to it; the choice is
remembered across restarts. With the scope on every project, each result names
its project, and opening one switches to it. Every scored result also carries
the evidence behind its rank, colour-coded per retriever and dimmed as that
evidence weakens within the answer: how many messages each matched, the best
lexical BM25, the nearest cosine distance and the fused score — so an exact
identifier and a shared subject can be told apart. A project marked private in
the runtime config is the exception: its conversations are returned only while it
is the open project (including with the scope on every project), and never from
another project's search. The same rule keeps them out of the all-projects chat
list. `Alt`+`F` opens the page;
pressed again it focuses the field (selecting its text, like `Ctrl`+`F`), and
pressed once more while the field has focus it flips the project scope. Opening
a result carries the query into the conversation's own find bar (`Ctrl`+`F`),
which lands on the first match — so the message that the result stood for is on
screen, not buried mid-thread.

The embeddings run on this machine, in a worker thread
(`electron/search-embed-worker.mjs`), through onnxruntime and transformers.js.
The model (`Xenova/bge-small-en-v1.5`, 384 dimensions) is fetched once from the
Hugging Face hub and cached under
`~/.cache/opencode-projects-studio/embeddings`; after that no query and no
message ever leaves the machine. While the vector half is still being built —
the first run has to embed the whole corpus, which takes a while at a few dozen
messages a second — search answers from BM25 alone and the header says
"Content search", with the remaining count in the footer. `SEARCH_EMBED=0`
turns vectors off entirely.

The index is derived data, kept in the app's data directory
(`~/.config/OpenCode Projects Studio/search.db` on Linux) and rebuilt when its
`schema` generation does not match. The source is opencode's own database
(`~/.local/share/opencode/opencode.db`, or `$OPENCODE_DB`), opened read-only, so
conversations are never modified. The first backfill runs in the background a
page of messages at a time, so the window stays usable while it catches up;
afterwards each source's `max(session_message.time_updated)` is the change signal
(one poll per second), and a changed message is re-embedded rather than left with
a stale vector. Only root conversations are listed, archived ones are left out,
and a result's snippet is the best-matching message of that conversation.

A deleted conversation leaves the source database but would leave no trace in the
watermark, so a reconcile against `session_v2` runs every `SEARCH_PRUNE_MS`
(a minute by default) and drops the rows — and their vectors — whose conversation
no longer exists. The first reconcile of a process is a full sweep, which also
clears conversations deleted while the app was closed.

The engine and API are those of the standalone
[`opencode-search`](https://github.com/mondalaci/opencode-search) service this app
used to share with opencode-web-chat — one process, several sources, every
result tagged with the source it came from. The service itself is no longer
needed: its `bun:sqlite` layer is `node:sqlite` in this process, so the index
exists for exactly as long as the app does. The environment overrides carry
over:

| Variable | Default | Purpose |
|---|---|---|
| `SEARCH_DB` | `userData/search.db` | The private index |
| `SEARCH_CONFIG` | *(set by the app)* | Runtime config whose `privateProjects` the service honours |
| `SEARCH_SOURCES` | `opencode=~/.local/share/opencode/opencode.db` | Comma-separated `name=path` databases to index (read-only) |
| `SEARCH_PORT` | `27184` | Loopback port |
| `SEARCH_HOST` | `127.0.0.1` | Bind address |
| `SEARCH_ORIGINS` | *(none)* | Extra `Access-Control-Allow-Origin` values (loopback is always allowed) |
| `SEARCH_POLL_MS` | `1000` | Sync poll interval |
| `SEARCH_PRUNE_MS` | `60000` | How often deleted conversations are dropped from the index |
| `SEARCH_MODE` | `hybrid` | Default retrieval mode: `hybrid`, `keyword` or `vector` |
| `SEARCH_EMBED` | *(on)* | `0` disables vectors; search stays lexical |
| `SEARCH_EMBED_MODEL` | `Xenova/bge-small-en-v1.5` | Embedding model id, or a local directory |
| `SEARCH_EMBED_CACHE` | `~/.cache/opencode-projects-studio/embeddings` | Where the model is cached |
| `SEARCH_EMBED_THREADS` | `4` | Inference threads |
| `SEARCH_EMBED_MAX_CHARS` | `1000` | Message text handed to the model |

Its endpoints are the service's, bare or under the `/search-api` mount:
`GET /health`, `GET /search?q=<terms>&source=<name>&limit=<1..50>&directory=<path>&mode=<hybrid|keyword|vector>&includePrivate=<path>`,
`GET /sessions?source=<name>&limit=<n>&offset=<n>&directory=<path>&includePrivate=<path>`
and `GET /debug`. A private project's conversations are omitted unless the
request is scoped to its `directory` or names it in `includePrivate` — the one
private project the app allows, which is its open one.

## How it is put together

```
electron/
  main.cjs           Main process: window, IPC registration, capture helper,
                     native folder picker
  preload.cjs        contextBridge surface exposed as window.opencodeDesktop
  tray.cjs           System tray icon, Show/Hide Studio and Quit menu
  workspace.cjs      Linux/X11 workspace watcher (hides a visible studio on switch)
  notifications.cjs  Desktop notification popup and click-to-focus
  git.cjs            Git plumbing: repo detection, status, sub-repositories,
                     diff, stage/unstage
  files.cjs          Workspace file listing, reading media for the file view, and
                     resolving the file a reply links to for the OS opener
                     (which may sit outside the project)
  opencode-db.cjs    Project deletion, straight in opencode's own SQLite database
  runtime-config.cjs Read/write of opencode-projects-studio.json (hideProjects,
                     privateProjects, toggleWindowShortcut) and the
                     project-pattern matcher
  static-server.cjs  Loopback static server for the production build, which
                     also forwards /photos-api and /search-api
  search-host.cjs    The search service's own process, forked by main
  search-service.cjs Hybrid conversation search (FTS5/BM25 + sqlite-vec)
  search-embeddings.cjs  Lifetime of the embedding worker, its queue and its
                     failure policy
  search-embed-worker.mjs The model itself, on its own thread
build/
  icon-source.png    1024×1024 master of the app icon: opencode's own "oc"
                     letters over the folder, composed from the two sources
  icon.png           512×512 app icon, resized from icon-source.png — the file
                     the window and the tab use
  tray.png           64×64 tray icon, the same mark at panel size
public/
  icon.png           the same 512px icon, for the tab favicon (written by
                     `npm run icon`; the tab cannot reach outside the web root)
scripts/
  dev.mjs            Starts Vite, waits for the port, then launches Electron
  handoff.mjs        `studio-handoff` CLI for starting a conversation over the loopback API
  email-approval.mjs Approved-email MIME builder and Gmail sender, reusing the Gmail MCP OAuth files
  email-approval-plugin.ts  opencode plugin registering the `send_email` approval tool
  email-approval.test.mjs   Node tests for the approval contract, MIME and mocked Gmail send
src/                 Renderer (Vue 3 app inherited from opencode-web-chat)
  api/desktop.ts     Typed access to the preload bridge
  stores/projects.ts One newest conversation per project, plus the recent list attention rolls up
  stores/recentChats.ts  The all-projects chat list: one bounded session query, kept live by events
  stores/hiddenProjects.ts  The hidden-project list, read and written through the runtime config
  stores/privateProjects.ts The private-project list, and the cross-project visibility rule
  stores/git.ts      Source-control state: status polling, selection, diffs
  stores/layout.ts   Source-control panel width
  stores/reading.ts  The full / compact reading-view choice
  stores/desktopWindow.ts  Maximized state for the chromeless frame
  stores/sessionState.ts   Visible conversation set per project, the attention rollup and the unread marks
  stores/attention.ts  Chime and desktop notification policy, plus the mute setting
  stores/find.ts     Find-in-conversation state (Ctrl+F)
  stores/filter.ts   The source-control filter's open state (Ctrl+P)
  stores/projectPicker.ts  The project switcher's open state (Ctrl+R, Alt+P)
  stores/photos.ts   The Google Photos picker's flow and status
  api/photos.ts      Client for the local Photos broker
  api/search.ts      Client for the in-process hybrid search
  utils/mentions.ts  Splits a prompt at its file mentions, for inline pictures
  utils/sessionTree.ts  The sidebar's conversation list as a tree, parents with their subagent sessions under them
  utils/emailApproval.ts  Shared email-approval form contract, validation and history parsing
  components/
    AppTooltip.vue        The app's own tooltip: a label with its shortcut drawn as key chips
    ChatsPanel.vue        The split sidebar: all projects' chats above, the open project's below as a tree with its subagent sessions
    ProjectPicker.vue     The bottom half's project switcher, and the Add project entry
    ProjectMenu.vue       Hide / unhide / delete actions of one project
    ConversationMenu.vue  Rename / delete actions of one conversation row
    ConfirmDialog.vue     Modal confirmation before a project or conversation is deleted
    SettingsDialog.vue    Settings dialog: record or clear the global toggle-window shortcut
    SourceControl.vue     Right-hand source-control panel (flat, full paths)
    DiffViewer.vue        Split/unified diff view
    FileViewer.vue        Read-only file view (markdown as a document, media as a player)
    FilterBar.vue         The in-place source-control filter (Ctrl+P)
    FindBar.vue           Browser-style find bar over the open conversation (Ctrl+F)
    WindowControls.vue    Minimize / maximize / close for the frameless window
    WindowResizeHandles.vue  Edge grips, since a frameless window has no border
    ImageLightbox.vue     A conversation image, fitted or at 1:1
    DiffOverview.vue      The diff's change map
    EmailApprovalCard.vue Live editable email approval form with Approve & Send / Reject
    PartEmailApproval.vue Pending/sent/rejected email-approval record in the thread
  utils/diff.ts      Unified-diff parsing and split-view alignment
  utils/fuzzy.ts     Subsequence matching for the incremental filters
  utils/highlight.ts Syntax highlighting for the diff and file views
  utils/changeMap.ts Draws the diff's change map
  stores/lightbox.ts Which conversation image is enlarged, if any
  utils/sessionState.ts  Pure state fold and attention rollup
```

### App icon

The application icon is opencode's own "oc" letters over a folder:
`build/icon-source.png` is the 1024px master, composed from those two pieces, and
`build/icon.png` is the 512px window, taskbar and dock icon cut from it. The
master is the file to edit — nothing generates it.

Everywhere the app shows its logo it shows that same file. The instance picker
imports `build/icon.png` directly, the tab loads `public/icon.png`
(the copy `npm run icon` writes, since a page cannot reach outside the web root),
the tray starts from `build/tray.png`, and the busy-tab spinner in
`src/stores/favicon.ts` draws the icon under its arc. There is no second drawing of
the mark to keep in step: edit `build/icon-source.png`, run `npm run icon`, and the
window, the dock, the tray, the picker and the tab all follow. The sidebar carries
no copy of it — its top row belongs to the chat lists.

To regenerate the PNGs (needs ImageMagick on `PATH`):

```bash
npm run icon
```

`build/` is also electron-builder's default resources directory, so `icon.png`
and its derived siblings are picked up automatically if packaging is added
later.

### Why the renderer is served over HTTP

Production loads the UI from `http://127.0.0.1:<port>` (a throwaway static
server started by the main process) rather than `file://`. The opencode
server only accepts requests from loopback HTTP origins, so a `file://` page
would be blocked by CORS, and `localStorage` is unreliable there too.

### How the source control panel works

`electron/git.cjs` shells out to the user's `git`, so the panel reflects their
real repository — including their ignore rules, diff settings and rename
detection. The main process exposes four operations over IPC:

| Operation | Git command |
| --- | --- |
| Repository info | `rev-parse --is-inside-work-tree / --show-toplevel / --abbrev-ref HEAD` |
| Status | `git status --porcelain=v1 -z --untracked-files=all` |
| Sub-repositories | a `.git` probe of each immediate child directory, then the status of every one that has it |
| Diff | `git diff [--cached] --no-color -U3`, or `git diff --no-index /dev/null <file>` for untracked files |
| Stage / unstage | `git add -A -- <path>` / `git restore --staged -- <path>` |

Git has no change notification to subscribe to, so the panel re-scans the working
tree every 2.5 s while the window is visible (and immediately when the project
changes). Paths are validated against the repository root before any command
runs, and patches are capped at 2 MB.

A project folder that is not itself a repository often holds several checkouts —
`~/projects/uhk` with `firmware/`, `agent/` and `posts/`. The panel reports on
those instead of saying there is nothing to show: each immediate child directory
carrying a `.git` is a repository, and its uncommitted files are listed under its
name, with the branch and its own stage/unstage buttons. A diff opened from one
of those groups reads from that repository, and the diff header names it. The
scan costs one `git status` per repository, and clean repositories get no section
at all. Without git, or in a folder that is neither a repository nor a home for
repositories, the panel degrades to an explanatory notice instead of failing.

## The window

The app is **chromeless**: there is no OS title bar, so the header strip at the
top of the UI is the top of the window. The source-control panel is shown
whenever there is room for it, so while it is shown its header is the right-hand
end of the window and carries the app's own minimize / maximize / close buttons.
On a tight window the right panel collapses first (below 1200px) and the chat
sidebar collapses second (below 720px), with the window buttons moving into the
centre pane's header when the right panel is gone. The window can be resized down
to 360px so both collapses are reachable from the desktop app and the reading
column can go narrow. Those header strips are also the
window's drag regions (`-webkit-app-region: drag`, with interactive elements
opted out), so the window is moved by its headers, and double-clicking one
maximizes it. The sidebar spends no height on a header of its own: its search and
new-chat buttons float over the top of the chat lists, and a bare grip of the same
height across that row is the dragging surface there.

The conversation pane's header names what is open in two parts: the project the
conversation lives in, as the same uppercase tracked accent eyebrow the chat rows
wear, and then the conversation's own title in the theme's strongest text. The
eyebrow keeps its label scale rather than growing into a chip or a heading of its
own, so a long project name and a long title never read as one run-on string.

Two consequences of dropping the frame are handled explicitly:

- **Resizing.** Electron keeps edge resizing for frameless windows on Windows
  (`thickFrame`) but not on Linux, where the window manager has no decoration to
  grab. `WindowResizeHandles.vue` therefore draws invisible grips on all eight
  edges that resize the window through IPC. Pointer positions for those drags come
  from the main process (`screen.getCursorScreenPoint`) rather than
  `MouseEvent.screenX`, because a drag that moves the window also moves its
  coordinate space, and event deltas would feed back on themselves. While the
  window is maximized the grips are not rendered at all, since a maximized window
  cannot be resized.
- **The menu bar.** `Menu.setApplicationMenu(null)` removes it on Linux and
  Windows, which is also what stops a bare `Alt` press from pulling a menu bar
  down over the UI. macOS keeps a minimal menu, since its system menu bar carries
  the standard editing and window shortcuts (Cmd+C/V/W/Q). With no menu there is
  no reload or devtools accelerator either; for development, attach to the
  renderer with `--remote-debugging-port`.

## Email approval

The email workflow is split between an opencode tool and this app, joined by
opencode's own pending-form API:

- **The tool** — `scripts/email-approval-plugin.ts` (loaded by the local
  `~/.config/opencode/plugin/email-approval.ts` wrapper) registers `send_email`.
  It normalizes the agent's draft into a pending form on the calling session,
  marks the form's metadata as `email-approval`, and waits for the answer. It
  supports From, To, Cc, Bcc, Subject, Body and optional absolute attachment
  paths (plus an optional `threadId` for replying in a Gmail thread).
- **The widget** — `EmailApprovalCard.vue` draws that form in the conversation
  dock as a compact read-only draft by default, with an **Edit** pencil button
  that opens the separate editable input for every field, plus **Approve & Send**
  / **Reject** buttons. Unsaved edits are kept in `localStorage` per form id, so
  a reload does not lose them. The question keyboard shortcuts never act on an
  email approval: its own buttons carry the `Ctrl`+`Enter` (Approve & Send) and
  `Ctrl`+`N` (Reject) badges and handle them while it is the active form, leaving
  ordinary text shortcuts inside its fields alone. Rejecting or stopping the
  turn withdraws the form and sends nothing.
- **Sending and history** — only an approved answer reaches the sender
  (`scripts/email-approval.mjs`), which reuses the Gmail MCP's OAuth client
  (`~/.config/gmail-mcp/gcp-oauth.keys.json` and `credentials.json`, refreshing
  and saving the token as the MCP itself does) and sends through Gmail for
  `laci@monda.hu`. The tool's result metadata carries the approved fields and
  `sent` / `rejected` / `failed` outcome, which `PartEmailApproval.vue` draws in
  the thread — the pending card lives in the dock, and the settled record
  survives reloads because it is part of the opencode message. The current
  From address is constrained to `laci@monda.hu`; a missing file or an
  over-limit attachment (18 MB total) fails before sending.
- **Enforcement** — `gmail_send_message` is denied in
  `~/.config/opencode/opencode.jsonc`, and `~/.config/opencode/AGENTS.md` tells
  agents that `send_email` is the only outbound-mail path. Gmail reads
  (`gmail_list_*`, `gmail_get_*`) stay allowed.

The plugin wrapper imports the tool from this repository, so the source stays
versioned and testable with the studio. No extra Gmail login is needed: it uses
the same OAuth credentials as the existing Gmail MCP; if those are missing or
revoked, re-authenticate the Gmail MCP in the usual way. If Studio is closed,
the pending approval form simply waits on the opencode server until the window
opens.

## Conversation state and attention

The rollup decides when the app interrupts you: a chime, and — when the window
is not in front — a desktop notification. The tray icon is only the app's plain
mark with Show/Hide Studio and Quit; conversation state lives in the window and
the notification policy, and there is no badge. It rolls up in two steps:

1. **Conversation** — from the `session.*` events (`session.execution.*`,
   `session.status`, `session.idle`) and the server's global pending lists.
2. **Project** — the most actionable conversation wins:
   `blocked > retry/error > working > done (unacknowledged) > idle`.
3. **Attention** — the same precedence across projects, plus the counts.

A project does not roll up from a single conversation. Its attention entry
considers every conversation that is *recent* or wants attention: anything
that changed in the last 24 hours, plus anything blocked or finished-and-unopened
however long it has been waiting, plus the project's newest conversation. A
conversation that got a notification therefore keeps its place even after a newer
one arrives, and a project that has been sitting on an unanswered block still
counts as needing you. The sidebar's all-projects half is the newest
conversations across projects instead, so an idle one that has aged out of it is
found through the search over conversations.

A bell in the window's top bar states whether the chime and the notifications
are muted; its menu toggles them and plays the chime once, so the audio can be
checked without waiting for a conversation to change. A notification is only
raised for a blocked turn while the window is unfocused — questions and anything
that arrives with the window in front chime, because a popup over the app the user
is already looking at is only in the way. Clicking a notification raises the
window and opens the conversation it names.

"Done" is sticky-unread: a turn that finishes while you are not looking marks its
conversation green, and reaching the end of the conversation clears the mark. A
focused thread scrolled above a reply counts as not looking: the finish waits
unread until you scroll down to it, and returning focus to the window does not
clear a reply that is still below the fold. The set is kept in `localStorage`, so
it survives a restart. The app only ever *reads* that marker when it watches a
turn finish or when the end of an open conversation is on screen — it never
stamps a conversation as seen just because the row is on screen. A finish that
arrived while the app was closed is adopted as unread instead, so its tile stays
until you open it at its end.

A finish is not news when the turn only carried out a push. A prompt that is
just `push` whose turn ends successfully with the branch level with its upstream
— whether it shipped a commit or found nothing to ship — is a routine errand,
and the server-side `quiet-push` plug-in
(`~/.config/opencode/plugin/quiet-push.ts`) marks that finish viewed the moment
it ends. The studio gives that mark a moment to land before it calls a finish
unread, so a push neither chimes nor lights a row; the Cinnamon panel reads the
same server marker, so it stays quiet too. Unrelated work left uncommitted is
ignored, since the agent often leaves it out of the push. A push left unsettled
— a commit the remote refused, a branch with no upstream, a failed or
interrupted turn — is reported as before.

### The web chat app's conversations

[OpenCode Chat](https://github.com/mondalaci/opencode-web-chat) — the browser UI
for the same servers — reports its conversations here too, so one attention policy covers
both. Its tabs POST a small JSON report to a loopback endpoint this app's main
process listens on:

| | |
| --- | --- |
| Where | `http://127.0.0.1:45998/status` (`electron/status-server.cjs`) |
| When | on every change, on a 20-second heartbeat, and once as a beacon on unload |

A browser tab cannot be reached, so it pushes; nothing has to be configured, and
with the web app closed the endpoint simply hears nothing. Each tab reports under
its own id, so closing one leaves the others' status standing, and a report that
stops arriving is dropped after `EXPIRY_MS` — a killed tab never sends its beacon,
and its line must not stand forever. The conversations themselves are folded by id,
because every tab lists the same project's: three tabs holding two conversations
that want attention are two, not six.

Web chat conversations are shown, but kept visibly apart from studio's own:

- **A section in the menu**, one entry per conversation that has something to
  say, labelled `<project> — <title> (<reason>)`. Clicking one opens it in the
  browser rather than raising this window, because the browser is what holds it.
- **A line in the tooltip**, `OpenCode Chat — b blocked, w working, d done (n open)`.

Nothing is *listed* or *counted* for a web chat conversation that is idle: the
attention has nothing to say about those, and a hundred idle conversations would bury
the one that does. Only the conversations with news cross the wire.

The chime and the notification policy below covers these conversations on exactly
the same terms as studio's own, and `previousAttention` is keyed by conversation
id — which is server-wide, so a conversation open in both apps announces itself
once rather than twice.

### Attention chime

When the window is not focused (or is hidden) and a conversation starts wanting
the user — blocked, or finished with the result unopened — the app plays a short
two-note chime and, for a permission block, raises a desktop notification. A
question gets the chime only: it is answered in the app, so the popup would
interrupt more than it helps. A conversation that is merely *working* never
announces itself, nothing already announced repeats, and Mute silences both the
chime and the notifications. The desktop popup does not time out on its own
(`timeoutType: "never"`): it stays until it is dismissed or clicked, so a block
that arrives while you are on another workspace is still there when you come
back.

"Blocked" covers two different asks, so they do not arrive sounding alike: a
question waiting on an answer gets the lower, growling figure, and a permission
or a finished turn gets the rising one. When a reply lands below the fold while
the studio is focused, the rising green wave from the bottom of the thread plays
that incoming-message chime too (unless notifications are muted). The chimes are
synthesised with the Web
Audio API rather than shipped as files, their gains balanced so neither of them
is the one that shouts — and Electron runs with
`autoplayPolicy: "no-user-gesture-required"` so they can sound without a click
first.

The app announces a *transition*, not a state. Unread marks that survived from
before this run, and the conversation rows that arrive a moment after the window
opens, are recorded as the baseline rather than announced — otherwise a reload
would sound like every old finish landing at once. For the same reason a tab of
the web chat app cannot report a running conversation as finished: a freshly
loaded tab has no status yet, and its saved unread mark would otherwise be taken
for a new finish.

The audio context is rebuilt after a system resume or an audio device change: a
USB headset that is re-enumerated on wake leaves the old context silent even
though it still reports running. The bell's **Test sound** item plays the chime
on demand, so the audio can be checked without waiting for a conversation.

### How the state feed works

One global event stream (`GET /api/event`) carries the events of *every* project,
each tagged with its `location`, so a single subscription keeps all the rows and
the attention rollup current. A `BroadcastChannel` elects one leader tab to hold
the stream and fan the events out, so several open tabs do not each open their
own connection. Because a stream only reports changes, a bounded poll re-reads the
pending-permission and pending-form lists of the projects that currently hold a
blocked conversation, and reconnecting rebuilds the whole picture, to repair
anything missed while offline.

An auto-generated title is one of those changes: the server emits a
`session.renamed` frame (id + title, located on the frame rather than the
payload), which updates the project's newest conversation and both sidebar lists
in place. Without it a fresh conversation sat as "Untitled" until its row was
opened, which is what refetched the session.

The conversation's own "working" state is repaired the same way, in both
directions. A turn whose end frame was lost stays busy until a re-read of
`GET /api/session/active` (while the stream is quiet) says it finished; a turn
that *started* while the stream had a gap would otherwise never be reported at
all, so an idle view asks that same endpoint on a slow clock, and the first step,
reply or call the turn writes is taken as proof it is running. That is why the
panel can show a progress bar over a conversation the studio is showing as idle
for a few seconds — the panel polls, the studio listens — and why it catches up
on its own rather than staying blank until the conversation is reopened.

A re-read under a live turn is merged, not substituted. The server stores a part
only when the part ends, so the stored copy of a running turn lists every part
with the one being written still empty: taking that copy outright dropped the
thinking (or the reply) the reader had watched arrive, and returning to the
window showed it only from the moment of return. The stream's copy therefore
supplies the empty in-flight tail, the server's copy stays authoritative for the
parts that have ended, and the ordinals are re-pointed at the merged blocks so
the deltas that follow keep extending the same ones.

## Reading a conversation

The conversation's header carries the switch between the two ways of reading it.
The default, **full view**, draws everything the model did: its reasoning blocks
and every tool call, in the order they happened. **Compact view** — the switch
between the session figures and the theme toggle — draws only what there is to
read: the prompts and the replies, with the steps that produced them folded behind
one line per turn.

The line names what it holds — "6 tool calls, 2 reasoning blocks" — and opens the
turn again as it happened; clicking it once more folds it away. The switch in the
header is what returns to the full transcript, so a conversation read compactly
does not lose anything.

A turn still running is the one exception, and only for the steps it has not
written over yet: a step's reasoning and calls are drawn as usual until the
turn's next readable content arrives — a text reply, a picture or a composed
draft, a question card — and that content is the line the writing draws under
the work before it: the calls of the step just finished fold away above it. So a
reader watching a turn sees "Step 1 — restore the prices" and then the calls
restoring them, rather than a caret over a summary line. The same boundary holds
when a running turn has produced only a picture or a draft so far and no text:
the steps before it fold, and the thinking and calls it does afterwards stay in
view until the next content covers them. Once a turn has ended, every step it
took folds behind its summary line: the work that followed its last content, and
a turn that never wrote a reply at all — one stopped while thinking, or one
whose next prompt arrived while it was still working — are one line too. A
composed message (the drafting tool's output) is content rather than a step, and
so is a picture a tool returned — a screenshot read from disk, an image the
model generated — so compact view keeps both, image cards included. A question
card is content too: the ask and the answer it got stay on screen while the
steps behind them fold away. A typed answer to a question is drawn as a prompt
of the reader's own, but it does not open a new turn: the model asked mid-turn
and carried on from the answer, so the steps on both sides of it fold together.

The choice is application-wide rather than per conversation: it is how the reader
likes to read, which does not change with the project.

A link in a conversation that names a file on this machine — the plan a reply
wrote to the artifacts tree, a path in the project, a generated PDF — opens it
with the system's default application (`xdg-open` on Linux) rather than in the
browser or the studio's inline viewer, which cannot render most file types. A
relative link resolves against the open project, while an absolute or
`~`-anchored path names the file as written. Links that leave this machine — an
`http(s)` URL, a mail link — still go to the OS browser.

## Keyboard shortcuts

Hold `Alt` or `Ctrl` to reveal the key badges on the controls they trigger. The
two are separate layers — `Alt` carries the actions, `Ctrl` the filters, the
project switcher, the new browser tab, the Google Photos picker and the two
walk-the-list pairs — but
holding either one reveals both, so reaching for `Ctrl` to find the filters also
shows that `Alt`+`A` jumps to the next conversation that needs you. Each badge
names its own modifier, so a letter never appears next to the wrong one.

Resting on a control that has a shortcut shows the app's own tooltip — the
control's name with the keys drawn beside it as chips — rather than the
browser's plain title box.

| Shortcut | Action |
| --- | --- |
| `Ctrl`+`F` | Find in the open conversation (browser-style find bar) |
| `Ctrl`+`R` | Open the searchable project switcher at the top of the bottom half |
| `Ctrl`+`P` | Filter the changed files in the source-control panel in place |
| `Ctrl`+`T` | Open a new blank tab in the system browser and bring it to the front |
| `Ctrl`+`Shift`+`I` | Open the Google Photos picker and attach the picked photos to the composer |
| `Ctrl`+`↑` / `Ctrl`+`↓` | Switch to the previous / next conversation in the open project |
| `Ctrl`+`PageUp` / `Ctrl`+`PageDown` | Switch to the previous / next conversation in the all-projects list |
| `Ctrl`+`Y` / `Ctrl`+`N` | Yes / No on a pending yes/no question (boolean or two options), permission, or confirmation (`Ctrl`+`N` also rejects a pending email approval) |
| `Alt`+`1`…`9` | Pick option 1–9 of the active question (permission: Allow once / Always allow / Deny) |
| `Ctrl`+`1`…`9` | Pick question 1–9 in a multi-question form, or option 1–9 when it has one question |
| `Ctrl`+`Enter` | Submit a question with multiple-choice or browser-step fields, or Approve & Send a pending email approval |
| `Alt`+`P` | Open the searchable project switcher (as `Ctrl`+`R` does) |
| `Alt`+`A` | Jump to the first conversation that needs you (blocked or unread finish) |
| `Alt`+`S` | Focus the all-projects chat list (arrow keys + `Enter`) |
| `Alt`+`L` | Fold the open project's conversation list away and back |
| `Alt`+`N` | New conversation |
| `Alt`+`F` | Search conversations; again to focus the field, and once the field has focus, to toggle the project scope |
| `Alt`+`M` / `Alt`+`E` | Model / effort |
| `Alt`+`C` | Focus the composer |
| `Alt`+`D` | Toggle dark / light mode |
| `Alt`+`G` | Regenerate the open conversation's title |
| `Alt`+`X` | Stop the current turn |
| `Alt`+`↑` / `Alt`+`↓` | Jump to your previous / next message in the conversation |
| `Alt`+`W` | Test the new-reply wave animation and its chime (the wave normally plays by itself when an assistant reply finishes while you are scrolled above it, and the conversation stays unread until you scroll down to the reply) |
| `Esc` | Close the open diff or search page, or clear a sidebar filter (ending a Ctrl+P preview) |

The source-control filter narrows its list as you type (subsequences work: `kwchat`
finds `kilo-web-chat`), `↑`/`↓` move the selection, `Enter` opens it and `Esc`
clears it. `Ctrl`+`R`, `Ctrl`+`P` and `Ctrl`+`Shift`+`I` are Chromium's reload,
print and devtools by default; all three are taken over here — the reload key
opens the project switcher, the print key the source-control filter and the
devtools chord the Google Photos picker — which is what the app's own shortcuts
require.

`Ctrl`+`F` opens a find bar over the open conversation and highlights every match
in it, painting the active one in the solid accent colour. `Enter` and `Shift`+`Enter`
walk forward and back — the thread scrolls smoothly to centre each one — and `Esc`
closes the bar. Picking a conversation-search result opens the bar already filled
with that query and on its first match. Unlike `Alt`+`F`, which searches across
conversations, this searches only the conversation on screen — the same way a
browser's find works on a page.

`Ctrl`+`↑` and `Ctrl`+`↓` walk the open project's conversations in the order the
bottom half of the sidebar lists them, newest first, so `↑` moves toward the newer
conversations and `↓` toward the older, wrapping at either end.

`Ctrl`+`PageUp` and `Ctrl`+`PageDown` walk the all-projects list in its own order —
the top half of the sidebar, newest first across every project — and open each
conversation they land on, switching project when it lives elsewhere. They are the
twin of `Ctrl`+`↑` / `Ctrl`+`↓`, one list higher up.

`Alt`+`A` jumps straight to the topmost conversation that wants a human — a red
(blocked) or green (unread finish) row of the all-projects list. Opening it at
its end acknowledges it, so pressing the key again moves on to the next one.

The question dock answers from anywhere, including while the composer holds the
keyboard: `Ctrl`+`Y` / `Ctrl`+`N` answer a yes/no question — a boolean, or a
single choice between two options — and `Alt`+`1`…`9` picks the numbered
option of a question with three or more options (or a multiselect). In a form
with several questions `Ctrl`+`1`…`9`
selects which one the digits act on, and `Ctrl`+`Enter` submits a multiselect
form. `Alt`+`1`…`3` answer permission cards, and `Ctrl`+`Y` / `Ctrl`+`N` confirm
or cancel the modal confirmation dialogs. The applicable key badges stay visible
on the cards and dialogs.

## Reading a diff

Both sides of the file are fetched — the index or `HEAD` for the old side, the
working tree or the index for the new one, depending on whether the change is
unstaged, staged or untracked — so the diff shows the file itself with the
changes marked inside it, the way an editor's side-by-side view does, rather than
only the hunks.

- The two halves are equal, each with a line-number gutter and its code, and long
  lines wrap inside their own half instead of scrolling away from their
  counterpart.
- Changed rows are tinted across gutter and code, with a saturated change bar on
  the gutter's outer edge.
- Within a replaced pair the characters that actually changed carry a deeper tint
  than the row's, so `count` → `counts` marks the `s` alone and a one-word edit
  reads at a glance. The lines are compared as tokens, not characters, so the
  untouched middle of a line is left alone; lines that differ wholesale keep the
  row tint by itself.
- The **change map** down the right edge compresses the whole file into a strip:
  red where lines went, green where they arrived (left and right halves
  respectively, so a replaced line shows both), with the visible part marked.
  Clicking or dragging it moves through the file.
- `+n −m` in the header comes from the patch; the map and the bars come from the
  rows.
- Past 400 KB or 6000 lines a side, or for binary files, the sides are not sent
  and the view falls back to hunks with a gap marker and a "hunks only" tag.

Returning to the conversation — from a diff, a file view, or anywhere else —
lands on its end, since showing a diff unmounts the thread and it would otherwise
come back at the first message.

Selecting a project, or a conversation within one, puts the keyboard in the
composer: choosing something is the start of typing in it. What has been typed —
and what is attached — is shared by the whole app rather than parked per
project, so switching projects or conversations leaves the text in place and it
can be sent to whichever conversation is open when it is submitted.

**Model and effort.** The pill at the left of the composer's bar names the model
the open conversation runs on, and the segment beside it how hard a reasoning
model thinks; `Alt`+`M` and `Alt`+`E` open them. The menu lists every provider's
models with their price, a star and a pin. The head's **Price** button orders
the rows of every provider by price — cheapest first, then dearest first, then
back to the catalogue's name order — and keeps the chosen order across openings;
the dearer of a model's two rates is the one it sorts by, and a model billed as
whatever it routes to has no price of its own, so it stays at the end either
way. Starring offers a model first, above its own provider's list. The pin
marks the model a **new** conversation starts on: pinning leaves the open
conversation untouched, and choosing a model for an open conversation no longer
moves the default. Clicking the pin on the default clears it, and new
conversations then follow the server's own default. One pin serves the whole
app, and a model the connected server does not offer is skipped rather than
used.

**Pictures sit in the text.** The composer is a contenteditable field, not a
textarea with a strip under it: a pasted screenshot, a file chosen with the
paperclip, a dropped image or a photo picked from Google Photos lands at the
caret as a full picture on its own line, between the paragraphs written before
and after it. It is larger than a thumbnail and nothing sits beside it; the × in
its corner removes it. The message is still the v2 shape — text plus file parts —
but each file carries a `mention` range naming the token it replaced, so the
conversation draws it back at the same place.

Google Photos is reached through the **broker in the app's main process**
(`electron/photos-broker.cjs`, loopback 4174, holding the OAuth keys and refresh
token). It is started with the app, and the Vite dev server proxies `/photos-api`
to it while the packaged app's static server does the same. When the broker is
not up the button is simply absent. The picking itself opens in the browser —
Google's Picker API needs a real tab for consent — and the picked bytes come
back as ordinary attachments.

## Syntax highlighting

Diffs and the read-only file view are highlighted with the `highlight.js` bundle
the chat already ships. Two details make it work on diffs:

- Each side of a hunk is highlighted **whole** and then split back into lines,
  with tags that straddle a line break closed and reopened. Highlighting line by
  line would colour a block comment or a multi-line string as plain code.
- Line numbers, not positions, attach the fragments to rows: a deletion exists
  only on the old side and an addition only on the new one, so the two sides
  advance independently and an uneven hunk (three deletions, one addition) still
  lines up.

The language comes from the file name (extension, plus names like `Dockerfile`).
Unknown types, binary files and anything over 3000 lines render as plain text.
Message code blocks keep the single dark palette they always had, while the
editor surfaces use a theme-aware one defined in `style.css`, since they sit on
the app background rather than a dark code surface.

## Remembered state

Theme, the reading view, sidebar and panel widths, the chat lists' split, the
panel's visibility, the default model for new conversations, the saved server and
the unread markers all live in `localStorage`, which is keyed by origin — so the
UI is served from a **fixed** loopback port (`45999`) rather than an ephemeral
one. If that port is taken, the app falls back to an ephemeral port and says so
in the log, because settings will not persist for that run.

## Notes and limitations

- The all-projects half of the sidebar holds the newest 50 conversations across
  every project, read in one request; the bottom half holds the open project's
  newest 50, which is the list the app already loads when it opens the project.
  That one request reads a deeper page of the project's own stream — the newest
  50 root conversations plus the subagent sessions that hang under them — so the
  tree costs no extra round trip per parent. Anything older is reachable through
  the conversation search (`Alt`+`F`), which reads the whole history. A subagent
  session can be opened from its row like any conversation; the all-projects half
  stays flat, since a session only ever belongs under its parent.
- Opening a project that has no conversation yet creates its first one.
- Renaming and deleting are on each conversation's own hover menu, in either
  half of the sidebar. Both act on the conversation's own project, so no project
  switch is needed. Deleting a conversation removes it and its messages from
  opencode for good, and asks for confirmation first.
- The open project's `⋯` menu, on the bottom half's header, carries **Hide** —
  which keeps it out of the sidebar by adding it to the runtime config's
  `hideProjects` — **Mark private**, which keeps its conversations out of search
  and the all-projects list by adding it to `privateProjects`, and **Delete**,
  which removes it and all of its conversations from opencode's database after a
  confirmation. A private project wears a lock in the switcher and on its header.
  The **Hidden** section under the split lists the hidden ones, with **Unhide**.
  Hiding and privacy are studio-side views; deleting is real, and cannot be
  undone.
- The project switcher's **Add project** entry **adds a project directory**: the
  desktop app opens the OS folder picker, a browser asks for the absolute path by
  hand. opencode has no "add project" call — a directory becomes a project the
  moment a request is scoped to it — so the app resolves the directory with
  `GET /api/location` (which registers it and answers with its canonical path),
  then opens it like any other, creating its first conversation if it has none.
- The diff viewer renders text patches; binary changes are reported as such.
- Requires `git` on `PATH` for the source-control panel.
- The v2 API has no per-message tool toggles or session sharing, so the tools
  list (and its `Alt`+`T` toggle) and the share button are gone; the source-control
  panel still uses the desktop's own `git` rather than the server's `/api/vcs`.
- Questions are surfaced as v2 **forms** (`/api/form`), and tool calls are streamed
  from the `session.tool.*` events. A question card carries only what is chosen —
  options and a Yes/No — while a free-form answer is typed into the composer,
  which sends it as the reply. The card answers itself the moment its last choice
  lands, and keeps a Submit button only when nothing on it can end the question (a
  multiple choice, or a step finished in a browser); `Alt`+`X` withdraws a question
  instead. A typed answer is read back out of the answered tool call's own metadata
  and shown in the thread as a message of its own, so the reply reads like any other
  turn rather than only as the tool row's output. The question card itself stays in
  the conversation after it is answered or dismissed — drawn from the finished tool
  call, with the picked options marked — so the record of what was asked and decided
  outlives the pending form; one nobody answered says so.
- Links in a conversation (and anywhere else in the app) open where they point.
  An `http(s)` URL always opens in the OS browser, never inside the window: a
  left click, a middle click and a `target="_blank"` all end up at
  `shell.openExternal`. A path to a file on this machine — absolute, anchored at
  `~`, `file:` or relative to the open project — is handed to the OS default
  application (`xdg-open` on Linux) through `shell.openPath`, since the app is
  served over loopback HTTP and a path on that origin is not a page; the inline
  file view remains the fallback when the desktop bridge is absent. A same-origin
  navigation is let through, because a reload arrives as one.
- If `ELECTRON_RUN_AS_NODE` is set in the environment, Electron behaves as plain
  Node; `npm run app:dev` clears it for the child process, and the main process
  exits with an explanatory message if it is still set.
- `KPS_CAPTURE=<file> npm run app` renders the window, writes a PNG of it and
  exits — handy for screenshots and CI checks. `KPS_CAPTURE_DELAY` (ms, default
  `4000`) tunes how long it waits before capturing.
