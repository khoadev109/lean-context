'use strict';
// Prints how much text ai-lean-context kept out of the context. CLI: node stats.js [--days N]
const fs = require('node:fs');
const path = require('node:path');
const { storeRoot } = require('./lib');

const i = process.argv.indexOf('--days');
const days = i > 0 ? Number(process.argv[i + 1]) || 30 : 30;
const since = Date.now() - days * 24 * 3600 * 1000;

let rows = [];
try {
  rows = fs
    .readFileSync(path.join(storeRoot(), 'stats.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((r) => Date.parse(r.t) >= since);
} catch {
  // no statistics yet
}

if (!rows.length) {
  console.log(`ai-lean-context: no events in the last ${days} days.`);
  process.exit(0);
}

const kinds = {};
for (const r of rows) {
  const k = (kinds[r.kind] ||= { events: 0, orig: 0, shown: 0, blocked: 0 });
  k.events += 1;
  if (r.blocked) k.blocked += 1;
  else {
    k.orig += r.base ?? r.orig ?? 0;
    k.shown += r.shown || 0;
  }
}

console.log(`ai-lean-context, last ${days} days (1 token is about 4 characters; numbers are estimates)\n`);
console.log('| What | Events | Characters without the plugin | Characters with the plugin | Saved (approx. tokens) |');
console.log('|---|---|---|---|---|');
let total = 0;
for (const [kind, k] of Object.entries(kinds)) {
  if (kind === 'read') {
    console.log(`| read (whole-file reads refused) | ${k.blocked} | - | - | not counted |`);
    continue;
  }
  const saved = Math.round((k.orig - k.shown) / 4);
  total += saved;
  console.log(`| ${kind} | ${k.events} | ${k.orig} | ${k.shown} | ${saved} |`);
}
console.log(`\nTotal saved: about ${total} tokens.`);
console.log('"Without the plugin" for Bash is what Claude Code shows anyway: the whole output up to about 30,000 characters, above that only about 2,000. A negative number means the plugin showed more than that (key lines and the end of the log instead of the start). For MCP it is the raw size. Fewer follow-up turns are not counted here.');
