# TTY

TTY is a browser SSH terminal for [Cloudflare Quick Tunnel Tray](https://github.com/robit-man/cloudflared-quick-tunnel-tray). Open the [hosted TTY](https://robit-man.github.io/tty/) and select the download icon to install the tray on your host computer.

Start **Browser Terminal** in tray version 2.0 or later, then copy its full link and paste it into TTY. The versioned link contains a secret after `#tty=v2.`. Treat it like a password and share it through a trusted channel. If you upgrade from an older tray, cycle the tunnel and copy a new link.

TTY and the tray authenticate each other with the link secret using Noise NNpsk0. A fresh handshake encrypts every connection, including reconnects and forks. Cloudflare carries encrypted frames and sees connection metadata such as the hostname, timing, and sizes. Use a TTY page you trust. The tray decrypts the stream on the host and uses OpenSSH with host-key verification to reach the local SSH server.

## Connect through TTY Relay

Choose **Start Relay terminal** in the companion tray and copy the full link. Open the link on [TTY](https://tty.pointblankllc.com/), then sign in with your usual SSH username and authentication. The terminal reconnects to the same PTY after a browser network interruption. **Cycle Relay address** replaces the link and revokes the old one. A stopped host becomes reachable at the same address again when you start Relay terminal.

The connection field also accepts the 64-character address from **Copy endpoint**. If that address is in Recents, TTY uses its saved credential. For a new address, paste the Relay key or the full link from **Copy browser terminal link** into the masked field.

Relay mode is included in tray v2.1.0 and later. [Download the tray](https://github.com/robit-man/cloudflared-quick-tunnel-tray/releases/latest) for Linux, macOS, or Windows. The tray starts Relay mode when you select it.

The app uses a dedicated rendezvous relay at `tty-relay.pointblankllc.com` for persistent machine links. Both peers connect outbound over HTTPS WebSocket on port 443. TTY uses the tray’s existing end-to-end Noise encryption and leaves SSH login to the host. The relay has a routing credential and carries encrypted frames. The link fragment contains a separate Noise secret. Sharing with trusted people grants them access to the SSH login prompt.

The room address comes from a per-user random identity stored on the host. The relay uses a room per address and keeps registrations for online hosts. It stores live room membership and connection metadata. Usernames and terminal traffic stay inside the encrypted channel. The existing browser-to-browser share feature retains its own NATS transport.

Run the hosted relay tests using `TTY_RELAY_TEST_URL=wss://tty-relay.pointblankllc.com` with the companion tray repo’s `tests/test_relay.py`. The relay Worker configuration is in [relay/wrangler.toml](relay/wrangler.toml).

Serve `index.html` over HTTPS for a standalone TTY. The standalone page links directly to release downloads. To serve the installers from your own host alongside TTY, run `bash scripts/stage-site.sh site` with an authenticated GitHub CLI and publish the resulting directory. GitHub Pages uses this script and refreshes the installers daily.

### Relay deployment and verification

TTY Worker version `724c32a9-8462-4262-9410-813885cbdbbd` serves the connection field with bare Relay address support. Roll back to `aaf37037-609a-4b96-a8b7-c1ccba0ff686` for the earlier full-link interface. The room relay runs on Worker version `d4d4afbb-7f6a-4860-8fb5-c447d26ef772`.

Production Chromium and iPhone-emulated WebKit prefilled the machine link, authenticated to a controlled OpenSSH server over the relay, exchanged terminal input and output, and resumed the same PTY after a forced disconnect. They also recognized existing v2 links. Host tests verified stable restart, rotation, forged registration denial, origin checks, and link-credential checks.

Production Chromium and iPhone-emulated WebKit used a bare address in the existing field, reached a real SSH terminal with the matching tray credential, and reconnected with the address alone after saving the credential in Recents. A link for a different address was rejected and changing the address cleared the entered key.
