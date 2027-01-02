'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Test files go under AI_LEAN_CONTEXT_DIR when it is set, else under the temporary folder.
const base = process.env.AI_LEAN_CONTEXT_DIR || path.join(require('node:os').tmpdir(), 'ai-lean-context');
const root = path.join(base, `test-${process.pid}`);
process.env.AI_LEAN_CONTEXT_DIR = root;
process.env.AI_LEAN_CONTEXT_BACKGROUND = '1'; // no test starts the background save of a closed session
fs.mkdirSync(root, { recursive: true });
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const { bashPre, readPre, mcpPost, sessionEnd, wrapCommand } = require('../scripts/hook');
const { summarize } = require('../scripts/summarize');
const { loadConfig, sessionDir } = require('../scripts/lib');

const bashCfg = loadConfig().bash;
const long = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1} some build output text`).join('\n');

test('short output is returned unchanged', () => {
  const raw = 'a\nb\nc\n';
  assert.equal(summarize(raw, 'x.log', bashCfg), 'a\nb\nc');
});

test('long output keeps key lines and the tail, and is much shorter', () => {
  const raw = [long(500), 'src/a.ts(10,5): error TS2322: bad type', long(300)].join('\n');
  const out = summarize(raw, 'D:/x/y.log', bashCfg);
  assert.match(out, /error TS2322/);
  assert.match(out, /line 300 some build output text$/);
  assert.match(out, /D:\/x\/y\.log/);
  assert.ok(out.length < raw.length / 10);
});

test('progress lines with carriage returns collapse to the last one', () => {
  const out = summarize('a 10%\ra 50%\ra 100%\ndone', 'x.log', bashCfg);
  assert.equal(out, 'a 100%\ndone');
});

test('bash-pre wraps only listed commands', () => {
  const sid = { session_id: 's1' };
  assert.ok(bashPre({ ...sid, tool_input: { command: 'pnpm build' } }));
  assert.ok(bashPre({ ...sid, tool_input: { command: 'cd Source && dotnet test' } }));
  assert.equal(bashPre({ ...sid, tool_input: { command: 'git status' } }), null);
  assert.equal(bashPre({ ...sid, tool_input: { command: 'pnpm dev' } }), null);
  assert.equal(bashPre({ ...sid, tool_input: { command: 'pnpm test --watch' } }), null);
  assert.equal(bashPre({ ...sid, tool_input: { command: 'pnpm build', run_in_background: true } }), null);
});

test('bash-pre leaves the commands of the test-runner agent alone, not those of other agents', () => {
  const call = (agent_type) => bashPre({ session_id: 's1', agent_type, tool_input: { command: 'pnpm lint' } });
  assert.equal(call('ai-lean-context:test-runner'), null);
  assert.ok(call('general-purpose'));
  assert.ok(call(undefined));
});

test('bash-pre: a path or an echo does not count as an excluded word', () => {
  const wrapped = (command) => Boolean(bashPre({ session_id: 's1', tool_input: { command } }));
  for (const c of [
    'pnpm lint 2>/dev/null',
    'cd "D:/Claude/ts-dev/app" && pnpm test:run 2>&1 | tail -n 200',
    'cd C:\\work\\dev\\app && dotnet build',
    'cd /srv/start/app && npm test',
    'pnpm typecheck; echo "exit $?"',
  ]) assert.equal(wrapped(c), true, c);
  for (const c of [
    'pnpm build && pnpm dev',
    'pnpm build && npm run start:prod',
    'dotnet watch test && dotnet build',
    'pnpm test -- --watch',
    'pnpm test:watch; pnpm test',
    'pnpm lint || exit 1',
    'if pnpm lint; then exit 0; fi',
  ]) assert.equal(wrapped(c), false, c);
});

test('bash-pre leaves the command alone when the permission mode could refuse the wrapped form', () => {
  const project = fs.mkdtempSync(path.join(root, 'perm-'));
  const saved = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = project;
  const wrapped = (permission_mode) => Boolean(bashPre({ session_id: 's1', permission_mode, tool_input: { command: 'dotnet test' } }));
  const allow = (rules) => {
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: rules } }));
  };
  try {
    assert.equal(wrapped('auto'), true);
    assert.equal(wrapped('bypassPermissions'), true);
    allow(['Bash(dotnet test *)', 'Read(*)']);
    for (const m of ['default', 'acceptEdits', 'dontAsk']) assert.equal(wrapped(m), false, m);
    allow(['Bash(*)']);
    assert.equal(wrapped('default'), true);
    allow(['Bash']);
    assert.equal(wrapped('default'), true);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = saved;
  }
});

test('bash-pre keeps the other fields of the tool input', () => {
  const r = bashPre({ session_id: 's1', tool_input: { command: 'pnpm lint', description: 'lint', timeout: 5000 } });
  assert.equal(r.hookSpecificOutput.updatedInput.description, 'lint');
  assert.equal(r.hookSpecificOutput.updatedInput.timeout, 5000);
});

/** Claude Code runs commands in Git Bash. On Windows a plain `bash` can be the one of WSL, which knows neither these paths nor this node. */
function bashPath() {
  if (process.platform !== 'win32') return 'bash';
  const gitCore = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim(); // <Git>/mingw64/libexec/git-core
  return process.env.CLAUDE_CODE_GIT_BASH_PATH || path.join(gitCore, '..', '..', '..', 'bin', 'bash.exe');
}

test('wrapped command runs in bash: exit code kept, output summarized, cwd group kept', () => {
  const file = path.join(root, 'wrap.log');
  const summarizer = path.join(__dirname, '..', 'scripts', 'summarize.js');
  const cmd = `node -e "for(let i=0;i<400;i++)console.log('noise '+i);console.log('boom: error here');process.exit(3)"`;
  const script = wrapCommand(cmd, file, summarizer) + '\necho "rc=$?"';
  const r = spawnSync(bashPath(), ['-c', script], { encoding: 'utf8', env: process.env });
  assert.match(r.stdout, /error here/);
  assert.match(r.stdout, /rc=3/);
  assert.ok(r.stdout.length < 3000, `output was ${r.stdout.length} chars`);
  assert.ok(fs.existsSync(file));
  assert.ok(fs.readFileSync(file, 'utf8').includes('noise 0'));
});

test('wrapped command with a short output shows it whole', () => {
  const file = path.join(root, 'short.log');
  const summarizer = path.join(__dirname, '..', 'scripts', 'summarize.js');
  const r = spawnSync(bashPath(), ['-c', wrapCommand('echo hello', file, summarizer)], { encoding: 'utf8', env: process.env });
  assert.equal(r.stdout.trim(), 'hello');
  assert.equal(r.status, 0);
});

/** Runs `fn` with this config.json, then puts the old one back. */
function withConfig(config, fn) {
  const file = path.join(root, 'config.json');
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config));
  try {
    return fn();
  } finally {
    if (old === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, old);
  }
}

test('read-pre lets big whole-file reads through by default', () => {
  const big = path.join(root, 'big-default.txt');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(big, 'x'.repeat(200000));
  assert.equal(readPre({ session_id: 's1', tool_input: { file_path: big } }), null);
});

test('read-pre, switched on, refuses a big whole-file read and allows the rest', () => withConfig({ read: { enabled: true } }, () => {
  const big = path.join(root, 'big.txt');
  fs.writeFileSync(big, 'x'.repeat(200000));
  const small = path.join(root, 'small.txt');
  fs.writeFileSync(small, 'x'.repeat(100));
  const png = path.join(root, 'big.png');
  fs.writeFileSync(png, 'x'.repeat(200000));
  const denied = readPre({ session_id: 's1', tool_input: { file_path: big } });
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /offset and limit/);
  assert.equal(readPre({ session_id: 's1', tool_input: { file_path: big, limit: 100 } }), null);
  assert.equal(readPre({ session_id: 's1', tool_input: { file_path: small } }), null);
  assert.equal(readPre({ session_id: 's1', tool_input: { file_path: png } }), null);
  assert.equal(readPre({ session_id: 's1', tool_input: { file_path: path.join(root, 'missing.txt') } }), null);
}));

test('mcp-post shortens a big text result in each shape and saves the full text', () => {
  const text = 'y'.repeat(30000) + 'END';
  const asArray = mcpPost({ session_id: 's2', tool_name: 'mcp__x__y', tool_response: [{ type: 'text', text }] });
  const shown = asArray.hookSpecificOutput.updatedMCPToolOutput[0].text;
  assert.ok(shown.length < 5000);
  assert.match(shown, /END$/);
  const savedPath = /kept in (\S+)/.exec(shown)[1];
  assert.equal(fs.readFileSync(savedPath, 'utf8'), text);
  const asObject = mcpPost({ session_id: 's2', tool_name: 'mcp__x__y', tool_response: { content: [{ type: 'text', text }], isError: false } });
  assert.equal(asObject.hookSpecificOutput.updatedMCPToolOutput.isError, false);
  const asString = mcpPost({ session_id: 's2', tool_name: 'mcp__x__y', tool_response: text });
  assert.equal(typeof asString.hookSpecificOutput.updatedMCPToolOutput, 'string');
});

test('the stored files of the own session may be read and searched without a question, nothing else', () => {
  const text = 'y'.repeat(30000);
  const out = mcpPost({ session_id: 'own1', tool_name: 'mcp__x__y', tool_response: text });
  const saved = /kept in (\S+)/.exec(out.hookSpecificOutput.updatedMCPToolOutput)[1];
  const decide = (session_id, tool_input) => (readPre({ session_id, tool_input }) || { hookSpecificOutput: {} }).hookSpecificOutput.permissionDecision;
  assert.equal(decide('own1', { path: saved, pattern: 'y' }), 'allow');
  assert.equal(decide('own1', { file_path: saved, offset: 1, limit: 50 }), 'allow');
  assert.equal(decide('own1', { path: path.dirname(saved), pattern: 'y' }), 'allow');
  assert.equal(decide('own2', { file_path: saved }), undefined);
  assert.equal(decide(undefined, { file_path: saved }), undefined);
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'secret');
  assert.equal(decide('own1', { file_path: outside }), undefined);
  assert.equal(decide('own1', { file_path: `${path.dirname(saved)}/../../outside.txt` }), undefined);
  assert.equal(decide('own1', { pattern: 'y' }), undefined);
  fs.symlinkSync(root, path.join(path.dirname(saved), 'link'), 'junction');
  assert.equal(decide('own1', { file_path: path.join(path.dirname(saved), 'link', 'outside.txt') }), undefined);
  fs.writeFileSync(path.join(path.dirname(saved), 'huge.txt'), 'x'.repeat(200000));
  withConfig({ read: { enabled: true } }, () => assert.equal(decide('own1', { file_path: path.join(path.dirname(saved), 'huge.txt') }), 'deny'));
});

test('mcp-post leaves small results and non-text results alone', () => {
  assert.equal(mcpPost({ session_id: 's2', tool_name: 'mcp__x__y', tool_response: [{ type: 'text', text: 'small' }] }), null);
  const image = [{ type: 'text', text: 'y'.repeat(30000) }, { type: 'image', data: 'abc' }];
  assert.equal(mcpPost({ session_id: 's2', tool_name: 'mcp__x__y', tool_response: image }), null);
});

test('session-end deletes the stored files of that session', () => {
  const dir = sessionDir('s3');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.log'), 'x');
  sessionEnd({ session_id: 's3' });
  assert.equal(fs.existsSync(dir), false);
});

// ---- handoff helpers ----
const { handoffDir, handoffName, projectRoot, listHandoffs, sameProject, parseHandoff } = require('../scripts/handoff');

test('handoff folder sits under AI_LEAN_CONTEXT_DIR in tests', () => {
  assert.equal(handoffDir(), `${root.replace(/\\/g, '/')}/handoff`);
});

test('handoffName keeps letters, digits and dashes only', () => {
  assert.equal(handoffName('Fix CRM pages!'), 'fix-crm-pages');
  assert.equal(handoffName(''), 'handoff');
  assert.equal(handoffName('  --  '), 'handoff');
});

test('sameProject matches the folder and its parents or children, not siblings', () => {
  assert.ok(sameProject('D:/a/repo', 'D:/a/repo'));
  assert.ok(sameProject('D:/a/repo', 'D:/a/repo/Source'));
  assert.ok(sameProject('D:/A/repo/Source', 'd:/a/repo'));
  assert.ok(!sameProject('D:/a/repo', 'D:/a/repo-2'));
  assert.ok(!sameProject('', 'D:/a/repo'));
});

test('listHandoffs filters by project, newest first, and keeps files without a project line', () => {
  const dir = handoffDir();
  fs.mkdirSync(dir, { recursive: true });
  const w = (n, body, t) => {
    const f = `${dir}/${n}.md`;
    fs.writeFileSync(f, body);
    fs.utimesSync(f, t, t);
  };
  w('old-one', '# Handoff\n\n## 0. Header\n- Project: D:/p/one\n\n## 1. Goal\n- Fix the one thing\n', 1000);
  w('new-two', '# Handoff\n\n## 0. Header\n- Project: D:/p/two\n\n## 1. Goal\n- Fix the two thing\n', 3000);
  w('legacy', '# Handoff\n\n## 1. Goal\n- No project line\n', 2000);
  assert.deepEqual(listHandoffs({ root: 'D:/p/one' }).map((r) => r.name), ['legacy', 'old-one']);
  assert.deepEqual(listHandoffs({ all: true }).map((r) => r.name), ['new-two', 'legacy', 'old-one']);
  assert.equal(parseHandoff(`${dir}/new-two.md`).goal, 'Fix the two thing');
});

test('projectRoot walks up to the folder holding .git', () => {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  assert.equal(projectRoot(path.join(repo, 'src', 'deep')), repo.replace(/\\/g, '/'));
});

// ---- auto pickup ----
const { autoPickup, topicPickup, topicScore, isContinue } = require('../scripts/handoff');
const { sessionStart, preCompact } = require('../scripts/hook');

const HC = () => loadConfig().handoff;
const FULL = () => ({ ...HC(), onClear: 'full' });

function freshProject(name) {
  const repo = path.join(root, name);
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  return repo;
}
function writeHandoff(name, project, goal, ageMs, extra = '') {
  const dir = handoffDir();
  fs.mkdirSync(dir, { recursive: true });
  const f = `${dir}/${name}.md`;
  fs.writeFileSync(f, `# Handoff: ${name}\n\n## 0. Header\n- Project: ${project.replace(/\\/g, '/')}\n\n## 1. Goal\n- ${goal}\n${extra}`);
  const t = (Date.now() - ageMs) / 1000;
  fs.utimesSync(f, t, t);
  return f;
}
const HOUR = 3600 * 1000;

