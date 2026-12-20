---
name: edith-log
description: Look back at what EDITH did. Use when Doug asks what happened, what was done today, why something failed, or to check whether a request went through.
---

# EDITH audit log

Every glasses request, every reply and every tool command is logged.

```
edith log [--limit 20] [--since 2026-12-20] [--errors]
```

- `--errors` shows only failures.
- Summarize for Doug in plain words: what he asked, what was done, what failed. Don't paste raw log lines to the glasses.
