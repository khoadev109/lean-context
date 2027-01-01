import type { EngineInterface, Register } from 'claude-code'

// Things only a module can do:
// 1. Before a compaction, and before a /clear the user typed, have Claude write the handoff while the whole conversation is still there.
// 2. Run /clear for the user once a handoff is saved, then send the user's message (or run their command) again in the clean session.
// 3. Notice that a message turns to another topic, save the work and do the same, so that each session holds one topic.
// Every decision is made in scripts/hook.js. When a step fails, the compaction or the message goes on as usual.

/** Messages a person sent: typed in the terminal, from a phone or web client, or through a host such as VS Code. */
const FROM_USER = new Set(['composer', 'bridge', 'sdk'])

type Answer = {
  clear?: boolean
  notice?: string
  linked?: boolean
  prompt?: string
  classify?: { text: string; labels: string[] }
  fork?: string
  judge?: boolean
  target?: string
  saved?: boolean
}

async function ask($: EngineInterface, event: string, input: Record<string, unknown>): Promise<Answer> {
  try {
    const { stdout } = await $.process.run(['node', `${$.plugin.root}/scripts/hook.js`, event], {
      stdin: JSON.stringify(input),
      timeoutMs: 15000,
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
  await $.ui.log(`ai-lean-context could not send your message again. Please send it once more: ${text}`)
}

/** A fork reads the conversation from the prompt cache and answers with the handoff; nothing is added to the conversation. */
async function saveBeforeCompaction($: EngineInterface, trigger: string) {
  const session_id = await $.session.id()
  const plan = await ask($, 'compact-plan', { session_id, cwd: await $.session.cwd() })
  if (!plan.prompt) return
  $.ui.status('ai-lean-context: saving the handoff before the compaction')
  try {
    const reply = await $.model.fork({ prompt: plan.prompt })
    // No answer (the conversation no longer fits, an API error): the summary becomes the handoff instead (PostCompact).
    if (!reply.isAnswered) return
    await ask($, 'compact-save', { session_id, trigger, cwd: await $.session.cwd(), compact_summary: reply.text })
  } finally {
    $.ui.status(undefined)
  }
}

/** Whether this message starts in a clean session. Most messages take one short script run, some also a small model. */
async function decide($: EngineInterface, session_id: string, prompt: string): Promise<Answer> {
  const input = { session_id, prompt, cwd: await $.session.cwd() }
  let answer = await ask($, 'clear-check', input)
  if (answer.classify) {
    const { text, labels } = answer.classify
    // No label (an error, an unclear answer) means: the message goes on with the work.
    const label = await $.model.classify(text, labels).catch(() => undefined)
    answer = await ask($, 'clear-check', { ...input, label: label ?? '' })
  }
  if (!answer.fork) return answer
  $.ui.status('ai-lean-context: checking the topic and saving the handoff')
  try {
    const reply = await $.model.fork({ prompt: answer.fork })
    if (!reply.isAnswered) return {}
    return await ask($, 'switch-save', { ...input, summary: reply.text, judge: answer.judge, target: answer.target })
  } finally {
    $.ui.status(undefined)
  }
}

async function saveBeforeClear($: EngineInterface) {
  const input = { session_id: await $.session.id(), cwd: await $.session.cwd() }
  const plan = await ask($, 'end-plan', input)
  if (!plan.fork) return
  $.ui.status('ai-lean-context: saving the handoff before the clear')
  try {
    const reply = await $.model.fork({ prompt: plan.fork })
    if (reply.isAnswered) await ask($, 'end-save', { ...input, summary: reply.text })
  } finally {
    $.ui.status(undefined)
  }
}

export const register: Register = on => {
  let isRestarting = false
  let isDeciding = false
  // Messages that entered the session; one that comes while another is being looked at must not be cleared away.
  let entered = 0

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

  on('command.run', { command: 'clear' }, async ($, e, next) => {
    // This plugin's own /clear comes from a plugin: its work is saved already.
    if (FROM_USER.has(e.origin.kind)) {
      try {
        await saveBeforeClear($)
      } catch {
        // the user wants the clear in any case
      }
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    const isPlain = !e.isMeta && !e.turnId && !e.attachments?.length
    if (isRestarting || isDeciding || !isPlain || !FROM_USER.has(e.origin.kind)) {
      entered += 1
      return next(e)
    }
    // A background agent would report to a session that no longer knows about it.
    if ((await $.agent.list()).some(agent => agent.status === 'running')) return next(e)
    const from = await $.session.id()
    const before = entered
    let answer: Answer = {}
    isDeciding = true
    try {
      answer = await decide($, from, e.text)
    } catch {
      // the message goes to the current session
    } finally {
      isDeciding = false
    }
    if (!answer.clear || entered !== before) return next(e)
    isRestarting = true
    // A command cannot run inside a hook that the turn waits on, so it starts right after this hook has returned.
    $.clock.after(50, () => {
      void restart($, from, e.text, e.command).finally(() => {
        isRestarting = false
      })
    })
    return { drop: answer.notice ?? 'ai-lean-context: starting a clean session.' }
  })
}
