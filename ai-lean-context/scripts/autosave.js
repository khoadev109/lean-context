'use strict';
// Auto handoff: a UserPromptSubmit hook reads the real context size from the session transcript and, once it passes
// a threshold, tells Claude to call the handoff skill. Clearing is done by scripts/autoclear.js, or by the user where that is off.
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig, readSession, writeSession } = require('./lib');
const { handoffDir, listHandoffs, projectRoot } = require('./handoff');

/** Context size after the last assistant message of the main conversation (or after a compaction that came later), or 0 when unknown. */
function contextTokens(transcriptPath) {
  let text = '';
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 768 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
      if (size > len) text = text.slice(text.indexOf('\n') + 1); // first line is cut: drop it
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 0;
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"') && !lines[i].includes('"compact_boundary"')) continue;
    try {
      const rec = JSON.parse(lines[i]);
      // Compacted and no answer yet: the sizes above this line are those of the old conversation.
      if (rec && rec.subtype === 'compact_boundary' && !rec.isSidechain) return (rec.compactMetadata || {}).postTokens || 0;
      const u = rec && rec.message && rec.message.usage;
      if (!u || rec.isSidechain) continue;
      return (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0);
    } catch {
      // a line that is not JSON: keep looking
    }
  }
  return 0;
}

/** Context size of the first request of the conversation: what was there before any work. 0 when unknown. */
function startTokens(transcriptPath) {
  let text = '';
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 2 * 1024 * 1024));
      fs.readSync(fd, buf, 0, buf.length, 0);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 0;
  }
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"')) continue;
    try {
      const rec = JSON.parse(line);
      const u = rec.message && rec.message.usage;
      if (u && !rec.isSidechain) return (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    } catch {
      // a line that is not JSON: keep looking
    }
  }
  return 0;
}

const k = (n) => `${Math.round(n / 1000)}k`;

// A turn that started over the limit was already told to save at its end; it is asked again in the middle once it grew this much.
const MID_GROWTH = 20000;

/** When the handoff of this session's topic was last saved, or 0. */
function handoffTime(state) {
  try {
    return state.topic ? fs.statSync(path.join(handoffDir(), `${state.topic}.md`)).mtimeMs : 0;
  } catch {
    return 0;
  }
}

/** True when the handoff of this session's topic was saved after the last message was sent. */
const savedThisTurn = (state) => Boolean(state.lastPromptAt) && handoffTime(state) >= state.lastPromptAt;

// As many names as the handoff skill prints (handoff.js context --names).
const MAX_NAMES = 20;

/** What Claude has to know to choose the name: one handoff per topic, and the saved handoffs of this project, so that known work goes into its own file. */
function knownNames(cwd) {
  const names = listHandoffs({ root: projectRoot(cwd), strict: true }).slice(0, MAX_NAMES).map((r) => r.name);
  const several = ' If this session worked on several topics, save each in its own handoff, the latest work last.';
  return several + (names.length ? ` Existing handoffs of this project: ${names.join(', ')}. If the work belongs to one of them, use that name and not a new one; do not reuse a name for another topic.` : '');
}

const skillName = (state) => (state.topic ? ` with "${state.topic}" as its argument (another short lowercase-dash name if the work moved to another topic)` : ' with a short lowercase-dash topic name as its argument');

/**
 * PostToolUse: a long turn can grow past the limit, up to the compaction, without any new message. Returns the text that makes
 * Claude save in the middle of the turn, or ''.
 */
function midTurn(input) {
  const cfg = loadConfig().handoff;
  if (cfg.autoHandoff !== 'auto' || !input.transcript_path || input.agent_id || input.agent_type) return '';
  const tool = input.tool_input || {};
  if (input.tool_name === 'Skill' && /(^|:)(handoff|pickup)$/.test(tool.skill || '')) return '';
  // Work after a compaction is not in the handoff written before it (stopReason).
  if (readSession(input.session_id || 'unknown').compactedAt) writeSession(input.session_id || 'unknown', { workedAt: Date.now() });
  const tokens = contextTokens(input.transcript_path);
  if (tokens < cfg.autoSaveTokens) return '';
  const id = input.session_id || 'unknown';
  const state = readSession(id);
  if (state.promptTokens >= cfg.autoSaveTokens && tokens - state.promptTokens < MID_GROWTH) return '';
  if (state.midMark && tokens < state.midMark + cfg.reminderStepTokens) return '';
  writeSession(id, { midMark: tokens });
  if (savedThisTurn(state)) return ''; // saved already: ask again only after the next step
  return [
    `ai-lean-context: the context grew to about ${k(tokens)} tokens (limit ${k(cfg.autoSaveTokens)}) in the middle of this turn, and a compaction would lose detail.`,
    `Before your next step, call the Skill tool with skill "ai-lean-context:handoff"${skillName(state)}.${knownNames(input.cwd)} Then go on with the task at once: do not stop, do not ask, and do not report the save separately.`,
  ].join(' ');
}

