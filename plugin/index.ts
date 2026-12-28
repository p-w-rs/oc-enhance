import type { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Backend } from "./backend.js"
import { documentKind, extractDocument, readBounded, render } from "./documents.js"
import { CHECKPOINT_MARK, checkpointPrompt, describeCall, fitNotes, handoffMarkdown, handoffName, LIMIT as NOTES_LIMIT, NOTES_GUIDE, notesNudge, notesText, parseCheckpoint, parseHandoff, parseNotes, PausedError, resumePrompt, TaskNotes, type KV } from "./notes.js"
import { FastModel } from "./fastmodel.js"
import { stopCommands } from "./procs.js"
import { capabilityIndex, cueText, loadedSkills, messageKey, parseModelRef, recent as recentOf, skillKeywords, smallModel, storedSkills, TopOfMind, type CatalogModel } from "./topofmind.js"
import { dueText, localTime, reminderText, Reminders, type ReminderStorage } from "./reminders.js"
import { EnhanceRpc, type StateView } from "./rpc.js"
import { clearIndexes, folderSize, ProjectIndex, pruneIndexes } from "./search.js"
import { coalesced, dataDirectory, matchesModel, PLUGIN_ID, SettingsStore, VERSION } from "./settings.js"
import { appendTail, lifetimes, type ModelRef } from "./tail.js"
import { installTerminals } from "./terminal-tools.js"
import { ToolEnv } from "./toolenv.js"

export { PLUGIN_ID, VERSION }

export interface EnhanceOptions {
  /** Absolute path; default `$XDG_DATA_HOME/oc-enhance`. */
  readonly dataDirectory?: string
  /** Absolute path for the plugin's own bsdtar; default `<dataDirectory>/tools`. */
  readonly toolsDirectory?: string
}

export function parseOptions(raw: unknown): EnhanceOptions {
  const options = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  for (const key of ["dataDirectory", "toolsDirectory"]) {
    if (options[key] !== undefined && (typeof options[key] !== "string" || !isAbsolute(options[key] as string))) throw new Error(`${PLUGIN_ID}: ${key} must be an absolute path`)
  }
  return {
    ...(options.dataDirectory ? { dataDirectory: options.dataDirectory as string } : {}),
    ...(options.toolsDirectory ? { toolsDirectory: options.toolsDirectory as string } : {}),
  }
}

/** The plugin's own command-line tools (bsdtar, to unpack the search engine), described in tools/. */
export const TOOLS_MANIFEST = fileURLToPath(new URL("../tools/", import.meta.url))

const REMINDER_GUIDE = "Reminders (oc-enhance): when you say you will check on something later (a long job, a deployment, a download, a follow-up), set a reminder with the reminder tool and end your turn; you are woken with your message when it is due, even after a restart. Don't wait with sleep loops in the shell, and don't promise to check later without setting one. Use OpenCode's automation tools instead only when the user asks for a scheduled job: a cron schedule, a command or code that runs on a timer, or a prompt to another session."
const warn = (message: string, error?: unknown) => console.warn(`[${PLUGIN_ID}] ${message}${error ? `: ${error instanceof Error ? error.message : String(error)}` : ""}`)
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const blocked = (error: unknown) => record(error) && (error.name === "Permission.BlockedError" || (record(error.error) && error.error._tag === "Permission.BlockedError"))
const modelName = (model: unknown) => record(model) && typeof model.providerID === "string" && typeof model.id === "string" ? `${model.providerID}/${model.id}` : undefined

