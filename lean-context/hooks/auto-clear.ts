import type { EngineInterface, Register } from 'claude-code'

// Two things only a module can do:
// 1. Before a compaction, have Claude write the handoff while the whole conversation is still there.
// 2. Run /clear for the user once a handoff is saved, then send the user's message (or run their command) again in the clean session.
// Every decision is made in scripts/hook.js. When a step fails, the compaction or the message goes on as usual.

/** Messages a person sent: typed in the terminal, from a phone or web client, or through a host such as VS Code. */
const FROM_USER = new Set(['composer', 'bridge', 'sdk'])

type Answer = { clear?: boolean; notice?: string; linked?: boolean; prompt?: string }

async function ask($: EngineInterface, event: string, input: Record<string, string>): Promise<Answer> {
  try {
    const { stdout } = await $.process.run(['node', `${$.plugin.root}/scripts/hook.js`, event], {
      stdin: JSON.stringify(input),
      timeoutMs: 8000,
    })
    return stdout ? (JSON.parse(stdout) as Answer) : {}
  } catch {
    return {}
  }
}

type Command = { name: string; args: string }

/** A terminal puts a dropped message back into the input box. It is sent again, so it must not stay there; anything else the user typed does. */
async function emptyBox($: EngineInterface, text: string) {
  try {
    const box = await $.prompt.read()
    if (box.text.trim() === text.trim()) await $.prompt.fill({ text: '', mode: 'replace' })
  } catch {
    // no input box here
  }
}

async function restart($: EngineInterface, from: string, text: string, command?: Command) {
  // At once, because /clear can take seconds and Enter would send the message twice. Not awaited: a host without a terminal may be slow to answer.
  let emptied = emptyBox($, text)
  try {
    await $.command.run({ command: 'clear' })
    await ask($, 'clear-link', { session_id: await $.session.id(), from })
  } catch {
    // no clear: the message below goes to the old session, which still has its context
  }
  emptied = emptied.then(() => emptyBox($, text))
  try {
    // A skill or slash command must run as one; sent as text, the model would only read its name.
    if (command) {
      await $.command.run({ command: command.name, args: command.args })
      return
    }
    const sent = await $.prompt.submit({ text, asUser: true })
    if (sent.drop === undefined) return
  } catch {
    // reported below
  }
  await emptied
  await $.prompt.fill({ text })
  await $.ui.log(`lean-context could not send your message again. Please send it once more: ${text}`)
}

/** A fork reads the conversation from the prompt cache and answers with the handoff; nothing is added to the conversation. */
async function saveBeforeCompaction($: EngineInterface, trigger: string) {
  const session_id = await $.session.id()
  const plan = await ask($, 'compact-plan', { session_id })
  if (!plan.prompt) return
  $.ui.status('lean-context: saving the handoff before the compaction')
  try {
    const reply = await $.model.fork({ prompt: plan.prompt })
    // No answer (the conversation no longer fits, an API error): the summary becomes the handoff instead (PostCompact).
    if (!reply.isAnswered) return
    await ask($, 'compact-save', { session_id, trigger, cwd: await $.session.cwd(), compact_summary: reply.text })
  } finally {
    $.ui.status(undefined)
  }
}

export const register: Register = on => {
  let isRestarting = false

  on('session.compact', async ($, e, next) => {
    // A subagent's own compaction, and a summary computed ahead of time, leave the conversation as it is.
    if (e.agentId || e.trigger === 'precompute') return next(e)
    try {
      await saveBeforeCompaction($, e.trigger)
    } catch {
      // the compaction must never fail because of the handoff
    }
    const result = await next(e)
    if (result.skip !== undefined) await ask($, 'compact-cancel', { session_id: await $.session.id() })
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    const isPlain = !e.isMeta && !e.turnId && !e.attachments?.length
    if (isRestarting || !isPlain || !FROM_USER.has(e.origin.kind)) return next(e)
    // A background agent would report to a session that no longer knows about it.
    if ((await $.agent.list()).some(agent => agent.status === 'running')) return next(e)
    const from = await $.session.id()
    const answer = await ask($, 'clear-check', { session_id: from, prompt: e.text })
    if (!answer.clear) return next(e)
    isRestarting = true
    // A command cannot run inside a hook that the turn waits on, so it starts right after this hook has returned.
    $.clock.after(50, () => {
      void restart($, from, e.text, e.command).finally(() => {
        isRestarting = false
      })
    })
    return { drop: answer.notice ?? 'lean-context: starting a clean session.' }
  })
}
