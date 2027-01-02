#!/usr/bin/env node
'use strict';
// Installs the plugin into every supported AI coding tool on this computer.
const { copyPlugin, pluginDir, removePlugin } = require('../installer/files');
const { version } = require('../package.json');

/** One module per tool: { id, title, isFound(), uses(dir), status(dir), install(dir, force), uninstall(dir), manual(dir), manualRemove }. `dir` is the copy of the plugin. */
const TOOLS = [require('../installer/claude')];

const HELP = `ai-lean-context ${version}

Usage: npx ai-lean-context <command> [options]

  install     Install the plugin in every supported tool found here, or update it
  uninstall   Remove it again; your handoffs and settings stay
  status      Show where it is installed

  --tool <name>   Only this tool (${TOOLS.map((t) => t.id).join(', ')})
  --force         install: also replace a copy that came from somewhere else
  --version, --help`;

function parse(argv) {
  const options = { command: '', tool: '', force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') options.force = true;
    else if (arg === '--tool') options.tool = argv[(i += 1)] || '';
    else if (arg === '--help' || arg === '-h') options.command = 'help';
    else if (arg === '--version' || arg === '-v') options.command = 'version';
    else if (!arg.startsWith('-') && !options.command) options.command = arg;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (argv.includes('--tool') && !TOOLS.some((t) => t.id === options.tool)) throw new Error(`--tool must be one of: ${TOOLS.map((t) => t.id).join(', ')}`);
  return options;
}

/** Runs one step for each tool. One that fails does not stop the others. Returns false when one failed. */
function each(tools, step) {
  let isOk = true;
  for (const tool of tools) {
    console.log(`${tool.title}: please wait, this can take a minute...`);
    try {
      console.log(`${tool.title}: ${step(tool)}`);
    } catch (error) {
      isOk = false;
      console.error(`${tool.title}: ${error.message}`);
    }
  }
  return isOk;
}

/** Deletes the copy of the plugin when no tool reads it. When a tool cannot tell, the copy stays. */
function removeUnusedCopy() {
  try {
    if (!TOOLS.some((t) => t.isFound() && t.uses(pluginDir()))) removePlugin();
  } catch {
    // keep it
  }
}

function install(tools, force) {
  copyPlugin();
  const found = tools.filter((t) => t.isFound());
  if (!found.length) {
    console.error(`No supported tool was found on your PATH. The plugin files are in ${pluginDir()}.\n`);
    for (const tool of tools) console.error(tool.manual(pluginDir()));
    return false;
  }
  const isOk = each(found, (t) => t.install(pluginDir(), force));
  if (isOk) console.log(`\nVersion ${version} is ready. Start a new session to use it.`);
  else removeUnusedCopy();
  return isOk;
}

function uninstall(tools) {
  const isOk = each(tools.filter((t) => t.isFound()), (t) => t.uninstall(pluginDir()));
  for (const tool of tools.filter((t) => !t.isFound())) console.log(tool.manualRemove);
  removeUnusedCopy();
  if (isOk) console.log('\nYour handoffs and settings are still there. Close the sessions that are open now.');
  return isOk;
}

function main(argv) {
  const { command, tool, force } = parse(argv);
  const tools = TOOLS.filter((t) => !tool || t.id === tool);
  if (command === 'version') console.log(version);
  else if (command === 'help' || !command) console.log(HELP);
  else if (command === 'install') return install(tools, force);
  else if (command === 'uninstall') return uninstall(tools);
  else if (command === 'status') return each(tools, (t) => (t.isFound() ? t.status(pluginDir()) : 'not found on your PATH'));
  else throw new Error(`Unknown command: ${command}. See: npx ai-lean-context --help`);
  return true;
}

try {
  if (!main(process.argv.slice(2))) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
