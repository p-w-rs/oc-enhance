import { test } from "node:test"
import assert from "node:assert/strict"
import { asksForFacts, capabilityIndex, contentWords, cueText, familyFilter, modelPrompt, parseModelCues, parseModelRef, recent, requestText, ruleCues, skillMatches, storedSkills, smallModel, TopOfMind, skillKeywords } from "./topofmind.js"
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

test("names that are also something else need to be named as a thing to use, or other words of the skill", () => {
  const named = capabilityIndex({}, [
    { name: "odin", description: "The Odin language. Packages, compiler flags, foreign import of C libraries, procedures, defer." },
    { name: "jai", description: "The Jai language. Declarations, casts, arrays, procedures, polymorphism, metaprogramming." },
    { name: "dora", description: "dora-rs dataflows. Nodes, operators, YAML dataflow files, zero-copy shared memory." },
    { name: "gnuplot", description: "Figures with gnuplot: heatmaps, contours, surfaces." },
  ])
  const cues = (text: string) => ruleCues(named, recent([user(text)])).filter(c => c.name.startsWith("skill:")).map(c => `${c.name.slice(6)}/${c.strong ? "load" : "ask"}`)
  assert.deepEqual(cues("In Norse mythology, why did Odin give up an eye?"), ["odin/ask"], "a god: only the fast model may confirm it")
  assert.deepEqual(cues("My colleague Jai is leaving the team next week."), ["jai/ask"])
  assert.deepEqual(cues("Our DORA dashboard shows the change failure rate jumped."), ["dora/ask"])
  assert.deepEqual(cues("How do I call a C library from Odin?"), ["odin/load"], "'from Odin': the language")
  assert.deepEqual(cues("Odin code: why does defer run twice?"), ["odin/load"], "'Odin code'")
  assert.deepEqual(cues("load the jai skill please"), ["jai/load"], "'load the jai skill'")
  assert.deepEqual(cues("Jai polymorphism with metaprogramming: how do I bake a procedure?"), ["jai/load"], "other words of the skill")
  assert.deepEqual(cues("Plot it with gnuplot"), ["gnuplot/load"], "other names are unchanged")
})

test("model-first: the first request of a message waits briefly for the model when a skill was found by words alone", async () => {
  const many = capabilityIndex({}, [
    { name: "gnuplot", description: "Figures with gnuplot: heatmaps, contours, surfaces, violin plots, error bars, colorblind palettes." },
    { name: "zenoh", description: "Zenoh pub/sub: key expressions, queryables, routers, scouting, QoS." },
    ...["mcap", "odin", "opencv", "pixi", "iree", "tvm", "sel4", "jai"].map(name => ({ name, description: `The ${name} skill: build, debug and deploy ${name} programs.` })),
  ])
  const model = parseModelRef("p/m")!
  const confirm = '{"cues": [{"name": "gnuplot", "why": "they want figures"}]}'
  const weak = [user("Draw heatmaps with contours and violin plots for the results")]
  const later = (ms: number, value: string) => new Promise<string>(resolve => setTimeout(() => resolve(value), ms))
  // A quick model: its answer counts at the first request.
  const quick = new TopOfMind({ generate: () => later(5, confirm), warn: () => {} })
  assert.deepEqual((await quick.cuesWaiting("mf1", many, recent(weak), model)).map(c => `${c.name}/${c.strong}`), ["skill:gnuplot/true"])
  // A slow model: the rules alone after the wait (a candidate is not shown), and its answer still counts later.
  const slow = new TopOfMind({ generate: () => later(80, confirm), warn: () => {} })
  assert.deepEqual((await slow.cuesWaiting("mf2", many, recent(weak), model, 10)).map(c => c.name), [])
  await later(100, "")
  assert.deepEqual((await slow.cuesWaiting("mf2", many, recent(weak), model, 10)).map(c => c.name), ["skill:gnuplot"], "next request")
  // No word-matched skill: no wait, even with a model that never answers.
  let asked = 0
  const hung = new TopOfMind({ generate: () => { asked++; return new Promise<string>(() => {}) }, warn: () => {} })
  const reminder = [user("Training takes about 40 minutes, check back on it")]
  const result = await Promise.race([hung.cuesWaiting("mf3", index, recent(reminder), model), later(200, "hung")])
  assert.notEqual(result, "hung", "no skill found by words: the request does not wait")
  assert.equal(asked, 1, "the model is still asked in the background")
  // Only the first request of a message waits.
  const second = await Promise.race([hung.cuesWaiting("mf4", many, recent(weak), model, 50), later(400, "hung")])
  assert.notEqual(second, "hung", "the first request waits at most its limit")
  const third = await Promise.race([hung.cuesWaiting("mf4", many, recent([...weak, call("read")]), model, 5000), later(200, "hung")])
  assert.notEqual(third, "hung", "later requests of the same message do not wait")
})