/** Stop: over the limit, the turn does not end before the handoff is up to date; the next message then starts in a clean session. */
function stopReason(input) {
  const cfg = loadConfig().handoff;
  if (cfg.autoHandoff !== 'auto' || !input.transcript_path || input.stop_hook_active) return '';
  const tokens = contextTokens(input.transcript_path);
  const state = readSession(input.session_id || 'unknown');
  const clears = Boolean(state.autoClearReady && cfg.autoClear);
  // After a compaction the next message starts in a clean session, whatever the size.
  const compacted = Boolean(cfg.compactHandoff && state.compactedAt && clears);
  if (tokens < cfg.autoSaveTokens && !compacted) return '';
  // Claude went on working after the compaction and the handoff is still the one the hook wrote.
  const draft = compacted && state.workedAt >= state.compactedAt && handoffTime(state) === state.compactedMtime;
  if (savedThisTurn(state) && !state.snapFile && !draft) return '';
  return [
    tokens < cfg.autoSaveTokens
      ? 'ai-lean-context: the conversation was compacted and the handoff does not cover the work since then.'
      : `ai-lean-context: the context is about ${k(tokens)} tokens (limit ${k(cfg.autoSaveTokens)}) and the handoff does not cover the latest work.`,
    `Call the Skill tool with skill "ai-lean-context:handoff"${skillName(state)} now.${knownNames(input.cwd)}`,
    clears
      ? 'Then tell the user in one line that the work is saved and that their next message starts in a clean session by itself; keep any question you just asked them.'
      : 'Then tell the user in one line to type /clear; keep any question you just asked them.',
  ].join(' ');
}

/** Context text for a UserPromptSubmit hook, or '' for none. */
function autoHandoff(input) {
  const cfg = loadConfig().handoff;
  if (!cfg.autoHandoff || cfg.autoHandoff === 'off' || !input.transcript_path) return '';
  const prompt = String(input.prompt || '').trim();
  if (/^\/(clear|compact|ai-lean-context:|handoff|pickup)/i.test(prompt)) return '';
  const tokens = contextTokens(input.transcript_path);
  const id = input.session_id || 'unknown';
  const state = readSession(id);
  writeSession(id, { promptTokens: tokens, midMark: 0 });
  if (tokens < cfg.autoSaveTokens) {
    if (state.last) writeSession(id, { last: 0 }); // the context shrank: arm again
    return '';
  }
  // A mark far above the current size is from before the context shrank (hook.js clears it on a compaction; this covers a rewind).
  const last = tokens < state.last - cfg.reminderStepTokens ? 0 : state.last;
  if (last && tokens < last + cfg.reminderStepTokens) return '';
  writeSession(id, { last: tokens });

  const known = knownNames(input.cwd);
  const topic = state.topic ? ` The topic of this session is "${state.topic}": use that name unless the work moved to another topic.` : '';
  if (cfg.autoHandoff === 'suggest') {
    return `ai-lean-context: the context is now about ${k(tokens)} tokens, so every turn is getting expensive. After you answer this message, add one line suggesting the user save a handoff (/ai-lean-context:handoff <topic>), then /clear.`;
  }
  return [
    `ai-lean-context: the context is now about ${k(tokens)} tokens (limit ${k(cfg.autoSaveTokens)}), so every further turn costs more.`,
    'Do what the user asks in this message first. Then, as the last step of this turn, call the Skill tool with skill "ai-lean-context:handoff" and a short lowercase-dash topic name for the current work as its argument (for example fix-crm-pages),',
    state.autoClearReady && cfg.autoClear
      ? `and after it finishes tell the user in one line that the work is saved and that their next message starts in a clean session by itself with this handoff loaded: they do not have to type /clear. Do not ask for permission first.${topic}${known}`
      : `and after it finishes tell the user in one line to type /clear: the handoff is reloaded automatically in the new session. Do not ask for permission first.${topic}${known}`,
    'If the user\'s message is clearly a different topic from the work so far, name the handoff after the work so far.',
  ].join(' ');
}

module.exports = { contextTokens, startTokens, autoHandoff, midTurn, stopReason, savedThisTurn, handoffTime };
