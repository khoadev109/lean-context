'use strict';
// What every request of a session reads again (the base context), and which MCP servers, plugins and skills in it were never used.
// Reads the session transcripts only: no model call, no network, and it changes nothing. CLI: node audit.js [--days N] [--all]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fwd } = require('./lib');
const { projectRoot } = require('./handoff');

const DAY = 24 * 3600 * 1000;
// Cost in units of one uncached input token. Only the price of a cache read differs between the models.
const WRITE_5M = 1.25;
const WRITE_1H = 2;
const OUTPUT = 5;
/** An instruction file above this many tokens gets its own row. */
const BIG_FILE = 1000;
const SELF = 'ai-lean-context';

const tokens = (chars) => Math.round(chars / 4);

/** Price of a cache read: 0.1, except for the models with a cheaper one (Anthropic price list, December 2026). */
function readRate(model) {
  if (/(fable|mythos)-5-[12](?!\d)/.test(model)) return 0.025;
  if (/(opus|sonnet)-5-[56](?!\d)/.test(model)) return 0.05;
  return 0.1;
}

const configDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const isUnder = (dir, root) => {
  const a = fwd(dir).toLowerCase().replace(/\/+$/, '');
  const b = fwd(root).toLowerCase().replace(/\/+$/, '');
  return a === b || a.startsWith(`${b}/`);
};
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
};
const list = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};
/** Claude Code writes other characters of a server name as "_" in the tool names. */
const toolSafe = (name) => name.replace(/[^\w-]/g, '_');
const serverOf = (tool) => (tool.match(/^mcp__(.+?)__/) || [])[1];

const TAIL_BYTES = 256 * 1024;

/** Time of the last record of a transcript, or Infinity when its end does not show one. */
function lastRecordAt(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(size, TAIL_BYTES));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    const times = buf.toString('latin1').match(/"timestamp":"\d{4}-[^"]{5,30}"/g);
    return times ? Math.max(...times.map((t) => Date.parse(t.slice(13, -1)) || 0)) : Infinity;
  } finally {
    fs.closeSync(fd);
  }
}

/** Transcripts with a record since `since`, those of subagents included. The date of a file alone says little: a copy or a sync changes it. */
function transcripts(since) {
  const root = path.join(configDir(), 'projects');
  const files = [];
  const add = (file, sub) => {
    try {
      const { mtimeMs, size } = fs.statSync(file);
      if (mtimeMs >= since && lastRecordAt(file, size) >= since) files.push({ file, sub });
    } catch {
      // removed in the meantime
    }
  };
  for (const project of list(root)) {
    const dir = path.join(root, project.name);
    for (const e of list(dir)) {
      if (e.name.endsWith('.jsonl')) add(path.join(dir, e.name), false);
      else if (e.isDirectory()) for (const s of list(path.join(dir, e.name, 'subagents'))) if (s.name.endsWith('.jsonl')) add(path.join(dir, e.name, 'subagents', s.name), true);
    }
  }
  return files;
}

