'use strict';
// Hook dispatcher of the ai-lean-context plugin. Usage: node hook.js <event>
// Events: bash-pre, read-pre, mcp-post, session-start (auto pickup of a handoff, delegation rule), prompt-submit (topic pickup, auto handoff),
// stop (auto snapshot), session-end; clear-*, switch-save, compact-* and end-* are asked by the module hooks/auto-clear.ts.
// Input: the hook JSON on stdin. Output: the hook JSON on stdout (nothing = no change).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { autoPickup, noteCleared, ownText, projectRoot, pruneSnapshots, topicPickup, wantsHandoff } = require('./handoff');
const { autoHandoff, midTurn, stopReason } = require('./autosave');
const { link, lastReply } = require('./autoclear');
const { snapshot } = require('./snapshot');
const { delegateRule } = require('./delegate');
const { HOOK_TEXT_CAP, writeSession, fwd, loadConfig, sessionDir, slug, storeRoot, addStat, readSession } = require('./lib');
const { compactRecord, compactHandoff } = require('./compact-record');
const { handoffPrompt, topicGuide } = require('./topics');
const { decide, endPlan, endSave, isCurrent, switchSave } = require('./switch');
const { GUARD, noteProgram, onSessionEnd, saveLostSessions, waitForSaves } = require('./end-save');

function readInput() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    return {};
  }
}

function matchesAny(text, patterns) {
  return patterns.some((p) => new RegExp(p, 'i').test(text));
}

// Runs the command with all its output going to a file, then prints a short report.
// The group `{ }` keeps `cd` effects; the last `(exit N)` returns the real exit code without leaving the shell.
function wrapCommand(cmd, file, summarizer) {
  const q = (s) => `"${fwd(s)}"`;
  return [
    '{',
    cmd,
    `} > ${q(file)} 2>&1`,
    '__ts_rc=$?',
    `node ${q(summarizer)} ${q(file)} || tail -n 60 ${q(file)}`,
    '(exit "$__ts_rc")',
  ].join('\n');
}

// Claude Code cannot match a wrapped command (`{ ... } > file`) with a rule such as Bash(npm *). In a mode that asks
// for permission the wrapping would turn an allowed command into a refused one, so it happens only when nothing asks:
// auto or bypass mode, or a rule that allows every Bash command.
function mayWrap(input) {
  const mode = input.permission_mode;
  if (!mode || mode === 'auto' || mode === 'bypassPermissions') return true;
  const roots = [process.env.CLAUDE_PROJECT_DIR, input.cwd].filter(Boolean);
  const files = [path.join(os.homedir(), '.claude', 'settings.json')];
  for (const r of roots) files.push(path.join(r, '.claude', 'settings.json'), path.join(r, '.claude', 'settings.local.json'));
  return files.some((f) => {
    try {
      const allow = (JSON.parse(fs.readFileSync(f, 'utf8')).permissions || {}).allow;
      return Array.isArray(allow) && allow.some((r) => /^Bash(\(\*\))?$/.test(r));
    } catch {
      return false;
    }
  });
}

