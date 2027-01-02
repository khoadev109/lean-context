'use strict';
// The copy of the plugin that the tools read. It needs a fixed place: the folder npx runs from can be deleted at any time.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PACKAGE = path.join(__dirname, '..');
const PARTS = ['.claude-plugin', 'ai-lean-context'];

const pluginDir = () => path.join(os.homedir(), '.ai-lean-context', 'plugin');

/** Files are replaced one by one, not the folder as a whole, because an open session may be running one of the scripts. */
function copyPlugin() {
  for (const part of PARTS) {
    const from = path.join(PACKAGE, part);
    const to = path.join(pluginDir(), part);
    fs.cpSync(from, to, { recursive: true, force: true, filter: (p) => path.relative(from, p).split(path.sep)[0] !== 'test' });
    for (const name of fs.readdirSync(to, { recursive: true })) {
      if (!fs.existsSync(path.join(from, name))) fs.rmSync(path.join(to, name), { recursive: true, force: true });
    }
  }
}

function removePlugin() {
  fs.rmSync(pluginDir(), { recursive: true, force: true });
  try {
    fs.rmdirSync(path.dirname(pluginDir()));
  } catch {
    // not empty, or never created
  }
}

module.exports = { copyPlugin, pluginDir, removePlugin };
