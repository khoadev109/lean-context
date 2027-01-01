'use strict';
// Changes only the given parts of a saved handoff, so that Claude does not have to read and write the whole file again.
// The patch (stdin of `node handoff.js update <name>`) is a list of blocks:
//   @replace <section>   the text below becomes the whole body of the section
//   @add <section>       the lines below are added at the end of the section; "<section> > <sub-heading>" adds under that ### heading
//   @remove <section>    each line below is the start of a line to delete (its nested lines go with it)
// Everything is checked first: when one block does not fit, nothing is written.
const fs = require('node:fs');

const MAX_LINES = 80;
const MAX_CHARS = 8500;
const OP = /^@(replace|add|remove)\s+(\S.*)$/i;

const plain = (s) => s.toLowerCase().replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim();
const title = (heading) => plain(heading.replace(/^#+\s*(\d+\.\s*)?/, ''));
const item = (line) => plain(line.replace(/^\s*([-*+]|\d+\.)\s+/, ''));
const indent = (line) => line.length - line.trimStart().length;

function trimBlank(lines) {
  let a = 0;
  let b = lines.length;
  while (a < b && !lines[a].trim()) a += 1;
  while (b > a && !lines[b - 1].trim()) b -= 1;
  return lines.slice(a, b);
}

/** Patch text -> [{ op, section, sub, lines }]. Throws when it is not a patch. */
function parsePatch(patch) {
  const blocks = [];
  for (const line of patch.replace(/\r\n/g, '\n').split('\n')) {
    const m = OP.exec(line);
    if (m) {
      const [section, ...sub] = m[2].split(/\s+>\s+/);
      blocks.push({ op: m[1].toLowerCase(), section: section.trim(), sub: sub.join(' > ').trim(), lines: [] });
    } else if (blocks.length) blocks[blocks.length - 1].lines.push(line);
    else if (line.trim()) throw new Error(`the patch must start with @replace, @add or @remove, not with "${line.slice(0, 60)}"`);
  }
  if (!blocks.length) throw new Error('the patch is empty');
  for (const b of blocks) b.lines = trimBlank(b.lines);
  return blocks;
}

/** Splits a handoff into its head (before the first "## ") and its sections. */
function split(text) {
  const head = [];
  const sections = [];
  for (const line of text.split('\n')) {
    if (/^## /.test(line)) sections.push({ heading: line, lines: [] });
    else (sections.length ? sections[sections.length - 1].lines : head).push(line);
  }
  return { head, sections };
}

function addLines(section, block) {
  if (!block.sub) {
    section.lines = [...trimBlank(section.lines), ...block.lines];
    return;
  }
  const isHeading = (l) => /^###+ /.test(l);
  const wanted = plain(block.sub);
  let at = section.lines.findIndex((l) => isHeading(l) && title(l) === wanted);
  if (at < 0) at = section.lines.findIndex((l) => isHeading(l) && title(l).includes(wanted));
  if (at < 0) {
    section.lines = [...trimBlank(section.lines), `### ${block.sub}`, ...block.lines];
    return;
  }
  let end = section.lines.findIndex((l, i) => i > at && isHeading(l));
  if (end < 0) end = section.lines.length;
  while (end > at + 1 && !section.lines[end - 1].trim()) end -= 1;
  section.lines.splice(end, 0, ...block.lines);
}

/** Deletes one line and the deeper-indented lines under it. Returns a problem text, or ''. */
function removeLine(section, start) {
  const wanted = item(start);
  if (!wanted) return `@remove ${title(section.heading)}: "${start.trim()}" has no words to look for`;
  const hits = section.lines.flatMap((l, i) => (l.trim() && item(l).startsWith(wanted) ? [i] : []));
  if (hits.length !== 1) return `@remove ${title(section.heading)}: ${hits.length ? `${hits.length} lines start` : 'no line starts'} with "${start.trim().slice(0, 80)}"`;
  const [at] = hits;
  let end = at + 1;
  while (end < section.lines.length && section.lines[end].trim() && !/^#/.test(section.lines[end]) && indent(section.lines[end]) > indent(section.lines[at])) end += 1;
  section.lines.splice(at, end - at);
  return '';
}

/** Returns { text, changed } or throws an Error that lists every block that does not fit. `head`: { date, project }. */
function applyPatch(source, patch, { date = '', project = '' } = {}) {
  const crlf = source.includes('\r\n');
  const { head, sections } = split(source.replace(/\r\n/g, '\n'));
  const problems = [];
  const changed = [];
  for (const block of parsePatch(patch)) {
    const wanted = title(block.section);
    const exact = sections.filter((s) => title(s.heading) === wanted);
    const found = exact.length ? exact : sections.filter((s) => title(s.heading).startsWith(wanted));
    if (found.length !== 1) {
      problems.push(`no single section "${block.section}"; the file has: ${sections.map((s) => s.heading.replace(/^##\s*(\d+\.\s*)?/, '')).join(', ')}`);
      continue;
    }
    if (!block.lines.length) {
      problems.push(`@${block.op} ${block.section}: the block is empty`);
      continue;
    }
    const [section] = found;
    if (block.op === 'replace') section.lines = [...block.lines];
    else if (block.op === 'add') addLines(section, block);
    else problems.push(...block.lines.filter((l) => l.trim()).map((l) => removeLine(section, l)).filter(Boolean));
    if (!changed.includes(section.heading)) changed.push(section.heading);
  }
  if (problems.length) throw new Error(problems.join('\n'));

  const top = sections.find((s) => title(s.heading) === 'header');
  const headLines = top ? top.lines : head;
  const dateAt = headLines.findIndex((l) => /^\s*-\s*\**Date\**:/i.test(l));
  if (date && dateAt >= 0) headLines[dateAt] = `- Date: ${date}`;
  if (project && top && !headLines.some((l) => /^\s*-?\s*Project:/i.test(l))) headLines.splice(dateAt + 1, 0, `- Project: ${project}`);

  const parts = [trimBlank(head).join('\n'), ...sections.map((s) => [s.heading, ...trimBlank(s.lines)].join('\n'))].filter(Boolean);
  const text = `${parts.join('\n\n')}\n`;
  return { text: crlf ? text.replace(/\n/g, '\r\n') : text, changed };
}

/** Applies the patch to `file` and returns the message for Claude. Throws, with nothing written, when a block does not fit. */
function updateFile(file, patch, info) {
  if (!fs.existsSync(file)) throw new Error(`${file} does not exist: write it with the Write tool`);
  const { text, changed } = applyPatch(fs.readFileSync(file, 'utf8'), patch, info);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  const lines = text.trimEnd().split('\n').length;
  const out = [`Updated ${file}: ${lines} lines, ${text.length} characters. Changed: ${changed.map((h) => h.replace(/^##\s*/, '')).join('; ')}.`];
  if (lines > MAX_LINES || text.length > MAX_CHARS) {
    out.push(`This is over the target of ${MAX_LINES} lines / ${MAX_CHARS} characters, so pickup would shorten it: remove finished or outdated lines with @remove, or move long text to an attachment.`);
  }
  return out.join('\n');
}

module.exports = { applyPatch, item, split, title, trimBlank, updateFile };
