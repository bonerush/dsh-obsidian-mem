import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function libraryDigest(checkout) {
  const dir = join(checkout, 'lib')
  const files = (await readdir(dir)).filter((name) => name.endsWith('.js')).sort()
  const manifest = createHash('sha256')
  for (const file of files) {
    const digest = sha256(await readFile(join(dir, file)))
    manifest.update(file + ' ' + digest + '\n')
  }
  return manifest.digest('hex')
}

/** Snapshot the evaluator and each arm in CLI order before any measured query. */
export async function benchmarkIdentity(evaluator, checkouts) {
  const evaluatorSha256 = sha256(await readFile(new URL(evaluator)))
  const armLibSha256 = await Promise.all(checkouts.map(libraryDigest))
  return { node: process.version, evaluatorSha256, armLibSha256 }
}

/** Early Node 24 lacks import.meta.main. Eval can put a runner's path in argv[1]. */
export function isBenchmarkMain(meta) {
  if (meta.main !== undefined) return meta.main
  const entry = process.argv[1]
  if (!entry || !isAbsolute(entry)) return false
  if (process.execArgv.some((arg) => /^(?:-e|-p|-pe|--eval|--print|--test)(?:=|$)/u.test(arg)))
    return false
  try {
    return meta.filename === entry || meta.filename === realpathSync(entry)
  } catch {
    return false
  }
}
