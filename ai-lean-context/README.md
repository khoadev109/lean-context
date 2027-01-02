# ai-lean-context

A Claude Code plugin that keeps the main conversation small. A long session gets slower, costs more per request and ends in a compaction that drops detail. This plugin keeps the bulk out of the conversation and moves the work to a fresh session before that happens.

- **Long output stays in a file.** Claude sees the error lines, the end of the log and the path to the full text.
- **Long sessions restart by themselves.** When the context gets large, Claude saves a handoff, the session is cleared, and your next message continues with that handoff loaded. The same happens after a compaction. [You choose the size](#change-the-context-limit).
- **Big reading jobs run in subagents.** Claude starts them by itself, and only the conclusion comes back.

A **handoff** is a short Markdown file with the goal, the changed files, the decisions and the next steps of a task. It is how the work survives a clear.

> **Before you install:** by default this plugin runs `/clear` for you after it has saved a handoff. The old conversation is not lost (`/resume` opens it again). To keep only the reminder, see [Turn features off](#turn-features-off).

**Contents:** [Requirements](#requirements) · [Install](#install) · [Use](#use) · [How it works](#how-it-works) · [Does it save money?](#does-it-save-money) · [Configuration](#configuration) · [Files and privacy](#files-and-privacy) · [Limits](#limits) · [Development](#development)

## Requirements

- Claude Code with plugin support. Tested with 2.1.316 and 2.1.358, see the table.
- [Node.js](https://nodejs.org) on your `PATH`: the hooks run with `node`. Tested with Node 22. The plugin itself needs no other npm packages.
- Tested on Windows 11 only. macOS and Linux are untested.

| Where | Tested |
|---|---|
| VS Code extension | yes, also in daily use |
| Terminal | yes, in a real terminal session with both versions |
| Claude Desktop | yes, in the app window (its own Claude Code version, 2.1.358) |
| Visual Studio with the ClaudeVS extension | yes, inside Visual Studio 18 with ClaudeVS 5.0 (Claude Code 2.1.316) |
| Other editors that open Claude Code in a terminal (JetBrains) | untested, they use the terminal version |
| Claude Code on the web, Cowork | untested |

Each test covered the shortened output, the plugin's commands, saving a handoff, the automatic `/clear` with a message and with a slash command, and a compaction.

The automatic `/clear` needs a Claude Code version that loads hook modules. Without it, everything else works and Claude asks you to type `/clear`.

## Install

There are two ways. Use one of them, not both: as a plugin in Claude Code only, or with npm in every supported tool at once.

### 1. As a plugin, in Claude Code only

In Claude Code:

```text
/plugin marketplace add khoadev109/ai-lean-context
/plugin install ai-lean-context@ai-lean-context
```

Or in a terminal:

```bash
claude plugin marketplace add khoadev109/ai-lean-context
claude plugin install ai-lean-context@ai-lean-context
```

By default the plugin is installed for all your projects. Add `--scope project` to the last command to share it with one repository, or `--scope local` to use it only for yourself in that repository.

### 2. With npm, in every supported tool

```bash
npx ai-lean-context install
```

This sets the plugin up in every supported tool it finds on your computer. Today that is Claude Code; Codex is planned, and the same command will cover it. It needs the `claude` command on your `PATH`. Without it, the command prints what to type inside Claude Code instead.

| Command | What it does |
|---|---|
| `npx ai-lean-context install` | Copies the plugin to `~/.ai-lean-context/plugin` and installs it from there for all your projects |
| `npx ai-lean-context status` | Shows the installed version and where it came from |
| `npx ai-lean-context uninstall` | Removes the plugin and that copy |

`--tool claude` limits a command to one tool. If you already installed the plugin in another way, `install` changes nothing and tells you so; `--force` switches to the npm package.

### After the install

Start a new session, or run `/reload-plugins`. To check it, run `/ai-lean-context:stats`. Right after the install it says that there are no events yet.

### Try it from a clone

```bash
git clone https://github.com/khoadev109/ai-lean-context.git
claude --plugin-dir ./ai-lean-context/ai-lean-context
```

This loads the plugin for one session and installs nothing.

### Update

Installed with npm:

```bash
npx ai-lean-context@latest install
```

Installed as a plugin (Claude Code does not update third-party plugins by itself unless you turn that on):

```bash
claude plugin marketplace update ai-lean-context
claude plugin update ai-lean-context@ai-lean-context
```

### If you installed it as `lean-context`

The plugin used to be called `lean-context`. An update does not switch to the new name, so install it again:

```bash
claude plugin uninstall lean-context@lean-context
claude plugin marketplace remove lean-context
claude plugin marketplace add khoadev109/ai-lean-context
claude plugin install ai-lean-context@ai-lean-context
```

To keep your settings and statistics, rename the folder `~/.claude/lean-context` to `~/.claude/ai-lean-context`. If you set `LEAN_CONTEXT_DIR`, rename that variable to `AI_LEAN_CONTEXT_DIR` instead. Your handoffs stay where they are, and the commands now start with `/ai-lean-context:`.

### Disable or uninstall

Installed with npm: `npx ai-lean-context uninstall`. To turn the plugin off without removing it, use the first command below.

Installed as a plugin:

```bash
claude plugin disable ai-lean-context@ai-lean-context
claude plugin uninstall ai-lean-context@ai-lean-context
claude plugin marketplace remove ai-lean-context
```

Your handoffs and settings stay on disk. Delete the folders listed under [Files and privacy](#files-and-privacy) if you do not want them.

## Use

You do not have to do anything: the plugin works in the background. This is what a long session looks like:

1. The context passes the limit (150,000 tokens unless you [change it](#change-the-context-limit)). Claude answers your message, then saves a handoff.
2. You send your next message, a slash command or a skill included. The plugin clears the session, loads the handoff and Claude's last reply, and sends your message again (or runs your command again). If the message clearly names another saved handoff (its whole name, or two words of it), that one is loaded instead, together with the last reply and a note on how to go back.
3. Claude continues with a small context.

Each session also keeps to one topic. When your message turns to other work, the plugin does the same at once, whatever the size of the context: see [One topic per session](#one-topic-per-session).

You can also do it by hand:

| Command | What it does |
|---|---|
| `/ai-lean-context:handoff [name]` | Saves the goal, changed files, decisions, technical state and next steps |
| `/ai-lean-context:pickup [name]` | Loads a handoff and continues from its next steps |
| `/ai-lean-context:handoffs [--all]` | Lists the handoffs of this project, or of all projects |
| `/ai-lean-context:stats [--days N]` | Shows how much text was kept out of the context (last 30 days by default) |
| `/ai-lean-context:audit [--days N] [--all]` | Shows [what every request reads again](#find-what-makes-every-request-heavy) and which of it you did not use (last 14 days by default) |

### Continue a topic in a new session

The first message of a session decides which handoff is loaded:

- **It names the topic:** "fix the login redirect" loads the handoff `login-redirect`. One shared word is not enough ("fix the login button" loads nothing), unless it is the whole name or the message also says "continue". If several handoffs fit about equally, Claude lists them and you choose.
- **It only says "continue":** the newest handoff of this project is loaded. "ok" counts only when it is the whole message.
- **It starts with a tag:** `[topic: login-redirect] add a test` always loads that one. If it does not exist yet, the session takes that name.

The tag and the name of a handoff also work [in the middle of a session](#one-topic-per-session).

When Claude is asked to save by itself, it also gets the names of the handoffs of this project, so that known work goes into its own file.

Only handoffs of the project you are in are loaded.

### Find what makes every request heavy

Before you type anything, a session already holds the system prompt, your `CLAUDE.md` files, the memory index, the skill list and the tools of every MCP server. Every request reads all of that again. `/ai-lean-context:audit` shows, for the project you are in:

- the size of this base context and its share of your cost;
- each part of it, large instruction files by name;
- the plugins, MCP servers and skills that were not used, whether other projects use them, and how to turn each one off.

`--all` compares your projects instead. The command reads the session transcripts on your computer and turns nothing off by itself. The report itself becomes part of the conversation (about 1,500 tokens); the command adds nothing to sessions in which you do not run it.

## How it works

### Shorter output

| Source | Shortened when | Claude gets |
|---|---|---|
| Build, test, lint and install commands in Bash | over 6,000 bytes or 80 lines | the first lines, the error lines, the last 40 lines and the file path; the exit code is kept |
| MCP tool results (text) | over 12,000 characters | the start, the end and the file path |

Bash output is shortened only when no permission question can come up: in auto or bypass mode, or when your settings allow `Bash(*)`. In other modes the command runs unchanged.

### Automatic handoff and clear

The session is cleared only when all of these are true:

- the last turn is finished, it saved a handoff, and no file was edited afterwards;
- the context is at least the limit, or it was compacted, or you come back after 60 minutes with at least 50,000 tokens;
- your message has no attachment, is not a `!` or `#` line, and is not a command that works on the current session (`/clear`, `/compact`, `/resume`, `/rewind`, `/context`, `/btw`, `/exit`, handoff, pickup and the plugin's own commands);
- no subagent is running.

Otherwise your message goes to the current session as usual. Without a handoff, the session is never cleared.

Over the limit, the handoff is kept up to date without you:

- **In the middle of a long turn**, Claude is told to save and then go on.
- **At the end of a turn**, the turn does not finish until the handoff covers it. Claude Code shows this as a stop hook that blocked.

### One topic per session

Text about other work is read again with every request and helps nobody. So the plugin looks at each message you send:

| Your message | What happens |
|---|---|
| starts with `[topic: name]` of another topic | The work so far is saved, the session is cleared, and only that handoff is loaded. A new name starts a new topic. |
| names another saved handoff | The same, after Claude has confirmed that you really turn to that work and do not only mention it. |
| names nothing, but is about something else | A small, fast model compares the message with the goal, your last requests and the end of the last reply. If it finds other work, Claude confirms it as above. The new session starts without a handoff, or with the one that fits. |
| goes on with the work, or could | Nothing. In doubt the session goes on. |

- **Confirming and saving are one side request.** It reads the whole conversation from the prompt cache and adds nothing to it. If it cannot save the work, the session is not cleared.
- **Each topic gets its own handoff**, also when one session held several. Work on a topic that has a handoff goes into that file. What was there is kept.
- **The new session gets one line about the work before**, with the command that loads it, in case the change was a mistake. The old conversation stays available through `/resume`.
- **The small model is asked only** once the conversation has added 20,000 tokens, and not for commands, for messages of up to three words or for "continue". It delays such a message by one to two seconds.

The conditions of the automatic clear hold here too: the last turn is finished, no subagent is running, no attachment. Set `handoff.topicSwitch` to `"named"` to react only to tags and names, or to `"off"`.

### When a session ends

| How it ends | What the plugin does |
|---|---|
| You type `/clear` | Claude writes the handoffs first, from the whole conversation. The clear waits for it, usually 5 to 20 seconds. |
| You close the tab or window, or type `/exit` | The session closes at once. A background process writes the handoffs, usually within half a minute. |
| The process is killed, or the computer goes off | The next session you start in the same project does it. |

- **One file per topic.** Claude gets the conversation and the names and goals of your saved handoffs. It groups the work by goal, puts known work into its existing handoff and gives new work a new one. The latest work is the newest file, so "continue" loads it.
- **Only when there is something to save:** the session has edited files, or added 20,000 tokens, since the last handoff.
- **The background process** is a `claude -p` on Sonnet without tools, hooks or plugins. It reads your messages, Claude's answers and the names of the edited files, not the tool output, at most about 30,000 tokens. Sessions started by scripts (`claude -p`, the Agent SDK) are not saved.
- If you start a new session while it still writes, a first message that asks for a handoff waits for it.

Set `handoff.saveOnClear` or `handoff.saveOnClose` to `false` to switch this off.

### When Claude Code compacts

Claude Code compacts the conversation when it is nearly full, or when you type `/compact`. The plugin then does the same as at the limit:

1. **Before the compaction**, while the whole conversation is still there, Claude writes the handoff, one for each topic the session worked on. This is a side request: it reads the conversation from the prompt cache and adds nothing to it. The compaction waits for it.
2. The compaction runs as usual. A running turn needs it to go on, so it is not replaced by a clear at once.
3. If Claude goes on working after the compaction, it updates the handoff before the turn ends.
4. Your next message starts in a clean session with the handoff loaded.

When the handoff cannot be written beforehand (the conversation no longer fits in a request, an API error, or a Claude Code version without hook modules), the compaction summary is saved as the handoff instead. A handoff that Claude wrote earlier is kept as `<handoff folder>/<topic>/previous.md`. A script also copies your last requests, Claude's last reply and the list of edited files to `<handoff folder>/<topic>/before-compact.md`.

The side request costs about as much as one more turn at that context size. To keep Claude Code's own behaviour, set `handoff.compactHandoff` to `false`.

If a session ends and its handoff cannot be written, for example without a network, there is a safety net. After each turn with unsaved edits, the plugin writes a snapshot: the edited files, a `git diff --stat` and your last request. It holds no decisions or next steps, so a handoff is still better.

### Subagents

| Agent | Model | Claude starts it for |
|---|---|---|
| `code-reader` | Haiku | finding or explaining code, when that takes more than about three files or searches |
| `test-runner` | Haiku | a whole test suite, a full build, or another command with a long log |
| `code-reviewer` | Sonnet | a review of more than about three files, or a large diff |

Smaller jobs stay in the main session. None of the agents has an edit tool. If the session itself runs on Haiku, it does everything itself.

## Does it save money?

A little on Sonnet and Opus. The main benefit is a small, focused context.

Measured in December 2026 on one Next.js codebase, at API prices, with builds from before 1.0.0. Most rows are single runs, so differences under about 10% mean nothing.

| Scenario, plugin off → on | Haiku 5.5 | Sonnet 5.6 | Opus 5.6 |
|---|---|---|---|
| 34-message session, 3 topics, 2 automatic clears: cost | -54% | -4% | -1% |
| Same session: largest context | 191k → 109k | 182k → 111k | 221k → 115k |
| Same session: earlier decisions recalled after the clears | 12 of 12 | 12 of 12 | 12 of 12 |
| Three long MCP results: cost | -18% | -35% | -33% |
| Explaining three import flows with `code-reader`: cost | not measured | -60% | -43% |

- **The Haiku figure is a special case.** Haiku 5.5 costs five times as much for requests above 100,000 tokens.
- **Small jobs get no cheaper in a subagent.** Reviewing two files with `code-reviewer` cost 64% more in a Sonnet session. That is why small reviews stay in the main session.
- **A clear pays off only if the session goes on.** It took about 13 more requests on Opus and 22 on Sonnet. Every tool call is a request.

### Which limit to choose

A simulation over 276 real sessions at Opus prices, compared with never clearing. The range depends on how much Claude has to read again after a clear.

| `autoSaveTokens` | Cost | Number of clears |
|---|---|---|
| 80,000 | -2% to +20% | 214–359 |
| 100,000 | -4% to +7% | 148–197 |
| **150,000 (default)** | **-5% to -1%** | 79–84 |
| 200,000 | -5% to -1% | 49–57 |

The default suits Sonnet and Opus. Use 100,000 if you work mostly with Haiku.

## Configuration

The plugin works without any configuration. To change something, create the file `config.json` and write only what you want to change:

| System | File |
|---|---|
| Windows | `%USERPROFILE%\.claude\ai-lean-context\config.json` |
| macOS, Linux | `~/.claude/ai-lean-context/config.json` |

If you set `AI_LEAN_CONTEXT_DIR`, the file is `config.json` in that folder ([Files and privacy](#files-and-privacy)). The folder may not exist yet: create it.

### Change the context limit

The limit is the context size, in tokens, at which a handoff is saved and the next message starts in a clean session. It is 150,000 by default. To use 100,000:

```json
{
  "handoff": { "autoSaveTokens": 100000 }
}
```

Write a plain number (`100000`, not `100k`). It applies from your next message, with no restart. [Which limit to choose](#which-limit-to-choose) compares the values. Keep it well below the size at which Claude Code compacts your model, otherwise the compaction comes first.

### All settings

```json
{
  "handoff": { "autoSaveTokens": 100000 },
  "bash": { "tailLines": 25 }
}
```

| Setting | Default | Meaning |
|---|---|---|
| `handoff.autoSaveTokens` | `150000` | context size at which a handoff is saved |
| `handoff.autoHandoff` | `"auto"` | `"suggest"` only reminds you, `"off"` does nothing |
| `handoff.autoClear` | `true` | clear the session after a saved handoff |
| `handoff.compactHandoff` | `true` | write the handoff before a compaction and clear at the next message |
| `handoff.topicSwitch` | `"auto"` | start a clean session when a message turns to other work; `"named"` reacts only to tags and names of handoffs, `"off"` never |
| `handoff.switchMinTokens` | `20000` | tokens the conversation must have added before the small model is asked, and before the end of a session without edits is saved |
| `handoff.saveOnClear` | `true` | save the work before a `/clear` you type |
| `handoff.saveOnClose` | `true` | save the work in the background when a session is closed in another way |
| `handoff.closeModel` | `"sonnet"` | the model for that |
| `handoff.topicPickup` | `true` | load a handoff that fits the first message |
| `handoff.autoSnapshot` | `true` | write the snapshot after each turn with unsaved edits |
| `handoff.compactRecord` | `true` | copy the last requests, reply and edited files before a compaction |
| `handoff.dir` | `""` | folder for the handoffs; empty means the default folder |
| `bash.enabled` | `true` | shorten the output of long commands |
| `bash.maxBytes`, `bash.maxLines` | `6000`, `80` | output up to both limits is shown unchanged |
| `bash.patterns` | see `lib.js` | which commands are shortened; your list replaces the default list |
| `mcp.enabled`, `mcp.maxChars` | `true`, `12000` | shorten long MCP results |
| `delegate.read`, `.test`, `.review` | `true` | let Claude start each subagent by itself |

All settings and their defaults are in `DEFAULTS` in [`scripts/lib.js`](scripts/lib.js). Changes to `delegate` apply from the next session.

### Turn features off

| To stop | Set |
|---|---|
| the automatic `/clear` only | `{ "handoff": { "autoClear": false } }` |
| the handoff and clear around a compaction, at a change of topic and at the end of a session | `{ "handoff": { "compactHandoff": false } }` |
| only the clear at a change of topic | `{ "handoff": { "topicSwitch": "off" } }` |
| the automatic handoff and the automatic `/clear` | `{ "handoff": { "autoHandoff": "off", "autoClear": false } }` |
| the subagents that start by themselves | `{ "delegate": { "enabled": false } }` |
| shortened command output | `{ "bash": { "enabled": false } }` |

## Files and privacy

The plugin's scripts make no network requests. Its side requests (writing a handoff, comparing topics, saving a closed session) go through Claude Code to the model provider you already use, and count towards your usage. Everything the plugin stores stays on your computer:

| What | Kept for |
|---|---|
| Full command output and MCP results | until the session ends, at most about 2 days |
| Notes about each session (topic, edited files) | 30 days |
| Snapshots | 14 days |
| Handoffs, statistics, `config.json` | until you delete them |

| Folder | Location |
|---|---|
| Data folder (`config.json`, output, notes, statistics) | `AI_LEAN_CONTEXT_DIR` if set, else `~/.claude/ai-lean-context` |
| Copy of the plugin, only when installed with npm | `~/.ai-lean-context/plugin` |
| Handoffs and snapshots | `handoff.dir` if set; else `handoff` inside `AI_LEAN_CONTEXT_DIR` if set; else `~/.claude/handoff` |

To keep the data somewhere else, for example on another drive, set the environment variable `AI_LEAN_CONTEXT_DIR`. You can set it for Claude Code only, in `~/.claude/settings.json`:

```json
{
  "env": { "AI_LEAN_CONTEXT_DIR": "D:/claude-data/ai-lean-context" }
}
```

`config.json` is then read from that folder.

A handoff describes your work and is stored outside your repository. Claude is told not to write secrets into it, but read a handoff before you share it.

## Limits

- A handoff is a summary of the work, not the conversation. A detail it left out is still in the old conversation: `/resume` opens it.
- A change of topic can be missed or, rarely, seen where there is none. `[topic: name]` settles it; the first answer after a wrong change can load the earlier handoff again.
- The handoff of a closed window is written without the tool output, so it can hold less detail than one written before a `/clear`.
- Only tool results are shortened. Your own long messages and Claude's replies stay in the context.
- Command output is shortened for the Bash tool only. Commands run with the PowerShell tool on Windows are not touched.
- A slash command or skill that you created while the session was open may not run again after an automatic clear. Its text is then put back into the input box with a notice: send it once more.
- Commands that keep running (`watch`, `dev`, `serve`, `start`), commands with `exit` and background commands are not shortened.
- MCP results with images are left alone.
- Snapshots list only files changed with Claude's edit tools, not files changed by shell commands or subagents.
- After an automatic clear, an `@file` in your message is not attached again. Claude reads the file when it needs it.
- A shell command that runs in the background does not stop a clear. The new session knows about it only if the handoff mentions it.
- The rule that lets Claude start subagents adds about 400 tokens to each session.

## Development

In the root of the repository:

```bash
npm test
claude plugin validate .
```

The tests write their files under `AI_LEAN_CONTEXT_DIR` if it is set, else under the temporary folder.

With `--plugin-dir` or a marketplace added from a local folder, Claude Code reads the plugin straight from that folder. Changes to the scripts apply at once, also in open sessions. Changes to hooks, skills and agents apply from the next session or after `/reload-plugins`.

For each release, raise the version in `package.json`, in `.claude-plugin/plugin.json` of the plugin and in the table of the root `README.md`; a test checks that they are the same. Otherwise installed copies do not update. `npm publish` runs the tests first.

## License

[MIT](LICENSE)
