// Spec sheets, read-only, from the ProshopSpeccy app (its own Supabase
// project). Same reads as the ProShop glasses app (ProShopAppV1C g2/src/api.ts
// and spec.ts): search_customers -> the primary fit -> its current revision's
// snapshot of named fields. The publishable key is the one Speccy's own web
// page ships; it can read sheets but not change them.
export const SPECCY = {
  url: "https://bkvijjqhyiyfkuavmerh.supabase.co",
  key: "sb_publishable_Vba54XSri6vewRcBO8qDXQ_uinwbMOy",
};

async function speccy(config, path, body, fetchFn) {
  const { url, key } = { ...SPECCY, ...(config.speccy || {}) };
  const res = await fetchFn(`${url}/rest/v1/${path}`, {
    method: body ? "POST" : "GET",
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`Spec sheets said ${res.status}`);
  return res.json();
}

/** Names to try in order: the whole name, then the last word, then the first. */
export function nameQueries(name) {
  const words = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const out = [words.join(" ")];
  if (words.length > 1) out.push(words.at(-1), words[0]);
  return [...new Set(out)];
}

// Sheets saved before each span type had its own fields kept every span in the
// cut-to-cut fields (same as upgradeSnapshot in ProshopSpeccy).
export function upgradeSnapshot(s) {
  const type = s.span_type;
  if (s.middle_full_span !== undefined || (type !== "full_span" && type !== "cut_to_outer")) return s;
  const out = { ...s };
  for (const f of ["middle", "ring"]) {
    out[`${f}_${type}`] = out[`${f}_cut_to_cut`] ?? null;
    out[`${f}_cut_to_cut`] = null;
  }
  return out;
}

const val = (s, k) => {
  const v = s[k];
  if (v == null) return "";
  return typeof v === "string" ? v.trim() : String(v.entered ?? "").trim();
};
const dir = (s, k) => (s[k] && typeof s[k] === "object" ? s[k].dir || "" : "");

function pitch(s, part) {
  const fr = val(s, `${part}_fr_pitch`);
  const lat = val(s, `${part}_lateral_pitch`);
  const bits = [];
  if (fr) bits.push(`${fr} ${dir(s, `${part}_fr_pitch`) === "reverse" ? "rev" : "fwd"}`);
  { const d = dir(s, `${part}_lateral_pitch`); if (lat) bits.push(`${lat} lat${d && d !== "none" ? ` ${d}` : ""}`); }
  return bits.join(", ");
}

const SPAN = { full_span: "full", cut_to_cut: "cut to cut", cut_to_outer: "cut to outer" };
const HAND = { right: "right-handed", left: "left-handed" };
const GRIP = { fingertip: "fingertip", conventional: "conventional", no_thumb: "no thumb", thumb_in: "" };

/** One spoken line: "Joe Sutton, right-handed fingertip. Span ... Thumb ...". */
export function specSummary(sheet) {
  const s = sheet.snapshot;
  const parts = [];
  const head = [HAND[val(s, "hand")], GRIP[val(s, "thumb_mode")], val(s, "play_style") === "two_handed" ? "two-handed" : ""].filter(Boolean).join(" ");
  parts.push(`${sheet.name}${head ? `, ${head}` : ""}${sheet.saved ? ` (saved ${sheet.saved})` : ""}`);
  const spans = Object.keys(SPAN).filter((m) => val(s, `middle_${m}`) || val(s, `ring_${m}`))
    .map((m) => `${SPAN[m]} M ${val(s, `middle_${m}`) || "-"}, R ${val(s, `ring_${m}`) || "-"}`);
  if (spans.length) parts.push(`Span ${spans.join("; ")}`);
  for (const [f, F] of [["middle", "Middle"], ["ring", "Ring"]]) {
    const bits = [];
    const grip = val(s, "finger_grips") === "grips" ? val(s, `${f}_grip_size`) : "";
    if (grip) bits.push(`grip ${grip}`);
    if (val(s, `${f}_hole`)) bits.push(`hole ${val(s, `${f}_hole`)}`);
    const p = pitch(s, f);
    if (p) bits.push(`pitch ${p}`);
    if (bits.length) parts.push(`${F} ${bits.join(", ")}`);
  }
  if (val(s, "thumb_mode") !== "no_thumb") {
    const bits = [];
    if (val(s, "thumb_hole")) bits.push(`hole ${val(s, "thumb_hole")}`);
    if (val(s, "thumb_od")) bits.push(`slug ${val(s, "thumb_od")}`);
    const p = pitch(s, "thumb");
    if (p) bits.push(`pitch ${p}`);
    if (val(s, "thumb_insert_type")) bits.push(val(s, "thumb_insert_type"));
    if (bits.length) parts.push(`Thumb ${bits.join(", ")}`);
  }
  if (val(s, "bridge")) parts.push(`Bridge ${val(s, "bridge")}`);
  return `${parts.join(". ")}.`;
}

/** The bowler's current sheet as one line, or a question when the name is ambiguous. */
export async function lookupSpec(config, name, fetchFn = fetch) {
  if (!String(name || "").trim()) throw new Error("Whose spec sheet? Give a bowler's name.");
  let found = [];
  for (const q of nameQueries(name)) {
    found = await speccy(config, "rpc/search_customers", { p_query: q, p_limit: 20, p_offset: 0, p_sort: "last_name" }, fetchFn);
    if (found.length) break;
  }
  if (!found.length) return `No bowler named ${name} in the spec sheets.`;
  const exact = found.filter((b) => b.name.toLowerCase() === String(name).trim().toLowerCase());
  const pool = exact.length ? exact : found;
  const withSpecs = pool.filter((b) => b.has_specs !== false);
  const pick = withSpecs.length === 1 ? withSpecs[0] : pool.length === 1 ? pool[0] : null;
  if (!pick) {
    const names = (withSpecs.length ? withSpecs : pool).slice(0, 5).map((b) => b.name);
    return `Which one: ${names.join(", ")}${pool.length > 5 ? ", or someone else" : ""}?`;
  }
  const fits = await speccy(config, `fits?select=current_revision_id&customer_id=eq.${encodeURIComponent(pick.id)}&is_primary=eq.true&limit=1`, null, fetchFn);
  const rev = fits[0]?.current_revision_id;
  if (!rev) return `${pick.name} has no digital spec sheet yet.`;
  const rows = await speccy(config, `fit_revisions?select=snapshot,created_at&id=eq.${encodeURIComponent(rev)}&limit=1`, null, fetchFn);
  if (!rows[0]) return `${pick.name} has no digital spec sheet yet.`;
  return specSummary({ name: pick.name, snapshot: upgradeSnapshot(rows[0].snapshot || {}), saved: String(rows[0].created_at || "").slice(0, 10) });
}