test('with onClear "full" the fresh handoff is loaded once after /clear; the default is a pointer', () => {
  const repo = freshProject('auto-a');
  writeHandoff('topic-a', repo, 'Fix the A page', HOUR);
  const pointer = autoPickup({ source: 'clear', cwd: repo }).text;
  assert.doesNotMatch(pointer, /restored the handoff/);
  assert.match(pointer, /topic-a/);
  const first = autoPickup({ source: 'clear', cwd: repo }, Date.now(), FULL()).text;
  assert.match(first, /restored the handoff "topic-a"/);
  assert.match(first, /Fix the A page/);
  const second = autoPickup({ source: 'clear', cwd: repo }, Date.now(), FULL()).text;
  assert.doesNotMatch(second, /restored the handoff/);
});

test('a stale handoff after /clear gives only a pointer, even with onClear "full"', () => {
  const repo = freshProject('auto-b');
  writeHandoff('topic-b', repo, 'Old B work', 3 * 24 * HOUR);
  const out = autoPickup({ source: 'clear', cwd: repo }, Date.now(), FULL()).text;
  assert.doesNotMatch(out, /restored the handoff/);
  assert.match(out, /topic-b \(3 days ago\)/);
});

test('startup gives a pointer, never the whole file; resume gives nothing; compact gives one line only for a fresh handoff', () => {
  const repo = freshProject('auto-c');
  const f = writeHandoff('topic-c', repo, 'Do C', HOUR, '- secret body line\n');
  const out = autoPickup({ source: 'startup', cwd: repo }).text;
  assert.match(out, /pickup <name>/);
  assert.doesNotMatch(out, /secret body line/);
  assert.equal(autoPickup({ source: 'resume', cwd: repo }).text, '');
  const compact = autoPickup({ source: 'compact', cwd: repo }).text;
  assert.match(compact, /after this compaction, the handoff "topic-c"/);
  assert.doesNotMatch(compact, /secret body line/);
  const old = (Date.now() - 30 * HOUR) / 1000;
  fs.utimesSync(f, old, old);
  assert.equal(autoPickup({ source: 'compact', cwd: repo }).text, '');
});

test('handoffs of other projects and legacy files without a project are ignored', () => {
  const repo = freshProject('auto-d');
  writeHandoff('other-project', 'D:/somewhere/else', 'Not mine', HOUR);
  fs.writeFileSync(`${handoffDir()}/legacy-d.md`, '# Handoff\n\n## 1. Goal\n- legacy\n');
  assert.equal(autoPickup({ source: 'clear', cwd: repo }).text, '');
  assert.equal(topicPickup({ prompt: 'continue', session_id: 'd1', cwd: repo }), '');
});

test('a huge handoff is cut and points to the full file', () => {
  const repo = freshProject('auto-e');
  const f = writeHandoff('topic-e', repo, 'Big E', HOUR, Array.from({ length: 3000 }, (_, i) => `- line ${i} of notes`).join('\n'));
  const out = autoPickup({ source: 'clear', cwd: repo }, Date.now(), FULL()).text;
  assert.ok(out.length <= HC().maxChars, `${out.length} characters`);
  assert.match(out, /handoff cut to fit/);
  assert.ok(out.includes(f.replace(/\\/g, '/')));
});

test('the session-start hook returns additionalContext, and initialUserMessage only when configured and fresh', () => {
  const repo = freshProject('auto-f');
  writeHandoff('topic-f', repo, 'Do F', HOUR);
  const out = sessionStart({ source: 'startup', cwd: repo, session_id: 's1' });
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(out.hookSpecificOutput.additionalContext, /topic-f/);
  assert.equal(out.hookSpecificOutput.initialUserMessage, undefined);
  const bare = sessionStart({ source: 'startup', cwd: path.join(root, 'no-handoffs'), session_id: 's2' });
  assert.doesNotMatch(bare.hookSpecificOutput.additionalContext, /saved handoffs/);
  const withMsg = autoPickup({ source: 'clear', cwd: repo }, Date.now(), { ...HC(), clearMessage: 'continue' });
  assert.equal(withMsg.initialUserMessage, 'continue');
  assert.equal(autoPickup({ source: 'startup', cwd: repo }, Date.now(), { ...HC(), clearMessage: 'continue' }).initialUserMessage, '');
});

test('topic scoring: name words count more than goal words; accents and stop words are ignored', () => {
  const row = { name: 'fix-crm-dashboard', goal: 'Repair the follow-up widget of the dashboard' };
  assert.ok(topicScore('please look at the crm dashboard', row) >= 2);
  assert.ok(topicScore('Sửa bảng điều khiển widget follow-up', row) >= 1);
  assert.equal(topicScore('change the footer colour', row), 0);
  assert.ok(isContinue('tiếp tục'));
  assert.ok(isContinue('Continue please'));
  assert.ok(!isContinue('continue the work on the marketplace listing cards and add pagination to all of the pages please now'));
});

test('the first message picks the handoff by topic, or the newest one on "continue", and only the first message', () => {
  const repo = freshProject('auto-t');
  writeHandoff('marketplace-cards', repo, 'Align listing card actions', 5 * HOUR);
  writeHandoff('crm-calendar', repo, 'Reschedule rules', 2 * HOUR);
  const byTopic = topicPickup({ prompt: 'back to the marketplace cards: add the badge', session_id: 't1', cwd: repo });
  assert.match(byTopic, /restored the handoff "marketplace-cards"/);
  assert.equal(topicPickup({ prompt: 'continue', session_id: 't1', cwd: repo }), ''); // second message of that session
  const cont = topicPickup({ prompt: 'tiếp tục', session_id: 't2', cwd: repo });
  assert.match(cont, /restored the handoff "crm-calendar"/);
  assert.equal(topicPickup({ prompt: 'rename the footer link', session_id: 't3', cwd: repo }), '');
  assert.equal(topicPickup({ prompt: '/clear', session_id: 't4', cwd: repo }), '');
  assert.match(topicPickup({ prompt: 'continue', session_id: 't4', cwd: repo }), /crm-calendar/); // a slash command does not use up the first message
});

test('PreCompact prints the section guide, and nothing when switched off', () => {
  assert.match(preCompact().rawText, /Decisions made/);
});

// ---- auto handoff ----
const { contextTokens, autoHandoff } = require('../scripts/autosave');

function transcript(name, usages) {
  const f = path.join(root, `${name}.jsonl`);
  const lines = [];
  for (const u of usages) {
    lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }));
    lines.push(JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', usage: u } }));
  }
  fs.writeFileSync(f, lines.join('\n') + '\n');
  return f;
}
const U = (n) => ({ input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: n, output_tokens: 50 });
/** autoHandoff with a limit of 100k, whatever the default is. */
const autoHandoff100k = (input) => withConfig({ handoff: { autoSaveTokens: 100000 } }, () => autoHandoff(input));

test('the default limit is 150k', () => {
  assert.equal(loadConfig().handoff.autoSaveTokens, 150000);
});

test('contextTokens sums the last assistant usage, ignores sidechains, and returns 0 when unknown', () => {
  const f = transcript('t1', [U(1000), U(5000)]);
  assert.equal(contextTokens(f), 2 + 100 + 5000 + 50);
  fs.appendFileSync(f, JSON.stringify({ type: 'assistant', isSidechain: true, message: { usage: U(999999) } }) + '\n');
  assert.equal(contextTokens(f), 5152);
  assert.equal(contextTokens(path.join(root, 'missing.jsonl')), 0);
});

test('autoHandoff stays quiet under the limit and tells Claude to call the skill once over it', () => {
  const repo = freshProject('auto-g');
  const low = transcript('t2', [U(20000)]);
  assert.equal(autoHandoff({ transcript_path: low, session_id: 'g1', cwd: repo, prompt: 'go on' }), '');
  const high = transcript('t3', [U(150000)]);
  const first = autoHandoff({ transcript_path: high, session_id: 'g2', cwd: repo, prompt: 'go on' });
  assert.match(first, /about 150k tokens/);
  assert.match(first, /skill "ai-lean-context:handoff"/);
  // same size again: no repeat
  assert.equal(autoHandoff({ transcript_path: high, session_id: 'g2', cwd: repo, prompt: 'next' }), '');
  // grew by the reminder step: repeats
  const higher = transcript('t4', [U(210000)]);
  assert.match(autoHandoff({ transcript_path: higher, session_id: 'g2', cwd: repo, prompt: 'next' }), /about 210k tokens/);
});

test('autoHandoff skips slash commands, lists existing handoff names, and re-arms after the context shrinks', () => {
  const repo = freshProject('auto-h');
  writeHandoff('keep-me', repo, 'Existing', HOUR);
  const high = transcript('t5', [U(150000)]);
  assert.equal(autoHandoff({ transcript_path: high, session_id: 'h1', cwd: repo, prompt: '/clear' }), '');
  assert.equal(autoHandoff({ transcript_path: high, session_id: 'h1', cwd: repo, prompt: '/ai-lean-context:handoff x' }), '');
  const text = autoHandoff({ transcript_path: high, session_id: 'h1', cwd: repo, prompt: 'continue' });
  assert.match(text, /Existing handoffs of this project: keep-me/);
  const small = transcript('t6', [U(3000)]);
  assert.equal(autoHandoff({ transcript_path: small, session_id: 'h1', cwd: repo, prompt: 'x' }), '');
  assert.match(autoHandoff({ transcript_path: high, session_id: 'h1', cwd: repo, prompt: 'x' }), /about 150k/);
});

