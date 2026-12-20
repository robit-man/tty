# Decentralized transport

See the [transport performance audit](transport-optimization.md) for the protocol documentation, per-carrier implementation checks and measured browser qualification.

A TTY Relay key is a 32-byte capability written as 64 hexadecimal characters. Use the same key when the hosting site, broker, network, or IP address changes. The Quick Tunnel host retains the key in its existing private identity file. Cycling the key revokes the old capability and changes its rendezvous identifiers.

The browser converts the key into an unpadded Base64URL token locally. The lookup and admission values are the lowercase SHA-256 digests of UTF-8 strings formed by appending that token to `tty-relay-lookup-v1:` and `tty-relay-admission-v1:` respectively. Brokers receive derived identifiers, ciphertext, and operational metadata. SSH usernames and authentication are carried inside Noise. A person with the capability can authenticate as a Noise peer. SSH still verifies the host and authenticates the remote account.

## Configure operators and hosts

The standalone HTML and Quick Tunnel installers include public Nostr relays and WebTorrent trackers for signaling. The live site also registers NATS, Waku, Zenoh, Matrix and libp2p through its [managed carrier ingress](production-carriers.md). Once Noise authenticates a peer, the terminal runs over the negotiated WebRTC data channel. The Pointblank Relay also stays available for older hosts and for networks where WebRTC cannot establish a connection. The public trackers and Nostr relays carry signaling only.

Configure at least two brokers run by independent operators when a deployment needs redundancy. The endpoints in the ESP-TTY v22 sketch are test infrastructure. To require independent routes, set `legacyRelay` to `false` in your registry. Each participant needs at least one reachable shared route or directory, including after a network change.

For example, save a registry with the endpoints you operate or are authorized to use.

```json
{
  "legacyRelay": false,
  "routes": [
    {"type": "nats", "url": "wss://nats.example.net/"},
    {"type": "mqtt", "url": "wss://mqtt.example.org/mqtt"},
    {"type": "relay", "url": "wss://relay.example.com/tty"}
  ]
}
```

1. Save the registry as `~/.config/pointblank-tty/signaling.json` for the Unix account that runs Quick Tunnel. Restart Relay mode to load it. Use the same registry for the local `wssh` client if it needs those providers.
2. Run `npm ci --ignore-scripts` and `npm run build` in TTY. Then run `node scripts/configure-transports.mjs registry.json /path/to/publish/index.html`.
3. Serve that HTML from any HTTPS static origin and path. Submit the raw key in the normal connection form. Provide the remote SSH username as login information. An ESP chat accepts a nickname or uses `guest` when the field is blank. A v3 link from another HTTPS origin is also accepted. New v3 links use the actual frontend path.

See the [registry schema](transport-registry.schema.json). The `relay` boolean remains an alias. The `routes` list supports multiple URLs per family, one entry per endpoint. Broker URLs require TLS and exclude user information, queries, and fragments. The separate `providers` list configures the existing WebRTC and Trystero transports. Those use an optional host-owned Ed25519 pin when configured. A bare capability can still authenticate the Noise connection without a host pin. Pinning adds a separate host identity check.

The browser runs up to eight candidate attempts at once. It staggers new routes, temporarily delays failed endpoints, and prioritizes routes that recently completed a handshake. A route wins only after the Noise reply verifies. The browser then closes redundant connections and sends the application hello on the winner. After a transport loss, an existing SSH terminal can resume its PTY. A v22 chat reconnect opens a new chat attachment. Protected chat prompts for the room password again.

The file explorer opens a separate Noise connection and gives an alternative carrier a short chance to authenticate. It can transfer files on one carrier while the terminal continues using another. WebRTC counts as one data carrier even when several protocols supply its signaling. HTTPS polling and SSE also share a data carrier. The explorer uses an available authenticated route when opening it and sends each file through that one route.

## Persistent browser peer keys

The **Browser peer key** under terminal sharing can receive invite requests over a configured NATS route or a WebRTC signaling provider. Open a signed-in terminal and enable **Accept requests**. A peer can paste the key into **Join share**, including from a different HTTPS static host. The owner selects a terminal and sends the one-time invite, then supplies the four-character PIN separately and approves access. Reloading the owner’s origin preserves its key and request preference. **Rotate key** switches discovery to the new key.

