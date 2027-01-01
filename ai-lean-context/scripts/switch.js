'use strict';
// One topic per session. Decides for every message the user sends whether the session is cleared before it (called by
// hooks/auto-clear.ts): because the handoff is saved and the context is large (scripts/autoclear.js), or because the message turns
// to another topic. A change of topic is found in this order: a [topic: name] tag; the name of another handoff; else a small model
// compares the message with the work so far. A tag is an order. The other two are only a suspicion: a fork that reads the whole
// conversation confirms it, and writes the handoff of the work that ends in the same answer. In doubt the session goes on.
const { loadConfig, readSession, writeSession } = require('./lib');
const { handoffDir, isContinue, listHandoffs, otherTopic, ownText, projectRoot, sameProject, topicTag } = require('./handoff');
const { contextTokens, handoffTime, savedThisTurn, startTokens } = require('./autosave');
const { check, lastReply } = require('./autoclear');
const { lastRequests } = require('./compact-record');
const { handoffPrompt, mayBeNothing, parseTopics, saveTopics } = require('./topics');
const { snapshot } = require('./snapshot');

const MIN_WORDS = 4;
// The labels say what they mean, because the classifier sees nothing else of the question.
const SAME = 'goes on with the work so far, or unclear';
const OTHER = 'starts unrelated work on something else';

const savesAlone = (cfg) => cfg.autoHandoff === 'auto' && cfg.compactHandoff;

/** True when Claude's own handoff covers the whole conversation, so that no second one has to be paid for. */
const isCurrent = (state) =>
  state.lastStopAt >= state.lastPromptAt && savedThisTurn(state) && !state.snapFile && handoffTime(state) !== state.compactedMtime;

/** True when nothing happened since the last save, whoever wrote it, or when a look at the conversation found nothing to keep. */
function isCovered(state) {
  if (state.nothingAt >= state.lastPromptAt || isCurrent(state)) return true;
  return savedThisTurn(state) && !state.snapFile && !(state.workedAt >= state.compactedAt);
}

/** True when a session that ends leaves edits or enough conversation that no handoff covers. */
const hasUnsavedWork = (state, cfg) =>
  Boolean(state.transcript && state.lastPromptAt) && !isCovered(state) && Boolean(state.snapFile || grown(state) >= cfg.switchMinTokens);

/** Tokens that the conversation added to what the session began with (system prompt, instruction files, a loaded handoff). */
function grown(state) {
  const start = startTokens(state.transcript);
  return start ? contextTokens(state.transcript) - start : 0;
}

/** What the small model compares: the work so far in a few lines, and the new message. */
function question(state, current, message) {
  let requests = [];
  try {
    requests = lastRequests(state.transcript).slice(-4).map((r) => r.slice(0, 300));
  } catch {
    // no transcript: the goal has to do
  }
  const reply = lastReply(state.transcript, 700);
  return [
    'A user works with a coding assistant. Does the NEW MESSAGE go on with the WORK SO FAR?',
    'It goes on when it answers the assistant, asks about the work, corrects it, or asks for a next step or a related change, also in short or vague words. It starts unrelated work only when it names another feature, bug, tool or subject that has nothing to do with the work so far.',
    '',
    `WORK SO FAR: ${[state.topic, current.goal].filter(Boolean).join(': ').slice(0, 300) || '(see the requests)'}`,
    'Last requests of the user, oldest first:',
    ...requests.map((r) => `- ${r}`),
    `End of the assistant's last reply: ${reply.replace(/\s+/g, ' ') || '(none)'}`,
    '',
    `NEW MESSAGE: ${message.slice(0, 1000)}`,
  ].join('\n');
}

/**
 * Answers the module about one message:
 *   { clear: true, notice }          clear now, then send the message again
 *   { classify: { text, labels } }   ask the small model first, then call again with its `label`
 *   { fork, judge, target }          let the fork answer this prompt, then call switchSave
 *   { clear: false, why }            the message goes to the current session
 */
