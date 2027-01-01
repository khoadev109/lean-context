'use strict';
// Auto snapshot: a Stop hook (also run at SessionEnd, for a turn the user interrupted) that writes which files the session edited and `git diff --stat` to <handoff dir>/<topic>/auto.md.
// It costs no tokens (Claude is not involved). The file exists only while the session has edits that no handoff covers:
// it is the safety net for a /clear without a handoff, never a replacement for one.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fwd, loadConfig, readSession, storeRoot, writeSession } = require('./lib');
const { handoffDir, handoffName, projectRoot } = require('./handoff');

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const MAX_FILES = 40;
const MAX_READ = 64 * 1024 * 1024;

const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const inside = (file, dir) => file.toLowerCase().startsWith(`${dir.toLowerCase().replace(/\/+$/, '')}/`);

/** Name of the handoff when `file` is `<handoff dir>/<name>.md`, else ''. */
function handoffOf(file) {
  const m = /^(.*)\/([^/]+)\.md$/i.exec(file);
  return m && same(m[1], handoffDir()) ? m[2] : '';
}

/** Files that are not work: the plugin store, temp files, Claude's own folder (memory, settings); a file of the open project always counts. */
function ignored(file, project) {
  if (inside(file, project)) return false;
  return [handoffDir(), fwd(storeRoot()), fwd(os.tmpdir()), fwd(path.join(os.homedir(), '.claude'))].some((d) => inside(file, d));
}

/**
 * Reads the part of the transcript that was not read before and updates the notes:
 * { file, offset, edits: { path: { n, t, id } } }. Also returns `active` (a tool ran since the last call) and `topic`: the handoff
 * saved or picked up last, else the current `topic`.
 */
function scan(notes, transcriptPath, now, project, topic = '') {
  const size = fs.statSync(transcriptPath).size;
  const fresh = !notes || notes.file !== transcriptPath || notes.offset > size;
  const out = fresh ? { file: transcriptPath, offset: Math.max(0, size - MAX_READ), edits: {} } : { ...notes, edits: { ...notes.edits } };
  const buf = Buffer.alloc(size - out.offset);
  const fd = fs.openSync(transcriptPath, 'r');
  try {
    fs.readSync(fd, buf, 0, buf.length, out.offset);
  } finally {
    fs.closeSync(fd);
  }
  const end = buf.lastIndexOf(10) + 1; // a line that is still being written is read next time
  out.offset += end;
  out.active = false;
  out.topic = topic;
  for (const line of buf.toString('utf8', 0, end).split('\n')) {
    if (!line.includes('"tool_use"')) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const content = rec.message && rec.message.content;
    if (rec.type !== 'assistant' || rec.isSidechain || !Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || part.type !== 'tool_use' || !part.id) continue; // other records repeat a call without its id
      out.active = true;
      const input = part.input || {};
      if (part.name === 'Skill' && /(^|:)(handoff|pickup)$/.test(input.skill || '') && String(input.args || '').trim()) {
        out.topic = handoffName(input.args);
        continue;
      }
      const file = fwd(input.file_path || input.notebook_path || '');
      if (!file) continue;
      const name = handoffOf(file);
      if (EDIT_TOOLS.has(part.name)) {
        if (name) out.topic = name;
        else if (!ignored(file, project)) {
          const old = out.edits[file] || { n: 0 };
          if (old.id !== part.id) out.edits[file] = { n: old.n + 1, t: Date.parse(rec.timestamp) || now, id: part.id };
        }
      } else if (part.name === 'Read' && name && !out.topic) out.topic = name;
    }
  }
  return out;
}

function gitRoot(file) {
  const root = projectRoot(path.dirname(file));
  return fs.existsSync(path.join(root, '.git')) ? root : '';
}

function git(root, args) {
  const r = spawnSync('git', ['-C', root, '-c', 'core.quotepath=off', ...args], {
    encoding: 'utf8',
    timeout: 4000,
    windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, // never take the index lock while the user works
  });
  return r.status === 0 ? r.stdout.trimEnd() : '';
}