test('autoHandoff reminds again after a compaction, even when the next prompt is already over the limit', () => {
  const { sessionStart } = require('../scripts/hook');
  const repo = freshProject('auto-j');
  const ask = (id, name, size) => autoHandoff100k({ transcript_path: transcript(name, [U(size)]), session_id: id, cwd: repo, prompt: 'go on' });
  // the compaction event clears the mark: a small drop (140k to 105k) is enough
  assert.match(ask('j1', 'j1a', 140000), /about 140k/);
  assert.equal(ask('j1', 'j1b', 105000), '');
  sessionStart({ session_id: 'j1', cwd: repo, source: 'compact' });
  assert.match(ask('j1', 'j1c', 105000), /about 105k/);
  assert.equal(ask('j1', 'j1d', 120000), '');
  // any other start keeps the mark
  sessionStart({ session_id: 'j1', cwd: repo, source: 'resume' });
  assert.equal(ask('j1', 'j1e', 120000), '');
  // no event seen (rewind, or a mark left by an older version): a drop of more than one step clears it, a smaller one does not
  assert.match(ask('j2', 'j2a', 317000), /about 317k/);
  assert.equal(ask('j2', 'j2b', 280000), '');
  assert.match(ask('j2', 'j2c', 141000), /about 141k/);
  assert.equal(ask('j2', 'j2d', 150000), '');
});

test('contextTokens uses the size after a compaction until the next answer, so /compact brings no false reminder', () => {
  const { sessionStart } = require('../scripts/hook');
  const repo = freshProject('auto-k');
  const f = transcript('k1', [U(317000)]);
  const ask = () => autoHandoff100k({ transcript_path: f, session_id: 'k1', cwd: repo, prompt: 'go on' });
  assert.match(ask(), /about 317k/);
  fs.appendFileSync(f, JSON.stringify({ type: 'system', subtype: 'compact_boundary', isSidechain: false, compactMetadata: { trigger: 'manual', preTokens: 317152, postTokens: 26820 } }) + '\n');
  sessionStart({ session_id: 'k1', cwd: repo, source: 'compact' });
  assert.equal(contextTokens(f), 26820);
  assert.equal(ask(), '');
  // a message that only mentions the word is not a compaction
  fs.appendFileSync(f, JSON.stringify({ type: 'user', message: { role: 'user', content: 'what is "compact_boundary"?' } }) + '\n');
  assert.equal(contextTokens(f), 26820);
  fs.appendFileSync(f, JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', usage: U(110000) } }) + '\n');
  assert.match(ask(), /about 110k/);
});

test('the prompt-submit hook output has the hook format', () => {
  const { promptSubmit } = require('../scripts/hook');
  const repo = freshProject('auto-i');
  const high = transcript('t7', [U(150000)]);
  const out = promptSubmit({ transcript_path: high, session_id: 'i1', cwd: repo, prompt: 'go' });
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.equal(promptSubmit({ prompt: 'no transcript' }), null);
});

// ---- v0.6.0: one pickup per session, hook text cap, [topic: name], auto snapshot, test-runner ----
const { listSnapshots, topicTag, pruneSnapshots } = require('../scripts/handoff');
const { snapshot } = require('../scripts/snapshot');
const { promptSubmit, stop } = require('../scripts/hook');
const { HOOK_TEXT_CAP, readSession } = require('../scripts/lib');

const say = (session_id, cwd, prompt) => {
  const out = promptSubmit({ session_id, cwd, prompt });
  return out ? out.hookSpecificOutput.additionalContext : '';
};

test('a session that ended and is resumed does not load its handoff again', () => {
  const repo = freshProject('res-a');
  writeHandoff('resume-invoice', repo, 'Export invoices', HOUR);
  assert.match(say('res-1', repo, 'work on the resume invoice task'), /restored the handoff "resume-invoice"/);
  sessionEnd({ session_id: 'res-1', cwd: repo, reason: 'other' });
  assert.equal(say('res-1', repo, 'resume invoice again'), '');
  // Notes lost (session older than this version): the resume event alone is enough.
  sessionStart({ session_id: 'res-2', cwd: repo, source: 'resume' });
  assert.equal(say('res-2', repo, 'resume invoice again'), '');
});

test('/pickup name counts as the pickup: the next message does not load the same file again', () => {
  const repo = freshProject('res-b');
  writeHandoff('pick-ledger', repo, 'Ledger', HOUR);
  assert.equal(say('res-3', repo, '/ai-lean-context:pickup pick-ledger'), '');
  assert.equal(say('res-3', repo, 'what does the ledger pick do'), '');
  assert.equal(readSession('res-3').topic, 'pick-ledger');
});

test('the auto handoff reminder keeps its step after the session is closed and resumed', () => {
  const repo = freshProject('res-c');
  const input = { session_id: 'res-4', cwd: repo, prompt: 'go', transcript_path: transcript('res-4', [U(120000)]) };
  assert.match(autoHandoff100k(input), /context is now about/);
  sessionEnd({ session_id: 'res-4', cwd: repo, reason: 'other' });
  assert.equal(autoHandoff100k(input), '');
});

test('hook text stays under the Claude Code limit, also with the reminder added, and keeps Next steps', () => {
  const repo = freshProject('cap-a');
  const lines = (n, w) => Array.from({ length: n }, (_, i) => `- ${w} ${i} some detail text here`).join('\n');
  const f = writeHandoff('cap-report', repo, 'Cap report', HOUR);
  fs.appendFileSync(f, `\n## 2. Files changed\n${lines(300, 'file')}\n\n## 3. Decisions made\n- chose A because B\n\n## 4. Technical state\n${lines(200, 'state')}\n\n## 5. Next steps\n- LAST-STEP-MARK\n`);
  const out = promptSubmit({ session_id: 'cap-1', cwd: repo, prompt: 'continue the cap report', transcript_path: transcript('cap-1', [U(150000)]) });
  const text = out.hookSpecificOutput.additionalContext;
  assert.ok(text.length < HOOK_TEXT_CAP, `${text.length} characters`);
  assert.match(text, /restored the handoff "cap-report"/);
  assert.match(text, /LAST-STEP-MARK/);
  assert.match(text, /chose A because B/);
  assert.match(text, /section shortened to fit/);
  assert.match(text, /context is now about/);
});

test('topicTag reads the tag only at the start of what the user typed', () => {
  assert.equal(topicTag('[topic: CRM Schedule] fix it'), 'crm-schedule');
  assert.equal(topicTag('  [Topic:billing]'), 'billing');
  assert.equal(topicTag('[topic: l\u1ecbch h\u1eb9n \u0111\u1eb7t c\u1ecdc] x'), 'lich-hen-dat-coc');
  assert.equal(topicTag('see [topic: billing]'), '');
  assert.equal(topicTag('[topic: <name>] x'), '');
  assert.equal(topicTag('<pasted_content id="1">\n[topic: billing] x\n</pasted_content id="1">\nreview this'), '');
  assert.equal(topicTag('<ide_opened_file>a.ts</ide_opened_file>\n[topic: billing] x'), 'billing');
});

test('a topic tag wins over the word match, and an unknown name loads nothing but names the session', () => {
  const repo = freshProject('tag-a');
  writeHandoff('tag-calendar', repo, 'Calendar reminders', HOUR);
  writeHandoff('tag-billing', repo, 'Billing', 2 * HOUR);
  assert.match(say('tag-1', repo, '[topic: tag-billing] the calendar reminders are wrong'), /restored the handoff "tag-billing"/);
  const none = say('tag-2', repo, '[topic: brand new] calendar reminders');
  assert.match(none, /set the topic of this session to "brand-new"/);
  assert.doesNotMatch(none, /restored/);
  assert.equal(readSession('tag-2').topic, 'brand-new');
  assert.equal(say('tag-2', repo, '[topic: tag-billing] later message'), '');
});

test('a topic tag never loads the handoff of another project', () => {
  const repo = freshProject('tag-b');
  writeHandoff('tag-foreign', freshProject('tag-c'), 'SECRET-GOAL', HOUR);
  const out = say('tag-3', repo, '[topic: tag-foreign] go');
  assert.match(out, /belongs to another project/);
  assert.doesNotMatch(out, /SECRET-GOAL/);
});

test('words inside pasted text do not pick a topic', () => {
  const repo = freshProject('tag-d');
  writeHandoff('paste-gateway', repo, 'Gateway', HOUR);
  assert.equal(say('tag-4', repo, 'review this <pasted_content id="7">paste gateway notes</pasted_content id="7">'), '');
});

// A real git repository with one committed file, and a transcript of tool calls.
function gitProject(name) {
  const repo = path.join(root, 'work', name);
  fs.mkdirSync(repo, { recursive: true });
  const git = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  return repo;
}
let callId = 0;
function toolCall(file, name, input, at = Date.now()) {
  fs.appendFileSync(file, JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${++callId}`, name, input }] } }) + '\n');
}

test('the Stop hook lists edited files with git diff --stat, and prints nothing', () => {
  const repo = gitProject('snap-a');
  const tr = path.join(root, 'snap-a.jsonl');
  fs.writeFileSync(tr, '');
  say('snapaaaa-1', repo, 'rename the invoice column');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'x\n');
  toolCall(tr, 'Edit', { file_path: path.join(repo, 'a.txt') });
  toolCall(tr, 'Write', { file_path: path.join(repo, 'new.txt') });
  toolCall(tr, 'Read', { file_path: path.join(repo, 'read-only.txt') });
  assert.equal(stop({ session_id: 'snapaaaa-1', cwd: repo, transcript_path: tr }), null);
  const file = path.join(handoffDir(), 'session-snapaaaa', 'auto.md');
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /`a\.txt` \(1 edit\)/);
  assert.match(text, /`new\.txt` \(1 edit, new file, not in git yet\)/);
  assert.match(text, /a\.txt \| 1 \+/);
  assert.match(text, /Last request: rename the invoice column/);
  assert.doesNotMatch(text, /read-only/);
  assert.equal(listSnapshots({ root: projectRoot(repo) }).length, 1);
});

test('one edit is counted once: records without a call id and repeated ids are not counted', () => {
  const repo = gitProject('snap-f');
  const tr = path.join(root, 'snap-f.jsonl');
  toolCall(tr, 'Edit', { file_path: path.join(repo, 'a.txt') });
  const line = JSON.parse(fs.readFileSync(tr, 'utf8'));
  fs.appendFileSync(tr, JSON.stringify(line) + '\n');
  delete line.message.content[0].id;
  fs.appendFileSync(tr, JSON.stringify(line) + '\n');
  assert.match(fs.readFileSync(snapshot({ session_id: 'snapjjjj-1', cwd: repo, transcript_path: tr }), 'utf8'), /\(1 edit\)/);
});

test('saving a handoff removes the snapshot; later edits write <name>/auto.md; the handoff file is never touched', () => {
  const repo = gitProject('snap-b');
  const tr = path.join(root, 'snap-b.jsonl');
  const input = { session_id: 'snapbbbb-1', cwd: repo, transcript_path: tr };
  toolCall(tr, 'Edit', { file_path: path.join(repo, 'a.txt') }, Date.now() - 60000);
  assert.ok(snapshot(input).endsWith('session-snapbbbb/auto.md'));
  const f = writeHandoff('snap-topic', repo, 'Snap topic', 0);
  const before = fs.readFileSync(f, 'utf8');
  toolCall(tr, 'Skill', { skill: 'ai-lean-context:handoff', args: 'snap-topic' });
  toolCall(tr, 'Write', { file_path: f });
  assert.equal(snapshot(input), '');
  assert.equal(fs.existsSync(path.join(handoffDir(), 'session-snapbbbb')), false);
  toolCall(tr, 'Edit', { file_path: path.join(repo, 'a.txt') }, Date.now() + 5000);
  assert.ok(snapshot(input).endsWith('snap-topic/auto.md'));
  assert.equal(fs.readFileSync(f, 'utf8'), before);
});

test('two sessions on one topic keep separate snapshots; a session with no edits writes none', () => {
  const repo = gitProject('snap-c');
  for (const s of ['snapcccc-1', 'snapdddd-1']) {
    const tr = path.join(root, `${s}.jsonl`);
    say(s, repo, '[topic: shared work] go');
    toolCall(tr, 'Edit', { file_path: path.join(repo, 'a.txt') });
    snapshot({ session_id: s, cwd: repo, transcript_path: tr });
  }
  assert.deepEqual(fs.readdirSync(path.join(handoffDir(), 'shared-work')).sort(), ['auto-snapdddd.md', 'auto.md']);
  const quiet = path.join(root, 'quiet.jsonl');
  toolCall(quiet, 'Read', { file_path: path.join(repo, 'a.txt') });
  assert.equal(snapshot({ session_id: 'snapeeee-1', cwd: repo, transcript_path: quiet }), '');
});

test('"continue" after /clear uses the cleared session: its snapshot when it had no handoff, else its handoff', () => {
  const repo = gitProject('snap-d');
  writeHandoff('legacy-import', repo, 'Old unrelated work', 3 * HOUR);
  const tr = path.join(root, 'snap-d.jsonl');
  say('snapffff-1', repo, 'CLEAR-REQUEST-MARK please');
  toolCall(tr, 'Edit', { file_path: path.join(repo, 'a.txt') });
  sessionEnd({ session_id: 'snapffff-1', cwd: repo, transcript_path: tr, reason: 'clear' }); // no Stop: the turn was interrupted
  const start = sessionStart({ session_id: 'snapgggg-1', cwd: repo, source: 'clear' });
  assert.match(start.hookSpecificOutput.additionalContext, /Unsaved work[\s\S]*CLEAR-REQUEST-MARK/);
  const text = say('snapgggg-1', repo, 'continue');
  assert.match(text, /had no handoff[\s\S]*CLEAR-REQUEST-MARK/);
  assert.doesNotMatch(text, /restored the handoff/);

  writeHandoff('clear-mine', repo, 'Mine', HOUR);
  writeHandoff('clear-parallel', repo, 'Saved later by a parallel session', 0);
  say('snaphhhh-1', repo, '[topic: clear-mine] go');
  sessionEnd({ session_id: 'snaphhhh-1', cwd: repo, reason: 'clear' });
  sessionStart({ session_id: 'snapiiii-1', cwd: repo, source: 'clear' });
  assert.match(say('snapiiii-1', repo, 'continue'), /restored the handoff "clear-mine"/);
});

test('old snapshots are deleted, attachments and handoffs stay', () => {
  const repo = freshProject('snap-e');
  const dir = path.join(handoffDir(), 'prune-me');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'notes.md'), 'attachment');
  const f = path.join(dir, 'auto.md');
  fs.writeFileSync(f, `# Auto snapshot: prune-me\n- Project: ${projectRoot(repo)}\n`);
  fs.utimesSync(f, new Date(Date.now() - 20 * 24 * HOUR), new Date(Date.now() - 20 * 24 * HOUR));
  pruneSnapshots(14 * 24 * HOUR);
  assert.deepEqual(fs.readdirSync(dir), ['notes.md']);
});

test('the agents are English only, cannot edit files and name a model', () => {
  for (const [name, model] of [['test-runner', 'haiku'], ['code-reader', 'haiku'], ['code-reviewer', 'sonnet']]) {
    const text = fs.readFileSync(path.join(__dirname, '..', 'agents', `${name}.md`), 'utf8');
    assert.match(text, new RegExp(`^---\\r?\\nname: ${name}\\r?\\n`));
    assert.match(text, new RegExp(`^model: ${model}\\r?$`, 'm'));
    assert.doesNotMatch(text, /[^\x00-\x7f]/);
    assert.doesNotMatch((/^tools: (.*)$/m.exec(text) || [])[1], /Edit|Write/);
  }
});

// ---- v0.9.0: subagents start by themselves (scripts/delegate.js) ----
const { delegateRule } = require('../scripts/delegate');
const allOn = { enabled: true, read: true, test: true, review: true };

test('the delegation rule names every agent of the plugin, and only existing ones', () => {
  const text = delegateRule('startup', allOn);
  const named = [...text.matchAll(/ai-lean-context:([\w-]+)/g)].map((m) => m[1]).sort();
  const files = fs.readdirSync(path.join(__dirname, '..', 'agents')).map((f) => f.replace(/\.md$/, '')).sort();
  assert.deepEqual(named, files);
  assert.doesNotMatch(text, /[^\x00-\x7f]/);
  assert.ok(text.length < 2000, `${text.length} characters`);
});

test('the delegation rule can be switched off, whole or per kind, and is not repeated on resume', () => {
  assert.equal(delegateRule('startup', { ...allOn, enabled: false }), '');
  assert.equal(delegateRule('startup', { enabled: true, read: false, test: false, review: false }), '');
  assert.equal(delegateRule('resume', allOn), '');
  const text = delegateRule('compact', { ...allOn, review: false });
  assert.match(text, /^ai-lean-context delegation\. If you run on a Haiku model, ignore this note/);
  assert.match(text, /code-reader/);
  assert.match(delegateRule('startup', allOn), /A code review of more than about three files/);
  assert.match(delegateRule('startup', allOn), /A smaller review, or files you have just read or edited: review them yourself/);
  assert.match(delegateRule('startup', allOn), /One test file, or a lint or type-check that prints little: run it yourself/);
  assert.doesNotMatch(text, /code-reviewer/);
});

test('session start sends the rule with the handoff, below the hook text limit', () => {
  const { sessionStart } = require('../scripts/hook');
  const repo = freshProject('delegate-a');
  const file = path.join(handoffDir(), 'delegate-a-topic.md');
  fs.writeFileSync(file, `# Handoff: delegate-a-topic\n- Project: ${projectRoot(repo)}\n\n## 1. Goal\n- paint\n\n## 4. Technical state\n${'- a long line of technical state\n'.repeat(600)}`);
  const cfgFile = path.join(root, 'config.json');
  const had = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : null;
  try {
    fs.writeFileSync(cfgFile, JSON.stringify({ handoff: { onStartup: 'full' } }));
    const text = sessionStart({ source: 'startup', cwd: repo, session_id: 'del-1' }).hookSpecificOutput.additionalContext;
    assert.match(text, /^ai-lean-context delegation/);
    assert.match(text, /Handoff: delegate-a-topic/);
    assert.ok(text.length <= 10000, `${text.length} characters`);
    fs.writeFileSync(cfgFile, JSON.stringify({ delegate: { enabled: false } }));
    assert.equal(sessionStart({ source: 'startup', cwd: path.join(root, 'no-handoffs'), session_id: 'del-2' }), null);
  } finally {
    if (had === null) fs.rmSync(cfgFile, { force: true });
    else fs.writeFileSync(cfgFile, had);
    fs.rmSync(file, { force: true });
  }
});

// ---- v0.7.0: automatic /clear (scripts/autoclear.js, called by the module hooks/auto-clear.ts) ----
const { check, link, lastReply } = require('../scripts/autoclear');
const { writeSession } = require('../scripts/lib');

/** A session whose last turn ended `idleMs` ago, with a context of `tokens` and a handoff saved in that turn. */
function finishedTurn(id, { tokens = 150000, idleMs = 1000, saved = true, edits = false, topic = `topic-${id}` } = {}) {
  const repo = freshProject(id);
  const tr = path.join(root, `${id}.jsonl`);
  const ended = Date.now() - idleMs;
  const rec = (o) => JSON.stringify(o);
  fs.writeFileSync(tr, [
    rec({ type: 'user', message: { role: 'user', content: 'an older request' } }),
    rec({ type: 'assistant', message: { content: [{ type: 'text', text: 'an older answer' }] } }),
    rec({ type: 'user', message: { role: 'user', content: 'paint the door' } }),
    rec({ type: 'assistant', message: { content: [{ type: 'text', text: 'Should the door be blue or green?' }] } }),
    rec({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } }),
    rec({ type: 'assistant', message: { content: [{ type: 'text', text: 'The handoff is saved.' }], usage: { input_tokens: tokens, output_tokens: 0 } } }),
  ].join('\n') + '\n');
  const file = writeHandoff(topic, repo, 'Paint the door', 0);
  const at = (saved ? ended - 100 : ended - 120000) / 1000;
  fs.utimesSync(file, at, at);
  writeSession(id, { firstSeen: true, topic, transcript: tr, lastPromptAt: ended - 60000, lastStopAt: ended, snapFile: edits ? 'x/auto.md' : '' });
  return { repo, topic, tr };
}
const ask = (session_id, prompt = 'green') => check({ session_id, prompt });

