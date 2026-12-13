# Control Room on Telegram · D-114 and D-115

**[CODE ONLY]** Run this procedure on cloud-brain only after release approval. Use the installed service account. The phone needs Telegram and a browser inside Knox. Only the server runs Tailscale. The downloaded report works without connectivity.

## 1. Keep the private listener private

Use the existing [Control Room unit](../ops/local/control-room.service.in) and [v2 bridge configuration](TELEGRAM_OPS_OS_V2_CUTOVER.md). The examples assume user units named `control-room.service` and `df-telegram-bridge.service` on cloud-brain. Keep exactly one poller. If the poller runs elsewhere, edit and restart it only on its own host. Preserve its private Control Room connection.

| Interface | Destination | Exposure |
|---|---|---|
| Control Room | `127.0.0.1:44110` | Private loopback or existing restricted tailnet access only |
| Mini App | `127.0.0.1:44112` | Dedicated allowlist listener for Funnel |
| Public HTTPS | `https://<MagicDNS-name>:8443/miniapp/` | Only the shell, its local assets and authenticated GET snapshot |

Never forward 44110, the action listener, a filesystem or a catch-all proxy to Funnel. The new port has its own handler with no fallback to the private router. It serves exactly `/miniapp/`, `/miniapp/telegram-web-app.js`, `/miniapp/client.mjs`, `/miniapp/dashboard.mjs`, `/miniapp/dashboard.css` and `/api/miniapp/snapshot`. Unknown paths return 404. Only GET is supported.

