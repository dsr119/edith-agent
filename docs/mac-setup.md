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

Install Node 24 LTS. OpenClaw needs 24.16 or newer (or 26.1+), so Node 22 is not enough.
With Homebrew (no admin password needed if Homebrew is yours):

```bash
brew install node@24 gh
echo 'eval "$(/opt/homebrew/bin/brew shellenv)"' >> ~/.zprofile
echo 'export PATH="/opt/homebrew/opt/node@24/bin:$PATH"' >> ~/.zprofile
```

Open a new Terminal window and check:

```bash
node -v   # v24.16 or higher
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
- Model: the wizard's list may not include Haiku yet (searching "haiku" finds nothing). Keep the default and switch afterwards (below).
- Leave the Anthropic workspace ID blank. Answer **No** to memory embeddings and **Skip for now** to extra skill dependencies.
- Install the background service when asked (`--install-daemon`).
- If the "AI access test" fails, the key usually didn't paste whole (it starts with `sk-ant-api03-`) or the account has no credit. Pick "Fix model/auth setup" and paste it again.

Switch the model to Haiku, which costs a fraction of a cent per question:

```bash
openclaw models set anthropic/claude-haiku-5-5
openclaw models status --plain   # anthropic/claude-haiku-5-5
```

Then set the gateway so it stays on this Mac only and has its chat endpoint on. The easiest way is `openclaw config patch --stdin` with this object (it validates the config), or edit `~/.openclaw/openclaw.json`:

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

Restart OpenClaw (`openclaw gateway restart`). Check:

```bash
curl -s http://127.0.0.1:18789/v1/chat/completions \
  -H "Authorization: Bearer <gatewayToken>" -H "Content-Type: application/json" \
  -d '{"model":"openclaw","messages":[{"role":"user","content":"Say hi in five words"}]}'
```

## 7. Skills

OpenClaw skips symlinked skill folders ("escaped skill path outside its configured root"), so point it at the repo's skills folder instead:

```bash
openclaw config set skills.load.extraDirs '["'"$HOME"'/edith-agent/skills"]' --strict-json
openclaw gateway restart
openclaw skills list | grep edith   # edith-log, edith-notify, edith-shop, edith-todo: ready
```

Then check by typing to OpenClaw (its chat or `openclaw` CLI):
"what's on today at the shop?" and "add buy thumb tape to my list". Then
`edith log` shows both.

## 8. The bridge

Try it by hand first:

```bash
cd ~/edith-agent && npm run bridge     # leave running
# second Terminal window:
cd ~/edith-agent && npm run glasses-test -- --url http://<tailscale ip>:8790/v1/chat/completions "what's on today at the shop"
```

Check: `OK: fits the glasses.` Stop the bridge (Ctrl-C), then make it start by itself:

```bash
sed "s#__NODE__#$(which node)#; s#__REPO__#$HOME/edith-agent#; s#__HOME__#$HOME#" \
  bridge/com.edith.bridge.plist > ~/Library/LaunchAgents/com.edith.bridge.plist
launchctl load ~/Library/LaunchAgents/com.edith.bridge.plist
curl -s http://<tailscale ip>:8790/health    # {"ok":true}
```

The bridge listens only on `bridge.host`, the Mac's Tailscale address (for example `100.125.75.56`), so nothing outside your own Tailscale devices can reach it. After changing `~/.edith/config.json`, restart it with `launchctl kickstart -k gui/$(id -u)/com.edith.bridge`. Every request is written to `~/.edith/bridge.log` as one line (address, method, path, whether the token matched, status), never with the token itself.

Plain `http://` on port 8790 works with the Even app. Tailscale Serve (an `https://….ts.net` address) can't be set up from the command line of the App Store Tailscale app, and isn't needed.

## 9. The glasses

