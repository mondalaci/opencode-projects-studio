/**
 * Embedding worker: the only place the model lives.
 *
 * transformers.js runs the model through onnxruntime on this thread, so the
 * main process keeps answering HTTP while a backfill chews through tens of
 * thousands of messages. The model is fetched once from the Hugging Face hub
 * and cached on disk (`cacheDir`); after that the whole retriever is offline —
 * no query or embedding ever leaves the machine.
 *
 * Messages arrive one batch at a time and are answered in order. A batch is
 * small on purpose (see `EMBED_BATCH` in the host): a query that arrives while
 * a batch is in flight waits for that batch only, which is what keeps search
 * latency flat during a backfill.
 *
 * Protocol:
 *   → { type: "embed", id, texts: string[] }
 *   ← { type: "ready", model, dims }
 *   ← { type: "vectors", id, buffer, dims, count }
 *   ← { type: "failed", id, error }
 */
import { parentPort, workerData } from "node:worker_threads"
import { pipeline, env } from "@huggingface/transformers"

const { model, dtype, threads, cacheDir, maxChars } = workerData

env.cacheDir = cacheDir
// A local directory passed as the model id is used as-is; a hub id is fetched
// once and then served from the cache.
env.allowLocalModels = true

/** Longest text handed to the tokenizer; bge truncates at 512 tokens anyway. */
const LIMIT = maxChars

const ready = (async () => {
  const extractor = await pipeline("feature-extraction", model, {
    dtype,
    device: "cpu",
    // Two threads: the backfill is a background chore, and leaving the rest of
    // the machine alone matters more than finishing it a minute sooner.
    session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 },
  })
  // One throwaway sentence tells us the dimension without hardcoding a model.
  const probe = await extractor(["dimension probe"], { pooling: "cls", normalize: true })
  const dims = probe.dims[1]
  parentPort.postMessage({ type: "ready", model, dims })
  return { extractor, dims }
})()

parentPort.on("message", async (message) => {
  if (message?.type !== "embed") return
  const { id, texts } = message
  try {
    const { extractor } = await ready
    const input = texts.map((text) => (text.length > LIMIT ? text.slice(0, LIMIT) : text))
    const output = await extractor(input, { pooling: "cls", normalize: true })
    // A copy of exactly the vector bytes, so the buffer can be transferred
    // rather than structured-cloned (32 × 384 floats per batch adds up).
    const data = output.data instanceof Float32Array ? output.data : Float32Array.from(output.data)
    const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
    parentPort.postMessage(
      { type: "vectors", id, buffer, dims: output.dims[1], count: output.dims[0] },
      [buffer],
    )
  } catch (error) {
    parentPort.postMessage({ type: "failed", id, error: String(error?.message ?? error) })
  }
})

ready.catch((error) => {
  parentPort.postMessage({ type: "failed", id: 0, error: String(error?.message ?? error) })
})
