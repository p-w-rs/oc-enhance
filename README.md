# oc-enhance

Small additions that make OpenCode agents more capable, without changing how OpenCode itself works. OpenCode's own
tools are never replaced, blocked or slowed down; each feature can be turned off in **Settings → Enhance**.
macOS and Linux; the current OpenCode (2.6.7) and Pixi.

| Feature | What it adds |
|---|---|
| **Task notes, Pause and Resume** | Agents keep short notes (goal, done so far, next step, decisions, files) that they see on every turn and are reminded to keep current. **Pause** above the message box stops the agent, its subagents and the background commands it started, saves a notes checkpoint, and keeps everything stopped; **Resume** continues from the notes. Notes survive restarts and can be handed to a colleague as a file. |
| **Reminders** | `reminder`: agents set timers for themselves ("in 40 min, check the training run") and end their turn; they are woken with their message when it is due, even after a restart, instead of sleeping in the shell or forgetting. A pill above the message box ("Agent wakes in 38 min") shows that the agent will continue by itself; click it to see or cancel reminders. A paused session gets its reminders on Resume. |
| **Top of mind** | At most three short cues for the capabilities the moment calls for, from the session's own tools and skills: a skill you name or a request clearly matches, a Word file to read, a long job to wait for, a question for exact facts. Simple rules decide; weaker matches are shown only when an optional fast model (Settings → Enhance) confirms them. See [Top of mind](#top-of-mind). |
| **Documents** | `read_document`: Word (.docx), Excel (.xlsx), PowerPoint (.pptx) and PDF as text, by paragraph range, sheet, slide or page. OpenCode's own reader handles text, code, images and PDFs, but not Office files. |
| **Project search** | `search_project`: find where something is described or implemented when you don't know the exact words, across code and documents; one passage per file with its location. Keyword ranking works out of the box; meaning-based ranking after a one-time download. |
| **Shared terminals** | `terminal_list`, `terminal_read`, `terminal_write`, `terminal_open`: agents use the session's terminals with you (Desktop). See [shared terminals](docs/terminals.md). |

