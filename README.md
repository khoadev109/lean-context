# lean-context

A plugin for [Claude Code](https://code.claude.com/docs/en/overview) that keeps the main conversation small.

| Plugin | Version | What it does |
|---|---|---|
| [lean-context](lean-context/README.md) | 1.0.0 | Keeps the main conversation small |

## What it does

- **Long output stays in a file.** Claude sees the error lines, the end of the log and the path to the full text.
- **Long sessions restart by themselves.** Claude saves a handoff, the session is cleared, and your next message continues from it. A compaction does the same, and you [choose the context limit](lean-context/README.md#change-the-context-limit).
- **An audit shows what makes every request heavy.** `/lean-context:audit` lists the instruction files, skills and MCP servers that every request reads again, and which of them you do not use.
- **Big reading jobs run in subagents.** Only the conclusion comes back to the main conversation.

In a measured 34-message session the largest context went from about 180k–220k tokens to about 110k, and all 12 earlier decisions were still recalled. The money saved is small on Sonnet and Opus. See [Does it save money?](lean-context/README.md#does-it-save-money) for the numbers and how they were measured.

## Install

In Claude Code:

```text
/plugin marketplace add khoadev109/lean-context
/plugin install lean-context@lean-context
```

Then start a new session, or run `/reload-plugins`. The plugin needs [Node.js](https://nodejs.org) on your `PATH`. It has been tested on Windows 11 only.

> **Note:** lean-context runs `/clear` for you after it has saved a handoff. `/resume` opens the old conversation again.

Read the [plugin README](lean-context/README.md) for how it works, all settings and how to turn features off.

## Privacy

The plugin's scripts make no network requests. What they store stays on your computer.

## License

[MIT](LICENSE)
