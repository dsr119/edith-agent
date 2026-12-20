---
name: edith-spec
description: A bowler's drilling spec sheet (span, finger and thumb holes, grips, pitches, bridge) from Doug's ProshopSpeccy app. Use when Doug asks for someone's specs, spec sheet, span, pitches or hole sizes. Read-only.
---

# EDITH spec sheets

Run, with the bowler's name as Doug said it:

```
edith spec "<bowler name>"
```

- The answer is one line: hand and grip style, span, each finger's grip, hole and pitch, the thumb, the bridge.
- If it asks "Which one: ...", read the names to Doug and run `edith spec` again with the one he picks.
- "No bowler named ..." or "no digital spec sheet yet": say so in one short sentence.
- Read the numbers exactly as given (fractions like 4 15/32). Never round or guess a measurement.
- This only reads sheets. To change a sheet, Doug uses the Speccy app.
