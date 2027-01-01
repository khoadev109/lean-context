---
name: pickup
description: Continue the task saved by handoff, after a /clear or in a new session. Use when the user asks to continue a saved task, or when an ai-lean-context hook tells you to.
argument-hint: "[task-name]  (optional; default: the only handoff of this project)"
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/handoff.js" context`

Handoff files of this project, newest first:

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/handoff.js" list`

If **$ARGUMENTS** is empty and the table above has more than one row, do not guess: show the table and ask which one to continue. If it has exactly one row, use it. If it has none, say so and ask what to work on (`--all` lists every project: `node "${CLAUDE_PLUGIN_ROOT}/scripts/handoff.js" list --all`).

The list may end with "Unsaved work": snapshots (`auto.md`) of edits that no handoff covers. They hold only file names, `git diff --stat` and the last request. Open one when it belongs to the chosen name, or when the user wants work that has no handoff; then check the real changes with `git diff` on those files.

Otherwise read `<Handoff folder>/<name>.md` (folder printed above; `<name>` is **$ARGUMENTS**, or the chosen row). Then continue with its **Next steps**, starting at the first open item.

- Treat **Decisions made** as settled: do not re-open them unless the code contradicts them.
- Do not re-read the files listed under **Files changed** up front; open one only when the step you are on needs it.
- Use **Technical state** as given (run commands, traps, last results) instead of re-investigating. Open an attachment in `<Handoff folder>/<name>/` only when the step you are on needs it, never up front.
- Start with the *Claude continues* group of **Next steps**; list *Needs the user* in one short line, and do not start work that depends on it.
- The file can be older than the code: if a step shows the code differs from what the file says, say so in one line and follow the code. Do not run git to check up front.
- If the named file does not exist, tell the user which names exist (the table) and ask what to work on.

**Long-session warning (token saving).** Every turn re-reads the whole conversation, so cost grows with session length: a turn at ~220k context costs about 8 times a turn right after `/clear`.
- Claude cannot count turns or read the context size; the user can: `/context` shows the tokens in use, `/cost` the session usage. Never claim a turn count or a token figure you did not see.
- Once, at the end of your first reply after reading the file, add one line: "Session length matters for usage: when a milestone is done, or when `/context` shows about 150k tokens, save a handoff, `/clear`, and pick it up again. This is only a reminder."
- Then, when a task or milestone just finished and the session has clearly grown (many tool calls, many large files read, long builds, screenshots shown), say once in one line at the end of that reply: "A milestone is done and this session is getting long: check `/context`, and say the word if you want me to write the handoff." Say it once per session; do not stop or refuse work because of it. Do not run handoff yourself unless the user agrees or an ai-lean-context hook tells you to.
