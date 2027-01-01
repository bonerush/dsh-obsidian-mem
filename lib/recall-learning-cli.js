// @ts-check
import { manageLearning } from './recall-learning.js'

const [action, vaultRoot, cwd = process.cwd(), ...extra] = process.argv.slice(2)
if (!['status', 'clear'].includes(action) || !vaultRoot || extra.length) {
  console.error(
    'Usage: node lib/recall-learning-cli.js status|clear <absolute-vault> [absolute-workspace]',
  )
  process.exitCode = 2
} else {
  const result = await manageLearning({ cwd, vaultRoot, clear: action === 'clear' })
  console.log(JSON.stringify(result))
  if ('cleared' in result && !result.cleared) process.exitCode = 1
}
