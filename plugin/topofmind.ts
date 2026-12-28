// Top of mind: in long chats agents forget capabilities they have (a tool for Office files, reminders, a skill, the
// reference library). Each model request gets at most a few short cues for the capabilities this moment calls for,
// chosen from the session's own tools and skills (OpenCode's built-ins, every plugin, MCP) by rules and, if the user
// picked one in Settings, a fast model that runs in the background. The model delays a request only at the first one of
// a user message whose rules found a skill by its words alone: then it gets up to 6 s to confirm (see cuesWaiting).
// An irrelevant cue costs more than a missing one (it distracts, and weaker models follow it), so the rules show a skill
// only when the user names it or the request clearly matches it (then as an instruction to load it). Weaker word
// matches, which on real conversations were right about one time in ten, are shown only when the fast model confirms
// them. Quoted, negated and "why was X suggested" mentions are not requests. The skill cues for a user message are
// fixed at its first request (no weaker ones fill in later), each is shown at most twice, and the fast model's answer
// counts only for the message it was asked about.

export interface Capability { readonly name: string; readonly kind: "tool" | "skill"; readonly summary: string; /** The full description and keywords (skills), for matching. */ readonly detail?: string }
export interface Cue {
  readonly name: string
  readonly why: string
  readonly source: "rule" | "model"
  /** Worded as an instruction: a skill the user named, or a strong, focused match. */
  readonly strong?: boolean
  /** A skill matched by shared words only (the fast model may overrule it). */
  readonly matched?: boolean
  /** Too weak to show on its own: shown only when the fast model, asked about this message, picks it too. */
  readonly candidate?: boolean
}

/** One line per capability: the tool's or skill's own description, first sentence. */
export function capabilityIndex(tools: Record<string, { description?: string }> | undefined, skills: readonly { name: string; description?: string; keywords?: string }[] = []): Capability[] {
  const first = (text = "") => { const line = text.replace(/\s+/g, " ").trim(); const end = line.search(/(?<=[.!?])\s/); return (end > 0 ? line.slice(0, end) : line).slice(0, 180) }
  return [
    ...Object.entries(tools ?? {}).filter(([name]) => name !== "skill").map(([name, tool]) => ({ name, kind: "tool" as const, summary: first(tool.description) })),
    ...skills.map(skill => ({ name: `skill:${skill.name}`, kind: "skill" as const, summary: first(skill.description), detail: `${skill.description ?? ""} ${skill.keywords ?? ""}`.replace(/\s+/g, " ").trim().slice(0, 4000) })),
  ]
}

/**
 * The `keywords:` line of a skill's front matter: terms for matching only. The description goes to the model with every
 * request, so it stays short; the keywords do not.
 */
export function skillKeywords(content: unknown): string | undefined {
  if (typeof content !== "string") return undefined
  const head = /^\s*---\r?\n([\s\S]{0,8000}?)\r?\n---[ \t]*(\r?\n|$)/.exec(content)?.[1]
  return head ? /^keywords:[ \t]*(\S.*)$/m.exec(head)?.[1]?.trim() : undefined
}

export interface Recent {
  /** The latest message from the user (empty when there is none). */
  readonly user: string
  /** The recent conversation as plain text, newest last, for the model. */
  readonly text: string
  /** Recent tool calls and results (not the user's words), for rules about the moment. */
  readonly activity: string
  /** Capabilities used since the latest user message ("read_document", "skill:pixi"). */
  readonly used: ReadonlySet<string>
  /** Skills whose text is anywhere in the visible conversation ("skill:pixi", lowercase): no hint to load them. */
  readonly loaded?: ReadonlySet<string>
  /** Tool calls in the whole visible conversation. */
  readonly calls: number
}

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map(part => {
    const value = part as Record<string, unknown>
    if (typeof value.text === "string") return value.text
    if (value.type === "tool-call") return `[called ${String(value.name)}${value.input ? ` ${JSON.stringify(value.input).slice(0, 200)}` : ""}]`
    if (value.type === "tool-result") return `[result ${typeof value.result === "string" ? value.result.slice(0, 300) : JSON.stringify(value.result ?? value.output ?? "").slice(0, 300)}]`
    return ""
  }).filter(Boolean).join("\n")
}

/**
 * Messages that arrive as user-role text but are not the user's words: reminders, background results, checkpoints, and
 * the prompt oc-enhance sends when the user resumes a paused session.
 */
const NOTICE = /^\s*(<(reminder|background-result|conversation-checkpoint)\b|Resume the paused task\. Check your task notes)/

// A skill's text loaded with a message or by the skill tool: not the user's words, but a sign the skill is in use.
const SKILL_BLOCK = /<skill_content\b[^>]*>[\s\S]*?(<\/skill_content>|$)/g
const SKILL_NAME = /<skill_content\b[^>]*\bname="([^"]+)"/g
const SKILL_SHOWN = /<skill_content\b[^>]*\bname="([^"]+)"/
const userText = (content: unknown) => textOf(content).replace(SKILL_BLOCK, " ").trim()
/** How a skill is named in the sets of loaded skills: its id, or its display name ("OpenCode" for opencode). */
const skillKey = (name: string) => `skill:${name.trim().toLowerCase().replace(/\s+/g, "-")}`
/** A capability the conversation has: used since the latest user message, or a skill whose text it holds. */
const inUse = (recent: Recent, name: string) => recent.used.has(name) || !!recent.loaded?.has(name.toLowerCase())

/** A message's first text (a skill's file comes as one text part; no need to join a long message's parts). */
const firstText = (content: unknown): string => {
  if (typeof content === "string") return content
  const part = Array.isArray(content) ? content.find(item => typeof (item as { text?: unknown })?.text === "string") : undefined
  return part ? (part as { text: string }).text : ""
}

/** The text of a tool result (empty for an error). */
const resultText = (result: unknown): string => {
  if (typeof result === "string") return result
  const value = result as { type?: unknown; value?: unknown } | undefined
  if (!value || value.type === "error") return ""
  if (typeof value.value === "string") return value.value
  if (Array.isArray(value.value)) return value.value.map(part => typeof (part as { text?: unknown })?.text === "string" ? (part as { text: string }).text : "").join("\n")
  return ""
}

/**
 * The skill (key) a message is when it is a skill's own file, front matter first: how OpenCode's "Activate skill"
 * puts a skill into the conversation. Only for skills the session has (`known`), so a pasted file stays the user's.
 */
