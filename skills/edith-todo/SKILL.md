---
name: edith-todo
description: Doug's personal TODO list. Use to show, add, finish, reopen, change or delete to-dos, reminders of things to do, and shopping or errand lists.
---

# EDITH to-do list

Doug's to-dos live in his EDITH database. Use the `edith todo` command:

```
edith todo list [--list shop] [--all]
edith todo add "<title>" [--due YYYY-MM-DD] [--list <name>] [--notes "<details>"] [--priority 1]
edith todo done <id>
edith todo undo <id>
edith todo edit <id> [--title "..."] [--due YYYY-MM-DD] [--list <name>] [--notes "..."] [--priority N]
edith todo delete <id>
```

- Lists Doug uses: `inbox` (default), `shop`, `home`, `work`. Make a new one only if he names it.
- Turn spoken dates into YYYY-MM-DD in Doug's time zone (America/New_York): "Friday" means the coming Friday.
- To finish or change one by name, run `edith todo list` first and use the matching `#id`. If two match, ask which.
- Ask before `delete`. `done` needs no confirmation.
- Reply in one or two short lines, plain text. When listing, give at most 8 items.