/** Splits the skill list, "- name: text" per skill, into characters per skill. A text may have several lines. */
function skillSizes(content, names) {
  const sizes = new Map();
  const byLength = [...names].sort((a, b) => b.length - a.length);
  let current;
  for (const part of String(content || '').split(/\n(?=- )/)) {
    const name = byLength.find((n) => part.startsWith(`- ${n}`) && /^($|[\s:(])/.test(part.slice(n.length + 2)));
    current = name || current;
    if (current) sizes.set(current, (sizes.get(current) || 0) + part.length + 1);
  }
  for (const n of names) if (!sizes.has(n)) sizes.set(n, n.length + 3);
  return sizes;
}

/** Takes what one attachment says about the base context into `s`. */
function readAttachment(a, s) {
  const bump = (map, key, chars) => map.set(key, (map.get(key) || 0) + chars);
  switch (a.type) {
    case 'instructions':
      // Files that come later were loaded for one folder; they are not part of every request.
      if (!s.requests) for (const f of a.files || []) if (f && f.path) s.files.set(fwd(f.path), String(f.content || '').length);
      break;
    case 'skill_listing':
      for (const [name, chars] of skillSizes(a.content, a.names || [])) s.skills.set(name, chars);
      break;
    case 'agent_listing_delta':
      for (const name of a.removedTypes || []) s.agents.delete(name);
      (a.addedTypes || []).forEach((name, i) => s.agents.set(name, String((a.addedLines || [])[i] || name).length + 1));
      break;
    case 'deferred_tools_delta':
      (a.addedNames || []).forEach((name, i) => {
        const server = serverOf(name);
        const chars = String((a.addedLines || [])[i] || name).length + 1;
        // A server that reconnects lists its tools again: count each tool once.
        if (s.seenTools.has(name)) return;
        s.seenTools.add(name);
        if (server) bump(s.servers, server, chars);
        else s.builtin += chars;
      });
      break;
    case 'mcp_instructions_delta':
      (a.addedNames || []).forEach((name, i) => {
        const key = toolSafe(name);
        if (s.seenTools.has(`text:${key}`)) return;
        s.seenTools.add(`text:${key}`);
        bump(s.servers, key, String((a.addedBlocks || [])[i] || '').length);
      });
      break;
    case 'prompt_snapshot':
      if (Array.isArray(a.systemPrompt)) s.system = a.systemPrompt.join('').length;
      for (const t of a.tools || []) {
        if (!t || !t.name || s.seenTools.has(`schema:${t.name}`)) continue;
        s.seenTools.add(`schema:${t.name}`);
        const server = serverOf(t.name);
        const chars = JSON.stringify(t).length;
        if (server) bump(s.servers, server, chars);
        else {
          s.builtin += chars;
          s.hasTools = true;
        }
      }
      break;
    case 'hook_additional_context':
      if (!s.requests) s.hooks += (Array.isArray(a.content) ? a.content.join('\n') : String(a.content || '')).length;
      break;
    default:
  }
}

const NEEDLES = ['"attachment":', '"usage"', '"tool_use"', '<command-name>'];
const NEWLINE = 10;

/** The lines of a transcript that hold one of NEEDLES, in order. Transcripts are large; the rest is never decoded. */
function* usefulLines(buf) {
  const lines = new Map();
  for (const needle of NEEDLES) {
    for (let i = buf.indexOf(needle); i >= 0; ) {
      const end = buf.indexOf(NEWLINE, i);
      lines.set(buf.lastIndexOf(NEWLINE, i) + 1, end < 0 ? buf.length : end);
      i = end < 0 ? -1 : buf.indexOf(needle, end);
    }
  }
  for (const start of [...lines.keys()].sort((a, b) => a - b)) yield buf.toString('utf8', start, lines.get(start));
}

/** One transcript: project folder, size of the first request, cost, uses, and the parts of the base context it records. */
function scan({ file, sub }, since, seenRequests) {
  const s = { file, sub, cwd: '', startedAt: 0, requests: 0, first: 0, cost: 0, baseCost: 0, uses: [], system: 0, builtin: 0, hooks: 0, hasTools: false,
    files: new Map(), skills: new Map(), agents: new Map(), servers: new Map(), seenTools: new Set() };
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return s;
  }
  for (const line of usefulLines(buf)) {
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (!r) continue;
    s.cwd = s.cwd || r.cwd || '';
    if (r.attachment) {
      if (!sub && !r.isSidechain) readAttachment(r.attachment, s);
      continue;
    }
    const at = Date.parse(r.timestamp) || 0;
    const m = r.message;
    if (!m) continue;
    if (r.type === 'user' && typeof m.content === 'string') {
      const command = (m.content.match(/<command-name>\/?([^<\s]+)/) || [])[1];
      if (command && at >= since) s.uses.push(['skill', command]);
    }
    if (r.type !== 'assistant') continue;
    if (at >= since) {
      for (const p of Array.isArray(m.content) ? m.content : []) {
        if (!p || p.type !== 'tool_use') continue;
        const input = p.input || {};
        if (serverOf(p.name)) s.uses.push(['server', serverOf(p.name)]);
        else if (p.name === 'Skill' && input.skill) s.uses.push(['skill', String(input.skill)]);
        else if (p.name === 'Agent' || p.name === 'Task') s.uses.push(['agent', String(input.subagent_type || 'general-purpose')]);
      }
    }
    // One answer is written as several lines with the same id and the same usage; a resumed session repeats them.
    const u = m.usage;
    if (!u || sub || r.isSidechain || (m.id && seenRequests.has(m.id))) continue;
    if (m.id) seenRequests.add(m.id);
    const read = u.cache_read_input_tokens || 0;
    const write = u.cache_creation_input_tokens || 0;
    const size = (u.input_tokens || 0) + read + write;
    if (!size) continue;
    s.first = s.first || size;
    s.requests += 1;
    s.startedAt = s.startedAt || at;
    if (at < since) continue;
    const long = (u.cache_creation || {}).ephemeral_1h_input_tokens || 0;
    const rate = write ? (long * WRITE_1H + (write - long) * WRITE_5M) / write : 0;
    const readPrice = readRate(m.model || '');
    s.cost += (u.input_tokens || 0) + read * readPrice + write * rate + (u.output_tokens || 0) * OUTPUT;
    const baseRead = Math.min(s.first, read);
    s.baseCost += baseRead * readPrice + Math.min(s.first - baseRead, write) * rate;
  }
  return s;
}

