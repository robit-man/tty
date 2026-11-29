# TTY

TTY is a browser SSH terminal for [Cloudflare Quick Tunnel Tray](https://github.com/robit-man/cloudflared-quick-tunnel-tray). Open the [hosted TTY](https://robit-man.github.io/tty/) and select the download icon to install the tray on your host computer.

Start **Browser Terminal** in tray version 2.0 or later, then copy its full link and paste it into TTY. The versioned link contains a secret after `#tty=v2.`. Treat it like a password and share it through a trusted channel. If you upgrade from an older tray, cycle the tunnel and copy a new link.

TTY and the tray authenticate each other with the link secret using Noise NNpsk0. A fresh handshake encrypts every connection, including reconnects and forks. Cloudflare carries encrypted frames and sees connection metadata such as the hostname, timing, and sizes. Use a TTY page you trust. The tray decrypts the stream on the host and uses OpenSSH with host-key verification to reach the local SSH server.

## Connect through TTY Relay

Choose **Start Relay terminal** in the companion tray, then **Copy Relay key**. Paste the 64-character key by itself into the first field on [TTY](https://tty.pointblankllc.com/) and sign in with your usual SSH username and authentication. This works on a first visit with empty Recents. **Copy browser terminal link** also remains available for opening TTY directly.

To use a camera, choose **Show QR** in tray v2.3.0 or later, then **Scan QR** next to the connection field. TTY reads the raw Relay key from the QR, fills in the field, and turns the camera off. Select **Connect** when ready.

The terminal reconnects to the same PTY after a browser network interruption. Pressing Enter to reconnect from a disconnected pane, or choosing a saved Relay session in Recents, fills in the raw Relay key. A stopped host becomes reachable with the same key when you start Relay terminal again. **Cycle Relay address** issues a new key and link. Treat the key and link like passwords and share them through a trusted channel. An older tray’s **Copy endpoint** returns the public address. TTY can reuse a saved credential for that address through Recents.

Relay mode is included in tray v2.1.0 and later. **Copy Relay key** requires v2.2.0 or later. [Download the tray](https://github.com/robit-man/cloudflared-quick-tunnel-tray/releases/latest) for Linux, macOS, or Windows.

The app uses a dedicated rendezvous relay at `tty-relay.pointblankllc.com` for persistent machine links. Both peers connect outbound over HTTPS WebSocket on port 443. TTY uses the tray’s existing end-to-end Noise encryption and leaves SSH login to the host. The relay has a routing credential and carries encrypted frames. The link fragment contains a separate Noise secret. Sharing with trusted people grants them access to the SSH login prompt.

The room address comes from a per-user random identity stored on the host. At startup the tray registers a hash derived from the key with its room address. TTY sends the same hash over HTTPS and connects to the returned room over WebSocket. The directory binds the hash to its first authenticated host address across reconnects. The relay sees the lookup hash, live room membership, and connection metadata. Usernames, the Noise secret, and terminal traffic stay on the peers or inside the encrypted channel. The existing browser-to-browser share feature retains its own NATS transport.

Run the hosted relay tests using `TTY_RELAY_TEST_URL=wss://tty-relay.pointblankllc.com` with the companion tray repo’s `tests/test_relay.py`. The relay Worker configuration is in [relay/wrangler.toml](relay/wrangler.toml).

Serve `index.html` over HTTPS for a standalone TTY. The standalone page links directly to release downloads. To serve the installers from your own host alongside TTY, run `bash scripts/stage-site.sh site` with an authenticated GitHub CLI and publish the resulting directory. GitHub Pages uses this script and refreshes the installers daily.

### Relay deployment and verification

TTY Worker version `c1f71d51-1c70-4cb2-845c-3335e6e7b3cc` adds the file explorer. The page can roll back to `1d858dbb-b38a-4085-b3a0-c4f4c5dcf417`, which prefills raw Relay keys for saved connections. Room relay version `507eecab-e239-4727-93b3-e8258e5df8e9` forwards terminal traffic without per-minute byte or frame quotas. The previous relay version is `20019e81-e692-4cdc-a424-824c6dc3a713`.

Fresh production Chromium and iPhone-emulated WebKit profiles used a raw Relay key to authenticate to a controlled OpenSSH server and exchange terminal input and output. The same browsers connected with a full Relay link and recognized v2 Quick Tunnel links. Hosted relay tests verified stable restart, rotation, origin and admission checks, and rejection of another host claiming a previously registered lookup.

The hosted relay transferred 64 MiB in each direction three times over one authenticated SSH connection. SHA-256 checks matched on every transfer. On that path downloads measured 38.8–39.4 Mbps and uploads measured 38.2–39.0 Mbps. The previous Worker closed the same download at 15.96 MiB. The Noise record format and connection admission still apply.

## File explorer

After signing in with tray v2.5.0 or later, select the terminal pane’s folder icon. The explorer opens in the qtty or shell-reported working directory, with the SSH home directory as the fallback. It uses the signed-in account’s OpenSSH SFTP access.

Expand folders in the tree, open a folder as the base, and use **Up** to go to the parent. Right-click or long-press an item to open its actions. Files can be previewed or downloaded, and folders download as ZIP. Upload to the current folder or a selected folder from the device’s file picker. **Info** shows path, permissions, modification time, and file size where available, with download and upload actions. An upload leaves any existing file with the same name in place.