test('auto clear: only after a turn that saved the handoff, with a large context and nothing unsaved', () => {
  const { topic } = finishedTurn('ac-yes');
  const yes = ask('ac-yes');
  assert.equal(yes.clear, true);
  assert.equal(yes.topic, topic);
  assert.match(yes.notice, /\/resume/);
  assert.equal(readSession('ac-yes').autoClearReady, true);
  for (const p of ['/clear', '/compact keep it', '/ai-lean-context:handoffs', '/handoff x', '!ls', '# note']) assert.equal(ask('ac-yes', p).clear, false, p);
  for (const p of ['/invoicer review', '/code-review', '/frontend-design:frontend-design fix it']) assert.equal(ask('ac-yes', p).clear, true, p);
  finishedTurn('ac-old', { saved: false });
  assert.match(ask('ac-old').why, /older/);
  finishedTurn('ac-edits', { edits: true });
  assert.match(ask('ac-edits').why, /edits/);
  finishedTurn('ac-small', { tokens: 60000 });
  assert.match(ask('ac-small').why, /small/);
  assert.equal(ask('ac-unknown-session').clear, false);
});

test('auto clear: a pause longer than the prompt cache lives clears a smaller context, but not a tiny one', () => {
  finishedTurn('ac-cold', { tokens: 60000, idleMs: 61 * 60 * 1000 });
  assert.equal(ask('ac-cold').clear, true);
  finishedTurn('ac-warm', { tokens: 60000, idleMs: 59 * 60 * 1000 });
  assert.equal(ask('ac-warm').clear, false);
  finishedTurn('ac-tiny', { tokens: 20000, idleMs: 600 * 60 * 1000 });
  assert.equal(ask('ac-tiny').clear, false);
});

test('auto clear: a turn that is still running, or was interrupted, does not count', () => {
  finishedTurn('ac-running');
  writeSession('ac-running', { lastPromptAt: Date.now() });
  assert.equal(ask('ac-running').clear, false);
});

test('auto clear: handoff.autoClear false switches it off, and Claude tells the user to type /clear', () => {
  const { tr, repo } = finishedTurn('ac-off');
  const cfgFile = path.join(root, 'config.json');
  const old = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : null;
  const save = () => autoHandoff({ transcript_path: tr, session_id: 'ac-off', cwd: repo, prompt: 'go on' });
  try {
    ask('ac-off');
    assert.match(save(), /do not have to type \/clear/);
    writeSession('ac-off', { last: 0 });
    fs.writeFileSync(cfgFile, JSON.stringify({ handoff: { autoClear: false } }));
    assert.equal(ask('ac-off').clear, false);
    assert.equal(readSession('ac-off').autoClearReady, false);
    assert.match(save(), /tell the user in one line to type \/clear/);
  } finally {
    if (old === null) fs.rmSync(cfgFile, { force: true });
    else fs.writeFileSync(cfgFile, old);
  }
});

test('without a running module Claude still tells the user to type /clear', () => {
  const { tr, repo } = finishedTurn('ac-nomodule');
  assert.match(autoHandoff({ transcript_path: tr, session_id: 'ac-nomodule', cwd: repo, prompt: 'go on' }), /tell the user in one line to type \/clear/);
});

test('after the automatic clear a short answer loads the handoff and the last reply of the cleared session', () => {
  const { repo, topic, tr } = finishedTurn('ac-link');
  assert.equal(lastReply(tr), 'Should the door be blue or green?\n\nThe handoff is saved.');
  assert.deepEqual(link({ session_id: 'ac-link', from: 'ac-link' }), { linked: false });
  assert.deepEqual(link({ session_id: 'ac-link-new', from: 'ac-link' }), { linked: true });
  const text = say('ac-link-new', repo, 'green');
  assert.match(text, new RegExp(`restored the handoff "${topic}"`));
  assert.match(text, /<last_reply>\nShould the door be blue or green\?/);
  assert.doesNotMatch(text, /an older answer/);
  assert.equal(say('ac-link-new', repo, 'green again'), '');
  assert.equal(readSession('ac-link-new').topic, topic);
});

