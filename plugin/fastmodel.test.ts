import assert from "node:assert/strict"
import { test } from "node:test"
import { FastModel } from "./fastmodel.js"

function setup(options: { direct?: () => string; session?: () => string } = {}) {
  const calls: string[] = [], alive = new Set<string>(), store = new Map<string, unknown>()
  const kv = { get: async (key: string) => store.get(key) as never, set: async (key: string, value: unknown) => { store.set(key, value) } }
  const make = () => new FastModel({
    direct: async () => { calls.push("direct"); if (!options.direct) throw new Error("API key not valid"); return options.direct() },
    createSession: async model => { const id = `h${alive.size + 1}-${model.id}`; alive.add(id); calls.push(`create ${id}`); return id },
    sessionExists: async id => alive.has(id),
    inSession: async id => { calls.push(`ask ${id}`); if (!alive.has(id)) throw new Error("no session"); return options.session ? options.session() : "yes" },
  }, kv as never, "/project")
  return { calls, alive, make }
}
const model = { providerID: "plan", id: "lite" }

test("a direct request that works never makes a session", async () => {
  const h = setup({ direct: () => "ok" })
  assert.equal(await h.make().ask(model, "q"), "ok")
  assert.deepEqual(h.calls, ["direct"])
})

test("a provider that signs in only session requests is asked through one helper session, also after a restart", async () => {
  const h = setup()
  const fast = h.make()
  assert.equal(await fast.ask(model, "q"), "yes")
  assert.equal(await fast.ask(model, "q"), "yes")
  assert.deepEqual(h.calls, ["direct", "create h1-lite", "ask h1-lite", "ask h1-lite"])
  h.calls.length = 0
  await h.make().ask(model, "q")
  assert.deepEqual(h.calls, ["direct", "ask h1-lite"], "the stored session is used again")
})

test("a deleted helper session is replaced; when both ways fail, the direct error is shown", async () => {
  const h = setup()
  const fast = h.make()
  await fast.ask(model, "q")
  h.alive.clear()
  await assert.rejects(fast.ask(model, "q"))
  assert.equal(await fast.ask(model, "q"), "yes")
  const broken = setup({ session: () => { throw new Error("quota") } })
  await assert.rejects(broken.make().ask(model, "q"), /API key not valid/)
})

test("only the helper session's requests lose their system prompt and tools", async () => {
  const h = setup()
  const fast = h.make()
  await fast.ask(model, "q")
  const request = (sessionID: string) => ({ sessionID, system: [{ text: "long" }, { text: "guides" }] as unknown[], tools: { read: {}, shell: {} } as Record<string, unknown> })
  const other = request("user"), helper = request("h1-lite")
  assert.equal(fast.strip(other), false)
  assert.deepEqual(other, request("user"))
  assert.equal(fast.strip(helper), true)
  assert.equal(helper.system.length, 1)
  assert.deepEqual(helper.tools, {})
})
