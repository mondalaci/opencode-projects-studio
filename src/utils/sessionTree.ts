/**
 * The sidebar's conversation list as a tree.
 *
 * A subagent's session is a conversation of its own with a `parentID`, so the
 * server lists it beside its parent rather than away from it. The sidebar draws
 * one under the other instead of as a sibling: the parent is the row the reader
 * opened, and the agents it spawned belong under it, in the order they were
 * started. Nesting is recursive — a subagent may spawn one of its own — so the
 * walk is too.
 *
 * Everything here is pure: the store hands over the rows it has, the component
 * hands over which parents are folded, and the walk returns the flat list of
 * rows to draw with the depth each one sits at.
 */

import type { SessionInfo } from "@/api/types"

/** A conversation as the sidebar draws it: the row, and where the tree puts it. */
export interface SessionRow {
  session: SessionInfo
  /** How many parents deep the row sits; a conversation of the project is 0. */
  depth: number
  /** Whether subagent sessions are drawn under this row. */
  hasChildren: boolean
  /** Whether the row is a parent whose sessions are currently folded away. */
  collapsed: boolean
}

/** When a conversation last changed, for the newest-first order of the top level. */
function updatedAt(session: { time?: SessionInfo["time"] }): number {
  return session.time?.updated ?? session.time?.created ?? 0
}

/** When a conversation began, for the order its parent's agents were started in. */
function createdAt(session: { time?: SessionInfo["time"] }): number {
  return session.time?.created ?? session.time?.updated ?? 0
}

/**
 * The rows of one list, parents with their sessions under them.
 *
 * `sessions` is whatever the caller has in hand — one project's conversations,
 * or a page of them — so the parent of a child is not guaranteed to be among
 * them. A child whose parent is missing stays at the top level rather than
 * vanish: that is how the conversation on screen keeps its row when it has
 * aged out of the loaded page.
 *
 * Parents keep the list's own order, newest first. Children are ordered by when
 * they were created, oldest first, so the tree reads down the turn in the order
 * the agents ran.
 */
export function sessionTree(
  sessions: SessionInfo[],
  collapsed: ReadonlySet<string> = new Set(),
): SessionRow[] {
  const known = new Set(sessions.map((session) => session.id))
  const childrenOf = new Map<string, SessionInfo[]>()
  const roots: SessionInfo[] = []

  for (const session of sessions) {
    const parentID = session.parentID && known.has(session.parentID) ? session.parentID : undefined
    if (!parentID) {
      roots.push(session)
      continue
    }
    const list = childrenOf.get(parentID)
    if (list) list.push(session)
    else childrenOf.set(parentID, [session])
  }

  roots.sort((a, b) => updatedAt(b) - updatedAt(a))
  for (const list of childrenOf.values()) {
    list.sort((a, b) => createdAt(a) - createdAt(b) || updatedAt(a) - updatedAt(b))
  }

  const rows: SessionRow[] = []
  const walk = (session: SessionInfo, depth: number) => {
    const children = childrenOf.get(session.id) ?? []
    const folded = collapsed.has(session.id)
    rows.push({ session, depth, hasChildren: children.length > 0, collapsed: folded })
    if (folded) return
    for (const child of children) walk(child, depth + 1)
  }
  for (const root of roots) walk(root, 0)
  return rows
}
