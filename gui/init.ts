// oc-enhance in OpenCode Desktop: Pause and Resume and the agent's reminders above the message box, the Enhance
// settings page, and the shared terminals the server part relays to a Desktop window.
import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

const ADMIN = "oc-enhance.admin"
const TERMINALS = "oc-enhance.terminals"

type Feature = "notes" | "reminders" | "topOfMind" | "documents" | "search" | "terminals"
interface Reminder { id: string; message: string; due: number; every?: number }
interface SessionView {
  paused: boolean
  pausedAt?: number
  interrupted?: string[]
  background?: string[]
  checkpoint?: "saving" | "saved" | "failed"
  reminders?: Reminder[]
}
interface StateView {
  version: string
  dataDirectory: string
  settings: Record<Feature, boolean> & { topOfMindModel: string; autoLoadSkills: string[]; terminalWrite: "ask" | "allow" }
  search: {
    supported: boolean; platform: string; installed: boolean; error?: string
    installing?: { step: string; done: number; total: number }
    indexBytes: number; engineBytes: number
  }
  topOfMindModel?: { model: string; ok: boolean; at: number; error?: string }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^.*?Error: /, "")
const megabytes = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(0, Math.round(bytes / 1e6))} MB`
const ago = (at: number) => { const m = Math.round((Date.now() - at) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago` }
const until = (due: number) => { const m = Math.round((due - Date.now()) / 60000); return m <= 0 ? "due now" : m < 60 ? `in ${m} min` : `in ${(m / 60).toFixed(1)} h` }
const parsePatterns = (text: string) => text.split(/[,\n]/).map(part => part.trim()).filter(Boolean).slice(0, 50)

