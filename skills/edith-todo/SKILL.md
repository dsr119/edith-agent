---
name: edith-todo
description: Doug's to-do list and projects (the same list as his Punchlist app). Use to show, add, finish, reopen, change, star or delete to-dos, and to list, add or move projects on his board.
---

# EDITH to-do list and projects

Doug's to-dos and projects are the same ones he sees in Punchlist. Use the
`edith` command:

```
edith todo list [--tag shop] [--important] [--project "<name>"] [--all]
edith todo add "<title>" [--due YYYY-MM-DD] [--tag shop,iu19] [--important] [--project "<name>"] [--notes "<details>"]
edith todo done <id>
edith todo undo <id>
edith todo edit <id> [--title "..."] [--due YYYY-MM-DD] [--tag ...] [--important | --not-important] [--project "<name>"] [--notes "..."]
edith todo delete <id>

edith project list [--status doing] [--all]
edith project add "<name>" [--status backlog|todo|doing|done] [--due YYYY-MM-DD]
edith project move "<name or #id>" <backlog|todo|doing|done>
```

If the words have a `$` in them, put `-` in their place and give them on stdin, or the shell deletes the amount:

```
edith todo add - <<'SAID'
<the words>
SAID
```

- Tags are how Doug groups things (for example `iu19` for work). Use the tags he already uses; `edith todo list --all` shows them.
- "Important" or "star it" means `--important`. Starred items list first.
- A to-do that belongs to a project is one of its subtasks: add it with `--project`.
- Turn spoken dates into YYYY-MM-DD in Doug's time zone (America/New_York): "Friday" means the coming Friday.
- To finish or change one by name, run `edith todo list` first and use the matching `#id`. If two match, ask which.
- Ask before `delete`. `done` needs no confirmation.
- Reply in one or two short lines, plain text. When listing, give at most 8 items.
- To-dos tagged `from-text` or `from-email` were added on their own when a text or email asked Doug for something (the note says who from). "What came in from texts?" is `edith todo list --tag from-text`. They are ordinary to-dos: finish, edit or delete them like any other.
- "Remind me when I get to / leave <place>" is edith-places, not a to-do.
