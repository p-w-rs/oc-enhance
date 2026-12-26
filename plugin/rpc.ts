import type { Rpc } from "@opencode/plugin/rpc"
import type { BackendStatus } from "./backend.js"
import type { Notes } from "./notes.js"
import type { Settings } from "./settings.js"

/** Model patterns typed into a settings field ("local/*, *nemotron*"): separated by commas or spaces. */
export const parsePatterns = (text: string) => text.split(/[,\s]+/).map(item => item.trim()).filter(Boolean)

const output = {} as const
/** A handler that throws answers with its message (shown to the user), not the server's generic "RPC call failed". */
const errors = { failed: { type: "object" } } as const
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false }) as const
const sessionID = { type: "string", minLength: 1, maxLength: 200 }

export const EnhanceRpc = {
  id: "oc-enhance.admin",
  methods: {
    state: { input: object({ sessionID }), output, errors },
    session: { input: object({ sessionID }, ["sessionID"]), output, errors },
    update: {
      input: object({ notes: { type: "boolean" }, reminders: { type: "boolean" }, topOfMind: { type: "boolean" }, topOfMindModel: { type: "string", maxLength: 300 }, autoLoadSkills: { type: "array", maxItems: 20, items: { type: "string", maxLength: 200 } }, documents: { type: "boolean" }, search: { type: "boolean" }, terminals: { type: "boolean" }, terminalWrite: { enum: ["allow", "ask"] } }),
      output, errors,
    },
    installSearch: { input: object({}), output, errors },
    removeSearch: { input: object({}), output, errors },
    clearIndexes: { input: object({}), output, errors },
    pause: { input: object({ sessionID }, ["sessionID"]), output, errors },
    resume: { input: object({ sessionID, continue: { type: "boolean" } }, ["sessionID"]), output, errors },
    models: { input: object({}), output, errors },
    testModel: { input: object({}), output, errors },
    cancelReminder: { input: object({ sessionID, id: { type: "string", minLength: 1, maxLength: 100 } }, ["sessionID", "id"]), output, errors },
  },
  events: {},
} as const satisfies Rpc.PortableDefinition

export interface SessionView {
  readonly paused: boolean
  readonly pausedAt?: number
  readonly interrupted?: readonly string[]
  readonly background?: readonly string[]
  readonly checkpoint?: "saving" | "saved" | "failed"
  readonly reminders?: readonly { readonly id: string; readonly message: string; readonly due: number; readonly every?: number }[]
  readonly notes?: Notes
  readonly topOfMind?: { readonly cues: readonly { readonly name: string; readonly why: string; readonly source: string }[]; readonly at: number }
  readonly saved?: { readonly at: number; readonly by: "agent" | "checkpoint" }
  readonly request?: string
}

export interface StateView {
  readonly version: string
  readonly settings: Settings
  readonly search: BackendStatus & { readonly indexBytes: number; readonly engineBytes: number }
  readonly dataDirectory: string
  readonly session?: SessionView
  /** The top-of-mind model's last answer or failure (none yet: not asked since OpenCode started). */
  readonly topOfMindModel?: { readonly model: string; readonly ok: boolean; readonly at: number; readonly error?: string }
}
