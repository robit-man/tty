# Production transport deployment

The public registry in `index.html` uses Nostr and WebTorrent for independent WebRTC signaling. It also includes five managed provider endpoints under the existing TTY HTTPS ingress. Quick Tunnel 2.12.14 carries the same seven WebRTC providers. TTY Relay remains available for older installations and for networks where ICE cannot establish a peer connection. The raw key, Noise handshake, and SSH authentication stay the same across these routes.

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
- `scripts/run-carrier-brokers.sh` starts the NATS listener, the linked Waku and Zenoh nodes, and `scripts/tty-managed-gateways.mjs`. The gateway launcher accepts an array of provider names, loopback ports and options. For Matrix it reads `optionsFile` from the private state directory. Store Matrix device tokens and libp2p seeds in that directory. The two Synapse containers and their internal TLS federation proxy retain separate state and start with the Docker daemon.
- `scripts/tty-carrier-connector.mjs` takes a local JSON file with `ingress`, `keyFile`, and `targets`. Each target is a loopback WebSocket URL for its named provider. The connector closes a client connection if the local gateway is unavailable. A lost connector closes its sockets and reconnects with backoff.
- The deployment uses the existing Workers account and workstation. The managed gateways have bounded message sizes, connection queues and admission rates. A single provider can serve up to 128 simultaneous connections in the current configuration. Use the Worker and broker metrics to determine capacity before increasing that count.

## Verification and rollback

The staged Chromium test connected to real OpenSSH and completed key-based browser sharing, PIN verification, approval, and revocation through each of the five live carrier endpoints. A native NATS client also published and received a test message over the public endpoint, and the server rejected a subject outside the TTY namespaces. Independent Chromium sessions reached OpenSSH and shared a terminal over Nostr and WebTorrent while Pointblank DNS was blocked. The hosted browser key and MCP flows passed with both kinds of route enabled.

To roll back the public defaults, restore the previous working registry on the site and in Quick Tunnel. The provider services may continue serving existing clients while the update propagates. Stopping `tty-carrier-connector.service` withdraws the five managed routes. Rotating the connector registration key replaces its SHA-256 pin and disconnects clients until the workstation registers again.

[Cloudflare WebSocket hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) · [NATS subject permissions](https://docs.nats.io/learn/security/authorization)
