// Which phone numbers belong to shop customers: the shop's own customer
// list and everyone who booked an appointment, read-only from the shop's
// database with the same publishable key its web app ships. The Texts and
// Alerts screens on the glasses use it to tell shop texts from the rest.
// Kept in memory for an hour; if the shop's database can't be reached, no
// text counts as a shop text (nothing breaks).
import { SHOP_DB } from "./schedule.mjs";

const HOUR = 3600000;
let cached = { at: 0, phones: new Set() };

/** The last ten digits, so "+1 (717) 555-0199" and "717-555-0199" match. */
export const tenDigits = (s) => String(s || "").replace(/\D/g, "").slice(-10);

async function column(config, table, fetchFn) {
  const { url, key } = { ...SHOP_DB, ...(config.shopDb || {}) };
  const res = await fetchFn(`${url}/rest/v1/${table}?select=phone&phone=not.is.null&limit=10000`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`${table} said ${res.status}`);
  return (await res.json()).map((r) => tenDigits(r.phone)).filter((p) => p.length === 10);
}

export async function shopPhones(config, { fetchFn = fetch, now = Date.now() } = {}) {
  if (config.texts?.shopPhones === false) return new Set();
  if (now - cached.at < HOUR) return cached.phones;
  try {
    const lists = await Promise.all(["customer_directory", "appointments"].map((t) => column(config, t, fetchFn)));
    cached = { at: now, phones: new Set(lists.flat()) };
  } catch (err) {
    console.warn(`Shop phone numbers: ${err.message}`);
    cached = { at: now - HOUR + 5 * 60000, phones: cached.phones };   // try again in 5 minutes
  }
  return cached.phones;
}

/** For tests. */
export function forgetShopPhones() { cached = { at: 0, phones: new Set() }; }
