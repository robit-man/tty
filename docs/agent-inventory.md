# Agent inventory

Sign in to a Linux Quick Tunnel host with agent inventory support and open the session sidebar. Running candidates appear below the terminal panes, separated by a divider. Each row shows the reported project or working folder, a shortened parent path, and the framework mark. Select a row tied to an open QTTY pane to focus that terminal.

TTY reads inventory for connected accounts over the existing encrypted routes after negotiating `agent_control_v1`. The browser keeps results in memory and clears disconnected hosts from the running list. The host reports observed process candidates.

The Claude Code, Codex, Gemini, Goose, OpenCode, and Pi marks use [Lobe Icons](https://github.com/lobehub/lobe-icons). The FreeHand, Hermes, and Omnius marks use their project assets. See the [Quick Tunnel inventory documentation](https://github.com/robit-man/quick-tunnel/blob/main/docs/agent-inventory.md) for the account opt-out and protocol details.

Run `npm run build` after editing the agent wire module to refresh the standalone embed, then run `npm test`. Run the browser fixture with an installed Playwright and available browser.

```sh
TTY_PLAYWRIGHT=/path/to/playwright/index.mjs node tests/browser-agents-live.mjs
```

Use `TTY_BROWSER=firefox` or `TTY_BROWSER=webkit` to select an engine. Set `TTY_BROWSER_EXECUTABLE` if that engine is installed outside Playwright's default path. The fixture exercises the sidebar rows, framework marks, terminal focus, disconnects, and a legacy-host connection on a narrow viewport.
