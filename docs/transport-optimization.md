# Transport performance audit

The TTY capability is shared across the configured transports. Each connection performs a fresh Noise handshake and preserves ordered application delivery. A transport that drops or reorders encrypted records must reconnect so the terminal can resume from its acknowledged position. Desktop image updates use bounded acknowledgement windows, and static desktops need only occasional control messages.

## Protocol references and implementation checks

### Native data carriers

| Carrier | Protocol documentation | TTY implementation and performance controls |
| --- | --- | --- |
| Cloudflare Tunnel | [Quick Tunnel limits](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/), [tunnel configuration](https://developers.cloudflare.com/tunnel/reference/run-parameters/), [WebSockets](https://developers.cloudflare.com/network/websockets/) | Binary WebSocket and Noise, one shared desktop tunnel per gateway, separate one-use desktop credentials, authenticated standby, and increasing retry delays when provisioning fails. Quick Tunnel allocations and edge routing are external dependencies. |
| Independent WebSocket relay and TTY Relay | [RFC 6455](https://www.rfc-editor.org/rfc/rfc6455.html), [Durable Object WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) | Persistent full-duplex binary connection with bounded queues and no redundant compression of encrypted records. Host and client admission are independent of the transport's TLS session. |
| NATS Core | [Client protocol](https://docs.nats.io/reference/protocols/client), [publish/subscribe](https://docs.nats.io/learn/core-nats/publish-subscribe), [server settings](https://docs.nats.io/reference/config/) | Subscribe and flush before authenticating. Respect `INFO.max_payload`, including the TTY envelope. Process fragmented or coalesced binary messages, answer PING, and flush the close notification before releasing the connection. Core NATS provides at-most-once delivery. |
| MQTT 3.1.1 | [OASIS standard](https://docs.oasis-open.org/mqtt/mqtt/v3.1.1/os/mqtt-v3.1.1-os.html), [Mosquitto configuration](https://mosquitto.org/man/mosquitto-conf-5.html) | Clean sessions, exact subscriptions, QoS 0 and no retained ciphertext. Wait for the publish write callback and use the application resume protocol for interrupted sessions. |
| Nostr | [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md), [NIP-11 relay limits](https://github.com/nostr-protocol/nips/blob/master/11.md) | Subscribe to the derived topic, wait for EOSE, sign ephemeral events, verify signatures and deduplicate, with bounded outstanding acknowledgements. Public Nostr broker entries marked `espOnly` are limited to the ESP profile, preserving larger transfers for other carriers. Relays set their own event size, rate, and authentication policies. |
| STOMP 1.2 | [STOMP specification](https://stomp.github.io/stomp-specification-1.2.html) | Receipt-confirmed subscriptions and automatic acknowledgement. ASCII Base64 payloads include a content length. WebSocket/TCP order and application heartbeats preserve the session. Broker policies determine topic access and size limits. |
| Centrifugo | [Client protocol](https://centrifugal.dev/docs/transports/client_protocol), [WebSocket transport](https://centrifugal.dev/docs/transports/websocket), [channel permissions](https://centrifugal.dev/docs/server/channel_permissions) | JSON protocol subscribe/publish, newline-delimited reply handling and protocol ping responses. Ephemeral channels carry Base64 ciphertext without requesting redundant history or recovery. |
| HTTPS mailbox | [RFC 6202](https://www.rfc-editor.org/rfc/rfc6202.html), [RFC 7240](https://www.rfc-editor.org/rfc/rfc7240.html) | Negotiate a two-second pending GET using the `Prefer` header. Delivery wakes the pending request immediately. Separate native read and write HTTPS lanes reuse connections; host and ESP queues are polled independently. Negotiated POST requests wait in a bounded FIFO for queue space. Older mailboxes continue to use short polling. Explicit rate-limit responses honor `Retry-After`. |
| SSE mailbox | [HTML event-stream standard](https://html.spec.whatwg.org/multipage/server-sent-events.html), [RFC 6202](https://www.rfc-editor.org/rfc/rfc6202.html) | A persistent browser stream, immediate event delivery, comments for keepalive, and separate POST publication. Queued events drain in order under HTTP backpressure. The native host uses the negotiated long poll. Quick Tunnels cannot carry SSE. |
| NKN | [NKN JS SDK and session API](https://github.com/nknorg/nkn-sdk-js), [SDK documentation](https://docs.nkn.org/nkn-sdk-js) | MultiClient reliable sessions, length-prefixed binary Noise records, 1 MiB session window and bounded bridge queues. Pause local WebSocket reads while the NKN write queue is congested. A configured TLS gateway is required for browser access. |

### Peer discovery and WebRTC signaling

All the following signaling mechanisms establish WebRTC connections. The signaling backend does not carry subsequent TTY terminal or desktop bytes. The common WebRTC optimization uses a preferred 16,000-byte encrypted binary record to fit Trystero's inline frame format. Larger control messages retain the full protocol limit. This removes an offer/accept round trip from each large data record, and queued sends now propagate actual data-channel backpressure. The native host and client use the same preferred size. See [Trystero action framing](https://trystero.dev/docs/actions/), [WebRTC data channels](https://www.w3.org/TR/webrtc/), [ICE](https://www.rfc-editor.org/rfc/rfc8445.html), and [TURN](https://www.rfc-editor.org/rfc/rfc8656.html).

| Signaling provider | Documentation | Configuration and optimization |
| --- | --- | --- |
| NATS | [NATS client protocol](https://docs.nats.io/reference/protocols/client), [Trystero custom signaling](https://trystero.dev/docs/signaling-strategies/) | Shared signaling connections and subscription flush. Host uses passive discovery and the browser races the peer candidate alongside native host routes. |
| MQTT | [OASIS MQTT 3.1.1](https://docs.oasis-open.org/mqtt/mqtt/v3.1.1/os/mqtt-v3.1.1-os.html), [Trystero strategies](https://trystero.dev/docs/signaling-strategies/) | Multiple configured WebSocket brokers, reference-counted subscriptions and transient signaling. |
| Nostr | [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md), [NIP-11](https://github.com/nostr-protocol/nips/blob/master/11.md), [Trystero relay management](https://trystero.dev/docs/signaling-strategies/) | Retain the configured independent relay list, including the library's rate-limit backoff and socket/topic reuse. Explicit relay URLs already determine redundancy. |
| WebTorrent | [BitTorrent tracker implementation](https://github.com/webtorrent/bittorrent-tracker), [WebTorrent documentation](https://github.com/webtorrent/webtorrent/blob/master/docs/api.md) | WebSocket tracker offers establish the peer connection. The WebRTC connection subsequently carries Noise messages. |
| WebSocket signaling | [Trystero self-hosted relay](https://trystero.dev/docs/signaling-strategies/#self-hosted-websocket-relay) | Lightweight TLS signaling with reference-counted rooms and bounded subscriptions. |
| Firebase RTDB | [Firebase performance guidance](https://firebase.google.com/docs/database/usage/optimize), [Trystero Firebase setup](https://trystero.dev/docs/signaling-strategies/#firebase) | A provisioned project uses listeners and scoped room paths. No per-frame database writes during a peer session. |
| Supabase Realtime | [Broadcast](https://supabase.com/docs/guides/realtime/broadcast), [Realtime quotas](https://supabase.com/docs/guides/realtime/limits), [Trystero Supabase setup](https://trystero.dev/docs/signaling-strategies/#supabase) | A provisioned project uses transient signaling channels, with backend quotas specific to the project. |
| Waku | [Waku protocol documentation](https://docs.waku.org/learn/concepts/protocols), [content topics](https://docs.waku.org/learn/concepts/content-topics) | Shared-shard ephemeral Relay publications. Poll the loopback REST endpoint more frequently for a short window during active signaling, then return to the quiet interval. |
| Zenoh | [QoS specification](https://spec.zenoh.io/spec/1.0.0/concepts/qos.html), [congestion and reliability](https://zenoh.io/blog/2021-06-14-zenoh-reliability/) | REST publication and persistent SSE subscription on a bounded key space. Reject stale signaling and reconnect the upstream subscription after failure. |
| Matrix | [Client-server specification](https://spec.matrix.org/v1.20/client-server-api/) | Explicit device recipients, unique transaction IDs and incremental `/sync` with a saved `next_batch` cursor. A ten-second long poll reduces idle requests without delaying new events. Honor rate-limit backoff for sends. |
| libp2p | [GossipSub 1.1](https://github.com/libp2p/specs/blob/master/pubsub/gossipsub/gossipsub-v1.1.md), [js-libp2p GossipSub](https://github.com/ChainSafe/js-libp2p-gossipsub) | Signed publications, explicitly enrolled Peer IDs, authenticated persistent transports and bounded peer count. No public mesh discovery required for the configured gateways. |

### Directory and route selection

[Pkarr relay protocol](https://github.com/pubky/pkarr/blob/main/design/relays.md) and [BEP-44](https://www.bittorrent.org/beps/bep_0044.html) define signed mutable records. TTY verifies the signature, expiry, monotonic sequence, packet size and exact destination allowlist. The signed record now retains ESP-only scope. The directory is used for endpoint discovery, without forwarding application data.

Known SSH sessions open only host-profile candidates. Fresh connections retain ESP discovery, but host routes and WebRTC candidates enter the race before ESP-only routes. Route history is scoped to the capability so failures for one machine do not affect another. Established desktop streams and paused standby channels send periodic control messages to keep their broker bridge alive. The preferred desktop tunnel retry backs off to five minutes if provisioning repeatedly fails. A gateway shares one lazy Cloudflare tunnel across desktop panes, each with a unique one-use Noise credential. Concurrent desktop offers share the allocation, and the gateway pauses new allocations for at least two minutes after a Cloudflare rate-limit response.

## Parallel transport and failover

A new host advertises parallel terminal transport during session authentication. The browser keeps the primary path and independently races up to three candidates for an alternate carrier, excluding the primary carrier. Each terminal can maintain one authenticated auxiliary path, with up to three auxiliary paths per browser. An auxiliary path sends a 64 KiB acknowledged output window in chunks of up to 8 KiB at a bounded 256 KiB/s. Absolute output offsets allow the browser to render whichever copy arrives first and remove duplicates. Input remains ordered through the primary path, with the existing acknowledged-input resume protocol preserving the PTY across promotion. The alternate connection can become the primary without dialing, repeating Noise authentication, or opening a new SSH session. Desktop and file transfers continue to use their independent channels. This redundancy works with different native carriers and with WebRTC or NKN as an alternate data path. Native CLI clients retain the existing session resume and route-racing behavior.

Repeated route failures trigger capability-scoped cooldowns and bounded reconnect backoff. A negotiated HTTP mailbox waits briefly for queue capacity; it still enforces bounded capacity and returns an explicit retry hint if the deadline expires. External brokers and Cloudflare allocate resources under their own quotas.

## Qualification boundary

Local tests can measure frame sizes, loss recovery, queue limits, idle traffic and latency for a particular configuration. The actual end-to-end performance also depends on network RTT, NAT and ICE candidate reachability, broker policy, operator quotas, congestion and available TURN credentials. A protocol standard alone cannot establish universal optimality. The production registry uses publicly operated brokers as well as operator-managed endpoints. The optional Firebase and Supabase providers require their own provisioned projects to measure their signaling paths.

### December 2026 measurements

An isolated Quick Tunnel gateway on the provider workstation authenticated a real OpenSSH session from Chromium with Pointblank's production relay excluded. Every case selected a single configured transport. Native broker services ran on loopback or in isolated containers, the managed signaling gateways used their actual local services, and NKN used its public network. All 18 cases returned the expected SSH echo.

| Tested data path | Browser authentication and SSH ready |
| --- | ---: |
| NATS Core | 889 ms |
| MQTT | 396 ms |
| Nostr | 881 ms |
| STOMP | 376 ms |
| Centrifugo | 882 ms |
| HTTPS | 387 ms |
| SSE | 379 ms |
| Independent WebSocket relay | 381 ms |
| NATS / WebRTC | 897 ms |
| MQTT / WebRTC | 906 ms |
| Nostr / WebRTC | 883 ms |
| Waku / WebRTC | 882 ms |
| Zenoh / WebRTC | 884 ms |
| Matrix / WebRTC | 884 ms |
| libp2p / WebRTC | 887 ms |
| WebSocket signaling / WebRTC | 889 ms |
| WebTorrent / WebRTC | 883 ms |
| Public NKN | 2,892 ms |

Each WebRTC case also sent a roughly 36 KiB terminal input workload in three encrypted records of at most 16,000 bytes, with the final SSH receipt rendered. The previous implementation sent the workload as a single 36,001-byte encrypted record, which exceeded Trystero's inline action threshold.

The baseline and revised HTTPS and SSE measurements used the same fixture and eight sequential terminal echoes with 320 ms between commands. The prior browser and host used short polling. The revised clients negotiated the long-poll capability with the same mailbox server.

| Median browser command to rendered SSH echo | Previous | Revised |
| --- | ---: | ---: |
| HTTPS | 287 ms | 32 ms |
| SSE | 289 ms | 31 ms |

The revised Waku and Matrix gateway services also passed the WebRTC SSH and bulk-frame checks after the workstation services were restarted. These figures describe the controlled test environment. Remote public endpoints have their own network conditions and operating policies.

A forced TCP/TLS outage of the NATS broker on the isolated connection promoted an already authenticated MQTT auxiliary connection in 33 ms. Both paths had delivered live terminal output before the cut, the browser rendered each byte once, and the original SSH PTY returned the expected echo after promotion. A saturated mailbox test drained queued writes in order with zero HTTP 429 responses under the negotiated wait mode. Cloudflare provisioning rate-limit responses now request a minimum two-minute retry delay.

The final build passed the same 18-path qualification again. A repeat NATS-to-MQTT cut promoted the prepared connection in 8 ms, and a separate NATS-to-WebRTC cut promoted the prepared connection in 10 ms. Both parallel tests rendered the shared output once and preserved the original SSH PTY.

After deploying Quick Tunnel 2.12.19, Chromium used the public TTY site and the workstation’s existing persistent relay identity. Public MQTT-to-NATS promotion preserved the terminal over the authenticated alternate in 3,937 ms. A targeted native-NATS test with a private X11 test display rendered two independent 960 × 640 desktop panes. Cloudflare returned a provisioning rate-limit response, so both panes continued on NATS and received the shared 120-second upgrade cooldown. The browser observed zero HTTP 429 responses during the two-pane test. The shared tunnel allocation and unique one-use credentials passed a separate loopback WebSocket test. Public Cloudflare allocation remains subject to the provider’s quota.

Desktop route selection now gives WebRTC, NATS and independent WebSocket capacity a short preference over slower broker paths. A broker viewer can prepare an independently authenticated channel while the shared Quick Tunnel is provisioning; promotion waits for the candidate to render pixels. An established tile-stream viewer can park its previous channel for immediate failback, retaining the last image during the switch. MQTT and other constrained broker paths begin with a 1280-pixel stream width and a one-frame window, moving to the full 1920-pixel target on a faster route. Each arriving encrypted frame fragment refreshes its progress deadline, within a 30-second total frame bound. Missing upgrade replies have a provisioning watchdog and explicit rate-limit cooldowns survive transport switches.
