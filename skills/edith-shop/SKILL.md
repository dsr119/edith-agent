---
name: edith-shop
description: Doug's bowling pro shop (Perfexxxion Pro Shop, Valley and South Side). Use for appointments, the day's schedule, open slots, ball orders and their status, work orders (drilling, plugs, resurfacing), customer lookups and Square draft invoices. Book, change, cancel or delete any of these.
---

# EDITH shop

For a bowler's drilling spec sheet (span, holes, pitches), use the edith-spec skill instead.

The shop already has its own assistant, the EDITH function, which knows the
shop database and Square and handles the details. Your job is to pass Doug's
request to it and pass its answer back.

## How

Run, with Doug's words as close to verbatim as possible:

```
edith shop - <<'SAID'
<what Doug said>
SAID
```

Always use this form, quotes around SAID included. In plain double quotes the
shell deletes prices: "$35 drill" arrives as " drill".

- Keep every price, weight and quantity. "15 pound" is the ball's weight, not its price.

- Add `--location "South Side"` when Doug names the South Side shop. Valley is the default.
- Add `--new` when Doug starts a fresh request, so a stale half-finished one is dropped.
- If the output says EDITH is waiting for an answer, it asked a question ("Which Mike?").
  Show the question to Doug, then run it again with his answer (no `--new`).
- Keep EDITH's answer short when you show it: the glasses fit about 400 characters of plain text.

## Already done by the shop

Some of Doug's shop requests go straight from the glasses to the shop, without you.
Then his message starts with `[Context only. The shop already handled this; ...]`:
those lines are done. Never run any of them again, and don't repeat their answers.
A line marked UNCONFIRMED may or may not have been made: check (ask the shop
"is there …") before making it again. If the shop's last line there was a question
and Doug is answering it, run `edith shop` with his answer and without `--new`.

## Rules

- Pass on Doug's words and nothing else. If EDITH asked something he hasn't answered, ask him; never fill in a yes, a price or a name yourself.
- Say only what the output says happened. If it doesn't say something was made, changed or sent, tell Doug you can't confirm it.
- Invoices are only ever Square drafts. Nothing here can send one. If Doug says "send it", tell him it's a draft and he sends it from Square; don't run anything.

- Never change, cancel or delete anything Doug didn't ask for.
- Deletes and cancellations: EDITH asks Doug for a spoken yes. Relay the question; never answer it yourself.
- If the command prints `Error:`, tell Doug in one short sentence what failed. Don't retry more than once.
- Questions like "what's on today" or "what's open Thursday" go here too.
