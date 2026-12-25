// The glasses mirror: the EDITH glasses app (when its "Mirror the glasses to
// my computer" setting is on) posts a copy of each screen here, and the page
// at /mirror on any computer with Tailscale redraws it live.
//
// Only the newest screen is kept, in this process's memory: never on disk,
// never in the audit log, and forgotten after FORGET_MS without a copy or as
// soon as the app says the mirror is off. Reading it needs the glasses code,
// like everything else under /app/.
import { readFileSync } from "node:fs";

export const FORGET_MS = 10 * 60_000;
const WAIT_MS = 25_000;        // a long poll answers at least this often
const MAX_BOXES = 16;          // the glasses take 12 containers a page
const MAX_IMAGE = 288 * 144;   // grey bytes in one picture

export const MIRROR_PAGE = readFileSync(new URL("./mirror-page.html", import.meta.url), "utf8");

function empty() { return { seq: 0, on: false, at: 0, page: 0, asleep: false, boxes: [], images: {} }; }

let state = empty();
let waiters = [];

const clean = (b) => {
  const n = (v, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);
  const box = {
    id: n(b.id), name: String(b.name ?? "").slice(0, 32), kind: ["text", "list", "image"].includes(b.kind) ? b.kind : "text",
    x: n(b.x), y: n(b.y), w: n(b.w), h: n(b.h),
    border: n(b.border), borderColor: n(b.borderColor), radius: n(b.radius), pad: n(b.pad), capture: n(b.capture),
  };
  if (typeof b.z === "number") box.z = b.z;
  if (box.kind === "text") { box.content = String(b.content ?? "").slice(0, 2000); box.textColor = n(b.textColor, 4); }
  if (box.kind === "list") {
    box.items = (Array.isArray(b.items) ? b.items : []).slice(0, 20).map((s) => String(s).slice(0, 80));
    box.sel = n(b.sel); box.selBorder = n(b.selBorder, 1);
  }
  return box;
};

function bump(now) {
  state.seq++;
  state.at = now;
  const w = waiters; waiters = [];
  for (const fn of w) fn();
}

/** A copy of the screen from the glasses app. `page: -1` means the mirror was switched off. */
export function takeShot(body, now = Date.now()) {
  if (!body || typeof body !== "object") return { status: 400, json: { error: "Send the screen" } };
  if (body.page === -1) {
    const seq = state.seq;
    state = { ...empty(), seq };
    bump(now);
    return { status: 200, json: { ok: true } };
  }
  if (!Array.isArray(body.boxes) || body.boxes.length > MAX_BOXES) return { status: 400, json: { error: "Too many boxes" } };
  const page = Number(body.page) || 0;
  const images = page === state.page ? { ...state.images } : {};
  for (const [id, data] of Object.entries(body.images ?? {})) {
    if (data === null) { delete images[id]; continue; }
    if (typeof data !== "string" || data.length > Math.ceil(MAX_IMAGE / 3) * 4 + 4) return { status: 400, json: { error: "Picture too big" } };
    images[id] = data;
  }
  const boxes = body.boxes.map(clean);
  const ids = new Set(boxes.filter((b) => b.kind === "image").map((b) => String(b.id)));
  for (const id of Object.keys(images)) if (!ids.has(id)) delete images[id];
  state = { ...state, on: true, page, asleep: !!body.asleep, boxes, images };
  bump(now);
  return { status: 200, json: { ok: true } };
}

function view(now) {
  if (state.on && now - state.at > FORGET_MS) { const seq = state.seq; state = { ...empty(), seq }; }
  return { seq: state.seq, on: state.on, ageMs: state.at ? now - state.at : null, page: state.page,
    asleep: state.asleep, boxes: state.boxes, images: state.images };
}

/** The newest screen. With `after`, waits (up to WAIT_MS) until there's a newer one. */
export async function readShot(after, { now = Date.now, waitMs = WAIT_MS } = {}) {
  const since = Number(after);
  if (Number.isFinite(since) && since === state.seq) {
    await new Promise((resolve) => {
      const t = setTimeout(() => { waiters = waiters.filter((w) => w !== done); resolve(); }, waitMs);
      const done = () => { clearTimeout(t); resolve(); };
      waiters.push(done);
    });
  }
  return { status: 200, json: view(now()) };
}

/** For tests. */
export function resetMirror() { state = empty(); for (const fn of waiters) fn(); waiters = []; }
