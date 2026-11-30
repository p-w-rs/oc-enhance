import { test } from "node:test"
import assert from "node:assert/strict"
import { capabilityIndex, contentWords, cueText, familyFilter, modelPrompt, parseModelCues, parseModelRef, recent, ruleCues, skillMatches, TopOfMind } from "./topofmind.js"
import { RESUME_PROMPT } from "./notes.js"

const tools = {
  read: { description: "Read a file." }, shell: { description: "Run a command." }, skill: { description: "Load a skill." },
  read_document: { description: "Read Word (.docx), Excel, PowerPoint or PDF files as text. More detail." },
  reminder: { description: "Timers for yourself. set: wake this session later." },
  library_search: { description: "Search the reference library." },
  search_project: { description: "Find where something is described or implemented." },
}
const skills = [{ name: "gnuplot", description: "Make excellent figures with gnuplot 6, heatmaps, contours, surfaces, animations." }, { name: "pixi", description: "Use Pixi for environments." }]
const index = capabilityIndex(tools, skills)
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
const call = (name: string, input: unknown = {}) => ({ role: "assistant", content: [{ type: "tool-call", id: "c", name, input }] })

test("capability index: one line per tool and skill, without the skill tool itself", () => {
  assert.deepEqual(index.map(item => item.name), ["read", "shell", "read_document", "reminder", "library_search", "search_project", "skill:gnuplot", "skill:pixi"])
  assert.equal(index.find(item => item.name === "read_document")!.summary, "Read Word (.docx), Excel, PowerPoint or PDF files as text.")
})

test("recent: latest real user message; tools used since then; reminders and wake-ups are not user messages", () => {
  const r = recent([user("first"), call("read"), user("see docs/spec.docx please"), call("skill", { name: "pixi" }), { role: "user", content: [{ type: "text", text: "<reminder id=\"r1\">check</reminder>" }] }, user("<background-result kind=\"subagent\" sessionID=\"ses_x\" state=\"completed\" description=\"write the report\">report written</background-result>")])
  assert.equal(r.user, "see docs/spec.docx please")
  assert.deepEqual([...r.used].sort(), ["skill", "skill:pixi"])
  assert.equal(r.calls, 2)
  const notices = recent([
    user("plot the frame times"),
    user('<background-result kind="shell" id="sh_21fb39a190016qK30V9qm4avAj" state="completed" command="make">heatmap contour surface</background-result>'),
    user("<conversation-checkpoint>\nThe summary names gnuplot, pixi and odin.\n</conversation-checkpoint>"),
  ])
  assert.equal(notices.user, "plot the frame times", "background results and checkpoint summaries are not the user's words")
  assert.equal(recent([user("plot the frame times"), user(`${RESUME_PROMPT}\nInterrupted by the pause: shell.`)]).user, "plot the frame times", "nor is the Resume prompt")
})

test("rules fire for the moments they describe and not otherwise", () => {
  const names = (text: string, extra: unknown[] = []) => ruleCues(index, recent([user(text), ...extra])).map(cue => cue.name)
  assert.deepEqual(names("Summarize docs/requirements.docx for me"), ["read_document"])
  assert.deepEqual(names("Upload report.pdf to the shared folder"), [], "a document named without reading it")
  assert.deepEqual(names("Fix the smoke test", [call("read", { path: "docs/travel.docx" })]), ["read_document"], "the agent tried the plain read tool on a Word file")
  assert.deepEqual(names("Fix the smoke test", [call("read", { path: "scripts/smoke.mjs" }), { role: "tool", content: [{ type: "tool-result", result: "files: ['docs/travel.docx']" }] }]), [], "a file name in code or output is not a document to read")
  assert.deepEqual(names("Training takes about 40 minutes, check back on it"), ["reminder"])
  assert.deepEqual(names("We can look at that later"), [], "'later' alone is not a timer")
  assert.deepEqual(names("Quote the ASA statement and give a citation"), ["library_search"])
  assert.deepEqual(names("Where is the retry logic implemented?"), ["search_project"])
  assert.deepEqual(names("Where in this project do we handle retries for failed uploads?"), ["search_project"])
  assert.deepEqual(names("Find the file and fix the typo"), [], "'find the' is not a code search")
  assert.deepEqual(names("Okay, where are we at with the fleet demo?"), [], "a status question is not a code search")
  assert.deepEqual(names('"It takes about 40 minutes to build." Fine, go ahead.'), [], "quoted text is not the request")
  assert.deepEqual(names("Make a contour plot heatmap figure of this surface with gnuplot"), ["skill:gnuplot"])
  assert.deepEqual(names("Rename the variable x to y in main.ts"), [])
  assert.deepEqual(names("Fix the pixi.toml and write the report"), [], "a plain skill name mentioned in passing is not a cue")
  assert.deepEqual(names("load the pixi skill please"), ["skill:pixi"])
  assert.deepEqual(names("Summarize docs/requirements.docx", [call("read_document")]), [], "already used for this message")
  assert.deepEqual(ruleCues(capabilityIndex({ read: {} }), recent([user("open spec.docx")])), [], "only capabilities the session has")
})

