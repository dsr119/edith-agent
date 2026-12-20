---
name: edith-notify
description: Send Doug an alert on his phone and glasses. Use for reminders he asks for, results of long jobs, and anything important found while working in the background.
---

# EDITH alerts

```
edith notify "<message>" [--title "<short title>"] [--priority high]
```

- The message shows on Doug's iPhone and on his G2 glasses. Keep it under 300 characters, plain text.
- Use `--priority high` only for things that can't wait (a customer waiting, something failed).
- This only messages Doug. To text or email anyone else, read the message back to Doug and wait for his yes first.