/** Installed plugins: name -> { id, hooks }. A plugin with hooks works without a visible use. */
function plugins() {
  const out = new Map();
  for (const [id, copies] of Object.entries(readJson(path.join(configDir(), 'plugins', 'installed_plugins.json')).plugins || {})) {
    const dir = ((Array.isArray(copies) ? copies[0] : copies) || {}).installPath || '';
    out.set(id.split('@')[0], { id, hooks: Boolean(dir) && fs.existsSync(path.join(dir, 'hooks', 'hooks.json')) });
  }
  return out;
}

/** Names of the MCP servers the user or the project configured. Only the names are read. */
function configuredServers(root) {
  const user = readJson(process.env.CLAUDE_CONFIG_DIR ? path.join(configDir(), '.claude.json') : path.join(os.homedir(), '.claude.json'));
  const names = Object.keys(user.mcpServers || {});
  for (const [dir, p] of Object.entries(user.projects || {})) if (isUnder(root, dir)) names.push(...Object.keys((p || {}).mcpServers || {}));
  names.push(...Object.keys(readJson(path.join(root, '.mcp.json')).mcpServers || {}));
  return new Set(names.map(toolSafe));
}

const median = (values) => {
  const v = [...values].sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : 0;
};
const sum = (map) => [...map.values()].reduce((a, b) => a + b, 0);
const n = (value) => Math.round(value).toLocaleString('en-US');
const share = (part, whole) => (whole ? `${((100 * part) / whole).toFixed(1)}%` : '-');

/** Groups everything that can be turned off by where it comes from: key -> { label, off, chars, used, usedElsewhere, items }. */
function groups(base, here, elsewhere, root) {
  const installed = plugins();
  const configured = configuredServers(root);
  const out = new Map();
  const put = (key, label, off, kind, name, chars) => {
    const g = out.get(key) || { label, off, chars: 0, used: 0, elsewhere: 0, items: 0 };
    g.chars += chars;
    g.items += 1;
    g.used += here.get(`${kind}:${name}`) || 0;
    g.elsewhere += elsewhere.get(`${kind}:${name}`) || 0;
    out.set(key, g);
  };
  const plugin = (name) => installed.get(name);
  const putPlugin = (name, kind, item, chars) => put(`plugin:${name}`, `plugin \`${name}\`${plugin(name).hooks ? ' (has hooks)' : ''}`, `\`claude plugin disable ${plugin(name).id}\``, kind, item, chars);

  for (const [name, chars] of base.servers) {
    const owner = [...installed.keys()].filter((p) => name.startsWith(`plugin_${toolSafe(p)}_`)).sort((a, b) => b.length - a.length)[0];
    if (owner) putPlugin(owner, 'server', name, chars);
    else if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(name) || name.startsWith('claude_ai_')) {
      put(`server:${name}`, `claude.ai connector \`${name.slice(0, 24)}\``, '`/mcp` > disable, or remove it in the claude.ai connector settings', 'server', name, chars);
    } else if (configured.has(name)) put(`server:${name}`, `MCP server \`${name}\``, '`/mcp` > disable (this project only)', 'server', name, chars);
    else put(`server:${name}`, `MCP server \`${name}\``, '`/mcp` > disable, or the settings of the app that adds it', 'server', name, chars);
  }
  for (const [kind, map] of [['skill', base.skills], ['agent', base.agents]]) {
    for (const [name, chars] of map) {
      const prefix = name.includes(':') ? name.split(':')[0] : '';
      if (prefix && plugin(prefix)) putPlugin(prefix, kind, name, chars);
      else if (kind === 'agent') continue; // built-in agents, and those of the user: a few hundred characters
      else if (!(here.get(`skill:${name}`) || elsewhere.get(`skill:${name}`))) {
        const source = prefix ? `skills \`${prefix}:*\`` : 'skills without a plugin';
        put(`skills:${prefix}`, source, '`skillOverrides` (see below)', kind, name, chars);
      }
    }
  }
  return [...out.entries()].map(([key, g]) => ({ key, ...g }));
}