test("names in quotes, after 'not' or in a question about the cues are not requests", () => {
  const many = capabilityIndex({}, [
    { name: "tensor-networks", description: "Tensor networks and decompositions: MPS, DMRG, TEBD, PEPS, contraction order, einsum paths, cotengra." },
    { name: "gnuplot", description: "Figures with gnuplot: heatmaps, contours, surfaces, violin plots, error bars." },
    { name: "zenoh", description: "Zenoh pub/sub: key expressions, queryables, routers, scouting, QoS." },
  ])
  const pick = (text: string) => ruleCues(many, recent([user(text)])).map(cue => cue.name)
  assert.deepEqual(pick('Models dismiss irrelevant cues, e.g. suggesting "tensor-networks" for a planning question.'), [])
  assert.deepEqual(pick("Why do the cues keep suggesting tensor-networks when I ask about release planning?"), [])
  assert.deepEqual(pick("Make the plot, but not with gnuplot"), [])
  assert.deepEqual(pick("Contract this MPS with tensor-networks tools"), ["skill:tensor-networks"])
  const cue = ruleCues(many, recent([user("Contract this MPS with tensor-networks tools")]))[0]!
  assert.equal(cue.strong, true, "a named skill is an instruction")
})

/** n distinct content words that no skill mentions (a long message about other things). */
const filler = (n: number) => `${Array.from({ length: n }, (_, i) => `topic${i}x`).join(" ")}.`
const realistic = capabilityIndex({}, [
  { name: "gnuplot", description: "Figures with gnuplot: heatmaps, contours, surfaces, violin plots, error bars, colorblind palettes." },
  { name: "zenoh", description: "Zenoh pub/sub: key expressions, queryables, routers, scouting, QoS, router config." },
  { name: "stats-inference", description: "Statistics: confidence intervals, effect sizes, mixed models, bootstrap, permutation tests." },
  ...["mcap", "odin", "opencv", "pixi", "iree", "tvm", "sel4", "jai", "polars", "mujoco"].map(name => ({ name, description: `The ${name} skill: build, debug and deploy ${name} programs.` })),
])

test("long messages: word matches only for a clear winner, and only as candidates; very long ones need a name", () => {
  const both = "Show heatmaps with contours and violin plots, and route key expressions to queryables with scouting."
  assert.equal(skillMatches(realistic, both).length, 2, "a short message with two clear topics: both")
  assert.deepEqual(skillMatches(realistic, `${filler(50)} ${both}`).map(m => m.name), [], "a long message with two topics: neither leads clearly")
  const one = skillMatches(realistic, `${filler(50)} Show heatmaps with contours and violin plots.`)
  assert.deepEqual(one.map(m => `${m.name}/${m.strong}`), ["skill:gnuplot/false"], "a long message with one clear topic: a match, never an instruction")
  assert.deepEqual(ruleCues(realistic, recent([user(`${filler(50)} Show heatmaps with contours and violin plots.`)])).map(c => `${c.name}/${c.candidate}`), ["skill:gnuplot/true"])
  assert.deepEqual(skillMatches(realistic, `${filler(130)} Show heatmaps with contours and violin plots.`).map(m => m.name), [], "very long: words alone never suffice")
  assert.deepEqual(skillMatches(realistic, `${filler(130)} Use gnuplot for the figure.`).map(m => m.name), ["skill:gnuplot"], "very long: a named skill still counts")
})

