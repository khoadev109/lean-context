'use strict';
// One handoff per topic. The module (hooks/auto-clear.ts) lets a fork read the whole conversation before a compaction, before a
// change of topic and before a /clear the user typed. This file holds the question the fork gets, and splits its answer into the
// handoff files: work on another topic never ends up in the file of the topic the session began with.
const fs = require('node:fs');
const path = require('node:path');
const { readSession, writeSession } = require('./lib');
const { handoffDir, handoffName, listHandoffs, projectRoot, sameProject } = require('./handoff');
const { snapshot } = require('./snapshot');
const { item, split, title, trimBlank } = require('./update');

const MARK = 'Written by an ai-lean-context hook';
/** Also matches files written when the plugin was still called lean-context. */
const MARKED = /Written by an? (?:ai-)?lean-context hook/;
const OLD_CHARS = 12000;
const MAX_NAMES = 20;
const MAX_NAME = 60;
const MESSAGE_CHARS = 4000;
const SECTIONS = ['Goal', 'Files changed', 'Decisions made', 'Technical state', 'Next steps'];

const shortId = (id) => String(id || '').replace(/[^\w]/g, '') || 'new';
const fileOf = (name) => `${handoffDir()}/${name}.md`;

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** The saved handoffs of this project, and the names that other projects use. */
function namesFor(root) {
  const all = listHandoffs({ all: true });
  const mine = all.filter((r) => !r.project || sameProject(r.project, root));
  return { mine: mine.slice(0, MAX_NAMES), others: all.filter((r) => !mine.includes(r)).map((r) => r.name).slice(0, MAX_NAMES) };
}

/** A conversation that edited files or belongs to a topic is always worth a handoff, also when the work looks done. */
const mayBeNothing = (state) => !state.snapFile && !state.topic;

const LEAD = {
  compaction: 'This conversation is about to be compacted.',
  topic: 'The user has just sent a new message, and this conversation may end here.',
  clear: 'The user is about to clear this conversation.',
  close: 'The conversation at the end of this message is over. Tool output is left out of it.',
};

/**
 * The question the fork answers. kind: 'compaction', 'topic' (the user's message starts another topic) or 'clear'.
 * message: the fork first decides whether this message goes on with the work. save false: it only decides, the handoff is up to date.
 * The handoffs this session loaded or wrote are given in full and written anew; an answer for any other one is added to its file.
 */
function handoffPrompt(id, { kind = 'compaction', root, message = '', save = true } = {}) {
  const state = readSession(id);
  const { mine, others } = namesFor(root || state.project || projectRoot());
  const given = [...new Set([state.topic, ...(state.topics || [])])].filter((n) => n && readText(fileOf(n)));
  if (save) writeSession(id, { given });
  const lines = [LEAD[kind], 'You have no tools. Answer at once with the text asked for below and nothing else, no introduction.'];
  const names = mine.length ? ['', 'Saved handoffs of this project:', ...mine.map((r) => `- ${r.name}: ${r.goal.slice(0, 110) || '(no goal)'}`)] : [];

  if (message) {
    lines.push(
      '',
      'First decide whether the new message belongs to the work of this conversation:',
      '<message>',
      message.slice(0, MESSAGE_CHARS),
      '</message>',
      'It belongs when it answers you, asks about the work, corrects it, asks for a next step or a related change, or only mentions another topic in passing. When in doubt, it belongs. Then answer with the single word SAME.',
      'Otherwise it turns to work with another goal, which does not need this conversation. Then the first line of your answer is "NEXT: " and the name of the saved handoff that the message is about, or "NEXT: new" when none fits.',
    );
    if (!save) return [...lines, 'Write nothing after that line.', ...names].join('\n');
    lines.push('After the NEXT line comes the handoff of the work so far:');
  }

  lines.push(
    '',
    'Write the handoff: the file a new session gets to continue the work.',
    'One handoff per topic. Steps towards the same goal are one topic, and most conversations have only one. Work with another goal gets a handoff of its own, and nothing about it goes into the others. The topic of the latest work comes first. Leave out side questions that left nothing to continue.',
    'Each handoff begins with a line "=== TOPIC: name", the name short, lower-case, with dashes, for example "=== TOPIC: login-redirect".',
    state.topic ? `The topic of this session was "${state.topic}": use that name only for work with that goal.` : 'This session has no topic name yet.',
    'Use the name of a saved handoff when the work has its goal, else a new name.',
    ...(others.length ? [`Names taken by other projects, do not use them: ${others.join(', ')}.`] : []),
    'Below that line use exactly these headings, with concrete bullets and no pasted command output, under 8,000 characters per handoff:',
    '## 1. Goal (what is being done, why, and what "done" looks like)',
    '## 2. Files changed (every file edited or created, as path with a few words)',
    '## 3. Decisions made (settled choices and the user\'s rulings: "chose A because X; rejected B because Y"; what was deliberately not done)',
    '## 4. Technical state (root causes, exact commands and ports, the last build or test result as a number, traps)',
    '## 5. Next steps (ordered, where to continue first; split into "Claude continues", "Needs the user", "Not verified")',
    'Never write secrets, tokens, connection strings or personal data.',
  );
  if (mayBeNothing(state) && kind !== 'compaction') lines.push('When nothing in this conversation is worth keeping (small talk, a question that is answered), write the single word NOTHING in place of the handoffs.');
  lines.push(...names);
  if (given.length) {
    lines.push('', 'The text of these handoffs so far is below. Your answer replaces it: keep what still holds and drop what is done.');
    for (const n of given) lines.push(`<handoff name="${n}">`, readText(fileOf(n)).slice(0, Math.floor(OLD_CHARS / given.length)), '</handoff>');
    lines.push('For any other saved handoff write only what is new: it is added to the file.');
  }
  return lines.join('\n');
}