1. iPhone: Tailscale on.
2. Even app → Settings → Even AI → Agent Configuration → Custom agent (needs an Even Hub developer account):
   - Agent name: EDITH
   - URL: `http://<tailscale ip>:8790/v1/chat/completions`
   - Token: your `bridge.glassesToken`. Typing 48 characters by hand is error-prone. A QR code works: `brew install qrencode`, then run
     `node -e 'process.stdout.write(require(process.env.HOME+"/.edith/config.json").bridge.glassesToken)' | qrencode -o ~/.edith/token-qr.png && open ~/.edith/token-qr.png`,
     scan it with the iPhone camera, copy and paste. Delete the picture afterwards.
   - Save. The app verifies by calling `GET /v1/models` and `GET /v1/chat/completions` with the token; the bridge answers both. "Couldn't verify the connection" means a wrong token (`wrong token -> 401` in `~/.edith/bridge.log`) or Tailscale off on the iPhone (nothing in the log).
3. Say: **"Hey Even, what's on today at the shop?"**
4. Check `edith log` on the Mac: the request, the shop call and the reply are all there.

## 10. Extras

**Auto-update from GitHub.** Every 15 minutes the Mac fast-forwards `main`, runs the tests and, only if they pass, restarts the bridge (and OpenClaw when skills changed). It does nothing while the Mac is on another branch or has local edits, and texts your phone through ntfy if an update fails. Log: `~/.edith/update.log`.

```bash
cd ~/edith-agent && git checkout main && git pull
sed "s#__REPO__#$HOME/edith-agent#; s#__HOME__#$HOME#; s#__NODEBIN__#$(dirname $(which node))#" \
  tools/com.edith.update.plist > ~/Library/LaunchAgents/com.edith.update.plist
launchctl load ~/Library/LaunchAgents/com.edith.update.plist
```

**Morning briefing at 7:30.** `edith briefing` reads today's appointments at both shops, adds overdue, due-today and starred to-dos, and sends it to your phone (and the G2, through ntfy). "Hey Even, brief me" gives the same thing on the glasses. Try it without sending: `edith briefing --no-send`.

```bash
sed "s#__NODE__#$(which node)#; s#__REPO__#$HOME/edith-agent#; s#__HOME__#$HOME#" \
  tools/com.edith.briefing.plist > ~/Library/LaunchAgents/com.edith.briefing.plist
launchctl load ~/Library/LaunchAgents/com.edith.briefing.plist
```

**Email.** EDITH reads every inbox you add, read-only: nothing is sent, moved, deleted or marked read. Run `npm install` once in the repo. For each Gmail account, turn on 2-Step Verification, make an app password at https://myaccount.google.com/apppasswords, then in Terminal:

```bash
edith mail add you@gmail.com     # asks for the app password; it isn't shown
```

It tries the login before saving it to `~/.edith/config.json`. Microsoft mail (Outlook, Hotmail, Microsoft 365) doesn't take app passwords this way: forward it to one of the Gmail accounts. Sorting uses Claude Haiku with your Anthropic key: `edith mail key` asks for it, tries it and saves it; the start of each new email is sent to Anthropic for that, and an alert goes to your phone through ntfy for urgent ones. Alerts only say that something important came in; to put the sender and a one-line summary in them, set `"alerts": { "details": true }` in `~/.edith/config.json` (they pass through ntfy.sh). Alerts wait from 22:00 to 7:00 (`mail.quiet`). Then check every 5 minutes:

```bash
sed "s#__NODE__#$(which node)#; s#__REPO__#$HOME/edith-agent#; s#__HOME__#$HOME#" \
  tools/com.edith.mail.plist > ~/Library/LaunchAgents/com.edith.mail.plist
launchctl load ~/Library/LaunchAgents/com.edith.mail.plist
```

**Spec sheets.** `edith spec "Joe Sutton"` reads a bowler's current sheet from ProshopSpeccy (read-only). "Hey Even, pull up Joe Sutton's specs."

**Sending texts.** Sign in to Messages on the Mac with your Apple ID first. `edith text "Mike" "Your ball is ready"` only shows who and what. `--yes` sends it, and only works after you said yes to that exact text through the glasses. The first time, macOS asks whether node may control **Messages** and **Contacts**: click **OK** (or System Settings → Privacy & Security → Automation).

