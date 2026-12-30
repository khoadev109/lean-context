---
description: Show what every request reads again (instruction files, skills, MCP servers) and which of it was not used
argument-hint: "[--days N] [--all]"
allowed-tools: Bash(node:*)
disable-model-invocation: true
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/audit.js" $ARGUMENTS`

Show the report above to the user unchanged. Then say in one or two sentences what saves the most. Turn nothing off and edit no file unless the user asks for it.