test("skills to load with a message: strong first hints, without using up the message's hints or asking twice", async () => {
  const many = capabilityIndex({ library_search: { description: "Search the reference library." } }, [
    { name: "gnuplot", description: "Figures with gnuplot: heatmaps, contours, surfaces, violin plots, error bars, colorblind palettes." },
    { name: "zenoh", description: "Zenoh pub/sub: key expressions, queryables, routers, scouting, QoS." },
    ...["mcap", "odin", "opencv", "pixi"].map(name => ({ name, description: `The ${name} skill: build, debug and deploy ${name} programs.` })),
  ])
  const asked: string[] = []
  const tom = new TopOfMind({ generate: async (_model, prompt) => { asked.push(prompt); return '{"cues": [{"name": "gnuplot", "why": "figures"}]}' }, warn: () => {} })
  const model = parseModelRef("p/m")!
  const text = "Draw heatmaps with contours and violin plots, error bars and colorblind palettes"
  assert.deepEqual(await tom.skillsToLoad("sl", many, text, model), ["gnuplot"])
  assert.deepEqual(await tom.skillsToLoad("sl2", many, "Draw heatmaps with contours and violin plots for the results", model), ["gnuplot"], "a candidate the model confirms")
  assert.deepEqual(await tom.skillsToLoad("sl3", many, "Rename the variable x to y in main.ts", model), [])
  assert.deepEqual(await new TopOfMind({ generate: async () => '{"cues": []}', warn: () => {} }).skillsToLoad("sl4", many, "Draw heatmaps with contours and violin plots for the results", model), [], "the model said no")
  const before = asked.length
  const first = tom.cues("sl", many, recent([user(text)]), model)
  assert.deepEqual(first.map(c => c.name), ["skill:gnuplot"], "the hint is still shown at the first request")
  assert.equal(asked.length, before, "the context request does not ask the model again")
})

test("loaded skills: their text is not the user's words, and they count as used", () => {
  const loaded = '<skill_content name="gnuplot">\n# gnuplot\nheatmaps, contours, palettes …\n</skill_content>'
  const separate = recent([{ role: "user", content: [{ type: "text", text: loaded }] }, user("Plot the frame times as a heatmap")])
  assert.equal(separate.user, "Plot the frame times as a heatmap")
  assert.ok(separate.used.has("skill:gnuplot"))
  const together = recent([{ role: "user", content: [{ type: "text", text: "Plot the frame times as a heatmap" }, { type: "text", text: loaded }] }])
  assert.equal(together.user, "Plot the frame times as a heatmap")
  assert.ok(together.used.has("skill:gnuplot"))
  assert.match(together.text, /\[skill gnuplot loaded\]/)
  assert.doesNotMatch(together.text, /palettes/, "the skill's text stays out of the model's view of the conversation")
  assert.deepEqual(ruleCues(index, together).filter(c => c.name === "skill:gnuplot"), [], "no hint to load it again")
})

test("skills a session's stored messages hold", () => {
  assert.equal(storedSkills(undefined), undefined, "unreadable")
  assert.equal(storedSkills({ error: "x" }), undefined)
  const tool = (name: string, status: string, input: unknown) => ({ type: "tool", name, state: { status, input } })
  const messages = [
    { type: "skill", skill: "zenoh", name: "zenoh", text: "---\nname: zenoh" },
    { type: "user", text: "hi", skills: [{ id: "pixi", name: "pixi" }] },
    { type: "assistant", content: [tool("skill", "completed", { name: "mcap" }), tool("skill", "running", { id: "odin" }), tool("skill", "error", { name: "opencv" }), tool("skill", "streaming", '{"name":"gnu'), tool("read", "completed", { name: "dora" })] },
  ]
  assert.deepEqual([...storedSkills(messages)!].sort(), ["mcap", "odin", "pixi", "zenoh"])
  assert.deepEqual([...storedSkills({ data: messages.slice(0, 1) })!], ["zenoh"])
})

