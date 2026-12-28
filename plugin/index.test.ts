import { coalesced, SettingsStore } from "./settings.js"
import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import plugin, { createPlugin, parseOptions, PLUGIN_ID } from "./index.js"
import { ToolEnv } from "./toolenv.js"
import { docx } from "./testdocs.js"

const dirs: string[] = []
after(async () => { await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))) })
const scratch = async () => { const dir = await mkdtemp(join(tmpdir(), "oce-")); dirs.push(dir); return dir }

type Tool = { name: string; execute: (input: unknown, context: unknown) => Promise<{ content: string }> }

/** The plugin's own bsdtar, installed once per tools version and shared by the test runs. */
const TOOLS_DIR = fileURLToPath(new URL("../.local/test-tools/", import.meta.url))
before(async () => { await new ToolEnv({ plugin: "oc-enhance", manifestDir: fileURLToPath(new URL("../tools/", import.meta.url)), dir: TOOLS_DIR }).ensure(line => console.log(line)) })

async function host(options: { deny?: (action: string, path: string) => boolean; checkpoint?: string; skills?: { id: string; name: string; description: string }[]; models?: () => unknown[]; sessionModel?: (sessionID: string) => unknown; contextOf?: (sessionID: string) => unknown } = {}) {
  const data = await scratch()
  const project = await scratch()
  const transforms: ((editor: any) => void)[] = []
  const skillTransforms: ((editor: any) => void)[] = []
  const tools = new Map<string, Tool>()
  const skills: { id: string }[] = []
  const hooks: Record<string, ((input: any) => Promise<void>)[]> = {}
  const commands = new Map<string, (input: any) => Promise<void>>()
  const asked: { action: string; resources: string[] }[] = []
  const prompts: { sessionID: string; text: string }[] = []
  const synthetic: { sessionID: string; text: string }[] = []
  const generated: { sessionID: string; prompt: string }[] = []
  const interrupted: string[] = []
  const fastAsked: string[] = []
  const store = new Map<string, unknown>()
  const parents: Record<string, string | undefined> = { s: undefined, sub: "s", other: undefined }
  let rpc: any
  const rebuild = () => { tools.clear(); for (const t of transforms) t({ add: (tool: Tool) => tools.set(tool.name, tool) }) }
  const rebuildSkills = () => { skills.length = 0; for (const t of skillTransforms) t({ add: (skill: any) => skills.push(skill) }) }
  const hook = async (name: string, callback: any) => { (hooks[name] ??= []).push(callback); return { dispose: async () => {} } }
  // The server's event stream: tests push events with emit().
  const listeners = new Set<(event: { type: string }) => void>()
  const emit = (event: { type: string; data?: unknown }) => { for (const listener of [...listeners]) listener(event) }
  const ctx = {
    options: { dataDirectory: data, toolsDirectory: TOOLS_DIR },
    event: {
      subscribe: (options: { types?: string[]; signal?: AbortSignal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          const queue: unknown[] = []
          let wake: (() => void) | undefined
          const listener = (event: { type: string }) => { if (!options.types || options.types.includes(event.type)) { queue.push(event); wake?.() } }
          listeners.add(listener)
          options.signal?.addEventListener("abort", () => wake?.(), { once: true })
          try {
            while (!options.signal?.aborted) {
              if (queue.length) { yield queue.shift(); continue }
              await new Promise<void>(resolve => { wake = resolve })
            }
          } finally { listeners.delete(listener) }
        },
      }),
    },
    storage: {
      get: async (k: string) => structuredClone(store.get(k)), set: async (k: string, v: unknown) => { store.set(k, structuredClone(v)) }, remove: async (k: string) => { store.delete(k) },
      scan: async ({ prefix }: { prefix: string }) => ({ entries: [...store].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })) }),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, parentID: parents[sessionID], location: { directory: project }, ...(options.sessionModel && { model: options.sessionModel(sessionID) }) }),
      context: async ({ sessionID }: { sessionID: string }) => options.contextOf ? options.contextOf(sessionID) : [],
      list: async ({ parentID }: { parentID: string }) => ({ data: Object.keys(parents).filter(id => parents[id] === parentID).map(id => ({ id, parentID })) }),
      interrupt: async ({ sessionID }: { sessionID: string }) => { interrupted.push(sessionID) },
      prompt: async (input: { sessionID: string; text: string }) => { prompts.push(input) },
      synthetic: async (input: { sessionID: string; text: string }) => { synthetic.push(input) },
      generate: async (input: { sessionID: string; prompt: string }) => { generated.push(input); return { text: options.checkpoint ?? '{"goal": "Train", "progress": "data ready", "next": "rerun training"}' } },
      hook: (name: string, callback: any) => hook(`session.${name}`, callback),
    },
    permission: {
      assert: async (input: { action: string; resources: string[] }) => {
        asked.push({ action: input.action, resources: input.resources })
        if (options.deny?.(input.action, input.resources[0]!)) throw Object.assign(new Error("denied"), { name: "Permission.BlockedError" })
      },
    },
    tool: {
      transform: async (callback: any) => { transforms.push(callback); rebuild(); return { dispose: async () => { transforms.splice(transforms.indexOf(callback), 1); rebuild() } } },
      reload: async () => rebuild(),
      hook: (name: string, callback: any) => hook(`tool.${name}`, callback),
    },
    skill: {
      transform: async (callback: any) => { skillTransforms.push(callback); rebuildSkills(); return { dispose: async () => {} } },
      reload: async () => rebuildSkills(),
      list: async () => options.skills ?? [],
    },
    command: { transform: async (callback: any) => { callback({ add: (c: any) => commands.set(c.name, c.execute) }); return { dispose: async () => {} } } },
    rpc: { register: async (definition: { id: string }, handlers: any) => { if (definition.id === "oc-enhance.admin") rpc = handlers; return { dispose: async () => {}, events: { emit: async () => {} } } } },
    model: { list: async () => ({ data: options.models?.() ?? [] }) },
    experimental: { generate: { text: async (input: { model: { providerID: string; id: string } }) => { fastAsked.push(`${input.model.providerID}/${input.model.id}`); return { text: '{"cues": []}' } } } },
  }
  const cleanup = await createPlugin().setup(ctx as unknown as Plugin.Context) as () => Promise<void>
  let n = 0
  const call = async (name: string, input: unknown, sessionID = "s") => {
    const tool = tools.get(name)
    if (!tool) throw new Error(`no tool ${name}`)
    return (await tool.execute(input, { sessionID, agent: "build", messageID: "m", id: `c${++n}`, signal: new AbortController().signal, progress: async () => {} })).content
  }
  const run = async (name: string, input: any) => { for (const callback of hooks[name] ?? []) await callback(input) }
  const request = async (sessionID = "s") => { const input = { sessionID, system: [] as { text: string }[], messages: [] as { content: { text: string }[] }[], tools: Object.fromEntries([...tools.keys()].map(k => [k, {}])) }; await run("session.context", input); return input }
  const context = async (sessionID = "s") => (await request(sessionID)).system.map(part => part.text).join("\n---\n")
  const tail = async (sessionID = "s") => (await request(sessionID)).messages.map(message => message.content.map(part => part.text).join("")).join("\n")
  return { data, project, tools, skills, asked, prompts, synthetic, generated, interrupted, fastAsked, commands, call, run, context, tail, cleanup, emit, rpc: () => rpc }
}