Browser peers derive a separate rendezvous room and directional AES-GCM keys locally. Independent brokers receive derived topic identifiers and ciphertext. TTY bounds and deduplicates pending requests and expires them after two minutes. The key is a bearer capability for requesting an invite, and the one-time share still requires a PIN and explicit owner approval. A browser can register on both hosted and independent routes. Hosted browser keys and MCP remain available with the legacy relay enabled. A browser request can use an independent route if the hosted route is unavailable.

## Carrier formats

Set `TTY_PUBLIC_TRANSPORTS` to the public registry JSON in the Workers Builds environment and as a GitHub Actions repository variable to ship the same defaults on both hosted frontends. The build validates and embeds the registry in the HTML. Use only public endpoints and public client configuration in this value.

| Registry type | Framing | Operator prerequisites |
| --- | --- | --- |
| `relay` | Existing `/v1/host/<address>`, `/v1/terminal/<address>`, and `/v1/resolve` API | Run a compatible Relay or the standalone WebSocket relay below |
| `nats` | Core binary publish and subscribe over WSS | Enable WebSocket and permit the TTY subjects |
| `mqtt` | MQTT 3.1.1 QoS 0, non-retained messages on exact dotted topics | Enable WSS and permit the TTY topics |
| `nostr` | NIP-01 ephemeral event 25081, `t` tag with the exact topic and standard Base64 in `content` | Allow signed ephemeral events. Quick Tunnel signs with Coincurve or the system libsecp256k1 |
| `stomp` | STOMP 1.2 over `v12.stomp`, destination `/topic/<topic>`, Base64 body | Configure authenticated access at the operator edge as appropriate and subscription receipts |
| `centrifugo` | JSON WebSocket subscribe/publish with Base64 in `data.b` | Permit the browser origin and the applicable channel operations |
| `https` | `PUT` registers, `POST` enqueues a single binary frame, `GET` returns the next frame | Run a v22-compatible mailbox |
| `sse` | The same mailbox with SSE for browser reception | An SSE-capable mailbox. The native host continues to poll |
| WebRTC | Existing Trystero peer streams. Torrent trackers, NATS, MQTT, Nostr, and WebSocket signaling are supported along with provisioned Supabase or Firebase | Configure the host companion and ICE connectivity |
| `waku` | Ephemeral Waku Relay messages carrying Trystero signaling for a WebRTC stream | Configure the host companion, Waku gateways on a shared shard, and ICE connectivity |
| `zenoh` | Zenoh publication and subscription carrying Trystero signaling for a WebRTC stream | Configure the host companion, Zenoh gateways on connected nodes, and ICE connectivity |
| `matrix` | Matrix device messages carrying Trystero signaling for a WebRTC stream | Configure gateway device accounts on compatible homeservers, the host companion, and ICE connectivity |
| `libp2p` | Signed GossipSub messages carrying Trystero signaling for a WebRTC stream | Configure libp2p gateways with known Peer IDs, the host companion, and ICE connectivity |
| NKN | Reliable NKN streams with length-prefixed Noise frames, reached by the browser and `wssh` through a TLS WebSocket gateway | Use an installer with the bundled TTY runtime and an authorized NKN gateway |

Run `node scripts/tty-websocket-relay.mjs` or `node scripts/tty-mesh-mailbox.mjs` behind an operator-managed TLS reverse proxy. The processes listen on loopback and default to port 8080. Set `TTY_WS_RELAY_PORT` or `TTY_MAILBOX_PORT` when running both. The reference relays keep routing state in memory. Apply operator access policy and quotas before publishing an endpoint to the public internet. TLS and Noise still protect the application traffic.

For a mailbox, a route URL can include a prefix. The client appends `/v1/mesh/<topic>/<participant>`. The Quick Tunnel or ESP participant is `node`. Client POST bodies include their own 32-byte ASCII ID. Host POST bodies include the destination ID, which the mailbox strips before client reception. SSE wraps the same response frame in standard Base64. Both sides limit frame size and queue depth.

## NKN gateway

Build TTY with `npm ci`. Add `{"type":"nkn","urls":["wss://gateway.example"]}` to `providers` on the frontend and in the Quick Tunnel signaling registry. The Quick Tunnel installer includes the host's Node runtime and companion. `wssh` uses the same provider entry. Multiple gateway URLs may be specified as alternatives.