test("a skill already in the conversation gets no hint to load it again", async () => {
  // The shapes OpenCode 2.5.1 sends: a skill tool call, its result in a tool message, then a later user message.
  const loadCall = (id: string, callID = "toolu_1") => ({ role: "assistant", content: [{ type: "reasoning", text: "" }, { type: "tool-call", id: callID, name: "skill", input: { id } }] })
  const loadResult = (result: unknown, callID = "toolu_1") => ({ role: "tool", content: [{ type: "tool-result", id: callID, name: "skill", result }] })
  const shown = (name: string) => ({ type: "text", value: `<skill_content name="${name}">\n# Skill: ${name}\n\nheatmaps, contours, palettes …\n</skill_content>` })
  const answer = { role: "assistant", content: [{ type: "text", text: "Here is the heatmap." }] }
  const later = user("Now plot the memory use with gnuplot as a heatmap too")
  const skillNames = (r: ReturnType<typeof recent>) => ruleCues(index, r).filter(c => c.name.startsWith("skill:")).map(c => c.name)
  assert.deepEqual(skillNames(recent([later])), ["skill:gnuplot"], "a fresh session still gets the hint")
  const earlier = recent([user("Plot the frame times with gnuplot as a heatmap"), loadCall("gnuplot"), loadResult(shown("gnuplot")), answer, later])
  assert.ok(earlier.loaded?.has("skill:gnuplot"))
  assert.equal(earlier.user, "Now plot the memory use with gnuplot as a heatmap too")
  assert.deepEqual(skillNames(earlier), [], "loaded in an earlier turn: its text is still in the conversation")
  assert.deepEqual(earlier.used.size, 0, "nothing used since the latest message (the fast model sees the same as before)")
  assert.match(earlier.text, /\[skill gnuplot loaded\]/)
  assert.doesNotMatch(earlier.text, /palettes/, "the skill's text stays out of the fast model's view")
  const failed = recent([user("Plot the frame times with gnuplot"), loadCall("gnuplot"), loadResult({ type: "error", value: "Skill not found" }), answer, later])
  assert.deepEqual(skillNames(failed), ["skill:gnuplot"], "a load that failed loaded nothing")
  const byName = recent([user("Plot it"), loadCall("gnu-x", "t2"), loadResult(shown("gnuplot"), "t2"), answer, later])
  assert.deepEqual(skillNames(byName), [], "the name the skill's text shows counts too")
  // OpenCode's own skill action adds the skill's file as a message: not the user's words, but the skill is there.
  const file = { role: "user", content: [{ type: "text", text: "---\nname: gnuplot\ndescription: Make excellent figures with gnuplot 6.\n---\n\n# gnuplot\nheatmaps, contours, palettes …" }] }
  const activated = recent([file, later], ["gnuplot", "pixi"])
  assert.equal(activated.user, "Now plot the memory use with gnuplot as a heatmap too")
  assert.deepEqual(skillNames(activated), [])
  assert.match(activated.text, /^user: \[skill gnuplot loaded\]/)
  const resumed = recent([user("hello"), answer, file], ["gnuplot"])
  assert.equal(resumed.user, "hello", "a skill activated as the last message is not the request")
  assert.equal(recent([file, later]).loaded?.has("skill:gnuplot"), false, "only for skills the session has")
  const pasted = recent([user("---\nname: my-notes\ndescription: what I tried\n---\nPlot the frame times with gnuplot")], ["gnuplot"])
  assert.match(pasted.user, /^---\nname: my-notes/, "a pasted file that is no skill of the session stays the user's words")
  assert.deepEqual(skillNames(pasted), ["skill:gnuplot"])
  // A skill that came with an earlier message, named by its display name.
  const withOpencode = capabilityIndex({ skill: {} }, [{ name: "opencode", description: "Questions about OpenCode itself: config, plugins, agents, skills." }])
  const mentioned = recent([{ role: "user", content: [{ type: "text", text: "Explain the config" }, { type: "text", text: '<skill_content name="OpenCode">\n# OpenCode\n…\n</skill_content>' }] }, answer, user("How do I configure OpenCode plugins in the opencode skill's way?")], ["opencode"])
  assert.ok(mentioned.loaded?.has("skill:opencode"))
  assert.deepEqual(ruleCues(withOpencode, mentioned).map(c => c.name), [])
  // The fast model's suggestion of a skill already there is dropped as well.
  const tom = new TopOfMind({ generate: async () => '{"cues": [{"name": "gnuplot", "why": "figures"}, {"name": "reminder", "why": "the render takes an hour"}]}', warn: () => {} })
  const model = parseModelRef("p/m")!
  const quiet = [user("Plot it"), loadCall("gnuplot"), loadResult(shown("gnuplot")), answer, user("Render the report for the review")]
  await tom.cuesWaiting("loaded-1", index, recent(quiet), model)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(tom.cues("loaded-1", index, recent(quiet), model).map(c => c.name), ["reminder"])
})