test('in a terminal the SessionStart hook runs after the module has linked the sessions: the link stays', () => {
  const { sessionStart } = require('../scripts/hook');
  const { repo, topic } = finishedTurn('ac-late');
  sessionEnd({ session_id: 'ac-late', cwd: repo, reason: 'clear' });
  assert.deepEqual(link({ session_id: 'ac-late-new', from: 'ac-late' }), { linked: true });
  sessionStart({ session_id: 'ac-late-new', cwd: repo, source: 'clear' });
  assert.equal(readSession('ac-late-new').cleared.auto, true);
  assert.match(say('ac-late-new', repo, 'green'), new RegExp(`restored the handoff "${topic}"`));
  // in the other order (VS Code, Claude Desktop) the module's note replaces that of the hook
  const other = finishedTurn('ac-early');
  sessionEnd({ session_id: 'ac-early', cwd: other.repo, reason: 'clear' });
  sessionStart({ session_id: 'ac-early-new', cwd: other.repo, source: 'clear' });
  assert.deepEqual(readSession('ac-early-new').cleared, { topic: other.topic, snapFile: '' });
  link({ session_id: 'ac-early-new', from: 'ac-early' });
  assert.equal(readSession('ac-early-new').cleared.auto, true);
});

test('hooks that write the notes of one session at the same time lose nothing', async () => {
  const { spawn } = require('node:child_process');
  const lib = JSON.stringify(path.join(__dirname, '..', 'scripts', 'lib.js'));
  const run = (i) => new Promise((done) => {
    const code = `const { writeSession } = require(${lib}); for (let k = 0; k < 5; k++) writeSession('race', { ['w${i}_' + k]: 1 });`;
    spawn(process.execPath, ['-e', code], { env: { ...process.env, AI_LEAN_CONTEXT_DIR: root } }).on('exit', done);
  });
  await Promise.all(Array.from({ length: 6 }, (_, i) => run(i)));
  assert.equal(Object.keys(readSession('race')).length, 30);
  assert.deepEqual(fs.readdirSync(path.join(root, 'state')).filter((f) => /^race\..*(lock|part)$/.test(f)), []);
});

test('after the automatic clear a [topic: other] tag wins, and a long handoff plus reply stays under the hook limit', () => {
  const a = finishedTurn('ac-tag');
  writeHandoff('other-work', a.repo, 'Other work', HOUR);
  link({ session_id: 'ac-tag-new', from: 'ac-tag' });
  assert.match(say('ac-tag-new', a.repo, '[topic: other-work] go'), /restored the handoff "other-work"/);

  const b = finishedTurn('ac-long');
  fs.appendFileSync(path.join(handoffDir(), `${b.topic}.md`), `\n## Technical state\n${long(600)}\n\n## Next steps\n- LAST STEP\n`);
  fs.appendFileSync(b.tr, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `${long(400)}\nEND QUESTION?` }] } })}\n`);
  link({ session_id: 'ac-long-new', from: 'ac-long' });
  const text = say('ac-long-new', b.repo, 'yes');
  assert.ok(text.length <= HOOK_TEXT_CAP, `${text.length}`);
  assert.match(text, /LAST STEP/);
  assert.match(text, /END QUESTION\?/);
});

test('after the automatic clear a message that clearly names another handoff loads that one, with a way back', () => {
  const a = finishedTurn('ac-other', { topic: 'crm-report' });
  writeHandoff('invoicer', a.repo, 'Export the monthly bills as PDF', HOUR);
  writeHandoff('login-redirect', a.repo, 'Keep the return page after sign-in, icon buttons, table header', HOUR);
  let n = 0;
  const first = (prompt) => {
    n += 1;
    link({ session_id: `ac-other-${n}`, from: 'ac-other' });
    return { text: say(`ac-other-${n}`, a.repo, prompt), topic: readSession(`ac-other-${n}`).topic };
  };
  const named = first('is there news on the invoicer export?');
  assert.match(named.text, /restored the handoff "invoicer"/);
  assert.match(named.text, /"ai-lean-context:pickup" and "crm-report"/);
  assert.match(named.text, /<last_reply>\nShould the door be blue or green\?/);
  assert.equal(named.topic, 'invoicer'); // the next save goes into the right file
  assert.equal(first('the login redirect is still wrong').topic, 'login-redirect');
  // these go on with the cleared work
  assert.equal(first('green').topic, 'crm-report');
  assert.equal(first('put the crm report into invoicer').topic, 'crm-report'); // both are named
  assert.equal(first('/invoicer review').topic, 'crm-report'); // a command, not a topic
  assert.equal(first('make the icon buttons and the table header of the login page bigger').topic, 'crm-report'); // one word of the name, the rest from the goal
});

// ---- several handoffs fit: the user chooses ----
test('a first message that fits several handoffs loads none and lists their names', () => {
  const repo = freshProject('fits-many');
  writeHandoff('erp-ui', repo, 'rework the table header', 3000);
  writeHandoff('erp-schedule', repo, 'reminders of a visit', 2000);
  writeHandoff('erp-dashboard', repo, 'charts of the month', 1000);
  writeHandoff('billing', repo, 'invoice export', 500);
  const say = (id, prompt) => topicPickup({ prompt, session_id: id, cwd: repo });

  const many = say('m1', 'fix the erp please');
  assert.match(many, /fits 3 saved handoffs/);
  for (const n of ['erp-ui', 'erp-schedule', 'erp-dashboard']) assert.match(many, new RegExp(`^- ${n} \\(`, 'm'));
  assert.doesNotMatch(many, /billing|restored the handoff/);
  assert.equal(say('m1', 'erp-ui'), ''); // only the first message; Claude loads the chosen one with the pickup skill

  // one more word of the name, or the whole name with or without dashes, is clear enough
  assert.match(say('m2', 'the erp schedule sends no reminder'), /restored the handoff "erp-schedule"/);
  assert.match(say('m3', 'back to the ERP UI work'), /restored the handoff "erp-ui"/);
  assert.match(say('m4', 'erp-dashboard: add a chart'), /restored the handoff "erp-dashboard"/);
  assert.match(say('m5', 'send the billing file'), /restored the handoff "billing"/);
  assert.match(say('m6', '[topic: erp-ui] fix the erp'), /restored the handoff "erp-ui"/);
  // a word of the goal alone does not decide between equal names
  assert.match(say('m7', 'fix the erp header'), /fits 3 saved handoffs/);
  // plain "continue" still takes the newest one
  assert.match(say('m8', 'continue'), /restored the handoff "billing"/);
});

test('"continue" with a word that fits several handoffs takes the one that was just cleared, else asks', () => {
  const repo = freshProject('fits-cleared');
  writeHandoff('shop-ui', repo, 'table header', 3000);
  writeHandoff('shop-import', repo, 'import of a file', 1000);
  writeSession('mc1', { cleared: { topic: 'shop-ui', snapFile: '' } });
  assert.match(topicPickup({ prompt: 'continue the shop work', session_id: 'mc1', cwd: repo }), /restored the handoff "shop-ui"/);
  assert.match(topicPickup({ prompt: 'continue the shop work', session_id: 'mc2', cwd: repo }), /fits 2 saved handoffs/);
});

// ---- update of a saved handoff ----
const { applyPatch } = require('../scripts/update');
const SAVED = [
  '# Handoff: demo', '', '## 0. Header', '- Date: 2026-01-01', '- Project: D:/x', '',
  '## 2. Files changed, per repo', '### web', '- `a.ts:1` first', '', '### api', '- `b.cs:2` second', '',
  '## 4. Technical state', '- **Port** 3000 is used', '- Trap: old', '  - nested detail', '- Tests: 5/5 green', '',
  '## 5. Next steps', '- *Claude continues*:', '  1. old step', '',
].join('\n');

test('update changes only the named parts of a handoff', () => {
  const patch = [
    '@replace Next steps', '- *Claude continues*:', '  1. new step', '', '@add Files changed > web', '- `c.ts:3` third',
    '@add Files changed > docs', '- `d.md` fourth', '@remove Technical state', '- Trap: old', '- Tests: 5/5', '@add technical state', '- Tests: 6/6 green',
  ].join('\n');
  const { text, changed } = applyPatch(SAVED, patch, { date: '2026-02-02 (10:00)', project: 'D:/other' });
  assert.equal(text, [
    '# Handoff: demo', '', '## 0. Header', '- Date: 2026-02-02 (10:00)', '- Project: D:/x', '',
    '## 2. Files changed, per repo', '### web', '- `a.ts:1` first', '- `c.ts:3` third', '', '### api', '- `b.cs:2` second', '### docs', '- `d.md` fourth', '',
    '## 4. Technical state', '- **Port** 3000 is used', '- Tests: 6/6 green', '',
    '## 5. Next steps', '- *Claude continues*:', '  1. new step', '',
  ].join('\n'));
  assert.equal(changed.length, 3);
  const win = applyPatch(SAVED.replace(/\n/g, '\r\n'), '@add Technical state\r\n- x', {}).text;
  assert.equal(win.replace(/\r\n/g, '').includes('\n'), false); // line ends are kept
  assert.match(applyPatch(SAVED.replace('- Project: D:/x\n', ''), '@add Technical state\n- x', { project: 'D:/other' }).text, /- Date: 2026-01-01\n- Project: D:\/other\n/);
});

test('update refuses the whole patch when one block does not fit, and names each problem', () => {
  const bad = (patch, re) => assert.throws(() => applyPatch(SAVED, patch, {}), re);
  bad('@add Plans\n- x', /no single section "Plans"; the file has: Header, Files changed, per repo, Technical state, Next steps/);
  bad('@remove Technical state\n- nothing like this', /no line starts with "- nothing like this"/);
  bad('@remove Technical state\n- T', /2 lines start with "- T"/);
  bad('@remove Files changed\n- `', /has no words to look for/);
  bad('@replace Next steps\n\n@add Technical state\n- x', /@replace Next steps: the block is empty/);
  bad('- a line before any block', /must start with/);
  bad('  \n', /empty/);
});

test('the update command writes the file, sets the date, and writes nothing on an error', () => {
  const file = path.join(root, 'handoff', 'up-demo.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, SAVED);
  const run = (name, input) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'handoff.js'), 'update', name], { input, encoding: 'utf8', env: { ...process.env, AI_LEAN_CONTEXT_DIR: root } });
  const ok = run('up-demo', '@add Technical state\n- Tiếng Việt vẫn đúng\n');
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /^Updated .*up-demo\.md: \d+ lines, \d+ characters\. Changed: 4\. Technical state\./);
  assert.doesNotMatch(ok.stdout, /over the target/);
  const saved = fs.readFileSync(file, 'utf8');
  assert.match(saved, /- Tiếng Việt vẫn đúng/);
  assert.doesNotMatch(saved, /2026-01-01/);

  const fail = run('up-demo', '@add Technical state\n- more\n@add Nowhere\n- x\n');
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /Nothing was written: no single section "Nowhere"/);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
  assert.match(run('no-such-handoff', '@add Technical state\n- x\n').stderr, /does not exist: write it with the Write tool/);
  assert.match(run('up-demo', `@add Technical state\n${'- a long line of text that fills the file\n'.repeat(90)}`).stdout, /over the target of 80 lines/);
});

test('bash-pre never wraps a handoff update, whatever commands its text names', () => {
  const command = "node \"D:/p/scripts/handoff.js\" update x <<'HANDOFF'\n@add Technical state\n- run `pnpm test`\nHANDOFF";
  assert.equal(bashPre({ session_id: 's1', tool_input: { command } }), null);
});

test('one shared word does not load a handoff, and "ok, <new work>" is not "continue"', () => {
  const repo = freshProject('weak-match');
  writeHandoff('claude-tasks-wrapper', repo, 'Run a task list in clean processes', HOUR);
  const say = (id, prompt) => topicPickup({ prompt, session_id: id, cwd: repo });
  assert.equal(say('w1', 'explain the usage table of claude'), '');
  assert.equal(say('w2', 'ok, rename the footer link'), '');
  assert.match(say('w3', 'continue the claude work'), /restored the handoff "claude-tasks-wrapper"/);
  assert.match(say('w4', 'the claude tasks report is wrong'), /restored the handoff/);
  assert.match(say('w5', 'ok'), /restored the handoff/);
  assert.ok(isContinue('ok, continue') && isContinue('Ok ti\u1ebfp t\u1ee5c') && isContinue('okay!'));
  assert.ok(!isContinue('ok, rename the footer link'));
});

