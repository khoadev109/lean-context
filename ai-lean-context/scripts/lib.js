'use strict';
// Shared helpers of the ai-lean-context plugin: config, store folder, stats.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Claude Code replaces a longer hook text by a file path and a 2,000-character preview, so injected text must stay below this.
const HOOK_TEXT_CAP = 10000;

const DEFAULTS = {
  bash: {
    enabled: true,
    // Output at or below both limits is shown unchanged.
    maxBytes: 6000,
    maxLines: 80,
    // Longer output: this many key (error) lines plus this many last lines are shown.
    tailLines: 40,
    keyLines: 40,
    lineCap: 300,
    // A command is wrapped only when it matches one of these (case-insensitive) and none of the excludes.
    patterns: [
      '\\b(pnpm|npm|yarn|bun)\\s+(run\\s+)?(build|test|test:run|test:coverage|lint|lint:css|lint:all|typecheck|format|install|add|remove|update|audit|cypress:run)\\b',
      '\\b(pnpm|npm|yarn|npx)\\s+(exec\\s+)?(tsc|eslint|stylelint|prettier|vitest|jest|next\\s+build|cypress\\s+run|playwright\\s+test)\\b',
      '\\bdotnet\\s+(build|test|restore|publish|format|clean)\\b',
      '\\b(pytest|cargo\\s+(build|test|check|clippy)|go\\s+(build|test)|mvn|gradle|make)\\b',
      '\\bdocker\\s+(build|compose\\s+build)\\b',
    ],
    // The word must be a command word: `2>/dev/null` or a folder named `my-dev` must not count, nor `echo "exit $?"`.
    excludes: [
      '--watch',
      '(?<![\\w./\\\\-])(watch|dev|serve|start)(?![\\w./\\\\-])',
      '(^|[;&|({\\n]|\\b(then|else|do)\\b)\\s*exit\\b',
      'summarize\\.js',
      'handoff\\.js', // the text of a handoff update may name any command
    ],
  },
  read: {
    // Off: in the benchmark of 2026-12-28 the refusal cost more turns than it saved (Claude Code limits big reads itself).
    enabled: false,
    // When on: a whole-file Read of a bigger file is refused with a hint (Read with offset and limit, or Grep).
    maxFileBytes: 150000,
    skipExtensions: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.ipynb', '.svg'],
  },
  mcp: {
    enabled: true,
    // An MCP tool result longer than this is kept in a file; the model gets the start, the end and the path.
    maxChars: 12000,
    headChars: 2500,
    tailChars: 800,
  },
  // Handoff files (/ai-lean-context:handoff). dir '' = auto: <AI_LEAN_CONTEXT_DIR>/handoff, else ~/.claude/handoff.
  // autoPickup: SessionStart hook. onClear / onStartup: 'pointer' (default: a short list), 'full' (load the newest handoff when it is
  // at most freshHours old and was not loaded before) or 'off'. onCompact: 'pointer' = one line about a handoff saved in the last freshHours.
  // topicPickup: the FIRST user message of a session loads the handoff it names (the whole name, or enough words of its name/goal;
  // one shared word is not enough unless the message says "continue"; matchMinScore is the least a candidate needs),
  // or the newest one when the message just says "continue". clearMessage: text sent as the first message after /clear
  // (SessionStart initialUserMessage; documented for VS Code, -p and SDK sessions; '' = off). compactGuide: PreCompact tells
  // the compaction summary to follow the handoff sections. compactRecord: PreCompact also copies the last requests, reply and edited
  // files to <handoff dir>/<topic>/before-compact.md. compactHandoff: before a compaction the module has a
  // fork write the handoff from the whole conversation (PostCompact saves the summary when it cannot), and
  // the next message starts in a clean session with it (needs autoHandoff 'auto'; the clear needs autoClear). maxChars: whole injected text, rules included (see HOOK_TEXT_CAP).
  // autoSnapshot: Stop hook. Writes <handoff dir>/<topic>/auto.md while the session has edits that no handoff covers.
  handoff: { dir: '', autoPickup: true, onClear: 'pointer', onStartup: 'pointer', onCompact: 'pointer', topicPickup: true, matchMinScore: 2,
    clearMessage: '', compactGuide: true, compactRecord: true, compactHandoff: true, freshHours: 12, pointerDays: 14, maxChars: 9500, autoSnapshot: true,
    // autoHandoff: UserPromptSubmit hook. 'auto' tells Claude to call the handoff skill once the context passes autoSaveTokens;
    // 'suggest' only asks it to suggest one; 'off'. It repeats only after the context grew reminderStepTokens more.
    autoHandoff: 'auto', autoSaveTokens: 150000, reminderStepTokens: 50000,
    // autoClear: once the last turn ended with a saved handoff, the next message starts in a clean session (scripts/autoclear.js):
    // when the context passed autoSaveTokens, after a compaction, or after a pause of coldMinutes (the prompt cache has expired) from coldMinTokens on.
    // Needs autoPickup, topicPickup and autoSnapshot.
    autoClear: true, coldMinutes: 60, coldMinTokens: 50000,
    // topicSwitch: a message on another topic starts in a clean session, whatever the size (scripts/switch.js). 'auto': a [topic: name]
    // tag, the name of another handoff, or a small model that compares the message with the work so far, once the conversation has
    // added switchMinTokens; 'named': only the first two; 'off'. saveOnClear: a /clear the user types saves the work first, when it has
    // unsaved edits or added switchMinTokens. Both need autoHandoff 'auto' and compactHandoff; topicSwitch also needs autoClear.
    // saveOnClose: when a session ends in any other way (window closed, /exit, killed), a background `claude -p` on closeModel writes
    // its handoffs from a short form of the conversation (scripts/end-save.js).
    topicSwitch: 'auto', switchMinTokens: 20000, saveOnClear: true, saveOnClose: true, closeModel: 'sonnet' },
  // The rule that lets Claude start the plugin's subagents by itself (scripts/delegate.js, sent at session start):
  // read = code-reader, test = test-runner, review = code-reviewer.
  delegate: { enabled: true, read: true, test: true, review: true },
  keepDays: 2,
  // Small per-session notes (first message seen, topic, edited files); kept longer because a session can be resumed days later.
  keepStateDays: 30,
};