export default plugin.defineWindow(ctx => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Toast = ctx.GetService("Toast")
  const Dialog = ctx.GetService("Dialog")
  const Terminal = ctx.GetService("Terminal")
  let alive = true
  ctx.Disposing.Connect(() => { alive = false })

  /** Calls the server part; throws with its message when it fails. */
  async function rpc<T>(rpcId: string, method: string, input: object, where?: { server?: string; directory?: string }): Promise<T> {
    const res = await Server.RpcAsync(rpcId, method, input, { ...(where?.server && { server: where.server }), ...(where?.directory && { directory: where.directory }) })
    if (!res.ok) throw Object.assign(new Error(res.json?.message ?? res.json?.error?.message ?? res.error ?? `HTTP ${res.status}`), { type: res.json?.type })
    const json = res.json as { output?: unknown } | undefined
    return (json && typeof json === "object" && "output" in json ? json.output : json) as T
  }

  // ---- Pause / Resume and reminders, above the message box --------------------------------------------------------
  // "off": this server has no oc-enhance. "down": it has not answered yet (the service is starting, say).
  const views = new Map<string, SessionView | "off" | "down">()
  const busy = new Set<string>()
  const inFlight = new Set<string>()
  const where = (sessionId: string, directory?: string) => {
    const session = Sessions.Get(sessionId)
    return { key: `${session?.serverId ?? "local"}:${sessionId}`, server: session?.serverId, directory: directory ?? session?.directory }
  }
  const refreshPills = () => { pausePill.Refresh(); reminderPill.Refresh() }
  const store = (key: string, view: SessionView | "off" | "down") => {
    if (JSON.stringify(views.get(key)) === JSON.stringify(view)) return
    views.set(key, view)
    refreshPills()
  }
  async function load(sessionId: string, directory?: string) {
    const at = where(sessionId, directory)
    if (inFlight.has(at.key)) return
    inFlight.add(at.key)
    try { store(at.key, await rpc<SessionView>(ADMIN, "session", { sessionID: sessionId }, at)) }
    catch (cause) {
      // A failed call must not hide the pills: keep what was last known.
      const known = views.get(at.key)
      if (typeof known !== "object") store(at.key, (cause as { type?: string }).type === "rpc.unavailable" ? "off" : "down")
    }
    finally { inFlight.delete(at.key) }
  }
  async function act(sessionId: string, action: "pause" | "resume", directory?: string) {
    const at = where(sessionId, directory)
    if (busy.has(at.key)) return
    busy.add(at.key)
    refreshPills()
    try {
      store(at.key, await rpc<SessionView>(ADMIN, action, { sessionID: sessionId }, at))
      if (action === "pause") Toast.Success("Paused", "The agent stopped and stays stopped until you resume or send a message.")
    } catch (cause) { Toast.Error(action === "pause" ? "Could not pause" : "Could not resume", message(cause)) }
    finally { busy.delete(at.key); refreshPills() }
  }
  async function cancelReminder(sessionId: string, id: string, directory?: string) {
    const at = where(sessionId, directory)
    try { store(at.key, await rpc<SessionView>(ADMIN, "cancelReminder", { sessionID: sessionId, id }, at)); Toast.Success("Reminder cancelled") }
    catch (cause) { Toast.Error("Could not cancel the reminder", message(cause)) }
  }

  // The shown session is checked every 3 s; countdowns redraw every 15 s.
  task.spawn(async () => {
    let ticks = 0
    while (alive) {
      const session = Sessions.Routed()
      if (session && !session.parentId) await load(session.id, session.directory)
      if (++ticks % 5 === 0) reminderPill.Refresh()
      await task.wait(3)
    }
  })

  const reminderPill = ctx.AddComposerPill({
    id: "reminders", order: 49,
    show: props => {
      const view = views.get(where(props.sessionId).key)
      if (typeof view !== "object" || !view.reminders?.length) return null
      const list = [...view.reminders].sort((a, b) => a.due - b.due)
      const next = list[0]!
      const due = next.due <= Date.now()
      const count = list.length
      return {
        label: view.paused && due ? "Reminder waits for Resume" : due ? "Reminder due, waking agent…" : count === 1 ? `Agent wakes ${until(next.due)}` : `${count} reminders · next ${until(next.due)}`,
        icon: "notifications", tone: "warning",
        title: `The agent set ${count === 1 ? "a reminder" : `${count} reminders`} and continues by itself when ${count === 1 ? "it is" : "each is"} due; you don't need to prompt it. Pick one to cancel it.`,
        rows: list.slice(0, 6).map(item => ({
          id: `reminder-${item.id}`, icon: "notifications", label: item.message.replace(/\s+/g, " ").slice(0, 110),
          detail: `${until(item.due)}${item.every ? `, every ${item.every} min` : ""} · cancel`,
          run: () => void cancelReminder(props.sessionId, item.id, props.directory),
        })),
      }
    },
  })

  const pausePill = ctx.AddComposerPill({
    id: "pause", order: 50,
    show: props => {
      const at = where(props.sessionId, props.directory)
      const view = views.get(at.key)
      if (view === undefined) { task.defer(() => void load(props.sessionId, props.directory)); return null }
      if (view === "off") return null
      if (view === "down") return {
        label: "Pause unavailable", icon: "status", tone: "warning", title: "oc-enhance is not answering, so Pause and reminders can't be shown. This retries by itself.",
        rows: [{ id: "retry", label: "Try again now", icon: "refresh", run: () => void load(props.sessionId, props.directory) }],
      }
      if (busy.has(at.key)) return { label: view.paused ? "Resuming…" : "Pausing…", icon: "status" }
      if (!view.paused) return { label: "Pause", icon: "stop", title: "Pause: stop the agent now and keep it stopped until you resume" }
      const checkpoint = view.checkpoint === "saving" ? " · saving notes…" : view.checkpoint === "failed" ? " · notes not updated" : ""
      return {
        label: "Paused · Resume", icon: "status", tone: "warning", title: "Paused. Resume lets the agent continue where it stopped.",
        rows: [
          { id: "resume", label: "Resume (agent continues)", icon: "enter", run: () => void act(props.sessionId, "resume", props.directory) },
          ...(view.pausedAt ? [{ id: "when", label: `Paused ${ago(view.pausedAt)}${checkpoint}` }] : []),
          ...[...new Set(view.interrupted ?? [])].slice(0, 4).map((label, index) => ({ id: `stopped-${index}`, label: `Stopped: ${label}`.slice(0, 120) })),
          ...(view.background ?? []).slice(0, 4).map((label, index) => ({ id: `bg-${index}`, label: `Stopped background: ${label}`.slice(0, 120) })),
        ],
      }
    },
    run: props => void act(props.sessionId, "pause", props.directory),
  })


  // ---- Settings › Enhance --------------------------------------------------------------------------------------------
  const settingsChanged = ctx.CreateSignal()
  let state: StateView | undefined
  let stateError: string | undefined
  let loading = false
  async function refreshState() {
    if (loading) return
    loading = true
    try { state = await rpc<StateView>(ADMIN, "state", {}); stateError = undefined }
    catch (cause) { stateError = message(cause) }
    finally { loading = false; settingsChanged.Fire() }
  }
  async function change(action: () => Promise<unknown>, success?: string) {
    try { const next = await action() as StateView | undefined; if (next?.settings) state = next; if (success) Toast.Success(success) }
    catch (cause) { Toast.Error("Enhance", message(cause)) }
    finally { await refreshState() }
  }
  async function pickModel() {
    try {
      const { models } = await rpc<{ models: { id: string; name: string; provider: string }[] }>(ADMIN, "models", {})
      const choice = await Dialog.SelectAsync({
        title: "Fast model for top of mind", placeholder: "Search models", value: state?.settings.topOfMindModel || "none",
        options: [{ value: "auto", label: "Automatic", description: "The small model of each session's own provider, such as Haiku for Claude and Flash-Lite for Gemini" },
          { value: "none", label: "None (rules only)", description: "Cues from simple rules; no extra model requests" },
          ...models.map(model => ({ value: model.id, label: model.name, description: model.id, group: model.provider }))],
      })
      if (choice == null) return
      const model = choice === "none" ? "" : choice
      await change(() => rpc(ADMIN, "update", { topOfMindModel: model }))
      if (!model) { Toast.Success("Top of mind uses rules only"); return }
      if (model === "auto") { Toast.Success("Top of mind uses each session's own provider"); return }
      // Check right away: a model that is gone or out of quota would otherwise fail silently.
      const next = await rpc<StateView>(ADMIN, "testModel", {})
      state = next
      settingsChanged.Fire()
      if (next.topOfMindModel?.ok) Toast.Success(`Top of mind uses ${model}`)
      else Toast.Error(`${model} did not answer`, next.topOfMindModel?.error ?? "no answer")
    } catch (cause) { Toast.Error("Enhance", message(cause)) }
  }
  async function testModel() {
    await change(async () => {
      const next = await rpc<StateView>(ADMIN, "testModel", {})
      if (next.topOfMindModel?.ok) Toast.Success("The model answered")
      else Toast.Error("The model did not answer", next.topOfMindModel?.error ?? "no answer")
      return next
    })
  }
  async function editAutoLoad() {
    const text = await Dialog.PromptAsync({
      title: "Models that get the hinted skill loaded with the message",
      body: "For agents that tend to skip a hint to load a skill (often small or local models). Patterns, comma-separated; * matches anything. Empty: hints only.",
      placeholder: "local/*, *nemotron*", initial: state?.settings.autoLoadSkills.join(", ") ?? "",
    })
    if (text == null) return
    await change(() => rpc(ADMIN, "update", { autoLoadSkills: parsePatterns(text) }), "Saved")
  }
  // While a download runs, keep its progress current.
  task.spawn(async () => { while (alive) { await task.wait(1.5); if (state?.search.installing) await refreshState() } })

  const toggle = (key: Feature) => ui.switch({
    checked: !!state?.settings[key], label: key,
    onChange: event => void change(() => rpc(ADMIN, "update", { [key]: event.checked ?? !state?.settings[key] })),
  })
  const button = (text: string, onPress: () => void, variant: "ghost" | "contrast" = "ghost", icon?: IconName) =>
    ui.button({ text, size: "small", variant, ...(icon && { icon }), onPress: () => onPress() })
  const note = (text: string, color: Color = "text-weak") => ui.text(text, { size: 12, color, wrap: true })
  const extra = (...children: UiNode[]) => ui.col({ gap: 6, pl: 4, pb: 4 }, children)

  function featureRows(s: StateView): UiNode[] {
    const on = s.settings
    const row = (key: Feature, title: string, description: string) => ui.settingsRow({ id: key, title, description }, toggle(key))
    const rows: UiNode[] = [
      row("notes", "Pause and Resume", "Pause above the message box stops the agent, its subagents and the background commands it started, and keeps everything stopped until you resume; the agent then continues from short task notes it keeps for itself."),
      row("reminders", "Reminders", "Agents set timers for themselves (\"in 40 min, check the training run\") and are woken when they are due, even after a restart. A pill above the message box shows when; pick one there to cancel it."),
      row("topOfMind", "Top of mind", "Before each step, agents get at most three short cues for the tools and skills that moment calls for, chosen by simple rules and, optionally, a fast model. Prompt caching keeps working."),
    ]
    if (on.topOfMind) rows.push(extra(
      ui.row({ gap: 8, align: "center" }, [
        note(`Fast model: ${on.topOfMindModel === "auto" ? "automatic, from each session's provider" : on.topOfMindModel || "none, rules only"}`), ui.spacer(),
        ...(on.topOfMindModel && on.topOfMindModel !== "auto" ? [button("Test", () => void testModel())] : []), button("Choose…", () => void pickModel()),
      ]),
      ...(on.topOfMindModel && s.topOfMindModel?.ok === false ? [note(`${s.topOfMindModel.model} is not working, so only the rules choose cues: ${s.topOfMindModel.error}. Choose another model, or None.`, "status-danger")] : []),
      ui.row({ gap: 8, align: "center" }, [
        note(`Load the hinted skill with the message for: ${on.autoLoadSkills.join(", ") || "no model (hints only)"}`), ui.spacer(),
        button("Edit…", () => void editAutoLoad()),
      ]),
    ))
    rows.push(row("documents", "Read Word, Excel, PowerPoint and PDF", "Agents read .docx, .xlsx, .pptx and .pdf files as text, by page, slide or sheet (no OCR for scanned pages)."))
    rows.push(row("search", "Project search", "Agents find where something is described or implemented when they don't know the exact words, across code and documents. Indexes live in oc-enhance's data folder, never in your projects."))
    if (on.search) {
      const search = s.search
      const engine: UiNode[] = !search.supported
        ? [note(`Meaning-based search is not available for ${search.platform}; keyword search works.`)]
        : search.installing
          ? [ui.row({ gap: 8, align: "center" }, [ui.loader({}), note(`${search.installing.step} (${search.installing.done + 1}/${search.installing.total})…`)])]
          : [ui.row({ gap: 8, align: "center" }, [
              note(search.installed ? `Meaning-based search: installed (${megabytes(search.engineBytes)}).` : "Meaning-based search: not installed (about 290 MB once: ColGrep, ONNX Runtime, LateOn-Code-edge model)."),
              ui.spacer(),
              search.installed ? button("Remove", () => void change(() => rpc(ADMIN, "removeSearch", {}), "Search engine removed"))
                : button("Download", () => void change(() => rpc(ADMIN, "installSearch", {})), "contrast", "download"),
            ])]
      rows.push(extra(
        ...engine,
        ...(search.error ? [note(`Download failed: ${search.error}`, "status-danger")] : []),
        ui.row({ gap: 8, align: "center" }, [note(`Indexes: ${megabytes(search.indexBytes)}`), ui.spacer(),
          button("Clear indexes", () => void change(() => rpc(ADMIN, "clearIndexes", {}), "Indexes cleared; they are rebuilt on the next search"))]),
      ))
    }
    rows.push(row("terminals", "Shared terminals", "Agents can list, read, type into and open this session's terminals while OpenCode Desktop is open. You see everything they type."))
    if (on.terminals) rows.push(ui.settingsRow({ id: "terminal-write", title: "Ask before an agent types into a terminal" },
      ui.switch({ checked: on.terminalWrite === "ask", onChange: event => void change(() => rpc(ADMIN, "update", { terminalWrite: event.checked ? "ask" : "allow" })) })))
    return rows
  }

  ctx.AddSettingsPage({
    id: "enhance", title: "Enhance", icon: "sliders",
    description: "Small additions to OpenCode. Each can be turned off; OpenCode's own tools are never changed or blocked.",
    entries: [{ id: "enhance", title: "Enhance", description: "Pause and Resume, reminders, top of mind, documents, project search, shared terminals", keywords: "oc-enhance pause resume notes reminders timers documents search terminals" }],
    render: view => {
      if (!state && !stateError && !loading) task.defer(() => void refreshState())
      return view.Memo("enhance", `${settingsChanged.Version()}:${view.dark}`, () => {
        if (!state) return stateError
          ? note(`oc-enhance is not answering: ${stateError}. Is it installed on this server?`, "status-danger")
          : ui.loader({})
        return ui.col({ gap: 12, w: "full" }, [
          ui.settingsList({ title: "Features" }, featureRows(state)),
          note(`oc-enhance ${state.version} · data in ${state.dataDirectory} · settings apply to every session on this computer.`),
        ])
      })
    },
  })

  // ---- Shared terminals: run the server part's relayed requests with this window's access ----------------------
  interface Screen { info: { status: string }; text: string; cursor: { x: number; y: number } }
  type Operation =
    | { op: "list"; sessionID: string }
    | { op: "snapshot"; id: string }
    | { op: "create"; sessionID: string; input: { title?: string; command?: string; args?: string[]; cwd?: string } }
    | { op: "write"; id: string; data: string }
  const quote = (text: string) => /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`
  async function get<T>(path: string, at: { server?: string; directory?: string }): Promise<T> {
    const res = await Server.RequestAsync("GET", path, undefined, { ...(at.server && { server: at.server }), ...(at.directory && { directory: at.directory }) })
    if (!res.ok) throw new Error(res.json?.message ?? res.error ?? `HTTP ${res.status}`)
    return (res.json?.data ?? res.json) as T
  }
  async function perform(operation: Operation, at: { server?: string; directory?: string }): Promise<unknown> {
    switch (operation.op) {
      case "list": return get(`/api/experimental/session/${Server.EncodeUri(operation.sessionID)}/terminal`, at)
      case "snapshot": return get<Screen>(`/api/experimental/persistent-pty/${Server.EncodeUri(operation.id)}/snapshot`, at)
      case "create": {
        const listPath = `/api/experimental/session/${Server.EncodeUri(operation.sessionID)}/terminal`
        const before = new Set((await get<{ id: string }[]>(listPath, at)).map(item => item.id))
        // OpenAsync may answer with the terminal it showed before the new one exists, or with nothing for a session
        // this window doesn't show; the new terminal is the one that wasn't listed before.
        const shown = (await Terminal.OpenAsync(operation.sessionID, true).catch(() => undefined))?.id ?? undefined
        const fresh = async () => (await get<{ id: string }[]>(listPath, at)).find(item => !before.has(item.id))?.id
        let id: string | undefined
        for (let i = 0; i < 8 && !id; i++) { await task.wait(0.25); id = await fresh() }
        if (!id) {
          Terminal.New(operation.sessionID)
          for (let i = 0; i < 20 && !id; i++) { await task.wait(0.25); id = await fresh() }
        }
        if (!id && shown && !before.has(shown)) id = shown
        if (!id) throw new Error("This session can't start a terminal here")
        const opened = { id }
        const session = Terminal.Attach(opened.id)
        const { cwd, command, args } = operation.input
        if (session && cwd) session.Write(`cd ${quote(cwd)}\r`)
        if (session && command) session.Write(`${[command, ...(args ?? [])].map(quote).join(" ")}\r`)
        const list = await get<{ id: string }[]>(`/api/experimental/session/${Server.EncodeUri(operation.sessionID)}/terminal`, at)
        return list.find(item => item.id === opened.id) ?? { id: opened.id, title: operation.input.title ?? "Terminal", status: "running" }
      }
      case "write": {
        const screen = await get<Screen>(`/api/experimental/persistent-pty/${Server.EncodeUri(operation.id)}/snapshot`, at)
        if (screen.info.status !== "running") throw new Error("The terminal has exited")
        const session = Terminal.Attach(operation.id)
        if (!session) throw new Error("Could not attach to the terminal")
        session.Write(operation.data)
        await task.wait(0.15)
        return { written: true }
      }
    }
  }
  function handle(id: string, operation: Operation, at: { server?: string; directory?: string }) {
    task.spawn(async () => {
      try { if (!(await rpc<{ ok: boolean }>(TERMINALS, "claim", { id }, at)).ok) return } catch { return }
      try { await rpc(TERMINALS, "respond", { id, ok: true, result: await perform(operation, at) }, at) }
      catch (error) { await rpc(TERMINALS, "respond", { id, ok: false, error: message(error).slice(0, 2000) }, at).catch(() => {}) }
    })
  }
  Server.OnEvent(`rpc.${TERMINALS}.request`, { allServers: true }).Connect(event => {
    const { id, operation } = (event.data ?? {}) as { id?: string; operation?: Operation }
    if (id && operation) handle(id, operation, { server: event.serverId, directory: event.directory })
  })
  // The server part keeps one relay per folder, and its events may not reach this window: long-poll every folder
  // with an open session for requests nobody has claimed (a claim makes sure each runs once).
  const polling = new Map<string, { server?: string; directory: string }>()
  const wanted = () => {
    const next = new Map<string, { server?: string; directory: string }>()
    for (const session of [...Sessions.Open(), Sessions.Routed()]) {
      if (!session?.directory) continue
      next.set(`${session.serverId}|${session.directory}`, { server: session.serverId, directory: session.directory })
    }
    return next
  }
  function poll(key: string, at: { server?: string; directory: string }) {
    task.spawn(async () => {
      while (alive && polling.has(key)) {
        try {
          const res = await Server.RpcAsync(TERMINALS, "next", { waitMs: 20000 }, { ...(at.server && { server: at.server }), directory: at.directory, timeout: 30 })
          const requests = ((res.json as { output?: { requests?: unknown } } | undefined)?.output?.requests ?? []) as { id: string; operation: Operation }[]
          if (!res.ok) { await task.wait(10); continue }
          for (const request of requests) handle(request.id, request.operation, at)
          if (!requests.length) await task.wait(0.2)
          else await task.wait(1)
        } catch { await task.wait(10) }
      }
    })
  }
  task.spawn(async () => {
    while (alive) {
      const next = wanted()
      for (const key of [...polling.keys()]) if (!next.has(key)) polling.delete(key)
      for (const [key, at] of next) if (!polling.has(key)) { polling.set(key, at); poll(key, at) }
      await task.wait(5)
    }
  })
})