export function createPlugin(): Plugin.Plugin {
  return ({
    id: PLUGIN_ID,
    async setup(ctx) {
      const registrations: { dispose(): Promise<void> | void }[] = []
      const cleanup = async () => { await Promise.allSettled(registrations.splice(0).reverse().map(async item => item.dispose())) }
      try {
        const options = parseOptions(ctx.options)
        const data = dataDirectory(options.dataDirectory)
        const settings = await SettingsStore.open(data)
        // The installer sets up the plugin's own bsdtar; this repairs a missing one and removes old versions.
        const tools = new ToolEnv({ plugin: PLUGIN_ID, manifestDir: TOOLS_MANIFEST, dir: options.toolsDirectory ?? join(data, "tools") })
        void tools.ensure().then(() => tools.prune()).catch(error => warn("could not install its own bsdtar", error))
        const backend = new Backend(join(data, "search"), undefined, () => tools.binWhenReady("bsdtar"))
        const indexes = join(data, "indexes")
        void pruneIndexes(indexes, join(data, "search", "home")).catch(error => warn("could not remove old search indexes", error))
        const notes = new TaskNotes(ctx.storage as unknown as KV, {
          parent: async id => (await ctx.session.get({ sessionID: id as never })).parentID ?? undefined,
          children: async id => ((await ctx.session.list({ parentID: id as never, limit: 100 } as never)) as unknown as { data: { id: string }[] }).data.map(child => child.id),
          interrupt: async id => { await ctx.session.interrupt({ sessionID: id as never, resume: false } as never) },
          stopShells: commands => stopCommands(commands),
        })
        const reminders = new Reminders(ctx.storage as unknown as ReminderStorage, {
          pausedBy: id => notes.pausedBy(id),
          // Steer: at the next step boundary even if the agent is busy (a queued wake-up waits for the whole turn). The
          // id is fixed per firing, so a retry never adds a second copy.
          deliver: async (reminder, body, inboxID) => {
            await ctx.session.synthetic({ sessionID: reminder.sessionID as never, id: inboxID as never, text: body, description: `Reminder: ${reminder.message.slice(0, 80)}`, metadata: { source: PLUGIN_ID, reminderID: reminder.id }, delivery: "steer", resume: true } as never)
          },
          exists: async id => { try { await ctx.session.get({ sessionID: id as never }); return true } catch { return false } },
        })
        registrations.push({ dispose: () => reminders.stop() })
        const fast = new FastModel({
          direct: async (model, prompt) => String((await ctx.experimental.generate.text({ prompt, model: { providerID: model.providerID, id: model.id } } as never) as { text?: string })?.text ?? ""),
          createSession: async model => {
            const { id } = await ctx.session.create({ title: "oc-enhance: skill hints", model: { providerID: model.providerID, id: model.id }, location: { directory: ctx.location.directory } } as never) as { id: string }
            await ctx.session.update({ sessionID: id, archived: true } as never)
            return id
          },
          sessionExists: async id => { try { await ctx.session.get({ sessionID: id as never }); return true } catch { return false } },
          inSession: async (id, prompt) => String((await ctx.session.generate({ sessionID: id, prompt } as never) as { text?: string })?.text ?? ""),
        }, ctx.storage as unknown as KV, String(ctx.location?.directory ?? ""))
        const topOfMind = new TopOfMind({
          generate: (model, prompt) => Promise.race([
            fast.ask(model, prompt),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no answer within 20 s")), 20_000).unref?.()),
          ]),
          warn,
        })
        /** The fast model for a session on this provider ("auto": the provider's own small model). */
        const fastModel = async (providerID: string | undefined) => {
          const chosen = settings.current().topOfMindModel
          if (chosen !== "auto") return parseModelRef(chosen)
          try {
            const raw = await (ctx.model as unknown as { list(input: unknown): Promise<unknown> }).list({ types: ["chat"] })
            return smallModel((Array.isArray(raw) ? raw : (raw as { data?: unknown[] })?.data ?? []) as CatalogModel[], providerID)
          } catch { return undefined }
        }
        const skillCache = new Map<string, { at: number; skills: { name: string; description?: string; keywords?: string }[] }>()
        const skillsFor = async (sessionID: string) => skillsIn((await ctx.session.get({ sessionID: sessionID as never })).location.directory as string)
        const skillsIn = async (directory: string) => {
          const cached = skillCache.get(directory)
          if (cached && Date.now() - cached.at < 60_000) return cached.skills
          const raw = await (ctx.skill as unknown as { list(input: unknown): Promise<unknown> }).list({ location: { directory } }).catch(() => [])
          const list = (Array.isArray(raw) ? raw : (raw as { data?: unknown[] })?.data ?? []) as { name?: string; id?: string; description?: string; content?: unknown }[]
          // The id, which the skill tool loads and people type ("report"); the display name ("Report") is only a label.
          const skills = list.map(skill => {
            const keywords = skillKeywords(skill.content)
            return { name: String(skill.id ?? skill.name ?? ""), ...(skill.description && { description: skill.description }), ...(keywords && { keywords }) }
          }).filter(skill => skill.name)
          skillCache.set(directory, { at: Date.now(), skills })
          return skills
        }
        // Loading hinted skills with the message (Settings → Top of mind): the prompt hook sees only the new message,
        // so it uses what the context hook last saw of the session (its tools, its model, the skills it has loaded).
        type Seen = { readonly tools?: Record<string, { description?: string }>; readonly model?: string; readonly loaded?: ReadonlySet<string> }
        const seen = new Map<string, Seen>()
        let latest: Seen = {}
        const remember = (sessionID: string, entry: Seen) => {
          seen.delete(sessionID)
          seen.set(sessionID, entry)
          if (seen.size > 500) seen.delete(seen.keys().next().value!)
          latest = entry
        }
        // Skills loaded with messages, per session: those of the latest message, and every one until a compaction.
        const attached = new Map<string, { key: string; skills: ReadonlySet<string>; ever: ReadonlySet<string> }>()
        let registry: { at: number; tools?: Record<string, { description?: string }> } | undefined
        const registeredTools = async () => {
          if (registry && Date.now() - registry.at < 60_000) return registry.tools
          const list = (ctx.tool as unknown as { list?: () => Promise<readonly { id: string; description?: string }[]> }).list
          const tools = typeof list === "function" ? Object.fromEntries((await list.call(ctx.tool).catch(() => [])).map(tool => [tool.id, { ...(tool.description && { description: tool.description }) }])) : undefined
          registry = { at: Date.now(), ...(tools && { tools }) }
          return tools
        }

        const directory = async (context: ToolContext) => (await ctx.session.get({ sessionID: context.sessionID })).location.directory as string
        const assertAccess = (context: ToolContext, action: string, path: string) => ctx.permission.assert({
          sessionID: context.sessionID, agent: context.agent, action, resources: [path], save: [path],
          source: { type: "tool", messageID: context.messageID, id: context.id },
        } as never)
        const resolvePath = async (context: ToolContext, path: string) => isAbsolute(path) ? path : resolve(await directory(context), path)
        const text = (content: string, metadata: Record<string, unknown> = {}) => ({ content, metadata: { plugin: PLUGIN_ID, ...metadata } })

        // ---- Tools ----
        registrations.push(await ctx.tool.transform(editor => {
          const current = settings.current()
          if (current.notes) {
            editor.add({
              name: "save_task_notes",
              description: "Save this task's notes: goal, what is done, the next step, key decisions and important files. Call it when starting multi-step work and after each milestone; the notes are shown to you on every turn and let the user pause, resume or hand the work to someone else. Replaces the previous notes. No secrets.",
              input: {
                type: "object",
                properties: {
                  goal: { type: "string", description: `What the user wants, including changes they asked for later (up to ${NOTES_LIMIT.goal} characters)` },
                  progress: { type: "string", description: `What is done so far (up to ${NOTES_LIMIT.progress} characters)` },
                  next: { type: "string", description: `The next concrete step (up to ${NOTES_LIMIT.next} characters)` },
                  decisions: { type: "array", items: { type: "string" }, description: `Key choices, one short sentence each (up to ${NOTES_LIMIT.items}, ${NOTES_LIMIT.item} characters each)` },
                  files: { type: "array", items: { type: "string" }, description: `Important files, relative to the project (up to ${NOTES_LIMIT.items})` },
                },
                required: ["goal"], additionalProperties: false,
              } as never,
              options: { codemode: false },
              execute: async (input, context) => {
                const { notes: fitted, cut } = fitNotes(input)
                await notes.save(context.sessionID, fitted)
                return text(cut.length ? `Task notes saved, but cut to fit: ${cut.join("; ")}. If something important was lost, put it more briefly in the next save.` : "Task notes saved.")
              },
            })
            editor.add({
              name: "task_handoff",
              description: "Hand work over between sessions or people. export: write this session's task notes to .opencode/handoffs/<name>.md in the project (commit it to share). import: load a handoff file's notes into this session, then continue the work. list: show the project's handoffs.",
              input: {
                type: "object",
                properties: {
                  action: { enum: ["export", "import", "list"] },
                  name: { type: "string", maxLength: 80, description: "export: file name (default: from the goal)" },
                  path: { type: "string", maxLength: 1000, description: "import: the handoff file (a name from list, or a path)" },
                },
                required: ["action"], additionalProperties: false,
              } as never,
              options: { codemode: false },
              execute: async (raw, context) => {
                const input = raw as { action: string; name?: string; path?: string }
                const handoffs = join(await directory(context), ".opencode", "handoffs")
                if (input.action === "list") {
                  const names = (await readdir(handoffs).catch(() => [] as string[])).filter(name => name.endsWith(".md")).sort()
                  return text(names.length ? `Handoffs in .opencode/handoffs:\n${names.map(name => `- ${name}`).join("\n")}` : "No handoffs in this project yet (.opencode/handoffs).")
                }
                if (input.action === "export") {
                  const entry = await notes.get(context.sessionID)
                  if (!entry.notes) throw new Error("Save task notes first (save_task_notes), then export them.")
                  const file = join(handoffs, `${handoffName(input.name ?? entry.notes.goal.split(/\s+/).slice(0, 6).join(" "))}.md`)
                  await assertAccess(context, "edit", file)
                  await mkdir(dirname(file), { recursive: true })
                  await writeFile(file, handoffMarkdown(entry.notes))
                  return text(`Handoff written to ${relative(await directory(context), file)}. Commit it to share it; anyone with oc-enhance can continue with task_handoff import, and anyone else can just read it.`, { path: file })
                }
                if (input.action === "import") {
                  if (!input.path) throw new Error("Give the handoff file to import (see task_handoff list)")
                  const file = input.path.includes("/") ? await resolvePath(context, input.path) : join(handoffs, input.path.endsWith(".md") ? input.path : `${input.path}.md`)
                  await assertAccess(context, "read", file)
                  const imported = parseHandoff(await readFile(file, "utf8"))
                  await notes.save(context.sessionID, imported)
                  return text(`Loaded the handoff's notes into this session (they are a summary; check the project before continuing):\n\n${notesText({ notes: imported })}`)
                }
                throw new Error("action must be export, import or list")
              },
            })
          }
          if (current.reminders) {
            editor.add({
              name: "reminder",
              description: "Timers for yourself. set: wake this session later with a message (e.g. minutes=40, message=\"Check whether the training run finished; if so, evaluate it\"), then end your turn; you are woken when it is due, even after a restart (while the user has paused the session it waits until they resume). Use it whenever you plan to check on something later, instead of sleep loops in the shell. every=N repeats every N minutes until cancelled. list: this session's reminders. cancel: remove one by id.",
              input: {
                type: "object",
                properties: {
                  action: { enum: ["set", "list", "cancel"] },
                  minutes: { type: "number", description: "set: minutes from now (0.25 to 10080)" },
                  at: { type: "string", maxLength: 40, description: "set: a date and time instead of minutes, ISO 8601 with time zone" },
                  message: { type: "string", maxLength: 1000, description: "set: what to check or do when it goes off, with enough detail to act on it" },
                  every: { type: "number", description: "set: repeat every this many minutes (optional)" },
                  id: { type: "string", maxLength: 100, description: "cancel: the reminder id" },
                },
                required: ["action"], additionalProperties: false,
              } as never,
              options: { codemode: false },
              execute: async (raw, context) => {
                const input = raw as { action: string; minutes?: number; at?: string; message?: string; every?: number; id?: string }
                if (input.action === "set") {
                  const reminder = await reminders.set(context.sessionID, { message: input.message ?? "", ...(input.minutes !== undefined && { minutes: input.minutes }), ...(input.at !== undefined && { at: input.at }), ...(input.every !== undefined && { every: input.every }) })
                  return text(`Reminder ${reminder.id} set for ${localTime(reminder.due)} (${dueText(reminder.due)})${reminder.every ? `, then every ${reminder.every} min` : ""}. You can end your turn now; you will be woken with your message.`, { id: reminder.id, due: reminder.due })
                }
                if (input.action === "list") {
                  const mine = await reminders.list(context.sessionID)
                  return text(mine.length ? mine.map(item => `- ${item.id} ${dueText(item.due)}${item.every ? ` (every ${item.every} min)` : ""}: ${item.message}`).join("\n") : "No reminders in this session.")
                }
                if (input.action === "cancel") {
                  if (!input.id) throw new Error("Give the id of the reminder to cancel (reminder action=list)")
                  const removed = await reminders.cancel(context.sessionID, input.id)
                  return text(removed ? `Cancelled reminder ${removed.id}: ${removed.message}` : `No reminder ${input.id} in this session.`)
                }
                throw new Error("action must be set, list or cancel")
              },
            })
          }
          if (current.documents) {
            editor.add({
              name: "read_document",
              description: "Read Word (.docx), Excel (.xlsx), PowerPoint (.pptx) or PDF files as text, with paragraph ranges, slide numbers, sheet names or page numbers. Use part to read a section: \"3\", \"2-5\", a sheet name or a label. Native text only (no OCR for scanned pages). For plain text and code use the normal read tool.",
              input: {
                type: "object",
                properties: {
                  path: { type: "string", maxLength: 4000, description: "File path (relative to the project or absolute)" },
                  part: { type: "string", maxLength: 200, description: "Which part(s): \"3\", \"2-5\", \"1,4\", a sheet name, or a label from the parts list" },
                  maxChars: { type: "integer", minimum: 2000, maximum: 200000, description: "Output limit (default 60000)" },
                },
                required: ["path"], additionalProperties: false,
              } as never,
              options: { codemode: false },
              execute: async (raw, context) => {
                const input = raw as { path: string; part?: string; maxChars?: number }
                const file = await resolvePath(context, input.path)
                const kind = documentKind(file)
                if (!kind) throw new Error(`${basename(file)} is not a .docx, .xlsx, .pptx or .pdf file; use the read tool for other files`)
                await assertAccess(context, "read", file)
                const extracted = await extractDocument(await readBounded(file, undefined, context.signal), kind, context.signal)
                return text(render(basename(file), extracted, input.part, input.maxChars ?? 60_000), { path: file, parts: extracted.sections.length })
              },
            })
          }
          if (current.search) {
            editor.add({
              name: "search_project",
              description: "Find where something is described or implemented in this project when you don't know the exact words or file: searches by meaning (or keywords) across code, notes and documents (Word, Excel, PowerPoint, PDF). Returns the best passage per file with its location. Ranked, not exhaustive: for exact strings or every occurrence use grep.",
              input: {
                type: "object",
                properties: {
                  query: { type: "string", minLength: 1, maxLength: 2000, description: "What you are looking for, in plain words" },
                  mode: { enum: ["auto", "semantic", "keyword", "hybrid"], description: "auto (default): meaning-based when available, else keywords" },
                  limit: { type: "integer", minimum: 1, maximum: 20, description: "Results (default 8, one per file)" },
                  scope: { type: "string", maxLength: 1000, description: "Only this folder (relative to the project)" },
                },
                required: ["query"], additionalProperties: false,
              } as never,
              options: { codemode: false },
              execute: async (raw, context) => {
                const input = raw as { query: string; mode?: "auto" | "semantic" | "keyword" | "hybrid"; limit?: number; scope?: string }
                const root = await directory(context)
                const scope = input.scope && isAbsolute(input.scope) ? relative(root, input.scope) : input.scope ?? ""
                if (scope.startsWith("..")) throw new Error("scope must be a folder inside the project")
                const runtime = input.mode === "keyword" ? undefined : await backend.runtime()
                const output = await new ProjectIndex(indexes, root).search(input.query, { ...(input.mode && { mode: input.mode }), ...(input.limit && { limit: input.limit }), scope, ...(runtime && { runtime }), signal: context.signal })
                let hidden = 0
                const results = []
                for (const result of output.results) {
                  try { await assertAccess(context, "read", join(root, result.path)); results.push(result) }
                  catch (error) { if (blocked(error)) hidden++; else throw error }
                }
                const lines = [`${results.length} result(s), ${output.mode} ranking; ${output.coverage.files} files indexed${output.coverage.truncated ? " (index limit reached: narrow with scope for full coverage)" : ""}${hidden ? `; ${hidden} hidden by read permissions` : ""}.`]
                if (output.note) lines.push(output.note)
                results.forEach((result, index) => lines.push(`\n${index + 1}. ${result.path} (${result.where})\n${"```"}\n${result.excerpt}\n${"```"}`))
                if (!results.length) lines.push("No matches. This does not prove absence: try other words, mode keyword, or grep.")
                if (output.coverage.unreadable.length) lines.push(`\nCould not read: ${output.coverage.unreadable.slice(0, 5).map(item => `${item.path} (${item.reason})`).join("; ")}`)
                return text(lines.join("\n"), { mode: output.mode, results: results.length })
              },
            })
          }
        }))

        registrations.push(...await installTerminals(ctx, { enabled: () => settings.current().terminals, write: () => settings.current().terminalWrite }))

        // ---- Pause gate, notes in context ----
        registrations.push(await ctx.tool.hook("execute.before", async input => {
          if (!settings.current().notes) return
          if (await notes.pausedBy(input.sessionID).catch(() => undefined)) throw new PausedError()
          notes.started(input.sessionID, input.id, describeCall(input.tool, input.input))
        }))
        registrations.push(await ctx.tool.hook("execute.after", async input => {
          notes.finished(input.sessionID, input.id)
          // A shell moved to the background keeps running during a pause: remember it so Pause and Resume can say so.
          if (input.status === "completed" && input.tool === "shell") {
            const result: unknown = (input as { result?: unknown }).result
            const output = record(result) ? result.output : undefined
            const shell = record(output) && typeof output.shellID === "string" && output.exitCode == null ? output.shellID : undefined
            const command = record(input.input) && typeof input.input.command === "string" ? input.input.command : undefined
            if (shell && command) notes.backgrounded(input.sessionID, shell, describeCall(input.tool, input.input), command)
          }
        }))
        // Background shells that end are no longer "still running"; a delivered reminder is no longer pending.
        const events = new AbortController()
        registrations.push({ dispose: () => events.abort() })
        void (async () => {
          try {
            for await (const event of ctx.event.subscribe({ types: ["shell.exited", "shell.deleted", "session.inbox.delivered", "session.inbox.cancelled"], signal: events.signal } as never) as AsyncIterable<{ type?: string; data?: { id?: string; inboxID?: string } }>) {
              if (typeof event.data?.inboxID === "string") reminders.settled(event.data.inboxID)
              else if (typeof event.data?.id === "string") notes.shellEnded(event.data.id)
            }
          } catch {}
        })()
        registrations.push(await ctx.session.hook("prompt", async input => {
          if (!settings.current().notes) return
          // A prompt from an OpenCode automation is not the user: it neither resumes a paused session nor becomes its request.
          const meta = (input as { metadata?: unknown }).metadata
          if ((record(meta) && meta.automation) || /^msg_aut_/.test(String(input.messageID ?? ""))) return
          try {
            // A new message from the user means "carry on": it resumes a paused session.
            if ((await notes.get(input.sessionID)).paused) await notes.resume(input.sessionID)
            const prompt = input.prompt as { text?: unknown }
            if (typeof prompt.text === "string") await notes.remember(input.sessionID, prompt.text)
          } catch (error) { warn("could not update task notes", error) }
        }))
        // For the models chosen in Settings, a skill the message's first request would strongly hint at is loaded
        // with the message, as if the user had mentioned it: small models often skip the hint. At most two per
        // message, never one the session has loaded before, and not for a session known to lack the skill tool.
        registrations.push(await ctx.session.hook("prompt", async input => {
          const current = settings.current()
          if (!current.topOfMind || !current.autoLoadSkills.length) return
          const meta = (input as { metadata?: unknown }).metadata
          if ((record(meta) && meta.automation) || /^msg_aut_/.test(String(input.messageID ?? ""))) return
          try {
            const prompt = input.prompt as { text?: unknown; skills?: { id: string }[] }
            const text = typeof prompt.text === "string" ? prompt.text : ""
            const user = recentOf([{ role: "user", content: text }]).user
            if (!user) return
            const info = await ctx.session.get({ sessionID: input.sessionID as never }) as unknown as { model?: unknown; location: { directory: string } }
            const known = seen.get(input.sessionID)
            const model = modelName(info.model) ?? known?.model ?? latest.model
            if (!model || !matchesModel(current.autoLoadSkills, model)) return
            if (known?.tools && !("skill" in known.tools)) return
            const tools = known?.tools ?? latest.tools ?? await registeredTools() ?? {}
            const index = capabilityIndex(tools, await skillsIn(info.location.directory))
            const before = attached.get(input.sessionID)
            const have = new Set([...(prompt.skills ?? []).map(skill => String(skill.id)), ...(known?.loaded ?? []), ...(before?.ever ?? [])])
            const wanted = (await topOfMind.skillsToLoad(input.sessionID, index, text, await fastModel(parseModelRef(model)?.providerID))).filter(name => !have.has(name))
            if (!wanted.length) return
            // Nor one the session's stored messages already hold (OpenCode's own skill action puts a skill there
            // without the markers the requests show); a session that can't be read gets the hints only.
            const context = (ctx.session as unknown as { context?: (input: { sessionID: string }) => Promise<unknown> }).context
            const present = context && storedSkills(await context({ sessionID: input.sessionID }))
            if (!present) return
            const names = wanted.filter(name => !present.has(name)).slice(0, 2)
            if (!names.length) return
            prompt.skills = [...(prompt.skills ?? []), ...names.map(id => ({ id }))]
            attached.delete(input.sessionID)
            attached.set(input.sessionID, { key: messageKey(user), skills: new Set(names), ever: new Set([...(before?.ever ?? []), ...names]) })
            if (attached.size > 500) attached.delete(attached.keys().next().value!)
          } catch (error) { warn("could not load the hinted skill with the message", error) }
        }))
        // The system prompt gets only text that never changes (the guides); whatever changes goes in the tail message at
        // the end, so the provider's cache of the conversation stays valid from request to request. Keep-alive requests
        // (OpenCode's warming), compaction and other generate requests reuse that cache only with the same system prompt,
        // so they get the same guides, in the same order, but no tail and no pause gate (a keep-alive does no work).
        const guides = (input: { system?: unknown[]; tools?: Record<string, unknown> }, current = settings.current()) => {
          if (!Array.isArray(input.system)) return
          if (current.notes && (!input.tools || "save_task_notes" in input.tools)) input.system.push({ type: "text", text: NOTES_GUIDE })
          if (current.reminders && (!input.tools || "reminder" in input.tools)) input.system.push({ type: "text", text: REMINDER_GUIDE })
        }
        const lifetimeOf = lifetimes(() => (ctx.model as unknown as { list(input: unknown): Promise<unknown> }).list({ types: ["chat"] }))
        registrations.push(await ctx.session.hook("compaction", async input => { notes.compacted(input.sessionID); attached.delete(input.sessionID); guides(input) }))
        registrations.push(await ctx.session.hook("generate", async input => { if (!fast.strip(input)) guides(input) }))
        registrations.push(await ctx.session.hook("context", async input => {
          const current = settings.current()
          const tail: string[] = []
          let checkpointRequest = false
          if (current.notes) {
            let paused: string | undefined
            try { paused = await notes.pausedBy(input.sessionID) } catch {}
            checkpointRequest = checkpointing.has(input.sessionID) && isCheckpointRequest(input.messages)
            // While paused, only the pause checkpoint's own request (no tools; its prompt is the last message) may run.
            if (paused && !checkpointRequest) throw new PausedError()
          }
          guides(input, current)
          if (current.notes) {
            if (!input.tools || "save_task_notes" in input.tools) {
              try {
                const entry = await notes.get(input.sessionID)
                const saved = notesText(entry)
                if (saved) tail.push(`Current task notes (saved earlier in this session; the user's latest message takes precedence):\n${saved}`)
                const count = notes.callsSinceNotes(input.sessionID)
                const compacted = notes.wasCompacted(input.sessionID)
                const nudge = compacted || count.sinceNudge >= 4 ? notesNudge(!!entry.notes, count.total, count.sinceNotes, compacted) : undefined
                if (nudge) { tail.push(nudge); notes.nudged(input.sessionID) }
              } catch {}
            }
          }
          if (current.topOfMind && input.tools) {
            try {
              const tools = input.tools as Record<string, { description?: string }>
              if (current.autoLoadSkills.length) remember(input.sessionID, { tools, loaded: loadedSkills(input.messages), ...((model => model && { model })(modelName((input as { model?: unknown }).model))) })
              const index = capabilityIndex(tools, "skill" in tools ? await skillsFor(input.sessionID) : [])
              let recent = recentOf(input.messages, index.filter(item => item.kind === "skill").map(item => item.name.slice("skill:".length)))
              // Skills loaded with this message need no hint to load them.
              const loadedWith = attached.get(input.sessionID)
              if (loadedWith && loadedWith.key === messageKey(recent.user)) recent = { ...recent, used: new Set([...recent.used, ...[...loadedWith.skills].map(id => `skill:${id}`)]) }
              const cues = await topOfMind.cuesWaiting(input.sessionID, index, recent, await fastModel((input as { model?: ModelRef }).model?.providerID))
              if (cues.length) tail.push(cueText(cues))
            } catch (error) { warn("top of mind skipped", error) }
          }
          if (!checkpointRequest && tail.length) {
            const model = (input as { model?: ModelRef }).model
            appendTail(input.messages as unknown[], tail, model?.id, await lifetimeOf(model))
          }
        }))

        // Sessions writing their pause checkpoint: their model request may pass the pause gate (it has no tools).
        const checkpointing = new Set<string>()
        const isCheckpointRequest = (messages: unknown) => {
          const last = Array.isArray(messages) ? messages.at(-1) as { content?: unknown } | undefined : undefined
          return JSON.stringify(last?.content ?? "").includes(CHECKPOINT_MARK)
        }
        const checkpoint = async (sessionID: string) => {
          const entry = await notes.get(sessionID)
          if (!entry.paused || checkpointing.has(sessionID)) return
          checkpointing.add(sessionID)
          await notes.checkpointed(sessionID, "saving")
          try {
            // Right after the interrupt the session may still be settling (empty reply): wait and retry a few times.
            let saved: ReturnType<typeof parseCheckpoint> | undefined
            let failure: unknown
            for (let attempt = 0; attempt < 4 && !saved; attempt++) {
              await new Promise(resolve => setTimeout(resolve, attempt ? 2500 : 1500))
              if (!(await notes.get(sessionID)).paused) return
              try {
                const reply = await ctx.session.generate({ sessionID: sessionID as never, prompt: checkpointPrompt(entry.paused, entry.notes ? notesText(entry) : undefined) } as never) as unknown as { text?: string }
                saved = parseCheckpoint(String(reply?.text ?? ""))
              } catch (error) { failure = error; warn(`pause checkpoint attempt ${attempt + 1}`, error) }
            }
            if (!saved) throw failure ?? new Error("no checkpoint")
            if (!(await notes.get(sessionID)).paused) return
            await notes.save(sessionID, saved, "checkpoint")
            await notes.checkpointed(sessionID, "saved")
          } catch (error) {
            warn("pause checkpoint failed; the notes stay as they were", error)
            await notes.checkpointed(sessionID, "failed").catch(() => {})
          } finally { checkpointing.delete(sessionID) }
        }
        const pause = async (sessionID: string) => {
          if (!settings.current().notes) throw new Error("Pause is turned off in Settings → Enhance")
          const result = await notes.pause(sessionID)
          // Only sessions with work to record need a checkpoint; it runs in the background so Pause is instant.
          const entry = await notes.get(sessionID)
          if (result.worked || entry.notes || entry.request) void checkpoint(sessionID)
          return result
        }
        const resume = async (sessionID: string, carryOn = true) => {
          const was = await notes.resume(sessionID)
          if (was && carryOn) {
            const due = settings.current().reminders ? await reminders.takeDue(sessionID).catch(() => []) : []
            await ctx.session.prompt({ sessionID: sessionID as never, text: resumePrompt(was, due.map(item => reminderText(item))) } as never)
          }
          return !!was
        }
        reminders.start()
        registrations.push(await ctx.command.transform(editor => {
          editor.add({ name: "pause", description: "Pause this session: stop the agent now and keep it stopped until you resume (oc-enhance)", execute: async ({ sessionID }) => { await pause(sessionID) } })
          editor.add({ name: "resume", description: "Resume a paused session; the agent continues from its task notes (oc-enhance)", execute: async ({ sessionID }) => { await resume(sessionID) } })
        }))

        // ---- Settings changes from the GUI or another process ----
        const reload = coalesced(() => ctx.tool.reload(), error => warn("reload failed", error))
        registrations.push({ dispose: settings.watch(() => void reload()) })

        // ---- GUI ----
        const sessionView = async (sessionID: string) => {
          const entry = await notes.get(sessionID)
          return {
            paused: !!(await notes.pausedBy(sessionID)),
            ...(entry.paused && { pausedAt: entry.paused.at, interrupted: entry.paused.interrupted, ...(entry.paused.background?.length && { background: entry.paused.background }), ...(entry.paused.checkpoint && { checkpoint: entry.paused.checkpoint }) }),
            ...(entry.notes && { notes: entry.notes }), ...(entry.saved && { saved: entry.saved }), ...(entry.request && { request: entry.request }),
            ...((last => last && { topOfMind: last })(topOfMind.last(sessionID))),
            reminders: (await reminders.list(sessionID).catch(() => [])).map(item => ({ id: item.id, message: item.message, due: item.due, ...(item.every && { every: item.every }) })),
          }
        }
        const state = async (sessionID?: string): Promise<StateView> => {
          const model = settings.current().topOfMindModel
          const health = model === "auto" ? topOfMind.lastHealth() : model ? topOfMind.health(model) : undefined
          return {
            version: VERSION, settings: settings.current(), dataDirectory: data,
            search: { ...await backend.status(), indexBytes: await folderSize(indexes) + await folderSize(join(data, "search", "home")), engineBytes: await folderSize(backend.runtimeDir) },
            ...(sessionID && { session: await sessionView(sessionID) }),
            ...(health && { topOfMindModel: health }),
          }
        }
        const sessionInput = (input: unknown) => {
          const id = record(input) ? input.sessionID : undefined
          if (typeof id !== "string" || !id) throw new Error("sessionID required")
          return id
        }
        registrations.push(await ctx.rpc.register(EnhanceRpc, withMessages({
          state: async (input: unknown) => state(record(input) && typeof input.sessionID === "string" ? input.sessionID : undefined),
          session: async (input: unknown) => sessionView(sessionInput(input)),
          update: async (input: unknown) => { await settings.update(input); await reload(); return state() },
          installSearch: async () => { void backend.install().catch(error => warn("search setup failed", error)); return state() },
          removeSearch: async () => { await backend.remove(); return state() },
          clearIndexes: async () => { await clearIndexes(indexes); await clearIndexes(join(data, "search", "home")); return state() },
          pause: async (input: unknown) => { const id = sessionInput(input); await pause(id); return sessionView(id) },
          resume: async (input: unknown) => { const id = sessionInput(input); await resume(id, !(record(input) && input.continue === false)); return sessionView(id) },
          models: async () => {
            const raw = await (ctx.model as unknown as { list(input: unknown): Promise<unknown> }).list({ types: ["chat"] }).catch(() => [])
            const list = (Array.isArray(raw) ? raw : (raw as { data?: unknown[] })?.data ?? []) as { id?: string; modelID?: string; providerID?: string; name?: string; cost?: unknown }[]
            return { models: list.filter(model => model.providerID && (model.modelID ?? model.id)).map(model => ({ id: `${model.providerID}/${model.modelID ?? model.id}`, name: model.name ?? model.modelID ?? model.id, provider: model.providerID })) }
          },
          testModel: async () => {
            const model = parseModelRef(settings.current().topOfMindModel)
            if (model) await topOfMind.test(model)
            return state()
          },
          cancelReminder: async (input: unknown) => { const id = sessionInput(input); if (record(input) && typeof input.id === "string") await reminders.cancel(id, input.id); return sessionView(id) },
        }) as never))
      } catch (error) {
        warn("disabled", error)
        await cleanup()
      }
      return cleanup
    },
  }) satisfies Plugin.Plugin
}

export default createPlugin()

/** Answers a failed RPC call with its message (shown in Settings) instead of the server's generic "RPC call failed". */
function withMessages<T extends Record<string, (input: never, context?: never) => Promise<unknown>>>(handlers: T): T {
  return Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name, async (input: never, context?: { error?: (type: "failed", message: string, data?: unknown) => unknown }) => {
    try { return await handler(input) }
    catch (error) {
      if (!context?.error) throw error
      const message = error instanceof Error ? error.message : String(error)
      return context.error("failed", message, { message })
    }
  }])) as T
}
