# TTY

TTY is a browser SSH terminal for [Quick Tunnel](https://github.com/robit-man/quick-tunnel). Open the [hosted TTY](https://robit-man.github.io/tty/) and select the download icon to install the tray on your host computer.

Start **Browser Terminal** in tray version 2.0 or later, then copy its full link and paste it into TTY. The versioned link contains a secret after `#tty=v2.`. Treat it like a password and share it through a trusted channel. If you upgrade from an older tray, cycle the tunnel and copy a new link.

TTY and the tray authenticate each other with the link secret using Noise NNpsk0. A fresh handshake encrypts every connection, including reconnects and forks. Cloudflare carries encrypted frames and sees connection metadata such as the hostname, timing, and sizes. Use a TTY page you trust. The tray decrypts the stream on the host and uses OpenSSH with host-key verification to reach the local SSH server.

## Connect through TTY Relay

Choose **Start Relay terminal** in the companion tray, then **Copy Relay key**. Paste the 64-character key by itself into the first field on [TTY](https://tty.pointblankllc.com/) and sign in with your usual SSH username and authentication. This works on a first visit with empty Recents. **Copy browser terminal link** also remains available for opening TTY directly.

To use a camera, choose **Show QR** in tray v2.3.0 or later, then **Scan QR** next to the connection field. TTY reads the raw Relay key from the QR, fills in the field, and turns the camera off. Select **Connect** when ready.

The terminal reconnects to the same PTY after a browser network interruption. Pressing Enter to reconnect from a disconnected pane, or choosing a saved Relay session in Recents, fills in the raw Relay key. A stopped host becomes reachable with the same key when you start Relay terminal again. **Cycle Relay address** issues a new key and link. Treat the key and link like passwords and share them through a trusted channel. An older tray’s **Copy endpoint** returns the public address. TTY can reuse a saved credential for that address through Recents.

Starting with tray v2.9.8, automatic updates run with terminals connected. A verified SSH password login can reconnect after the broker restarts and reopen the same running qtty session. A password entered without saving is held only in memory for the open pane. A legacy terminal login may ask you to sign in again.

On Linux hosts with tray v2.9.5 or newer, the session picker also lists tmux and GNU Screen sessions started on the host under your SSH account. Open a new connection or press **Ctrl+]** from a qtty session to reach the picker. You can also connect directly from a Linux terminal with `wssh USER`. [Native qtty and wssh clients](https://github.com/robit-man/quick-tunnel#connect-from-a-linux-terminal)

### Saved workspaces

On a trusted browser, select **Remember this SSH login** in Connect. Enter the SSH password after TTY shows the verified host fingerprint, then choose **Create passkey** and **Confirm passkey**. TTY saves the login after OpenSSH accepts it. Saved workspaces require tray v2.8.0 or newer.

TTY can derive the workspace encryption key from a passkey that supports WebAuthn PRF. For a passkey without PRF, choose **Use passkey on this browser** after enrolling it. TTY verifies a signed passkey assertion and stores a separate, non-exportable encryption key in IndexedDB. That workspace opens in the same browser profile. The browser profile holds the decryption key, so use this option on a trusted profile. To use a separate secret for encryption, choose **Use a workspace passphrase** and create a passphrase of at least 15 characters. TTY derives that key locally with PBKDF2-SHA-256. **Sign in without saving** is always available.

Additional SSH logins reuse the workspace passkey. On return, choose **Unlock and reconnect** or press Enter from a saved terminal. TTY restores opted-in tabs, splits, and the active pane after you verify the enrolled passkey or enter the workspace passphrase. It resumes live terminal sessions and signs back into expired sessions, rejoining the recorded `qtty` session when available. A saved login is bound to its Relay or tunnel destination, SSH username, and verified SSH host key. The browser encrypts the workspace, saved passwords, Relay keys, and resume tokens locally.

When a private, passkey-backed terminal shows the standard sudo prompt for its signed-in user, TTY offers **Use saved password**. Choose it to verify the same passkey and enter the saved SSH password. Use it when you started the sudo command and that account uses the same password for sudo.

Use **Lock Workspace** in Connections to detach its panes and clear their terminal displays. The workspace also locks after ten minutes without input. Use the trash icon next to a saved login in Connections to forget it. If you lose access to the enrolled passkey or forget the workspace passphrase, **Reset saved workspace** in Connections clears the encrypted record so you can enroll again. The standard Connect flow accepts manual SSH authentication.

#### Optional account sign-in

On a host with workspace SSO configured, choose **Sign in and save with SSO** when saving the first SSH login. An existing workspace can switch methods in **Connections** after it has been unlocked. The browser authenticates to Cloudflare Access in a separate window. The same signed-in account can then use **Unlock with SSO and reconnect**.

The browser keeps the encrypted workspace, SSH credentials and session data in its local storage. The Worker verifies the signed Access application token and derives an account-bound key share from its secret, site origin, application audience, account subject and a browser-generated salt. The browser combines that share with a non-exportable device key in IndexedDB to derive the AES key. The Worker never receives the device key, SSH credentials or saved workspace. SSO unlock needs the original browser profile, the identity service and the Worker. Keep the Worker secret across deployments and plan for access to the original account before changing the sign-in provider.

The same `index.html` is served on any HTTPS host. Passkeys and workspace passphrases work without this endpoint. The SSO controls appear only if the same-origin availability endpoint reports that SSO is configured.

To enable it on a Worker deployment, configure a Cloudflare Access self-hosted application that protects only `/v1/workspace-sso/*` on the TTY hostname. Use an identity-based policy for the intended accounts. Put the team URL in `TTY_WORKSPACE_ACCESS_ISSUER` and the application's audience tag in `TTY_WORKSPACE_ACCESS_AUD`. Set the Worker secret `TTY_WORKSPACE_SSO_KEY` to a cryptographically random 32-byte key encoded as unpadded base64url. On a custom mirror set `TTY_WORKSPACE_ORIGIN` to its exact HTTPS origin. The public probe at `/v1/workspace-sso-enabled` remains outside the protected paths. Keep the secret in Worker settings and out of HTML or repository files.

Relay mode is included in tray v2.1.0 and later. **Copy Relay key** requires v2.2.0 or later. [Download the tray](https://github.com/robit-man/quick-tunnel/releases/latest) for Linux, macOS, or Windows.

The tray uses the rendezvous relay at `tty-relay.pointblankllc.com` for persistent machine links. The browser connects through `tty.pointblankllc.com`, which forwards to the same relay. Both peers connect outbound over HTTPS WebSocket on port 443. TTY uses the tray’s existing end-to-end Noise encryption and leaves SSH login to the host. The relay has a routing credential and carries encrypted frames. The link fragment contains a separate Noise secret. Sharing with trusted people grants them access to the SSH login prompt.

The room address comes from a per-user random identity stored on the host. At startup the tray registers a hash derived from the key with its room address. TTY sends the same hash over HTTPS and connects to the returned room over WebSocket. The directory binds the hash to its first authenticated host address across reconnects. The relay sees the lookup hash, live room membership, and connection metadata. Usernames, the Noise secret, and terminal traffic stay on the peers or inside the encrypted channel. The existing browser-to-browser share feature retains its own NATS transport.

Run the hosted relay tests using `TTY_RELAY_TEST_URL=wss://tty-relay.pointblankllc.com` with the companion tray repo’s `tests/test_relay.py`. The relay Worker configuration is in [relay/wrangler.toml](relay/wrangler.toml).

### Decentralized transports

Use a raw Relay key with native brokers, a standalone WebSocket relay, or WebRTC. The [transport protocol and registry guide](docs/decentralized-transport.md) explains how to run on any HTTPS static host with Pointblank disabled.

### Peer signaling for a persistent Relay key

A configured TTY page starts the machine connection over TTY Relay and WebRTC concurrently. Each signaling provider can introduce the same browser and machine independently. On peer routes with an installed public key pin, TTY verifies an Ed25519 host proof. The proof ties the challenge to both WebRTC peers and the Relay key's room. TTY selects the first connection that completes the existing Noise handshake, then closes the other attempts before sending SSH authentication. Subsequent terminal, desktop, and file operations use the existing gateway. Reconnect starts a fresh race and uses the existing session resume protocol.

The 64-character Relay key remains the same when routes change or the host restarts. TTY derives separate room and sign-in material from that key. **Cycle Relay address** still rotates the host's private identity and invalidates the old key. Networks can block every route, particularly direct WebRTC across strict NATs. Supply operator-approved TURN endpoints if the network requires relayed WebRTC.

The peer companion uses Trystero for Nostr, MQTT, WebTorrent trackers, its WebSocket relay, Supabase, and Firebase. The NATS adapter uses the existing NATS client. Browser sharing and MCP retain their existing share protocol.

1. On the host, install Node.js 22 or newer and run `npm ci` in this TTY checkout. Use tray v2.9.0 or newer.
2. Create `~/.config/pointblank-tty/signaling.json` as the account that owns the Relay with the settings below. Use absolute paths to Node and this checkout’s `scripts/tty-peer-host.mjs`.
3. Stop and start the host’s Relay terminal. On Linux, run `cloudflared-quick-tunnelctl status --json | jq '.relay_peer_pin | {(.room): .public_key}'` to export the public pin. Treat the full unfiltered status as private because it contains the Relay key.
4. Serve a copy of `index.html` over HTTPS with the same `providers`, `relay` and `iceServers` values in `script#tty-network-config`. Add the public map from step 3 as `hostKeys` in that block. Keep host paths and private credentials out of the HTML. Refresh the public pin after cycling the Relay address.
5. Paste the existing raw Relay key into the configured TTY page.

```json
{
  "node": "/usr/bin/node",
  "companion": "/opt/tty/scripts/tty-peer-host.mjs",
  "relay": true,
  "providers": [
    {"type":"nats","urls":["wss://nats.example.org"]},
    {"type":"mqtt","urls":["wss://mqtt.example.org/mqtt"]},
    {"type":"nostr","urls":["wss://nostr.example.org"]}
  ],
  "iceServers": [{"urls":"stun:stun.example.org:3478"}]
}
```

Use `torrent` for an approved WebTorrent WebSocket tracker and `websocket` for a Trystero WebSocket relay. Both take a `urls` array. Use `firebase` with a Realtime Database `url`, or `supabase` with a project `url` and a public client `key` scoped by the project's realtime policies. Set `relay` to `false` on both ends for a peer-only deployment. A standard TTY page ships with that peer-only default active: its independent Nostr and WebTorrent relays carry the connection, and the TTY Relay path stays opt-in so the Durable Object budget never gates it. The peer adapters require explicitly configured endpoints.

The live test in `tests/browser-network-live.mjs` uses Playwright's Chromium, a test HTTPS certificate, isolated signaling services, and a controlled SSH account. Set `TTY_PLAYWRIGHT` to Playwright's module path and `TTY_SIGNALING_FIXTURE` to the fixture directory containing `cert.pem`, `key.pem`, `relay-key`, `peer-pin.json`, `password`, and the host's `home/.config/pointblank-tty/signaling.json`. `TTY_PROVIDER` selects a comma-separated subset from the fixture configuration. `TTY_BLOCK_PORT` simulates an unavailable broker, and `TTY_SWITCH_ROUTE=1` verifies live PTY resume with a second provider and an SSH authentication log in `auth-log`.

Serve `index.html` over HTTPS for a standalone TTY. The standalone page links directly to release downloads. To serve the installers from your own host alongside TTY, run `npm ci` followed by `bash scripts/stage-site.sh site` with an authenticated GitHub CLI and publish the resulting directory. GitHub Pages uses this script and refreshes the installers daily.

### Relay deployment and verification

TTY Worker version `6bb12824-dddc-4454-a666-404cfb6f4b8b` serves MCP and the browser relay API through the existing site. Relay Worker version `e071303d-f1b7-4496-ab6c-005afb395f8b` supports HTTPS mirrors and credentialed same-origin lookup. To roll back this change, restore site version `f020d61c-934d-46fd-820a-7eda256ae5a2` and relay version `9a6d731f-ff17-458f-bc20-ad523b3e7b37`. Revert the portable discovery changes on main to restore the previous GitHub Pages build.

Fresh production Chromium and iPhone-emulated WebKit profiles used a raw Relay key to authenticate to a controlled OpenSSH server and exchange terminal input and output. The same browsers connected with a full Relay link and recognized v2 Quick Tunnel links. Hosted relay tests verified stable restart, rotation, origin and admission checks, and rejection of another host claiming a previously registered lookup.

The hosted relay transferred 64 MiB in each direction three times over one authenticated SSH connection. SHA-256 checks matched on every transfer. On that path downloads measured 38.8–39.4 Mbps and uploads measured 38.2–39.0 Mbps. The previous Worker closed the same download at 15.96 MiB. The Noise record format and connection admission still apply.

## Serial device passthrough

Sign in to the remote host in TTY and open the USB icon in its pane. Select **Remote machine** to discover a serial port attached to that host and use it in an interactive serial terminal. Select **Share a local device with remote machine** to expose a browser-authorized serial port to the remote shell as a private pseudo-terminal. Copy the displayed device path to use it in a remote serial tool. Closing the dialog leaves the device attached. Use **Disconnect** to release it.

Remote device access requires Quick Tunnel v2.12.21 or later and the SSH user's permission to open the device. Local forwarding requires Web Serial on HTTPS and Quick Tunnel v2.12.3 or later. Automatic settings use the remote port's current configuration, or the local port's last successful settings (115200 baud and 8N1 on first use). **Advanced port settings** lets you override baud rate and framing. The local forwarding bridge carries raw bytes in both directions, with a pseudo-terminal on the remote host. Hardware modem-control signals and USB enumeration require a physical port. An unplug, disconnect, or tab close ends the bridge.

## Remote desktop

Sign in to SSH in TTY and use the monitor icon to switch that pane between the terminal and its desktop. **Fit** shows the whole screen. **Cover** fills the pane and pans over the desktop as the pointer moves. Mouse and keyboard input are enabled when the desktop opens. Use **Control** to switch to View mode. Pinch with two fingers to zoom. In **Direct** mode, taps and drags follow the finger. Switch to **Relative** to move the remote cursor with a drag and click at its current position. The pane bar also offers right-click and keyboard controls.

The browser pointer stays visible over the desktop and moves at local speed while remote input travels to the host.

Tray v2.9.0 offers individual displays on X11 and GNOME Wayland. X11 also offers individual windows and the full desktop. RDP and VNC show the session provided by the host, including an enrolled RemoteApp on supported RDP servers. [Host setup](https://github.com/robit-man/quick-tunnel#remote-desktop)

TTY remembers the selected display or window when Desktop reopens or reconnects. Tray v2.10.0 adds speaker and microphone controls on native Linux and compatible RDP servers. Microphone sharing starts from the microphone button. On Linux, select **TTY Microphone** as the input in the remote app.

Focus the remote desktop and use its copy and paste shortcuts. TTY sends the original shortcut to the remote app. Paste uses the browser's native clipboard event for **Ctrl+V** and, on browsers that support it, **Ctrl+Shift+V**. Clipboard transfer requires Control mode and supports up to 1 MiB of plain text on native Linux desktops and 256 KiB over RDP or VNC.

Use **Capture browser shortcuts** to enter fullscreen keyboard capture. Allow it if the browser prompts. While focused on the desktop, shortcuts such as **Ctrl+W** and **Ctrl+Shift+N** go to the remote computer. Hold **Esc** to return to the windowed view. In windowed mode, open **Desktop keyboard**, select **Ctrl** in its toolbar, and type the letter to send the shortcut.

The desktop uses the terminal’s authenticated relay connection to negotiate a temporary Cloudflare Quick Tunnel when the host can start one. TTY can return to the relay if the faster path drops. The desktop channel is encrypted end to end on either path. Quick Tunnel v2.12.23 preserves capture resolution up to 2560 pixels on X11 and GNOME Wayland. A byte-budgeted preview is progressively replaced by exact lossless WebP or compressed RGB rectangles, prioritizing text and UI detail. Exact scroll copies reuse pixels already present in the browser. Static frames carry no pixel data after refinement. Quick Tunnel v2.12.24 adds a low-latency motion mode for abrupt page changes and sustained visual transitions. It sends small adaptive previews and reserves delivery capacity for new motion, then restores exact detail after the screen settles. Older trays and viewers retain WebP or JPEG streaming compatibility. The pane keeps its size when the remote desktop or selected window changes resolution. RDP and VNC use the bundled Apache Guacamole 1.6.0 client. [Apache Guacamole](https://guacamole.apache.org/)

## File explorer

After signing in with tray v2.5.0 or later, select the terminal pane’s folder icon. The explorer opens in the qtty or shell-reported working directory, with the SSH home directory as the fallback. It uses the signed-in account’s OpenSSH SFTP access.

With Quick Tunnel v2.12.22 or later, individual files up to 64 GiB upload in acknowledged 256 KiB chunks. Large files use independent relay lanes in parallel and reuse an available Cloudflare Quick Tunnel. An interrupted lane resends only its unacknowledged chunks. The host reassembles the file in a private staging file and publishes it atomically when every chunk is present.

Expand folders in the tree, open a folder as the base, and use **Up** to go to the parent. **Download** in the toolbar saves the current folder as a ZIP. Right-click or long-press an item to download the selected file, zip and download the selected folder, or upload into the selected folder or the file’s enclosing folder. Files can also be previewed. **Info** shows path, permissions, modification time, and file size where available, with download and upload actions. An upload leaves any existing file with the same name in place.

Use the breadcrumbs or **Back** and **Forward** to navigate. Double-click to open an item on desktop, or tap it on touch devices. Switch between the sortable list and the icon grid using the view button. **View options** remembers the icon size, sort order, and hidden-file setting. **Search files** looks up filenames and can include subfolders, with file-type and modification-date filters.

Drag any edge or corner to resize the file browser. Double-click a resize edge to return to the centered default size. The file list and preview adapt to the resized window.

Previews and file details open beside the file list, with download and upload actions above the preview. On narrow windows the preview fills the file browser. Use the page and zoom controls for PDF documents and multipage TIFFs. Markdown renders headings, tables, lists, and syntax-highlighted code, with a **Source** view for the original text. CSV and TSV open as tables. Text previews show up to 256 KiB. PDF, TIFF, other images, browser-supported audio and video, and 3D models can be previewed up to 48 MiB. The 3D view supports OBJ, PLY, STL, and self-contained GLB or glTF models with WebGL 2.

In file Info, **Upload to folder** sends new files to the file’s enclosing folder. In folder Info, **Upload** sends them into the selected folder.

Drop files or folders onto a terminal or desktop pane to stage them. Open a folder to change the destination, or keep the pane’s starting directory. Select **Upload to selected directory** to send the staged items, or **Cancel** to discard them. Folder drops require tray v2.11.0 or later and keep the folder’s name, nested files, and empty subdirectories. The **Browse files** icon is available in both terminal and desktop panes.

Use **New folder** in the explorer or the drop destination picker to create a directory at the current path. The staged contents show nested files, empty folders, and total size. While uploading or downloading, click outside the progress dialog or select **Continue in background**. Select the ring at the right edge of the session tab to reopen progress.

## Privacy mode

Use the shield in the top controls or the Privacy button in the connection dialog. Its setting is saved in the browser and shared by tabs on the same origin. Privacy mode uses encrypted broker routes for terminal, desktop, serial and file connections. It stops direct WebRTC, NKN and Cloudflare Quick Tunnel connections, including upgrades. Connect to machines using their existing Relay keys.

Browser-to-browser private invites use fresh randomly generated keys and encrypted NATS or MQTT publications. They use a generic shared-session label and, when both browsers support it, pad encrypted application records into size buckets. Persistent browser peer discovery is paused in this mode. Existing non-private browser shares end when the mode is enabled; create a fresh invite to continue sharing. The machine's persistent Relay identity is preserved.

Peers can still learn identifying details that appear in shared terminal output or desktop pixels. Broker and site operators may observe network addresses, times, sizes and routing identifiers. A browser page cannot configure an anonymity network for its own connections. For additional network anonymity, use [Tor Browser](https://support.torproject.org/tor-browser/getting-started/about-tor-browser/) with relay-only privacy enabled; availability and transfer rates depend on the relays reachable through that network.

## Share with an agent over MCP

Give an agent the URL for the standalone TTY page. The agent reads the `tty-mcp-manifest` JSON in that HTML and discovers the Streamable HTTP endpoint at `https://tty.pointblankllc.com/mcp`. The same HTML works on GitHub Pages and other HTTPS hosts. WebMCP-capable browsers register the tools when opening the share dialog, and agents that control the browser can call them through `window.TTYMCP`.

The agent asks for the 64-character browser relay key from **Browser peer key** on your signed-in pane. Enable **Accept requests**, then choose the pane and send the invite when the agent requests it. Once the agent receives the invite, it asks for the four-character PIN. To give an agent a one-use invite directly, choose **Copy for agent** on the pane’s sharing menu.

Call `tty_join` with the invite and PIN, then `tty_status` with the returned session handle while you confirm the request in TTY. The approval prompt labels the request as an MCP client. **View** allows `tty_read_screen`, and **Write** allows `tty_send_input`. Use the **End** button by the connected peer or call `tty_disconnect` to revoke the share. Hosted MCP guests close after five minutes without a tool call.

The MCP service acts as the invited guest. It renders the approved screen in memory and delivers tool results over HTTPS. Use a trusted MCP client and treat the returned session handle as a credential.

### ESP-TTY GPIO MCP

For an ESP node running the [GPIO firmware](https://github.com/robit-man/esp-tty#gpio-console), add a local stdio MCP server to your agent. Run `npm ci` in this repository with Node.js 24 or later. Point your MCP client at the absolute script and a private file containing the node's 64-character relay key.

```json
{
  "mcpServers": {
    "esp-tty": {
      "command": "node",
      "args": ["/absolute/path/to/tty/scripts/esp-mcp.mjs"],
      "env": { "ESP_TTY_KEY_FILE": "/absolute/path/to/esp-key" }
    }
  }
}
```

Set `ESP_TTY_PASSWORD_FILE` to a private file containing the room password if the node requires one. The server connects directly over the same Noise and broker protocol as the browser. It uses the built-in ESP routes by default. Set `ESP_TTY_ROUTES_FILE` to a local provider registry for a firmware build with different brokers.

The tools identify the ESP board, list and read GPIOs, collect timed samples, drive outputs, set fractional-frequency waveforms with `esp_gpio_osc`, label pins, and manage saved and boot profiles. PWM uses levels 0–255. Use `esp_gpio_i2c` to scan, read, write, and perform repeated-start register transfers, `esp_gpio_spi` to exchange bytes, and `esp_gpio_uart` to send and receive over 8N1. Use `esp_gpio_usb` for the native USB CDC serial link after it is enabled from the physically attached computer. GPIO state is shared by console users and MCP clients. Give this server the key only for nodes the agent may control. [ESP-TTY commands and examples](https://github.com/robit-man/esp-tty#gpio-console)

Run `ESP_TTY_KEY_FILE=/path/to/test-node-key node tests/esp-gpio-live.mjs` to verify the stdio tools against a test node. The check temporarily changes its onboard LED and D0 mode. Set `ESP_TTY_TEST_BUSES=1` on a bare XIAO ESP32-C6 to exercise D4–D7. Set `ESP_TTY_USB_PORT` to the device's serial path on the Linux test machine to test both directions of the USB CDC bridge. Reset the node after that check to return its serial port to console mode. Set `TTY_PLAYWRIGHT` to a Playwright module path to check the browser console and live updates from MCP. `TTY_CHROMIUM` and `TTY_SITE_URL` can select the browser executable and website.

## QR sharing

Open terminal sharing and choose **Show QR** or **Scan QR**. The camera starts only when you choose **Start camera**. Its square preview traces a detected code and accepts either light or dark QR dots. Tap the flash icon in the preview to turn on the camera light when available.

To send your terminal to someone, have them choose **Show QR** and **Receive a terminal**. Scan their code from your signed-in pane, choose which terminal and permissions to offer, then enter the PIN shown on their screen. They select **Accept terminal** to finish. To invite someone to join your terminal, choose **Invite to my terminal** and give them its PIN separately.

## Recallable browser peer keys

In a local pane’s sharing menu, expand **Browser peer key**, copy it, and enable **Accept requests**. The key is saved in that browser profile. An available tab with an open local terminal can receive requests at the same key after reload. In another browser, choose **Join share**, paste the key, and choose **Request invite**. An agent can use `tty_request_invite` and `tty_poll_invite` with the same key.

Choose which pane to share and send the invite. Give the requester the PIN separately and confirm View and Write permissions when they join. **Stop accepting requests** takes the peer offline, and **Rotate key** replaces its address. Use the connected peer list to end a share already in progress.

## Agent inventory preview

Compatible Linux Quick Tunnel hosts expose read-only candidate inventory in the session sidebar.
See [Agent inventory](docs/agent-inventory.md) for supported observations and local verification.

## Build and test

Run `npm ci` and `npm test` from the checkout. After editing `shared/tty-share.mjs`, run `npm run build` to embed the transport in the standalone page. Deploy the relay with `npx wrangler deploy --config relay/wrangler.toml` using your Cloudflare account. The root `wrangler.toml` configures the existing TTY site Worker and the service binding used by the API. Cloudflare Workers Builds deploys it from main, or run `npx wrangler deploy` from the root to deploy manually. Other HTTPS hosts only need `index.html`.

For a hosted transport smoke test, run `TTY_MCP_TEST_URL=https://tty.pointblankllc.com/mcp node tests/mcp-live.mjs`. It creates its own temporary invite and exercises a standard MCP client, PIN rejection, owner approval, view permission, and revocation. Run `node tests/browser-mcp-live.mjs` with `TTY_PLAYWRIGHT`, `TTY_CHROMIUM` or `TTY_WEBKIT`, and `TTY_TEST_RELAY_LINK_FILE` for a controlled SSH fixture that prints `TTY_RELAY_SSH_READY` and echoes input with a `received:` prefix. Set `TTY_SITE_URL` to test a different HTTPS host.
