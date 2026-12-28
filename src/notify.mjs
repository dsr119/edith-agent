// Alerts to Doug through ntfy: his iPhone gets a notification, and the G2
// shows it when ntfy is allowed under Even app > Notifications > Mobile apps.
// The topic name is the only "password" on ntfy.sh, so it is long and random.
export async function notify(config, { message, title = "EDITH", priority = "default", tags } = {}, fetchFn = fetch) {
  if (!config.ntfy.topic) throw new Error("ntfy isn't set up (ntfy.topic in ~/.edith/config.json)");
  if (!String(message || "").trim()) throw new Error("Nothing to send");
  const headers = { Title: title, Priority: priority };
  if (tags) headers.Tags = tags;
  const res = await fetchFn(`${config.ntfy.server.replace(/\/$/, "")}/${encodeURIComponent(config.ntfy.topic)}`, {
    method: "POST",
    headers,
    body: String(message),
    signal: AbortSignal.timeout(10_000),   // a connection that hangs must not hold up what comes after
  });
  if (!res.ok) throw new Error(`ntfy said ${res.status}`);
  return { sent: true };
}
