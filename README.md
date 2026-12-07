# Orbit Growth WhatsApp Bot

Standalone WhatsApp customer-support bot for Orbit Growth. This repository is intentionally separate from `LEE-TECHBOT-MD`; the Lee Tech bot does not contain Orbit Growth customer auto-replies or order lookup behavior.

## Features

- Prefixless customer conversations in private WhatsApp chat: greetings, FAQs, delivery, payment, refunds, cancellation, pricing, security, and support guidance.
- Customers can ask `What can you do?`, `show all features`, `customer options`, or `available services` to receive the complete customer-safe feature menu without seeing owner controls.
- Order questions recognize delivered, not delivered, not received, cancelled, failed, completed, fulfilled, filled, delayed, tracking, and still-processing wording; replies explain the relevant next step and request an order ID for private verification.
- Customer replies show a short WhatsApp typing presence before delivery, then switch to paused; identical responses are suppressed for 30 seconds per active session to reduce spam without affecting a fresh reconnect.
- Customer order lookups use a bounded provider queue (two concurrent requests by default). Adjust `ORBIT_GROWTH_MAX_CONCURRENT_LOOKUPS` from 1 to 10 when the Orbit Growth API capacity allows it; natural phrases such as `Order OG-123 was canceled` send only `OG-123` to the private lookup API.
- Complex or unclassified customer questions are preserved with a support reference, forwarded to the owner chat for follow-up, and acknowledged with the customer's actual message instead of a repeated generic fallback.
- Order lookup by order ID and all-order lookup by checkout email through the Orbit Growth API.
- Price questions such as `What is the price for Instagram followers?` use the verified service catalog API when configured, filter results to the requested service, and never invent a price; if the catalog is unavailable, the bot sends the live catalog link instead.
- Owner-only support-ticket replies.
- Owner-only scheduled advertising to all or selected participating groups, including image adverts and captions.
- Shared outbound pacing, rate caps, retry backoff, and duplicate suppression for adverts and channel forwarding.
- Automatically follows and reacts to the Orbit Growth WhatsApp channel and includes the channel link in customer support replies.
- Persistent Baileys auth session under `AUTH_DIR` (default `./session`) and persistent support/runtime settings under `DATA_DIR` (default `./data` when not hosted, or `<AUTH_DIR>/data` on hosted deployments). Use a persistent host volume or durable storage on ephemeral hosts.
- Hosted `/health` and `/pairing` endpoints. The server binds the provider-assigned `PORT` (or `SERVER_PORT` on panel hosts) before WhatsApp authentication starts, so slow pairing or session recovery does not cause a deployment health timeout.
- The `/pairing` page is a responsive control center with a dashboard, connected-state banner, QR and phone-code pairing, feature menu, live health state, and settings. The selected pairing method is stored in `.pairing-settings.json` inside `AUTH_DIR`.
- The WhatsApp control menu is available with `menu`, `help`, or `start` (and their configured-prefix forms). It organizes customer support, order lookup, adverts, channel automation, pairing, health, settings, and deployment status.
- Customer order and support instructions are always shown prefixless (`order`, `orders`, and natural-language questions). The configured command prefix is reserved for owner-only controls and is shown only in the owner DM menu/help.
- Owner advertising controls use the configured prefix, for example `.advert ...`; advertising remains owner-only. Customer order and support conversations remain prefixless.
- Owner-only `settings` shows persistent runtime configuration; `settings menu premium`, `settings menu minimal`, and `settings menu terminal` change the saved menu style in `.bot-settings.json`. Owner-only `update` automatically downloads the latest GitHub `main` archive, preserves `.env`, auth/session, data, and settings, installs dependencies, confirms completion, and restarts through the hosting supervisor.
- The owner receives a clear restart status message after a successful WhatsApp open event showing `ONLINE`, `CONNECTED`, `READY AND RESPONDING`, the configured owner number, and the active command prefix. A reconnecting message is sent only after an already-connected session drops. Saved credentials, pairing preferences, Orbit Growth support state, adverts, channel state, runtime data, and bot settings are preserved across ordinary restarts, session rotation, and automatic GitHub updates.
- Transient WhatsApp stream/ack failures, including Baileys status `500` `Stream Errored (ack)`, are retried with the existing saved session. Credentials are archived and fresh pairing is required only for confirmed logout, device mismatch, or a genuine invalid-session error.
- `/health` reports `uptimeSeconds`, `connectedSeconds`, `sessionHealthy`, `processStartedAt`, `connectedAt`, `lastDisconnectedAt`, `lastDisconnectStatus`, `lastDisconnectError`, `lastSessionPingAt`, and `reconnectAttempts`, so an operator can verify extended uptime rather than relying on a single `connected` snapshot. A silent session liveness ping runs every 30 seconds by default (`ORBIT_SESSION_PING_MS`) with a 10-second timeout (`ORBIT_SESSION_PING_TIMEOUT_MS`). The connected transport is proactively refreshed every six hours by default (`WA_MAX_SOCKET_AGE_MS`) without deleting saved credentials, so an idle bot can continue operating for weeks or months. A failed probe routes the closed WebSocket through the normal saved-session reconnect path without sending a chat message or requiring re-pairing.