test("identity and options", () => {
  assert.equal(plugin.id, PLUGIN_ID)
  assert.deepEqual(parseOptions({}), {})
  assert.throws(() => parseOptions({ dataDirectory: "relative" }), /absolute/)
  assert.throws(() => parseOptions({ toolsDirectory: "relative" }), /toolsDirectory must be an absolute path/)
  assert.deepEqual(parseOptions({ toolsDirectory: "/x/tools" }), { toolsDirectory: "/x/tools" })
})

test("all features on by default: tools and guidance; turning features off removes them", async () => {
  const h = await host()
  assert.deepEqual([...h.tools.keys()].sort(), ["read_document", "reminder", "save_task_notes", "search_project", "task_handoff", "terminal_list", "terminal_open", "terminal_read", "terminal_write"])
  assert.deepEqual(h.skills, [], "Pixi know-how moved to oc-pixi")
  assert.doesNotMatch(JSON.stringify((h.tools.get("save_task_notes") as unknown as { input: unknown }).input), /maxLength|maxItems/, "OpenCode would reject the whole save; the plugin cuts and says so")
  const system = await h.context()
  assert.match(system, /Task notes \(oc-enhance\)/)
  assert.doesNotMatch(system, /Pixi/)
  assert.match(system, /Reminders \(oc-enhance\)/)
  await h.rpc().update({ documents: false, terminals: false, reminders: false })
  assert.deepEqual([...h.tools.keys()].sort(), ["save_task_notes", "search_project", "task_handoff"])
  assert.doesNotMatch(await h.context(), /Reminders/)
  const state = await h.rpc().state({})
  assert.equal(state.settings.documents, false)
  assert.equal(state.search.supported, true)
  await h.cleanup()
})