Run `node scripts/tty-nkn-gateway.mjs --print-address` with the host's relay key on standard input to derive its public NKN address. Configure the gateway's comma-separated `TTY_NKN_ADDRESSES` with those public addresses, and use `TTY_NKN_ORIGINS` to permit the frontend origins and the gateway's own HTTPS origin for `wssh`. Run `node scripts/tty-nkn-gateway.mjs` on a Node host and put a TLS reverse proxy in front of its loopback listener, which defaults to port 8080. A gateway sees the public NKN address and Noise ciphertext. The capability stays on the participants, and a fresh Noise handshake still determines whether the connection can carry SSH.

NKN uses the Quick Tunnel host companion. ESP32 peers require an external gateway to join NKN.

## Waku signaling

Use `{"type":"waku","urls":["wss://gateway.example/v1/waku"]}` in `providers`. Add further gateways on the same Waku cluster and shard for redundancy. The browser and Quick Tunnel companion may use different gateways. Both use Trystero's existing WebSocket signaling protocol, with a separate namespace for Waku.

Run `node scripts/tty-waku-gateway.mjs` behind a TLS reverse proxy. Set `TTY_WAKU_REST` to the local Waku node's HTTP REST origin, `TTY_WAKU_SHARD` to the node's configured shard such as `/waku/2/rs/9/0`, and `TTY_WAKU_ORIGINS` to a comma-separated list of permitted frontend origins. Set `TTY_WAKU_PORT` if the default loopback port 8080 is in use. Keep Waku's REST interface private and give each gateway its own node or its own shard receive cache because reading messages clears that cache. Apply access policy at the edge for clients without an Origin header, including the host companion. The gateway restricts requests to its configured shard and the TTY content topic prefix.

Waku carries room announcements and signaling. WebRTC carries Noise frames for SSH and desktop. Configure ICE for the networks you support. ESP-TTY uses its configured native carriers.

## Zenoh signaling

Set `{"type":"zenoh","urls":["wss://gateway.example/v1/zenoh"]}` in `providers`. Run `node scripts/tty-zenoh-gateway.mjs` behind a TLS reverse proxy. Set `TTY_ZENOH_REST` to the loopback REST origin of a Zenoh node and `TTY_ZENOH_ORIGINS` to a comma-separated list of permitted frontend origins. Set `TTY_ZENOH_PORT` to override the default port 8080. Apply edge access policy for clients that omit Origin, including the host companion.

The gateway publishes JSON to `tty/signal/v1/<topic>` and receives samples using a subscription to `tty/signal/v1/*`. Keep the node's REST interface private. Use connected Zenoh nodes for multiple gateways. The browser and host keep the existing Noise and SSH authentication over WebRTC.

## Matrix signaling

Set `{"type":"matrix","urls":["wss://gateway.example/v1/matrix"]}` in `providers`. Run `node scripts/tty-matrix-gateway.mjs` behind a TLS reverse proxy. Set `TTY_MATRIX_HOMESERVER` to the HTTPS homeserver base URL and supply `TTY_MATRIX_TOKEN` through the gateway's secret environment. Use a dedicated device per gateway. Set `TTY_MATRIX_PEERS` to a JSON array of the other gateways' Matrix user and device IDs, for example `[{"user":"@tty-gateway:example.org","device":"TTY01"}]`. Set `TTY_MATRIX_ORIGINS` to the permitted frontend origins and `TTY_MATRIX_PORT` to override port 8080. Apply edge access policy for clients that omit Origin, including the host companion.

The gateway uses Matrix `sendToDevice` and `sync` with the event type `org.pointblank.tty.signal.v1`. Matrix routes messages to the configured devices. The gateway ignores events from other users. Trystero derives each room from the capability and WebRTC carries the Noise frames. Matrix device credentials stay on gateways, and no Matrix account is needed in the frontend.

Run `tests/browser-signaling-gateway-live.mjs` with `TTY_SIGNAL_TEST_PROVIDER` set to the carrier. For Waku and Zenoh, set `TTY_SIGNAL_TEST_REST` to the two private REST origins. Set `TTY_WAKU_SHARD` for Waku. For Matrix, save a private array of the two gateway configurations as `matrix-devices.json` in the test directory, with keys `homeserver`, `token`, and `peers`. Set `TTY_SIGNAL_TEST_SHARED=1` to test one shared gateway. The Quick Tunnel fixture takes a `registry.json` that points its host companion at the test gateway.

## libp2p signaling