/** The fork's answer: { same, next, nothing, topics: [{ name, text }] }. `next` is '' when it names nothing, 'new' for new work. */
function parseTopics(answer) {
  const text = String(answer || '').replace(/\r\n/g, '\n').trim();
  const out = { same: /^\W*SAME\b/.test(text) && text.length < 300, next: '', nothing: false, topics: [] };
  const next = /^\W*NEXT:\s*([^\n]+)/i.exec(text);
  if (next) out.next = handoffName(next[1]);
  const rest = next ? text.slice(next[0].length).trim() : text;
  out.nothing = /^\W*NOTHING\b/.test(rest) && rest.length < 300;
  const parts = rest.split(/^[ \t*`]*={3,}[ \t]*TOPIC:[ \t]*(.+)$/im);
  for (let i = 1; i < parts.length; i += 2) {
    const body = parts[i + 1].trim();
    if (body) out.topics.push({ name: handoffName(parts[i].replace(/[=*`"]+/g, ' ')), text: body });
  }
  return out;
}

/** The summary without the compaction's own wrapping: the notes before it and the <summary> tags. */
const cleanSummary = (text) => String(text || '').replace(/<analysis>[\s\S]*?<\/analysis>/g, '').replace(/<\/?summary>/g, '').trim();

const HEADING = new RegExp(`^[ \\t]*(?:#{1,4}[ \\t]*|\\*\\*)?(?:\\d\\.[ \\t]*)?(${SECTIONS.join('|')})(?:\\*\\*)?:?(?:\\*\\*)?(?:[ \\t]*\\([^\\n]*\\))?[ \\t]*$`, 'gim');

/** The section titles of a summary in the form of a handoff ("## 1. Goal"), however the model wrote them. */
const numberHeadings = (text) =>
  text.replace(HEADING, (line, name) => {
    const i = SECTIONS.findIndex((s) => s.toLowerCase() === name.toLowerCase());
    return `## ${i + 1}. ${SECTIONS[i]}`;
  });

/** A "Topic: name" line at the start of a summary (asked for by topicGuide): { name, text without the line }. */
function statedTopic(text) {
  const m = /^\W*Topic:[ \t]*`?([a-z0-9][a-z0-9 -]{1,80})`?\W*$/im.exec(text.slice(0, 400));
  return m ? { name: handoffName(m[1]), text: text.replace(m[0], '').trim() } : { name: '', text };
}

/** PreCompact: asks the compaction summary for the name of its topic, for the case that no fork wrote the handoff. */
function topicGuide(id, root) {
  const { topic = '' } = readSession(id);
  const names = namesFor(root).mine.map((r) => r.name);
  return [
    'Before the first section write one line "Topic: name", a short lower-case name with dashes for the latest work.',
    topic ? `The topic of this session was "${topic}": use that name only if the latest work has the same goal.` : '',
    names.length ? `Use the name of a saved handoff when the work belongs to it: ${names.join(', ')}.` : '',
  ].filter(Boolean).join(' ');
}

/** Topic for a session that never saved: a few words of the goal, else of the last request, and the session so that no other handoff is overwritten. */
function newTopic(lastPrompt, short) {
  const words = lastPrompt ? handoffName(lastPrompt).split('-').slice(0, 4).join('-').slice(0, 40) : '';
  return `${words && words !== 'handoff' ? words : 'session'}-${short.slice(0, 4)}`;
}

/** A name the fork chose, made safe: never the file of another project. */
function safeName(name, root, short) {
  const n = name.slice(0, MAX_NAME).replace(/-+$/, '');
  if (!n || n === 'handoff') return '';
  const row = listHandoffs({ all: true }).find((r) => r.name.toLowerCase() === n);
  return row && row.project && !sameProject(row.project, root) ? `${n}-${short.slice(0, 4)}` : row ? row.name : n;
}

/**
 * Adds `text` to a handoff that the fork did not see: new lines are added to their section, the new next steps come first, and
 * nothing of the old file is dropped.
 */
function mergeHandoff(old, text) {
  const { head, sections } = split(old.replace(/\r\n/g, '\n'));
  const have = new Set(old.split(/\r?\n/).map(item).filter(Boolean));
  const parts = split(text).sections;
  for (const part of parts.length ? parts : [{ heading: '## Added by a compaction', lines: text.split('\n') }]) {
    const name = title(part.heading);
    const into = sections.find((s) => title(s.heading).startsWith(name) || name.startsWith(title(s.heading)));
    const lines = part.lines.filter((l) => l.trim() && !have.has(item(l)));
    if (!lines.length) continue;
    if (!into) sections.push({ heading: part.heading, lines });
    else if (name === 'next steps') into.lines = [...lines, ...trimBlank(into.lines)];
    else if (name !== 'goal') into.lines = [...trimBlank(into.lines), ...lines];
  }
  const body = (lines) => lines.join('\n').trim();
  return `${[body(head), ...sections.map((s) => `${s.heading}\n${body(s.lines)}`)].filter(Boolean).join('\n\n')}\n`;
}

const ORIGIN = {
  compaction: (t) => `just before a compaction (${t || 'unknown'}), from the whole conversation`,
  topic: () => 'when the user turned to another topic, from the whole conversation',
  clear: () => 'just before a /clear, from the whole conversation',
  close: () => 'after the session was closed, from its messages and the list of its edits',
  summary: (t) => `from the summary of a compaction (${t || 'unknown'})`,
};

/** A new or rewritten handoff. A handoff that Claude wrote earlier is kept as <topic>/previous.md. */
function wholeFile(name, body, old, { root, kind, trigger, lastPrompt, now }) {
  const previous = `${handoffDir()}/${name}/previous.md`;
  if (old && !MARKED.test(old)) {
    fs.mkdirSync(path.dirname(previous), { recursive: true });
    fs.writeFileSync(previous, old);
  }
  const goal = /^## 1\. Goal$/m.test(body) ? [] : ['## 1. Goal', `- ${lastPrompt || 'Continue the work of the last session.'}`, '', '## Summary of the compaction'];
  return [
    `# Handoff: ${name}`,
    '',
    '## 0. Header',
    `- Project: ${root}`,
    `- ${MARK} ${ORIGIN[kind](trigger)}, ${new Date(now).toISOString()}.${kind === 'summary' ? ' Claude has not reviewed it.' : ''}`,
    ...(fs.existsSync(previous) ? [`- The handoff saved before this one: ${previous} (open it only for a detail that is missing here).`] : []),
    '',
    ...goal,
    body,
    '',
  ].join('\n');
}

/**
 * Saves an answer of the fork (or a compaction summary, kind 'summary') as one handoff per topic. The session goes on under the
 * first topic, that of the latest work. Returns the paths, the first topic first; [] when there was nothing to write.
 */
function saveTopics(input, answer, kind, now = Date.now()) {
  if (input.agent_id) return [];
  const id = String(input.session_id || 'unknown');
  snapshot(input, now); // the notes of this session first: a handoff that Claude saved in this turn has set the topic
  const state = readSession(id);
  const root = state.project || projectRoot(input.cwd);
  const short = shortId(id);
  let { topics } = parseTopics(answer);
  if (!topics.length) {
    const stated = statedTopic(cleanSummary(answer));
    topics = [{ name: stated.name || state.topic || '', text: stated.text }];
  }
  // A summary was written without sight of any handoff but the one of this session.
  const rewritten = new Set(kind === 'summary' ? [state.topic] : [state.topic, ...(state.given || [])]);
  const files = [];
  const names = [];
  for (const t of topics) {
    const body = numberHeadings(cleanSummary(t.text));
    if (!body) continue;
    const goal = (/^## 1\. Goal\s*\n+[-*\s]*(.+)$/m.exec(body) || [])[1];
    const name = (t.name === state.topic ? t.name : safeName(t.name, root, short)) || newTopic(goal || state.lastPrompt, short);
    const file = fileOf(name);
    const old = readText(file);
    const isAddition = old && (names.includes(name) || !rewritten.has(name));
    fs.mkdirSync(handoffDir(), { recursive: true });
    fs.writeFileSync(file, isAddition ? mergeHandoff(old, body) : wholeFile(name, body, old, { root, kind, trigger: input.trigger, lastPrompt: state.lastPrompt, now }));
    if (!names.includes(name)) {
      names.push(name);
      files.push(file);
    }
  }
  if (!files.length) return [];
  // "continue" in a new session takes the newest handoff: that has to be the latest work.
  files.slice(1).forEach((f, i) => fs.utimesSync(f, now / 1000 - i - 1, now / 1000 - i - 1));
  writeSession(id, { topic: names[0], topics: [...new Set([...(state.topics || []), ...names])], given: [], project: root });
  snapshot(input, now); // the edits made so far are covered by these handoffs
  return files;
}

module.exports = { handoffPrompt, mayBeNothing, mergeHandoff, parseTopics, saveTopics, topicGuide };
