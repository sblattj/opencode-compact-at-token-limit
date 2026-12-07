import assert from "node:assert/strict"
import test from "node:test"

import plugin, { ENV_VAR } from "../src/index.js"

const MODEL = { providerID: "test", id: "test-model" }
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

// A fake OpenCode 2 plugin context with an event stream the test feeds.
async function boot({ limit = 1000, context = 0, compact } = {}) {
  delete process.env[ENV_VAR]
  const queue = []
  const compactions = []
  let wake = () => {}
  let closed = false
  const ctx = {
    options: { limit },
    model: { list: async () => ({ data: [{ ...MODEL, limit: { context, output: 100 } }] }) },
    session: {
      compact: async (input) => {
        compactions.push(input)
        return compact ? compact(input) : { id: "msg_queued" }
      },
    },
    event: {
      async *subscribe({ signal }) {
        signal.addEventListener("abort", () => wake())
        while (!signal.aborted) {
          if (queue.length) yield queue.shift()
          else await new Promise((resolve) => (wake = resolve))
        }
        closed = true
      },
    },
  }
  const cleanup = await plugin.setup(ctx)
  const emit = async (type, data) => {
    queue.push({ type, data: { sessionID: "ses_a", ...data } })
    wake()
    await settle()
  }
  let count = 0
  const step = async (input) => {
    const assistantMessageID = `msg_${String(++count).padStart(4, "0")}`
    await emit("session.step.started", { assistantMessageID, model: MODEL })
    await emit("session.step.ended", {
      assistantMessageID,
      finish: "tool-calls",
      tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    })
  }
  return { compactions, emit, step, cleanup, isClosed: () => closed }
}

test("the default export has an entry for OpenCode 1 and for OpenCode 2", () => {
  assert.equal(typeof plugin.id, "string")
  assert.equal(typeof plugin.server, "function")
  assert.equal(typeof plugin.setup, "function")
})

test("a step at the limit requests one compaction, a step under it none", async () => {
  const host = await boot()
  await host.step(999)
  assert.deepEqual(host.compactions, [])
  await host.step(1000)
  await host.step(1100)
  assert.deepEqual(host.compactions, [{ sessionID: "ses_a" }])
  await host.cleanup()
})

test("compaction.ended clears the request, so the next crossing compacts again", async () => {
  const host = await boot()
  await host.step(1000)
  await host.emit("session.compaction.ended", { reason: "manual" })
  await host.step(200)
  await host.step(1000)
  assert.equal(host.compactions.length, 2)
  await host.cleanup()
})

test("compaction.failed frees the next try, and it stops after 3 failures", async () => {
  const host = await boot()
  for (let i = 0; i < 6; i++) {
    await host.step(1000)
    await host.emit("session.compaction.failed", { reason: "manual", error: { message: "no" } })
  }
  assert.equal(host.compactions.length, 3)
  await host.cleanup()
})

test("a compact call the host refuses counts as a failure and never escapes", async () => {
  const host = await boot({ compact: async () => { throw new Error("refused") } })
  for (let i = 0; i < 6; i++) await host.step(1000)
  assert.equal(host.compactions.length, 3)
  await host.cleanup()
})

test("a model with a known window gets one grace step for the host's own compaction", async () => {
  const host = await boot({ context: 5000 })
  await host.step(1000)
  assert.equal(host.compactions.length, 0)
  await host.step(1100)
  assert.equal(host.compactions.length, 1)
  await host.cleanup()
})

test("a turn that ends on the grace step is compacted when the session goes idle", async () => {
  const host = await boot({ context: 5000 })
  await host.step(1000)
  await host.emit("session.execution.succeeded", {})
  assert.equal(host.compactions.length, 1)
  await host.cleanup()
})

test("limit 0 requests nothing, and cleanup closes the event stream", async () => {
  const host = await boot({ limit: 0 })
  await host.step(900000)
  assert.equal(host.compactions.length, 0)
  await host.cleanup()
  assert.equal(host.isClosed(), true)
})
