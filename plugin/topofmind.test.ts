import { test } from "node:test"
import assert from "node:assert/strict"
import { capabilityIndex, contentWords, cueText, familyFilter, modelPrompt, parseModelCues, parseModelRef, recent, ruleCues, skillMatches, TopOfMind } from "./topofmind.js"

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
  const r = recent([user("first"), call("read"), user("see docs/spec.docx please"), call("skill", { name: "pixi" }), { role: "user", content: [{ type: "text", text: "<reminder id=\"r1\">check</reminder>" }] }, user("<subagent sessionID=\"x\" state=\"completed\">report written</subagent>")])
  assert.equal(r.user, "see docs/spec.docx please")
  assert.deepEqual([...r.used].sort(), ["skill", "skill:pixi"])
  assert.equal(r.calls, 2)
  const notices = recent([
    user("plot the frame times"),
    user('<background-result kind="shell" id="sh_21fb39a190016qK30V9qm4avAj" state="completed" command="make">heatmap contour surface</background-result>'),
    user('<shell id="sh_21fa2f66a001AQFe8Y0XVAg6PB" state="completed" command="ls">out</shell>'),
    user("<conversation-checkpoint>\nThe summary names gnuplot, pixi and odin.\n</conversation-checkpoint>"),
  ])
  assert.equal(notices.user, "plot the frame times", "background results and checkpoint summaries are not the user's words")
})

test("rules fire for the moments they describe and not otherwise", () => {
  const names = (text: string, extra: unknown[] = []) => ruleCues(index, recent([user(text), ...extra])).map(cue => cue.name)
  assert.deepEqual(names("Summarize docs/requirements.docx for me"), ["read_document"])
  assert.deepEqual(names("Training takes about 40 minutes, check back on it"), ["reminder"])
  assert.deepEqual(names("Quote the ASA statement and give a citation"), ["library_search"])
  assert.deepEqual(names("Where is the retry logic implemented?"), ["search_project"])
  assert.deepEqual(names("Make a contour plot heatmap figure of this surface with gnuplot"), ["skill:gnuplot"])
  assert.deepEqual(names("Rename the variable x to y in main.ts"), [])
  assert.deepEqual(names("Fix the pixi.toml and write the report"), [], "a plain skill name mentioned in passing is not a cue")
  assert.deepEqual(names("load the pixi skill please"), ["skill:pixi"])
  assert.deepEqual(names("Summarize docs/requirements.docx", [call("read_document")]), [], "already used for this message")
  assert.deepEqual(ruleCues(capabilityIndex({ read: {} }), recent([user("open spec.docx")])), [], "only capabilities the session has")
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

test("cues: each at most twice per user message; model cues join from the next request; model failure falls back to rules", async () => {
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
  assert.equal(tom.last("s")!.cues[0]!.name, "skill:gnuplot")
  reply = "garbage"
  assert.deepEqual(tom.cues("t", index, recent([user("Where is the parser?")]), model).map(c => c.name), ["search_project"])
})

test("model answers are validated; refs and text formats", () => {
  assert.deepEqual(parseModelCues("```json\n{\"cues\":[{\"name\":\"pixi\",\"why\":\"env setup\"}]}\n```", index), [{ name: "skill:pixi", why: "env setup", source: "model" }])
  assert.deepEqual(parseModelCues("no", index), [])
  assert.deepEqual(parseModelRef("opencode-go/deepseek-v4.1-flash"), { providerID: "opencode-go", id: "deepseek-v4.1-flash" })
  assert.deepEqual(parseModelRef("huggingface/Qwen/Qwen3.8-27B"), { providerID: "huggingface", id: "Qwen/Qwen3.8-27B" })
  assert.equal(parseModelRef(""), undefined)
  assert.match(cueText([{ name: "skill:pixi", why: "w", source: "model" }]), /^Top of mind for this step .*\n- skill pixi: w$/)
  assert.match(cueText([{ name: "skill:pixi", why: "load the pixi skill: envs", source: "rule" }, { name: "reminder", why: "r", source: "rule" }]), /^Before you start, load this skill with the skill tool .*\n- pixi: envs\n\nTop of mind for this step .*\n- reminder: r$/)
  assert.match(modelPrompt(index, recent([user("hi")])), /Answer with JSON only/)
})