**Reading texts.** One small program, `edith-texts`, gets Full Disk Access and copies the last 30 days of texts and your contact names to `~/.edith/texts.db` every 30 seconds. Nothing else needs that permission. Build it once (building it again means giving the permission again):

```bash
mkdir -p ~/.edith/bin && cd ~/edith-agent
clang -O2 -o ~/.edith/bin/edith-texts native/edith-texts.c -lsqlite3
codesign -f -s - -i com.edith.texts ~/.edith/bin/edith-texts
for job in texts-copy texts-check; do
  sed "s#__NODE__#$(which node)#; s#__REPO__#$HOME/edith-agent#; s#__HOME__#$HOME#g" tools/com.edith.$job.plist > ~/Library/LaunchAgents/com.edith.$job.plist
done
launchctl load ~/Library/LaunchAgents/com.edith.texts-copy.plist
```

System Settings → Privacy & Security → Full Disk Access: turn on **edith-texts** (if it isn't listed, press **+**, then Cmd+Shift+G, and enter `~/.edith/bin/edith-texts`). When `~/.edith/texts.db` appears, `edith texts` works. Then load `com.edith.texts-check.plist` the same way: every minute it looks for new texts, has Claude Haiku pick the important ones, and sends an alert. What you're read, and new texts being checked, go to Anthropic for that.

### Hold-to-talk in the glasses app (speech on the Mac)

The Pro Shop glasses app sends what you say to the bridge, whisper.cpp turns
it into words here, and OpenClaw answers.

```
brew install whisper-cpp
mkdir -p ~/.edith/models
curl -L -o ~/.edith/models/ggml-small.en.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en.bin
```

Then in `~/.edith/config.json` add
`"whisper": { "model": "/Users/dougsmith/.edith/models/ggml-small.en.bin" }`
and restart the bridge.

**Keep the model loaded (faster hearing).** whisper-cli loads the model again for
every recording (up to 3 seconds). whisper.cpp's own server keeps it loaded and
answers in about a quarter second. It listens on 127.0.0.1 only, and the bridge
refuses any address that isn't this Mac, so recordings never leave it:

```
sed "s#__BIN__#$(brew --prefix)/bin/whisper-server#; s#__MODEL__#$HOME/.edith/models/ggml-small.en.bin#; s#__HOME__#$HOME#g" \
  tools/com.edith.whisper.plist > ~/Library/LaunchAgents/com.edith.whisper.plist
launchctl load ~/Library/LaunchAgents/com.edith.whisper.plist
```

The bridge uses it at `http://127.0.0.1:8791` (config `whisper.serverUrl`; set it to
`""` to turn it off) and falls back to whisper-cli whenever it doesn't answer, so
keep `whisper.model` set too.

**Where the seconds go:** `node tools/timing.mjs` reads `~/.edith/bridge.log` and
prints the median and slowest-10% time of each step of a spoken turn (holding,
hearing, confirming, answering, the voice starting). It holds numbers only, never words.

**Shop questions skip OpenClaw.** Appointments, orders, work orders and the like go
straight from the glasses to the shop's EDITH function (one call instead of three),
and OpenClaw is told what happened the next time it's asked something. To send
everything through OpenClaw again, set `"bridge": { "shopFastPath": false }`.

**Try it with the Mac's mic:** `cd ~/edith-agent && npm run mic-test` opens a page in
Safari. Hold the button (or the space bar), talk, let go. Allow the microphone
the first time. Ctrl-C in Terminal stops it.

### The glasses hub: API credits and weather

The hub's home screen shows roughly how much Anthropic API money is left.
Anthropic doesn't offer a "balance" number to apps, so the Mac works it out:
the last top-up minus what's been spent since (Anthropic's spend numbers run
4 to 24 hours behind, so it's close, not exact).

1. In the Claude Console (platform.claude.com), Settings → Admin keys → Create
   admin key. Only an organization admin can; a personal account first needs
   an organization (Settings → Organization). Keep the key on the Mac only.
2. In `~/.edith/config.json` add (type the key yourself):
   `"anthropic": { "adminKey": "sk-ant-admin…", "topUpAmount": 50, "topUpDate": "2026-12-01" }`
   using your last purchase's amount and date (Console → Billing). Update
   both each time you buy credits. With no top-up it shows this month's spend.
3. Weather uses the phone's location. If the phone won't share it, add
   `"weather": { "lat": 41.41, "lon": -75.66 }` with your own spot.
4. Restart the bridge: `launchctl kickstart -k gui/$(id -u)/com.edith.bridge`.

### Places and location reminders

Doug names places and tells EDITH what to do when he gets there or leaves:
"When I get back to main building, email me what I did on tickets", "Next time I
leave Valley, remind me to lock the back door". `edith place` and `edith when`
(skill `edith-places`) set them up; the bridge does the rest, so nothing new is
loaded in launchd. It looks for waiting work every 30 seconds.

How the Mac hears he arrived, either way works and both can be on:

1. **An iPhone Shortcut** (works with the phone locked and EDITH closed). On the
   phone, EDITH settings, Places, copy the place's arrive link. Shortcuts,
   Automation, +, Arrive, pick the spot, Run Immediately, Next, New Blank
   Automation, add "Get Contents of URL", paste the link. Tap Play once: it should
   say "OK. EDITH knows you arrived at ...". Same again with Leave. The link's
   code can only say "arrived" or "left", nothing else; it's not the glasses code.
2. **The glasses app, while it's open**, if "Notice when I arrive and leave" is on
   in its settings: it sends the phone's spot about once a minute. A place needs a
   saved spot for this ("Save where I am now as ..." on the phone).

- Everything is in `~/.edith/places.json` (mode 600): places, whether he's there,
  the newest spot only (no history), the reminders and their unfinished work. Spots
  and link codes never go in a log or the audit log.
- A reminder can remind him, email him his ticket summary, show his to-dos or give
  his briefing. Nothing else: no texts or email to anyone else.
- The ticket summary is built by plain code from his work tickets (`src/work.mjs`)
  and sent to his own work address. Ticket titles, names and notes stay in memory
  while it's sent: never on disk, in the audit log, in an alert or with a model.
  Until work email is connected, it waits and says so.
- While the Mac is off, or waiting at its login screen after a power cut, arrivals
  from the Shortcut are lost (the iPhone doesn't retry).

### Work Tickets (IU19 helpdesk, on the glasses)

The glasses' Work Tickets app reads IU19 helpdesk email that is forwarded to a
mailbox used only for that (a new Gmail with an app password). Forward or
redirect the helpdesk's email to it from your IU19 mailbox.

1. In Terminal on the Mac (it refuses to run for EDITH itself):
   `edith work connect <that address>` and type the app password when asked.
   Not Gmail? Add `--host <its IMAP server>`.
2. Check: `edith work status`, and `edith work today` lists today's ticket work.
3. If your IU19 address or name differs from the defaults, set
   `"work": { "me": "...", "myName": "...", "summaryTo": "..." }` in config.json.
4. Restart the bridge: `launchctl kickstart -k gui/$(id -u)/com.edith.bridge`.

What stays where (promised to IU19): the mailbox is only read (nothing is
marked, moved or deleted), and it is never one of `edith mail`'s accounts,
whose email goes to an AI model. The Mac keeps the mailbox password in
config.json and the ticket numbers you checked off, with times
(`~/.edith/work.json`). Ticket text stays in memory and never goes to EDITH's
AI, ntfy, the log or any cloud service. Passwords written in a ticket show as
•••• (best effort). The summary email only goes to your @iu19.org address.
No replies to tickets from the glasses for now. `edith work disconnect` signs out.

## If something's off

- Glasses say nothing: is Tailscale on on the iPhone? `curl http://<tailscale ip>:8790/health` from the Mac.
- "On it" for everything: OpenClaw is slow or stuck; look at `~/.edith/bridge.log` and `edith log --errors`.
- Send Claude: "look at the EDITH log for today". Claude can read the D1 log directly.