function activatedSkill(text: string, known: ReadonlySet<string>): string | undefined {
  if (!known.size) return undefined
  const head = /^\s*---\r?\n([\s\S]{0,8000}?)\r?\n---[ \t]*(\r?\n|$)/.exec(text)?.[1]
  const name = head && /^description:/m.test(head) ? /^name:[ \t]*["']?([^"'\r\n]+?)["']?[ \t]*$/m.exec(head)?.[1] : undefined
  const key = name ? skillKey(name) : undefined
  return key && known.has(key) ? key : undefined
}

/** The key of a user message: cues, counts and the fast model's answer belong to one message. */
export const messageKey = (user: string) => `${user.length}:${user.slice(0, 200)}`

/** Every skill the conversation has loaded: by the skill tool, or with a message. */
export function loadedSkills(messages: unknown): Set<string> {
  const loaded = new Set<string>()
  for (const message of Array.isArray(messages) ? messages as { content?: unknown }[] : []) {
    if (Array.isArray(message.content)) for (const part of message.content as Record<string, unknown>[]) {
      const input = part.input as Record<string, unknown> | undefined
      if (part.type === "tool-call" && part.name === "skill" && input) loaded.add(String(input.name ?? input.id ?? ""))
    }
    for (const match of textOf(message.content).matchAll(SKILL_NAME)) loaded.add(match[1]!)
  }
  loaded.delete("")
  return loaded
}

/**
 * Every skill in a session's stored messages (OpenCode's session context: the messages after the last compaction):
 * skill messages from OpenCode's own skill action, skills that came with a user message, and skill tool calls that
 * did not fail. Undefined when the messages can't be read.
 */
export function storedSkills(messages: unknown): Set<string> | undefined {
  const data = (messages as { data?: unknown } | null | undefined)?.data
  const list = Array.isArray(messages) ? messages : Array.isArray(data) ? data : undefined
  if (!list) return undefined
  const skills = new Set<string>()
  for (const message of list as Record<string, unknown>[]) {
    if (!message || typeof message !== "object") continue
    if (message.type === "skill" && typeof message.skill === "string") skills.add(message.skill)
    if (Array.isArray(message.skills)) for (const skill of message.skills as Record<string, unknown>[]) if (typeof skill?.id === "string") skills.add(skill.id)
    if (Array.isArray(message.content)) for (const part of message.content as Record<string, unknown>[]) {
      const state = part?.state as { status?: unknown; input?: unknown } | undefined
      if (part?.type !== "tool" || part.name !== "skill" || !state || state.status === "error") continue
      const input = state.input as Record<string, unknown> | undefined
      const id = typeof input === "object" && input ? input.name ?? input.id : undefined
      if (typeof id === "string") skills.add(id)
    }
  }
  skills.delete("")
  return skills
}

/**
 * Reads the request's messages (OpenCode's model messages: user, assistant with tool calls, tool results). `skills`:
 * the session's skill ids, to recognize a skill OpenCode's own skill action added (its file, not the user's words).
 */
export function recent(messages: unknown, skills: Iterable<string> = []): Recent {
  const list = Array.isArray(messages) ? messages as { role?: string; content?: unknown }[] : []
  const known = new Set([...skills].map(skillKey))
  const activated = list.map(message => message.role === "user" ? activatedSkill(firstText(message.content), known) : undefined)
  let lastUser = -1
  for (let index = list.length - 1; index >= 0; index--) {
    const message = list[index]!
    if (message.role === "user" && !activated[index] && userText(message.content) && !NOTICE.test(userText(message.content))) { lastUser = index; break }
  }
  const used = new Set<string>()
  let calls = 0
  list.forEach((message, index) => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return
    for (const part of message.content as Record<string, unknown>[]) {
      if (part.type !== "tool-call") continue
      calls++
      if (index < lastUser) continue
      const name = String(part.name)
      used.add(name)
      const input = part.input as Record<string, unknown> | undefined
      if (name === "skill" && input) used.add(`skill:${String(input.name ?? input.id ?? "")}`)
    }
  })
  // Skills loaded with the message: their text is in it or in the user-role messages just before it.
  if (lastUser >= 0) {
    let from = lastUser
    while (from > 0 && list[from - 1]!.role === "user") from--
    for (const message of list.slice(from)) for (const match of textOf(message.content).matchAll(SKILL_NAME)) used.add(`skill:${match[1]}`)
  }
  // Skills whose text is anywhere in the visible conversation (a compaction drops it): skill tool results, skills that
  // came with a message, and skills OpenCode's own skill action added. They need no hint to load them again.
  const loaded = new Set(activated.filter((key): key is string => !!key))
  const loadCalls = new Map<string, string>()
  for (const message of list) {
    if (!Array.isArray(message.content)) {
      if (message.role === "user") for (const match of textOf(message.content).matchAll(SKILL_NAME)) loaded.add(skillKey(match[1]!))
      continue
    }
    for (const part of message.content as Record<string, unknown>[]) {
      if (part.type === "tool-call" && part.name === "skill") {
        const input = part.input as Record<string, unknown> | undefined
        const id = input?.name ?? input?.id
        if (typeof id === "string" && typeof part.id === "string") loadCalls.set(part.id, id)
      } else if (part.type === "tool-result" && part.name === "skill") {
        const shown = SKILL_SHOWN.exec(resultText(part.result))?.[1]
        if (!shown) continue
        loaded.add(skillKey(shown))
        const id = typeof part.id === "string" ? loadCalls.get(part.id) : undefined
        if (id) loaded.add(skillKey(id))
      } else if (message.role === "user" && typeof part.text === "string") {
        for (const match of part.text.matchAll(SKILL_NAME)) loaded.add(skillKey(match[1]!))
      }
    }
  }
  const user = lastUser >= 0 ? userText(list[lastUser]!.content) : ""
  const last = list.map((message, index) => ({ message, activated: activated[index] })).slice(-12).filter(({ message }) => message.role !== "system")
  // A loaded skill's text is a line in the conversation, not pages of it (tool results show it with escaped quotes).
  const brief = ({ message, activated }: { message: { content?: unknown }; activated?: string }) => activated ? `[skill ${activated.slice(6)} loaded]`
    : textOf(message.content).replace(SKILL_BLOCK, block => `[skill ${(/\bname=\\?"([^"\\]+)/.exec(block) ?? [])[1] ?? "?"} loaded]`)
  const text = last.map(entry => `${entry.message.role}: ${brief(entry)}`).join("\n")
  const activity = last.filter(({ message }) => message.role !== "user" || NOTICE.test(textOf(message.content))).map(brief).join("\n")
  return { user, text: text.slice(-6000), activity: activity.slice(-3000), used, loaded, calls }
}

