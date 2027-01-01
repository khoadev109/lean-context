'use strict';
// Before a compaction: a record copied from the transcript by this script, not written by Claude (a hook cannot make Claude write
// before the compaction starts). It keeps the last requests, the last reply and the edited files in the words they had.
const fs = require('node:fs');
const { fwd, readSession, writeSession } = require('./lib');
const { handoffDir, ownText, projectRoot } = require('./handoff');
const { snapshot } = require('./snapshot');
const { saveTopics } = require('./topics');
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
    'Copied from the transcript by an ai-lean-context hook just before a compaction. Not a handoff: no decisions, no next steps.',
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

/**
 * The handoff of a compaction: the fork's answer before it (`ahead`), else the summary after it. Marks the session, so that the next
 * message starts in a clean session with it (scripts/autoclear.js). Returns the path of the handoff of the latest work, or ''.
 */
function compactHandoff(input, now = Date.now(), ahead = false) {
  const [file] = saveTopics(input, input.compact_summary, ahead ? 'compaction' : 'summary', now);
  if (!file) return '';
  const id = String(input.session_id || 'unknown');
  // A /compact typed by the user runs between turns: the session counts as finished.
  writeSession(id, { compactedAt: now, compactedMtime: fs.statSync(file).mtimeMs, ...(input.trigger === 'manual' ? { lastStopAt: Date.now() } : {}) });
  return file;
}

module.exports = { compactRecord, compactHandoff, lastRequests };
