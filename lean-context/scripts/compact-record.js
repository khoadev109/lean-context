'use strict';
// Before a compaction: a record copied from the transcript by this script, not written by Claude (a hook cannot make Claude write
// before the compaction starts). It keeps the last requests, the last reply and the edited files in the words they had.
const fs = require('node:fs');
const { fwd, readSession, writeSession } = require('./lib');
const { handoffDir, handoffName, ownText, projectRoot } = require('./handoff');
const { snapshot } = require('./snapshot');
const { lastReply } = require('./autoclear');

const TAIL_BYTES = 4 * 1024 * 1024;
const REQUESTS = 10;
const REQUEST_CHARS = 700;

/** The last messages the user sent, oldest first. */
function lastRequests(transcriptPath) {
  const fd = fs.openSync(transcriptPath, 'r');
  let lines;
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, TAIL_BYTES));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    lines = buf.toString('utf8').split('\n');
  } finally {
    fs.closeSync(fd);
  }
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < REQUESTS; i--) {
    if (!lines[i].includes('"user"')) continue;
    let rec;
    try {
      rec = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!rec || rec.type !== 'user' || rec.isMeta || rec.isSidechain || rec.isCompactSummary || !rec.message) continue;
    const c = rec.message.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ') : '';
    // A slash command is stored as tags: keep it as the line the user typed. The clears are this plugin's own steps.
    const command = /<command-name>\/?([^<]+)<\/command-name>/.exec(text);
    if (command && command[1] === 'clear') continue;
    const args = (/<command-args>([\s\S]*?)<\/command-args>/.exec(text) || [])[1] || '';
    const own = ownText(command ? `/${command[1]} ${args}` : text).replace(/\s+/g, ' ').trim();
    // A subagent's report and a command's printed output are not requests.
    if (!own || /^<(agent-message|task-notification|local-command)/.test(own)) continue;
    out.unshift(own.length > REQUEST_CHARS ? `${own.slice(0, REQUEST_CHARS)} [...]` : own);
  }
  return out;
}