function bashPre(input) {
  const cfg = loadConfig().bash;
  const ti = input.tool_input || {};
  const cmd = ti.command;
  if (!cfg.enabled || typeof cmd !== 'string' || ti.run_in_background) return null;
  // The test-runner's log is outside the main conversation already; a rewritten command only gives the auto mode check
  // a reason to refuse it (seen 2026-12-28 with eslint).
  if (input.agent_type === 'ai-lean-context:test-runner') return null;
  if (!matchesAny(cmd, cfg.patterns) || matchesAny(cmd, cfg.excludes) || !mayWrap(input)) return null;
  const dir = sessionDir(input.session_id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${Date.now()}-${slug(cmd)}.log`);
  const summarizer = path.join(__dirname, 'summarize.js');
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput: { ...ti, command: wrapCommand(cmd, file, summarizer) },
    },
  };
}

/** True for a file (or folder) that this plugin stored for this very session, after links and ".." are resolved. */
function isStored(sessionId, target) {
  try {
    const rel = path.relative(fs.realpathSync.native(sessionDir(sessionId)), fs.realpathSync.native(target));
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

// Read and Grep. The hint in a shortened result sends Claude to a file outside the project, which Claude Code would ask about
// (and refuse where nobody can answer), so the session's own stored files are allowed here. Everything else keeps its normal check.
function readPre(input) {
  const refused = refuseBigRead(input);
  if (refused) return refused;
  const { file_path: file, path: searched } = input.tool_input || {};
  if (!input.session_id || !isStored(input.session_id, file || searched || '')) return null;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: 'ai-lean-context: output it stored for this session',
    },
  };
}

function refuseBigRead(input) {
  const cfg = loadConfig().read;
  const ti = input.tool_input || {};
  if (!cfg.enabled || !ti.file_path || ti.limit || ti.offset) return null;
  if (cfg.skipExtensions.includes(path.extname(ti.file_path).toLowerCase())) return null;
  let size;
  try {
    size = fs.statSync(ti.file_path).size;
  } catch {
    return null;
  }
  if (size <= cfg.maxFileBytes) return null;
  addStat({ kind: 'read', session: input.session_id, blocked: 1, orig: size });
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `ai-lean-context: ${path.basename(ti.file_path)} is ${(size / 1024).toFixed(0)} KB. Use Grep to find what you need, or Read with offset and limit (for example limit 200). Whole-file reads are refused above ${Math.round(cfg.maxFileBytes / 1024)} KB.`,
    },
  };
}

function textOf(resp) {
  if (typeof resp === 'string') return resp;
  const blocks = Array.isArray(resp) ? resp : resp && Array.isArray(resp.content) ? resp.content : null;
  if (!blocks) return null;
  if (!blocks.every((b) => b && b.type === 'text' && typeof b.text === 'string')) return null;
  return blocks.map((b) => b.text).join('\n');
}

function mcpPost(input) {
  const cfg = loadConfig().mcp;
  if (!cfg.enabled) return null;
  const resp = input.tool_response;
  const text = textOf(resp);
  if (text === null || text.length <= cfg.maxChars) return null;
  const dir = sessionDir(input.session_id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${Date.now()}-${slug(input.tool_name || 'mcp')}.txt`);
  fs.writeFileSync(file, text);
  const short =
    `[ai-lean-context] The result had ${text.length} characters; it is kept in ${fwd(file)} (search it with the Grep tool or read parts with Read offset/limit; do not read it whole).\n` +
    `--- start ---\n${text.slice(0, cfg.headChars)}\n--- end ---\n${text.slice(-cfg.tailChars)}`;
  let updated;
  if (typeof resp === 'string') updated = short;
  else if (Array.isArray(resp)) updated = [{ type: 'text', text: short }];
  else updated = { ...resp, content: [{ type: 'text', text: short }] };
  addStat({ kind: 'mcp', session: input.session_id, tool: input.tool_name, orig: text.length, shown: short.length });
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedMCPToolOutput: updated } };
}

function removeOlderThan(dir, days) {
  try {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      if (Date.now() - fs.statSync(p).mtimeMs > days * 24 * 3600 * 1000) fs.rmSync(p, { recursive: true, force: true });
    }
  } catch {
    // nothing stored yet
  }
}

