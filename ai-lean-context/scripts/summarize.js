'use strict';
// Turns a captured command log into a short report for the model.
// CLI: node summarize.js <logfile> <exitcode>
const fs = require('node:fs');
const path = require('node:path');
const { fwd, loadConfig, addStat } = require('./lib');

const BUILTIN_LIMIT = 30000;
const BUILTIN_PREVIEW = 2000;
const STRONG =/\b(error|errors|failed|failures?|fatal|exception|panic|traceback)\b|✖|✗|✘|\bFAIL\b|\bTS\d{4}\b|\bERR[_!]/i;
const WEAK = /\bwarn(ing)?s?\b/i;

function cleanLines(raw) {
  const text = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  const lines = text.split('\n').map((l) => {
    l = l.replace(/\r$/, '');
    if (l.includes('\r')) {
      const parts = l.split('\r').filter((p) => p.trim() !== '');
      l = parts.length ? parts[parts.length - 1] : '';
    }
    return l;
  });
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  return lines;
}

function cap(line, n) {
  return line.length > n ? line.slice(0, n) + ' ...' : line;
}

function summarize(raw, file, cfg) {
  const lines = cleanLines(raw);
  const bytes = Buffer.byteLength(raw);
  if (bytes <= cfg.maxBytes && lines.length <= cfg.maxLines) return lines.join('\n');

  const tailStart = Math.max(0, lines.length - cfg.tailLines);
  const head = lines.slice(0, Math.min(3, tailStart));
  let keys = [];
  for (let i = head.length; i < tailStart; i++) if (STRONG.test(lines[i])) keys.push(i);
  if (keys.length === 0) for (let i = head.length; i < tailStart; i++) if (WEAK.test(lines[i])) keys.push(i);
  const keyTotal = keys.length;
  keys = keys.slice(0, cfg.keyLines);

  const out = [];
  out.push(
    `[ai-lean-context] ${lines.length} lines, ${(bytes / 1024).toFixed(1)} KB. Showing the first ${head.length}, ${keys.length} of ${keyTotal} key lines, last ${lines.length - tailStart}. Full log: ${fwd(file)} (use the Grep tool on it, or Read with offset and limit; do not read it whole).`
  );
  for (const l of head) out.push(cap(l, cfg.lineCap));
  if (keys.length) {
    out.push('--- key lines (line number: text) ---');
    for (const i of keys) out.push(`${i + 1}: ${cap(lines[i], cfg.lineCap)}`);
  }
  out.push('--- last lines ---');
  for (let i = tailStart; i < lines.length; i++) out.push(cap(lines[i], cfg.lineCap));
  return out.join('\n');
}

function main() {
  const file = process.argv[2];
  const cfg = loadConfig().bash;
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    console.log('[ai-lean-context] no output was captured.');
    return;
  }
  const report = summarize(raw, file, cfg);
  console.log(report);
  // `base` is what Claude Code would put in the context without this plugin (measured on 2.1.316:
  // output up to about 30,000 characters is shown whole; above that only about 2,000 characters of its start).
  const base = raw.length <= BUILTIN_LIMIT ? raw.length : BUILTIN_PREVIEW;
  addStat({ kind: 'bash', session: path.basename(path.dirname(file)), orig: raw.length, base, shown: report.length });
}

if (require.main === module) main();

module.exports = { summarize, cleanLines };