test("read_document: checks native read permission, reads by part", async () => {
  const h = await host({ deny: (action, path) => action === "read" && path.endsWith("secret.docx") })
  await writeFile(join(h.project, "policy.docx"), docx(["Intro", "Refunds within 30 days."]))
  await writeFile(join(h.project, "secret.docx"), docx(["x"]))
  const output = await h.call("read_document", { path: "policy.docx" })
  assert.match(output, /# policy\.docx\n\nWord document, 2 paragraphs/)
  assert.match(output, /Refunds within 30 days\./)
  assert.deepEqual(h.asked.at(-1), { action: "read", resources: [join(h.project, "policy.docx")] })
  await assert.rejects(h.call("read_document", { path: "secret.docx" }), /denied/)
  await assert.rejects(h.call("read_document", { path: "notes.txt" }), /use the read tool/)
  await h.cleanup()
})

test("search_project: finds documents and code, hides files the agent may not read", async () => {
  const h = await host({ deny: (action, path) => action === "read" && path.includes("hr/") })
  await mkdir(join(h.project, "hr")); await mkdir(join(h.project, "src"))
  await writeFile(join(h.project, "travel.docx"), docx(["Hotels are covered when a flight is cancelled overnight."]))
  await writeFile(join(h.project, "hr", "salaries.md"), "flight cancelled hotel salaries\n")
  await writeFile(join(h.project, "src", "a.ts"), "export const x = 1\n")
  const output = await h.call("search_project", { query: "flight cancelled hotel", mode: "keyword" })
  assert.match(output, /1\. travel\.docx \(paragraphs 1-1\)/)
  assert.doesNotMatch(output, /salaries/)
  assert.match(output, /1 hidden by read permissions/)
  await h.cleanup()
})

test("task notes: saved, shown every turn at the end of the context; the first request is kept automatically", async () => {
  const h = await host()
  await h.run("session.prompt", { sessionID: "s", prompt: { text: "Port the importer to Rust" } })
  assert.match(await h.tail(), /The user's original request: Port the importer to Rust/)
  await h.call("save_task_notes", { goal: "Port the importer to Rust", progress: "Parser done", next: "Write tests", files: ["src/import.rs"] })
  assert.match(await h.tail(), /Goal: Port the importer to Rust\nDone so far: Parser done\nNext: Write tests\nFiles: src\/import.rs/)
  assert.doesNotMatch(await h.context(), /Port the importer/, "notes change, so they stay out of the cached system prompt")
  await h.cleanup()
})

test("the tail message pins the provider cache to the last stored message (not for Gemini)", async () => {
  const h = await host()
  await h.call("save_task_notes", { goal: "Keep the cache warm" }, "c")
  const conversation = () => [
    { role: "user", content: [{ type: "text", text: "Read the file" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "t1", name: "read", input: { path: "a" } }] },
    { role: "tool", content: [{ type: "tool-result", id: "t1", name: "read", result: "contents" }] },
  ]
  const input = { sessionID: "c", model: { providerID: "anthropic", id: "claude-sonnet-5-5" }, system: [] as any[], messages: conversation() as any[], tools: { save_task_notes: {}, read: {} } }
  await h.run("session.context", input)
  assert.equal(input.messages.length, 4)
  assert.equal(input.messages.at(-1).role, "system")
  assert.match(input.messages.at(-1).content[0].text, /Goal: Keep the cache warm/)
  assert.deepEqual(input.messages[2].content[0].cache, { type: "ephemeral" }, "breakpoint on the last stored message")
  assert.equal(input.messages[0].content[0].cache, undefined)
  const gemini = { ...input, model: { providerID: "openrouter", id: "google/gemini-3-pro" }, messages: conversation() as any[] }
  await h.run("session.context", gemini)
  assert.equal(gemini.messages[2].content[0].cache, undefined, "Gemini writes a cache entry per breakpoint: no pin")
  await h.cleanup()
})

test("the pin carries the cache lifetime configured for the model, read at each request", async () => {
  let ttl: string | undefined = "1h"
  const h = await host({ models: () => [{ providerID: "anthropic", id: "claude-sonnet-5-5", settings: ttl ? { cache: { ttl } } : {} }] })
  await h.call("save_task_notes", { goal: "Keep the cache for an hour" }, "c")
  const request = () => ({ sessionID: "c", model: { providerID: "anthropic", id: "claude-sonnet-5-5" }, system: [] as any[], messages: [{ role: "user", content: [{ type: "text", text: "Go" }] }] as any[], tools: { save_task_notes: {} } })
  const pinned = async () => { const input = request(); await h.run("session.context", input); return input.messages[0].content[0].cache }
  assert.deepEqual(await pinned(), { type: "ephemeral", ttl: "1h" }, "the same lifetime as OpenCode's own breakpoints")
  ttl = undefined
  assert.deepEqual(await pinned(), { type: "ephemeral" }, "a removed setting applies to the next request")
  const quiet = await host({ models: () => [{ providerID: "anthropic", id: "claude-sonnet-5-5", settings: { cache: { ttl: "1h" } } }] })
  const input = { ...request(), sessionID: "quiet", tools: {} }
  await quiet.run("session.context", input)
  assert.equal(input.messages.length, 1, "nothing to add: no tail and no pin")
  assert.equal(input.messages[0].content[0].cache, undefined)
  await h.cleanup(); await quiet.cleanup()
})

test("keep-alive, compaction and other generate requests get the same guides as the agent's requests, never the tail", async () => {
  const h = await host()
  await h.call("save_task_notes", { goal: "Warm the cache" }, "w")
  const tools = Object.fromEntries([...h.tools.keys()].map(name => [name, {}]))
  const agent = { sessionID: "w", system: [] as any[], messages: [{ role: "user", content: [{ type: "text", text: "Go" }] }] as any[], tools }
  await h.run("session.context", agent)
  for (const kind of ["session.generate", "session.compaction"]) {
    const input = { sessionID: "w", system: [] as any[], messages: [{ role: "user", content: [{ type: "text", text: "Reply with exactly: OK" }] }] as any[], tools }
    await h.run(kind, input)
    assert.deepEqual(input.system, agent.system, `${kind}: same system prompt, so the provider's cache is reused`)
    assert.equal(input.messages.length, 1, `${kind}: no tail`)
  }
  assert.equal(agent.system.length, 2)
  await h.rpc().pause({ sessionID: "w" })
  await assert.rejects(h.context("w"), /Paused by the user/)
  const keepAlive = { sessionID: "w", system: [] as any[], messages: [] as any[], tools }
  await h.run("session.generate", keepAlive)
  assert.deepEqual(keepAlive.system, agent.system, "a keep-alive does no work: it passes while paused, keeping the cache for Resume")
  await h.rpc().update({ reminders: false })
  const off = { sessionID: "x", system: [] as any[], messages: [] as any[], tools }
  await h.run("session.generate", off)
  assert.deepEqual(off.system.map(part => part.text.slice(0, 26)), ["Task notes (oc-enhance): f"])
  await h.cleanup()
})

test("a prompt from an OpenCode automation does not resume a paused session", async () => {
  const h = await host()
  await h.rpc().pause({ sessionID: "s" })
  await h.run("session.prompt", { sessionID: "s", messageID: "msg_aut_1_2", prompt: { text: "scheduled check" }, metadata: { automation: { id: "aut_1", run: 2 } }, delivery: "steer" })
  assert.equal((await h.rpc().session({ sessionID: "s" })).paused, true)
  await h.run("session.prompt", { sessionID: "s", messageID: "msg_1", prompt: { text: "carry on" }, delivery: "steer" })
  assert.equal((await h.rpc().session({ sessionID: "s" })).paused, false)
  await h.cleanup()
})

test("pause stops the session tree and holds it; resume continues; a new message also resumes", async () => {
  const h = await host()
  await h.run("tool.execute.before", { sessionID: "sub", id: "t1", tool: "shell" })
  const view = await h.rpc().pause({ sessionID: "s" })
  assert.equal(view.paused, true)
  assert.deepEqual(view.interrupted, ["shell"])
  assert.equal(view.background, undefined)
  assert.deepEqual(h.interrupted.sort(), ["s", "sub"])
  await assert.rejects(h.run("tool.execute.before", { sessionID: "sub", id: "t2", tool: "read" }), /Paused by the user/)
  await assert.rejects(h.context("s"), /Paused by the user/)
  await h.run("tool.execute.before", { sessionID: "other", id: "t3", tool: "read" })
  await new Promise(resolve => setTimeout(resolve, 1800))
  assert.equal(h.generated.length, 1, "the pause asks the session's model for a notes checkpoint")
  const paused = await h.rpc().session({ sessionID: "s" })
  assert.equal(paused.checkpoint, "saved")
  assert.equal(paused.notes.next, "rerun training")
  assert.equal(paused.saved.by, "checkpoint")
  assert.equal((await h.rpc().resume({ sessionID: "s" })).paused, false)
  assert.match(h.prompts.at(-1)!.text, /Resume the paused task[\s\S]*notes were updated when the pause started[\s\S]*Interrupted by the pause: shell/)
  await h.run("tool.execute.before", { sessionID: "sub", id: "t4", tool: "read" })

  await h.commands.get("pause")!({ sessionID: "s" })
  await h.run("session.prompt", { sessionID: "s", prompt: { text: "ok carry on" } })
  assert.equal((await h.rpc().session({ sessionID: "s" })).paused, false, "a new message resumes")
  await h.cleanup()
})

test("background shells: Pause stops the ones still running; a shell that exited is forgotten", async () => {
  const h = await host()
  const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  const marker = `oce-bg-${process.pid}-${Date.now()}`
  const running = `sleep 300; echo ${marker}`
  const exited = `sleep 303; echo ${marker}-exited`
  const first = spawn("/bin/sh", ["-c", running], { stdio: "ignore" })
  const second = spawn("/bin/sh", ["-c", exited], { stdio: "ignore" })
  try {
    // Tool results as OpenCode 2.5.1 reports a command moved to the background, and one that finished.
    const background = (id: string) => ({ output: { shellID: id, exitCode: null, fullOutputPath: `/tmp/opencode/shell/${id}.out`, pid: 4321, wallTimeSeconds: 0.003, output: `Command moved to the background (shell ID: ${id}).` }, content: [{ type: "text", text: `Command moved to the background (shell ID: ${id}).` }] })
    await h.run("tool.execute.after", { sessionID: "sub", id: "b1", tool: "shell", input: { command: running }, status: "completed", result: background("sh_21fb39a190016qK30V9qm4av01") })
    await h.run("tool.execute.after", { sessionID: "sub", id: "b2", tool: "shell", input: { command: exited }, status: "completed", result: background("sh_21fb39a190016qK30V9qm4av02") })
    await h.run("tool.execute.after", { sessionID: "sub", id: "b3", tool: "shell", input: { command: "echo done" }, status: "completed", result: { output: { exitCode: 0, wallTimeSeconds: 0.01, output: "done\n" }, content: [{ type: "text", text: "done\n" }] } })
    await new Promise(resolve => setTimeout(resolve, 100))
    h.emit({ type: "shell.exited", data: { id: "sh_21fb39a190016qK30V9qm4av02", exit: 0, status: "exited" } })
    await new Promise(resolve => setTimeout(resolve, 300))
    const view = await h.rpc().pause({ sessionID: "s" })
    assert.deepEqual(view.background, [`shell: ${running}`])
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(alive(first.pid!), false, "the running background shell was stopped")
    assert.equal(alive(second.pid!), true, "a shell reported as exited is no longer tracked, so its command is left alone")
  } finally {
    first.kill("SIGKILL"); second.kill("SIGKILL")
    await h.cleanup()
  }
})

test("handoff: export to .opencode/handoffs, list, import in another session", async () => {
  const h = await host()
  await h.call("save_task_notes", { goal: "Fix flaky upload test", progress: "Reproduced", next: "Add retry", decisions: ["No sleeps"] })
  const exported = await h.call("task_handoff", { action: "export" })
  assert.match(exported, /\.opencode\/handoffs\/fix-flaky-upload-test\.md/)
  const file = await readFile(join(h.project, ".opencode", "handoffs", "fix-flaky-upload-test.md"), "utf8")
  assert.match(file, /^# Handoff: Fix flaky upload test/)
  assert.ok(h.asked.some(a => a.action === "edit"), "writing the file checks edit permission")
  assert.match(await h.call("task_handoff", { action: "list" }), /fix-flaky-upload-test\.md/)
  const imported = await h.call("task_handoff", { action: "import", path: "fix-flaky-upload-test" }, "other")
  assert.match(imported, /Goal: Fix flaky upload test/)
  assert.match(await h.tail("other"), /Next: Add retry/)
  await h.cleanup()
})

test("a broken data directory disables the plugin without throwing", async () => {
  const file = join(await scratch(), "not-a-dir")
  await writeFile(file, "x")
  const warnings: string[] = []
  const original = console.warn
  console.warn = (message: string) => { warnings.push(message) }
  try {
    const cleanup = await createPlugin().setup({ options: { dataDirectory: join(file, "sub") } } as unknown as Plugin.Context) as () => Promise<void>
    await cleanup()
  } finally { console.warn = original }
  assert.match(warnings.join("\n"), /\[oc-enhance\] disabled/)
})

test("pause checkpoint failure keeps the old notes and still pauses", async () => {
  const h = await host({ checkpoint: "sorry, no" })
  await h.call("save_task_notes", { goal: "Keep me", progress: "p", next: "n" })
  const view = await h.rpc().pause({ sessionID: "s" })
  assert.equal(view.paused, true)
  await new Promise(resolve => setTimeout(resolve, 9500))
  const after = await h.rpc().session({ sessionID: "s" })
  assert.equal(after.checkpoint, "failed")
  assert.equal(after.notes.goal, "Keep me")
  await h.cleanup()
})

test("notes nudge goes at the end of the context, after 4 calls without notes and after compaction", async () => {
  const h = await host()
  for (let i = 0; i < 4; i++) await h.run("tool.execute.before", { sessionID: "n", id: `x${i}`, tool: "read", input: {} })
  assert.match(await h.tail("n"), /4 tool calls in this task without saving task notes/)
  assert.doesNotMatch(await h.context("n"), /without saving/, "not in the cached system prefix")
  await h.call("save_task_notes", { goal: "g", progress: "p", next: "n" }, "n")
  assert.match(await h.tail("n"), /^Current task notes/)
  assert.doesNotMatch(await h.tail("n"), /without saving|tool calls old/)
  await h.run("session.compaction", { sessionID: "n" })
  assert.match(await h.tail("n"), /just compacted/)
  await h.cleanup()
})

test("reminder tool: set, list, cancel; due reminders wake the session; a paused session gets them on resume", async () => {
  const h = await host()
  assert.match(await h.call("reminder", { action: "set", minutes: 30, message: "check the training run" }), /Reminder r\w+ set for .*in 30 min/)
  assert.match(await h.call("reminder", { action: "list" }), /in 30 min: check the training run/)
  const view = await h.rpc().session({ sessionID: "s" })
  assert.equal(view.reminders.length, 1)
  const id = view.reminders[0].id
  assert.match(await h.call("reminder", { action: "cancel", id }), /Cancelled/)
  assert.equal((await h.rpc().session({ sessionID: "s" })).reminders.length, 0)
  await assert.rejects(h.call("reminder", { action: "set", minutes: 5 }), /message is required/)
  await h.cleanup()
})

test("top of mind: a cue in the context tail for the moment; off in settings removes it", async () => {
  const h = await host()
  const input = { sessionID: "tm", system: [] as any[], messages: [{ role: "user", content: [{ type: "text", text: "It takes about 30 minutes, check back on it later" }] }] as any[], tools: { reminder: { description: "Timers." }, read: { description: "Read." } } }
  await h.run("session.context", input)
  assert.match(JSON.stringify(input.messages.at(-1)), /Top of mind \(oc-enhance; hints for this step[^"]*\\n- reminder: set a timer/)
  await h.rpc().update({ topOfMind: false, topOfMindModel: "opencode-go/fast" })
  const again = { ...input, messages: [input.messages[0]] }
  await h.run("session.context", again)
  assert.equal(again.messages.length, 1)
  assert.equal((await h.rpc().state({})).settings.topOfMindModel, "opencode-go/fast")
  await h.cleanup()
})

test("top of mind, automatic: each session's hints come from its own provider's small model, or from the rules alone", async () => {
  const model = (providerID: string, id: string, family: string) => ({ providerID, id, family, status: "active", enabled: true })
  const h = await host({ models: () => [model("claude", "opus", "claude-opus"), model("claude", "haiku", "claude-haiku"), model("google", "helium", "gemini"), model("google", "lite", "gemini-flash-lite"), model("local", "big", "nemotron")] })
  await h.rpc().update({ topOfMindModel: "auto" })
  assert.equal((await h.rpc().state({})).settings.topOfMindModel, "auto")
  const ask = async (sessionID: string, providerID: string, id: string) => {
    const before = h.fastAsked.length
    await h.run("session.context", { sessionID, model: { providerID, id }, system: [], messages: [{ role: "user", content: [{ type: "text", text: "Tidy up this function" }] }], tools: { read: { description: "Read a file." }, reminder: { description: "Timers." } } })
    return h.fastAsked.slice(before)
  }
  assert.deepEqual(await ask("auto-claude", "claude", "opus"), ["claude/haiku"])
  assert.deepEqual(await ask("auto-google", "google", "helium"), ["google/lite"])
  assert.deepEqual(await ask("auto-local", "local", "big"), [], "no small model: rules only, never another provider's")
  await h.rpc().update({ topOfMindModel: "claude/haiku" })
  assert.deepEqual(await ask("fixed-google", "google", "helium"), ["claude/haiku"], "a chosen model still serves every session")
  await h.cleanup()
})

test("top of mind matches skills by id: a display name (Report) is only a label", async () => {
  const h = await host({ skills: [
    { id: "report", name: "Report", description: "Use when the user wants to report an opencode issue or bug. Collect diagnostics and publish the issue." },
    { id: "gnuplot", name: "gnuplot", description: "Figures with gnuplot: heatmaps, contours, surfaces, violin plots." },
  ] })
  let n = 0
  const tail = async (text: string) => {
    const input = { sessionID: `sk${++n}`, system: [] as any[], messages: [{ role: "user", content: [{ type: "text", text }] }] as any[], tools: { skill: { description: "Load a skill." }, read: { description: "Read a file." } } }
    await h.run("session.context", input)
    return input.messages.length > 1 ? JSON.stringify(input.messages.at(-1)) : ""
  }
  assert.doesNotMatch(await tail("Fit the model and report the condition effect with a confidence interval."), /report/i, "an everyday word, not a request for the report skill")
  assert.match(await tail("Use the report skill to file this bug"), /- report: Use when the user wants to report/, "named by its id, and the cue gives the id to load")
  await h.cleanup()
})
test("hinted skills load with the message only for the models chosen in Settings, once per session", async () => {
  const h = await host({
    skills: [{ id: "gnuplot", name: "gnuplot", description: "Figures with gnuplot: heatmaps, contours, surfaces, violin plots, error bars." }],
    sessionModel: id => id.startsWith("loc") ? { providerID: "local", id: "nemotron-3.5-lightning" } : { providerID: "open-claude", id: "claude-haiku-5-5" },
  })
  const prompt = async (sessionID: string, text: string) => {
    const input = { sessionID, messageID: `msg_${sessionID}_${text.length}`, prompt: { text } as { text: string; skills?: { id: string }[] }, delivery: "queue" }
    await h.run("session.prompt", input)
    return input.prompt.skills?.map(skill => skill.id) ?? []
  }
  const named = "Plot the frame times with gnuplot as a heatmap"
  assert.deepEqual(await prompt("loc1", named), [], "off by default: hints only")
  await h.rpc().update({ autoLoadSkills: ["local/*"] })
  assert.deepEqual((await h.rpc().state({})).settings.autoLoadSkills, ["local/*"])
  assert.deepEqual(await prompt("loc1", named), ["gnuplot"], "a chosen model: the skill comes with the message")
  assert.deepEqual(await prompt("loc1", "Now plot the memory use with gnuplot too"), [], "never twice in a session")
  assert.deepEqual(await prompt("hk1", named), [], "another model: hints only")
  assert.deepEqual(await prompt("loc2", "Rename the variable x to y in main.ts"), [], "nothing to load")
  // The skill loaded with the message needs no hint to load it again.
  assert.deepEqual(await prompt("loc3", named), ["gnuplot"])
  const input = { sessionID: "loc3", system: [] as any[], messages: [{ role: "user", content: [{ type: "text", text: named }] }] as any[], tools: { skill: { description: "Load a skill." }, read: { description: "Read a file." } } }
  await h.run("session.context", input)
  assert.doesNotMatch(JSON.stringify(input.messages), /Load this skill/)
  // A session known to have no skill tool gets none.
  const noSkillTool = { sessionID: "loc4", system: [] as any[], messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] as any[], tools: { read: { description: "Read a file." } } }
  await h.run("session.context", noSkillTool)
  assert.deepEqual(await prompt("loc4", named), [])
  await h.cleanup()
})

test("no hint to load a skill an earlier turn of the conversation already loaded", async () => {
  const h = await host({ skills: [{ id: "gnuplot", name: "gnuplot", description: "Figures with gnuplot: heatmaps, contours, surfaces, violin plots, error bars." }] })
  const tools = { skill: { description: "Load a skill." }, read: { description: "Read a file." } }
  const later = { role: "user", content: [{ type: "text", text: "Now plot the memory use with gnuplot as a heatmap too" }] }
  const loaded = [
    { role: "user", content: [{ type: "text", text: "Plot the frame times with gnuplot as a heatmap" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "toolu_1", name: "skill", input: { id: "gnuplot" } }] },
    { role: "tool", content: [{ type: "tool-result", id: "toolu_1", name: "skill", result: { type: "text", value: '<skill_content name="gnuplot">\n# gnuplot\n</skill_content>' } }] },
    { role: "assistant", content: [{ type: "text", text: "Done." }] },
  ]
  const tail = async (sessionID: string, messages: unknown[]) => {
    const input = { sessionID, system: [] as any[], messages: structuredClone(messages) as any[], tools }
    await h.run("session.context", input)
    return JSON.stringify(input.messages.slice(messages.length))
  }
  assert.match(await tail("fresh-1", [later]), /Load this skill with the skill tool before you start[^"]*gnuplot/, "a fresh session gets the hint")
  assert.doesNotMatch(await tail("earlier-1", [...loaded, later]), /Load this skill/, "the skill's text is already in the conversation")
  await h.cleanup()
})

test("a hinted skill the session already holds is not loaded with the message again", async () => {
  const skillMessage = { type: "skill", skill: "gnuplot", name: "gnuplot", text: "---\nname: gnuplot\n…" }
  const call = (status: string) => ({ type: "assistant", content: [{ type: "tool", name: "skill", state: { status, input: { name: "gnuplot" } } }] })
  const stored: Record<string, unknown> = {
    action: [skillMessage],
    mentioned: [{ type: "user", text: "Use the gnuplot skill", skills: [{ id: "gnuplot", name: "gnuplot" }] }],
    called: [call("completed")],
    wrapped: { data: [skillMessage] },
    failed: [call("error")],
  }
  const h = await host({
    skills: [{ id: "gnuplot", name: "gnuplot", description: "Figures with gnuplot: heatmaps, contours, surfaces, violin plots, error bars." }],
    sessionModel: () => ({ providerID: "local", id: "nemotron-3.5-lightning" }),
    contextOf: id => { if (id === "unreadable") throw new Error("not readable"); return stored[id] ?? [] },
  })
  await h.rpc().update({ autoLoadSkills: ["local/*"] })
  const prompt = async (sessionID: string) => {
    const input = { sessionID, messageID: `msg_${sessionID}`, prompt: { text: "Plot the frame times with gnuplot as a heatmap" } as { text: string; skills?: { id: string }[] }, delivery: "queue" }
    await h.run("session.prompt", input)
    return input.prompt.skills?.map(skill => skill.id) ?? []
  }
  assert.deepEqual(await prompt("action"), [], "put there by OpenCode's own skill action")
  assert.deepEqual(await prompt("mentioned"), [], "came with an earlier message")
  assert.deepEqual(await prompt("called"), [], "loaded with the skill tool")
  assert.deepEqual(await prompt("wrapped"), [])
  assert.deepEqual(await prompt("failed"), ["gnuplot"], "a failed skill call loaded nothing")
  assert.deepEqual(await prompt("unreadable"), [], "a session that can't be read gets the hints only")
  assert.deepEqual(await prompt("fresh"), ["gnuplot"])
  await h.cleanup()
})

test("notes: only goal is required; a failing save does not trigger a reminder loop; reminders are spaced", async () => {
  const h = await host()
  assert.match(await h.call("save_task_notes", { goal: "Just a goal" }, "q"), /saved/)
  for (let i = 0; i < 12; i++) await h.run("tool.execute.before", { sessionID: "loop", id: `s${i}`, tool: "save_task_notes", input: {} })
  assert.equal(await h.tail("loop"), "", "save attempts alone never trigger the reminder")
  for (let i = 0; i < 4; i++) await h.run("tool.execute.before", { sessionID: "sp", id: `w${i}`, tool: "read", input: {} })
  assert.match(await h.tail("sp"), /without saving task notes/)
  assert.equal(await h.tail("sp"), "", "not again right away")
  for (let i = 0; i < 4; i++) await h.run("tool.execute.before", { sessionID: "sp", id: `x${i}`, tool: "read", input: {} })
  assert.match(await h.tail("sp"), /without saving task notes/, "again after 4 more calls")
  await h.cleanup()
})

test("a settings change during a reload is applied by another run, never missed", async () => {
  let value = 1, runs = 0
  const seen: number[] = [], failures: unknown[] = []
  let release = () => {}
  const reload = coalesced(async () => { seen.push(value); if (++runs === 1) await new Promise<void>(resolve => { release = resolve }); if (runs === 3) throw new Error("x") }, error => failures.push(error))
  const first = reload()
  value = 2
  const second = reload(), third = reload()
  release()
  await Promise.all([first, second, third])
  assert.deepEqual(seen, [1, 2], "two calls during a run need only one more")
  await reload()
  assert.equal(failures.length, 1)
  await reload()
  assert.equal(runs, 4, "it works again after a failure")
})

test("a settings change is seen even when the file keeps the same modification time", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-settings-"))
  try {
    const store = await SettingsStore.open(directory), other = await SettingsStore.open(directory)
    const time = new Date("2026-01-01T00:00:00Z")
    for (const search of [false, true, false, true]) {
      await store.update({ search })
      await utimes(store.path, time, time)
      assert.equal(other.current().search, search)
      assert.equal(store.current().search, search)
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})
