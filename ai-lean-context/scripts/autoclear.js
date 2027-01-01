'use strict';
// Automatic /clear. Settings hooks cannot run a slash command, but the plugin's module (hooks/auto-clear.ts) can.
// The module asks `check` about every message the user sends, slash commands and skills included. When the last turn ended with a
// saved handoff and the context is large (or was compacted, or its prompt cache has expired), the module drops the message, runs /clear, calls `link`
// for the new session and sends the same message (or runs the same command) again; topicPickup then loads the handoff and the last
// reply. When anything is in doubt: no clear.
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig, readSession, writeSession } = require('./lib');
const { handoffDir } = require('./handoff');
const { contextTokens } = require('./autosave');

const REPLY_CHARS = 3000;
const SHORT_REPLY_CHARS = 600;
const TAIL_BYTES = 2 * 1024 * 1024;
// Commands that act on the current conversation, or on the handoffs themselves: clearing before them would defeat them.
const KEEP = /^\s*\/(clear|compact|resume|rewind|btw|context|exit|quit|handoffs?|pickup|ai-lean-context:[\w-]+)(?![\w:-])/i;

/** Text Claude wrote since the user's last message (the end of it), so a short answer such as "yes" still makes sense after the clear. */
function lastReply(transcriptPath, max = REPLY_CHARS) {
  let lines;
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, TAIL_BYTES));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      lines = buf.toString('utf8').split('\n');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
  const texts = [];
  let length = 0;
  for (let i = lines.length - 1; i >= 0 && length < max; i--) {
    let rec;
    try {
      rec = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!rec || rec.isSidechain || !rec.message) continue;
    const content = rec.message.content;
    if (rec.type === 'user') {
      const isToolResult = Array.isArray(content) && content.some((p) => p && p.type === 'tool_result');
      if (!rec.isMeta && !isToolResult) break; // the user's message: the turn starts here
      continue;
    }
    if (rec.type !== 'assistant' || !Array.isArray(content)) continue;
    const text = content.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n').trim();
    if (text) {
      texts.unshift(text);
      length += text.length + 2;
    }
  }
  const all = texts.join('\n\n');
  return all.length > max ? `[...] ${all.slice(-max)}` : all;
}

/** Decides whether the message the user just sent should start in a clean session: { clear, topic, notice } or { clear: false, why }. */
function check(input, now = Date.now()) {
  const id = String(input.session_id || 'unknown');
  const cfg = loadConfig().handoff;
  const no = (why) => ({ clear: false, why });
  // isFinal: also no change of topic (scripts/switch.js) clears the session before this message.
  const never = (why) => ({ clear: false, why, isFinal: true });
  const on = Boolean(cfg.autoClear && cfg.autoPickup && cfg.topicPickup && cfg.autoSnapshot);
  const state = readSession(id);
  // autosave.js words its instruction by this mark: without a running module the user still has to type /clear.
  if (Boolean(state.autoClearReady) !== on) writeSession(id, { autoClearReady: on });
  if (!on) return never('switched off');
  const prompt = String(input.prompt || '');
  if (/^\s*[!#]/.test(prompt) || KEEP.test(prompt)) return never('a command that needs this session');
  if (!state.transcript || !state.lastPromptAt || !(state.lastStopAt >= state.lastPromptAt)) return never('no finished turn');
  if (!state.topic) return no('no handoff');
  if (state.snapFile) return no('edits after the handoff');
  let savedAt = 0;
  try {
    savedAt = fs.statSync(path.join(handoffDir(), `${state.topic}.md`)).mtimeMs;
  } catch {
    return no('no handoff');
  }
  if (savedAt < state.lastPromptAt) return no('the handoff is older than the last turn');
  const tokens = contextTokens(state.transcript);
  const cold = now - state.lastStopAt >= cfg.coldMinutes * 60 * 1000 && tokens >= cfg.coldMinTokens;
  const compacted = Boolean(cfg.compactHandoff && state.compactedAt);
  if (tokens < cfg.autoSaveTokens && !cold && !compacted) return no('the context is small');
  return {
    clear: true,
    topic: state.topic,
    notice: `ai-lean-context: the handoff "${state.topic}" is saved. Starting a clean session and sending your message again. The old conversation stays available through /resume.`,
  };
}

/**
 * Tells the new session what to load with its first message: the handoff and the last reply, or after a change of topic
 * (`switchTo`, scripts/switch.js) the other handoff, if there is one, and only how to get back to the work before.
 */
function link(input) {
  const old = readSession(input.from);
  const to = old.switchTo || null;
  if (!input.session_id || input.session_id === input.from || (!old.topic && !to)) return { linked: false };
  writeSession(input.from, { compactedAt: 0, switchTo: null }); // done: a resume of the old session is not cleared again for the same compaction
  const reply = to && to.isSure ? '' : lastReply(old.transcript, to ? SHORT_REPLY_CHARS : REPLY_CHARS) || (old.compactedAt && old.compactReply) || '';
  writeSession(input.session_id, { cleared: { topic: old.topic || '', snapFile: '', auto: true, reply, ...(to ? { to } : {}) }, autoClearReady: true });
  return { linked: true };
}

module.exports = { check, link, lastReply };
