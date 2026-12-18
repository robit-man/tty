# Production transport deployment

The public registry in `index.html` keeps Cloudflare out of the transport path: it uses the independent Nostr and WebTorrent relays for WebRTC signaling, while the TTY Relay and the five managed provider endpoints below remain opt-in routes for installations that configure them. The Durable Objects behind those managed routes carry a free-tier daily request budget, so the thin-client default races external relays that never spend it. Quick Tunnel 2.12.15 carries the same seven WebRTC providers. TTY Relay remains available for older installations and for networks where ICE cannot establish a peer connection. The raw key, Noise handshake, and SSH authentication stay the same across these routes.

| Provider | Public WebSocket path | Backend |
| --- | --- | --- |
| NATS | `/v1/carriers/nats` | NATS WebSocket listener with TTY subject permissions |
| Waku | `/v1/carriers/waku` | Waku Relay gateway on a private shard |
| Zenoh | `/v1/carriers/zenoh` | Zenoh REST gateway on connected routers |
| Matrix | `/v1/carriers/matrix` | Matrix to-device gateway with two private federated homeservers |
| libp2p | `/v1/carriers/libp2p` | Signed GossipSub with explicitly enrolled peers |

Append `/health` to a provider path for connector status. Each provider uses its own Durable Object and a locally supervised connector. Backend listeners bind to loopback. The connector opens outbound TLS WebSockets to TTY and only connects to configured loopback listeners. TTY validates the connector’s registration key against its SHA-256 pin. The key is present only on the provider host. Public clients can connect from arbitrary HTTPS origins, and the normal end-to-end Noise and SSH checks still govern terminal access. NATS access covers the TTY namespaces for signaling, ESP-TTY and sharing. Each managed route shares the TTY ingress and the provider workstation. Nostr and WebTorrent continue to supply discovery independently of that deployment.

The browser registry also enables native broker framing for ESP-TTY over managed NATS and independent Nostr. Those entries use `espOnly`. WebRTC is available to Quick Tunnel, and the firmware uses the native NATS and Nostr paths. WebRTC still needs mutually reachable ICE candidates. The default STUN servers help discover paths, and TTY Relay remains available where peers need a relay.

## Operate the managed gateways

- The standalone site deploys from `main`. `wrangler.toml` defines the carrier paths and SQLite Durable Object migration. The connector authenticates with the private counterpart of the pin in `cloudflare/carrier-config.mjs`. Operators running their own ingress can set `TTY_CARRIER_KEY_HASH` instead.
- The provider workstation runs `tty-carrier-brokers.service` and `tty-carrier-connector.service` as user units with login lingering enabled. The units use `~/.local/share/tty-carriers/`, including the pinned backend binaries, connector configuration, and private gateway settings. The state directory is restricted to the operator.
- `scripts/run-carrier-brokers.sh` starts the NATS listener, the linked Waku and Zenoh nodes, and `scripts/tty-managed-gateways.mjs`. Install `scripts/tty-managed-nats.conf` as `nats.conf` in the provider state directory. It permits only the namespace prefixes used for signaling, browser sharing, native ESP-TTY framing, and native Quick Tunnel framing. The gateway launcher accepts an array of provider names, loopback ports and options. For Matrix it reads `optionsFile` from the private state directory. Store Matrix device tokens and libp2p seeds in that directory. The two Synapse containers and their internal TLS federation proxy retain separate state and start with the Docker daemon.
- `scripts/tty-carrier-connector.mjs` takes a local JSON file with `ingress`, `keyFile`, and `targets`. Each target is a loopback WebSocket URL for its named provider. The connector closes a client connection if the local gateway is unavailable. A lost connector closes its sockets and reconnects with backoff.
- The deployment uses the existing Workers account and workstation. The managed gateways have bounded message sizes, connection queues and admission rates. A single provider can serve up to 128 simultaneous connections in the current configuration. Use the Worker and broker metrics to determine capacity before increasing that count.

## Verification and rollback

Chromium loaded the production TTY page and authenticated to OpenSSH over each of the seven default providers with the other routes blocked. When the NATS signaling and its peer connection were closed during a live terminal session, TTY reconnected through Waku and resumed the same SSH session. Separate Chromium sessions exercised browser sharing, PIN verification, approval, and revocation over those same public endpoints. The independent Nostr and WebTorrent checks ran with Pointblank DNS blocked. The hosted browser key and MCP flows passed with both kinds of route enabled.

Two Ubuntu 24.04 containers upgraded from Quick Tunnel 2.12.12 to the published 2.12.15 Debian package. The test verified that the host capability survived the upgrade. The local `qtty` connected by raw key, verified the SSH fingerprint and password, reattached a remote `qtty` session, and wrote a receipt through each of the seven default providers. It repeated the same workflow over native NATS framing. The public NATS listener also passed a publish and subscribe check and rejected a subject outside the TTY namespaces.

The physical XIAO ESP32-C6 kept its key after a firmware update and exchanged encrypted chat with the production TTY page over Nostr. The board switched to the working relay after TLS negotiation failed on the managed NATS endpoint and another Nostr relay. The test covered the default board partition, with the firmware using 1,299,074 of 1,310,720 bytes.

To roll back the public defaults, restore the previous working registry on the site and in Quick Tunnel. The provider services may continue serving existing clients while the update propagates. Stopping `tty-carrier-connector.service` withdraws the five managed routes. Rotating the connector registration key replaces its SHA-256 pin and disconnects clients until the workstation registers again.

[Cloudflare WebSocket hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) · [NATS subject permissions](https://docs.nats.io/learn/security/authorization)
