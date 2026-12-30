import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const inputs = [
  'build.mjs',
  'BLOOD.LICENSE',
  'LUCIDE.LICENSE',
  '../../lib/blood.LICENSE',
  'icons.json',
  'client.mjs',
  'demo.mjs',
  'graph.mjs',
  'notes.mjs',
  'index.html',
  'style.css',
  'controls/view.blood',
  'controls/frame.blood',
  'controls/package.blood',
  'controls/package.lock',
]
/** Compare source inputs and the generated asset without a compiler or a network request. */
export function viewReceipt(archive) {
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
  const sources = inputs.map((name) => [
    name,
    hash(readFileSync(new URL(name, import.meta.url), 'utf8').replaceAll('\r\n', '\n')),
  ])
  return { sources: hash(JSON.stringify(sources)), archive: hash(archive) }
}
