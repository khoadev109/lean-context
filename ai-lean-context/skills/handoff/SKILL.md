---
name: handoff
description: Save the state of the current task to a handoff file so the chat can be cleared with /clear and continued with pickup. Use only when the user asks to save or hand off the session, or when an ai-lean-context hook tells you to.
argument-hint: "[task-name]  (optional; default file name: handoff)"
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/handoff.js" context --names`

Save the handoff file `<Handoff folder>/<name>.md`, where the folder is the one printed above and `<name>` is **$ARGUMENTS** (if empty: `handoff`; lower-case, letters/digits/dashes only). This is a personal scratchpad for `/clear`, kept OUT of every repository.

**`<name>` is not under "Existing handoffs":** write the whole file with the Write tool (create the folder if missing), with the sections below.

**`<name>` is there already:** update it, do not write it again; send only what changed. You need to know its content: it was loaded or written in this conversation and its age above shows that no other session saved it since; otherwise Read it once first (when it turns out to be about other work, choose another name). Use one Bash call with one block per change, for example:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/handoff.js" update <name> <<'HANDOFF'
@replace Next steps
- *Claude continues*:
  1. (the full new text of this section)
@add Files changed > <sub-heading of the repo>
- `path:line` what changed
@add Decisions made
- chose A because X; rejected B because Y
@remove Technical state
- first words of a line that is no longer true
@add Technical state
- the corrected line
HANDOFF
```

- After `@replace`, `@add` or `@remove` comes always the name of a section, never the text of a line. `@replace` sets the whole section, `@add` adds the lines below at its end, `@remove` deletes the lines that start with the words given below it (each must match exactly one line). To correct a line, send both blocks as in the example: `@remove <section>` with its first words, then `@add <section>` with the new line.
- Always replace **Next steps**; drop what is done and what is no longer true. Leave out sections that did not change. The script sets the date.
- When it prints "Nothing was written", correct the named block and send the patch again. Without a Bash tool, or when most of the file changed, write the whole file instead.

**One topic per file.** Steps towards the same goal are one topic. When this conversation also holds work with another goal, save that in the handoff of its own topic (an existing one if it fits), the latest work last, and keep nothing about it in this file.

The work may span several repositories. Do not run git or any other command to find the files: list them from this conversation. Use exactly these sections, concrete (bullets, no prose, no pasted command output). Target: the main file stays under ~80 lines and 8,500 characters, because pickup reads all of it every time and a longer text is shortened; put anything longer in an attachment (see "Attachments").

0. **Header** — date (from "Today" above), a line `- Project: <Project root printed above>`, and the repositories touched.
1. **Goal** — what is being done and why, 2–4 lines, and what "done" looks like.
2. **Files changed, per repo** — a sub-heading per repo, then every file edited or created this session as `path:line` with a few words on what changed.
3. **Decisions made** — technical choices already settled and the user's rulings, so they are not re-opened. One bullet each, in the form "chose A because X; tried / rejected B because Y". Include what was deliberately NOT done.
4. **Technical state** — only what is hard to rebuild after `/clear`; skip a bullet when there is nothing to say:
   - Root cause of the bug and how it was confirmed.
   - How to run and check it: commands, ports, test accounts (names only), selectors.
   - Latest build / test / lint result as a short number ("76/76 green"), and what was NOT run.
   - Traps: code that looks wrong but is deliberate, or a fix that looks right but failed.
5. **Next steps** — ordered list, the first item being where to start. Split it into three labelled groups, omitting an empty one:
   - *Claude continues*: work to do without asking.
   - *Needs the user*: decisions, questions, manual checks.
   - *Not verified*: builds / tests / live checks not run, restarts needed or not.

Attachments: material that is long but may be needed (investigation notes, key log lines, an important diff, a list of findings) goes in `<Handoff folder>/<name>/<topic>.md`, not in the main file. The main file gets ONE line per attachment: its path plus a one-line summary and when to open it. Overwrite that folder's old files for this `<name>`; delete ones no longer relevant. Leave `auto.md`, `auto-*.md` and `before-compact.md` alone: hooks write and remove them.

Lasting decisions (a rule the user will want in every future session, or a fact about the project) do not belong only in a handoff: after writing it, add one line telling the user which decisions you suggest saving to memory or the project docs, and save them only if the user agrees.

Rules: never write secrets, tokens, connection strings or personal data. When done, tell the user in one line the full file path and that they can type `/clear`; the next session loads it with pickup (`/ai-lean-context:pickup <name>`). Exception: when an ai-lean-context hook said that the next message starts in a clean session by itself, say that instead and do not mention `/clear`.
