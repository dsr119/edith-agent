// Cloudflare D1 over its REST API: one SQL statement per call, with ? params.
// The API token only needs "D1: Edit" on Doug's account.
import { d1Ready } from "./config.mjs";

export async function query(config, sql, params = [], fetchFn = fetch) {
  if (!d1Ready(config)) throw new Error("D1 isn't set up yet (d1 in ~/.edith/config.json)");
  const { accountId, databaseId, apiToken } = config.d1;
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`;
  const res = await fetchFn(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sql, params }),
    signal: AbortSignal.timeout(15_000),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || out.success === false) {
    const why = (out.errors || []).map((e) => e.message).join("; ") || `HTTP ${res.status}`;
    throw new Error(`Database error: ${why}`);
  }
  const first = (out.result || [])[0] || {};
  return { rows: first.results || [], meta: first.meta || {} };
}