Set `{"type":"libp2p","urls":["wss://gateway.example/v1/libp2p"]}` in `providers`. Run `node scripts/tty-libp2p-gateway.mjs` behind a TLS reverse proxy. Set `TTY_LIBP2P_SEED` to a distinct, persistent private 32-byte seed in hex for each gateway. The `--print-peer-id` option prints its public Peer ID for the other gateways' configuration. Configure `TTY_LIBP2P_LISTEN` as a TCP multiaddress, `TTY_LIBP2P_PEERS` as comma-separated destinations ending with `/p2p/<PeerID>`, and `TTY_LIBP2P_ACCEPT` as comma-separated Peer IDs that may connect inbound. Include every intended publisher in the accepted peer set. The libp2p listener defaults to loopback TCP port 4001.

Set `TTY_LIBP2P_ORIGINS` to the permitted frontend origins and `TTY_LIBP2P_PORT` to override the gateway's default port 8080. Apply edge access policy for clients that omit Origin. The gateways carry only signaling over the libp2p mesh. WebRTC carries the end-to-end Noise frames. The browser, Quick Tunnel host, and ESP-TTY firmware require no inbound libp2p port.

For the browser test, set `TTY_SIGNAL_TEST_PROVIDER=libp2p` and put an array of two gateway configurations in the private fixture file `libp2p-peers.json`. Each entry specifies its `seed`, `listen` address, and `peers` or `accept` list.

Native `wssh` and `qtty` remote sessions can use the same WebRTC providers. Quick Tunnel 2.12.12 and later include the Node runtime and the host and client companions. The registry needs only the approved provider endpoints. Source installations can set absolute `node` and `companion` paths to use a checkout's `scripts/tty-peer-host.mjs` and its sibling `tty-peer-client.mjs`. The native client handles Noise and SSH authentication. Set `TTY_QUICK_TUNNEL` to the Quick Tunnel checkout when running the gateway fixture to test its native client against the same real OpenSSH host.

Browser terminal invites also join the configured WebRTC providers. A configured NATS route can carry the invite directly. Legacy deployments can use the existing NATS share service for compatibility. The guest races the invite request across the available carriers. The PIN check and owner approval take place before terminal data is shared. After a carrier authenticates, the encrypted share uses that carrier for ordered delivery. The invite still contains only its room and ephemeral host public key. Set `TTY_SIGNAL_TEST_SHARE=1` to qualify browser-to-browser sharing across the two fixture gateways, including approval, remote terminal input and revocation.

## ESP-TTY compatibility

The native v22 topic is `tty.esp.v1.<lookup>`. Publish client-to-host on `<topic>.in` and host-to-client on `<topic>.out.<clientID>`. Every connection chooses a fresh 128-bit random client ID in lowercase ASCII hexadecimal. A client envelope begins with those 32 bytes. A host envelope omits them. The next byte is `0x01` for a Noise frame or `0x02` with no body for optional close.

The handshake uses `Noise_NNpsk0_25519_AESGCM_SHA256`, prologue `tty-websocket-v2`, and 48-byte initiator and responder frames. An ESP record fits 2,064 encrypted bytes, including the 16-byte GCM tag and the encrypted type byte. This leaves 2,047 bytes per application payload. Each route attempt uses a new Noise handshake. Authentication failure on an out-of-order or replayed frame closes the affected connection.

Quick Tunnel adds a `tty.host.v1.<lookup>` profile with the same envelope and 65,535-byte maximum to carry desktop, file, and serial workloads. Native clients race this profile and the ESP profile automatically. ESP-TTY chat uses its own application behavior. The v22 firmware selects native STOMP, Centrifugo, and HTTPS polling at build time. SSE is browser-side. WebRTC and its signaling providers require a gateway for ESP nodes.

Use a Nostr relay that returns `EOSE` to the ESP-TTY v22 subscription with `limit: 0`. Some relays only return that marker for positive limits. TTY and Quick Tunnel use `limit: 1` with a short time window and verify the fresh Noise handshake independently of Nostr's event delivery.

## Pkarr directory

An operator can add `directory.relays` containing multiple HTTPS Pkarr relays. On the browser, set `directory.allowOrigins` to the exact authorized HTTPS or WSS origins for discovered brokers. Known static routes keep connecting if every directory is offline.

