'use strict';
// Handoff files of the ai-lean-context plugin: where they live, which project they belong to, how to list them.
// CLI: node handoff.js dir | context [--names] | list [--all] [--project <path>] | update <name> (patch on stdin, see update.js)
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HOOK_TEXT_CAP, storeRoot, loadConfig, fwd, readSession, writeSession } = require('./lib');

/** Folder with the handoff files. Config `handoff.dir` wins; else <AI_LEAN_CONTEXT_DIR>/handoff, else ~/.claude/handoff. */
function handoffDir() {
  const cfg = loadConfig().handoff || {};
  if (cfg.dir) return fwd(cfg.dir);
  if (process.env.AI_LEAN_CONTEXT_DIR) return fwd(path.join(process.env.AI_LEAN_CONTEXT_DIR, 'handoff'));
  return fwd(path.join(os.homedir(), '.claude', 'handoff'));
}

/** Git root of `start` (walks up looking for .git), else `start` itself. Forward slashes. */
function projectRoot(start) {
  let dir = path.resolve(start || process.cwd());
  const first = dir;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return fwd(dir);
    const up = path.dirname(dir);
    if (up === dir) return fwd(first);
    dir = up;
  }
}

/** Letters without accents, so a name typed in any Latin-script language gives a readable file name. */
function fold(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd');
}

