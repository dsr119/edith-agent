# Mac mini setup: EDITH on your glasses

About one evening. Do the steps in order; each ends with a check. If a check
fails, stop and send Claude the output.

Already done from the cloud: the `edith` D1 database with its `todos` and
`audit_log` tables (database id `59be7d15-a278-4b60-8694-ff7f39800945`), and
everything in this repo, tested.

## Before you start (5 minutes)

1. **Keep the Mac awake.** System Settings → Energy → turn on "Prevent automatic sleeping when the display is off". Also turn on "Start up automatically after a power failure".
2. **Sign in to Messages** with your Apple ID (for texting people later).
3. **Optional, recommended:** install the Claude desktop app, sign in, and turn on Settings → Claude Code → Remote Control with a folder `~/edith-agent`. Then Claude can run the rest of this list for you while you watch and approve.

## 1. Tools

Open Terminal and run:

```bash
xcode-select --install          # git; skip if it says already installed
```

Install Node 22 or newer from [nodejs.org](https://nodejs.org) (the macOS installer). Check:

```bash
node -v   # v22 or higher
```

## 2. Tailscale (private link from your iPhone to the Mac)

1. Install Tailscale on the Mac (Mac App Store) and on your iPhone (App Store). Sign in to both with the **same** account.
2. On the Mac, note its Tailscale IP: click the Tailscale menu-bar icon (it starts with `100.`).
3. Check: on your iPhone, with Tailscale on, the Mac shows as connected in the Tailscale app.

## 3. This repo

```bash
cd ~
git clone https://github.com/dsr119/edith-agent.git
cd edith-agent
npm test        # check: "fail 0"
npm link        # makes the `edith` command
edith help      # check: lists shop, todo, notify, log, check
```

## 4. Passwords and keys (~/.edith/config.json)

```bash
mkdir -p ~/.edith && cp config.example.json ~/.edith/config.json && chmod 600 ~/.edith/config.json
open -e ~/.edith/config.json
```

Fill in:

| Setting | Where it comes from |
|---|---|
| `proshop.secret` | Supabase dashboard → ProShop project → Edge Functions → Secrets → `ALEXA_SHARED_SECRET` (the same password the EDITH glasses app uses) |
| `d1.accountId` | Cloudflare dashboard → Workers & Pages → Account ID (right side) |
| `d1.apiToken` | Cloudflare → My Profile → API Tokens → Create Token → Custom: Account / D1 / Edit |
| `ntfy.topic` | Run `echo edith-$(openssl rand -hex 12)` and paste the result |
| `bridge.host` | The Mac's Tailscale IP from step 2 |
| `bridge.glassesToken` | Run `openssl rand -hex 24` and paste it (this goes into the Even app later) |
| `bridge.gatewayToken` | Run `openssl rand -hex 24` and paste it (OpenClaw uses the same one in step 6) |

Check:

```bash
edith check     # ProShop password: set, ntfy topic: set, D1: ok (0 to-dos, 0 log rows)
edith todo add "Test from the Mac"
edith todo list # shows #1 Test from the Mac
edith todo delete 1
```

## 5. ntfy on the iPhone

1. Install **ntfy** from the App Store. Allow notifications.
2. Tap +, enter your topic from step 4, Subscribe.
3. On the Mac: `edith notify "Hello from EDITH"`. Check: it pops up on the iPhone.
4. Even app → Settings → Notifications → Glasses → on. Under Mobile apps, allow **ntfy** (it appears after its first notification).
5. Check: `edith notify "Hello glasses"` shows on the G2.

## 6. OpenClaw

Install and run the setup wizard (from [docs.openclaw.ai/install](https://docs.openclaw.ai/install)):

```bash
curl -fsSL https://openclaw.ai/install.sh | bash
```

In the wizard:

- Model provider: **Anthropic**, API key from console.anthropic.com (type it yourself; never paste it in chat).
- Model: **Claude Haiku 5.5** (`claude-haiku-5-5`).
- Install the background service when asked (`--install-daemon`).

Then edit OpenClaw's config (`~/.openclaw/openclaw.json`) so the gateway stays on this Mac only and has its chat endpoint on:

```json5
{
  gateway: {
    bind: "loopback",
    port: 18789,
    auth: { mode: "token", token: "<bridge.gatewayToken from step 4>" },
    http: { endpoints: { chatCompletions: { enabled: true } } },
  },
}
```

Restart OpenClaw. Check:

```bash
curl -s http://127.0.0.1:18789/v1/chat/completions \
  -H "Authorization: Bearer <gatewayToken>" -H "Content-Type: application/json" \
  -d '{"model":"openclaw","messages":[{"role":"user","content":"Say hi in five words"}]}'
```

## 7. Skills

```bash
mkdir -p ~/.openclaw/workspace/skills
ln -s ~/edith-agent/skills/* ~/.openclaw/workspace/skills/
```

Restart OpenClaw. Check by typing to OpenClaw (its chat or `openclaw` CLI):
"what's on today at the shop?" and "add buy thumb tape to my list". Then
`edith log` shows both.

## 8. The bridge

Try it by hand first:

```bash
cd ~/edith-agent && npm run bridge     # leave running
# second Terminal window:
cd ~/edith-agent && npm run glasses-test -- --url http://<tailscale ip>:8790/ "what's on today at the shop"
```

Check: `OK: fits the glasses.` Stop the bridge (Ctrl-C), then make it start by itself:

```bash
sed "s#__NODE__#$(which node)#; s#__REPO__#$HOME/edith-agent#; s#__HOME__#$HOME#" \
  bridge/com.edith.bridge.plist > ~/Library/LaunchAgents/com.edith.bridge.plist
launchctl load ~/Library/LaunchAgents/com.edith.bridge.plist
curl -s http://<tailscale ip>:8790/health    # {"ok":true}
```

## 9. The glasses

1. iPhone: Tailscale on.
2. Even app → Settings → Even AI → Agent Configuration:
   - Endpoint: `http://<tailscale ip>:8790/`
   - API key: your `bridge.glassesToken`
   - Save & Activate.
3. Say: **"Hey Even, what's on today at the shop?"**
4. Check `edith log` on the Mac: the request, the shop call and the reply are all there.

## If something's off

- Glasses say nothing: is Tailscale on on the iPhone? `curl http://<tailscale ip>:8790/health` from the Mac.
- "On it" for everything: OpenClaw is slow or stuck; look at `~/.edith/bridge.log` and `edith log --errors`.
- Send Claude: "look at the EDITH log for today". Claude can read the D1 log directly.
