'use strict';
// Claude Code: the plugin copy is added as a marketplace folder, with the same commands a user would type.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MARKETPLACE = 'ai-lean-context';
const PLUGIN = 'ai-lean-context@ai-lean-context';
const isWindows = process.platform === 'win32';

function findProgram() {
  const names = isWindows ? ['claude.exe', 'claude.cmd'] : ['claude'];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) return file;
    }
  }
  return '';
}

/** Runs `claude plugin <args>` and returns what it printed. */
function claude(...args) {
  const program = findProgram();
  const all = ['plugin', ...args];
  // Windows starts a .cmd file (an npm install of Claude Code) only through cmd.exe.
  const result = program.endsWith('.cmd')
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${[program, ...all].map((a) => `"${a}"`).join(' ')}"`], { encoding: 'utf8', windowsVerbatimArguments: true })
    : spawnSync(program, all, { encoding: 'utf8' });
  if (result.status === 0) return result.stdout;
  const reason = (result.error ? result.error.message : `${result.stderr}${result.stdout}`).trim();
  throw new Error(`"claude ${all.join(' ')}" failed. ${reason}`);
}

function list(...args) {
  const text = claude(...args, 'list', '--json');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('this version of Claude Code cannot list its plugins as JSON. Update Claude Code and try again.');
  }
}

const samePath = (a, b) => path.relative(path.resolve(a), path.resolve(b)) === '';

// Every call below starts Claude Code, which can take seconds, so none is made twice.
const findMarketplace = () => list('marketplace').find((m) => m.name === MARKETPLACE);
const findPlugin = () => list().find((p) => p.id === PLUGIN && p.scope === 'user');
const isCopy = (market, dir) => Boolean(market && market.path && samePath(market.path, dir));
const sourceOf = (market) => market.repo || market.url || market.path || market.source;

/** Does Claude Code read this copy of the plugin? */
const uses = (dir) => isCopy(findMarketplace(), dir);

function status(dir) {
  const plugin = findPlugin();
  if (!plugin) return 'not installed';
  const market = findMarketplace();
  const from = isCopy(market, dir) ? 'the npm package' : (market && sourceOf(market)) || 'an unknown source';
  return `${plugin.folderVersion || plugin.version}${plugin.enabled ? '' : ', disabled'}, from ${from}`;
}

function install(dir, force) {
  const market = findMarketplace();
  if (market && !isCopy(market, dir) && !force) {
    throw new Error(`the plugin is already set up from ${sourceOf(market)}, so nothing was changed. To use the npm package instead, run the command again with --force.`);
  }
  const isUpdate = Boolean(findPlugin());
  claude('marketplace', 'add', dir);
  claude(isUpdate ? 'update' : 'install', PLUGIN);
  return isUpdate ? 'updated' : 'installed';
}

function uninstall(dir) {
  const market = findMarketplace();
  if (!isCopy(market, dir)) return market ? `set up from ${sourceOf(market)}, left as it is` : 'not installed';
  if (findPlugin()) claude('uninstall', PLUGIN);
  claude('marketplace', 'remove', MARKETPLACE);
  return 'removed';
}

const manual = (dir) => `Claude Code: if you use it only inside an editor or the desktop app, type this in a session:
  /plugin marketplace add ${dir}
  /plugin install ${PLUGIN}`;

const manualRemove = `Claude Code: not found on your PATH. If you added the plugin inside a session, type this there:
  /plugin uninstall ${PLUGIN}
  /plugin marketplace remove ${MARKETPLACE}`;

module.exports = { id: 'claude', title: 'Claude Code', isFound: () => Boolean(findProgram()), uses, status, install, uninstall, manual, manualRemove };
