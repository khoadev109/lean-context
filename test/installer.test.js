'use strict';
// Runs the real command against a stand-in for `claude` and a home folder of its own.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
const base = process.env.AI_LEAN_CONTEXT_DIR || os.tmpdir();
fs.mkdirSync(base, { recursive: true });
const root = fs.mkdtempSync(path.join(base, 'installer test-')); // the space is on purpose
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

// Keeps marketplaces and plugins in a JSON file and answers like Claude Code 2.1.
const FAKE = `
const fs = require('node:fs');
const file = process.env.FAKE_STATE;
const s = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { markets: [], plugins: [], calls: [] };
const args = process.argv.slice(3);
s.calls.push(args.join(' '));
const name = 'ai-lean-context';
const id = name + '@' + name;
if (process.env.FAKE_FAIL && args.join(' ').startsWith(process.env.FAKE_FAIL)) { console.error('no luck'); process.exit(1); }
if (args[0] === 'list') console.log(JSON.stringify(s.plugins));
else if (args[0] === 'marketplace' && args[1] === 'list') console.log(JSON.stringify(s.markets));
else if (args[0] === 'marketplace' && args[1] === 'add') s.markets = [{ name, source: 'directory', path: args[2] }];
else if (args[0] === 'marketplace' && args[1] === 'remove') s.markets = [];
else if (args[0] === 'install') s.plugins = [{ id, scope: 'user', version: '1.2.0', enabled: true }];
else if (args[0] === 'uninstall') s.plugins = [];
fs.writeFileSync(file, JSON.stringify(s));
`;

function computer(name, { hasClaude = true, state } = {}) {
  const home = path.join(root, name);
  const bin = path.join(home, 'my tools');
  fs.mkdirSync(bin, { recursive: true });
  const stateFile = path.join(home, 'state.json');
  if (state) fs.writeFileSync(stateFile, JSON.stringify({ calls: [], markets: [], plugins: [], ...state }));
  if (hasClaude) {
    const script = path.join(home, 'fake.js');
    fs.writeFileSync(script, FAKE);
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), `@"${process.execPath}" "${script}" %*\r\n`);
    else fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  }
  const env = { ...process.env, HOME: home, USERPROFILE: home, PATH: bin, FAKE_STATE: stateFile };
  return {
    copy: path.join(home, '.ai-lean-context', 'plugin'),
    state: () => JSON.parse(read(stateFile)),
    run: (args, more = {}) => spawnSync(process.execPath, [path.join(REPO, 'bin', 'ai-lean-context.js'), ...args], { encoding: 'utf8', env: { ...env, ...more } }),
  };
}

const elsewhere = { markets: [{ name: 'ai-lean-context', source: 'github', repo: 'someone/fork' }], plugins: [{ id: 'ai-lean-context@ai-lean-context', scope: 'user', version: '1.0.0', enabled: true }] };

test('the npm package, the plugin and the README have the same version', () => {
  const { version } = JSON.parse(read(REPO, 'package.json'));
  assert.equal(JSON.parse(read(REPO, 'ai-lean-context', '.claude-plugin', 'plugin.json')).version, version);
  assert.ok(read(REPO, 'README.md').includes(`| ${version} |`));
});

test('install copies the plugin without its tests and sets it up in Claude Code', () => {
  const pc = computer('fresh');
  const out = pc.run(['install']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /Claude Code: installed\n/);
  assert.match(pc.run(['status']).stdout, /Claude Code: 1\.2\.0, from the npm package/);
  assert.ok(fs.existsSync(path.join(pc.copy, '.claude-plugin', 'marketplace.json')));
  assert.ok(fs.existsSync(path.join(pc.copy, 'ai-lean-context', 'hooks', 'hooks.json')));
  assert.equal(fs.existsSync(path.join(pc.copy, 'ai-lean-context', 'test')), false);
  assert.equal(path.relative(pc.state().markets[0].path, pc.copy), '');
  assert.ok(pc.state().calls.includes('install ai-lean-context@ai-lean-context'));
});

test('a second install updates: changed files are replaced, files that are gone are deleted', () => {
  const pc = computer('update');
  pc.run(['install']);
  const script = path.join(pc.copy, 'ai-lean-context', 'scripts', 'lib.js');
  const gone = path.join(pc.copy, 'ai-lean-context', 'scripts', 'gone.js');
  fs.writeFileSync(script, 'old');
  fs.writeFileSync(gone, 'old');
  assert.match(pc.run(['install']).stdout, /Claude Code: updated\n/);
  assert.equal(fs.readFileSync(script, 'utf8'), read(REPO, 'ai-lean-context', 'scripts', 'lib.js'));
  assert.equal(fs.existsSync(gone), false);
  assert.ok(pc.state().calls.includes('update ai-lean-context@ai-lean-context'));
});

test('a plugin from another source is left alone unless --force is given', () => {
  const pc = computer('elsewhere', { state: elsewhere });
  const refused = pc.run(['install']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /already set up from someone\/fork.*--force/);
  assert.deepEqual(pc.state().markets, elsewhere.markets);
  assert.equal(fs.existsSync(pc.copy), false);
  assert.match(pc.run(['uninstall']).stdout, /set up from someone\/fork, left as it is/);
  assert.equal(pc.state().plugins.length, 1);

  assert.equal(pc.run(['install', '--force']).status, 0);
  assert.equal(pc.state().markets[0].source, 'directory');
});

test('uninstall removes the plugin and its copy, and can be repeated', () => {
  const pc = computer('remove');
  pc.run(['install']);
  const out = pc.run(['uninstall']);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual([pc.state().markets, pc.state().plugins], [[], []]);
  assert.equal(fs.existsSync(path.dirname(pc.copy)), false);
  assert.match(pc.run(['uninstall']).stdout, /Claude Code: not installed/);
});

test('without Claude Code on the PATH the files stay and the commands to type are shown', () => {
  const pc = computer('none', { hasClaude: false });
  const out = pc.run(['install']);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /\/plugin marketplace add .*plugin\n/);
  assert.ok(fs.existsSync(pc.copy));
  assert.match(pc.run(['status']).stdout, /not found on your PATH/);
  assert.match(pc.run(['uninstall']).stdout, /\/plugin uninstall ai-lean-context@ai-lean-context/);
  assert.equal(fs.existsSync(pc.copy), false);
});

test('a command of Claude Code that fails is shown, with exit code 1', () => {
  const pc = computer('broken');
  const out = pc.run(['install'], { FAKE_FAIL: 'install' });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /"claude plugin install ai-lean-context@ai-lean-context" failed\. no luck/);
});

test('wrong arguments stop before anything happens', () => {
  const pc = computer('arguments');
  for (const args of [['install', '--tool', 'nope'], ['install', '--tool'], ['instal'], ['install', '--forse']]) assert.equal(pc.run(args).status, 1, args.join(' '));
  assert.equal(fs.existsSync(pc.copy), false);
  assert.match(pc.run([]).stdout, /Usage:/);
});