Check the existing listeners and HTTPS mappings privately before changing anything. Reserve a **previously unused** HTTPS port 8443. [Funnel makes the entire port public](https://tailscale.com/docs/features/tailscale-funnel). Never reuse a port with private Serve routes. Enable MagicDNS, HTTPS certificates and the `funnel` node attribute for the approved server in tailnet policy. Do not broaden member access.

```sh
systemctl --user is-active control-room.service
tailscale serve status
tailscale funnel status
ss -ltn 'sport = :44112'
```

## 2. Install the approved revision

In a fresh release directory install the lockfile dependencies with `npm ci --omit=dev --ignore-scripts`. Use Node 22.18 or newer. The Telegram SDK is served from the pinned local package. No CDN or build step is needed. Preserve the existing Board observer, state directory, fleet and port configuration. Point the unit at the approved release before restarting.

Edit `~/.config/darkfactory/control-room.env` privately, mode 0600. Set `DF_CONTROL_ROOM_MINIAPP_PORT=44112`, the same `TELEGRAM_BOT_TOKEN` and decimal `TELEGRAM_OWNER_USER_ID` as the dedicated v2 bot, and the same comma-separated `TELEGRAM_OPS_PROJECTS` allowlist. For standalone worker receipts, set the optional absolute `TELEGRAM_OPS_RUNS_FILE` on both services. The default project is `darkfactory`. Keep time synchronized. Do not put credentials in command lines, URLs, JS, logs or the repository. Do not enable writes for this feature.

```sh
systemctl --user daemon-reload
systemctl --user restart control-room.service
systemctl --user is-active control-room.service
curl -fsS -o /dev/null http://127.0.0.1:44110/api/snapshot
check_mobile() {
  for path in /miniapp/ /miniapp/telegram-web-app.js /miniapp/dashboard.css /miniapp/client.mjs /miniapp/dashboard.mjs; do
    test "$(curl -sS -o /dev/null -w '%{http_code}' "$1$path")" = 200 || return 1
  done
  test "$(curl -sS -o /dev/null -w '%{http_code}' "$1/api/miniapp/snapshot")" = 403 || return 1
  test "$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$1/api/miniapp/snapshot")" = 405 || return 1
  for path in / /api/snapshot /api/telegram/receipts /api/action /api/events /miniapp/unknown; do
    test "$(curl --max-time 5 -sS -o /dev/null -w '%{http_code}' "$1$path")" = 404 || return 1
  done
}
check_mobile http://127.0.0.1:44112
```

Stop on any failed check. If access uses a custom HTTPS origin, dedicate that origin to the same 44112 listener, preserve the request path and Authorization header, disable caching and header logging, and skip Funnel.

## 3. Publish the restricted port and connect Telegram

Run the [Funnel CLI](https://tailscale.com/docs/reference/tailscale-cli/funnel) only after the local checks pass. Use the actual advertised hostname. Keep the trailing slash.

```sh
sudo tailscale funnel --bg --https=8443 http://127.0.0.1:44112
tailscale funnel status
dns_name=$(tailscale status --json | node -pe "JSON.parse(require('node:fs').readFileSync(0)).Self.DNSName.replace(/\\.$/, '')")
origin="https://$dns_name:8443"
check_mobile "$origin"
```

Repeat the public checks from outside the tailnet. In BotFather select the dedicated bot, then **Bot Settings → Configure Mini App → Enable Mini App**. Set its Main Mini App URL to the literal value of `$origin/miniapp/`. Enter the same expanded HTTPS URL as `TELEGRAM_OPS_MINIAPP_URL` in the bridge's private `telegram-bot.env`. No credentials, query or fragment. Remove the old Serve button and quiet hours setting. Keep `DF_CONTROL_ROOM_URL` on the private listener. Optional `TELEGRAM_OPS_RUNS_FILE` points to the private final worker receipts.

[Inline web_app buttons](https://core.telegram.org/bots/api#inlinekeyboardbutton) are private-chat only. The forum transport converts the configured WebApp button to the [Main Mini App link](https://core.telegram.org/bots/webapps#main-mini-apps) for the verified bot, `https://t.me/<bot_username>?startapp`. This link depends on BotFather matching the configured URL. Opening the raw HTTPS page in a browser cannot authenticate a user.

```sh
TELEGRAM_ENV_FILE="$HOME/.config/darkfactory/telegram-bot.env" TELEGRAM_OPS_VERSION=2 node ops/telegram-bridge/index.mjs --check-config
systemctl --user restart df-telegram-bridge.service
systemctl --user is-active df-telegram-bridge.service
```

## 4. Smoke and rollback

- [ ] On Knox with no VPN, open **📱 Control Room** from the pinned #Cockpit post. Check host health, active tasks, Board queue, quota, incidents and recent releases against private telemetry. Refresh once and verify the timestamp.
- [ ] Open without Telegram or from another account. No snapshot is visible. The server validates [signed initData](https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app) from `Authorization: tma …`, using both HMAC steps and strict numeric owner identity. Signed launch data is replayable for up to 300 seconds. Never log or forward it. Refresh after 301 seconds must clear the view and require reopening.
- [ ] Tap **📄 HTML-срез**. Verify a single `control-room-snapshot.html` in #Cockpit. Immediate `/html` must produce no duplicate. After a minute the owner can request another fresh file. Non-owner requests have no effect. Keep forum membership restricted. Every member who can read the topic can download the file.
- [ ] Save inside Knox, enable airplane mode and open the file in an approved HTML viewer. Expand and collapse all sections. No scripts, external URLs or network are required. Knox policy must allow local HTML viewing. Sending and downloading require connectivity.
- [ ] Check #Shipped at night and both detail toggles. Confirm one short commit in the proof, correct publication status and no approval toast. Test D-115 with synthetic inputs only, including zero posts for delegated technical trivia and 04:59 / 05:00 boundaries for timed choices.
- [ ] If any public check fails, immediately run `sudo tailscale funnel --https=8443 off` and verify `tailscale funnel status`. Never reset shared Serve mappings. Disable the Main Mini App in BotFather, remove `TELEGRAM_OPS_MINIAPP_URL` and restart the bridge. Remove `DF_CONTROL_ROOM_MINIAPP_PORT` and dedicated Mini App credentials from Control Room, restart it and recheck 44110. The offline button works independently. Preserve the receipt databases and the single consumer lock.
