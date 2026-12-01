import { fileURLToPath, URL } from "node:url"
import { defineConfig } from "vite"
import vue from "@vitejs/plugin-vue"

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  // The Electron main process loads this dev server URL directly, so the HMR
  // websocket can use the same host and port.
  server: {
    host: "127.0.0.1",
    port: 5273,
    strictPort: true,
    // The Google Photos broker and the conversation search index run in the
    // Electron main process, each on its own loopback port. The packaged app
    // proxies their paths through its static server, so the renderer always
    // talks to its own origin.
    proxy: {
      "/photos-api": { target: `http://127.0.0.1:${process.env.PHOTOS_BROKER_PORT ?? "4174"}` },
      "/search-api": { target: `http://127.0.0.1:${process.env.SEARCH_PORT ?? "27184"}` },
    },
  },
  build: {
    target: "es2022",
  },
})
