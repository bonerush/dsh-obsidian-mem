#!/usr/bin/env node
// @ts-check
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { readMemoryPolicy, updateMemoryPolicy } from './context-policy.js'

const help = `Usage
  dsh-obsidian-mem-context --vault <absolute-path> <action>

Actions
  status                            Read settings without creating state
  enable                            Enable unified memory for an existing vault
  enable-history --confirm-history  Allow cross-project references in this vault
  disable-history                   Stop new cross-project references
  enable-capture                    Allow eligible new workspaces to be captured
  disable-capture                   Withdraw this additional capture permission
  exclude <project-uuid>            Block incoming and outgoing history references
  include <project-uuid>            Remove this project from the exclusion list
  disable                           Clear all three switches and keep exclusions
  recover                           Revoke history and capture after a writer crash

Run enable first. History and capture are separate and default to off.
Confirmation covers existing and future gotchas and accepted decisions for
this user, settings store and vault, across workspaces. Project rules, progress,
raw logs, inbox entries and excluded material stay out of automatic references.
References may be sent to the current model with the conversation. Turning
history off cannot recall earlier messages. History never enables capture or
remote indexing. Capture still requires a trusted host and its capture settings.
Settings are stored locally under the DSH data root. Vault files are unchanged.
Disable or downgrade restores legacy access, including direct reads of private
notes. Use disable-history alone to stop references and keep access limits.
While an update is locked, reads are blocked. Recovery requires a recorded
owner that has exited and a valid policy. It keeps the current mode and exclusions.
`

function usage() {
  process.stderr.write(help)
  return 2
}

/** Run the trusted local settings command and return its exit status. */
export async function main(argv = process.argv.slice(2)) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    process.stdout.write(help)
    return 0
  }
  const [flag, vaultRoot, action, arg] = argv
  if (flag !== '--vault' || !vaultRoot || !action || argv.length > 4) return usage()
  const options = { vaultRoot, action }
  if (action === 'enable-history') {
    if (arg !== '--confirm-history') return usage()
    options.confirmHistory = true
  } else if (action === 'exclude' || action === 'include') {
    if (!arg) return usage()
    options.projectId = arg
  } else if (arg !== undefined) return usage()

  try {
    const policy =
      action === 'status'
        ? await readMemoryPolicy({ vaultRoot })
        : await updateMemoryPolicy(options)
    process.stdout.write(JSON.stringify(policy) + '\n')
    return 0
  } catch (error) {
    const code = error?.code ?? 'policy-unavailable'
    process.stderr.write(code + '\n')
    if (code === 'policy-arguments') return usage()
    if (code === 'policy-vault-required')
      process.stderr.write('Choose an existing vault directory. It may be empty.\n')
    if (code === 'policy-enable-first')
      process.stderr.write('Run enable for this vault before granting additional permissions.\n')
    if (code === 'policy-locked' || code === 'policy-lock-timeout')
      process.stderr.write(
        'Wait for the writer to finish. After a crash, run recover for this vault.\n',
      )
    if (code === 'policy-lock-active')
      process.stderr.write('The owner may still be running. Leave its lock in place.\n')
    if (code === 'policy-lock-unverified')
      process.stderr.write(
        'Cannot verify the owner of sharing.json.lock. An empty legacy lock has no owner record. Stop all clients using this vault and verify that no writers remain before manual recovery.\n',
      )
    if (code === 'policy-recovery-missing')
      process.stderr.write(
        'No saved policy is available. Keep sharing.json.lock in place until all clients have stopped and the local settings have been checked.\n',
      )
    return 1
  }
}

let isEntry = false
try {
  isEntry = realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
} catch {
  // Imports from a host or from tests have no command-line side effects.
}
if (isEntry) process.exitCode = await main()
