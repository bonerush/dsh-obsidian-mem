// @ts-check
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { readRollout, sameDirectory } from './rollout.mjs'

const nonempty = (value) => typeof value === 'string' && !!value.trim() && !value.includes('\0')

function local(path, cwd) {
  return (
    nonempty(path) &&
    (!path.startsWith('file:') || /^file:\/\/\/[^?#]*$/u.test(path)) &&
    sameDirectory(path, cwd)
  )
}

function shellCommand(argv) {
  if (!Array.isArray(argv) || !nonempty(argv[0]) || !nonempty(argv.at(-1))) return null
  const shell = argv[0].split(/[\\/]/u).at(-1)
  if (
    /^(?:ba|da|a|k|mk|z|fi)?sh(?:\.exe)?$/iu.test(shell) &&
    argv.length === 3 &&
    ['-c', '-lc'].includes(argv[1])
  ) {
    return { cmd: argv[2], login: argv[1] === '-lc' }
  }
  if (
    /^(?:pwsh|powershell)(?:\.exe)?$/iu.test(shell) &&
    (argv.length === 3 || (argv.length === 4 && argv[1] === '-NoProfile')) &&
    argv.at(-2) === '-Command'
  )
    return { cmd: argv.at(-1), login: argv.length === 3 }
  return null
}

function commandResult(request, item, cwd, nested) {
  const command = shellCommand(item.command)
  if (
    !command ||
    command.cmd.length > 16384 ||
    item.source !== 'unified_exec_startup' ||
    !local(item.cwd, cwd)
  )
    return null
  let args
  if (nested) args = { ...command, shell: item.command[0] }
  else {
    if (
      request.type !== 'function_call' ||
      request.name !== 'exec_command' ||
      typeof request.arguments !== 'string' ||
      request.arguments.length > 16384
    )
      return null
    args = JSON.parse(request.arguments)
    if (
      args?.cmd !== command.cmd ||
      (args.workdir !== undefined && !local(args.workdir, cwd)) ||
      (args.shell !== undefined && args.shell !== item.command[0]) ||
      (args.login !== undefined && typeof args.login !== 'boolean') ||
      (args.login ?? true) !== command.login
    )
      return null
    // The default shell can change without any change to the request.
    args.shell = item.command[0]
  }
  const success = item.status === 'completed' && item.exit_code === 0
  const failed =
    item.status === 'failed' &&
    Number.isInteger(item.exit_code) &&
    item.exit_code > 0 &&
    typeof item.aggregated_output === 'string'
  if (!success && !failed) return null
  return { name: 'exec_command', args, success, error: failed ? item.aggregated_output : null }
}

function fileResult(request, item, cwd) {
  if (
    request.type !== 'custom_tool_call' ||
    request.name !== 'apply_patch' ||
    !nonempty(request.input) ||
    request.input.length > 256 * 1024 ||
    item.status !== 'completed' ||
    !item.changes ||
    Object.keys(item.changes).length !== 1
  )
    return null
  const [[path, change]] = Object.entries(item.changes)
  const name = change?.type === 'add' ? 'write' : change?.type === 'update' ? 'edit' : null
  if (!name || change.move_path != null || !isAbsolute(path) || resolve(path) !== path) return null
  const target = relative(cwd, path)
  if (!nonempty(target) || isAbsolute(target) || target === '..' || target.startsWith('..' + sep))
    return null
  // Cross-check the declared target, never infer a write from patch text or stdout.
  const lines = request.input.trimEnd().split(/\r?\n/u)
  const header = name === 'write' ? '*** Add File: ' : '*** Update File: '
  if (
    lines[0] !== '*** Begin Patch' ||
    !lines[1]?.startsWith(header) ||
    lines.at(-1) !== '*** End Patch' ||
    lines.slice(2, -1).some((line) => line.trimStart().startsWith('*** ')) ||
    resolve(cwd, lines[1].slice(header.length)) !== path
  )
    return null
  return {
    name,
    args: { file_path: path },
    success: true,
    error: null,
    commandDigest: createHash('sha256').update(request.input).digest('hex'),
  }
}

// The structured record is authoritative for the effect. Recheck the target's
// physical directory and file identity without reading any workspace contents.
async function watchFiles(cwd, paths, unchanged) {
  const files = new Map([[cwd, false]])
  for (const path of paths) {
    const parts = relative(cwd, path).split(sep)
    if (parts.length > 32 || parts.some((part) => part.startsWith('.'))) return null
    let current = cwd
    for (const part of parts) {
      current = resolve(current, part)
      files.set(current, current === path)
    }
  }
  const snapshot = async () => {
    const ids = []
    for (const [path, file] of files) {
      const stat = await lstat(path)
      if (file ? !stat.isFile() : !stat.isDirectory()) throw new Error('invalid target')
      ids.push([stat.dev, stat.ino, file ? stat.ctimeMs : null])
    }
    return JSON.stringify(ids)
  }
  const original = await snapshot()
  return async () => original === (await snapshot().catch(() => null)) && unchanged()
}

// A single literal invocation can be reconstructed entirely from host argv.
// Compare the whole cell, never evaluate code or interpret arbitrary JS.
// For anything else we know the effect but lack independent start evidence.
function literalInvocation(input, { cmd, login }, metadata) {
  const { history_sequence: sequence, sampled_through_sequence: sampled } = metadata ?? {}
  if (
    !Number.isSafeInteger(sampled) ||
    sampled < 0 ||
    !Number.isSafeInteger(sequence) ||
    sequence <= sampled ||
    !nonempty(input) ||
    input.length > 16384
  )
    return false
  const source = input.trim()
  const command = JSON.stringify(cmd)
  const forms = [JSON.stringify({ cmd, login }), '{cmd:' + command + ',login:' + login + '}']
  if (login) forms.push(JSON.stringify({ cmd }), '{cmd:' + command + '}')
  return forms.some((args) => {
    const call = 'await tools.exec_command(' + args + ')'
    return source === call || source === 'text(' + call + ')'
  })
}

const nestedId = /^exec-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u

function toolCalls(cwd, events, hook) {
  const calls = new Map()
  const paths = []
  let pending = null
  return {
    paths,
    unresolved(completed) {
      return !!pending && (completed || !pending.observed || pending.mixed)
    },
    begin(request, seq, metadata) {
      const id = request.call_id
      if (
        pending ||
        !nonempty(id) ||
        calls.has(id) ||
        calls.size >= 128 ||
        !nonempty(request.name) ||
        (request.status !== undefined && request.status !== 'completed')
      )
        return false
      calls.set(id, request.type + '_output')
      const nested = request.name === 'exec' && request.type === 'custom_tool_call'
      const direct = ['exec_command', 'apply_patch'].includes(request.name)
      // Code Mode is advertised as functions.exec on Astra and as exec
      // by older clients. Never accept a similarly named MCP operation.
      if ((direct || nested) && request.namespace && !(nested && request.namespace === 'functions'))
        return false
      pending = {
        request,
        seq,
        metadata,
        direct,
        nested,
        observed: false,
        start: events.length,
        mixed: false,
      }
      if (!direct && !nested) events.push({ type: 'other', seq })
      return true
    },
    finish(item, seq) {
      if (!pending) return false
      const { request, nested, direct, seq: callSeq } = pending
      let patch = request
      if (nested) {
        if (
          !nonempty(item.id) ||
          !nestedId.test(item.id) ||
          calls.has(item.id) ||
          calls.size >= 128
        )
          return false
        pending.mixed ||= pending.observed
        calls.set(item.id, null)
        if (item.type === 'FileChange') {
          // The parent contains JavaScript, not patch arguments. Only the
          // matching native hook can supply the inner request. Past edits
          // with no such witness can block credit but never trigger recall.
          if (hook.tool_name !== 'apply_patch' || hook.tool_use_id !== item.id) {
            if (item.status !== 'completed' || !Object.keys(item.changes ?? {}).length) return false
            pending.observed = true
            events.push({ type: 'other', seq })
            return true
          }
          patch = { type: 'custom_tool_call', name: 'apply_patch', input: hook.tool_input?.command }
        }
      } else if (!direct || item.id !== request.call_id) return false
      const effect =
        item.type === 'CommandExecution'
          ? commandResult(request, item, cwd, nested)
          : fileResult(patch, item, cwd)
      if (!effect) return false
      if (item.type === 'FileChange') paths.push(effect.args.file_path)
      events.push({
        type: 'tool',
        seq,
        callSeq,
        callId: item.id,
        ...effect,
        ...(nested
          ? {
              nested: true,
              literal:
                item.type === 'CommandExecution' &&
                literalInvocation(request.input, effect.args, pending.metadata),
            }
          : {}),
      })
      if (direct) pending = null
      else pending.observed = true
      return true
    },
    output(event, seq) {
      // An echo can contradict an earlier observation but cannot prove success.
      if (calls.get(event.call_id) !== event.type) return false
      if (pending) {
        if (pending.direct || pending.request.call_id !== event.call_id) return false
        // Multiple commands in one cell lack distinct starts. Once the
        // cell has closed, later independent incidents are still usable.
        if (pending.mixed) {
          events.length = pending.start
          events.push({ type: 'other', seq, barrier: true })
        } else if (pending.nested && !pending.observed) events.push({ type: 'other', seq })
        pending = null
      }
      calls.set(event.call_id, null)
      return true
    },
  }
}

function inRoot(event, input) {
  const { session_id, turn_id } = input
  const attribution = event.turn_attribution
  return (
    [
      event.turn_id,
      event.root_turn_id,
      attribution?.turn_id,
      attribution?.root_turn_id,
      event.internal_chat_message_metadata_passthrough?.turn_id,
    ].every((id) => id === undefined || id === turn_id) &&
    [event.thread_id, event.session_id].every((id) => id === undefined || id === session_id) &&
    event.parent_turn_id == null &&
    attribution?.parent_turn_id == null &&
    attribution?.initiating_agent_path == null
  )
}

function textOf(content, type) {
  if (
    !Array.isArray(content) ||
    !content.every((p) => p?.type === type && typeof p.text === 'string')
  )
    return null
  return content.map((p) => p.text).join('\n')
}

function developerMessage(event, seq) {
  const details = event.internal_chat_message_metadata_passthrough
  const hook = event.content.every((_, i) => {
    const source = details?.content_item_metadata?.[i]?.provenance
    return (
      details?.content_item_kinds?.[i] === 'hooks.additional_context' &&
      source?.type === 'harness' &&
      source.hook === true
    )
  })
  return {
    type: 'developer',
    seq,
    text: textOf(event.content, 'input_text'),
    ...(hook ? { hook: true } : {}),
  }
}

async function inspectTurn(input, { meta, body, start, offset, unchanged, fileId }) {
  const cwd = resolve(input.cwd)
  if (
    meta.thread_source !== 'user' ||
    !local(meta.cwd, cwd) ||
    meta.forked_from_id != null ||
    meta.parent_thread_id != null ||
    (meta.session_id !== undefined && meta.session_id !== input.session_id)
  )
    return null
  const events = []
  const calls = toolCalls(cwd, events, input)
  let root = null
  let prior = null
  let context = false
  let prompt = null
  let user = null
  let assistant = null
  let completed = false
  let deliveredAt = null
  while (offset < body.length) {
    const end = body.indexOf(10, offset)
    if (end < 0) return null
    const seq = start + offset
    const { type, payload: event, metadata } = JSON.parse(body.toString('utf8', offset, end))
    offset = end + 1
    if (!nonempty(type) || !event || typeof event !== 'object' || type === 'session_meta')
      return null
    if (type === 'event_msg' && event.type === 'task_started') {
      if (root !== null || prior !== null || !nonempty(event.turn_id)) return null
      if (event.turn_id === input.turn_id) root = seq
      else prior = event.turn_id
    }
    if (root === null) {
      if (
        type === 'event_msg' &&
        ['turn_aborted', 'task_complete'].includes(event.type) &&
        event.turn_id === prior
      )
        prior = null
      continue
    }
    if (completed || !inRoot(event, input)) return null
    if (type === 'turn_context') {
      if (context || event.turn_id !== input.turn_id || !local(event.cwd, cwd)) return null
      context = true
    } else if (type === 'event_msg') {
      if (event.type === 'item_completed') {
        const item = event.item
        if (event.turn_id !== input.turn_id || !nonempty(item?.type)) return null
        if (item.type === 'UserMessage') {
          if (!context || user !== null) return null
          user = textOf(item.content, 'text')
          if (!nonempty(user) || (prompt !== null && prompt !== user)) return null
        } else if (item.type === 'CommandExecution' || item.type === 'FileChange') {
          if (!calls.finish(item, seq)) return null
        } else if (!['AgentMessage', 'Reasoning'].includes(item.type))
          events.push({ type: 'other', seq })
      } else if (event.type === 'task_complete') {
        if (
          event.turn_id !== input.turn_id ||
          event.error != null ||
          (event.status !== undefined && event.status !== 'completed') ||
          (event.last_agent_message != null && event.last_agent_message !== assistant?.text)
        )
          return null
        completed = true
      } else if (event.type === 'user_message') {
        if (!user || event.message !== user) return null
      } else if (!['task_started', 'thread_settings_applied', 'token_count'].includes(event.type))
        return null
    } else if (type === 'response_item') {
      // Astra declares its tool catalogue as a separate developer item
      // before the user request. It carries no operation or result.
      if (
        !user &&
        event.type === 'additional_tools' &&
        event.role === 'developer' &&
        Array.isArray(event.tools)
      )
        continue
      if (event.type === 'function_call' || event.type === 'custom_tool_call') {
        const sampled = metadata?.sampled_through_sequence
        if (
          !user ||
          (deliveredAt != null &&
            (!Number.isSafeInteger(sampled) ||
              sampled < deliveredAt ||
              (metadata?.history_sequence !== undefined &&
                (!Number.isSafeInteger(metadata.history_sequence) ||
                  metadata.history_sequence <= sampled)))) ||
          !calls.begin(event, seq, metadata)
        )
          return null
        assistant = null
      } else if (
        event.type === 'function_call_output' ||
        event.type === 'custom_tool_call_output'
      ) {
        if (!calls.output(event, seq)) return null
      } else if (event.type === 'message') {
        if (!user) {
          // Setup includes role=user environment text before the turn context.
          // A later user copy may corroborate, but never replace UserMessage.
          if (context && event.role === 'user') {
            if (prompt !== null) return null
            prompt = textOf(event.content, 'input_text')
            if (!nonempty(prompt)) return null
          }
          continue
        }
        if (event.role === 'developer') {
          const message = developerMessage(event, seq)
          if (!nonempty(message.text)) return null
          if (message.hook && metadata?.history_sequence !== undefined) {
            const sequence = metadata.history_sequence
            if (
              !Number.isSafeInteger(sequence) ||
              sequence < 0 ||
              (deliveredAt != null && sequence <= deliveredAt)
            )
              return null
            deliveredAt = sequence
            events.push({ ...message, ordered: true })
          } else events.push(message)
        } else if (event.role === 'assistant') {
          if (event.phase === 'commentary') continue
          const text = textOf(event.content, 'output_text')
          if (!nonempty(text)) return null
          assistant = { type: 'assistant', seq, text }
        } else return null
      } else if (event.type !== 'reasoning') events.push({ type: 'other', seq })
    } else if (!['token_usage_record', 'world_state'].includes(type)) return null
  }
  if (!user || !events.length || calls.unresolved(completed)) return null
  if (assistant && assistant.seq < events.at(-1).seq) return null
  unchanged = await watchFiles(cwd, calls.paths, unchanged)
  if (!unchanged || !(await unchanged())) return null
  if (assistant) events.push(assistant)
  // A later reader must be able to prove that the original failure prefix
  // survived unmodified, even if an edit kept byte offsets unchanged.
  const prefix = (seq) => {
    const end = body.indexOf(10, seq - start)
    if (!Number.isSafeInteger(seq) || seq < root || end < 0) return null
    return createHash('sha256')
      .update(JSON.stringify([fileId, root, meta.id]))
      .update(body.subarray(root - start, end + 1))
      .digest('hex')
  }
  return { user, seq: root, events, completed, unchanged, prefix }
}

/** Read one current root from the bounded rollout, failing closed on protocol drift. */
export async function readToolTurn(input) {
  try {
    if (
      !nonempty(input?.turn_id) ||
      !nonempty(input.session_id) ||
      !nonempty(input.cwd) ||
      !isAbsolute(input.cwd)
    )
      return null
    return await readRollout(input, (snapshot) => inspectTurn(input, snapshot), true)
  } catch {
    return null
  }
}