test("a question for exact facts gets the reference library, after any skill", () => {
  const names = (text: string, extra: unknown[] = []) => ruleCues(index, recent([user(text), ...extra])).map(cue => cue.name)
  assert.deepEqual(names("Which config key sets the lease time in Zenoh 1.10, and what is its default?"), ["library_search"])
  assert.deepEqual(names("Which option sets the contour levels for heatmaps in gnuplot 6.0?"), ["skill:gnuplot", "library_search"], "after the skill")
  // The citation rule keeps its place among the rules; the agent still reads the skill to load first.
  const cited = ruleCues(index, recent([user("What does the gnuplot 6 manual say about contour levels and heatmaps?")]))
  assert.deepEqual(cited.map(cue => cue.name).sort(), ["library_search", "skill:gnuplot"])
  assert.match(cueText(cited), /^Load this skill with the skill tool before you start .*\n- gnuplot: [^\n]*\n\nTop of mind .*\n- library_search: /)
  assert.deepEqual(names("Fix the typo in the README title."), [])
  assert.deepEqual(names("Training takes about 2.5 hours, check back on it"), ["reminder"], "'2.5 hours' is no version")
  assert.ok(!names("Which flag turns on verbose output in pixi 0.84?", [call("library_search")]).includes("library_search"), "already searched for this message")
  assert.ok(asksForFacts(requestText("In SDL 3.4, what does passing NULL as the path mean?")))
  assert.ok(!asksForFacts(requestText("Use SDL 3.4 for the window.")), "not a question")
  assert.ok(!asksForFacts(requestText("Can you review the PR?")), "a question, but not for exact facts")
  assert.match(cueText(ruleCues(index, recent([user("What is the default value of the lease in Zenoh 1.10?")]))), /library_search: a question for exact facts/)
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

test("a skill's keywords line helps matching but is not shown", () => {
  const file = "---\nname: wire\ndescription: Messages between robots. Load before sending any.\nkeywords: zenohd, queryable, liveliness\n---\n\nkeywords: not this\n"
  assert.equal(skillKeywords(file), "zenohd, queryable, liveliness")
  assert.equal(skillKeywords("---\nname: a\ndescription: b\n---\nkeywords: body text\n"), undefined)
  assert.equal(skillKeywords(undefined), undefined)
  const others = Array.from({ length: 8 }, (_, i) => ({ name: `other${i}`, description: `Thing number ${i}.` }))
  const message = "My zenohd queryable loses its liveliness token"
  const names = (keywords?: string) => ruleCues(capabilityIndex({}, [{ name: "wire", description: "Messages between robots.", ...(keywords && { keywords }) }, ...others]), recent([user(message)]))
  assert.deepEqual(names(), [])
  const [cue] = names(skillKeywords(file))
  assert.equal(cue?.name, "skill:wire")
  assert.equal(capabilityIndex({}, [{ name: "wire", description: "Messages between robots.", keywords: "zenohd" }])[0]!.summary, "Messages between robots.")
})

test("a provider's small model: OpenCode's family order, the newest of a family, only usable models", () => {
  const models = [
    { providerID: "g", id: "flash", family: "gemini-flash" }, { providerID: "g", id: "lite-off", family: "gemini-flash-lite", enabled: false },
    { providerID: "g", id: "lite-old", family: "gemini-flash-lite", status: "deprecated" }, { providerID: "g", id: "lite", family: "gemini-flash-lite", status: "active", enabled: true },
    { providerID: "g", id: "lite-2", family: "gemini-flash-lite" }, { providerID: "c", id: "opus", family: "claude-opus" },
  ]
  assert.deepEqual(smallModel(models, "g"), { providerID: "g", id: "lite" })
  assert.equal(smallModel(models, "c"), undefined)
  assert.equal(smallModel(models, undefined), undefined)
})
