// What the glasses hub's home screen shows besides the clock:
//
//   credits  API money left. Anthropic has no "balance" endpoint, so this is
//            the last top-up (amount and date, typed into config.json) minus
//            what the organization has spent since, from the Usage and Cost
//            Analytics API. That needs an Admin API key (sk-ant-admin…),
//            made in the Claude Console by an org admin. Anthropic's numbers
//            run 4 to 24 hours behind, so "left" is approximate and says
//            when it was last updated.
//   weather  now, high and low, from Open-Meteo (free, no key), for where
//            the phone is, or config weather.lat / weather.lon.
//   todos    how many are open.
//
// Everything is cached for 15 minutes, so a hub left open doesn't hammer
// either service.
import { appTodos } from "./app-api.mjs";

const CACHE_MS = 15 * 60_000;
const ANALYTICS = "https://api.anthropic.com/v1/organizations/analytics/cost";
const DAY = 86_400_000;
const MAX_SPAN_DAYS = 31;   // the cost API's longest range per request

const cache = new Map();
async function cached(key, fn, now = Date.now()) {
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  const value = await fn();
  cache.set(key, { at: now, value });
  return value;
}
export const clearHubCache = () => cache.clear();

const dollars = (cents) => Math.round(cents) / 100;

/** Spend in US cents per UTC day (YYYY-MM-DD), from `from` up to now. */
export async function dailySpend(config, from, fetchFn = fetch, now = new Date()) {
  const days = {};
  let refreshed = null;
  const end = Date.parse(now.toISOString().slice(0, 10) + "T00:00:00Z") + DAY;   // through the end of today
  for (let start = Date.parse(`${from}T00:00:00Z`); start < end; start += MAX_SPAN_DAYS * DAY) {
    const stop = Math.min(start + MAX_SPAN_DAYS * DAY, end);
    let page = null;
    do {
      const q = new URLSearchParams({
        starting_at: new Date(start).toISOString().replace(".000", ""),
        ending_at: new Date(stop).toISOString().replace(".000", ""),
        time_bucket_width: "1d", order_by: "time", order: "asc", limit: "1000",
      });
      if (page) q.set("page", page);
      const res = await fetchFn(`${ANALYTICS}?${q}`, {
        headers: {
          "x-api-key": config.anthropic.adminKey,
          "anthropic-version": "2026-10-21",
          "anthropic-beta": "analytics-usage-cost-2026-08-24",
        },
        signal: AbortSignal.timeout(15000),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = out?.error?.message || `Anthropic said ${res.status}`;
        throw new Error(res.status === 401 || res.status === 403 ? `Admin key refused: ${msg}` : msg);
      }
      for (const row of out.data || []) {
        const day = String(row.starting_at).slice(0, 10);
        days[day] = (days[day] || 0) + Number(row.cost?.amount || 0);
      }
      if (out.data_refreshed_at && (!refreshed || out.data_refreshed_at > refreshed)) refreshed = out.data_refreshed_at;
      page = out.has_more ? out.next_page : null;
    } while (page);
  }
  return { days, refreshed };
}

/**
 * { ready, left, topUp, since, spentSince, spentMonth, asOf, note }
 * Dollar amounts; left is null without a top-up in the config.
 */
export async function credits(config, fetchFn = fetch, now = new Date()) {
  const a = config.anthropic || {};
  if (!a.adminKey) return { ready: false, note: "Add an Admin API key on the Mac" };
  const monthStart = now.toISOString().slice(0, 8) + "01";
  const since = /^\d{4}-\d{2}-\d{2}$/.test(a.topUpDate || "") ? a.topUpDate : null;
  // The API only goes back a year, and not before 2026.
  const floor = new Date(now.getTime() - 364 * DAY).toISOString().slice(0, 10);
  const from = [since || monthStart, monthStart].sort()[0];
  const start = [from, floor, "2026-01-01"].sort().at(-1);
  return cached(`credits:${start}:${since}:${a.topUpAmount}`, async () => {
    const { days, refreshed } = await dailySpend(config, start, fetchFn, now);
    const sum = (fromDay) => Object.entries(days).filter(([d]) => d >= fromDay).reduce((s, [, c]) => s + c, 0);
    const spentMonth = dollars(sum(monthStart));
    const topUp = Number(a.topUpAmount);
    if (!since || !Number.isFinite(topUp) || topUp <= 0) {
      return { ready: true, left: null, spentMonth, asOf: refreshed, note: "Set the last top-up on the Mac to see what's left" };
    }
    const spentSince = dollars(sum(since));
    return { ready: true, left: Math.round((topUp - spentSince) * 100) / 100, topUp, since, spentSince, spentMonth, asOf: refreshed };
  }, now.getTime());
}

// WMO weather codes, said in a word or two that fits the lens.
const SKY = [
  [[0], "Clear"], [[1], "Mostly clear"], [[2], "Partly cloudy"], [[3], "Cloudy"], [[45, 48], "Fog"],
  [[51, 53, 55, 56, 57], "Drizzle"], [[61, 63, 80, 81], "Rain"], [[65, 82], "Heavy rain"], [[66, 67], "Freezing rain"],
  [[71, 73, 77, 85], "Snow"], [[75, 86], "Heavy snow"], [[95, 96, 99], "Storms"],
];
export const skyWord = (code) => SKY.find(([codes]) => codes.includes(Number(code)))?.[1] || "";

export async function weather(config, where = {}, fetchFn = fetch, now = new Date()) {
  const w = config.weather || {};
  let lat = Number(where.lat), lon = Number(where.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) { lat = Number(w.lat); lon = Number(w.lon); }
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (!lat && !lon)) return null;
  // About a mile is plenty, and it makes nearby phones share the cache.
  lat = Math.round(lat * 100) / 100; lon = Math.round(lon * 100) / 100;
  return cached(`weather:${lat},${lon}`, async () => {
    const q = new URLSearchParams({
      latitude: String(lat), longitude: String(lon),
      current: "temperature_2m,weather_code", daily: "temperature_2m_max,temperature_2m_min,precipitation_probability_max",
      temperature_unit: "fahrenheit", timezone: "auto", forecast_days: "1",
    });
    const res = await fetchFn(`https://api.open-meteo.com/v1/forecast?${q}`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`Weather said ${res.status}`);
    const out = await res.json();
    return {
      temp: Math.round(out.current?.temperature_2m),
      sky: skyWord(out.current?.weather_code),
      high: Math.round(out.daily?.temperature_2m_max?.[0]),
      low: Math.round(out.daily?.temperature_2m_min?.[0]),
      rain: out.daily?.precipitation_probability_max?.[0] ?? null,
    };
  }, now.getTime());
}

/** GET /app/hub: each part can fail alone, and says why. */
export async function hubInfo(config, where = {}, fetchFn = fetch, now = new Date()) {
  const settle = async (fn) => { try { return await fn(); } catch (err) { return { error: err.message }; } };
  const [c, w, todos] = await Promise.all([
    settle(() => credits(config, fetchFn, now)),
    settle(() => weather(config, where, fetchFn, now)),
    settle(async () => (await appTodos(config, fetchFn, now)).filter((t) => !t.done).length),
  ]);
  return { credits: c, weather: w, todosOpen: typeof todos === "number" ? todos : null, at: now.toISOString() };
}