function sessionStart(input = {}) {
  const cfg = loadConfig();
  removeOlderThan(path.join(storeRoot(), 'sessions'), cfg.keepDays);
  removeOlderThan(path.join(storeRoot(), 'state'), cfg.keepStateDays);
  pruneSnapshots(cfg.handoff.pointerDays * 24 * 3600 * 1000);
  // The next prompt can already be over the limit again, so autoHandoff cannot see the compaction from the size alone.
  if (input.source === 'compact') writeSession(input.session_id, { last: 0, midMark: 0, promptTokens: 0 });
  if (input.source === 'startup' || input.source === 'clear') saveLostSessions(input);
  const record = input.source === 'compact' ? readSession(input.session_id).beforeCompact : '';
  // One hook text for both, so a fully loaded handoff leaves room for the rule.
  const rule = delegateRule(input.source, cfg.delegate);
  const room = Math.min(cfg.handoff.maxChars, HOOK_TEXT_CAP - rule.length - 2);
  const { text: picked, initialUserMessage } = autoPickup(input, Date.now(), { ...cfg.handoff, maxChars: room });
  const kept = record ? `ai-lean-context: the last requests, the last reply and the edited files from before this compaction are in ${record}; open it only if the summary above lacks a detail.` : '';
  const text = [rule, picked, kept].filter(Boolean).join('\n\n');
  if (!text && !initialUserMessage) return null;
  const out = { hookEventName: 'SessionStart' };
  if (text) out.additionalContext = text;
  if (initialUserMessage) out.initialUserMessage = initialUserMessage;
  return { hookSpecificOutput: out };
}

// PreCompact: what the hook prints becomes instructions for the compaction summary (documented, max 10,000 characters).
function preCompact(input = {}) {
  const cfg = loadConfig().handoff;
  // Kept for the clear that follows: the compaction takes Claude's last reply out of reach (scripts/autoclear.js).
  if (input.transcript_path) writeSession(input.session_id, { compactReply: lastReply(input.transcript_path) });
  let file = '';
  if (cfg.compactRecord) {
    try {
      file = compactRecord(input);
    } catch {
      // the compaction goes on without the record
    }
    writeSession(input.session_id, { beforeCompact: file });
  }
  if (!cfg.compactGuide) return null;
  return { rawText: `${COMPACT_GUIDE}\n${topicGuide(input.session_id || 'unknown', projectRoot(input.cwd))}` };
}

const compactSaves = () => {
  const cfg = loadConfig().handoff;
  return cfg.compactHandoff && cfg.autoHandoff === 'auto';
};

const RETRY_MS = 2 * 60 * 1000;

// Before a compaction (hooks/auto-clear.ts): what to ask the fork, or {} when there is nothing to write.
function compactPlan(input = {}) {
  const id = input.session_id || 'unknown';
  const { transcript } = readSession(id);
  if (transcript) snapshot({ ...input, transcript_path: transcript }); // a handoff that Claude saved in this turn has set the topic
  const state = readSession(id);
  // A compaction that did not finish is tried again: the handoff of a moment ago still holds (PostCompact resets the mark).
  if (state.savedAhead && Date.now() - state.savedAhead < RETRY_MS) return {};
  writeSession(id, { savedAhead: 0 });
  if (!compactSaves()) return {};
  // Between turns, with Claude's own handoff of the last turn up to date: keep it, and pay for no second one.
  if (isCurrent(state)) {
    writeSession(id, { savedAhead: Date.now(), compactedAt: Date.now() });
    return {};
  }
  return { prompt: handoffPrompt(id, { root: state.project || projectRoot(input.cwd) }) };
}

function compactSave(input = {}) {
  const id = input.session_id || 'unknown';
  const file = compactHandoff({ ...input, transcript_path: readSession(id).transcript }, Date.now(), true);
  if (file) writeSession(id, { savedAhead: Date.now() });
  return { saved: Boolean(file) };
}

// The compaction did not happen: nothing to clear for.
function compactCancel(input = {}) {
  writeSession(input.session_id, { savedAhead: 0, compactedAt: 0 });
  return {};
}

// PostCompact: without a handoff from before the compaction (no module, or no answer), the summary becomes the handoff.
function postCompact(input = {}) {
  if (readSession(input.session_id).savedAhead) writeSession(input.session_id, { savedAhead: 0 });
  else if (compactSaves()) compactHandoff(input);
  return null;
}