function storeRoot() {
  if (process.env.AI_LEAN_CONTEXT_DIR) return process.env.AI_LEAN_CONTEXT_DIR;
  // Not the temporary folder: the system may empty it, and config.json would go with it.
  return path.join(os.homedir(), '.claude', 'ai-lean-context');
}

function fwd(p) {
  return String(p).replace(/\\/g, '/');
}

function loadConfig() {
  let user = {};
  try {
    user = JSON.parse(fs.readFileSync(path.join(storeRoot(), 'config.json'), 'utf8'));
  } catch {
    // no user config: defaults apply
  }
  const cfg = {};
  for (const key of Object.keys(DEFAULTS)) {
    const d = DEFAULTS[key];
    cfg[key] = d && typeof d === 'object' && !Array.isArray(d) ? { ...d, ...(user[key] || {}) } : (user[key] ?? d);
  }
  return cfg;
}

function sessionDir(sessionId) {
  const safe = String(sessionId || 'nosession').replace(/[^\w.-]/g, '_');
  return path.join(storeRoot(), 'sessions', safe);
}

function sessionStatePath(sessionId) {
  return path.join(storeRoot(), 'state', `${path.basename(sessionDir(sessionId))}.json`);
}

/** Notes about one session. They live outside sessionDir, which SessionEnd deletes, so they survive a resume. */
function readSession(sessionId) {
  try {
    return JSON.parse(fs.readFileSync(sessionStatePath(sessionId), 'utf8')) || {};
  } catch {
    return {};
  }
}

const LOCK_WAIT_MS = 1000;
const LOCK_STALE_MS = 5000;

/** Runs `work` while no other hook changes `file`: hooks of one session can run at the same time. */
function locked(file, work) {
  const lock = `${file}.lock`;
  const end = Date.now() + LOCK_WAIT_MS;
  let mine = false;
  while (!mine && Date.now() < end) {
    try {
      fs.mkdirSync(lock);
      mine = true;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmdirSync(lock); // left by a hook that was stopped
      } catch {
        // released in the meantime
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  try {
    work(); // without the lock too: a note that may get lost is better than none
  } finally {
    if (mine) fs.rmdirSync(lock);
  }
}

/** Merges `patch` into the notes of a session. `patch` may be a function that gets the current notes and returns the patch. */
function writeSession(sessionId, patch) {
  const file = sessionStatePath(sessionId);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    locked(file, () => {
      const old = readSession(sessionId);
      const text = JSON.stringify({ ...old, ...(typeof patch === 'function' ? patch(old) : patch) });
      const part = `${file}.${process.pid}.part`;
      try {
        // Renamed into place, so that a hook that reads at this moment never sees half a file.
        fs.writeFileSync(part, text);
        fs.renameSync(part, file);
      } catch {
        fs.rmSync(part, { force: true });
        fs.writeFileSync(file, text);
      }
    });
  } catch {
    // without the notes a hint may repeat; harmless
  }
}

function slug(text) {
  return String(text).replace(/[^\w]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'item';
}

function addStat(rec) {
  try {
    fs.mkdirSync(storeRoot(), { recursive: true });
    fs.appendFileSync(path.join(storeRoot(), 'stats.jsonl'), JSON.stringify({ t: new Date().toISOString(), ...rec }) + '\n');
  } catch {
    // statistics are optional
  }
}

module.exports = { DEFAULTS, HOOK_TEXT_CAP, readSession, writeSession, storeRoot, fwd, loadConfig, sessionDir, slug, addStat };
