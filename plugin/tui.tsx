// oc-enhance in the OpenCode TUI: /enhance opens what Settings > Enhance shows in OpenCode Desktop:
// the features, the top-of-mind model, the project search engine and its indexes.
import { define, settingItems, type Admin } from "./tui-admin.js"
import { EnhanceRpc, parsePatterns, type StateView } from "./rpc.js"

const LABELS: Record<string, string> = {
  notes: "Task notes, Pause and Resume",
  reminders: "Reminders",
  topOfMind: "Top of mind (cues for what the moment calls for)",
  documents: "Read Word, Excel, PowerPoint and PDF",
  search: "Project search",
  terminals: "Shared terminals (Review pane, desktop)",
}
const megabytes = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(bytes > 100 * 1024 ** 2 ? 0 : 1)} MB`

export default define<StateView>({
  id: "oc-enhance.tui",
  title: "Enhance",
  slash: "enhance",
  description: "Task notes, reminders, top of mind, documents, project search: settings",
  rpc: EnhanceRpc,
  menu: (state, admin) => [
    ...settingItems(admin, state.settings, LABELS, ["topOfMindModel", "autoLoadSkills", "terminalWrite"]),
    {
      title: `Fast model for top of mind: ${state.settings.topOfMindModel === "auto" ? "each session's provider" : state.settings.topOfMindModel || "none (rules only)"}`, category: "Top of mind",
      ...(state.topOfMindModel?.ok === false && { description: `${state.topOfMindModel.model} is not working: ${state.topOfMindModel.error ?? "?"}` }),
      run: async (a: Admin) => {
        const { models } = (await a.try("models", {})) as { models?: { id: string; name: string; provider: string }[] } ?? {}
        if (!models) return
        const choice = await a.select<string>("Fast model", [
          { title: "Automatic: the small model of each session's provider", value: "auto" },
          { title: "None: rules only", value: "" },
          ...models.map(model => ({ title: model.name, value: model.id, description: model.id, category: model.provider })),
        ], state.settings.topOfMindModel)
        if (choice === undefined) return
        await a.try("update", { topOfMindModel: choice }, choice === "auto" ? "Top of mind uses each session's own provider" : choice ? `Top of mind uses ${choice}` : "Top of mind uses rules only")
        if (choice && choice !== "auto") {
          const next = await a.try("testModel", {}) as StateView | undefined
          if (next?.topOfMindModel) a.toast(next.topOfMindModel.ok ? `${choice} answers` : `${choice} failed: ${next.topOfMindModel.error}`, next.topOfMindModel.ok ? "success" : "error")
        }
      },
    },
    ...(state.settings.topOfMindModel && state.settings.topOfMindModel !== "auto" ? [{
      title: "Test the fast model", category: "Top of mind",
      run: async (a: Admin) => {
        const next = await a.try("testModel", {}) as StateView | undefined
        if (next?.topOfMindModel) a.toast(next.topOfMindModel.ok ? "It answers" : `Failed: ${next.topOfMindModel.error}`, next.topOfMindModel.ok ? "success" : "error")
      },
    }] : []),
    {
      title: `Load hinted skills itself for: ${state.settings.autoLoadSkills.join(", ") || "no model (hints only)"}`, category: "Top of mind",
      description: "models whose agents tend to skip a hint, e.g. local/* or *nemotron*",
      run: async (a: Admin) => {
        const text = await a.prompt("Models that get the hinted skill loaded with the message", { description: "Patterns, comma-separated (* matches anything); empty for hints only", placeholder: "local/*, *nemotron*", value: state.settings.autoLoadSkills.join(", ") })
        if (text === undefined) return
        await a.try("update", { autoLoadSkills: parsePatterns(text) }, "Saved")
      },
    },
    ...(state.search.supported ? [state.search.installing
      ? { title: `Meaning-based search: ${state.search.installing.step} (${state.search.installing.done + 1}/${state.search.installing.total})…`, category: "Project search", disabled: true, run: () => undefined }
      : state.search.installed
        ? { title: "Remove the meaning-based search engine", category: "Project search", description: `installed (${megabytes(state.search.engineBytes)}); keyword search stays`, run: (a: Admin) => a.try("removeSearch", {}, "Search engine removed") }
        : { title: "Download meaning-based search", category: "Project search", description: "about 290 MB once (ColGrep, ONNX Runtime); keyword search works without it", run: (a: Admin) => a.try("installSearch", {}, "Downloading in the background") },
    ] : []),
    { title: "Clear the search indexes", category: "Project search", description: `${megabytes(state.search.indexBytes)}; rebuilt on the next search`, run: (a: Admin) => a.try("clearIndexes", {}, "Indexes cleared") },
    {
      title: `${state.settings.terminalWrite === "ask" ? "☑" : "☐"} Ask before an agent types into a terminal`, category: "Shared terminals",
      run: (a: Admin) => a.try("update", { terminalWrite: state.settings.terminalWrite === "ask" ? "allow" : "ask" }, "Saved"),
    },
    { title: `oc-enhance ${state.version}`, category: "About", description: `data in ${state.dataDirectory}`, disabled: true, run: () => undefined },
  ],
})
