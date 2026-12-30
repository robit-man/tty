# Agent inventory

Sign in to a Linux Quick Tunnel host with agent inventory support and open the session sidebar. Running candidates appear below the terminal panes, separated by a divider. Each row shows the reported project or working folder, a shortened parent path, and the framework mark. Click an agent row to open it, or drag it onto the workspace to choose its docking position. TTY docks an existing pane or opens an exact QTTY, tmux, or GNU Screen terminal on a compatible host.

For graphical terminals such as GNOME Terminal, select the agent's window from the host's Desktop source picker. The selected window's display and input use the existing desktop connection. If the host has neither a terminal bridge nor Desktop access for that process, TTY displays its inventory status.

The bottom plus button opens the launcher. Choose a signed-in machine and an installed framework. TTY reads the framework's current CLI help on that machine and renders its advertised options. The Files browser chooses the remote folder, and **Launch here** opens the new agent in a QTTY terminal.

The pane's chat button groups visible terminal output into conversation rows. A newly launched pane can send messages to the same terminal. For an already running session, switch back to the terminal to type. Frameworks that present a screen instead of a transcript show the current rendered output.

TTY reads inventory for connected accounts over the existing encrypted routes after negotiating `agent_control_v1`. The browser keeps results in memory and clears disconnected hosts from the running list. The host reports observed process candidates.

The Claude Code, Codex, Gemini, Goose, OpenCode, and Pi marks use [Lobe Icons](https://github.com/lobehub/lobe-icons). The FreeHand, Hermes, and Omnius marks use their project assets. See the [Quick Tunnel inventory documentation](https://github.com/robit-man/quick-tunnel/blob/main/docs/agent-inventory.md) for the account opt-out and protocol details.

Run `npm run build` after editing the agent wire module to refresh the standalone embed, then run `npm test`. Run the browser fixture with an installed Playwright and available browser.

```sh
TTY_PLAYWRIGHT=/path/to/playwright/index.mjs node tests/browser-agents-live.mjs
```

Use `TTY_BROWSER=firefox` or `TTY_BROWSER=webkit` to select an engine. Set `TTY_BROWSER_EXECUTABLE` if that engine is installed outside Playwright's default path. The fixture exercises the sidebar rows, framework marks, terminal focus, disconnects, and a legacy-host connection on a narrow viewport.