test('without AI_LEAN_CONTEXT_DIR the data folder is never the temporary folder', () => {
  const env = { ...process.env };
  delete env.AI_LEAN_CONTEXT_DIR;
  const out = spawnSync(process.execPath, ['-e', 'process.stdout.write(require("./scripts/lib").storeRoot())'], { cwd: path.join(__dirname, '..'), env, encoding: 'utf8' });
  assert.equal(out.stdout, path.join(require('node:os').homedir(), '.claude', 'ai-lean-context'));
});

// ---- v0.11.0: save in the middle of a turn and at its end, record before a compaction, commands are cleared too ----
const { midTurn, stopReason } = require('../scripts/autosave');
const { toolPost, stop: stopHook, preCompact: preCompactHook } = require('../scripts/hook');

test('over the limit a turn is asked to save in the middle, once per step, never for a subagent', () => {
  const { tr, repo, topic } = finishedTurn('mid-1', { saved: false, tokens: 170000 });
  const call = (extra = {}) => midTurn({ session_id: 'mid-1', cwd: repo, transcript_path: tr, tool_name: 'Bash', tool_input: {}, ...extra });
  writeSession('mid-1', { promptTokens: 90000, midMark: 0 });
  assert.equal(call({ agent_id: 'a1' }), '');
  assert.equal(call({ tool_name: 'Skill', tool_input: { skill: 'ai-lean-context:handoff' } }), '');
  const mid = call();
  assert.match(mid, /in the middle of this turn/);
  assert.match(mid, new RegExp(`Existing handoffs of this project: ${topic}\\.`));
  assert.equal(call(), '');
  writeSession('mid-1', { promptTokens: 160000, midMark: 0 }); // started over the limit and grew only a little
  assert.equal(call(), '');
  writeSession('mid-1', { promptTokens: 120000, midMark: 0 });
  assert.equal(toolPost({ session_id: 'mid-1', cwd: repo, transcript_path: tr, tool_name: 'Read', tool_input: {} }).hookSpecificOutput.hookEventName, 'PostToolUse');
  const small = finishedTurn('mid-2', { saved: false, tokens: 60000 });
  assert.equal(midTurn({ session_id: 'mid-2', transcript_path: small.tr, tool_name: 'Bash' }), '');
});

test('over the limit the turn does not end before the handoff is saved, and it is blocked only once', () => {
  const late = finishedTurn('stop-1', { saved: false, tokens: 170000 });
  const input = { session_id: 'stop-1', cwd: late.repo, transcript_path: late.tr };
  assert.match(stopReason(input), /does not cover the latest work/);
  assert.match(stopReason(input), new RegExp(`Existing handoffs of this project: ${late.topic}\\. If the work belongs to one of them`));
  assert.equal(stopHook(input).decision, 'block');
  assert.equal(stopHook({ ...input, stop_hook_active: true }), null);
  const done = finishedTurn('stop-2', { tokens: 170000 });
  assert.equal(stopReason({ session_id: 'stop-2', transcript_path: done.tr }), '');
  const edited = finishedTurn('stop-3', { tokens: 170000, edits: true });
  assert.notEqual(stopReason({ session_id: 'stop-3', transcript_path: edited.tr }), '');
  const small = finishedTurn('stop-4', { saved: false, tokens: 60000 });
  assert.equal(stopReason({ session_id: 'stop-4', transcript_path: small.tr }), '');
});

test('before a compaction the last requests, reply and topic are copied to a file, named after it', () => {
  const { tr, repo, topic } = finishedTurn('pc-1');
  const out = preCompactHook({ session_id: 'pc-1', cwd: repo, transcript_path: tr, trigger: 'auto' });
  assert.match(out.rawText, /Decisions made/);
  const file = `${handoffDir()}/${topic}/before-compact.md`;
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /- an older request\n- paint the door\n/);
  assert.match(text, /blue or green/);
  assert.match(text, /auto compaction/);
  const after = sessionStart({ session_id: 'pc-1', cwd: repo, source: 'compact' });
  assert.ok(after.hookSpecificOutput.additionalContext.includes(file));
});

test('a command run again after the automatic clear loads the handoff; another first command does not', () => {
  const { repo, topic } = finishedTurn('cmd-old');
  link({ session_id: 'cmd-new', from: 'cmd-old' });
  assert.match(say('cmd-new', repo, '/invoicer review'), new RegExp(`restored the handoff "${topic}"`));
  assert.equal(say('cmd-plain', repo, '/invoicer review'), '');
});

test('a slash command is recorded as typed, without the clears', () => {
  const tr = path.join(root, 'cmd-record.jsonl');
  const user = (content) => JSON.stringify({ type: 'user', message: { role: 'user', content } });
  fs.writeFileSync(tr, `${user('<command-name>/clear</command-name><command-args></command-args>')}\n${user('<command-message>ping</command-message> <command-name>/ping</command-name> <command-args>second run</command-args>')}\n`);
  assert.deepEqual(require('../scripts/compact-record').lastRequests(tr), ['/ping second run']);
});

// ---- a compaction saves a handoff, and the next message starts in a clean session ----
const { postCompact } = require('../scripts/hook');

function compactSession(name, patch = {}) {
  const project = freshProject(name);
  const id = `${name}-session`;
  const file = transcript(`${name}.jsonl`, [U(3000)]); // small: far below the limit
  writeSession(id, { autoClearReady: true, transcript: file, lastPromptAt: Date.now() - 5000, lastStopAt: Date.now() - 4000, ...patch });
  const input = { session_id: id, cwd: project, transcript_path: file };
  const compact = (more = {}) => postCompact({ ...input, trigger: 'manual', compact_summary: '<analysis>thinking</analysis><summary>## 1. Goal\nShip the report page</summary>', ...more });
  return { project, id, input, compact, handoff: (topic) => path.join(handoffDir(), `${topic}.md`) };
}