interface Rule { readonly name: string; readonly when: (recent: Recent) => boolean; readonly why: string }
// Rules read the request itself: not quoted passages (often the agent's own earlier words) or talk about the cues.
const has = (pattern: RegExp) => (recent: Recent) => pattern.test(requestText(recent.user))
// Waiting for something: "check back on it", "takes about an hour", "let me know when the build is done". Not a plain
// "later" ("we can look at that later" puts something off; it does not ask the agent to wait).
const REMIND = [
  /\b(check back|check (in )?on (it|this|that|them|the [\w-]+)( again)? (later|in\b|tomorrow|when\b)|come back to (it|this|that) later|report back|keep an eye on|ping me|remind (me|yourself|us))\b/i,
  /\b(check|look|come back|get back|revisit)\b[^.!?\n]{0,40}\bin (a|an|\d+|a few|several|half an) (sec|second|min|minute|hour|day)s?\b/i,
  /\btakes? (about |around |roughly |up to |over |at least )?(\d+|a few|several|an?) (min|minute|hour)s?\b/i,
  /\bwait (for|until)[^.!?\n]{0,40}\b(finish|finishes|finished|complete|completes|completed|done|ready)\b/i,
]
const DOCUMENT = /\.(docx|xlsx|pptx|pdf)\b/i
const READING = /\b(read|reads|reading|summari[sz]e|summary|open|look (at|through|into)|extract|parse|review|check|compare|go through|what does|what'?s in|according to|quote|translate|convert|skim|analy[sz]e|tell me about)\b/i
// Looking for code: "where is the retry logic implemented", "where in this project do we …", "which file defines …".
// Not "where are we at" or "where is it" (status questions).
const CODE_SEARCH = /\b(where (is|are) (the |our |this |that |a )?[\w .()-]{2,60}? (implemented|defined|declared|handled|configured|computed|parsed|stored|called|created|initiali[sz]ed|registered|loaded|validated|built|wired|set up)\b|where (in|inside) (this|the|our) (project|repo|repository|codebase|code)\b|where do(es)? (we|it|the code|this project|the app) (handle|implement|define|set up|compute|parse|store|call|create|load|validate|check|configure|register)\b|which (file|module|function|class|method|component)s? (defines?|implements?|handles?|contains?|sets? up|calls?|creates?|parses?|registers?)\b|find (the code (that|for|which|where)|where (we|it|the code)|all (the )?(places|uses|usages|callers|references) (of|to|for))\b|look for the code\b|how does .{3,60} work in (this|the|our) (project|repo|codebase|code)\b)/i
const RULES: readonly Rule[] = [
  // The user asks to read a document, or the agent just tried the plain read tool on an Office file (not: a file name
  // that merely appears in code or a listing).
  { name: "read_document", when: recent => { const text = requestText(recent.user); return (DOCUMENT.test(text) && READING.test(text)) || /\[called read \{[^\]\n]*\.(docx|xlsx|pptx)\b/i.test(recent.activity.slice(-1500)) }, why: "read Word, Excel, PowerPoint or PDF files as text (the read tool cannot open Office files)" },
  {
    name: "reminder",
    when: recent => { const text = requestText(recent.user); return REMIND.some(pattern => pattern.test(text)) },
    why: "set a timer and end your turn instead of waiting, polling or sleeping in the shell; you are woken with your message",
  },
  // Asking for sources: "cite the section", "give a citation", "according to the standard", "quote the exact definition".
  // Not "citations" as a word in other work ("don't mention which papers have the citations").
  { name: "library_search", when: has(/\b((cite|citing) (the |a |an |its |their |your |this |that |which |every |each )?(sources?|section|sections|page|pages|paper|papers|standard|book|manual|spec|reference|references|definition)|(give|add|include|provide|with|need) (me )?(a |the |exact )?(citations?|references|sources)\b(?! (at|in) the (end|footer))|according to (the |a |an )?(standard|paper|book|manual|spec|specification|guideline|docs?|documentation|literature)|exact (wording|definitions?|text|quote)|which (page|section) (of|in|says)|what does (the |a |an )?[\w .-]{0,30}(standard|paper|book|manual|guideline|spec|specification) say|source for (this|that|the|these)|(quote|quoting) (the |from )(standard|paper|book|manual|spec|section|definition|docs))/i), why: "check exact wording, numbers or syntax in the reference library and cite the section it returns" },
  { name: "search_project", when: has(CODE_SEARCH), why: "find where something is described or implemented when you don't know the exact words" },
  { name: "terminal_read", when: has(/\b(my terminal|the terminal|terminal (tab|window)|in the review pane|what('s| is) (running|happening) in)\b/i), why: "read what the user's shared terminal shows (and terminal_write to type into it)" },
  // Handing the agent's work to someone: "write a handoff", "so a colleague can continue". Not handing off a model or
  // data, and not "pick it up later" (task notes cover that).
  { name: "task_handoff", when: has(/\b((write|make|create|export|prepare|leave|do) (a |an |the )?([\w-]+ )?(handoff|hand-off|handover)\b|hand (this|it|the work|the task|this work|this task) (off|over) to|so (that )?(a |my |the )?(colleague|coworker|co-worker|teammate|someone else|another (person|developer|agent)) can (continue|pick (it|this) up|take over))/i), why: "write the task notes to a handoff file in the project that someone else can continue from" },
  { name: "skill:pixi", when: has(/\b(pip install|virtualenv|venv|conda (create|install)|uv (add|pip|run)|requirements\.txt|set ?up (a|an|the|my|our) (new )?(python |conda |cuda |gpu )?(environment|env|toolchain))\b/i), why: "environments for scripts and projects in any language" },
]

// Words that say nothing about which skill fits ("write", "file", "help", "code"): never count toward a match.
const STOP = new Set(("a about above after again against all also am an and any are as at be because been before being below between both but by can could did do does doing done down during each few for from further had has have having he her here hers him his how i if in into is it its just let like me more most my no nor not now of off on once only or other our out over own same she should so some such than that the their them then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours " +
  "want need make made get got set show tell give find run runs running build use used using write writes written work works add new small big good best fast faster quick properly correctly right way thing things also please help code file files folder project repo app program script tool tools step steps ok okay just like across between inside" +
  " load loads skill skills before done doing real real-world agent agents user users" +
  " cli command commands option options flag flags config configuration json yaml toml csv text print output input message messages help error errors debug debugging fix test tests check checks convert time timestamp format formats line lines count sample first second string strings value values list read write create delete update open save call function functions api library libraries version versions install setup example examples simple basic one two three link links").split(" "))
// Skill names that are everyday words: mentioning them is no sign the user means the skill.
const EVERYDAY = new Set(["arrow", "rerun", "datasets", "diagrams", "report", "data", "math", "simulation", "polars"])
// Skill names that are also something else (Norse god, Bible book and band, DevOps metrics, a first name, the time
// value of money in finance): named alone they are no request for the skill (see skillScores).
const AMBIGUOUS = new Set(["odin", "genesis", "dora", "jai", "tvm"])
const stem = (word: string) => word.length > 5 ? word.replace(/(ations?|ated|ates|ate|ating|ions?|ings?|ers?|ed|es|s)$/, "") : word.length > 4 ? word.replace(/s$/, "") : word
// Everyday words that skill descriptions happen to contain ("gaps", "release", "review", "high"): they add a little to a
// score but never count as the distinctive evidence a cue needs.
const COMMON = new Set(("review everyth gap gaps release releas quality high low point points top bottom mind suggest suggestion " +
  "status awesome great good bad better worse best really actually useful appropriat lot lots thing things idea ideas consider " +
  "considering plan plans planning issue issues problem problems question questions answer answers update updat current " +
  "latest change chang changes ready finish finished start started stop stopped keep working work going goes everything " +
  "anything something nothing part parts whole full level levels kind kinds type types case cases detail details step " +
  "steps result results test tested testing system systems process processes support supported option long short large " +
  "small fast slow simple hard easy common general specific main more less many much few several each every " +
  "research paper papers online today operator model models overview look looking learn improve improvement better " +
  "last log logs implement implementation instruction instructions conversation conversations language languages " +
  "sometimes ignore ignored server servers usage").split(" ").map(word => stem(word)))
/** Content words of a text, stemmed; hyphenated words count as a whole and as their parts ("isaac-sim", "isaac", "sim"). */
export function contentWords(text: string): Set<string> {
  const out = new Set<string>()
  for (const raw of text.toLowerCase().match(/[a-z][a-z0-9+#.-]*[a-z0-9+#]|[a-z]/g) ?? []) {
    for (const word of [raw, ...(raw.includes("-") || raw.includes(".") ? raw.split(/[-.]/) : [])]) {
      if (word.length < 2 || STOP.has(word) || /^\d+$/.test(word)) continue
      out.add(stem(word))
    }
  }
  return out
}

/** Double-quoted passages ("…", “…”) are someone else's words (an example, a title, a cue being discussed), not the request. */
export const unquoted = (text: string) => text.replace(/"[^"\n]{0,400}"|“[^”\n]{0,400}”/g, " ")

// "not gnuplot", "without the polars skill", "don't load odin": the name is mentioned but not wanted.
const NEGATED = /(\b(not|no|without|instead of|rather than|except|never|nor)\s+((the|a|an|any|use|using|load|loading|with)\s+){0,2}|\b(do not|don'?t|doesn'?t|didn'?t|won'?t|shouldn'?t)\s+(use|load|need|want|suggest|recommend)\s+(the\s+|a\s+|any\s+)?)$/i
// A question about the suggestions themselves ("why do the cues keep suggesting tensor-networks").
const META = /\b(cues?|cued|top of mind|suggester|(keeps?|kept) (suggesting|showing|recommending|coming up|popping up)|(was|were|is|are|got|get|being|be) (suggested|recommended|cued)|suggested skills?|skill suggestions?)\b/i

/** Whether the text names the skill as something to use (`pattern` matches the name). */
function namedForUse(text: string, pattern: RegExp): boolean {
  for (const match of text.matchAll(pattern)) {
    const start = (match.index ?? 0) + (match[1]?.length ?? 0)
    const before = text.slice(0, start)
    const from = Math.max(before.lastIndexOf(". "), before.lastIndexOf("? "), before.lastIndexOf("! "), before.lastIndexOf("\n")) + 1
    const rest = text.slice(start).search(/[.?!](\s|$)|\n/)
    const sentence = text.slice(from, rest < 0 ? undefined : start + rest)
    if (NEGATED.test(before.slice(-40)) || META.test(sentence)) continue
    return true
  }
  return false
}

/**
 * Skill families: a skill whose name prefixes others ("odin" for odin-performance and odin-targets, "jai" for
 * jai-systems …). When a message names some families (e.g. "in Jai") but not others, skills of the families it does
 * not name are left out: the same words (allocator, arena, context, temp) mean different things in each language.
 * Skills outside any family are always allowed.
 */
export function familyFilter(index: readonly Capability[], message: string): (name: string) => boolean {
  const names = index.filter(item => item.kind === "skill").map(item => item.name.slice("skill:".length).toLowerCase())
  const roots = names.filter(root => !EVERYDAY.has(root) && names.some(other => other.startsWith(`${root}-`)))
  if (roots.length < 2) return () => true
  const lower = message.toLowerCase()
  const named = new Set(roots.filter(root => new RegExp(`(^|[^a-z0-9])${root.replace(/[^a-z0-9]/g, "\\$&")}($|[^a-z0-9])`).test(lower)))
  if (!named.size) return () => true
  return name => {
    const bare = name.replace(/^skill:/, "").toLowerCase()
    const family = roots.filter(root => bare === root || bare.startsWith(`${root}-`)).sort((a, b) => b.length - a.length)[0]
    return !family || named.has(family)
  }
}

export interface SkillMatch {
  readonly name: string
  readonly score: number
  /** The user named the skill as something to use. */
  readonly named: boolean
  /** Distinctive words of the message the skill's description shares. */
  readonly words: readonly string[]
  /** Worth an instruction: named, or a strong match that clearly leads in a focused message. */
  readonly strong: boolean
}

/**
 * The request part of a message: without quoted passages, links, product names that merely contain a skill's name
 * ("Google Chrome", "Google Scholar") and sentences about the suggestions themselves.
 */
export const requestText = (message: string) => unquoted(message)
  .replace(/\bhttps?:\/\/\S+|\bwww\.\S+/gi, " ")
  .replace(/\bgoogle (chrome|scholar|search|maps|cloud|colab|play|pixel|fonts|analytics|meet|gemini|earth|translate)\b/gi, " ")
  .split(/(?<=[.?!])\s+|\n+/).filter(sentence => !META.test(sentence)).join(" ")

/** Every skill the message has some evidence for, best first (see skillMatches for which of them become cues). */
export function skillScores(index: readonly Capability[], message: string): { scores: SkillMatch[]; size: number } {
  const skills = index.filter(item => item.kind === "skill")
  if (!skills.length) return { scores: [], size: 0 }
  const text = requestText(message)
  const allowed = familyFilter(index, text)
  const docs = skills.map(skill => { const name = skill.name.slice("skill:".length); return { skill, name: contentWords(name.replace(/[-_]/g, " ") + " " + name), words: contentWords(`${name} ${skill.detail ?? skill.summary}`) } })
  const df = new Map<string, number>()
  for (const doc of docs) for (const word of doc.words) df.set(word, (df.get(word) ?? 0) + 1)
  const said = contentWords(text)
  const lower = text.toLowerCase()
  const n = docs.length
  const scores = docs.map(doc => {
    // The skill's name in the message ("odin", "opencv", "isaac-sim") is a strong signal. A name that is an everyday
    // word ("arrow", "polars") counts only when the user asks to use it ("with polars", "the arrow skill").
    const full = doc.skill.name.slice("skill:".length)
    const name = full.replace(/[^a-z0-9_-]/gi, "").replace(/[-_]/g, "[- _]?")
    const pattern = EVERYDAY.has(full.toLowerCase())
      ? new RegExp(`(^|[^a-z0-9-])((with|using|use|via|load|in) (the )?${name}\\b(?![.\\w])|${name} skill\\b|skill ${name}\\b)`, "gi")
      : new RegExp(`(^|[^a-z0-9-])${name}(?![a-z0-9-]|\\.[a-z0-9])`, "gi")
    const named = namedForUse(lower, pattern)
    // Named but not wanted ("not with gnuplot"): the words of its name are no evidence either.
    const unwanted = !named && new RegExp(`(^|[^a-z0-9-])${full.replace(/[^a-z0-9_-]/gi, "").replace(/[-_]/g, "[- _]?")}(?![a-z0-9-])`, "i").test(lower)
    let score = 0
    const words: string[] = []
    for (const word of said) if (doc.words.has(word) && !(unwanted && doc.name.has(word))) {
      const common = COMMON.has(word) && !doc.name.has(word)
      const weight = Math.log((n + 1) / df.get(word)!) * (doc.name.has(word) ? 2 : 1) * (common ? 0.5 : 1)
      score += weight
      if (weight >= 1.5 && !common) words.push(word)  // a technical word few skills share
    }
    if (named) score += 6
    // A name that is also something else (a god, a band, a metric, a colleague) is an instruction only when it is named
    // as a thing to use ("in Odin", "Odin code", "load the jai skill") or other words of the skill come with it.
    const ambiguous = AMBIGUOUS.has(full.toLowerCase())
    const usage = ambiguous && namedForUse(lower, new RegExp(`(^|[^a-z0-9-])((with|using|use|via|in|into|from|for|to|load|loading) (the |my |our |this |that |an? )?${name}\\b(?![.\\w])|${name}('s)? (programs?|code|procedures?|packages?|modules?|projects?|simulator|simulation|scenes?|dataflows?|nodes?|compiler|structs?|scripts?|builds?|files?|examples?|beta|syntax|loops?|tests?|environments?|env|manifest|recording|viewer|models?|skills?)\\b)`, "gi"))
    const strong = named && (!ambiguous || usage || words.some(word => !doc.name.has(word)))
    // One distinctive word is too little evidence ("release", "gaps" in a meta question) unless it is the name.
    return { name: doc.skill.name, score: words.length >= 2 || named ? score : 0, named, words, strong }
  }).filter(item => item.score > 0 && allowed(item.name)).sort((a, b) => b.score - a.score)
  return { scores, size: said.size }
}

/**
 * Skills whose distinctive words the user's message uses, best first. A word counts by how few skills mention it (a
 * word in one skill's description says a lot, a word in ten says little); words of the skill's own name count double.
 * A skill is suggested only when its score is clearly high and clearly ahead of the others; in a long message (which
 * mentions many things) only a skill the user names or a clear winner; a second skill only when named or nearly as
 * strong with evidence of its own.
 */
export function skillMatches(index: readonly Capability[], message: string, options: { threshold?: number; max?: number } = {}): SkillMatch[] {
  const { scores, size } = skillScores(index, message)
  const threshold = options.threshold ?? 6
  const named = scores.filter(item => item.named)
  const top = scores.find(item => !item.named)
  const picked: SkillMatch[] = [...named]
  if (top && top.score >= threshold) {
    const next = scores.find(item => !item.named && item !== top)
    const lead = next ? top.score / next.score : Infinity
    // Long messages mention many things: there the leader must stand out more, and very long ones need a name.
    const long = size > 40
    const ok = size <= 120 && (!long || (lead >= 1.6 && top.words.length >= 3))
    // With a skill named, only a more specific skill of its family joins ("in Jai … arena allocator" → jai-systems),
    // not a neighbour that shares its vocabulary (zenoh → dora).
    const family = !named.length || named.some(item => top.name.startsWith(`${item.name}-`))
    if (ok && family) {
      // Strong: a focused technical request, most of whose distinctive words are this skill's (in real conversations,
      // matches covering less of the message were mostly wrong).
      const coverage = top.words.length / Math.max(1, size)
      const strong = !long && top.words.length >= 4 && coverage >= 0.3 && top.score >= 10
      picked.push({ ...top, strong })
      // A second skill: almost as strong, with distinctive words of its own.
      const own = next ? next.words.filter(word => !top.words.includes(word)) : []
      if (!named.length && next && !long && next.score >= Math.max(threshold, top.score * 0.8) && own.length >= 2) picked.push({ ...next, strong: false })
    }
  }
  return picked.slice(0, options.max ?? 2)
}

/** A message this long (content words) is a discussion: a skill named in it is only a candidate for the model. */
const DISCUSSION = 100

// A question for exact facts the reference library holds: a setting by name or its default, a versioned product, a
// named document, a number. On the skill-uptake evaluation's tuning questions it fired on 22 of 30 library questions
// (the citation rule alone: none), on 4 of 46 unrelated ones and on 3.3% of real messages.
const FACT_SETTING = /\b(which|what)\b[^.?!\n]{0,80}?\b(flags?|options?|config(uration)? keys?|keys?|settings?|fields?|parameters?|params?|arguments?|args?|functions?|methods?|procedures?|constants?|variables?|env(ironment)? var(iable)?s?|attributes?|propert(y|ies)|macros?|commands?|subcommands?|switch(es)?)\b/i
const FACT_DEFAULT = /\b(what('s| is| are)? (its|the|their) defaults?|default values?|(its|their) defaults?)\b/i
const NOT_A_PRODUCT = new Set(("about around roughly median mean average take takes took cost costs from to at of is was by over under than only just nearly almost maybe " +
  "for in on with and or but got get gets now still down up near step steps page pages section sections chapter figure table line lines item items " +
  "level grade rating score scored scale ratio factor version eq equation appendix part parts").split(" "))
const UNIT_AFTER = /^\s*(s|ms|sec|secs|seconds?|min|mins|minutes?|h|hrs?|hours?|days?|weeks?|%|x|gb|mb|kb|tb|gib|mib|k|m|pts?|points?|percent)\b/i
/** A product with a version ("Zenoh 1.10", "Polars 2.x", "flecs v4", "seL4 17.0.0"); not "about 2.5 hours". */
function versioned(text: string): boolean {
  if (/\b\d+\.\d+\.\d+\b|\b\d+\.x\b|\bv\d+(\.\d+)*\b/.test(text)) return true
  for (const match of text.matchAll(/\b([A-Za-z][\w+-]*)\s+v?(\d+\.\d+)\b/g)) {
    if (NOT_A_PRODUCT.has(match[1]!.toLowerCase())) continue
    if (UNIT_AFTER.test(text.slice((match.index ?? 0) + match[0].length))) continue
    return true
  }
  return false
}
const NAMED_DOCUMENT = /\b(the|its|their|this|that|our)\s+([\w.+-]+\s+){0,2}(manual|docs|documentation|paper|spec|specification|changelog|release notes|readme|guide|handbook|standard|book|tutorial|white ?paper|faq|man page|rfc)\b/i
const FACT_NUMBER = /\b(how many|how much|how long|how often|how big|how large|how fast|what share|what fraction|what percentage|what percent|which year|what year|roughly what)\b/i
/** The request (requestText) asks something whose answer is an exact fact. */
export const asksForFacts = (text: string) => /\?/.test(text) && (FACT_SETTING.test(text) || FACT_DEFAULT.test(text) || versioned(text) || NAMED_DOCUMENT.test(text) || FACT_NUMBER.test(text))
const FACTS_WHY = "a question for exact facts (a version, default, name or number): after loading any skill named above, search the reference library and cite the section it returns"

/**
 * Cues by rules: cheap, predictable, for the moments that are easy to recognize. A skill matched by shared words alone
 * comes back as a candidate (on real conversations such matches were right about one time in ten): it is shown only
 * when the fast model confirms it. So is a skill named somewhere in a very long message.
 */
export function ruleCues(index: readonly Capability[], recent: Recent): Cue[] {
  const available = new Set(index.map(item => item.name))
  const cues: Cue[] = RULES.filter(rule => available.has(rule.name) && !inUse(recent, rule.name) && rule.when(recent)).map(rule => ({ name: rule.name, why: rule.why, source: "rule" as const, ...(rule.name.startsWith("skill:") && { strong: true }) }))
  if (recent.user) {
    const long = contentWords(requestText(recent.user)).size > DISCUSSION
    for (const match of skillMatches(index, recent.user)) {
      if (inUse(recent, match.name) || cues.some(cue => cue.name === match.name)) continue
      const skill = index.find(item => item.name === match.name)!
      const shown = match.strong && !(match.named && long)
      cues.push({ name: skill.name, why: skill.summary.slice(0, 140), source: "rule", ...(shown ? { strong: true } : { candidate: true }), ...(!match.named && { matched: true }) })
    }
  }
  const allowed = familyFilter(index, requestText(recent.user ?? ""))
  const picked = cues.filter(cue => !cue.name.startsWith("skill:") || allowed(cue.name)).slice(0, 4)
  // Exact facts: the reference library, after any skill (it comes last, so skill hints keep their place).
  if (recent.user && available.has("library_search") && !recent.used.has("library_search") && !picked.some(cue => cue.name === "library_search") && asksForFacts(requestText(recent.user))) {
    picked.push({ name: "library_search", why: FACTS_WHY, source: "rule" })
  }
  return picked
}

/** The tail message the agent sees. */
export function cueText(cues: readonly Cue[]): string {
  const load = cues.filter(cue => cue.strong && cue.name.startsWith("skill:"))
  const others = cues.filter(cue => !load.includes(cue))
  const lines: string[] = []
  // A skill the user named, or that the request clearly matches, is worth loading before the first step: it is cheap,
  // and agents that explore first tend to forget it. Smaller models skip anything phrased as optional.
  if (load.length) lines.push(`Load ${load.length === 1 ? "this skill" : "these skills"} with the skill tool before you start (they match this request):\n${load.map(cue => `- ${cue.name.slice(6)}: ${cue.why}`).join("\n")}`)
  if (others.length) lines.push(`Top of mind (oc-enhance; hints for this step, ignore any that do not fit):\n${others.map(cue => `- ${cue.name.startsWith("skill:") ? `skill ${cue.name.slice(6)}` : cue.name}: ${cue.why}`).join("\n")}`)
  return lines.join("\n\n")
}

/** Basic tools, and ones with their own reminders (notes), are never cues. */
const BASIC = new Set(["read", "edit", "write", "patch", "shell", "grep", "glob", "webfetch", "websearch", "question", "save_task_notes", "todowrite", "subagent", "execute"])

/** The prompt for the fast model (any chat model the user picked; it only ranks, it never acts). */
export function modelPrompt(index: readonly Capability[], recent: Recent, proposed: readonly string[] = []): string {
  const skills = index.filter(item => item.kind === "skill")
  const tools = index.filter(item => item.kind === "tool" && !BASIC.has(item.name))
  const line = (item: Capability) => `- ${item.name}: ${(item.kind === "skill" ? item.detail ?? item.summary : item.summary).slice(0, item.kind === "skill" ? 240 : 160)}`
  return [
    "You help a coding agent remember its skills and tools; in long sessions it forgets them. Decide which of the ones listed below (if any) the agent should use for what the user asked in the latest user message, and for its next steps.",
    "- Match on what the message and the current work are ABOUT, not on shared words. A skill fits only if its instructions would change how the agent does this exact task. A tool fits only if the agent is about to need it (for example reading a .docx, waiting for a long job, citing a source).",
    "- Questions about the agent itself, its setup, its suggestions, planning, opinions or general discussion need nothing.",
    "- If unsure, leave it out. Most steps need nothing, so {\"cues\": []} is a normal answer. Pick at most 3.",
    ...(proposed.length ? [`- Keyword rules proposed ${proposed.join(", ")}. Include them only if they truly fit.`] : []),
    'Answer with JSON only: {"cues": [{"name": "<exact name from the lists>", "why": "<under 20 words, specific to this moment>"}]}',
    "",
    "Skills:",
    ...skills.slice(0, 150).map(line),
    "",
    "Tools:",
    ...tools.slice(0, 150).map(line),
    "",
    `Already used since the user's latest message: ${[...recent.used].join(", ") || "nothing"}`,
    "Latest user message:",
    recent.user.slice(0, 3000) || "(none)",
    "",
    "Recent conversation (latest last):",
    recent.text.slice(-3000),
  ].join("\n")
}

export function parseModelCues(text: string, index: readonly Capability[]): Cue[] | undefined {
  const start = text.indexOf("{"), end = text.lastIndexOf("}")
  if (start < 0 || end <= start) return undefined
  let value: { cues?: unknown }
  try { value = JSON.parse(text.slice(start, end + 1)) } catch { return undefined }
  if (!Array.isArray(value.cues)) return undefined
  const names = new Set(index.map(item => item.name))
  return value.cues.flatMap(item => {
    const cue = item as { name?: unknown; why?: unknown }
    let name = typeof cue.name === "string" ? cue.name.trim() : ""
    if (!names.has(name) && names.has(`skill:${name}`)) name = `skill:${name}`
    if (!names.has(name) || BASIC.has(name) || typeof cue.why !== "string" || !cue.why.trim()) return []
    return [{ name, why: cue.why.trim().replace(/\s+/g, " ").slice(0, 160), source: "model" as const }]
  }).slice(0, 3)
}

export interface ModelRef { readonly providerID: string; readonly id: string }
export const parseModelRef = (value: string | undefined): ModelRef | undefined => {
  const match = /^([^/\s]+)\/(\S+)$/.exec(value?.trim() ?? "")
  return match ? { providerID: match[1]!, id: match[2]! } : undefined
}

/** A model as the model catalog lists it (only what choosing a small one needs; newest first). */
export interface CatalogModel { readonly id?: string; readonly providerID?: string; readonly family?: string; readonly status?: string; readonly enabled?: boolean }
/** The families OpenCode itself takes a provider's small model from (for session titles), in its order. */
const SMALL_FAMILIES = ["gpt-luna", "gemini-flash-lite", "gemini-flash", "claude-haiku"]
/** A provider's small model, chosen as OpenCode does; undefined when it has none (the rules then work alone). */
export function smallModel(models: readonly CatalogModel[], providerID: string | undefined): ModelRef | undefined {
  const usable = models.filter(model => providerID && model.providerID === providerID && model.id && model.enabled !== false && (model.status ?? "active") === "active")
  const found = SMALL_FAMILIES.flatMap(family => usable.find(model => model.family === family) ?? [])[0]
  return found && { providerID: providerID!, id: found.id! }
}

/** How the fast model has been doing (shown in Settings). */
export interface ModelHealth { readonly model: string; readonly ok: boolean; readonly at: number; readonly error?: string }

interface SessionState {
  /** Which user message the cues and counts belong to. */
  key: string
  shown: Map<string, number>
  /** The skill cues chosen at this message's first request (later requests never add weaker ones). */
  skills?: Set<string>
  /** Tool calls in the conversation at this message's first request (unknown while only the prompt hook saw it). */
  start?: number
  /** The model's answer; `calls`: tool calls since `start` when it was asked. */
  model?: { cues: Cue[]; key: string; calls: number; at: number }
  asked: number
  pending?: boolean
  asking?: Promise<void>
  last?: { cues: Cue[]; at: number }
}

/** What a request starts from: the message's state, the rules' cues, and the model request under way, if any. */
interface Begun { readonly state: SessionState; readonly key: string; readonly rules: readonly Cue[]; readonly skills: ReadonlySet<string>; readonly first: boolean; readonly asking?: Promise<void> }

const GLOBAL = Symbol.for("oc-enhance.topofmind.v2")
const shared = ((globalThis as Record<symbol, unknown>)[GLOBAL] ??= { sessions: new Map(), health: new Map() }) as { sessions: Map<string, SessionState>; health: Map<string, ModelHealth> }
const sessions = shared.sessions

export interface TopOfMindHost {
  /** Asks the fast model; resolves with its text. */
  generate(model: ModelRef, prompt: string): Promise<string>
  warn(message: string, error?: unknown): void
}

/** After a failure the model is left alone this long (a missing model or a used-up quota does not fix itself quickly). */
const BACKOFF = 10 * 60_000
/** Model requests per user message: the first, then one every REFRESH tool calls. */
const MAX_ASKS = 3, REFRESH = 10
/**
 * How long the first request of a message waits for the model when the rules found a skill by its words alone. With
 * the model's answer at the first request, a strong hint named the right skill for 72% of the eval's test questions
 * instead of 55%, and for none of its unrelated ones (Claude Haiku 5.5 answered in 1.9 s at the median).
 */
export const FIRST_WAIT = 6000

export class TopOfMind {
  constructor(private readonly host: TopOfMindHost, private readonly now = () => Date.now()) {}

  /**
   * The cues for this request, without waiting (the model, if any, is asked in the background and its answer is used
   * from the next request on, for the same user message only).
   */
  cues(sessionID: string, index: readonly Capability[], recent: Recent, model?: ModelRef): Cue[] {
    return this.#choose(this.#begin(sessionID, index, recent, model, true), recent, index, true)
  }

  /**
   * The cues for this request. At the first request of a user message whose rules found a skill only by its words, it
   * waits up to `waitMs` for the model to confirm or overrule it; a slow or failing model leaves the rules alone.
   */
  async cuesWaiting(sessionID: string, index: readonly Capability[], recent: Recent, model?: ModelRef, waitMs = FIRST_WAIT): Promise<Cue[]> {
    const begun = this.#begin(sessionID, index, recent, model, true)
    if (begun.first) await this.#settle(begun, waitMs)
    return this.#choose(begun, recent, index, true)
  }

  /**
   * The skills worth loading with a new user message (as a strong first-request hint would name them), for agents that
   * tend to skip the hint. Begins the message's cues without counting them as shown.
   */
  async skillsToLoad(sessionID: string, index: readonly Capability[], text: string, model?: ModelRef, waitMs = FIRST_WAIT): Promise<string[]> {
    const message = recent([{ role: "user", content: text }])
    if (!message.user) return []
    const begun = this.#begin(sessionID, index, message, model, false)
    await this.#settle(begun, waitMs)
    return this.#choose(begun, message, index, false).filter(cue => cue.strong && cue.name.startsWith("skill:")).map(cue => cue.name.slice("skill:".length))
  }

  #begin(sessionID: string, index: readonly Capability[], recent: Recent, model: ModelRef | undefined, inContext: boolean): Begun {
    const key = messageKey(recent.user)
    let state = sessions.get(sessionID)
    const first = !state || state.key !== key
    if (!state || first) sessions.set(sessionID, state = { key, shown: new Map(), asked: 0 })
    // The prompt hook sees only the new message; the first model request knows the conversation's tool calls.
    if (inContext) state.start ??= recent.calls
    const rules = ruleCues(index, recent)
    const skills = state.skills ??= new Set(rules.filter(cue => cue.name.startsWith("skill:")).map(cue => cue.name))
    const asking = model ? this.#refresh(sessionID, state, index, recent, model, key, rules) : undefined
    return { state, key, rules, skills, first, ...(asking && { asking }) }
  }

  /** Waits for the model's answer (at most `waitMs`) when the rules found a skill by its words alone. */
  async #settle(begun: Begun, waitMs: number): Promise<void> {
    if (!begun.asking || !begun.rules.some(cue => cue.name.startsWith("skill:") && (cue.candidate || cue.matched))) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([begun.asking, new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); timer.unref?.() })])
    clearTimeout(timer)
  }

  #choose(begun: Begun, recent: Recent, index: readonly Capability[], count: boolean): Cue[] {
    const { state, key, rules, skills } = begun
    const answer = state.model?.key === key ? state.model : undefined
    const confirmed = new Set(answer?.cues.map(cue => cue.name))
    const merged = new Map<string, Cue>()
    for (const cue of rules) {
      if (cue.name.startsWith("skill:") && !skills.has(cue.name)) continue
      const yes = confirmed.has(cue.name)
      // A candidate needs the model's yes; a skill matched by words alone that the model did not pick is left out.
      if ((cue.candidate || (answer && cue.matched)) && !yes) continue
      merged.set(cue.name, yes && (cue.candidate || cue.matched) ? { name: cue.name, why: cue.why, source: "rule", strong: true } : cue)
    }
    const allowed = familyFilter(index, unquoted(recent.user ?? ""))
    for (const cue of answer?.cues ?? []) if (!merged.has(cue.name) && !inUse(recent, cue.name) && (!cue.name.startsWith("skill:") || allowed(cue.name))) merged.set(cue.name, cue)
    const chosen = [...merged.values()].filter(cue => (state.shown.get(cue.name) ?? 0) < 2).slice(0, 3)
    if (!count) return chosen
    for (const cue of chosen) state.shown.set(cue.name, (state.shown.get(cue.name) ?? 0) + 1)
    if (chosen.length) state.last = { cues: chosen, at: this.now() }
    return chosen
  }

  /** What the session was last reminded of (for the Pause panel). */
  last(sessionID: string) { return sessions.get(sessionID)?.last }

  /** The fast model's last result (for Settings). */
  health(model: string): ModelHealth | undefined { return shared.health.get(model) }

  /** The most recent result of any fast model (for Settings, when each session uses its provider's). */
  lastHealth(): ModelHealth | undefined { return [...shared.health.values()].sort((a, b) => b.at - a.at)[0] }

  /** Asks the model a tiny question now (Settings checks a model when it is chosen) and records the result. */
  async test(model: ModelRef): Promise<ModelHealth> {
    const name = `${model.providerID}/${model.id}`
    try {
      const text = await this.host.generate(model, 'Reply with JSON only: {"cues": []}')
      if (!parseModelCues(text, [])) throw new Error(`no JSON answer (${JSON.stringify(text.slice(0, 80))})`)
      shared.health.set(name, { model: name, ok: true, at: this.now() })
    } catch (error) {
      shared.health.set(name, { model: name, ok: false, at: this.now(), error: (error instanceof Error ? error.message : String(error)).slice(0, 300) })
    }
    return shared.health.get(name)!
  }

  /** Asks the model when it is due; returns the request under way (it never rejects). */
  #refresh(sessionID: string, state: SessionState, index: readonly Capability[], recent: Recent, model: ModelRef, key: string, rules: readonly Cue[]): Promise<void> | undefined {
    // Ask for a new user message, then again every REFRESH tool calls (at most MAX_ASKS times); one request at a time.
    if (state.pending) return state.asking
    if (state.asked >= MAX_ASKS) return undefined
    const since = state.start === undefined ? 0 : recent.calls - state.start
    if (state.model && state.model.key === key && since - state.model.calls < REFRESH) return undefined
    const name = `${model.providerID}/${model.id}`
    const health = shared.health.get(name)
    if (health && !health.ok && this.now() - health.at < BACKOFF) return undefined
    state.pending = true
    state.asked++
    state.asking = this.host.generate(model, modelPrompt(index, recent, rules.filter(cue => cue.candidate || cue.matched).map(cue => cue.name)))
      .then(text => {
        const cues = parseModelCues(text, index)
        if (!cues) throw new Error(`no JSON answer (${JSON.stringify(text.slice(0, 80))})`)
        state.model = { cues, key, calls: since, at: this.now() }
        shared.health.set(name, { model: name, ok: true, at: this.now() })
      })
      .catch(error => {
        const message = error instanceof Error ? error.message : String(error)
        if (shared.health.get(name)?.ok !== false) this.host.warn("top-of-mind model failed; using rules only", error)
        shared.health.set(name, { model: name, ok: false, at: this.now(), error: message.slice(0, 300) })
      })
      .finally(() => { state.pending = false })
    return state.asking
  }
}