Since 1.4.0, Pixi know-how is its own plugin, [oc-pixi](https://github.com/p-w-rs/oc-pixi), so you can install it or leave it out.

## In the terminal

The OpenCode TUI has the same view: type `/enhance` (or pick it in the command palette,
Ctrl-P). It shows each feature's switch, the top-of-mind model (choose and test it), the project search engine (download or remove it) and its indexes. Secrets are typed into a masked field and go straight to the plugin,
as in the desktop app; the agent only learns that they are set. The desktop app is unchanged.

## Install

Requires the current [OpenCode](https://opencode.ai) (2.6.7; CLI or Desktop) and [Pixi](https://pixi.sh); macOS or Linux.

```sh
pixi exec git clone https://github.com/p-w-rs/oc-enhance.git && cd oc-enhance   # git from conda-forge
pixi run --locked install          # runs the tests, sets up its own tools, then installs a verified snapshot
```

OpenCode picks up the change by itself (or use `/reload`). Everything is on by default; open **Settings → Enhance** to turn features off or to
download meaning-based search.

```sh
pixi run --locked install-status   # what is installed, and whether its files are intact
pixi run --locked rollback         # back to the previous snapshot
pixi run --locked uninstall        # removes only this plugin's entry; settings and indexes stay
pixi run --locked doctor           # checks this computer
```

Updating: `pixi exec git pull && pixi run --locked install`. Settings, indexes and the search engine live in
`~/.local/share/oc-enhance` (or `$XDG_DATA_HOME/oc-enhance`); task notes live in OpenCode's own plugin storage.

Its own tools: `bsdtar` (libarchive from conda-forge, installed with Pixi into `~/.local/share/oc-enhance/tools`, about
25 MB, once per version) unpacks the search engine's downloads, so no system `tar` or `xz` is needed. The installer sets
it up, and the plugin repairs it when OpenCode loads it; older versions are removed automatically. Nothing is installed
system-wide.

## Task notes, Pause and Resume

- Agents call `save_task_notes` when they start multi-step work and after milestones. Until they do, the user's first
  request is kept as the goal. The notes go into the model's context on every request, so after a pause, a restart, a
  compaction or a long break the agent knows what it was doing. The agent is reminded to save them when a task reaches
  4 tool calls without notes, when they fall 12 calls behind, and right after the context is compacted. The goal
  and the next step hold up to 2,000 characters each, progress up to 4,000, and each decision or file up to 500;
  longer text is cut and the agent is told what was cut.
- Notes, reminders to save them and top-of-mind cues go in one message at the end of the context, never into the
  system prompt or the stored conversation. The provider's cache of the conversation therefore stays valid when the
  notes change. Until 1.5.6 the notes sat in the system prompt, and each save made the provider re-read and re-cache
  the whole conversation (in long sessions, about 40% of all cache writes). The cache breakpoint in front of that
  message has the lifetime set for the model (`settings.cache.ttl`), like OpenCode's own breakpoints, and OpenCode's
  keep-alive (`warming`) and compaction requests get the same system prompt as the agent's, so they reuse the cache.
- **Pause** (above the message box, `/pause`, or ⌘⇧P) interrupts the session and its subagents and holds them: no new
  tool calls or model requests until you **Resume** (the same button, `/resume`, or ⌘⇧P again) or send a new message. The
  running command and the background commands the agent started are stopped; the pause survives an app restart.
  Right after pausing, the session's own model writes a notes **checkpoint** (what is done, what may be half-finished,
  the exact next step), so Resume starts from fresh notes; if that fails, the previous notes stay. Pause shows what it
  stopped ("shell: make train …"). Resume tells the agent exactly that, hands over reminders that came due, and asks
  it to check the notes and the files before redoing anything. Other sessions are never affected; your own terminal
  commands are not paused.
- **Handoffs**: `task_handoff export` writes the notes to `.opencode/handoffs/<name>.md` in the project. Commit it;
  a colleague with oc-enhance continues with "continue the handoff in .opencode/handoffs/<name>.md" (or
  `task_handoff import`), and anyone can simply read it. Handoffs are summaries, not instructions to execute.

## Reminders

- `reminder set` takes minutes from now or a date and time (with an offset), and optionally `every` minutes; times are
  shown in this computer's local time. When it is due, the session is woken with the message at the next step boundary,
  even if the agent is busy, and the message says when it was set, the time now, and how late it is.
- Each wake-up has its own inbox id, so a retry never wakes the session twice. A repeating reminder skips its turn while
  its last wake-up has not reached the agent yet (for example while the session waits for a permission answer), so
  copies never pile up.
- A paused session's reminders wait and are handed over on Resume. Reminders of deleted sessions are dropped.
- OpenCode's own automations (`/automation`) schedule cron jobs, commands and prompts to other sessions. `reminder`
  is for the agent's own "check back later": it knows about Pause and task notes.

## Top of mind

In long sessions agents forget what they can do. Before each step they may get up to three short cues at the end of
the context. Cues follow these rules:

- **A skill** is suggested when you name it ("plot it with gnuplot", "the pixi skill") or when the request clearly is
  about it: most of its technical words belong to that one skill. Such a cue asks the agent to load the skill before
  it starts. A skill name that is also something else (Odin, Genesis, Dora, Jai, TVM) counts only when it is named as
  a thing to use ("in Odin", "Odin code", "load the jai skill") or comes with other words of the skill.
  A skill file may have a `keywords:` line in its front matter: more words to match, without a longer description.
- **A tool** is suggested for moments that are easy to recognize: a Word or PDF file to read, a job that takes an hour
  (a reminder instead of sleeping), a request for exact sources or a question for exact facts (a setting by name, a
  default, a versioned product, a named document, a number: the reference library, after any skill), "where in this
  project do we …" (project search), writing a handoff.
- **Never** for names in quotes, after "not" or "without", in a question about the cues themselves, in links or product
  names ("Google Chrome"), or for reminders and background results the agent receives. A skill named somewhere in a very
  long discussion is not suggested by the rules alone. Nor is a skill whose text is already in the conversation (loaded
  in an earlier turn, or added by OpenCode's own skill action); after a compaction it can be suggested again.
- **With a fast model** (Settings → Enhance → Fast model): "Automatic" uses the small model of each session's own
  provider (Haiku in a Claude session, Flash-Lite in a Gemini session), or the rules alone when it has none; or choose
  one model for every session. If a provider accepts only requests of a session (the Google AI Ultra plan), the plugin
  asks through one archived session per folder, "oc-enhance: skill hints". Weaker word matches go to the model. When the
  rules found a skill only by its words, the first step of a message waits up to 6 s for the model's answer; a slow or
  failing model leaves the rules alone, and its answer still counts from the next step. Other steps never wait. A
  match is shown only if the model, asked about that same message, picks it too; the model may also add a skill or
  tool the rules missed. Settings tests the model when you choose it and shows when it stops answering (for example
  a model that was removed, or a used-up quota); top of mind then uses the rules alone.
- **Loading the skill with the message** (Settings → Enhance → Top of mind, for the models you list, such as
  `local/*`): instead of a hint to load it, a strongly hinted skill comes with your message, as if you had mentioned
  it. Small models often skip the hint. At most two skills per message, never one the session has loaded before. Off
  by default.

How well this works, measured on the maintainer's real conversations (1,064 messages; random samples labelled blind):

- 1.5.6 showed cues on 45% of messages, and about 3 in 10 fit (precision 0.28, 95% CI 0.17–0.42).
- 1.6's rules show cues on about 11% of messages, and 8 in 10 fit (0.80, 95% CI 0.67–0.89).
- With Claude Haiku 5.5 as the fast model: of the word matches it was asked about, the 5 it confirmed all fit and 38 of
  the 41 it dropped did not; 29 of the 36 cues it added on its own fit.
- Cues matter most to weaker models. On 12 tasks that need a skill, a free, weaker model as the agent loaded the right
  skill 12 times with 1.5.6's cues and 5 times without, but also loaded wrong extra skills those cues suggested.
  Claude Haiku 5.5 as the agent: 12 of 12 with 1.6's cues and 8 without, with no wrong skills loaded.
- On a skill-uptake evaluation (Dec 2026; 135 held-back questions that each need one fact from a skill or the reference
  library), the first step got a strong hint for the right skill on 55% of the questions with 1.7's rules and on 72%
  with the fast model's answer waited for; unrelated questions with a strong hint went from 4 of 12 to 0 of 12. On the
  maintainer's real messages the first step waits on about 1 in 4 (Claude Haiku 5.5 answered in 1.9 s at the median).
  The exact-facts hint fired on 22 of 30 library questions and on 3.3% of real messages.

## Documents

`read_document` reads the text layer: paragraphs and footnotes (Word), sheets with cell values and row numbers
(Excel), slides with speaker notes (PowerPoint), pages (PDF). Use `part` for large files (`"3"`, `"2-5"`, a sheet
name); long output says where to continue. Scanned pages without text are reported, not guessed (no OCR). Files are
parsed in a separate worker thread with size, time and memory limits. OpenCode's read permissions apply.

## Project search

- `search_project` indexes the session's project (code, notes, configs, Word/Excel/PowerPoint/PDF), honoring
  `.gitignore` and skipping hidden files, dependency and build folders, binaries and secret-looking names. Only changed
  files are re-read. Indexes are stored in oc-enhance's data folder, **never in your project**; one that is not used for
  14 days is removed (the next search builds it again), and you can clear them in Settings.
- Results the agent may not read (OpenCode's read permissions) are hidden. Results are ranked, not exhaustive:
  agents still use `grep` for exact strings and every occurrence.
- **Meaning-based ranking** finds passages by what they mean ("what if my flight is cancelled" finds a travel policy
  that never says "if"). It needs a one-time download of about 290 MB: [ColGrep](https://github.com/lightonai/next-plaid)
  by LightOn (Apache-2.0), [ONNX Runtime](https://onnxruntime.ai) by Microsoft (MIT) and the
  [LateOn-Code-edge](https://huggingface.co/lightonai/LateOn-Code-edge) model (Apache-2.0). Every file is checked
  against a pinned SHA-256. ONNX Runtime 1.23.2 comes from Microsoft's own Python wheel on PyPI (only its C library is
  kept), since Microsoft removed the ONNX Runtime repository and its release downloads from GitHub in November 2026.
  Use **Settings → Enhance → Download**, or `pixi run setup-search --user`. Available for macOS (Apple Silicon and
  Intel) and Linux (x64 and arm64, glibc). Without it, keyword ranking (BM25) is used.

## Development

```sh
pixi run --locked test             # type check, unit tests, real-terminal tests, installer test
pixi run --locked setup-search     # download the search engine into .local/search (enables its tests)
pixi run --locked smoke-host       # end to end on the real OpenCode CLI with a scripted model
pixi run --locked smoke-snapshot   # the same, from an installed snapshot
pixi run --locked install-dev      # point your OpenCode config at this checkout
pixi run desktop-dev start         # macOS: the installed Desktop app with an isolated profile loading this checkout
```

Layout: `plugin/index.ts` (server plugin), `gui/` (Desktop part: Pause and reminder pills, Settings page, terminal relay),
`plugin/notes.ts`, `plugin/documents.ts` + `plugin/doc-worker.mjs`, `plugin/search.ts` + `plugin/backend.ts`,
`plugin/terminal*.ts`, `plugin/reminders.ts`, `plugin/procs.ts`, `scripts/` (installer, doctor, smoke test).

### History

1.2: the machine-learning skills moved to [oc-knowhow](https://github.com/p-w-rs/oc-knowhow), together with new data-science, figure and diagram know-how.


Versions before 1.0 were called `open-enhance` (macOS only, Python worker). 1.0 is a rewrite in TypeScript: it runs
on macOS and Linux, needs nothing but Pixi, and drops the experiments that did not help (a Python-blocking shell
guard, a fast local "System 1" tool-picking model, and always-on operation journaling).
