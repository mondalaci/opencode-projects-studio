import { ref } from "vue"

/** Whether the dedicated conversation search page is open. */
export const searchOpen = ref(false)

/**
 * Bumped whenever Alt+F is pressed while the search page is already open, so
 * the component can decide what the second press means: focus the field when
 * something else holds focus, or toggle the project scope when the field itself
 * does.
 */
export const searchFocusRequest = ref(0)

export function openSearch() {
  searchOpen.value = true
}

/** Ask the open search page to take the next Alt+F: focus or scope toggle. */
export function focusSearch() {
  searchOpen.value = true
  searchFocusRequest.value += 1
}

export function closeSearch() {
  searchOpen.value = false
}

/**
 * Which conversations a search covers: the open project's only, or every
 * project's.
 *
 * The choice is remembered in `localStorage` so reopening search keeps the
 * scope the reader last chose. Narrowing a search to one project is a
 * deliberate act, and silently resetting it would hide the conversations the
 * reader was looking for.
 */
export type SearchScope = "project" | "all"

const STORAGE_KEY = "opencode-projects-studio.search-scope"

function loadScope(): SearchScope {
  try {
    return localStorage.getItem(STORAGE_KEY) === "all" ? "all" : "project"
  } catch {
    return "project"
  }
}

export const searchScope = ref<SearchScope>(loadScope())

/** Choose the scope, and remember it for the next search. */
export function setSearchScope(scope: SearchScope) {
  searchScope.value = scope
  try {
    localStorage.setItem(STORAGE_KEY, scope)
  } catch {
    /* ignore: storing is a convenience, not a requirement */
  }
}

/** Flip between the two scopes. */
export function toggleSearchScope() {
  setSearchScope(searchScope.value === "project" ? "all" : "project")
}