test("skill matching: distinctive words of the full description pick the skill; everyday requests pick none", () => {
  const many = capabilityIndex({}, [
    { name: "opencv", description: "Short first sentence. Camera calibration with ChArUco, undistort/remap images, stereo rectification, solvePnP, ArUco/AprilTag detection, optical flow." },
    { name: "polars", description: "Dataframes. Lazy queries, join_asof for aligning sensor streams, rolling windows, group_by_dynamic, streaming large parquet files." },
    { name: "mcap", description: "Robotics logs. The mcap CLI (info, doctor, filter, recover), chunks, schemas, ros2 bag record, truncated files." },
    { name: "odin", description: "The Odin language. Compiler flags, packages, foreign import of C libraries." },
    { name: "arrow", description: "Columnar memory. Parquet, IPC, Flight, zero-copy C Data Interface." },
    { name: "stats-inference", description: "Statistics. Choosing a test, effect sizes, confidence intervals, multiple comparisons." },
  ])
  const pick = (text: string) => skillMatches(many, text).map(match => match.name)
  assert.deepEqual(pick("Calibrate my camera from checkerboard photos and undistort the images"), ["skill:opencv"], "words beyond the first sentence count")
  assert.deepEqual(pick("Align two sensor streams by timestamp and compute rolling averages from parquet"), ["skill:polars"])
  assert.deepEqual(pick("How do I call a C library from Odin?"), ["skill:odin"], "the skill's full name is a strong signal")
  assert.deepEqual(pick("Draw an arrow on the slide"), [], "everyday words that are skill names are not enough")
  assert.deepEqual(pick("Make the CLI print a help message"), [], "generic programming words do not count")
  assert.deepEqual(pick("Fix the typo in the README title"), [])
  const meta = capabilityIndex({}, [
    { name: "polars", description: "Dataframes. Lazy queries, join_asof, streaming; GPU engine gaps; review query plans." },
    { name: "odin", description: "The Odin language. Monthly releases, compiler flags, high performance." },
  ])
  assert.deepEqual(skillMatches(meta, "Review everything for release quality and fill any gaps; any high quality suggestions?"), [], "everyday planning words are not evidence")
  assert.ok(contentWords("Isaac-Sim calibrations").has("isaac-sim") && contentWords("Isaac-Sim").has("isaac") && contentWords("calibrations").has("calibr"))
})

test("language families: a message naming one language gets no skill cues from another language's skills", () => {
  const langs = capabilityIndex({}, [
    { name: "odin", description: "The Odin language. Packages, compiler flags, foreign import of C libraries, procedures, defer." },
    { name: "odin-performance", description: "Odin memory. Arena allocator, temp allocator, context allocator, tracking allocator for leaks, SIMD, profiling." },
    { name: "jai", description: "The Jai language. Declarations, casts, arrays, procedures, defer, false friends, modernizing old code." },
    { name: "jai-systems", description: "Jai memory. The context, push_allocator, temporary storage, arena allocator, memory debugger for leaks, profiling." },
    { name: "gnuplot", description: "Figures. Heatmaps, contours, surfaces, frame time plots." },
  ])
  const pick = (text: string) => ruleCues(langs, recent([user(text)])).map(cue => cue.name)
  const jaiMemory = pick("How do I push a custom arena allocator into the context in Jai and check for leaks with the memory debugger?")
  assert.ok(jaiMemory.includes("skill:jai-systems"), jaiMemory.join())
  assert.ok(!jaiMemory.some(name => name.startsWith("skill:odin")), `no Odin skills for a Jai question: ${jaiMemory.join()}`)
  const odinMemory = pick("Use an arena allocator in Odin with the context allocator and a tracking allocator for leaks")
  assert.ok(odinMemory.includes("skill:odin-performance"), odinMemory.join())
  assert.ok(!odinMemory.some(name => name.startsWith("skill:jai")), `no Jai skills for an Odin question: ${odinMemory.join()}`)
  const both = pick("Port this Odin arena allocator to a Jai context allocator with temporary storage")
  assert.ok(both.some(name => name.startsWith("skill:jai")) && both.some(name => name.startsWith("skill:odin")), `naming both keeps both: ${both.join()}`)
  assert.ok(pick("In my Jai game, plot the frame times as a heatmap with gnuplot").includes("skill:gnuplot"), "skills outside any family stay")
  const allowed = familyFilter(langs, "Write it in Jai")
  assert.deepEqual(["skill:jai", "skill:jai-systems", "skill:odin", "skill:odin-performance", "skill:gnuplot", "read"].map(allowed), [true, true, false, false, true, true])
  assert.ok(familyFilter(langs, "Plot this CSV")("skill:odin"), "no family named: nothing is filtered")
})

