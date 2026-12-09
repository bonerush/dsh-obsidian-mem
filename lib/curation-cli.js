#!/usr/bin/env node
// @ts-check

import { isAbsolute } from 'node:path'
import { resolveDataRoot } from './paths.js'
import { readCurationProposal } from './curation-proposals.js'
import { renderCurationProposal, reviewCurationProposal } from './curation-review.js'
import { resolveBinding } from './vault.js'

const USAGE = `usage: dsh-obsidian-mem-review --vault <absolute-path> <proposal-id>

  Shows one parked curation proposal and asks for an exact confirmation:
    apply <proposal-id>   apply exactly this proposal
    reject <proposal-id>  mark it rejected, changing no note

  --vault  the absolute path of the Obsidian vault holding the project
  DSH_HOME chooses the private data root (default ~/.dsh)
`

/** @returns {Promise<string|null>} */
function askLine() {
  return new Promise((resolve) => {
    let buffer = ''
    const onData = (chunk) => {
      buffer += chunk.toString('utf8')
      if (!buffer.includes('\n')) return
      cleanup()
      resolve(buffer.slice(0, buffer.indexOf('\n')).replace(/\r$/u, ''))
    }
    const onEnd = () => {
      cleanup()
      resolve(null)
    }
    const cleanup = () => {
      process.stdin.off('data', onData)
      process.stdin.off('end', onEnd)
      process.stdin.pause()
    }
    process.stdin.setEncoding('utf8')
    process.stdin.resume()
    process.stdin.on('data', onData)
    process.stdin.on('end', onEnd)
  })
}

function parseArguments(argv) {
  const parsed = { help: false, vaultPath: null, proposalId: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') parsed.help = true
    else if (arg === '--vault') {
      const value = argv[++i]
      if (value === undefined || value.startsWith('--')) {
        throw new Error('usage: --vault needs an absolute path')
      }
      parsed.vaultPath = value
    } else if (arg.startsWith('--vault=')) parsed.vaultPath = arg.slice('--vault='.length)
    else if (arg.startsWith('-')) throw new Error(`usage: unknown option ${JSON.stringify(arg)}`)
    else if (parsed.proposalId === null) parsed.proposalId = arg
    else throw new Error('usage: one proposal id per run; a batch is never approved')
  }
  return parsed
}

function die(message, code = 1, showUsage = false) {
  process.stderr.write(`dsh-obsidian-mem-review: ${message}\n${showUsage ? USAGE : ''}`)
  return code
}

async function main(argv) {
  let parsed
  try {
    parsed = parseArguments(argv)
  } catch (error) {
    return die(error.message, 2, true)
  }
  if (parsed.help) {
    process.stdout.write(USAGE)
    return 0
  }
  if (parsed.vaultPath === null) return die('--vault is required', 2, true)
  if (parsed.proposalId === null) return die('a proposal id is required', 2, true)
  if (!isAbsolute(parsed.vaultPath)) {
    return die(
      `absolute-vault-path-required: ${JSON.stringify(parsed.vaultPath)} is not absolute`,
      2,
    )
  }
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    return die('interactive-tty-required: approval is typed at a terminal, never piped', 2)
  }
  const binding = await resolveBinding({
    cwd: process.cwd(),
    vaultRoot: parsed.vaultPath,
    mode: 'show',
  })
  if (binding.kind !== 'bound') return die(`project-not-bound: ${binding.reason ?? binding.kind}`)
  const dataRoot = resolveDataRoot(process.env.DSH_HOME)
  let proposal
  try {
    proposal = await readCurationProposal({
      dataRoot,
      projectId: binding.projectId,
      proposalId: parsed.proposalId,
    })
  } catch (error) {
    return die(`proposal-unreadable: ${error?.message ?? String(error)}`)
  }
  if (proposal === null) {
    return die(`proposal-missing: no proposal ${parsed.proposalId} exists for this project`)
  }
  process.stdout.write(
    `${await renderCurationProposal(proposal, { vaultRoot: binding.vaultRoot })}\n`,
  )
  const answer = await askLine()
  const wanted = [`apply ${parsed.proposalId}`, `reject ${parsed.proposalId}`]
  if (answer === null || !wanted.includes(answer)) {
    return die(
      `confirmation-mismatch: expected exactly ${wanted.map((v) => JSON.stringify(v)).join(' or ')}`,
    )
  }
  const decision = answer.startsWith('apply ') ? 'apply' : 'reject'
  const result = await reviewCurationProposal({
    dataRoot,
    proposalId: parsed.proposalId,
    decision,
    binding,
    recover: true,
  })
  if (result.status === 'refused') return die(`${result.code}: ${result.message}`)
  const where =
    result.status === 'applied'
      ? (result.receipt?.path ?? result.receipt?.receipt?.paths?.[0] ?? '(no path reported)')
      : 'no note changed'
  process.stdout.write(`${result.status}: ${parsed.proposalId} (${where})\n`)
  return 0
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    process.exitCode = die(`${error?.code ?? 'failed'}: ${error?.message ?? String(error)}`)
  })
