# ai-lean-context

A plugin for [Claude Code](https://code.claude.com/docs/en/overview) that keeps the main conversation small.

| Plugin | Version | What it does |
|---|---|---|
| [ai-lean-context](ai-lean-context/README.md) | 1.2.0 | Keeps the main conversation small |

## What it does

- **Long output stays in a file.** Claude sees the error lines, the end of the log and the path to the full text.
- **Long sessions restart by themselves.** Claude saves a handoff, the session is cleared, and your next message continues from it. A compaction does the same, and you [choose the context limit](ai-lean-context/README.md#change-the-context-limit).
- **Each session keeps to one topic.** When your message turns to other work, the plugin saves the current work, clears the session and loads only what belongs to the new topic. A session that you clear or close is saved too, [one handoff per topic](ai-lean-context/README.md#one-topic-per-session).
- **An audit shows what makes every request heavy.** `/ai-lean-context:audit` lists the instruction files, skills and MCP servers that every request reads again, and which of them you do not use.
- **Big reading jobs run in subagents.** Only the conclusion comes back to the main conversation.

In a measured 34-message session the largest context went from about 180k–220k tokens to about 110k, and all 12 earlier decisions were still recalled. The money saved is small on Sonnet and Opus. See [Does it save money?](ai-lean-context/README.md#does-it-save-money) for the numbers and how they were measured.

## Install

There are two ways. Use one of them, not both.

| | Sets it up in | Choose it when |
|---|---|---|
| [1. As a plugin](#1-as-a-plugin-in-one-tool) | One tool, with that tool's own commands | You use one tool, or want it in that one only |
| [2. With npm](#2-with-npm-in-every-tool) | Every supported tool on your computer, with one command | You use more than one tool, or want one command for all of them |

Claude Code is the only supported tool today. Codex is planned.

### 1. As a plugin, in one tool

**Claude Code:** type these two commands in a session:

```text
/plugin marketplace add khoadev109/ai-lean-context
/plugin install ai-lean-context@ai-lean-context
```

**Codex:** planned.

### 2. With npm, in every tool

Run this in a terminal:

```bash
npx ai-lean-context install
```

It finds the supported tools on your computer and sets the plugin up in each of them. To update, or to add a tool that became supported later, run `npx ai-lean-context@latest install`. To remove it, run `npx ai-lean-context uninstall`.

### After the install

Start a new session. Both ways need [Node.js](https://nodejs.org) on your `PATH`. It has been tested on Windows 11 only.

> **Note:** ai-lean-context runs `/clear` for you after it has saved a handoff, also when your message changes the topic. `/resume` opens the old conversation again.

Read the [plugin README](ai-lean-context/README.md) for how it works, all settings and how to turn features off.

## Privacy

The plugin's scripts make no network requests. Its side requests, such as writing a handoff or saving a closed session, go through Claude Code to the model provider you already use, and count towards your usage. What the plugin stores stays on your computer. Details: [Files and privacy](ai-lean-context/README.md#files-and-privacy).

## License

[MIT](LICENSE)
