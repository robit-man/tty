# Agent inventory

Open the session sidebar and choose **Agents**. Sign in to a compatible Linux Quick Tunnel host to view its inventory. The panel shows candidate agent processes and matching executable names for the authenticated account and active terminal connection. When a process belongs to the QTTY session already open in the selected pane, **Show terminal** returns to that pane. An associated tmux pane is identified by its pane ID.

Inventory controls appear after negotiating `agent_control_v1`. A compatible host reads the account's inventory through the existing encrypted host route. Results stay in the browser session. If the host disconnects with the panel open, the last scan is labeled accordingly. Older hosts and guest shares have their usual terminal interface.

A running process or executable name is an unverified candidate. The inventory preview covers live Linux processes, existing QTTY sessions, and supported tmux sockets. Durable workspace mappings, saved native sessions, launch and resume, and MCP grants are outside this preview.

See the [Quick Tunnel inventory documentation](https://github.com/robit-man/quick-tunnel/blob/pointblank/agent-inventory/docs/agent-inventory.md) for the account opt-out and protocol details. The schema, fixtures, and digests under `protocols/agent-control-v1` mirror the host repository.

Run `npm run build` after editing the agent wire module to refresh the standalone embed, then run `npm test`. Run the browser fixture with an installed Playwright and available browser.

```sh
TTY_PLAYWRIGHT=/path/to/playwright/index.mjs node tests/browser-agents-live.mjs
```

Use `TTY_BROWSER=firefox` or `TTY_BROWSER=webkit` to select an engine. Set `TTY_BROWSER_EXECUTABLE` if that engine is installed outside Playwright's default path. The fixture exercises the Agents panel, terminal focus, disconnect state, and a legacy-host connection on a narrow viewport.
