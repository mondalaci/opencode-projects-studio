/**
 * Entry point for the search service's own process.
 *
 * The service used to run inside the main process, where a rebuild of the index
 * — tens of thousands of messages read, parsed and written — competed with the
 * window for the one thread that draws it. Nothing about that work needs the
 * main process: the service already binds its own loopback port and keeps its
 * own database, so it can live in an Electron utility process, and the renderer
 * still reaches it under `/search-api` through the static server's proxy.
 *
 * The paths arrive as environment variables (`SEARCH_DB`, `SEARCH_SOURCES`),
 * because a utility process has no `app` to ask for the user-data directory.
 * Everything else — port, poll interval, embedding settings — is the service's
 * own environment, documented in `search-service.cjs`.
 */
const service = require("./search-service.cjs")

service
  .start()
  .then((port) => console.log(`[search] host ready on ${port}`))
  .catch((error) => {
    console.error("[search] host failed:", error?.message ?? error)
    process.exitCode = 1
  })

// The main process kills this one on quit; close the index and the model thread
// rather than letting them be torn down mid-write.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    service.stop().finally(() => process.exit(0))
  })
}
