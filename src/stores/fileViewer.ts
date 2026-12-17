import { ref } from "vue"
import { desktopBridge } from "@/api/desktop"

/**
 * Read-only file view, shown in the centre pane when a file is opened from the
 * file search (Ctrl+P) and it has no uncommitted changes to diff.
 */

/** A file the view draws rather than lists, ready to be a `src`. */
export interface FilePreview {
  /** Which element draws it. */
  kind: "image" | "audio" | "video"
  mime: string
  /** The file itself, base64-encoded. */
  url: string
}

export interface FileView {
  path: string
  loading: boolean
  error: string | null
  text: string
  binary: boolean
  size: number
  truncated: boolean
  /** For a binary file that is a picture, a sound or a video. */
  preview: FilePreview | null
  /** Why a binary file has no preview, when the main process gave a reason. */
  previewError: string | null
  /** Where the file is on disk, so relative links and pictures inside it resolve beside it. */
  absolute: string | null
}

const view = ref<FileView | null>(null)
const bridge = desktopBridge()
/** The project the open file belongs to, so a reload needs no arguments. */
let openedFrom: string | null = null
/** Guards against a slow read landing after the user moved on. */
let seq = 0

/**
 * The media preview of a binary file, or null when there is none.
 *
 * The read that found the file binary only looked at its head, so the whole of
 * it — what a player needs — is asked for in a call of its own. A renderer
 * hot-reloaded ahead of the preload it was built against has no `preview` yet,
 * which leaves the binary message standing.
 */
async function previewOf(
  dir: string,
  path: string,
): Promise<{ preview: FilePreview | null; error: string | null }> {
  const api = bridge?.files
  if (!api?.preview) return { preview: null, error: null }
  try {
    const result = await api.preview({ dir, path })
    if (!result.ok || !result.dataUrl || !result.kind) {
      return { preview: null, error: result.error ?? null }
    }
    return { preview: { kind: result.kind, mime: result.mime ?? "", url: result.dataUrl }, error: null }
  } catch {
    return { preview: null, error: null }
  }
}

export function useFileViewer() {
  async function open(dir: string | null | undefined, path: string) {
    const api = bridge?.files
    const current = ++seq
    view.value = {
      path,
      loading: true,
      error: null,
      text: "",
      binary: false,
      size: 0,
      truncated: false,
      preview: null,
      previewError: null,
      absolute: null,
    }
    if (!api || !dir) {
      view.value = { ...view.value, loading: false, error: "Reading files needs the desktop app" }
      return
    }
    openedFrom = dir
    try {
      const result = await api.read({ dir, path })
      if (current !== seq) return
      // A binary file may still be one the view can draw; asking is cheap, and
      // "nothing to show" is a poor answer to a link that names a sound.
      const media = result.ok && result.binary ? await previewOf(dir, path) : { preview: null, error: null }
      if (current !== seq) return
      view.value = {
        path,
        loading: false,
        error: result.ok ? null : result.error ?? "Could not read the file",
        text: result.text ?? "",
        binary: Boolean(result.binary),
        size: result.size ?? 0,
        truncated: Boolean(result.truncated),
        preview: media.preview,
        previewError: media.error,
        absolute: result.absolute ?? null,
      }
    } catch (err) {
      if (current !== seq) return
      view.value = {
        path,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
        text: "",
        binary: false,
        size: 0,
        truncated: false,
        preview: null,
        previewError: null,
        absolute: null,
      }
    }
  }

  /** Re-read the open file. */
  async function reload() {
    if (view.value && openedFrom) await open(openedFrom, view.value.path)
  }

  function close() {
    seq++
    view.value = null
    openedFrom = null
  }

  return { view, open, reload, close }
}