test("cues: each at most twice per user message; model cues join from the next request, for that message only", async () => {
  const asked: string[] = []
  let reply = '{"cues": [{"name": "gnuplot", "why": "they want a figure next"}, {"name": "read", "why": "basic"}, {"name": "nope", "why": "x"}]}'
  const tom = new TopOfMind({ generate: async (_model, prompt) => { asked.push(prompt); return reply }, warn: () => {} })
  const model = parseModelRef("opencode-go/fast-1")!
  const messages = [user("Training takes about 40 minutes, check back on it")]
  assert.deepEqual(tom.cues("s", index, recent(messages), model).map(c => c.name), ["reminder"])
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(tom.cues("s", index, recent(messages), model).map(c => `${c.name}/${c.source}`), ["reminder/rule", "skill:gnuplot/model"])
  assert.deepEqual(tom.cues("s", index, recent(messages), model).map(c => c.name), ["skill:gnuplot"], "reminder shown twice already")
  assert.deepEqual(tom.cues("s", index, recent(messages), model).map(c => c.name), [])
  assert.equal(asked.length, 1, "one model request per user message")
  assert.match(asked[0]!, /- reminder: Timers for yourself\./)
  assert.match(asked[0]!, /If unsure, leave it out/)
  assert.equal(tom.last("s")!.cues[0]!.name, "skill:gnuplot")
  assert.deepEqual(tom.cues("s", index, recent([...messages, call("shell"), user("Thanks, that is all")]), model).map(c => c.name), [], "an answer for an earlier message is not reused")
  assert.equal(tom.health("opencode-go/fast-1")?.ok, true)
  reply = "garbage"
  assert.deepEqual(tom.cues("t", index, recent([user("Where is the config parser implemented?")]), model).map(c => c.name), ["search_project"])
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(tom.health("opencode-go/fast-1")?.ok, false, "an unreadable answer counts as a failure")
  assert.match(tom.health("opencode-go/fast-1")!.error!, /no JSON answer/)
})