/** Lower-case name made of letters, digits and dashes; '' becomes 'handoff'. */
function handoffName(raw) {
  const n = fold(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return n || 'handoff';
}

/** Reads the head of one handoff file: project, repos line, goal. */
function parseHandoff(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8').split('\n').slice(0, 25).join('\n');
  } catch {
    return null;
  }
  const project = (text.match(/^\s*-?\s*Project:\s*(.+)$/im) || [])[1] || '';
  const header = (text.match(/## 0\. Header\s*\n([\s\S]*?)(?=\n## )/) || [])[1] || '';
  const goal = (text.match(/## 1\. Goal\s*\n([\s\S]*?)(?=\n## |$)/) || [])[1] || '';
  const firstGoal = goal.split('\n').map((l) => l.replace(/^[-*\s]+/, '').trim()).find(Boolean) || '';
  return { project: fwd(project.trim().replace(/`/g, '')), header: header.replace(/\s+/g, ' ').trim(), goal: firstGoal };
}

/** True when `project` is the same folder as `root`, or one contains the other (a subfolder of the repo). */
function sameProject(project, root) {
  if (!project || !root) return false;
  const a = project.toLowerCase().replace(/\/+$/, '');
  const b = root.toLowerCase().replace(/\/+$/, '');
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

/** Handoff files, newest first. `root` filters to one project (files with no Project line match too, unless `strict`). */
function listHandoffs({ root, all, strict } = {}) {
  const dir = handoffDir();
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  } catch {
    return [];
  }
  const rows = names.map((f) => {
    const file = `${dir}/${f}`;
    const info = parseHandoff(file) || { project: '', header: '', goal: '' };
    return { name: f.replace(/\.md$/, ''), file, mtime: fs.statSync(file).mtimeMs, ...info };
  });
  rows.sort((x, y) => y.mtime - x.mtime);
  if (all || !root) return rows;
  return rows.filter((r) => (r.project ? sameProject(r.project, root) : !strict));
}

/**
 * Unsaved work: snapshots written by the Stop hook (<name>/auto.md, see snapshot.js), newest first. A snapshot older than the
 * handoff of the same name is covered by it and left out, unless `covered`. `all` lists every project.
 */
function listSnapshots({ root, all, covered } = {}) {
  const dir = handoffDir();
  const rows = [];
  let folders = [];
  try {
    folders = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return rows;
  }
  for (const d of folders) {
    let saved = 0;
    try {
      saved = fs.statSync(`${dir}/${d.name}.md`).mtimeMs;
    } catch {
      // never handed off
    }
    for (const f of fs.readdirSync(`${dir}/${d.name}`).filter((n) => /^auto(-\w+)?\.md$/.test(n))) {
      const file = `${dir}/${d.name}/${f}`;
      const mtime = fs.statSync(file).mtimeMs;
      if (mtime <= saved && !covered) continue;
      const head = fs.readFileSync(file, 'utf8').slice(0, 3000);
      const get = (key) => (head.match(new RegExp(`^- ${key}: (.+)$`, 'm')) || [])[1] || '';
      const row = { name: d.name, file, mtime, hasHandoff: saved > 0, project: get('Project'), session: get('Session'), request: get('Last request') };
      if (all || sameProject(row.project, root)) rows.push(row);
    }
  }
  return rows.sort((x, y) => y.mtime - x.mtime);
}

function snapshotLine(s, now) {
  return `- ${s.file} (${ago(now - s.mtime)}${s.hasHandoff ? `, newer than the handoff "${s.name}"` : ', no handoff'}); last request: ${s.request.slice(0, 120)}`;
}

/** Deletes snapshots nobody came back to. SessionStart hook. */
function pruneSnapshots(maxAgeMs, now = Date.now()) {
  for (const s of listSnapshots({ all: true, covered: true })) {
    if (now - s.mtime <= maxAgeMs) continue;
    try {
      fs.rmSync(s.file, { force: true });
      fs.rmdirSync(path.dirname(s.file)); // only succeeds when the folder is empty
    } catch {
      // attachments are left in the folder
    }
  }
  // The records written before a compaction (scripts/compact-record.js) age out the same way.
  let folders = [];
  try {
    folders = fs.readdirSync(handoffDir(), { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return;
  }
  for (const d of folders) {
    const file = `${handoffDir()}/${d.name}/before-compact.md`;
    try {
      if (now - fs.statSync(file).mtimeMs <= maxAgeMs) continue;
      fs.rmSync(file, { force: true });
      fs.rmdirSync(path.dirname(file));
    } catch {
      // no record here, or the folder holds more
    }
  }
}

function table(rows) {
  if (!rows.length) return 'No handoff files yet.';
  const esc = (s) => String(s).replace(/\|/g, '/');
  const out = ['| Name | Modified | Project | Goal |', '|---|---|---|---|'];
  for (const r of rows) {
    const d = new Date(r.mtime);
    const when = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    out.push(`| ${esc(r.name)} | ${when} | ${esc(r.project ? path.basename(r.project) : '-')} | ${esc(r.goal.slice(0, 140))} |`);
  }
  return out.join('\n');
}

// ---- auto pickup (SessionStart hook) ----
function statePath() {
  return path.join(storeRoot(), 'handoff-state.json');
}
function readState() {
  try {
    return JSON.parse(fs.readFileSync(statePath(), 'utf8'));
  } catch {
    return {};
  }
}
function writeState(state) {
  try {
    fs.mkdirSync(storeRoot(), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify(state));
  } catch {
    // losing the "already injected" note only means one repeated injection
  }
}

function ago(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

/** `text` cut at a line end so that it fits in `max` characters. */
function cutAtLine(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, Math.max(0, max));
  return cut.lastIndexOf('\n') > 0 ? cut.slice(0, cut.lastIndexOf('\n')) : cut;
}

/** The handoff in at most `max` characters. The long reference sections are shortened first, so "Next steps" (last) stays whole. */
function cap(text, max, file) {
  if (text.length <= max) return text;
  const parts = text.split(/^(?=## )/m);
  const note = `\n[ai-lean-context: section shortened to fit; full file: ${file}]\n\n`;
  for (const section of [/^## [\d. ]*Files changed/i, /^## [\d. ]*Technical state/i, /^## [\d. ]*Decisions made/i]) {
    const over = parts.join('').length - max;
    const i = parts.findIndex((p) => section.test(p));
    if (over <= 0) break;
    if (i < 0) continue;
    const title = parts[i].split('\n')[0];
    parts[i] = cutAtLine(parts[i], Math.max(title.length + 1, parts[i].length - over - note.length)) + note;
  }
  const out = parts.join('');
  if (out.length <= max) return out;
  const end = `\n\n[ai-lean-context: handoff cut to fit; full file: ${file}]`;
  return cutAtLine(out, max - end.length) + end;
}

/** Unsaved work lines, or []. `rows` comes from listSnapshots. */
function unsavedLines(rows, now) {
  if (!rows.length) return [];
  return ['Unsaved work (edits that no handoff covers; open the file only if it is about what the user asks):', ...rows.slice(0, 2).map((s) => snapshotLine(s, now))];
}

/** Text that restores one handoff into the context (the rules for continuing + the file), at most `room` characters. */
function restoreText(row, now, cfg, why, unsaved = [], room = cfg.maxChars) {
  let body = '';
  try {
    body = fs.readFileSync(row.file, 'utf8');
  } catch {
    return '';
  }
  const head = [
    `ai-lean-context restored the handoff "${row.name}" (saved ${ago(now - row.mtime)}) for this project ${why}.`,
    'Rules: treat "Decisions made" as settled; do not re-read the files under "Files changed" up front; use "Technical state" as given;',
    'if the user\'s message just means "continue" (or is empty), start with the first open item of "Next steps" (the "Claude continues" group first); otherwise do what the user asks and use the handoff only where it helps.',
    `Attachments, if any, are in ${handoffDir()}/${row.name}/ : open one only when needed.`,
    ...unsavedLines(unsaved, now),
    '',
    '',
  ].join('\n');
  return head + cap(body, Math.min(cfg.maxChars, room, HOOK_TEXT_CAP) - head.length, row.file);
}

function pointerText(rows, now, cfg, unsaved = []) {
  const recent = rows.filter((r) => now - r.mtime <= cfg.pointerDays * 24 * 3600 * 1000).slice(0, 3);
  if (!recent.length) return unsaved.length ? ['ai-lean-context:', ...unsavedLines(unsaved, now)].join('\n') : '';
  return [
    'ai-lean-context: saved handoffs for this project (not loaded; do not open them unless the user asks to continue one):',
    ...recent.map((r) => `- ${r.name} (${ago(now - r.mtime)}): ${r.goal.slice(0, 120)}`),
    ...unsavedLines(unsaved, now),
    'Handoffs are loaded automatically when the user\'s first message names their topic, starts with [topic: name] or says "continue"; otherwise the user types /ai-lean-context:pickup <name>.',
  ].join('\n');
}

/**
 * Context for a SessionStart hook. Returns { text, initialUserMessage } (both may be '').
 * source "clear" / "startup": the project's handoffs as a short pointer (mode "full" loads the newest one when it is fresh
 * and was not loaded before); the first user message then picks the right one (see topicPickup).
 * source "compact": a one-line pointer to a handoff written in the last freshHours. Other sources: nothing.
 */
function autoPickup(input, now = Date.now(), cfg = loadConfig().handoff) {
  const none = { text: '', initialUserMessage: '' };
  const source = input.source;
  // A resumed conversation already holds its handoff: its next message is not a first message.
  if (source === 'resume') writeSession(input.session_id, { firstSeen: true });
  if (!cfg.autoPickup) return none;
  const mode = source === 'clear' ? cfg.onClear : source === 'startup' ? cfg.onStartup : source === 'compact' ? cfg.onCompact : 'off';
  if (mode === 'off') return none;
  const root = projectRoot(input.cwd);
  const rows = listHandoffs({ root, strict: true });
  const unsaved = listSnapshots({ root });
  if (source === 'clear') linkCleared(input.session_id, root, now);
  if (!rows.length) return { text: source === 'compact' ? '' : pointerText(rows, now, cfg, unsaved), initialUserMessage: '' };
  const newest = rows[0];
  const fresh = now - newest.mtime <= cfg.freshHours * 3600 * 1000;

  if (source === 'compact') {
    if (!fresh) return none;
    return {
      text: `ai-lean-context: after this compaction, the handoff "${newest.name}" (saved ${ago(now - newest.mtime)}, ${newest.file}) holds the decisions and next steps of this work in full; open it only if the summary above lacks a detail.`,
      initialUserMessage: '',
    };
  }

  const initialUserMessage = source === 'clear' && fresh && cfg.clearMessage ? cfg.clearMessage : '';
  const state = readState();
  if (mode === 'full' && fresh && state[newest.file] !== newest.mtime) {
    const text = restoreText(newest, now, cfg, 'after /clear', unsaved);
    if (text) {
      writeSession(input.session_id, { loaded: newest.name, topic: newest.name });
      state[newest.file] = newest.mtime;
      writeState(state);
      return { text, initialUserMessage };
    }
  }
  return { text: pointerText(rows, now, cfg, unsaved), initialUserMessage };
}

// ---- which session was just cleared (SessionEnd "clear" -> SessionStart "clear") ----
const LINK_MS = 60 * 1000;
const clearedPath = () => path.join(storeRoot(), 'state', 'last-clear.json');

/** SessionEnd with reason "clear": remember it, so "continue" in the new session picks its topic, not one of a parallel session. */
function noteCleared(input, now = Date.now()) {
  if (input.reason !== 'clear') return;
  const { topic = '', snapFile = '' } = readSession(input.session_id);
  try {
    fs.mkdirSync(path.dirname(clearedPath()), { recursive: true });
    fs.writeFileSync(clearedPath(), JSON.stringify({ root: projectRoot(input.cwd), topic, snapFile, at: now }));
  } catch {
    // "continue" then falls back to the newest handoff
  }
}

function linkCleared(sessionId, root, now) {
  try {
    const c = JSON.parse(fs.readFileSync(clearedPath(), 'utf8'));
    if (sameProject(c.root, root) && now - c.at <= LINK_MS) {
      // In a terminal this hook runs beside or after the module's clear-link (autoclear.js), whose note says more: keep that one.
      writeSession(sessionId, (old) => (old.cleared && old.cleared.auto ? {} : { cleared: { topic: c.topic, snapFile: c.snapFile } }));
    }
    fs.rmSync(clearedPath(), { force: true });
  } catch {
    // nothing was cleared just now
  }
}

// ---- topic-aware pickup on the first user message (UserPromptSubmit hook) ----
const STOP = new Set(
  ('the and for with this that from into have will would should could about page pages fix fixes make add use using need want please can you your ' +
    'are not but all any new one two get set let run check help show lam sua them cho cua nay khong duoc cac nhung mot nhu khi trong voi ban toi minh hay roi con ' +
    'xem giup trang loi').split(' '),
);

function words(text) {
  return fold(text)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOP.has(w));
}

// "ok" alone means go on; "ok, rename the button" is new work.
const CONTINUE_RE = /^\s*(?:ok(?:ay)?[\s,.!]+)?(continue|go on|resume|carry on|keep going|tiep tuc|tiep|lam tiep|di tiep|tiep di)\b|^\s*ok(?:ay)?[\s.!]*$/i;

function isContinue(prompt) {
  const flat = fold(prompt);
  return flat.trim().length <= 80 && CONTINUE_RE.test(flat);
}

/** True when the prompt holds the whole name, typed with dashes or with spaces ("crm-ui", "the CRM UI"). */
function saysName(prompt, name) {
  const flat = (s) => ` ${fold(s).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join(' ')} `;
  return name !== 'handoff' && flat(prompt).includes(flat(name));
}

/** Score of a handoff against a prompt: a shared word of the name counts 2, a shared word of the goal 1, the whole name 4 more. */
function topicScore(prompt, row) {
  const p = new Set(words(prompt));
  const nameWords = new Set(words(row.name.replace(/-/g, ' ')));
  const goalWords = new Set(words(row.goal));
  let score = 0;
  for (const w of nameWords) if (p.has(w)) score += 2;
  for (const w of goalWords) if (p.has(w) && !nameWords.has(w)) score += 1;
  if (saysName(prompt, row.name)) score += 4;
  return score;
}

// The best match must lead by this much (one word of a name); closer than that, the message fits several handoffs.
const MATCH_LEAD = 2;
// A handoff that alone fits is loaded from this score on: the whole name, two words of it, or one plus two words of the goal.
// Below it (one common word, such as "claude") only a message that says "continue" loads it.
const MATCH_ALONE = 4;

/**
 * The handoff of another topic that the message names (its whole name, or two words of it) more clearly than the one just
 * cleared and than any other, or null. Words of a goal alone never count: the message usually goes on with the cleared work.
 */
function otherTopic(prompt, cleared, rows) {
  if (prompt.startsWith('/') || isContinue(prompt)) return null; // the name of a command is not a topic
  const scored = rows.filter((r) => r.name !== cleared.name).map((r) => ({ r, score: topicScore(prompt, r) })).sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best || topicScore(prompt, { name: best.r.name, goal: '' }) < MATCH_ALONE) return null;
  const next = Math.max(topicScore(prompt, cleared), scored[1] ? scored[1].score : 0);
  return best.score - next >= MATCH_LEAD ? best.r : null;
}

/** True when this first message will load a handoff: it says "continue", has a tag or names one. */
function wantsHandoff(prompt, cwd) {
  const own = ownText(prompt);
  return isContinue(own) || Boolean(topicTag(prompt)) || listHandoffs({ root: projectRoot(cwd), strict: true }).some((r) => topicScore(own, r) >= MATCH_ALONE);
}

/** Text for a first message that fits several handoffs: nothing is loaded, the user chooses. */
function choiceText(rows, now, unsaved) {
  return [
    `ai-lean-context: the first message fits ${rows.length} saved handoffs about equally well, so none was loaded:`,
    ...rows.slice(0, 6).map((r) => `- ${r.name} (${ago(now - r.mtime)}): ${r.goal.slice(0, 120)}`),
    ...unsavedLines(unsaved.filter((s) => rows.some((r) => r.name === s.name)), now),
    'If the message goes on with saved work, show the user these names and ask which one to load before you start; then call the Skill tool with skill "ai-lean-context:pickup" and the chosen name.',
    'If it is clearly new work, do it, and list the names in one line so that the user can still choose one. Do not open these files on your own guess.',
  ].join('\n');
}

/** What the user typed: pasted blocks and editor context are left out, so words inside them never pick a topic. */
function ownText(prompt) {
  return String(prompt || '').replace(/<(pasted_content|ide_[a-z_]+|system-reminder)\b[^>]*>[\s\S]*?<\/\1\b[^>]*>/g, ' ').trim();
}

/** Name in a `[topic: name]` tag at the start of the message, or ''. */
function topicTag(prompt) {
  const m = /^\[topic:\s*([^\][<>\n]{1,80})\]/i.exec(ownText(prompt));
  return m && /[a-z0-9]/i.test(fold(m[1])) ? handoffName(m[1]) : '';
}

/** The handoff named by a tag. An explicit name also finds an old file with no Project line, but never another project's file. */
function pickByTag(name, root, now, cfg, room) {
  const row = listHandoffs({ all: true }).find((r) => r.name.toLowerCase() === name);
  const unsaved = listSnapshots({ root }).filter((s) => s.name.toLowerCase() === name);
  if (row && (!row.project || sameProject(row.project, root))) return restoreText(row, now, cfg, `because the message starts with [topic: ${name}]`, unsaved, room);
  const lines = [`ai-lean-context: the user set the topic of this session to "${name}"; use this name when you save a handoff.`];
  if (row) lines.push(`A handoff with this name belongs to another project (${row.project}) and was not loaded. Tell the user; /ai-lean-context:pickup ${name} loads it anyway.`);
  else lines.push('No handoff has this name yet, so nothing was loaded.');
  return [...lines, ...unsavedLines(unsaved, now)].join('\n');
}

/**
 * First message after a clear for a change of topic (scripts/switch.js): only the handoff of the new topic is loaded, if it has
 * one. `row`: the handoff of the work before; it is named, not loaded.
 */
function switchedText({ id, row, reply, to, root, room, now, cfg }) {
  const pick = (to.name && listHandoffs({ root, strict: true }).find((r) => r.name === to.name)) || null;
  writeSession(id, { topic: pick ? pick.name : '', loaded: pick ? pick.name : '' });
  const back = row
    ? `The work before the clear is saved as "${row.name}" (${row.goal.slice(0, 160)}) and is not loaded. Only if the message goes on with that work, call the Skill tool with skill "ai-lean-context:pickup" and "${row.name}" before you start.${reply ? `\nThe end of the last reply before the clear, to help you tell:\n<last_reply>\n${reply}\n</last_reply>` : ''}`
    : '';
  const why = 'because the user\'s message turns to this topic. ai-lean-context had just saved and cleared a session about other work (the user did not type /clear)';
  if (pick) return `${restoreText(pick, now, cfg, why, [], Math.min(room, cfg.maxChars) - back.length - 2)}\n\n${back}`.trim();
  return ['ai-lean-context cleared the session before this message, because it starts another topic (the user did not type /clear). No handoff was loaded: treat the message as new work.', back].filter(Boolean).join('\n');
}

/**
 * Context text for the FIRST user message of a session, or ''. In this order: a [topic: name] tag, a handoff that the
 * message names clearly enough (when several fit about equally: their names, and the user chooses), then "continue" (the session
 * just cleared, else the newest handoff). Anything else loads nothing. After an automatic clear the cleared handoff is loaded,
 * unless the message clearly names another one (otherTopic).
 */
function topicPickup(input, now = Date.now(), cfg = loadConfig().handoff, room = cfg.maxChars) {
  const prompt = String(input.prompt || '').trim();
  const id = input.session_id || 'unknown';
  const typed = /^\/(?:ai-lean-context:)?(pickup|handoff)\b[ \t]*(\S*)/i.exec(prompt);
  if (typed && typed[2]) {
    // The user names the topic with a command: that command loads the file, the next message must not load it again.
    const name = handoffName(typed[2]);
    writeSession(id, typed[1].toLowerCase() === 'pickup' ? { firstSeen: true, topic: name, loaded: name } : { topic: name });
  }
  if (!cfg.autoPickup || !cfg.topicPickup || !prompt) return '';
  const state = readSession(id);
  // A command does not count as the first message, except the one this plugin has just run again after clearing for the user.
  if (prompt.startsWith('/') && !(state.cleared && state.cleared.auto)) return '';
  if (state.firstSeen) return '';
  writeSession(id, { firstSeen: true });
  const root = projectRoot(input.cwd);
  const own = ownText(prompt);

  const tag = topicTag(prompt);
  if (tag) {
    writeSession(id, { topic: tag, loaded: tag });
    return tag === state.loaded ? '' : pickByTag(tag, root, now, cfg, room);
  }

  const maxAge = cfg.pointerDays * 24 * 3600 * 1000;
  const rows = listHandoffs({ root, strict: true }).filter((r) => now - r.mtime <= maxAge);

  // The session was cleared for the user (scripts/autoclear.js): this message goes on with that conversation, unless it clearly names another handoff.
  if (state.cleared && state.cleared.auto) {
    const { topic, reply, to } = state.cleared;
    const row = listHandoffs({ all: true }).find((r) => r.name === topic);
    if (to) return switchedText({ id, row, reply, to, root, room, now, cfg });
    if (row) {
      const seen = reply
        ? `\n\nThe last thing you wrote to the user before the clear (their message may answer it; do not repeat it):\n<last_reply>\n${reply}\n</last_reply>`
        : '';
      const other = otherTopic(own, row, rows);
      const pick = other || row;
      writeSession(id, { topic: pick.name, loaded: pick.name });
      const why = other
        ? `because the user's message names it. ai-lean-context had just cleared a session about "${topic}" (the user did not type /clear)`
        : 'because ai-lean-context just cleared the session after saving it; the user did not type /clear and expects the conversation to go on';
      const back = other
        ? `\n\nIf the message goes on with "${topic}" instead, call the Skill tool with skill "ai-lean-context:pickup" and "${topic}" before you start.`
        : '';
      return restoreText(pick, now, cfg, why, [], Math.min(room, cfg.maxChars) - back.length - seen.length) + back + seen;
    }
  }

  const unsaved = listSnapshots({ root });
  let pick = null;
  let why = '';
  const scored = rows.map((r) => ({ r, score: topicScore(own, r) })).sort((a, b) => b.score - a.score || b.r.mtime - a.r.mtime);
  const cleared = state.cleared || {};
  const fits = scored.filter((s) => s.score >= cfg.matchMinScore && scored[0].score - s.score < MATCH_LEAD).map((s) => s.r);
  if (fits.length > 1) {
    pick = (isContinue(own) && fits.find((r) => r.name === cleared.topic)) || null;
    if (!pick) return cutAtLine(choiceText(fits, now, unsaved), Math.min(room, cfg.maxChars));
    why = 'because your first message says to continue';
  } else if (fits.length && (scored[0].score >= MATCH_ALONE || isContinue(own))) {
    pick = fits[0];
    why = 'because your first message names its topic';
  } else if (isContinue(own)) {
    const lost = cleared.snapFile && unsaved.find((s) => s.file === cleared.snapFile);
    pick = rows.find((r) => r.name === cleared.topic) || null;
    if (!pick && lost) {
      return cutAtLine(`ai-lean-context: the session that was just cleared had no handoff. This snapshot lists what it edited; the user wants to continue that work:\n\n${fs.readFileSync(lost.file, 'utf8')}`, Math.min(room, cfg.maxChars));
    }
    pick = pick || rows[0] || null;
    why = 'because your first message says to continue';
  }
  if (!pick || pick.name === state.loaded) return '';
  writeSession(id, { topic: pick.name, loaded: pick.name });
  const newer = unsaved.filter((s) => s.name === pick.name || (why.endsWith('continue') && s.mtime > pick.mtime));
  return restoreText(pick, now, cfg, why, newer, room);
}

if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  const pi = rest.indexOf('--project');
  const root = projectRoot(pi >= 0 ? rest[pi + 1] : process.cwd());
  if (cmd === 'dir') {
    console.log(handoffDir());
  } else if (cmd === 'context') {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    console.log(`Handoff folder: ${handoffDir()}`);
    console.log(`Project root: ${root}`);
    console.log(`Today: ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
    if (rest.includes('--names')) {
      const mine = listHandoffs({ root });
      const others = listHandoffs({ all: true }).filter((r) => !mine.some((m) => m.name === r.name));
      console.log(`Existing handoffs: ${mine.slice(0, 20).map((r) => `${r.name} (${ago(Date.now() - r.mtime)})`).join(', ') || 'none'}`);
      if (others.length) console.log(`Names used by other projects (do not reuse): ${others.slice(0, 20).map((r) => r.name).join(', ')}`);
    }
  } else if (cmd === 'update') {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} (${pad(d.getHours())}:${pad(d.getMinutes())})`;
    try {
      if (!rest[0]) throw new Error('name the handoff: node handoff.js update <name>');
      const { updateFile } = require('./update');
      console.log(updateFile(`${handoffDir()}/${handoffName(rest[0])}.md`, fs.readFileSync(0, 'utf8'), { date, project: root }));
    } catch (e) {
      console.error(`Nothing was written: ${e.message}`);
      process.exit(1);
    }
  } else if (cmd === 'list') {
    const all = rest.includes('--all');
    const rows = listHandoffs({ root, all });
    console.log(table(rows));
    const unsaved = listSnapshots({ root, all });
    if (unsaved.length) console.log(['', 'Unsaved work (auto snapshots, edits that no handoff covers):', ...unsaved.map((u) => snapshotLine(u, Date.now()))].join('\n'));
    if (!all) console.log(`\n(project: ${root}; add --all to list every project)`);
  } else {
    console.error('usage: node handoff.js dir | context [--names] | list [--all] [--project <path>] | update <name>');
    process.exit(2);
  }
}

module.exports = { otherTopic, wantsHandoff, listSnapshots, noteCleared, ownText, pruneSnapshots, topicTag, topicPickup, topicScore, isContinue, autoPickup, handoffDir, projectRoot, handoffName, parseHandoff, sameProject, listHandoffs, table };
