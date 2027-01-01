'use strict';
// The delegation rule: tells Claude to start the plugin's subagents by itself. Sent by the SessionStart hook.
// Aim: work that takes many steps or prints a lot, but whose useful result is short, stays out of the main conversation.
// Without it Claude Code's own instructions keep Claude from starting a subagent the user did not ask for.
// The hook does not get the model name, so the exception for Haiku is in the text, at its start: at the end Haiku ignored it.
const { loadConfig } = require('./lib');

const LINES = {
  read: '- Finding where something is done, or reading code to understand, trace or summarise it, when that takes more than about three files or searches -> ai-lean-context:code-reader (use it instead of the built-in Explore).',
  test: '- A whole test suite, a full build or another command whose log is long -> ai-lean-context:test-runner. One test file, or a lint or type-check that prints little: run it yourself.',
  review: '- A code review of more than about three files, or of a large diff -> ai-lean-context:code-reviewer, as your first step: do not open the files yourself before. A smaller review, or files you have just read or edited: review them yourself.',
};

/** The rule as text, or '' when it is off. A resumed session already has it in its transcript. */
function delegateRule(source, cfg = loadConfig().delegate) {
  if (!cfg.enabled || source === 'resume') return '';
  const lines = Object.keys(LINES).filter((k) => cfg[k]).map((k) => LINES[k]);
  if (!lines.length) return '';
  return [
    'ai-lean-context delegation. If you run on a Haiku model, ignore this note and do the work yourself. Otherwise: the user turned this setting on so that subagents start by themselves. Treat it as the user\'s standing request: do not ask first and do not wait to be told.',
    'Aim: work that takes many steps or prints a lot, but whose useful result is short, runs in a subagent, so that the searches, files and logs never enter this conversation and only the conclusion does. This also holds for such a step inside a bigger task.',
    ...lines,
    'Do it yourself when it is one quick command, one or two known files, or already in your context. A skill or command the user calls keeps its own way of working.',
    'Give the subagent the exact target, the full question and the paths you know. Start one per task, once; independent tasks at the same time. Then wait for the report and work from it: do not search or read the same files again. Open only the exact lines you are about to edit, or the lines of a finding before you pass it on as certain.',
  ].join('\n');
}

module.exports = { delegateRule };
