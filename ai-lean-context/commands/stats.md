---
description: Show how many tokens ai-lean-context kept out of the context
allowed-tools: Bash(node:*)
disable-model-invocation: true
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/stats.js" $ARGUMENTS`

Show the table above to the user unchanged, then one short sentence.
