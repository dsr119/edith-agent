// Settings live in ~/.edith/config.json on the Mac (never in this repo, since
// it holds passwords). EDITH_CONFIG points somewhere else, and EDITH_HOME
// moves the whole folder (the tests use a temporary one).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function edithHome(env = process.env) {
  return env.EDITH_HOME || join(homedir(), ".edith");
}

const DEFAULTS = {
  proshop: {
    url: "https://ngghyuvykqqklztvvmld.supabase.co/functions/v1/alexa-work-order",
    secret: "",
    location: "Valley",
  },
  d1: { accountId: "", databaseId: "", apiToken: "" },
  ntfy: { server: "https://ntfy.sh", topic: "" },
  // Speech to text for the glasses app's hold-to-talk, on the Mac itself:
  // brew install whisper-cpp, and a model in ~/.edith/models (docs/mac-setup.md).
  // serverUrl: the warm whisper-server (tools/com.edith.whisper.plist) keeps the model
  // loaded, so hearing takes a quarter second instead of a reload each time. Only
  // 127.0.0.1 / localhost is used (audio never leaves the Mac); empty = always whisper-cli.
  whisper: { bin: "/opt/homebrew/bin/whisper-cli", model: "", timeoutMs: 15000, serverUrl: "http://127.0.0.1:8791", serverTimeoutMs: 5000 },
  // The Mac's voice for the glasses app (POST /app/speak), played on the iPhone.
  // voice: a name from `say -v '?'` (empty = the Mac's default); rate: words a minute (0 = default).
  speak: { bin: "/usr/bin/say", voice: "", rate: 0, timeoutMs: 15000 },
  // Alerts pass through ntfy.sh. With details off they only say something important
  // came in; names and what was said stay on the Mac until Doug asks.
  alerts: { details: false },
  // Email (src/mail.mjs). Accounts are added with `edith mail add`, never by hand.
  // apiKey: an Anthropic key; left empty, ANTHROPIC_API_KEY is used.
  mail: { accounts: [], apiKey: "", model: "claude-haiku-5-5", quiet: ["22:00", "07:00"] },
  // The glasses' Texts app: which model writes reply ideas; empty = mail.model. Opus ("claude-opus-5-6") sounded a bit more like Doug at ~1.4 cents a time; Doug chose Haiku.
  texts: { replyModel: "" },
  // New texts and email can add to-dos (tagged from-text / from-email; src/auto-todo.mjs). false turns either off.
  todos: { fromTexts: true, fromEmail: true },
  // API credits on the glasses hub. adminKey: an Admin API key (sk-ant-admin…)
  // from the Claude Console, read-only use here. topUpAmount / topUpDate: the
  // last time credits were bought (dollars, YYYY-MM-DD); left = that minus
  // what's been spent since.
  anthropic: { adminKey: "", topUpAmount: 0, topUpDate: "" },
  // Work Tickets (src/work.mjs): a mailbox only for forwarded IU19 helpdesk
  // email, read-only over IMAP. address / host / password are set by
  // `edith work connect <address>`, never by hand, and it must not be one of
  // mail.accounts (those go to an AI model). me / myName: Doug at IU19, to tell
  // his forwards and his own changes. summaryTo: where the summary email goes
  // (an @iu19.org address only). days: how far back to read.
  work: { address: "", host: "", password: "", me: "dsmith@iu19.org", myName: "Doug Smith", helpdesk: "helpdesk@iu19.org",
    summaryTo: "dsmith@iu19.org", days: 30 },
  // Hub weather when the phone doesn't share where it is.
  weather: { lat: null, lon: null },
  bridge: {
    port: 8790,
    host: "0.0.0.0",
    gatewayUrl: "http://127.0.0.1:18789/v1/chat/completions",
    gatewayToken: "",
    glassesToken: "",
    deadlineMs: 22000,
    giveUpMs: 150000, // after this a stuck answer becomes an alert that says so
    maxChars: 400,
    // Shop requests go straight to the shop's EDITH function, skipping OpenClaw's
    // two model calls (src/shop-route.mjs decides). false sends everything to OpenClaw.
    shopFastPath: true,
  },
};

export function loadConfig(env = process.env) {
  const path = env.EDITH_CONFIG || join(edithHome(env), "config.json");
  let file = {};
  try {
    file = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw new Error(`Can't read ${path}: ${err.message}`);
  }
  const config = {};
  for (const [section, defaults] of Object.entries(DEFAULTS)) {
    config[section] = { ...defaults, ...(file[section] || {}) };
  }
  config.home = edithHome(env);
  config.path = path;
  return config;
}

export const d1Ready = (config) => Boolean(config.d1.accountId && config.d1.databaseId && config.d1.apiToken);