function decide(input, now = Date.now()) {
  const id = String(input.session_id || 'unknown');
  const base = check(input, now);
  const cfg = loadConfig().handoff;
  if (readSession(id).switchTo) writeSession(id, { switchTo: null });
  if (base.isFinal || cfg.topicSwitch === 'off' || !savesAlone(cfg)) return base;

  const state = readSession(id);
  const prompt = String(input.prompt || '').trim();
  const own = ownText(prompt);
  const root = state.project || projectRoot(input.cwd);
  const rows = listHandoffs({ root, strict: true }).filter((r) => now - r.mtime <= cfg.pointerDays * 24 * 3600 * 1000);
  const current = rows.find((r) => r.name === state.topic) || { name: state.topic || '', goal: state.lastPrompt || '' };

  const tag = topicTag(prompt);
  if (tag && tag === String(state.topic || '').toLowerCase()) return base;
  const named = tag ? null : otherTopic(own, current, rows);
  // The handoff is saved and the session is cleared anyway: the first message of the new one picks its handoff (topicPickup).
  if (base.clear && (tag || named)) return base;

  if (!tag && !named) {
    const isPlain = own && !own.startsWith('/') && !isContinue(own) && own.split(/\s+/).length >= MIN_WORDS;
    if (cfg.topicSwitch !== 'auto' || !isPlain) return base;
    if (!base.clear && grown(state) < cfg.switchMinTokens) return base;
    if (input.label === undefined) return { ...base, classify: { text: question(state, current, own), labels: [SAME, OTHER] } };
    if (input.label !== OTHER) return base;
    if (base.clear) {
      // Nobody has confirmed it with the whole conversation: the new session gets a note on how to load the old work.
      writeSession(id, { switchTo: { name: '', isSure: false } });
      return base;
    }
  }

  const target = tag || (named ? named.name : '');
  const isSaved = isCurrent(state);
  if (tag && isSaved) return switchNow(id, tag);
  return {
    clear: false,
    fork: handoffPrompt(id, { kind: 'topic', root, message: tag ? '' : own, save: !isSaved }),
    judge: !tag,
    target,
  };
}

/** Notes where the message goes, for the new session (autoclear.js link), and the text the user sees. */
function switchNow(id, name) {
  const { topic } = readSession(id);
  writeSession(id, { switchTo: { name, isSure: true } });
  return {
    clear: true,
    notice: `ai-lean-context: your message turns to ${name ? `the topic "${name}"` : 'another topic'}.${topic ? ` The work on "${topic}" is saved.` : ''} Starting a clean session and sending your message again. The old conversation stays available through /resume.`,
  };
}

/** The fork's answer to decide(): saves the work that ends and says whether to clear. Without a usable answer: no clear. */
function switchSave(input) {
  const id = String(input.session_id || 'unknown');
  const answer = parseTopics(input.summary);
  const no = (why) => ({ clear: false, why });
  if (input.judge && (answer.same || !answer.next)) return no('the message goes on with the work');
  const before = readSession(id);
  const root = before.project || projectRoot(input.cwd);
  if (!isCurrent(before)) {
    const files = answer.topics.length ? saveTopics({ ...input, transcript_path: before.transcript }, input.summary, 'topic') : [];
    if (!files.length && !(answer.nothing && mayBeNothing(before))) return no('the work could not be saved');
    if (!files.length) writeSession(id, { nothingAt: Date.now() });
  }
  const { topic } = readSession(id);
  let name = input.judge ? '' : input.target;
  if (input.judge && answer.next !== 'new') {
    const row = listHandoffs({ root, strict: true }).find((r) => r.name.toLowerCase() === answer.next || r.name === input.target);
    name = row ? row.name : '';
    if (name && name === topic && answer.topics.length < 2) return no('the message stays on the topic');
  }
  return switchNow(id, name);
}

/** Before a /clear the user typed: what to ask the fork, or {} when the work is saved or there is too little of it. */
function endPlan(input) {
  const id = String(input.session_id || 'unknown');
  const cfg = loadConfig().handoff;
  let state = readSession(id);
  if (!cfg.saveOnClear || !savesAlone(cfg) || !state.transcript || !state.lastPromptAt) return {};
  snapshot({ ...input, transcript_path: state.transcript });
  state = readSession(id);
  if (!hasUnsavedWork(state, cfg)) return {};
  return { fork: handoffPrompt(id, { kind: 'clear', root: state.project || projectRoot(input.cwd) }) };
}

function endSave(input) {
  const state = readSession(input.session_id);
  const { transcript } = state;
  const answer = parseTopics(input.summary);
  if (!answer.topics.length) {
    if (answer.nothing && mayBeNothing(state)) writeSession(input.session_id, { nothingAt: Date.now() });
    return { saved: false };
  }
  const files = saveTopics({ ...input, transcript_path: transcript }, input.summary, 'clear');
  return { saved: files.length > 0, names: files.map((f) => f.slice(handoffDir().length + 1, -3)) };
}

module.exports = { OTHER, SAME, decide, endPlan, endSave, hasUnsavedWork, isCurrent, switchSave };
