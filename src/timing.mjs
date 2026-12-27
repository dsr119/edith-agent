// How long each step of a spoken turn takes, as lines in ~/.edith/bridge.log
// (the bridge's stdout), so tools/timing.mjs can say where the seconds go.
// Only numbers and short ids: never anything Doug said.
//
//   timing {"turn":"k3x9","held":2100,"listen":310,"confirm":0,"ask":1900,"speakStart":2300,"total":4800}   from the glasses app
//   stt {"turn":"k3x9","stt_ms":270,"via":"server"}                                                         the bridge's own
//   route {"turn":"k3x9","route":"shop","why":"shop words","ms":1650}
export const TIMING_STEPS = ["held", "listen", "confirm", "ask", "speakStart", "total"];
const TURN = /^[a-z0-9]{1,12}$/;

export const validTurn = (turn) => (typeof turn === "string" && TURN.test(turn) ? turn : undefined);

/** Keeps only the known steps, as whole ms from 0 to 10 minutes; anything else is dropped. */
export function cleanTiming(body) {
  const out = {};
  const turn = validTurn(body?.turn);
  if (turn) out.turn = turn;
  for (const k of TIMING_STEPS) {
    const v = body?.[k];
    if (Number.isInteger(v) && v >= 0 && v <= 600000) out[k] = v;
  }
  return out;
}

const WHY = /^[\w >'-]{0,60}$/;
const VIA = new Set(["server", "cli"]);

/** One line in bridge.log. Strings other than turn, route, via and why are dropped. */
export function bridgeLine(kind, fields, log = console.log) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === undefined || v === null) continue;
    if (k === "turn") { if (validTurn(v)) out.turn = v; continue; }
    if (typeof v === "number" && Number.isFinite(v)) { out[k] = Math.round(v); continue; }
    if (k === "via" && VIA.has(v)) out.via = v;
    else if ((k === "route" || k === "why") && typeof v === "string" && WHY.test(v)) out[k] = v;
  }
  log(`${kind} ${JSON.stringify(out)}`);
  return out;
}
