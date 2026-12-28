# EDITH agent

The pieces behind "Hey Even" on Doug's G2 glasses: OpenClaw skills, the
glasses bridge, and the audit log. Runs on the M4 Mac mini at home.

```
G2 glasses ── Even app (iPhone) ── Tailscale ──> bridge (this repo, :8790)
                                                   │  22 s deadline, 400-char trim, logging
                                                   v
                                         OpenClaw gateway (:18789, Claude Haiku 5.5)
                                                   │  skills run the `edith` command
                    ┌──────────────────────────────┼─────────────────────┐
                    v                              v                     v
     EDITH shop function (Supabase,     Cloudflare D1 "edith"      ntfy -> iPhone -> G2
     ProShopAppV1C): appointments,      (to-dos + audit log)       (alerts, long answers)
     orders, work orders, spec sheets,
     Square invoices
```

- **Shop:** `edith shop` passes Doug's words to the existing EDITH function, which already handles the shop safely (spoken yes before deletes). No shop keys live on the Mac, and the shop repo doesn't change.
- **To-dos and audit log:** Cloudflare D1, free plan, separate from the Supabase projects. Schema: `d1/schema.sql`.
- **Alerts:** ntfy. The G2 shows them when ntfy is allowed in the Even app's notification settings.
- **Places:** "When I get to main building, email me what I did on tickets." An iPhone Shortcut or the open glasses app tells the bridge he arrived; the reminder runs on the Mac. They only ever do something for Doug himself.
- **Audit log:** every glasses request, reply, alert and tool command, with timing and errors. `edith log`, or ask Claude to read it.

Setup: [docs/mac-setup.md](docs/mac-setup.md). Tests: `npm test` (no network; a real SQLite database stands in for D1).

| Path | What |
|---|---|
| `bin/edith.mjs` | The `edith` command the skills run |
| `bridge/server.mjs` | Glasses → OpenClaw bridge |
| `skills/` | OpenClaw skills (linked into `~/.openclaw/workspace/skills`) |
| `tools/glasses-test.mjs` | Sends exactly what the glasses send, to test without them |
| `d1/schema.sql` | D1 tables |
| `src/places.mjs`, `src/reminders.mjs` | Places and reminders that run when Doug arrives or leaves (`edith place`, `edith when`) |