test('PostCompact saves the summary as the handoff, and the next message is cleared although the context is small', () => {
  const s = compactSession('compact-basic', { topic: 'compact-basic' });
  assert.equal(check({ session_id: s.id, prompt: 'go on' }).clear, false);
  assert.equal(s.compact(), null);
  const text = fs.readFileSync(s.handoff('compact-basic'), 'utf8');
  assert.match(text, /## 1\. Goal\nShip the report page/);
  assert.match(text, /- Project: .*compact-basic/);
  assert.doesNotMatch(text, /thinking|<summary>/);
  assert.equal(check({ session_id: s.id, prompt: 'go on' }).clear, true);
  assert.equal(link({ session_id: 'compact-basic-new', from: s.id }).linked, true);
  assert.equal(readSession(s.id).compactedAt, 0);
  assert.equal(readSession('compact-basic-new').cleared.topic, 'compact-basic');
});

test('PostCompact keeps the handoff Claude wrote earlier, names a session that had none, and can be switched off', () => {
  const s = compactSession('compact-old', { topic: 'compact-old' });
  fs.mkdirSync(handoffDir(), { recursive: true });
  fs.writeFileSync(s.handoff('compact-old'), '# Handoff: written by Claude\n');
  s.compact();
  s.compact(); // a second compaction must not overwrite the kept file with the first summary
  assert.match(fs.readFileSync(path.join(handoffDir(), 'compact-old', 'previous.md'), 'utf8'), /written by Claude/);
  assert.match(fs.readFileSync(s.handoff('compact-old'), 'utf8'), /previous\.md/);

  const unnamed = compactSession('compact-unnamed', { lastPrompt: 'Fix the login redirect now please' });
  unnamed.compact({ compact_summary: 'plain summary without headings' });
  const topic = readSession(unnamed.id).topic;
  assert.equal(topic, 'fix-the-login-redirect-comp');
  assert.match(fs.readFileSync(unnamed.handoff(topic), 'utf8'), /## 1\. Goal\n- Fix the login redirect/);

  const sub = compactSession('compact-sub', { topic: 'compact-sub' });
  sub.compact({ agent_id: 'a1' });
  assert.equal(fs.existsSync(sub.handoff('compact-sub')), false);
  withConfig({ handoff: { compactHandoff: false } }, () => sub.compact());
  assert.equal(fs.existsSync(sub.handoff('compact-sub')), false);
});

test('a handoff that a hook wrote under the old plugin name is not kept as one that Claude wrote', () => {
  const s = compactSession('compact-renamed', { topic: 'compact-renamed' });
  fs.mkdirSync(handoffDir(), { recursive: true });
  fs.writeFileSync(s.handoff('compact-renamed'), '# Handoff: compact-renamed\n- Written by a lean-context hook just before a compaction\n');
  s.compact();
  assert.equal(fs.existsSync(path.join(handoffDir(), 'compact-renamed', 'previous.md')), false);
});

test('after a compaction in the middle of a turn, the turn ends only when Claude has updated the handoff', () => {
  const s = compactSession('compact-mid', { topic: 'compact-mid' });
  s.compact({ trigger: 'auto' });
  assert.equal(stopReason(s.input), ''); // nothing was done after the compaction
  toolPost({ ...s.input, tool_name: 'Edit', tool_input: { file_path: 'x' } });
  assert.match(stopReason(s.input), /was compacted/);
  const later = new Date(Date.now() + 2000);
  fs.utimesSync(s.handoff('compact-mid'), later, later); // Claude saved the handoff
  assert.equal(stopReason(s.input), '');
  writeSession(s.id, { autoClearReady: false });
  assert.equal(stopReason(s.input), '');
});

test('section titles of a summary get the form of a handoff, and the last reply survives the compaction', () => {
  const s = compactSession('compact-titles', { topic: 'compact-titles' });
  s.compact({ compact_summary: '## Goal\nShip it\n\n**Next steps:**\n- test\nThe goal is clear.' });
  const text = fs.readFileSync(s.handoff('compact-titles'), 'utf8');
  assert.match(text, /^## 1\. Goal\nShip it$/m);
  assert.match(text, /^## 5\. Next steps$/m);
  assert.match(text, /^The goal is clear\.$/m);
  assert.equal(parseHandoff(s.handoff('compact-titles')).goal, 'Ship it');

  writeSession(s.id, { compactReply: 'Shall I run the tests?' });
  link({ session_id: 'compact-titles-new', from: s.id });
  assert.equal(readSession('compact-titles-new').cleared.reply, 'Shall I run the tests?');
});

test('before a compaction the handoff is written from the fork, and the summary does not replace it', () => {
  const { compactPlan, compactSave, compactCancel } = require('../scripts/hook');
  const s = compactSession('compact-ahead', { topic: 'compact-ahead' });
  fs.mkdirSync(handoffDir(), { recursive: true });
  fs.writeFileSync(s.handoff('compact-ahead'), '## 1. Goal\nOld goal kept by Claude\n');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(s.handoff('compact-ahead'), old, old);
  const plan = compactPlan(s.input);
  assert.match(plan.prompt, /## 5\. Next steps/);
  assert.match(plan.prompt, /Old goal kept by Claude/);
  compactSave({ ...s.input, trigger: 'manual', compact_summary: '## 1. Goal\nWritten from the whole conversation' });
  s.compact({ compact_summary: 'the short summary' });
  const text = fs.readFileSync(s.handoff('compact-ahead'), 'utf8');
  assert.match(text, /from the whole conversation/);
  assert.doesNotMatch(text, /the short summary/);
  assert.equal(check({ session_id: s.id, prompt: 'go on' }).clear, true);
  compactCancel(s.input);
  assert.equal(check({ session_id: s.id, prompt: 'go on' }).clear, false);
});

test('no second handoff is asked for when Claude saved one in the finished turn; switched off, none at all', () => {
  const { compactPlan } = require('../scripts/hook');
  const s = compactSession('compact-fresh', { topic: 'compact-fresh' });
  fs.mkdirSync(handoffDir(), { recursive: true });
  fs.writeFileSync(s.handoff('compact-fresh'), 'saved by Claude');
  assert.deepEqual(compactPlan(s.input), {});
  s.compact({ compact_summary: 'the short summary' });
  assert.equal(fs.readFileSync(s.handoff('compact-fresh'), 'utf8'), 'saved by Claude');
  withConfig({ handoff: { compactHandoff: false } }, () => assert.deepEqual(compactPlan(s.input), {}));
});

test('a retried compaction asks for no second handoff, and a new session is named after its goal', () => {
  const { compactPlan, compactSave } = require('../scripts/hook');
  const s = compactSession('compact-retry', { lastPrompt: 'Reply with one line please' });
  assert.match(compactPlan(s.input).prompt, /## 1\. Goal/);
  compactSave({ ...s.input, trigger: 'auto', compact_summary: '## 1. Goal\n- Build the sales report page' });
  assert.deepEqual(compactPlan(s.input), {});
  assert.equal(readSession(s.id).topic, 'build-the-sales-report-comp');
});

// ---- /ai-lean-context:audit (scripts/audit.js) ----
const { report, scan, skillSizes, readRate } = require('../scripts/audit');

/** Runs `fn` with a Claude Code folder that holds these transcripts: { 'project/session.jsonl': [records] }. */
function withClaudeDir(name, files, plugins, fn) {
  const dir = path.join(root, name);
  for (const [file, records] of Object.entries(files)) {
    const full = path.join(dir, 'projects', file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
  const old = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  try {
    return fn();
  } finally {
    if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = old;
  }
}

/** The records of a session: what the base context holds, then one request per entry of `requests` ({ tool uses, age in days }). */
function auditSession(cwd, id, requests) {
  const at = (days) => new Date(Date.now() - days * 24 * HOUR).toISOString();
  const attach = (attachment) => ({ type: 'attachment', cwd, timestamp: at(1), attachment });
  return [
    attach({ type: 'instructions', files: [{ path: `${cwd}/CLAUDE.md`, content: 'x'.repeat(8000) }, { path: `${cwd}/MEMORY.md`, content: 'y'.repeat(400) }] }),
    attach({ type: 'skill_listing', names: ['big:one', 'plain'], content: `- big:one: ${'d'.repeat(389)}\n- plain: ${'e'.repeat(792)}` }),
    attach({ type: 'deferred_tools_delta', addedNames: ['mcp__used__a', 'mcp__idle__b', 'mcp__plugin_big_srv__c'], addedLines: ['mcp__used__a', `mcp__idle__b ${'z'.repeat(386)}`, 'mcp__plugin_big_srv__c'] }),
    attach({ type: 'prompt_snapshot', systemPrompt: ['s'.repeat(4000)], tools: [{ name: 'Bash', description: 'b'.repeat(4000) }] }),
    ...requests.map((r, i) => ({
      type: 'assistant', cwd, timestamp: at(r.age || 0),
      message: { id: `${id}-${i}`, content: (r.uses || []).map((u) => ({ type: 'tool_use', name: u, input: {} })), usage: { input_tokens: 0, cache_creation_input_tokens: i ? 0 : 20000, cache_read_input_tokens: i ? 20000 : 0, output_tokens: 0 } },
    })),
  ];
}

test('audit: shows the parts of the base context, what was not used, and how to turn it off', () => {
  const repo = freshProject('audit-a').replace(/\\/g, '/');
  const other = freshProject('audit-b').replace(/\\/g, '/');
  const files = {
    'a/s1.jsonl': auditSession(repo, 's1', [{ uses: ['mcp__used__a'] }, {}]),
    // the same answer again, as in a resumed session: counted once
    'a/s2.jsonl': auditSession(repo, 's1', [{}, {}, {}]).slice(4),
    'b/s3.jsonl': auditSession(other, 's3', [{ uses: ['mcp__idle__b'] }]),
  };
  withClaudeDir('claude-audit', files, { 'big@shop': [{ installPath: path.join(root, 'nowhere') }] }, () => {
    const text = report({ cwd: repo });
    assert.match(text, /Base context: about 20,000 tokens/);
    assert.match(text, /of the cost of 3 requests/);
    assert.match(text, /CLAUDE\.md \| 2,000 \|/);
    assert.match(text, /1 smaller instruction files \| 100 \|/);
    assert.match(text, /\| plugin `big` \| \d+ \| not used \| `claude plugin disable big@shop` \|/);
    assert.match(text, /\| MCP server `idle` \| 100 \| used 1 times \|/);
    assert.doesNotMatch(text, /MCP server `used`/);
    assert.match(text, /"skillOverrides": \{ "plain": "off" \}/);
    assert.ok(text.length < 6000);
    assert.match(report({ cwd: repo, all: true }), new RegExp(`\\| ${other} \\| 1 \\| 20,000 \\|`));
  });
});

test('audit: counts requests by their own date, not by the date of the file', () => {
  const repo = freshProject('audit-c').replace(/\\/g, '/');
  withClaudeDir('claude-audit-old', { 'c/s4.jsonl': auditSession(repo, 's4', [{ age: 40, uses: ['mcp__idle__b'] }, { age: 39 }]) }, {}, () => {
    assert.match(report({ cwd: repo }), /No sessions found for this project/);
    assert.match(report({ cwd: repo, days: 60 }), /of the cost of 2 requests/);
  });
});

test('audit: a cache read is counted at the price of its model', () => {
  for (const [model, rate] of [['claude-opus-5-6', 0.05], ['claude-opus-5-5[1m]', 0.05], ['claude-sonnet-5-6', 0.05], ['claude-fable-5-2', 0.025], ['claude-opus-5', 0.1], ['claude-sonnet-5-20260101', 0.1], ['claude-haiku-5-5', 0.1], ['', 0.1]]) {
    assert.equal(readRate(model), rate, model);
  }
  const file = path.join(root, 'audit-price.jsonl');
  const costOf = (model) => {
    fs.writeFileSync(file, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { id: model, model, content: [], usage: { cache_read_input_tokens: 100000 } } }) + '\n');
    return scan({ file, sub: false }, 0, new Set()).cost;
  };
  assert.equal(Math.round(costOf('claude-opus-5-6')), 5000);
  assert.equal(Math.round(costOf('claude-opus-5')), 10000);
});

test('audit: a skill description may have several lines, also with dashes', () => {
  const sizes = skillSizes('- a:x: first\n- second line of a:x\n- b: text', ['a:x', 'b']);
  assert.equal(sizes.get('a:x'), '- a:x: first\n- second line of a:x\n'.length);
  assert.equal(sizes.get('b'), '- b: text\n'.length);
});

// ---- one topic per session (scripts/topics.js, scripts/switch.js) ----
const { mergeHandoff, parseTopics } = require('../scripts/topics');
const { OTHER, SAME, decide, endPlan, endSave, switchSave } = require('../scripts/switch');

const section = (goal, step) => `## 1. Goal\n- ${goal}\n\n## 5. Next steps\n- ${step}`;
const handoffText = (name) => fs.readFileSync(path.join(handoffDir(), `${name}.md`), 'utf8');

/** A finished turn in a small session: `added` tokens since its first request, and a handoff that is older than the turn. */
function topicSession(id, { topic = `${id}-work`, added = 30000, saved = false } = {}) {
  const s = finishedTurn(id, { topic, tokens: 50000 + added, saved });
  const first = JSON.stringify({ type: 'assistant', message: { content: [], usage: { input_tokens: 50000, output_tokens: 0 } } });
  fs.writeFileSync(s.tr, `${first}\n${fs.readFileSync(s.tr, 'utf8')}`);
  const input = { session_id: id, cwd: s.repo };
  return { ...s, input, say: (prompt, more = {}) => decide({ ...input, prompt, ...more }) };
}

test('the answer of the fork is split into topics', () => {
  const two = parseTopics(`NEXT: invoicer\n\n=== TOPIC: CRM Report\n${section('a', 'b')}\n\n**=== TOPIC: login-redirect ===**\n${section('c', 'd')}`);
  assert.equal(two.next, 'invoicer');
  assert.deepEqual(two.topics.map((t) => t.name), ['crm-report', 'login-redirect']);
  assert.match(two.topics[1].text, /^## 1\. Goal\n- c/);
  assert.equal(parseTopics('SAME').same, true);
  assert.equal(parseTopics('**SAME**.').same, true);
  assert.equal(parseTopics('NEXT: new\nNOTHING').nothing, true);
  assert.deepEqual(parseTopics('Sure, I go on with the task.').topics, []);
});

test('before a compaction the work goes into the file of its own topic, not into that of the session', () => {
  const { compactPlan, compactSave } = require('../scripts/hook');
  const s = compactSession('topics-split', { topic: 'topics-report' });
  writeHandoff('topics-report', s.project, 'Report pages', HOUR);
  writeHandoff('topics-listing', s.project, 'Sell the skill', HOUR);
  fs.appendFileSync(s.handoff('topics-listing'), '\n## 5. Next steps\n- an older step\n');
  const { prompt } = compactPlan(s.input);
  assert.match(prompt, /- topics-listing: Sell the skill/);
  assert.match(prompt, /<handoff name="topics-report">/);
  assert.doesNotMatch(prompt, /<handoff name="topics-listing">/);
  compactSave({ ...s.input, trigger: 'auto', compact_summary: `=== TOPIC: topics-listing\n${section('Sell it', 'write the listing')}\n\n=== TOPIC: topics-report\n${section('Report pages', 'test the report')}` });
  // not seen by the fork: added to, nothing lost
  assert.match(handoffText('topics-listing'), /Sell the skill[\s\S]*- write the listing\n- an older step/);
  assert.doesNotMatch(handoffText('topics-listing'), /test the report/);
  assert.match(handoffText('topics-report'), /test the report/);
  assert.doesNotMatch(handoffText('topics-report'), /write the listing/);
  // the session goes on with the topic of the latest work
  assert.equal(readSession(s.id).topic, 'topics-listing');
  assert.equal(check({ session_id: s.id, prompt: 'go on' }).topic, 'topics-listing');
});

test('a topic name of another project is never overwritten, and a session without a topic uses the saved one', () => {
  const { compactPlan, compactSave } = require('../scripts/hook');
  const other = freshProject('topics-elsewhere');
  writeHandoff('topics-shared', other, 'Work of the other project', 0);
  const s = compactSession('topics-none');
  writeHandoff('topics-known', s.project, 'Known work', HOUR);
  assert.match(compactPlan(s.input).prompt, /Names taken by other projects[^\n]*topics-shared/);
  compactSave({ ...s.input, trigger: 'auto', compact_summary: `=== TOPIC: topics-known\n${section('Known work', 'x1')}\n=== TOPIC: topics-shared\n${section('Mine', 'x2')}` });
  assert.equal(readSession(s.id).topic, 'topics-known');
  assert.match(handoffText('topics-shared'), /Work of the other project/);
  assert.doesNotMatch(handoffText('topics-shared'), /x2/);
  assert.match(handoffText('topics-shared-topi'), /x2/);
});

test('without a fork the summary names its topic; PreCompact asks for it', () => {
  const s = compactSession('topics-summary', { topic: 'topics-old' });
  writeHandoff('topics-old', s.project, 'Old work', HOUR);
  writeHandoff('topics-other', s.project, 'Other work', HOUR);
  assert.match(preCompactHook({ session_id: s.id, cwd: s.project }).rawText, /"Topic: name"[\s\S]*topics-other/);
  s.compact({ compact_summary: `<summary>Topic: topics-other\n\n${section('Other work', 'paint')}</summary>` });
  assert.match(handoffText('topics-other'), /- paint/);
  assert.doesNotMatch(handoffText('topics-old'), /paint/);
});

test('adding to a handoff keeps its text, puts new steps first and repeats no line', () => {
  const out = mergeHandoff('# H\n\n## 1. Goal\n- old goal\n\n## 3. Decisions made\n- chose A\n\n## 5. Next steps\n- old step\n', '## 1. Goal\n- new goal\n\n## 2. Files changed\n- x.js\n\n## 3. Decisions made\n- chose A\n- chose B\n\n## 5. Next steps\n- new step\n- old step');
  assert.equal(out, '# H\n\n## 1. Goal\n- old goal\n\n## 3. Decisions made\n- chose A\n- chose B\n\n## 5. Next steps\n- new step\n- old step\n\n## 2. Files changed\n- x.js\n');
});

test('a [topic: other] tag in the middle of a session saves the work and starts a clean session, whatever the size', () => {
  const s = topicSession('sw-tag', { added: 500 });
  assert.equal(s.say(`[topic: ${s.topic}] go on with it please`).fork, undefined); // the topic of this session
  const plan = s.say('[topic: brand-new] build the other thing');
  assert.equal(plan.clear, false);
  assert.equal(plan.judge, false);
  assert.doesNotMatch(plan.fork, /SAME/); // an order, nothing to decide
  const saved = switchSave({ ...s.input, ...plan, summary: `=== TOPIC: ${s.topic}\n${section('Paint the door', 'second coat')}` });
  assert.equal(saved.clear, true);
  assert.match(saved.notice, /"brand-new"/);
  assert.match(handoffText(s.topic), /second coat/);
  link({ session_id: 'sw-tag-new', from: 'sw-tag' });
  const text = say('sw-tag-new', s.repo, '[topic: brand-new] build the other thing');
  assert.doesNotMatch(text, /Paint the door|Should the door/);
  assert.equal(readSession('sw-tag-new').topic, 'brand-new');
  // only a conversation without edits and without a topic may end with nothing saved
  const edited = topicSession('sw-tag-edits', { topic: '', added: 500 });
  const nothing = { ...edited.input, judge: false, target: 'brand-new', summary: 'NOTHING' };
  assert.match(edited.say('[topic: brand-new] build it').fork, /NOTHING/);
  assert.equal(switchSave(nothing).clear, true);
  writeSession('sw-tag-edits', { snapFile: 'x/auto.md', switchTo: null });
  assert.doesNotMatch(edited.say('[topic: brand-new] build it').fork, /NOTHING/);
  assert.equal(switchSave(nothing).clear, false);
  // with an up-to-date handoff nothing has to be written
  const done = topicSession('sw-tag-saved', { added: 500, saved: true });
  assert.equal(done.say('[topic: brand-new] build it').clear, true);
});

test('the name of another handoff switches only when the fork agrees', () => {
  const s = topicSession('sw-name');
  writeHandoff('garden-fence', s.repo, 'Build the fence', HOUR);
  const plan = s.say('now the garden fence, please');
  assert.equal(plan.target, 'garden-fence');
  assert.match(plan.fork, /<message>\nnow the garden fence, please\n<\/message>/);
  assert.equal(switchSave({ ...s.input, ...plan, summary: 'SAME' }).clear, false);
  assert.ok(!readSession('sw-name').switchTo);
  assert.equal(switchSave({ ...s.input, ...plan, summary: 'I will now build the fence.' }).clear, false); // no usable answer
  assert.equal(switchSave({ ...s.input, ...plan, summary: 'NEXT: garden-fence\nI forgot the handoff' }).clear, false); // not saved: never cleared
  assert.equal(switchSave({ ...s.input, ...plan, summary: `NEXT: garden-fence\n=== TOPIC: ${s.topic}\n${section('Paint the door', 'dry it')}` }).clear, true);
  assert.equal(link({ session_id: 'sw-name-new', from: 'sw-name' }).linked, true);
  const text = say('sw-name-new', s.repo, 'now the garden fence, please');
  assert.match(text, /restored the handoff "garden-fence"/);
  assert.match(text, new RegExp(`"ai-lean-context:pickup" and "${s.topic}"`));
  assert.doesNotMatch(text, /Should the door|dry it/); // nothing of the old work comes along
  assert.equal(readSession('sw-name-new').topic, 'garden-fence');
  assert.ok(!readSession('sw-name').switchTo);
});

test('a message without any name goes to the small model first, and only from a certain size on', () => {
  const s = topicSession('sw-auto');
  const message = 'write a script that renames my holiday photos';
  const first = s.say(message);
  assert.deepEqual(first.classify.labels, [SAME, OTHER]);
  assert.match(first.classify.text, /paint the door/);
  assert.match(first.classify.text, /NEW MESSAGE: write a script/);
  for (const label of ['', SAME]) assert.equal(s.say(message, { label }).fork, undefined);
  const plan = s.say(message, { label: OTHER });
  assert.equal(plan.judge, true);
  assert.equal(switchSave({ ...s.input, ...plan, summary: `NEXT: new\n=== TOPIC: ${s.topic}\n${section('Paint the door', 'dry it')}` }).clear, true);
  link({ session_id: 'sw-auto-new', from: 'sw-auto' });
  const text = say('sw-auto-new', s.repo, message);
  assert.match(text, /No handoff was loaded/);
  assert.equal(readSession('sw-auto-new').topic, '');

  for (const p of ['ok', 'green', 'continue', '/code-review the last change now', 'yes do that']) assert.equal(s.say(p).classify, undefined, p);
  assert.equal(topicSession('sw-small', { added: 5000 }).say(message).classify, undefined);
  withConfig({ handoff: { topicSwitch: 'named' } }, () => assert.equal(s.say(message).classify, undefined));
  withConfig({ handoff: { topicSwitch: 'off' } }, () => assert.equal(s.say('[topic: x] go').fork, undefined));
  withConfig({ handoff: { autoClear: false } }, () => assert.equal(s.say('[topic: x] go').fork, undefined));
  writeSession('sw-auto', { lastPromptAt: Date.now() + 1000 }); // the turn is still running
  assert.equal(s.say('[topic: x] go').fork, undefined);
});

test('a clear at the limit loads no handoff for new work, only a note on how to get it', () => {
  const s = topicSession('sw-limit', { added: 200000, saved: true });
  const message = 'write a script that renames my holiday photos';
  const asked = s.say(message);
  assert.ok(asked.clear && asked.classify);
  assert.equal(s.say(message, { label: OTHER }).clear, true);
  link({ session_id: 'sw-limit-new', from: 'sw-limit' });
  const text = say('sw-limit-new', s.repo, message);
  assert.doesNotMatch(text, /restored the handoff/);
  assert.match(text, new RegExp(`saved as "${s.topic}"[\\s\\S]*Should the door be blue or green`));
  // the same work: the handoff comes along as before, and no old note is left
  assert.equal(s.say(message, { label: OTHER }).clear, true);
  assert.equal(s.say('which colour did we choose again?', { label: SAME }).clear, true);
  link({ session_id: 'sw-limit-same', from: 'sw-limit' });
  assert.match(say('sw-limit-same', s.repo, 'which colour did we choose again?'), new RegExp(`restored the handoff "${s.topic}"`));
});

test('a /clear the user types saves the work first, unless it is saved already or there is hardly any', () => {
  const s = topicSession('end-clear');
  const plan = endPlan(s.input);
  assert.match(plan.fork, /about to clear/);
  assert.equal(endSave({ ...s.input, summary: 'NOTHING' }).saved, false);
  assert.deepEqual(endSave({ ...s.input, summary: `=== TOPIC: ${s.topic}\n${section('Paint the door', 'dry it')}` }), { saved: true, names: [s.topic] });
  assert.match(handoffText(s.topic), /just before a \/clear/);
  assert.deepEqual(endPlan(topicSession('end-saved', { saved: true }).input), {});
  assert.deepEqual(endPlan(topicSession('end-small', { added: 3000 }).input), {});
  withConfig({ handoff: { saveOnClear: false } }, () => assert.deepEqual(endPlan(topicSession('end-off').input), {}));
});

// ---- a session that was closed is saved in the background (scripts/end-save.js) ----
const { digest, endSave: saveClosed, lostSessions, programOf, waitForSaves } = require('../scripts/end-save');
const { spawnSync: run } = require('node:child_process');

function records(name, list) {
  const file = path.join(root, name);
  fs.writeFileSync(file, list.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

test('the program of a running process is found, for a claude that is not on the PATH', () => {
  const same = (a, b) => assert.equal(path.basename(a).toLowerCase(), path.basename(b).toLowerCase());
  same(programOf(process.pid), process.execPath);
  assert.equal(programOf(run(process.execPath, ['-e', '']).pid), '');
});

test('the short form of a conversation holds messages and edits, no tool output', () => {
  const file = records('digest.jsonl', [
    { type: 'user', message: { role: 'user', content: 'paint the door <system-reminder>hidden</system-reminder>' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'I paint it.' }, { type: 'tool_use', id: '1', name: 'Edit', input: { file_path: 'C:\\x\\door.js', new_string: 'SECRET CODE' } }, { type: 'tool_use', id: '2', name: 'Read', input: { file_path: 'y' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: '1', content: 'LONG OUTPUT' }] } },
    { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'SUBAGENT' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } },
  ]);
  assert.equal(digest(file), 'User:\npaint the door\n\nAssistant:\nI paint it.\n[Edit C:/x/door.js]\nDone.');
  const many = Array.from({ length: 200 }, (_, i) => [{ type: 'user', message: { role: 'user', content: `request ${i}` } }, { type: 'assistant', message: { content: [{ type: 'text', text: `${i} ${'x'.repeat(2400)}` }] } }]).flat();
  const text = digest(records('digest-long.jsonl', many));
  assert.ok(text.length < 125000, `${text.length}`);
  assert.match(text, /request 0\n/); // old requests stay, old answers go
  assert.match(text, /request 199\n/);
});

test('a closed session with two topics is saved as two handoffs, once', async () => {
  const s = topicSession('close-two');
  let prompt = '';
  let asked = 0;
  const answer = (text) => async (exe, p) => {
    prompt = p;
    asked += 1;
    return text;
  };
  const files = await saveClosed('close-two', answer(`=== TOPIC: close-listing\n${section('Sell it', 'write')}\n\n=== TOPIC: ${s.topic}\n${section('Paint the door', 'dry it')}`));
  assert.match(prompt, /<conversation>[\s\S]*paint the door/);
  assert.match(prompt, /The conversation at the end of this message is over/);
  assert.equal(files.length, 2);
  assert.match(handoffText('close-listing'), /after the session was closed/);
  assert.ok(fs.statSync(files[0]).mtimeMs > fs.statSync(files[1]).mtimeMs); // "continue" loads the latest work
  assert.match(handoffText(s.topic), /dry it/);
  assert.deepEqual(await saveClosed('close-two', answer('x')), []); // saved already
  assert.equal(asked, 1);

  for (const [id, opts] of [['close-small', { added: 3000 }], ['close-done', { saved: true }]]) {
    topicSession(id, opts);
    await saveClosed(id, answer('x'));
  }
  assert.equal(asked, 1);
  topicSession('close-fails');
  for (let i = 0; i < 4; i++) assert.deepEqual(await saveClosed('close-fails', answer('')), []);
  assert.equal(asked, 3); // tried twice, then left alone
  topicSession('close-resumed');
  const late = async () => {
    writeSession('close-resumed', { lastPromptAt: Date.now() });
    return `=== TOPIC: late\n${section('a', 'b')}`;
  };
  assert.deepEqual(await saveClosed('close-resumed', late), []); // the user went on in the meantime
});

test('a killed session is found by the next one of its project, a running or scripted one is not', () => {
  const dead = run(process.execPath, ['-e', '']).pid;
  const s = topicSession('lost-dead');
  const mine = (patch) => {
    writeSession('lost-dead', { pid: dead, project: projectRoot(s.repo), entrypoint: 'claude-vscode', closeTries: 0, ...patch });
    return lostSessions(projectRoot(s.repo), 'self');
  };
  assert.deepEqual(mine({}), ['lost-dead']);
  assert.deepEqual(mine({ pid: process.pid }), []);
  assert.deepEqual(mine({ pid: 0 }), []);
  assert.deepEqual(mine({ entrypoint: 'sdk-cli' }), []);
  assert.deepEqual(mine({ closeTries: 2 }), []);
  mine({});
  assert.deepEqual(lostSessions(projectRoot(freshProject('lost-elsewhere')), 'self'), []);
  withConfig({ handoff: { saveOnClose: false } }, () => assert.deepEqual(lostSessions(projectRoot(s.repo), 'self'), []));
});

test('the first message waits for a running save of its project, never for a dead one', () => {
  const repo = freshProject('wait-save');
  const dir = path.join(root, 'saving');
  const took = (marker) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'w.json'), JSON.stringify({ root: projectRoot(repo), pid: process.pid, at: Date.now(), ...marker }));
    const t = Date.now();
    waitForSaves(repo, 900);
    return Date.now() - t;
  };
  try {
    assert.ok(took({}) >= 900);
    assert.ok(took({ pid: run(process.execPath, ['-e', '']).pid }) < 400);
    assert.ok(took({ root: projectRoot(freshProject('wait-other')) }) < 400);
  } finally {
    fs.rmSync(path.join(dir, 'w.json'));
  }
});
