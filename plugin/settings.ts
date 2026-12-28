import { readFileSync, statSync } from "node:fs"
import { mkdir, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export const PLUGIN_ID = "oc-enhance"
export const VERSION = "1.11.1"

/** `$XDG_DATA_HOME/oc-enhance` unless configured. */
export const dataDirectory = (configured?: string) => configured ?? join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), PLUGIN_ID)

/** Runs `work` once at a time. A call during a run makes it run again, so a change made meanwhile is never missed. */
export function coalesced(work: () => Promise<unknown>, failed: (error: unknown) => void): () => Promise<void> {
  let running: Promise<void> | undefined
  let again = false
  return () => {
    again = true
    return running ??= (async () => {
      while (again) {
        again = false
        try { await work() } catch (error) { failed(error) }
      }
      running = undefined
    })()
  }
}

export interface Settings {
  /** Task notes, Pause/Resume and handoffs. */
  readonly notes: boolean
  /** The reminder tool: agents set timers that wake the session later. */
  readonly reminders: boolean
  /** Short cues for the capabilities the current moment calls for (rules, plus the fast model if one is set). */
  readonly topOfMind: boolean
  /**
   * The fast model that helps choose the cues: "auto" for the small model of each session's own provider,
   * "provider/model" for one model shared by every session, "" for rules only.
   */
  readonly topOfMindModel: string
  /**
   * Models ("local/*", "*nemotron*") whose sessions get a strongly hinted skill loaded with the user's message instead
   * of a hint to load it (small models often skip the hint). Empty: hints only.
   */
  readonly autoLoadSkills: readonly string[]
  /** read_document for Word, Excel, PowerPoint and PDF. */
  readonly documents: boolean
  /** search_project. */
  readonly search: boolean
  /** Shared Review-pane terminals (needs OpenCode Desktop). */
  readonly terminals: boolean
  /** "allow": agents type into terminals without asking; "ask": the native prompt for each write. */
  readonly terminalWrite: "allow" | "ask"
}

export const DEFAULTS: Settings = { notes: true, reminders: true, topOfMind: true, topOfMindModel: "", autoLoadSkills: [], documents: true, search: true, terminals: true, terminalWrite: "allow" }
const BOOLEANS = ["notes", "reminders", "topOfMind", "documents", "search", "terminals"] as const

export function normalizeSettings(raw: unknown, base: Settings = DEFAULTS): Settings {
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const result: Record<string, unknown> = { ...base }
  for (const key of BOOLEANS) if (typeof value[key] === "boolean") result[key] = value[key]
  if (value.terminalWrite === "allow" || value.terminalWrite === "ask") result.terminalWrite = value.terminalWrite
  if (typeof value.topOfMindModel === "string" && (/^(auto)?$/.test(value.topOfMindModel.trim()) || /^[^/\s]+\/\S+$/.test(value.topOfMindModel.trim()))) result.topOfMindModel = value.topOfMindModel.trim()
  if (Array.isArray(value.autoLoadSkills)) {
    const patterns = value.autoLoadSkills.filter((item): item is string => typeof item === "string").map(item => item.trim()).filter(item => item && item.length <= 200 && !/\s/.test(item))
    result.autoLoadSkills = [...new Set(patterns)].slice(0, 20)
  }
  return result as unknown as Settings
}

/**
 * Whether a model ("provider/id") matches one of the patterns: `*` matches anything, `?` one character, case does not
 * matter; a pattern without "/" also matches the model id alone ("*nemotron*" matches "local/nemotron-3.5").
 */
export function matchesModel(patterns: readonly string[], model: string): boolean {
  const ref = model.toLowerCase(), id = ref.slice(ref.indexOf("/") + 1)
  return patterns.some(pattern => {
    const glob = pattern.trim().toLowerCase()
    if (!glob) return false
    const regex = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`)
    return regex.test(ref) || (!glob.includes("/") && regex.test(id))
  })
}

/**
 * Changes with every write; "" without the file. The time alone is not enough: on Linux two writes a few milliseconds
 * apart can carry the same one, but each write is a new file (temporary, then renamed), so its number differs.
 */
const fileVersion = (path: string) => { try { const { mtimeMs, ino, size } = statSync(path); return `${mtimeMs}:${ino}:${size}` } catch { return "" } }

/** Settings in `<data>/settings.json`, shared by every OpenCode server and location on this computer. */
export class SettingsStore {
  #value: Settings = DEFAULTS
  #version = "unread"
  private constructor(readonly path: string) {}

  static async open(directory: string): Promise<SettingsStore> {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const store = new SettingsStore(join(directory, "settings.json"))
    store.current()
    return store
  }

  /** Current settings; re-read when the file changed (cheap: one stat). */
  current(): Settings {
    const version = fileVersion(this.path)
    if (version !== this.#version) {
      this.#version = version
      try { this.#value = version ? normalizeSettings(JSON.parse(readFileSync(this.path, "utf8"))) : DEFAULTS } catch { this.#value = DEFAULTS }
    }
    return this.#value
  }

  async update(patch: unknown): Promise<Settings> {
    const next = normalizeSettings(patch, this.current())
    const temporary = `${this.path}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 })
    await rename(temporary, this.path)
    return this.current()
  }

  /** Calls `listener` when settings change (here or in another process). Returns a stop function. */
  watch(listener: (settings: Settings) => void, intervalMs = 3000): () => void {
    let last = JSON.stringify(this.current())
    const timer = setInterval(() => {
      const now = JSON.stringify(this.current())
      if (now !== last) { last = now; listener(this.current()) }
    }, intervalMs)
    timer.unref?.()
    return () => clearInterval(timer)
  }
}