const COMPACT_GUIDE = [
  'Write the summary with these sections, concrete and short (bullets, no pasted output), each under a "## " heading with the number and name given here:',
  '1. Goal: what is being done, why, and what "done" looks like.',
  '2. Files changed: every file edited or created, as path with a few words on what changed.',
  '3. Decisions made: choices already settled and the user\'s rulings, each as "chose A because X; rejected B because Y"; include what was deliberately NOT done.',
  '4. Technical state: root causes, exact commands and ports that matter, the last build/test/lint result as a number, traps (code that looks wrong but is deliberate).',
  '5. Next steps: ordered, the first item is where to continue; split into "Claude continues", "Needs the user", "Not verified".',
  'Keep exact file paths, identifiers and commands. Drop exploration that led nowhere and tool output.',
].join('\n');

const SAVE_WAIT_MS = 40 * 1000; // below the timeout of this hook in hooks.json

function promptSubmit(input) {
  const own = ownText(input.prompt).replace(/\s+/g, ' ');
  if (own && !own.startsWith('/')) writeSession(input.session_id, { lastPrompt: own.slice(0, 300) });
  const { firstSeen } = readSession(input.session_id);
  // The session that was closed a moment ago may still be writing the handoff this message asks for.
  if (!firstSeen && wantsHandoff(input.prompt, input.cwd)) waitForSaves(input.cwd, SAVE_WAIT_MS);
  const { CLAUDE_PID, CLAUDE_CODE_ENTRYPOINT: entrypoint = '', CLAUDE_CODE_EXECPATH: exe } = process.env;
  writeSession(input.session_id, { lastPromptAt: Date.now(), transcript: input.transcript_path || '', cwd: input.cwd, pid: Number(CLAUDE_PID) || 0, entrypoint, ...(exe ? { exe } : {}), closeTries: 0 });
  if (!firstSeen) noteProgram(input.session_id);
  // Both texts go out as one string, so the pickup gets the room the other one leaves.
  const cfg = loadConfig().handoff;
  const save = autoHandoff(input);
  const pickup = topicPickup(input, Date.now(), cfg, Math.min(cfg.maxChars, HOOK_TEXT_CAP - save.length - 2));
  const text = [pickup, save].filter(Boolean).join('\n\n');
  return text ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } } : null;
}

// Stop: silent, except over the context limit with a handoff that is not up to date; then the turn goes on until it is saved.
function stop(input) {
  try {
    snapshot(input);
  } finally {
    writeSession(input.session_id, { lastStopAt: Date.now() });
  }
  const reason = stopReason(input);
  return reason ? { decision: 'block', reason } : null;
}

function toolPost(input) {
  const text = midTurn(input);
  return text ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } } : null;
}

function sessionEnd(input) {
  onSessionEnd(input); // first: Claude Code may stop this hook after 1.5 seconds
  try {
    snapshot(input);
  } catch {
    // the last Stop already wrote one
  }
  noteCleared(input);
  try {
    fs.rmSync(sessionDir(input.session_id), { recursive: true, force: true });
  } catch {
    // already gone
  }
  return null;
}

const handlers = {
  'bash-pre': bashPre,
  'read-pre': readPre,
  'mcp-post': mcpPost,
  'tool-post': toolPost,
  'session-start': sessionStart,
  'prompt-submit': promptSubmit,
  'pre-compact': preCompact,
  'post-compact': postCompact,
  'compact-plan': compactPlan,
  'compact-save': compactSave,
  'compact-cancel': compactCancel,
  stop,
  'session-end': sessionEnd,
  'clear-check': (input) => decide(input),
  'switch-save': (input) => switchSave(input),
  'end-plan': (input) => endPlan(input),
  'end-save': (input) => endSave(input),
  'clear-link': (input) => link(input),
};

function main() {
  const handler = handlers[process.argv[2]];
  if (!handler || process.env[GUARD]) return;
  try {
    const out = handler(readInput());
    if (out && out.rawText) process.stdout.write(out.rawText);
    else if (out) process.stdout.write(JSON.stringify(out));
  } catch {
    // a hook must never break the session: on any error, change nothing
  }
}

if (require.main === module) main();

module.exports = { wrapCommand, bashPre, readPre, mcpPost, toolPost, sessionStart, promptSubmit, preCompact, postCompact, compactPlan, compactSave, compactCancel, stop, sessionEnd };
