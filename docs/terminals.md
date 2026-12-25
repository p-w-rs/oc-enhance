# Shared terminals

On by default; turn it off in **Settings → Enhance**. Agents can see and use the session's terminal tabs in
the session's terminal panel, so you and the agent can share an interactive shell: you start
something, the agent reads it; the agent types, you watch and can take over at any
time.

## Tools

| Tool | What it does |
|---|---|
| `terminal_list` | The session's terminals (yours and ones the agent opened): title, directory, what is running |
| `terminal_read` | The last lines of a terminal's screen and scrollback (default: the most recently active terminal) |
| `terminal_write` | Types text, named keys (`enter`, `tab`, `escape`, arrows, `ctrl-c`, …) and optionally Enter, then returns the screen once output settles |
| `terminal_open` | Opens a new terminal in the session (shown in the session's terminal panel), optionally running a program |

Terminals of the agent's session and its parent sessions are included (subagents
see their parent's terminals).

## Permissions

Typing is allowed by default. Turn on **Ask before an agent types into a terminal**
in Settings → Enhance to get OpenCode's native permission prompt (action
`terminal_write`, resource = terminal id) before each write; native permission rules
for that action apply, and "Allow always" works as usual.

## How it works

OpenCode lets server plugins only read the focused terminal, and the Desktop
authenticates to its server outside the page. So terminal operations run in the
Desktop app: the agent's tool sends a request; one open Desktop window claims it
(so it runs exactly once, even with several windows), performs it with its own
client and returns the result. Without a Desktop window open, the tools say so.

The window reads a terminal's screen from the server and types through the app's
own terminal service, so your tab keeps working as before. Everything typed is
visible in the tab. New terminals open in the session's terminal panel.

The Desktop part uses OpenCode Desktop's plugin API (contract 1.22, OpenCode Desktop 2.6), which asks you once to
allow it to call oc-enhance on the server and to use terminals.

## Limits

- Needs the Desktop app open (any window) on the machine running the server.
- A full-screen program (editor, `top`) is read as its current screen.
- The agent sees whatever the terminal shows, including secrets printed there.
