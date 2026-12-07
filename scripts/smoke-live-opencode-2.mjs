// Real-host A/B smoke for OpenCode 2. The host, its plugin loader and its compaction are
// real; only the model is a mock on localhost, so no tokens are spent.
//
// Both arms run the same conversation and differ only in the plugin option `limit`:
//   CAP      limit 3000      a step crosses it, so the host must compact once or more
//   CONTROL  limit 10000000  nothing may compact
// The mock model has no known context window, so OpenCode never compacts by itself.
//
// Usage: node scripts/smoke-live-opencode-2.mjs   (OPENCODE_BIN=<path> picks the binary)
import { execFileSync, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const BIN = process.env.OPENCODE_BIN || path.join(homedir(), ".opencode", "bin", "opencode")
const STEPS = [500, 1500, 4000, 4200]
const PASSWORD = "smoke"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
setTimeout(() => { console.error("SMOKE FAIL: 3 minute limit"); process.exit(1) }, 180_000).unref()

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)))

// The summary must use the headings of the template OpenCode sends, or it is rejected.
function reply(body, state) {
  const texts = body.messages.map((m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("\n")))
  if (!body.tools?.length) return { content: "title", usage: 50 }
  if (/MUST summarize|required summary template/.test(texts.at(-1))) {
    const headings = new Set(texts.join("\n").match(/^#{2,3} .+$/gm) ?? [])
    return { content: [...headings].map((h) => `${h}\n- none\n`).join("\n"), usage: 900 }
  }
  const index = state.step++
  if (index >= STEPS.length) return { content: "done", usage: 300 }
  return { tool: { id: `call_${index}`, name: "shell", arguments: JSON.stringify({ command: `echo ${index}`, description: "step" }) }, usage: STEPS[index] }
}

async function arm(name, limit) {
  const root = mkdtempSync(path.join(tmpdir(), "compact-smoke-"))
  const dir = (part) => { const p = path.join(root, part); mkdirSync(p, { recursive: true }); return p }
  const state = { step: 0 }
  const model = createServer(async (request, response) => {
    let raw = ""
    for await (const part of request) raw += part
    const out = reply(JSON.parse(raw), state)
    const send = (delta, rest = {}, usage) => response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, ...rest }], ...(usage ? { usage } : {}) })}\n\n`)
    response.writeHead(200, { "content-type": "text/event-stream" })
    if (out.tool) send({ role: "assistant", tool_calls: [{ index: 0, id: out.tool.id, type: "function", function: { name: out.tool.name, arguments: out.tool.arguments } }] })
    else send({ role: "assistant", content: out.content })
    send({}, { finish_reason: out.tool ? "tool_calls" : "stop" }, { prompt_tokens: out.usage, completion_tokens: 10, total_tokens: out.usage + 10 })
    response.end("data: [DONE]\n\n")
  })
  const baseURL = `http://127.0.0.1:${await listen(model)}/v1`
  const probe = createServer()
  const port = await listen(probe)
  await new Promise((resolve) => probe.close(resolve))

  const config = path.join(root, "opencode.json")
  writeFileSync(config, JSON.stringify({
    plugin: [[`file://${REPO}`, { limit }]],
    provider: { test: { name: "Test", npm: "@ai-sdk/openai-compatible", options: { apiKey: "test-key", baseURL }, models: { "test-model": { name: "Test", tool_call: true, limit: { context: 0, output: 1000 } } } } },
    model: "test/test-model",
    permission: "allow",
  }))
  const child = spawn(BIN, ["serve", "--port", String(port), "--hostname", "127.0.0.1", "--print-logs"], {
    cwd: dir("project"),
    env: { PATH: process.env.PATH, HOME: dir("home"), XDG_CONFIG_HOME: dir("cfg"), XDG_DATA_HOME: dir("data"), XDG_STATE_HOME: dir("state"), XDG_CACHE_HOME: dir("cache"), OPENCODE_CONFIG: config, OPENCODE_PASSWORD: PASSWORD, OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1" },
  })
  const kill = () => child.kill("SIGKILL")
  process.on("exit", kill)
  let log = ""
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => (log += part))
  const headers = { "content-type": "application/json", authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}` }
  const url = `http://127.0.0.1:${port}`
  const post = async (route, body) => {
    const response = await fetch(url + route, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`${route}: ${response.status} ${(await response.text()).slice(0, 300)}`)
    return response.json()
  }
  const events = []
  try {
    for (let i = 0; i < 120 && !log.includes(`listening on ${url}`); i++) await sleep(250)
    fetch(`${url}/api/event`, { headers }).then(async (response) => {
      let buffer = ""
      for await (const part of response.body) {
        buffer += Buffer.from(part)
        const lines = buffer.split("\n")
        buffer = lines.pop()
        for (const line of lines) if (line.startsWith("data:")) events.push(JSON.parse(line.slice(5)))
      }
    }).catch(() => {})
    const session = (await post("/api/session", { location: { directory: path.join(root, "project") } })).data.id
    await sleep(2500)
    await post(`/api/session/${session}/prompt`, { text: "go" })
    for (let i = 0; i < 120 && !events.some((e) => e.type === "session.execution.succeeded"); i++) await sleep(250)
    await sleep(3000)
    const count = (type) => events.filter((e) => e.type === type).length
    const result = {
      loadError: /failed to load plugin/.test(log),
      finished: count("session.execution.succeeded") > 0,
      steps: events.filter((e) => e.type === "session.step.ended").map((e) => e.data.tokens.input),
      started: events.filter((e) => e.type === "session.compaction.started").map((e) => e.data.reason),
      ended: count("session.compaction.ended"),
    }
    console.log(name, JSON.stringify(result))
    return result
  } finally {
    kill()
    process.off("exit", kill)
    model.closeAllConnections()
    model.close()
    await sleep(300)
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

console.log("host", execFileSync(BIN, ["--version"], { encoding: "utf8" }).trim())
const cap = await arm("CAP", 3000)
const control = await arm("CONTROL", 10_000_000)
const checks = {
  "no load error": !cap.loadError && !control.loadError,
  "both arms finished": cap.finished && control.finished,
  "CAP compacted, by the plugin": cap.ended > 0 && cap.started.every((reason) => reason === "manual"),
  "CONTROL reached the same usage": Math.max(...control.steps) >= 3000,
  "CONTROL never compacted": control.started.length === 0,
}
for (const [name, ok] of Object.entries(checks)) console.log(ok ? "PASS" : "FAIL", name)
const ok = Object.values(checks).every(Boolean)
console.log(ok ? "SMOKE PASS" : "SMOKE FAIL")
process.exit(ok ? 0 : 1)
