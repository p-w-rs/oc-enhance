import { test } from "node:test"
import assert from "node:assert/strict"
import { parsePatterns } from "./rpc.js"
import { DEFAULTS, matchesModel, normalizeSettings } from "./settings.js"

test("models whose sessions get hinted skills loaded: patterns, kept clean", () => {
  assert.deepEqual(DEFAULTS.autoLoadSkills, [], "off by default")
  assert.deepEqual(normalizeSettings({ autoLoadSkills: [" local/* ", "local/*", "", "has space", 7, "x".repeat(201), "*nemotron*"] }).autoLoadSkills, ["local/*", "*nemotron*"])
  assert.deepEqual(normalizeSettings({ autoLoadSkills: "local/*" }).autoLoadSkills, [], "not a list: the previous value stays")
  assert.equal(normalizeSettings({ autoLoadSkills: Array.from({ length: 30 }, (_, i) => `p${i}/*`) }).autoLoadSkills.length, 20)
  assert.deepEqual(parsePatterns("local/*, *nemotron*  open-claude/claude-haiku-5-5"), ["local/*", "*nemotron*", "open-claude/claude-haiku-5-5"])
  assert.deepEqual(parsePatterns(" "), [])
})

test("model patterns: * and ?, any case; a pattern without a provider matches the model id", () => {
  assert.ok(matchesModel(["local/*"], "local/nemotron-3.5-lightning"))
  assert.ok(matchesModel(["*nemotron*"], "local/Nemotron-3.5-Lightning"), "case does not matter")
  assert.ok(matchesModel(["nemotron-3.?-lightning"], "local/nemotron-3.5-lightning"), "the id alone")
  assert.ok(!matchesModel(["local/*"], "open-claude/claude-haiku-5-5"))
  assert.ok(!matchesModel(["claude"], "open-claude/claude-haiku-5-5"), "a whole match, not a part")
  assert.ok(!matchesModel([], "local/x"))
  assert.ok(matchesModel(["open-claude/claude-haiku-5-5"], "open-claude/claude-haiku-5-5"), "an exact model")
  assert.ok(!matchesModel(["a.b/*"], "aXb/model"), "dots are literal")
})

test("the fast model: automatic, one model, or none; anything else keeps the previous value", () => {
  const set = (value: unknown, before = "a/b") => normalizeSettings({ topOfMindModel: value }, { ...DEFAULTS, topOfMindModel: before }).topOfMindModel
  assert.equal(set(" auto "), "auto")
  assert.equal(set(""), "")
  assert.equal(set("p/m"), "p/m")
  assert.equal(set("automatic"), "a/b")
})