/** Markdown lines for the edited files, grouped by repository, with `git diff --stat` of just those files. */
function describe(files) {
  const groups = new Map();
  for (const f of files.slice(0, MAX_FILES)) {
    const root = gitRoot(f.path);
    groups.set(root, [...(groups.get(root) || []), f]);
  }
  const lines = [];
  for (const [root, list] of groups) {
    const names = list.map((f) => f.path);
    const untracked = root ? git(root, ['status', '--porcelain', '--untracked-files=all', '--', ...names]).split('\n').filter((l) => l.startsWith('??')) : [];
    const isNew = (f) => untracked.some((l) => same(`${root}/${l.slice(3).replace(/^"|"$/g, '')}`, f.path));
    lines.push('', `### ${root || 'Not in a git repository'}`);
    for (const f of list) lines.push(`- \`${root ? f.path.slice(root.length + 1) : f.path}\` (${f.n} edit${f.n > 1 ? 's' : ''}${root && isNew(f) ? ', new file, not in git yet' : ''})`);
    if (root) {
      const stat = git(root, ['diff', '--stat=120', 'HEAD', '--', ...names]);
      lines.push('', '```', stat || '(git diff --stat HEAD shows nothing for these files: new, committed or reverted)', '```');
    }
  }
  if (files.length > MAX_FILES) lines.push('', `(${files.length - MAX_FILES} more files not listed)`);
  return lines;
}

function removeSnapshot(file) {
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(path.dirname(file)); // only succeeds when nothing else is in the folder
  } catch {
    // the folder holds attachments, or is already gone
  }
}

function sessionOf(file) {
  try {
    return (/^- Session: (\S+)/m.exec(fs.readFileSync(file, 'utf8')) || [])[1] || '';
  } catch {
    return '';
  }
}

/** Stop and SessionEnd hook. Returns the path of the snapshot it wrote, or '' (nothing unsaved, or switched off). */
function snapshot(input, now = Date.now()) {
  if (!loadConfig().handoff.autoSnapshot || !input.transcript_path || !fs.existsSync(input.transcript_path)) return '';
  const id = String(input.session_id || 'unknown');
  const state = readSession(id);
  const root = state.project || projectRoot(input.cwd);
  const { active, topic, ...snap } = scan(state.snap, input.transcript_path, now, root, state.topic);
  const old = state.snapFile || '';

  let savedAt = 0;
  try {
    savedAt = topic ? fs.statSync(path.join(handoffDir(), `${topic}.md`)).mtimeMs : 0;
  } catch {
    // no handoff with this name yet
  }
  const files = Object.entries(snap.edits)
    .filter(([, e]) => e.t > savedAt)
    .map(([p, e]) => ({ path: p, ...e }))
    .sort((a, b) => b.t - a.t);

  const short = id.replace(/[^\w]/g, '').slice(0, 8);
  const dir = `${handoffDir()}/${topic || `session-${short}`}`;
  let file = `${dir}/auto.md`;
  // Another session left unsaved work under the same topic: keep both.
  if (fs.existsSync(file) && sessionOf(file) !== id) file = `${dir}/auto-${short}.md`;

  if (old && (!files.length || old !== file)) removeSnapshot(old);
  if (!files.length) {
    writeSession(id, { snap, topic, snapFile: '' });
    return '';
  }
  writeSession(id, { snap, topic, snapFile: file });
  if (!active && old === file && fs.existsSync(file)) return file; // no tool ran since the last snapshot

  const text = [
    `# Auto snapshot: ${topic || `session ${short}`}`,
    '',
    'Written by the ai-lean-context Stop hook, not by Claude: it lists edits that no handoff covers. It has no decisions and no next steps.',
    `- Project: ${root}`,
    `- Session: ${id}`,
    `- Updated: ${new Date(now).toISOString()}`,
    `- Handoff: ${savedAt ? `${handoffDir()}/${topic}.md (older than these edits)` : 'none'}`,
    `- Transcript: ${fwd(input.transcript_path)} (large: search it, do not read it whole)`,
    `- Last request: ${state.lastPrompt || '(unknown)'}`,
    '',
    `## Files edited with no handoff since (${files.length})`,
    ...describe(files),
    '',
  ].join('\n');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, text);
  if (!state.project) writeSession(id, { project: root });
  return file;
}

module.exports = { snapshot, scan };