/** The session of `sessions` that started last, of those where `has` holds. */
const newest = (sessions, has) => sessions.filter(has).sort((a, b) => b.startedAt - a.startedAt)[0];

function report({ days = 14, all = false, cwd = process.cwd(), now = Date.now() } = {}) {
  const since = now - days * DAY;
  const root = projectRoot(cwd);
  const seen = new Set();
  const scans = transcripts(since).map((t) => scan(t, since, seen));
  const inScope = (s) => all || (s.cwd && isUnder(s.cwd, root));
  const sessions = scans.filter((s) => !s.sub && s.requests && s.cost && inScope(s));
  const lines = [`ai-lean-context audit: ${all ? 'all projects' : root}, last ${days} days. Token numbers are estimates (1 token is about 4 characters).`, ''];
  if (!sessions.length) return `${lines[0]}\n\nNo sessions found${all ? '' : ' for this project. Use --all for all projects'}.`;

  const cost = sessions.reduce((a, s) => a + s.cost, 0);
  const baseCost = sessions.reduce((a, s) => a + s.baseCost, 0);
  const first = median(sessions.map((s) => s.first));
  lines.push(`**Base context: about ${n(first)} tokens** in the first request of a session (median of ${sessions.length} sessions, your first message included). Every later request reads it again: ${share(baseCost, cost)} of the cost of ${n(sessions.reduce((a, s) => a + s.requests, 0))} requests.`, '');

  if (all) {
    const byProject = new Map();
    for (const s of sessions) {
      const key = fwd(s.cwd) || '(unknown)';
      byProject.set(key, [...(byProject.get(key) || []), s]);
    }
    const rows = [...byProject].map(([dir, group]) => ({ dir, group, cost: group.reduce((a, s) => a + s.cost, 0) })).sort((a, b) => b.cost - a.cost);
    lines.push('| Folder | Sessions | Base context | Share of all cost |', '|---|---|---|---|');
    for (const r of rows.slice(0, 10)) lines.push(`| ${r.dir} | ${r.group.length} | ${n(median(r.group.map((s) => s.first)))} | ${share(r.cost, cost)} |`);
    if (rows.length > 10) lines.push(`| ${rows.length - 10} more | | | |`);
    lines.push('', 'Run it without `--all` inside a project to see what its base context is made of.');
    return lines.join('\n');
  }

  // Each part comes from the newest session that recorded it: Claude Code does not write every part in every session.
  const pick = (has, get, none) => get(newest(sessions, has) || { files: none, skills: none, agents: none, servers: none, system: 0, builtin: 0, hooks: 0 });
  const none = new Map();
  const base = {
    files: pick((s) => s.files.size, (s) => s.files, none),
    skills: pick((s) => s.skills.size, (s) => s.skills, none),
    agents: pick((s) => s.agents.size, (s) => s.agents, none),
    servers: pick((s) => s.servers.size, (s) => s.servers, none),
    system: pick((s) => s.system, (s) => s.system, none),
    builtin: pick((s) => s.hasTools, (s) => s.builtin, none),
    hooks: pick((s) => s.hooks, (s) => s.hooks, none),
  };
  const recorded = sum(base.files) + sum(base.skills) + sum(base.agents) + sum(base.servers);
  if (!recorded) {
    lines.push('The transcripts of these sessions do not record what the base context is made of (an older Claude Code version). `/context` shows it for the current session.');
    return lines.join('\n');
  }

  lines.push('| Part of the base context | Tokens | How to make it smaller |', '|---|---|---|');
  const files = [...base.files].sort((a, b) => b[1] - a[1]);
  for (const [file, chars] of files.filter(([, c]) => tokens(c) >= BIG_FILE)) lines.push(`| ${file} | ${n(tokens(chars))} | keep what every task needs; move the rest to files that Claude opens when needed |`);
  const small = files.filter(([, c]) => tokens(c) < BIG_FILE);
  if (small.length) lines.push(`| ${small.length} smaller instruction files | ${n(tokens(small.reduce((a, [, c]) => a + c, 0)))} | |`);
  lines.push(`| ${base.skills.size} skills (names and descriptions) | ${n(tokens(sum(base.skills)))} | see the next table |`);
  lines.push(`| ${base.servers.size} MCP servers (tool names, loaded tools, instructions) | ${n(tokens(sum(base.servers)))} | see the next table |`);
  if (base.agents.size) lines.push(`| ${base.agents.size} subagents (descriptions) | ${n(tokens(sum(base.agents)))} | see the next table |`);
  if (base.hooks) lines.push(`| Text that hooks add at the start | ${n(tokens(base.hooks))} | hooks in your settings and plugins |`);
  if (base.system + base.builtin) lines.push(`| Claude Code itself (system prompt${base.builtin ? ' and built-in tools' : ''}) | ${n(tokens(base.system + base.builtin))} | fixed |`);

  const count = (from) => {
    const uses = new Map();
    for (const s of from) for (const [kind, name] of s.uses) uses.set(`${kind}:${name}`, (uses.get(`${kind}:${name}`) || 0) + 1);
    return uses;
  };
  const here = count(scans.filter(inScope));
  const elsewhere = count(scans.filter((s) => !inScope(s)));
  const unused = groups(base, here, elsewhere, root)
    .filter((g) => !g.used && g.key !== `plugin:${SELF}`)
    .sort((a, b) => b.chars - a.chars);
  if (!unused.length) {
    lines.push('', 'Every MCP server and plugin of this project was used.');
    return lines.join('\n');
  }
  const total = tokens(unused.reduce((a, g) => a + g.chars, 0));
  lines.push('', `**Not used in this project in the last ${days} days: about ${n(total)} tokens per request**, roughly ${share((baseCost * Math.min(total, first)) / first, cost)} of the cost.`, '');
  lines.push('| Not used here | Tokens | In other projects | How to turn it off |', '|---|---|---|---|');
  const shown = unused.slice(0, 15);
  for (const g of shown) lines.push(`| ${g.label}${g.items > 1 && g.key.startsWith('skills:') ? ` (${g.items})` : ''} | ${n(tokens(g.chars))} | ${g.elsewhere ? `used ${g.elsewhere} times` : 'not used'} | ${g.off} |`);
  if (unused.length > shown.length) lines.push(`| ${unused.length - shown.length} more | ${n(tokens(unused.slice(15).reduce((a, g) => a + g.chars, 0)))} | | |`);
  lines.push('');
  if (shown.some((g) => g.key.startsWith('plugin:'))) lines.push('- To turn a plugin off in this project only, add `--scope local`. One that has hooks may work without a visible use.');
  if (shown.some((g) => g.key.startsWith('skills:'))) {
    const names = [...base.skills].filter(([name]) => !here.get(`skill:${name}`) && !elsewhere.get(`skill:${name}`) && !plugins().has(name.split(':')[0])).sort((a, b) => b[1] - a[1]).slice(0, 6);
    lines.push(`- Skills: in \`~/.claude/settings.json\`, for example \`"skillOverrides": { "${names[0] ? names[0][0] : 'name'}": "off" }\`. \`"user-invocable-only"\` hides it from Claude and keeps the slash command. The largest unused ones: ${names.map(([name, chars]) => `\`${name}\` (${n(tokens(chars))})`).join(', ')}.`);
  }
  lines.push('- It applies from the next session. A changed list of tools or skills also makes Claude Code write the cache again once.');
  return lines.join('\n');
}

function main(argv) {
  const i = argv.indexOf('--days');
  const days = i >= 0 ? Number(argv[i + 1]) || 14 : 14;
  console.log(report({ days, all: argv.includes('--all') }));
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { report, scan, skillSizes, readRate };