TTY derives a directory Ed25519 seed using HMAC-SHA256 with the binary capability as key and `tty-pkarr-signing-v1` as the label. The lookup name is that public key encoded in z-base-32. The BEP-44 value is one canonical DNS TXT record at `_tty.<lookup-name>`. Its UTF-8 content is a version 1 JSON manifest with the expiry in Unix seconds and the route list. The sequence is a Unix microsecond timestamp. The client verifies the BEP-44 signature, sequence freshness, expiry, size and configured destination policy. It retains the most recent valid sequence in memory for the browser session. Configure exact allowed origins separately from the directory relays. Any holder of the communication capability can reproduce the directory signing key. Existing host-owned WebRTC pins remain independent of this directory signature. [Pkarr relay protocol](https://github.com/pubky/pkarr/blob/main/design/relays.md)

Run `node scripts/tty-pkarr-dht.mjs` to provide a Pkarr HTTPS gateway backed by Mainline DHT. The HTTP listener binds to loopback. Put it behind an HTTPS reverse proxy and add that base URL to the browser's and Quick Tunnel's `directory.relays`. Set `TTY_PKARR_PORT` to override port 8080 and `TTY_PKARR_PUBLISHERS` to the comma-separated public Pkarr names authorized to publish through this instance. Empty publisher lists make the instance read-only. Browsers can read from any compatible gateway that can reach the same DHT records. The gateway checks signatures, expiry, and size before accepting or serving records. Configure the broker destinations separately in the browser's `directory.allowOrigins`.

## Migration and verification

Existing identities, v3 links, raw keys, and direct Cloudflare links continue to work with the default registry. Add and verify independent providers before turning off the legacy route. Make the switch in both the frontend deployment and the Quick Tunnel host registry. Rotating the key is only necessary to revoke a capability.

Run `npm test` to verify the shared vectors, TLS policy, Pkarr signatures and bounds, and mailbox framing. Run `tests/browser-native-brokers.mjs` with Playwright, a test cert, a key, an SSH user and the desired fixture routes. The Quick Tunnel repository provides `tests/native-broker-host.py` for that test. Use a fresh browser context, operator-controlled test brokers, and explicit failure injection. The browser test blocks Pointblank DNS and checks that the same SSH PTY survives the loss of the winning route. `TTY_TEST_MALICIOUS_RELAY=1` supplies a forged Noise reply. `TTY_TEST_BROKERS_DOWN=1` closes all fixture routes.

| Local browser and host verification | Result |
| --- | --- |
| Public NKN | Chromium and native `wssh` opened real OpenSSH sessions through an authorized local TLS gateway and the public NKN network |
| Waku Relay 0.41.1 | Chromium reached real OpenSSH over WebRTC with Pointblank DNS blocked, using both one shared gateway and two gateways backed by independent Waku nodes |
| Zenoh 1.10.2 | Chromium reached real OpenSSH over WebRTC with Pointblank DNS blocked, using a shared gateway and two connected Zenoh nodes |
| Matrix Synapse 1.166.0 | Chromium reached real OpenSSH over WebRTC with Pointblank DNS blocked. The two gateways exchanged signaling across separate homeservers through certificate-verified HTTPS federation. |
| libp2p 3.5.4 and GossipSub 17.2.4 | Chromium reached real OpenSSH with Pointblank DNS blocked, using one gateway and two gateways connected over authenticated libp2p. |
| Native client via Waku, Zenoh, Matrix and libp2p | The native client authenticated Noise and exchanged terminal data with the isolated OpenSSH server over the four configured WebRTC providers. |
| Browser terminal sharing via Waku, Zenoh, Matrix and libp2p | Separate Chromium profiles used the two fixture gateways. Guests verified the PIN, waited for owner approval, sent input to the SSH shell, received its output, and lost access upon revocation. Pointblank DNS and the legacy NATS share endpoint were blocked. |
| Persistent browser peer key | Separate Chromium profiles on distinct HTTPS origins used the same saved key after the owner reloaded. Request, PIN, owner approval, live SSH input and output, and revocation passed over NATS, Waku, Zenoh, federated Matrix and libp2p with Pointblank DNS blocked. A second Waku run passed with the configured NATS route blocked for the guest. `TTY_SIGNAL_TEST_SHARE=key` runs the persistent-key case. |
| NATS 2.10.7 and Mosquitto 2.0.18 | Resumed one OpenSSH PTY from NATS through MQTT with Pointblank DNS blocked, including with the legacy route enabled |
| Nostr relay and ActiveMQ Classic 6.2.0 | Resumed one PTY from Nostr through STOMP |
| Centrifugo 6.10.4 and standalone WebSocket relay | Resumed one PTY from Centrifugo through the independent WebSocket relay |
| Native test mailboxes | Resumed one PTY from SSE through HTTPS polling |
| Pkarr HTTPS and Mainline DHT | A fresh browser with no static routes used the signed route record and resumed on an alternate route in the HTTP fixture. Separate gateways exchanged signed records through a private UDP DHT node and independently through public Mainline DHT. |
| Invalid handshake and unavailable providers | Rejected the forged 48-byte Noise reply before application traffic, and surfaced a controlled failure with all routes unavailable |
| ESP v22 wire fixture | Joined as `guest` using only the key and exchanged a chat command under the 2,064-byte frame limit |
| Quick Tunnel 2.12.5 Debian package | Two isolated hosts exercised browser-to-computer SSH, browser-to-browser PIN-approved sharing with live input, and native `qtty` reattachment to the same remote session over NATS. |
| Quick Tunnel 2.12.6 Debian package | Two isolated Ubuntu 24.04 hosts used the published package to connect `qtty` to `qtty` over NATS, Waku, Zenoh, Matrix and libp2p. Each run verified the SSH fingerprint, authenticated with the test account, reattached to the remote session and checked a file written from that terminal. The same raw key worked on every carrier. Waku, Zenoh, Matrix and libp2p used the operator-configured Node companion. |
| Quick Tunnel 2.12.7 automatic failover | With the lab-built Debian package, an open `qtty` session on NATS lost its broker. The client reconnected over a Waku-backed WebRTC route using the same capability, checked the same SSH fingerprint, reattached to the same remote `qtty` session, and wrote a receipt containing the shell variable set before the outage. |
| Lab-built Quick Tunnel 2.12.8 with bundled runtime | Two clean Ubuntu 24.04 containers installed the Debian package and tested `qtty` to `qtty` over NATS, Waku, Zenoh, Matrix and libp2p using only the configured provider endpoints. Each run verified the SSH fingerprint, reattached the remote session and checked the remote receipt. The same relay key worked across all five carriers. The containers used the packaged runtime without a separate Node installation or TTY checkout. Disconnecting the NATS broker triggered a Waku reconnect that preserved the remote session and a live shell variable. |
| Quick Tunnel 2.12.12 Debian release candidate | An Ubuntu 24.04 upgrade from 2.12.8 preserved the test host identity. The upgraded `qtty` clients completed all five carrier tests with the bundled runtime. |
| Browser connections with the packaged peer runtime | With Pointblank DNS blocked, Chromium authenticated to OpenSSH and shared the terminal between separate browser origins over NATS, Waku, Zenoh, Matrix and libp2p. The sharing tests checked persistent keys after reload, PIN, owner approval, input and output, and revocation. Chromium also opened an OpenSSH session through public NKN after the host and local TLS gateway registered. |
| Concurrent terminal and file carriers | In Chromium with Pointblank DNS blocked, a terminal command ran over HTTPS polling during a 1.6 MB SFTP upload over NATS. The remote SHA-256 matched the source. On reopening the explorer with NATS blocked, it used HTTPS polling. |
| File transfers through a full mailbox | Chromium uploaded and downloaded 1.6 MB with both HTTPS polling and SSE while the terminal used NATS. The downloaded bytes and the remote SHA-256 matched the source. |
| Thin-client default with the widened nostr registry | A NIP-01 probe (handshake, Trystero-range subscription, and a signed kind-25081 publish) tested 68 public relays; 27 answered in both directions and join relay.nostr.net, whose temporary IP block the patched `rejected:` rejection retires gracefully, for the 28 parallel signaling relays in the default registry. Headless Chromium confirmed the deployed page races them quietly and fails over to the controlled error when no host is reachable. |

The ESP fixture exercises the wire and an independent Noise implementation in software. A physical ESP32-C6 also completed a Noise handshake and exchanged chat input and output over NATS and STOMP. For physical acceptance on additional carriers, set `TTY_TEST_ESP=1` and supply the authorized node's raw key and configured routes. For a protected chat, put its password in a private file and set `TTY_ESP_PASSWORD_FILE` to the path. Real CGNAT, network roaming, and production broker qualification remain to be verified.