test("a skill matched by words alone is a candidate: shown only when the fast model confirms it", async () => {
  const many = capabilityIndex({}, [
    { name: "gnuplot", description: "Figures with gnuplot: heatmaps, contours, surfaces, violin plots, error bars, colorblind palettes." },
    { name: "zenoh", description: "Zenoh pub/sub: key expressions, queryables, routers, scouting, QoS." },
    ...["mcap", "odin", "opencv", "pixi", "iree", "tvm", "sel4", "jai"].map(name => ({ name, description: `The ${name} skill: build, debug and deploy ${name} programs.` })),
  ])
  const weak = [user("Draw heatmaps with contours and violin plots for the results")]
  const rules = ruleCues(many, recent(weak))
  assert.deepEqual(rules.map(c => `${c.name}/${c.candidate}`), ["skill:gnuplot/true"], "the rules find it, as a candidate")
  let reply = '{"cues": []}'
  const asked: string[] = []
  const tom = new TopOfMind({ generate: async (_model, prompt) => { asked.push(prompt); return reply }, warn: () => {} })
  const model = parseModelRef("p/m")!
  assert.deepEqual(new TopOfMind({ generate: async () => reply, warn: () => {} }).cues("r", many, recent(weak)).map(c => c.name), [], "rules only: never shown")
  assert.deepEqual(tom.cues("v", many, recent(weak), model).map(c => c.name), [], "not before the model answered")
  assert.match(asked[0]!, /Keyword rules proposed skill:gnuplot/)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(tom.cues("v", many, recent(weak), model).map(c => c.name), [], "the model saw no need")
  reply = '{"cues": [{"name": "gnuplot", "why": "they want figures"}]}'
  const again = [user("Draw heatmaps with contours and violin plots for the results, please")]
  tom.cues("w", many, recent(again), model)
  await new Promise(resolve => setTimeout(resolve, 10))
  const kept = tom.cues("w", many, recent(again), model)
  assert.deepEqual(kept.map(c => `${c.name}/${c.strong}`), ["skill:gnuplot/true"], "confirmed: worded as an instruction")
  const strong = ruleCues(many, recent([user("Draw heatmaps with contours and violin plots, error bars and colorblind palettes")]))
  assert.deepEqual(strong.map(c => `${c.name}/${c.strong}`), ["skill:gnuplot/true"], "a strong, focused match is shown by the rules alone")
  const named = (text: string) => ruleCues(many, recent([user(text)])).map(c => `${c.name}/${c.strong ? "shown" : "candidate"}`)
  assert.deepEqual(named("Plot it with gnuplot"), ["skill:gnuplot/shown"])
  assert.deepEqual(named(`${filler(110)} Also the gnuplot figure.`), ["skill:gnuplot/candidate"], "named in a long discussion: the model decides")
})

test("a failing model is left alone for a while; test() records the result", async () => {
  let calls = 0
  const tom = new TopOfMind({ generate: async () => { calls++; throw new Error("Model not found: p/gone") }, warn: () => {} })
  const model = parseModelRef("p/gone")!
  tom.cues("a", index, recent([user("hello")]), model)
  await new Promise(resolve => setTimeout(resolve, 10))
  tom.cues("b", index, recent([user("another message")]), model)
  assert.equal(calls, 1, "no new requests during the backoff")
  assert.match(tom.health("p/gone")!.error!, /Model not found/)
  const ok = new TopOfMind({ generate: async () => '{"cues": []}', warn: () => {} })
  assert.equal((await ok.test(parseModelRef("p/fine")!)).ok, true)
})

test("model answers are validated; refs and text formats", () => {
  assert.deepEqual(parseModelCues("```json\n{\"cues\":[{\"name\":\"pixi\",\"why\":\"env setup\"}]}\n```", index), [{ name: "skill:pixi", why: "env setup", source: "model" }])
  assert.equal(parseModelCues("no", index), undefined)
  assert.deepEqual(parseModelCues('{"cues": []}', index), [])
  assert.deepEqual(parseModelRef("opencode-go/deepseek-v4.1-flash"), { providerID: "opencode-go", id: "deepseek-v4.1-flash" })
  assert.deepEqual(parseModelRef("huggingface/Qwen/Qwen3.8-27B"), { providerID: "huggingface", id: "Qwen/Qwen3.8-27B" })
  assert.equal(parseModelRef(""), undefined)
  assert.match(cueText([{ name: "skill:pixi", why: "w", source: "model" }]), /^Top of mind \(oc-enhance; hints for this step, ignore any that do not fit\):\n- skill pixi: w$/)
  assert.match(cueText([{ name: "skill:pixi", why: "envs", source: "rule", strong: true }, { name: "reminder", why: "r", source: "rule" }]), /^Load this skill with the skill tool before you start .*\n- pixi: envs\n\nTop of mind .*\n- reminder: r$/)
  assert.match(cueText([{ name: "skill:gnuplot", why: "figures", source: "rule", matched: true }]), /^Top of mind .*\n- skill gnuplot: figures$/, "a word match alone is a hint")
  assert.match(modelPrompt(index, recent([user("hi")])), /Answer with JSON only/)
})
