---
description: List the saved handoff files of this project (all projects with --all), newest first
allowed-tools: Bash(node:*)
disable-model-invocation: true
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/handoff.js" list $ARGUMENTS`

Show the table above to the user unchanged. Tell them to continue one with `/ai-lean-context:pickup <name>`, and that a finished one can be deleted.
