// Asks the fast model. A direct request is tried first. Some providers sign in only requests that belong to a session
// (OpenCode's Google AI Ultra plan adds its sign-in in a session hook), so when the direct one fails, the question goes
// through an archived helper session of this plugin, one per model and folder, and the provider keeps that way until the
// next restart. The helper session's requests carry only the question: `strip` takes out the system prompt and tools.
import type { KV } from "./notes.js"
import type { ModelRef } from "./topofmind.js"

export interface FastModelHost {
  /** A request without a session. */
  direct(model: ModelRef, prompt: string): Promise<string>
  /** Creates an archived session on this model; resolves with its id. */
  createSession(model: ModelRef): Promise<string>
  sessionExists(sessionID: string): Promise<boolean>
  /** A one-off request of a session; adds nothing to it. */
  inSession(sessionID: string, prompt: string): Promise<string>
}

const SYSTEM = "Answer the message exactly in the format it asks for, with nothing else."

export class FastModel {
  readonly #helpers = new Set<string>()
  readonly #sessions = new Map<string, Promise<string>>()
  /** Providers whose direct requests failed while the helper session worked. */
  readonly #viaSession = new Set<string>()

  constructor(private readonly host: FastModelHost, private readonly kv: Pick<KV, "get" | "set">, private readonly directory: string) {}

  async ask(model: ModelRef, prompt: string): Promise<string> {
    if (this.#viaSession.has(model.providerID)) return this.#throughSession(model, prompt)
    try {
      return await this.host.direct(model, prompt)
    } catch (error) {
      let text: string
      // The first error is the one worth showing: the helper session is only another way to the same model.
      try { text = await this.#throughSession(model, prompt) } catch { throw error }
      this.#viaSession.add(model.providerID)
      return text
    }
  }

  /** For the session "generate" hook: true when this is a helper session's request, now reduced to the question. */
  strip(input: { sessionID: string; system?: unknown[]; tools?: Record<string, unknown> }): boolean {
    if (!this.#helpers.has(input.sessionID)) return false
    input.system?.splice(0, input.system.length, { type: "text", text: SYSTEM })
    for (const name of Object.keys(input.tools ?? {})) delete input.tools![name]
    return true
  }

  async #throughSession(model: ModelRef, prompt: string): Promise<string> {
    const key = `fastmodel/${model.providerID}/${model.id}/${this.directory}`
    let session = this.#sessions.get(key)
    if (!session) {
      this.#sessions.set(key, session = this.#session(key, model))
      session.catch(() => this.#sessions.delete(key))
    }
    try {
      return await this.host.inSession(await session, prompt)
    } catch (error) {
      this.#sessions.delete(key) // looked up again next time: the user may have deleted the session
      throw error
    }
  }

  async #session(key: string, model: ModelRef): Promise<string> {
    const stored = await this.kv.get(key)
    const id = typeof stored === "string" && await this.host.sessionExists(stored) ? stored : await this.host.createSession(model)
    if (id !== stored) await this.kv.set(key, id as never)
    this.#helpers.add(id)
    return id
  }
}
