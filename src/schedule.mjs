// Today's appointments, read-only, straight from the shop's database: the same
// read the glasses app and the day board do. The briefing uses this instead of
// asking the shop's assistant, which sometimes answered for the wrong shop.
// The publishable key is the one the shop's own web app ships.
export const SHOP_DB = {
  url: "https://ngghyuvykqqklztvvmld.supabase.co",
  key: "sb_publishable_X-ZHYha1P8FPVL2rvAk-bA_CdXD8g-g",
};

export async function appointmentsOn(config, day, fetchFn = fetch) {
  const { url, key } = { ...SHOP_DB, ...(config.shopDb || {}) };
  const res = await fetchFn(`${url}/rest/v1/appointments?select=customer_name,service,location,appt_time,completed` +
    `&deleted_at=is.null&appt_date=eq.${day}&order=appt_time.asc.nullslast&limit=200`,
  { headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`the schedule said ${res.status}`);
  return res.json();
}

/** "15:30:00" -> "3:30", "15:00:00" -> "3". */
export function shortTime(t) {
  const m = /^(\d{1,2}):(\d{2})/.exec(t || "");
  return m ? `${Number(m[1]) % 12 || 12}${m[2] === "00" ? "" : `:${m[2]}`}` : "";
}

const said = (a) => [shortTime(a.appt_time), a.customer_name, a.service && `(${a.service})`].filter(Boolean).join(" ");

/** One line per shop; a booking with no shop, or both, gets its own line instead of showing twice. */
export function scheduleLines(appts) {
  const open = appts.filter((a) => !a.completed);
  const at = (place) => open.filter((a) => a.location === place).map(said);
  const lines = ["Valley", "South Side"].map((p) => `${p}: ${at(p).join(", ") || "nothing booked"}.`);
  const either = open.filter((a) => a.location !== "Valley" && a.location !== "South Side").map(said);
  if (either.length) lines.push(`Either shop: ${either.join(", ")}.`);
  return lines;
}