## Configuration

```env
ORBIT_GROWTH_API_URL=https://orbitgrowth.leetec.online
ORBIT_GROWTH_API_KEY=your_api_key
ORBIT_GROWTH_SERVICES_PATH=/api/integrations/whatsapp/v1/services
OWNER_NUMBER=2547XXXXXXXX
AUTH_DIR=./session
DATA_DIR=./data
PORT=8000
PAIRING_MODE=qr
COMMAND_PREFIX=.
```

`OWNER_NUMBER` is an optional owner override. If it is omitted, owner controls and restart notifications automatically use the authenticated linked WhatsApp device identity. The linked account’s own messages are also recognized as owner messages. Start with `npm install` and `npm start`. On a hosted deployment, open `/pairing` on the public app URL and choose QR or phone-code pairing; use `/health` for provider checks. Set `PAIRING_MODE=code` to choose phone-code mode on the first run. After a choice is made in the control center, that pairing preference is restored from persistent storage. Orbit Growth resolves the live WhatsApp Web client revision by default (`WA_WEB_VERSION=auto`) so a stale bundled revision cannot prevent QR or phone-code pairing before the first link. The phone-code endpoint waits for the registration-ready handshake rather than the post-pairing `open` event. The bot never deletes a valid saved session during an ordinary restart.

Application logs use `LOG_LEVEL=info` by default and include concise startup, QR-ready, connected, reconnect, logout, pairing-code, and failure events. Baileys protocol logs default to `BAILEYS_LOG_LEVEL=silent`, matching the stable host setup used by the reference bot; this prevents ephemeral protocol payloads from flooding host logs. Set `BAILEYS_LOG_LEVEL=info` or `debug` only temporarily when diagnosing a provider issue. WhatsApp reconnects use exponential backoff up to two minutes and repeated reconnect notices are rate-limited. Pairing QR data and phone pairing codes are never written to logs.

`COMMAND_PREFIX` controls owner command prefixes and accepts any text, for example `.`, `!`, `!!`, or `orbit:`. Set `COMMAND_PREFIX=none` (or use the legacy `PREFIX` variable) to disable the command prefix; then use `advert ...` and `orbit ...` directly. Customer order and FAQ phrases remain prefixless in private chats. `COMMAND_PREFIX` takes precedence over `PREFIX` when both are set.

For Heroku or another ephemeral host, configure a persistent volume or durable auth store if the platform supports one. If a panel injects an unwritable `/app/auth`, Orbit Growth automatically falls back to a project-local `auth` directory so the process can still boot and expose pairing; that fallback is not durable across replacement containers, so use a volume for production persistence.

The customer chat does not require a prefix. Examples:

- `Hi`
- `Where is my order?`
- `OG-12345`
- `order OG-12345`
- `all orders`
- `How do M-Pesa payments work?`

Use `.advert help` for advertising controls. Configure adverts from the owner account; adverts are OFF until explicitly configured and enabled. The minimum advert interval is 10 minutes.

Useful WhatsApp commands include:

- `menu` — show the organized feature menu.
- `settings` — show persistent bot settings (owner only).
- `settings menu minimal` — save a compact menu style (owner only).
- `update` — download and install the latest GitHub `main` code, then restart automatically (owner only).

Advert configuration is saved atomically in `advertisements.json`, including selected group JIDs, ON/OFF state, interval, next delivery time, sent count, channel selections, and per-group channel-delivery keys. A restart does not reset selected groups. Channel forwarding is controlled separately with `.advert channel on`, `.advert channel add <channel JID>`, `.advert channel remove <channel JID|all>`, `.advert channel all`, and `.advert channel status`; every new selected-channel post is forwarded once to each advert group that is currently ON. Pausing a group pauses both scheduled adverts and channel forwarding for that group. If WhatsApp logs the account out, the bot archives only the invalid auth credentials and preserves the advert configuration and media for the next pairing.

Outbound safety can be tuned with `OUTBOUND_MIN_DELAY_MS`, `OUTBOUND_MAX_PER_WINDOW`, `OUTBOUND_RATE_WINDOW_MS`, `OUTBOUND_MAX_RETRIES`, and `OUTBOUND_RETRY_BACKOFF_MS`. These controls reduce spam and rate-limit risk but cannot guarantee immunity from WhatsApp enforcement.

## Tests

```bash
npm test
npm run check
```