/** PreCompact. Writes <handoff dir>/<topic>/before-compact.md and returns its path, or ''. */
function compactRecord(input, now = Date.now()) {
  if (!input.transcript_path || !fs.existsSync(input.transcript_path)) return '';
  const id = String(input.session_id || 'unknown');
  snapshot(input, now); // brings the list of edited files up to date
  const state = readSession(id);
  const root = state.project || projectRoot(input.cwd);
  const short = id.replace(/[^\w]/g, '').slice(0, 8);
  const dir = `${handoffDir()}/${state.topic || `session-${short}`}`;
  const file = `${dir}/before-compact.md`;
  const edits = Object.keys((state.snap && state.snap.edits) || {});
  const text = [
    `# Before compaction: ${state.topic || `session ${short}`}`,
    '',
    'Copied from the transcript by a lean-context hook just before a compaction. Not a handoff: no decisions, no next steps.',
    `- Project: ${root}`,
    `- Session: ${id}`,
    `- Time: ${new Date(now).toISOString()} (${input.trigger || 'unknown'} compaction)`,
    `- Transcript: ${fwd(input.transcript_path)} (large: search it, do not read it whole)`,
    '',
    '## Last requests of the user, oldest first',
    ...lastRequests(input.transcript_path).map((r) => `- ${r}`),
    '',
    '## Last reply',
    lastReply(input.transcript_path, 4000) || '(none since the last request)',
    '',
    `## Files edited in this session (${edits.length})`,
    ...edits.slice(-60).map((p) => `- ${p}`),
    '',
  ].join('\n');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

// ---- the compaction summary as a handoff (PostCompact) ----
const MARK = 'Written by a lean-context hook';
const OLD_CHARS = 12000;

/** The question the fork answers before a compaction: the sections of the handoff skill, and what the handoff held so far. */
function handoffPrompt(state) {
  let old = '';
  try {
    old = fs.readFileSync(`${handoffDir()}/${state.topic}.md`, 'utf8').slice(0, OLD_CHARS);
  } catch {
    // nothing saved yet
  }
  return [
    'This conversation is about to be compacted. Write its handoff now: the file a new session gets to continue the work.',
    'You have no tools. Answer at once with the Markdown only, no introduction.',
    'Use exactly these headings, with concrete bullets and no pasted command output, under 8,000 characters in total:',
    '## 1. Goal (what is being done, why, and what "done" looks like)',
    '## 2. Files changed (every file edited or created, as path with a few words)',
    '## 3. Decisions made (settled choices and the user\'s rulings: "chose A because X; rejected B because Y"; what was deliberately not done)',
    '## 4. Technical state (root causes, exact commands and ports, the last build or test result as a number, traps)',
    '## 5. Next steps (ordered, where to continue first; split into "Claude continues", "Needs the user", "Not verified")',
    'Never write secrets, tokens, connection strings or personal data.',
    ...(old ? ['', 'The handoff saved so far is below. Keep what still holds and drop what is done.', '<handoff>', old, '</handoff>'] : []),
  ].join('\n');
}

/** The summary without the compaction's own wrapping: the notes before it and the <summary> tags. */
const cleanSummary = (text) => String(text || '').replace(/<analysis>[\s\S]*?<\/analysis>/g, '').replace(/<\/?summary>/g, '').trim();

const SECTIONS = ['Goal', 'Files changed', 'Decisions made', 'Technical state', 'Next steps'];
const HEADING = new RegExp(`^[ \\t]*(?:#{1,4}[ \\t]*|\\*\\*)?(?:\\d\\.[ \\t]*)?(${SECTIONS.join('|')})(?:\\*\\*)?:?(?:\\*\\*)?[ \\t]*$`, 'gim');

/** The section titles of a summary in the form of a handoff ("## 1. Goal"), however the model wrote them. */
const numberHeadings = (text) =>
  text.replace(HEADING, (line, name) => {
    const i = SECTIONS.findIndex((s) => s.toLowerCase() === name.toLowerCase());
    return `## ${i + 1}. ${SECTIONS[i]}`;
  });

/** Topic for a session that never saved: a few words of the goal, else of the last request, and the session so that no other handoff is overwritten. */
function newTopic(lastPrompt, short) {
  const words = lastPrompt ? handoffName(lastPrompt).split('-').slice(0, 4).join('-').slice(0, 40) : '';
  return `${words && words !== 'handoff' ? words : 'session'}-${short.slice(0, 4)}`;
}

/**
 * Saves a text as <handoff dir>/<topic>.md (the fork's handoff before a compaction, else the summary after it) and marks the session, so that the next message starts in a clean
 * session with it (scripts/autoclear.js). A handoff that Claude wrote earlier is kept as <topic>/previous.md. Returns the path, or ''.
 */
function compactHandoff(input, now = Date.now(), ahead = false) {
  const summary = numberHeadings(cleanSummary(input.compact_summary));
  if (!summary || input.agent_id) return '';
  const id = String(input.session_id || 'unknown');
  const state = readSession(id);
  const root = state.project || projectRoot(input.cwd);
  const stated = (/^## 1\. Goal\s*\n+[-*\s]*(.+)$/m.exec(summary) || [])[1];
  const topic = state.topic || newTopic(stated || state.lastPrompt, id.replace(/[^\w]/g, '') || 'new');
  const file = `${handoffDir()}/${topic}.md`;
  const previous = `${handoffDir()}/${topic}/previous.md`;
  let old = '';
  try {
    old = fs.readFileSync(file, 'utf8');
  } catch {
    // the first handoff of this topic
  }
  if (old && !old.includes(MARK)) {
    fs.mkdirSync(`${handoffDir()}/${topic}`, { recursive: true });
    fs.writeFileSync(previous, old);
  }
  const goal = /^## 1\. Goal$/m.test(summary) ? [] : ['## 1. Goal', `- ${state.lastPrompt || 'Continue the work of the last session.'}`, '', '## Summary of the compaction'];
  const text = [
    `# Handoff: ${topic}`,
    '',
    '## 0. Header',
    `- Project: ${root}`,
    ahead
      ? `- ${MARK} just before a compaction (${input.trigger || 'unknown'}), from the whole conversation, ${new Date(now).toISOString()}.`
      : `- ${MARK} from the summary of a compaction (${input.trigger || 'unknown'}), ${new Date(now).toISOString()}. Claude has not reviewed it.`,
    ...(fs.existsSync(previous) ? [`- The handoff saved before this one: ${previous} (open it only for a detail that is missing here).`] : []),
    '',
    ...goal,
    summary,
    '',
  ].join('\n');
  fs.mkdirSync(handoffDir(), { recursive: true });
  fs.writeFileSync(file, text);
  writeSession(id, { topic, project: root, compactedAt: now, compactedMtime: fs.statSync(file).mtimeMs });
  snapshot(input, now); // the edits made so far are covered by this handoff
  // A /compact typed by the user runs between turns: the session counts as finished.
  if (input.trigger === 'manual') writeSession(id, { lastStopAt: Date.now() });
  return file;
}

module.exports = { compactRecord, compactHandoff, handoffPrompt, lastRequests };
