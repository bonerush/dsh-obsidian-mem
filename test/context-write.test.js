import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { resolveMemoryContext } from '../lib/context-identity.js'
import { bindingForContext, ensureContextTarget } from '../lib/context-write.js'
import { runGit } from '../lib/git.js'
import { archivePathFor, hotPathFor, hotStatus, updateHot } from '../lib/hot.js'
import {
  appendLog,
  applyCandidate,
  createMemoryWithId,
  promoteNote,
  readNoteById,
  writeMemory,
} from '../lib/memory.js'
import { appendGeneratedLine } from '../lib/routing.js'
import { hasTransactionEvidence } from '../lib/transaction.js'
import {
  findReceipt,
  listPendingIndexNotifications,
  markIndexNotified,
  newTransactionId,
  parseNote,
  recoverTransactions,
  runTransaction,
} from '../lib/vault.js'
import { createDirectoryLink, skipWithoutDirectorySymlink } from './platform-capabilities.js'

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'context-write-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  return { home, dataRoot: join(home, 'private'), vaultRoot: join(home, 'vault') }
}

const doc = { type: 'doc', title: '同名标题', body: 'the evidence' }

async function prepareProject(t) {
  const options = await fixture(t)
  const root = join(options.home, 'repo')
  await mkdir(join(root, 'api'), { recursive: true })
  await mkdir(join(root, 'web'))
  await runGit(root, ['init', '-q'])
  const context = await resolveMemoryContext({ ...options, cwd: root, forWrite: true })
  assert.equal(context.kind, 'project')
  return { ...options, root, context }
}

test('an interrupted same-key creation replies with the committed note ID on the first retry', async (t) => {
  const options = await prepareProject(t)
  const binding = options.context.binding
  const request = { ...doc, idempotencyKey: 'unstored' }
  await assert.rejects(writeMemory(binding, request, { ...options, failAfter: 'receipt-store' }), {
    code: 'injected-failure',
  })
  const retry = await writeMemory(binding, request, options)
  const actual = parseNote(await readFile(join(options.vaultRoot, retry.path)))
  assert.equal(retry.id, actual.data.id)
  assert.equal((await writeMemory(binding, request, options)).id, actual.data.id)
})

test('a root and sibling scopes share one project directory but cannot mutate each other by ID', async (t) => {
  const options = await prepareProject(t)
  const { context, root, vaultRoot } = options
  const [api, web] = await Promise.all(
    ['api', 'web'].map(async (dir) => {
      const area = await resolveMemoryContext({ ...options, cwd: join(root, dir), forWrite: true })
      return bindingForContext(area)
    }),
  )
  const binding = bindingForContext(context)
  const record = { ...doc, idempotencyKey: 'one-session' }
  const a = await writeMemory(
    api,
    { ...record, memoryScope: 'project', memoryShare: 'private' },
    options,
  )
  const b = await writeMemory(web, record, options)
  const c = await writeMemory(binding, record, options)
  assert.equal(new Set([a.path, b.path, c.path]).size, 3)
  for (const [target, result, scope, share] of [
    [api, a, 'project', 'private'],
    [web, b, 'here', 'auto'],
    [binding, c, 'here', 'auto'],
  ]) {
    assert.ok(result.path.startsWith(binding.relativeDir + '/Docs/'))
    const { frontmatter: fm } = await readNoteById(target, result.id, options)
    assert.equal(fm.project, binding.projectId)
    assert.equal(fm.mem_area, target.areaId)
    assert.equal(fm.mem_scope, scope)
    assert.equal(fm.mem_share, share)
  }
  const source = await readFile(join(vaultRoot, a.path))
  for (const other of [web, binding]) {
    await assert.rejects(readNoteById(other, a.id, options), { code: 'note-not-found' })
    for (const field of ['id', 'supersedes', 'contestedWith']) {
      await assert.rejects(writeMemory(other, { ...doc, [field]: a.id }, options), {
        code: 'note-not-found',
      })
    }
  }
  assert.deepEqual(await readFile(join(vaultRoot, a.path)), source)
  assert.equal(existsSync(join(root, '.obsidian-mem')), false)
  assert.equal((await readdir(join(vaultRoot, 'Projects'))).length, 1)
})

test('a project directory never lists private titles, including when an existing note becomes private', async (t) => {
  const options = await prepareProject(t)
  const binding = bindingForContext(options.context)
  const moc = join(options.vaultRoot, binding.relativeDir, 'Docs/index.md')
  const privateNote = await writeMemory(
    binding,
    {
      ...doc,
      title: 'private from birth',
      memoryShare: 'private',
    },
    options,
  )
  assert.doesNotMatch(await readFile(moc, 'utf8'), /private from birth/)
  const regular = await writeMemory(binding, { ...doc, title: 'private later' }, options)
  const keep = await writeMemory(binding, { ...doc, title: 'keep this row' }, options)
  assert.match(await readFile(moc, 'utf8'), /private later/)
  await writeMemory(binding, { id: regular.id, title: 'renamed' }, options)
  await writeMemory(binding, { id: regular.id, memoryShare: 'private' }, options)
  const hidden = await readFile(moc, 'utf8')
  assert.doesNotMatch(hidden, /private later|renamed/)
  assert.match(hidden, /keep this row/)
  assert.equal((await readNoteById(binding, regular.id, options)).frontmatter.mem_share, 'private')
  await writeMemory(binding, { id: regular.id, memoryShare: 'auto' }, options)
  assert.match(await readFile(moc, 'utf8'), /renamed/)
  const managed = await readFile(moc, 'utf8')
  const manual = managed + '\n## 手工保留\n[[keep this row#details]]\n'
  await writeFile(moc, manual)
  await assert.rejects(writeMemory(binding, { id: keep.id, memoryShare: 'private' }, options), {
    code: 'generated-block-conflict',
  })
  assert.equal(await readFile(moc, 'utf8'), manual)
  const modified = managed.replace('keep this row', 'manual change')
  await writeFile(moc, modified)
  await assert.rejects(writeMemory(binding, { id: keep.id, memoryShare: 'private' }, options), {
    code: 'generated-block-conflict',
  })
  assert.equal((await readNoteById(binding, keep.id, options)).frontmatter.mem_share, 'auto')
  assert.equal(await readFile(moc, 'utf8'), modified)
  assert.equal(
    (await readNoteById(binding, privateNote.id, options)).frontmatter.mem_share,
    'private',
  )
})

test('a generated hub from another project cannot accept navigation links', async (t) => {
  const options = await prepareProject(t)
  const binding = bindingForContext(options.context)
  const docs = join(options.vaultRoot, binding.relativeDir, 'Docs')
  const moc = join(docs, 'index.md')
  const changed = (await readFile(moc, 'utf8')).replace(binding.projectId, randomUUID())
  await writeFile(moc, changed)
  await assert.rejects(writeMemory(binding, doc, options), { code: 'context-mismatch' })
  assert.deepEqual(await readdir(docs), ['index.md'])
  assert.equal(await readFile(moc, 'utf8'), changed)
})

test('a contested link still protects the other title after status and body edits', async (t) => {
  const options = await prepareProject(t)
  const binding = bindingForContext(options.context)
  const first = await writeMemory(binding, { ...doc, title: 'original view' }, options)
  const second = await writeMemory(
    binding,
    {
      ...doc,
      title: 'second view',
      contestedWith: first.id,
    },
    options,
  )
  await writeMemory(binding, { id: second.id, status: 'active', body: 'new evidence' }, options)
  assert.match((await readNoteById(binding, first.id, options)).body, /second view/)
  await assert.rejects(writeMemory(binding, { id: second.id, memoryShare: 'private' }, options), {
    code: 'private-link',
  })
  assert.equal((await readNoteById(binding, second.id, options)).frontmatter.mem_share, 'auto')
  await writeMemory(binding, { id: first.id, status: 'active' }, options)
  await assert.rejects(writeMemory(binding, { id: first.id, memoryShare: 'private' }, options), {
    code: 'private-link',
  })
})

test('multiline titles cannot leave private fragments in public navigation', async (t) => {
  const options = await prepareProject(t)
  const binding = bindingForContext(options.context)
  const moc = join(options.vaultRoot, binding.relativeDir, 'Docs/index.md')
  const title = 'line1\nsecret-navigation'
  const entry = await writeMemory(binding, { ...doc, title }, options)
  const keep = await writeMemory(binding, { ...doc, title: 'keep' }, options)
  await writeMemory(binding, { id: entry.id, memoryShare: 'private' }, options)
  assert.doesNotMatch(await readFile(moc, 'utf8'), /line1|secret-navigation/)
  assert.match(await readFile(moc, 'utf8'), /keep/)
  assert.equal((await readNoteById(binding, entry.id, options)).frontmatter.title, title)
  await writeMemory(binding, { id: entry.id, memoryShare: 'auto' }, options)
  await writeMemory(binding, { id: entry.id, memoryShare: 'private' }, options)
  assert.doesNotMatch(await readFile(moc, 'utf8'), /secret-navigation/)
  assert.equal((await readNoteById(binding, keep.id, options)).frontmatter.mem_share, 'auto')
})

test('an old multiline navigation row is never removed partially', async (t) => {
  const options = await prepareProject(t)
  const binding = bindingForContext(options.context)
  const moc = join(options.vaultRoot, binding.relativeDir, 'Docs/index.md')
  const original = await readFile(moc, 'utf8')
  const item = await writeMemory(binding, { ...doc, title: 'legacy' }, options)
  const legacy = appendGeneratedLine(
    original,
    '- [[' + item.path.slice(0, -3) + '|old\nprivate-tail]]',
  )
  await writeFile(moc, legacy)
  await assert.rejects(writeMemory(binding, { id: item.id, memoryShare: 'private' }, options), {
    code: 'generated-block-conflict',
  })
  assert.equal(await readFile(moc, 'utf8'), legacy)
  assert.equal((await readNoteById(binding, item.id, options)).frontmatter.mem_share, 'auto')
})

test('an old multiline alias cannot disguise a private fragment as a second complete link', async (t) => {
  const options = await prepareProject(t)
  const binding = bindingForContext(options.context)
  const hub = join(options.vaultRoot, binding.relativeDir, 'Docs/index.md')
  const empty = await readFile(hub, 'utf8')
  const title = 'old]]\n- [[private-tail'
  const item = await writeMemory(options.context.binding, { ...doc, title }, options)
  const file = join(options.vaultRoot, item.path)
  const note = await readFile(file)
  // Older versions interpolated the raw title before hashing the generated region.
  const legacy = appendGeneratedLine(empty, '- [[' + item.path.slice(0, -3) + '|' + title + ']]')
  await writeFile(hub, legacy)
  await assert.rejects(writeMemory(binding, { id: item.id, memoryShare: 'private' }, options), {
    code: 'generated-block-conflict',
  })
  assert.deepEqual(await readFile(file), note)
  assert.equal(await readFile(hub, 'utf8'), legacy)
  // A later rename can erase the original title from the note, so the
  // generated region must also stand on its own as a list of complete rows.
  await writeMemory(options.context.binding, { id: item.id, title: 'later rename' }, options)
  const renamed = await readFile(file)
  await assert.rejects(writeMemory(binding, { id: item.id, memoryShare: 'private' }, options), {
    code: 'generated-block-conflict',
  })
  assert.deepEqual(await readFile(file), renamed)
  assert.equal(await readFile(hub, 'utf8'), legacy)
})

test('a valid historical navigation alias may contain pipes, brackets and a renamed title', async (t) => {
  const options = await prepareProject(t)
  const binding = bindingForContext(options.context)
  const original = options.context.binding
  const hub = join(options.vaultRoot, binding.relativeDir, 'Docs/index.md')
  const keep = await writeMemory(original, { ...doc, title: '记录 [A] | B (v1.2)' }, options)
  const hide = await writeMemory(original, { ...doc, title: '曾用名 | [旧标题]' }, options)
  await writeMemory(original, { id: hide.id, title: '新标题' }, options)
  await writeMemory(binding, { id: hide.id, memoryShare: 'private' }, options)
  const after = await readFile(hub, 'utf8')
  assert.ok(after.includes('- [[' + keep.path.slice(0, -3) + '|记录 [A] | B (v1.2)]]'))
  assert.doesNotMatch(after, /曾用名|旧标题|新标题/)
  assert.equal((await readNoteById(binding, hide.id, options)).frontmatter.mem_share, 'private')
})

test('a raw historical title can also imitate the path and alias of another navigation row', async (t) => {
  const options = await prepareProject(t)
  const binding = bindingForContext(options.context)
  const hub = join(options.vaultRoot, binding.relativeDir, 'Docs/index.md')
  const empty = await readFile(hub, 'utf8')
  const title = 'old]]\n- [[' + binding.relativeDir + '/Docs/other|private-tail'
  const item = await writeMemory(options.context.binding, { ...doc, title }, options)
  const file = join(options.vaultRoot, item.path)
  const note = await readFile(file)
  const legacy = appendGeneratedLine(empty, '- [[' + item.path.slice(0, -3) + '|' + title + ']]')
  await writeFile(hub, legacy)
  await assert.rejects(
    writeMemory(
      binding,
      {
        id: item.id,
        title: 'renamed and hidden',
        memoryShare: 'private',
      },
      options,
    ),
    { code: 'generated-block-conflict' },
  )
  assert.deepEqual(await readFile(file), note)
  assert.equal(await readFile(hub, 'utf8'), legacy)
  await writeMemory(binding, { id: item.id, title: 'renamed first' }, options)
  const renamed = await readFile(file)
  await assert.rejects(writeMemory(binding, { id: item.id, memoryShare: 'private' }, options), {
    code: 'generated-block-conflict',
  })
  assert.deepEqual(await readFile(file), renamed)
  assert.equal(await readFile(hub, 'utf8'), legacy)
})

test('a forged navigation alias with an existing destination cannot survive a prior rename', async (t) => {
  const options = await prepareProject(t)
  const binding = bindingForContext(options.context)
  const hub = join(options.vaultRoot, binding.relativeDir, 'Docs/index.md')
  const empty = await readFile(hub, 'utf8')
  const other = await writeMemory(options.context.binding, { ...doc, title: 'other' }, options)
  const title = 'old]]\n- [[' + other.path.slice(0, -3) + '|private-tail'
  const item = await writeMemory(options.context.binding, { ...doc, title }, options)
  const legacy = appendGeneratedLine(empty, '- [[' + item.path.slice(0, -3) + '|' + title + ']]')
  await writeFile(hub, legacy)
  await writeMemory(binding, { id: item.id, title: 'renamed first' }, options)
  const file = join(options.vaultRoot, item.path)
  const note = await readFile(file)
  await assert.rejects(writeMemory(binding, { id: item.id, memoryShare: 'private' }, options), {
    code: 'generated-block-conflict',
  })
  assert.deepEqual(await readFile(file), note)
  assert.equal(await readFile(hub, 'utf8'), legacy)
})

test('an intact following navigation row keeps its full title while the prior renamed note is hidden', async (t) => {
  const options = await prepareProject(t)
  const binding = bindingForContext(options.context)
  const hub = join(options.vaultRoot, binding.relativeDir, 'Docs/index.md')
  const item = await writeMemory(options.context.binding, { ...doc, title: 'hidden' }, options)
  const title = '记录 [A] | B (v1.2)'
  const other = await writeMemory(options.context.binding, { ...doc, title }, options)
  const peer = await targetFor(options, join(options.root, 'web'))
  const unrelated = await writeMemory(peer, { ...doc, title: 'peer auto' }, options)
  await writeMemory(binding, { id: item.id, title: 'renamed first' }, options)
  await writeMemory(binding, { id: item.id, memoryShare: 'private' }, options)
  const result = await readFile(hub, 'utf8')
  assert.ok(result.includes('- [[' + other.path.slice(0, -3) + '|' + title + ']]'))
  assert.ok(result.includes(unrelated.path.slice(0, -3) + '|peer auto]]'))
  assert.doesNotMatch(result, /hidden|renamed first/)
})

test('an adjacent link with a matching title must still belong to the project navigation', async (t) => {
  const options = await prepareProject(t)
  const original = options.context.binding
  const binding = bindingForContext(options.context)
  const hub = join(options.vaultRoot, binding.relativeDir, 'Docs/index.md')
  const item = await writeMemory(original, { ...doc, title: 'hidden' }, options)
  const other = await writeMemory(original, { ...doc, title: 'same label' }, options)
  const note = join(options.vaultRoot, item.path)
  const source = join(options.vaultRoot, other.path)
  const [before, beforeHub, text] = await Promise.all([
    readFile(note),
    readFile(hub),
    readFile(source, 'utf8'),
  ])
  for (const altered of [
    text.replace(binding.projectId, randomUUID()),
    text.replace('title: "same label"', 'title: "renamed independently"'),
    text.replace('---\n', '---\nmem_share: private\n'),
    text.replace('---\n', '---\nmem_area: broken\nmem_scope: here\nmem_share: auto\n'),
    text.replace('type: "doc"', 'type: "decision"'),
    text.replace('id: "doc-', 'id: "con-'),
  ]) {
    await writeFile(source, altered)
    await assert.rejects(writeMemory(binding, { id: item.id, memoryShare: 'private' }, options), {
      code: 'generated-block-conflict',
    })
    assert.deepEqual(await readFile(note), before)
    assert.deepEqual(await readFile(hub), beforeHub)
    assert.equal(await readFile(source, 'utf8'), altered)
  }
})

test('a sibling-owned navigation file cannot be modified by another area of the same project', async (t) => {
  const options = await prepareProject(t)
  const api = await targetFor(options, join(options.root, 'api'))
  const web = await targetFor(options, join(options.root, 'web'))
  const docs = join(options.vaultRoot, api.relativeDir, 'Docs')
  const moc = join(docs, 'index.md')
  const changed = (await readFile(moc, 'utf8')).replace(
    '---\n',
    '---\nmem_area: "' + web.areaId + '"\nmem_scope: here\nmem_share: private\n',
  )
  await writeFile(moc, changed)
  await assert.rejects(writeMemory(api, doc, options), { code: 'context-mismatch' })
  assert.equal(await readFile(moc, 'utf8'), changed)
  assert.deepEqual(await readdir(docs), ['index.md'])
})

test('concurrent areas cannot publish multiple notes with one preassigned ID', async (t) => {
  const options = await prepareProject(t)
  const targets = await Promise.all(
    ['api', 'web'].map((dir) => targetFor(options, join(options.root, dir))),
  )
  const preassignedId = 'doc-' + randomUUID()
  const save = (binding, index) =>
    createMemoryWithId(
      binding,
      {
        ...doc,
        preassignedId,
        title: 'title-' + index,
        idempotencyKey: 'key-' + index,
      },
      options,
    )
  const results = await Promise.allSettled(targets.map(save))
  const winner = results.findIndex((result) => result.status === 'fulfilled')
  assert.notEqual(winner, -1)
  assert.equal(results[1 - winner].reason?.code, 'id-taken')
  const actual = await readNoteById(targets[winner], preassignedId, options)
  assert.equal(actual.frontmatter.title, 'title-' + winner)
  assert.equal(
    (await save(targets[winner], winner)).receipt.txId,
    results[winner].value.receipt.txId,
  )
  await assert.rejects(readNoteById(targets[1 - winner], preassignedId, options), {
    code: 'note-not-found',
  })
})

test('a preassigned ID in frontmatter stays reserved when the existing body exceeds the lookup budget', async (t) => {
  const options = await prepareProject(t)
  const binding = bindingForContext(options.context)
  const first = await writeMemory(
    binding,
    { ...doc, title: 'large', body: 'x'.repeat(1_048_580) },
    options,
  )
  await assert.rejects(
    createMemoryWithId(
      binding,
      {
        ...doc,
        title: 'duplicate',
        preassignedId: first.id,
        idempotencyKey: 'different',
      },
      options,
    ),
    { code: 'id-taken' },
  )
})

test('an unrelated large file does not prevent hiding a note, but an incoming link in it does', async (t) => {
  const options = await prepareProject(t)
  const binding = bindingForContext(options.context)
  const first = await writeMemory(binding, { ...doc, title: 'change share' }, options)
  const file = join(options.vaultRoot, binding.relativeDir, 'Docs/large.md')
  const text = 'x'.repeat(17 * 65_536 - 1)
  await writeFile(file, text)
  await writeMemory(binding, { id: first.id, memoryShare: 'private' }, options)
  await writeMemory(binding, { id: first.id, memoryShare: 'auto' }, options)
  await writeFile(file, text + '[[' + first.path.slice(0, -3) + '|related]]')
  await assert.rejects(writeMemory(binding, { id: first.id, memoryShare: 'private' }, options), {
    code: 'private-link',
  })
})

test('an old root note stays unscoped and root-owned until the user chooses sharing explicitly', async (t) => {
  const options = await prepareProject(t)
  const old = options.context.binding
  const item = await writeMemory(old, { ...doc, idempotencyKey: 'legacy' }, options)
  const root = await targetFor(options, options.root)
  const child = await targetFor(options, join(options.root, 'api'))
  const replay = await writeMemory(root, { ...doc, idempotencyKey: 'legacy' }, options)
  assert.equal(replay.id, item.id)
  assert.equal(replay.receipt.txId, item.receipt.txId)
  await assert.rejects(writeMemory(child, { id: item.id, status: 'archived' }, options), {
    code: 'note-not-found',
  })
  await writeMemory(root, { id: item.id, body: 'root change' }, options)
  const { frontmatter } = await readNoteById(root, item.id, options)
  assert.equal(frontmatter.mem_area, undefined)
  assert.equal(frontmatter.mem_share, undefined)
  assert.equal(frontmatter.mem_scope, undefined)
})

test('a deleted project hub between scan and commit makes a legacy-readable binding unwritable', async (t) => {
  const options = await prepareProject(t)
  const binding = await targetFor(options, options.root)
  const item = await writeMemory(binding, doc, options)
  const file = join(options.vaultRoot, item.path)
  const original = await readFile(file)
  const afterScan = () => rm(join(options.vaultRoot, binding.relativeDir, 'index.md'))
  await assert.rejects(
    writeMemory(binding, { id: item.id, body: 'forged' }, { ...options, afterScan }),
    { code: 'context-changed' },
  )
  assert.deepEqual(await readFile(file), original)
})

test('lifecycle links cannot disclose private titles through an automatically shared note', async (t) => {
  const options = await prepareProject(t)
  const binding = bindingForContext(options.context)
  const a = await writeMemory(binding, { ...doc, memoryShare: 'private' }, options)
  const b = await writeMemory(binding, { ...doc, title: 'ordinary' }, options)
  for (const link of ['supersedes', 'contestedWith']) {
    await assert.rejects(writeMemory(binding, { ...doc, [link]: a.id }, options), {
      code: 'private-link',
    })
    await assert.rejects(
      writeMemory(binding, { ...doc, memoryShare: 'private', [link]: b.id }, options),
      { code: 'private-link' },
    )
  }
  const replacement = await writeMemory(
    binding,
    {
      ...doc,
      memoryShare: 'private',
      supersedes: a.id,
    },
    options,
  )
  assert.equal(
    (await readNoteById(binding, a.id, options)).frontmatter.superseded_by,
    replacement.id,
  )
  assert.equal((await readNoteById(binding, b.id, options)).body, doc.body + '\n')
  await assert.rejects(writeMemory(binding, { id: replacement.id, memoryShare: 'auto' }, options), {
    code: 'private-link',
  })
})

test('a copied ID never picks a write winner from the directory enumeration order', async (t) => {
  const options = await prepareProject(t)
  const binding = bindingForContext(options.context)
  const created = await writeMemory(binding, doc, options)
  const path = join(options.vaultRoot, created.path)
  const other = join(options.vaultRoot, binding.relativeDir, 'Docs/copy.md')
  const original = await readFile(path)
  await writeFile(other, original)
  await assert.rejects(writeMemory(binding, { id: created.id, body: 'unsafe' }, options), {
    code: 'ambiguous-id',
  })
  assert.deepEqual(await readFile(path), original)
  assert.deepEqual(await readFile(other), original)
})

test('the physical area of a daily note must agree with its metadata on an ID lookup', async (t) => {
  const options = await fixture(t)
  const cwd = join(options.home, 'personal')
  await mkdir(cwd)
  const binding = await targetFor(options, cwd)
  const logged = await appendLog(binding, { text: 'today', session: 'one' }, options)
  const file = join(options.vaultRoot, logged.paths[0])
  const original = await readFile(file)
  const { id } = parseNote(original).data
  const folder = join(options.vaultRoot, 'Library/Daily', randomUUID())
  await mkdir(folder)
  const moved = join(folder, 'copied.md')
  await rename(file, moved)
  await assert.rejects(writeMemory(binding, { id, body: 'unsafe' }, options), {
    code: 'note-not-found',
  })
  assert.deepEqual(await readFile(moved), original)
})

test('only a deliberate promotion from a non-private source in the same area creates a method', async (t) => {
  const options = await fixture(t)
  const { home, vaultRoot } = options
  const first = join(home, 'first')
  const second = join(home, 'second')
  await mkdir(first)
  await mkdir(second)
  const a = await targetFor(options, first)
  const b = await targetFor(options, second)
  const source = await writeMemory(a, doc, options)
  const secret = await writeMemory(a, { ...doc, title: 'secret', memoryShare: 'private' }, options)
  await assert.rejects(writeMemory(a, { ...doc, type: 'method' }, options), {
    code: 'promotion-required',
  })
  await assert.rejects(promoteNote(b, { path: source.path }, options), { code: 'context-mismatch' })
  await assert.rejects(promoteNote(a, { path: secret.path }, options), { code: 'private-source' })
  assert.equal(existsSync(join(vaultRoot, 'Methods')), false)
  const promoted = await promoteNote(a, { path: source.path }, options)
  assert.ok(promoted.path.startsWith('Methods/'))
  const method = parseNote(await readFile(join(vaultRoot, promoted.path)))
  assert.equal(method.data.type, 'method')
  assert.equal(method.data.project, null)
  assert.ok(method.body.includes(source.path.slice(0, -3)))
  assert.equal((await readNoteById(a, source.id, options)).body, doc.body + '\n')
})

async function targetFor(options, cwd) {
  const locate = (forWrite) => resolveMemoryContext({ ...options, cwd, forWrite })
  const context = await locate(true)
  const binding = bindingForContext(context, () => locate(false))
  await ensureContextTarget(binding, options)
  return binding
}

test('personal notes route by ID and create only the requested directories without a project', async (t) => {
  const options = await fixture(t)
  const { home, vaultRoot } = options
  const cwd = join(home, 'personal')
  await mkdir(cwd)
  const binding = await targetFor(options, cwd)
  assert.equal(binding.kind, 'library')
  assert.equal(binding.projectId, null)
  const request = {
    ...doc,
    idempotencyKey: 'first',
    memoryScope: 'subtree',
    memoryShare: 'private',
  }
  const [a, retry] = await Promise.all([
    writeMemory(binding, request, options),
    writeMemory(binding, request, options),
  ])
  assert.deepEqual([a.id, a.path, a.receipt.txId], [retry.id, retry.path, retry.receipt.txId])
  const b = await writeMemory(binding, { ...doc, type: 'decision' }, options)
  assert.equal(a.path, 'Library/Notes/' + a.id + '.md')
  assert.equal(b.path, 'Library/Notes/' + b.id + '.md')
  const aNote = await readNoteById(binding, a.id, options)
  assert.equal(aNote.frontmatter.title, doc.title)
  assert.equal(aNote.frontmatter.project, null)
  assert.equal(aNote.frontmatter.mem_area, binding.areaId)
  assert.equal(aNote.frontmatter.mem_scope, 'subtree')
  assert.equal(aNote.frontmatter.mem_share, 'private')
  assert.deepEqual(aNote.frontmatter.tags, ['dsh-mem/doc'])
  assert.deepEqual(await readdir(join(vaultRoot, 'Library')), ['Notes'])
  assert.equal((await readdir(join(vaultRoot, 'Library/Notes'))).length, 2)
  const pending = await applyCandidate(
    binding,
    { sessionId: 's' },
    {
      ...doc,
      preassignedId: 'doc-' + randomUUID(),
      inbox: true,
      idempotencyKey: 'candidate',
    },
    options,
  )
  assert.equal(pending.path, 'Library/Inbox/' + pending.id + '.md')
  assert.deepEqual(await readdir(join(vaultRoot, 'Library/Inbox')), [pending.id + '.md'])
  assert.equal(existsSync(join(vaultRoot, 'Projects')), false)
  assert.equal(existsSync(join(vaultRoot, '_meta/registry.md')), false)
  assert.deepEqual(await readdir(cwd), [])
})

test('a personally scoped update preserves hand edits, provenance and private sharing', async (t) => {
  const options = await fixture(t)
  const cwd = join(options.home, 'work')
  await mkdir(cwd)
  const binding = await targetFor(options, cwd)
  for (const extra of [
    { memoryScope: 'project' },
    { memoryScope: 'all' },
    { memoryScope: null },
    { memoryShare: 'yes' },
    { memoryShare: 0 },
  ]) {
    await assert.rejects(writeMemory(binding, { ...doc, ...extra }, options), RangeError)
  }
  assert.equal(existsSync(join(options.vaultRoot, 'Library')), false)
  const a = await writeMemory(
    binding,
    {
      ...doc,
      memoryShare: 'private',
      mem_area: randomUUID(),
      mem_scope: 'subtree',
      mem_share: 'auto',
    },
    options,
  )
  const path = join(options.vaultRoot, a.path)
  const original = (await readFile(path, 'utf8')).replace('---\n', '---\ncustom: true # keep\n')
  await writeFile(path, original)
  await writeMemory(binding, { id: a.id, status: 'archived' }, options)
  const result = await readNoteById(binding, a.id, options)
  assert.equal(result.frontmatter.status, 'archived')
  assert.equal(result.frontmatter.mem_scope, 'here')
  assert.equal(result.frontmatter.mem_share, 'private')
  assert.equal(result.body, doc.body + '\n')
  assert.match(await readFile(path, 'utf8'), /custom: true # keep/)
  await writeMemory(binding, { id: a.id, memoryScope: 'subtree' }, options)
  assert.equal((await readNoteById(binding, a.id, options)).frontmatter.mem_scope, 'subtree')
  const wrongProject = original.replace('project: null', 'project: "' + randomUUID() + '"')
  await writeFile(path, wrongProject)
  await assert.rejects(writeMemory(binding, { id: a.id, body: 'replace' }, options), {
    code: 'note-not-found',
  })
  assert.equal(await readFile(path, 'utf8'), wrongProject)
})

test('scope fields have a property preflight before the first personal write', async (t) => {
  const options = await fixture(t)
  const cwd = join(options.home, 'work')
  await mkdir(cwd)
  await mkdir(options.vaultRoot)
  await writeFile(join(options.vaultRoot, 'existing.md'), '---\nmem_area: [old]\n---\n')
  await assert.rejects(targetFor(options, cwd), { code: 'property-type-conflict' })
  assert.deepEqual(await readdir(options.vaultRoot), ['existing.md'])
})

test('changing the directory object between planning and commit stops publication', async (t) => {
  const options = await fixture(t)
  const cwd = join(options.home, 'work')
  await mkdir(cwd)
  const binding = await targetFor(options, cwd)
  const request = { ...doc, idempotencyKey: 'replay' }
  const initial = await writeMemory(binding, request, options)
  const path = join(options.vaultRoot, initial.path)
  const before = await readFile(path)
  const afterScan = async () => {
    await rename(cwd, join(options.home, 'moved'))
    await mkdir(cwd)
  }
  await assert.rejects(
    writeMemory(
      binding,
      { id: initial.id, body: 'rewritten' },
      {
        ...options,
        afterScan,
      },
    ),
    { code: 'context-changed' },
  )
  assert.deepEqual(await readFile(path), before)
  await assert.rejects(writeMemory(binding, request, options), { code: 'context-changed' })
})

test(
  'a scoped receipt lookup refuses a redirected vault root',
  { skip: skipWithoutDirectorySymlink() },
  async (t) => {
    const options = await fixture(t)
    const cwd = join(options.home, 'personal')
    const elsewhere = join(options.home, 'elsewhere')
    await mkdir(cwd)
    const binding = await targetFor(options, cwd)
    await rename(options.vaultRoot, elsewhere)
    await createDirectoryLink(elsewhere, options.vaultRoot)
    await assert.rejects(findReceipt(binding, 'any', options), { code: 'context-changed' })
  },
)

test('a rejected first hot write leaves no area skeleton or hot file', async (t) => {
  const options = await fixture(t)
  const cwd = join(options.home, 'personal')
  await mkdir(cwd)
  const binding = await targetFor(options, cwd)
  await assert.rejects(
    updateHot(
      binding,
      { section: '进行中', text: 'too big' },
      {
        ...options,
        capacityChars: 64,
      },
    ),
    { code: 'hot-over-capacity' },
  )
  assert.equal(existsSync(join(options.vaultRoot, 'Library')), false)
})

test(
  'a symlink between two area receipt directories cannot publish under a borrowed identity',
  { skip: skipWithoutDirectorySymlink() },
  async (t) => {
    const options = await fixture(t)
    const { vaultRoot, dataRoot, home } = options
    await mkdir(join(home, 'one'))
    await mkdir(join(home, 'two'))
    const a = await targetFor(options, join(home, 'one'))
    const b = await targetFor(options, join(home, 'two'))
    const request = { session: 's', text: 'first state', idempotencyKey: 'same' }
    const first = await appendLog(a, request, options)
    const base = join(
      dataRoot,
      'receipts',
      createHash('sha256').update(vaultRoot).digest('hex'),
      'library',
    )
    await createDirectoryLink(join(base, a.areaId), join(base, b.areaId))
    await assert.rejects(appendLog(b, request, options), { code: 'receipt-unreadable' })
    await assert.rejects(writeMemory(b, doc, options), { code: 'receipt-unreadable' })
    assert.equal(existsSync(join(vaultRoot, 'Library/Notes')), false)
    assert.equal((await findReceipt(a, 'same', options)).txId, first.txId)
    assert.equal((await readdir(join(base, a.areaId))).length, 1)
  },
)

test('a repository root keeps legacy hot and Daily destinations, while siblings use their own', async (t) => {
  const options = await prepareProject(t)
  options.now = new Date(2026, 11, 29, 12)
  const { vaultRoot, root, context } = options
  const old = context.binding
  await appendLog(old, { session: 'old', text: 'root history' }, options)
  const relative = old.relativeDir
  for (const [dir, label] of [
    ['', 'root'],
    ['api', 'alpha'],
    ['web', 'bravo'],
  ]) {
    const target = await targetFor(options, join(root, dir))
    const suffix = dir ? '/' + target.areaId : ''
    const daily = relative + '/Daily' + suffix + '/2026-12-29.md'
    const hot = relative + '/_meta/' + (dir ? 'areas' + suffix + '/' : '') + 'hot.md'
    const log = { session: 's', seq: 1, text: label + ' daily', idempotencyKey: 'today' }
    const entry = { section: '进行中', text: label + ' state', idempotencyKey: 'now' }
    const savedLog = await appendLog(target, log, options)
    const savedHot = await updateHot(target, entry, options)
    assert.equal(savedLog.paths[0], daily)
    assert.equal(savedHot.paths[0], hot)
    assert.equal((await appendLog(target, log, options)).txId, savedLog.txId)
    assert.equal((await updateHot(target, entry, options)).txId, savedHot.txId)
    const logNote = parseNote(await readFile(join(vaultRoot, daily)))
    const hotNote = parseNote(await readFile(join(vaultRoot, hot)))
    assert.ok(logNote.body.includes(log.text))
    assert.ok(hotNote.body.includes(entry.text))
    assert.equal(logNote.body.includes('root history'), !dir)
    for (const note of [logNote, hotNote]) {
      assert.equal(note.data.project, old.projectId)
      assert.equal(note.data.mem_area, dir ? target.areaId : undefined)
      assert.equal(note.body.match(/root |alpha |bravo /g).length, dir || note === hotNote ? 1 : 2)
    }
  }
})

test('personal hot, archive and Daily writes stay within a single area and reject substituted containers', async (t) => {
  const options = await fixture(t)
  options.now = new Date(2026, 11, 29, 12)
  const { home, vaultRoot } = options
  const cwd = join(home, 'personal')
  await mkdir(cwd)
  const binding = await targetFor(options, cwd)
  const { areaId } = binding
  const prefix = 'Library/_meta/areas/' + areaId
  const hot = prefix + '/hot.md'
  const archive = prefix + '/hot-archive.md'
  const day = 'Library/Daily/' + areaId + '/2026-12-29.md'
  assert.equal((await hotStatus(binding, options)).missing, true)
  assert.equal(existsSync(join(vaultRoot, 'Library')), false)
  await updateHot(binding, { section: '已完成', text: 'finished ' + 'a'.repeat(450) }, options)
  assert.deepEqual(await readdir(join(vaultRoot, 'Library')), ['_meta'])
  assert.equal(hotPathFor(binding), hot)
  assert.equal(archivePathFor(binding), archive)
  const entry = { section: '进行中', text: 'next task' }
  await updateHot(binding, entry, { ...options, capacityChars: 1200, archiveRatio: 0.5 })
  const log = { session: 's', text: 'day log', seq: 1 }
  await appendLog(binding, log, options)
  for (const [path, type, text] of [
    [hot, 'hot', 'next task'],
    [archive, 'doc', 'finished'],
    [day, 'session-log', 'day log'],
  ]) {
    const note = parseNote(await readFile(join(vaultRoot, path)))
    assert.equal(note.data.type, type)
    assert.equal(note.data.mem_area, areaId)
    assert.equal(note.data.mem_scope, 'here')
    assert.equal(note.data.mem_share, 'auto')
    assert.equal(note.data.project, null)
    assert.deepEqual(note.data.tags, ['dsh-mem/' + type])
    assert.ok(note.body.includes(text))
  }
  for (const [path, operation] of [
    [hot, () => updateHot(binding, { ...entry, text: 'unsafe' }, options)],
    [day, () => appendLog(binding, { ...log, seq: 2 }, options)],
  ]) {
    const absolute = join(vaultRoot, path)
    const changed = (await readFile(absolute, 'utf8')).replace(areaId, randomUUID())
    await writeFile(absolute, changed)
    await assert.rejects(operation(), { code: 'context-mismatch' })
    assert.equal(await readFile(absolute, 'utf8'), changed)
  }
})

test('recovery by another project stores a committed receipt under the original identity', async (t) => {
  const options = await fixture(t)
  const { vaultRoot } = options
  await mkdir(join(vaultRoot, '_meta'), { recursive: true })
  const original = { kind: 'bound', vaultRoot, projectId: randomUUID() }
  const other = { kind: 'bound', vaultRoot, projectId: randomUUID() }
  const plan = {
    txId: newTransactionId(),
    idempotencyKey: 'same-key',
    creates: [{ path: 'new.md', contents: 'original' }],
    receipt: { action: 'write' },
  }
  await assert.rejects(runTransaction(original, plan, { ...options, failAfter: 'receipt-store' }), {
    code: 'injected-failure',
  })
  const report = await recoverTransactions(other, options)
  assert.deepEqual(report.committed, [plan.txId])
  assert.equal((await findReceipt(original, plan.idempotencyKey, options))?.txId, plan.txId)
  assert.equal(await findReceipt(other, plan.idempotencyKey, options), null)
  assert.equal((await runTransaction(original, plan, options)).txId, plan.txId)
})

test('an untrusted manifest cannot choose its own receipt directory', async (t) => {
  const { vaultRoot, dataRoot } = await fixture(t)
  const vaultHash = createHash('sha256').update(vaultRoot).digest('hex')
  const directory = join(dataRoot, 'transactions', vaultHash)
  await mkdir(directory, { recursive: true })
  await mkdir(vaultRoot)
  const target = { kind: 'bound', vaultRoot, projectId: randomUUID() }
  const txId = newTransactionId()
  for (const fields of [
    { projectId: '../escape' },
    { projectId: null },
    { projectId: target.projectId, areaId: '../escape' },
    { schema: 2, projectId: target.projectId },
    { schema: 1, projectId: target.projectId, areaId: randomUUID() },
  ]) {
    const manifest = { schema: 1, vaultHash, txId, ...fields, state: 'rolled-back' }
    await writeFile(join(directory, txId + '.json'), JSON.stringify(manifest))
    await assert.rejects(recoverTransactions(target, { dataRoot }), { code: 'manifest-corrupt' })
  }
})

test('a committed area receipt leaves the legacy recovery scan but keeps its index and replay guarantees', async (t) => {
  const options = await fixture(t)
  const { vaultRoot, dataRoot } = options
  await mkdir(join(vaultRoot, '_meta'), { recursive: true })
  const root = { kind: 'bound', projectId: randomUUID(), vaultRoot }
  const area = { ...root, areaId: randomUUID(), atRoot: false }
  const plan = {
    txId: newTransactionId(),
    idempotencyKey: 'durable',
    creates: [{ path: 'new.md', contents: 'evidence' }],
    receipt: { action: 'write' },
  }
  const directory = join(
    dataRoot,
    'transactions',
    createHash('sha256').update(vaultRoot).digest('hex'),
  )
  const legacy = async () => (await readdir(directory)).filter((name) => name.endsWith('.json'))
  const pending = async () =>
    (await listPendingIndexNotifications(root, options)).map((r) => r.txId)
  await runTransaction(area, plan, options)
  assert.deepEqual(await legacy(), [])
  assert.deepEqual(await pending(), [plan.txId])
  assert.equal((await runTransaction(area, plan, options)).txId, plan.txId)
  await assert.rejects(runTransaction(area, { ...plan, idempotencyKey: 'another' }, options), {
    code: 'txid-in-use',
  })
  // A crash between persisting the final JSON and renaming the index reminder
  // must be recoverable without applying or notifying twice.
  const [reminder] = await readdir(directory)
  await rename(join(directory, reminder), join(directory, plan.txId + '.json'))
  const report = await recoverTransactions(root, options)
  assert.deepEqual(report.committed, [plan.txId])
  assert.deepEqual(await legacy(), [])
  assert.deepEqual(await pending(), [plan.txId])
  assert.equal(await markIndexNotified(root, { ...options, txId: plan.txId }), true)
  assert.deepEqual(await pending(), [])
  assert.deepEqual(await readdir(directory), [])
  assert.equal((await runTransaction(area, plan, options)).txId, plan.txId)
  const rootPlan = {
    ...plan,
    txId: newTransactionId(),
    creates: [{ path: 'root.md', contents: 'old' }],
  }
  await runTransaction(root, rootPlan, options)
  assert.deepEqual(await legacy(), [rootPlan.txId + '.json'])
})

test('the legacy recovery scan must still see an interrupted area transaction until recovery', async (t) => {
  const options = await fixture(t)
  const { vaultRoot, dataRoot } = options
  await mkdir(join(vaultRoot, '_meta'), { recursive: true })
  const root = { kind: 'bound', projectId: randomUUID(), vaultRoot }
  const area = { kind: 'library', projectId: null, areaId: randomUUID(), vaultRoot }
  const dir = join(dataRoot, 'transactions', createHash('sha256').update(vaultRoot).digest('hex'))
  for (const failAfter of ['new-note', 'receipt-store', 'index-notify']) {
    const plan = {
      txId: newTransactionId(),
      idempotencyKey: failAfter,
      creates: [{ path: failAfter + '.md', contents: 'evidence' }],
      receipt: { action: 'write' },
    }
    await assert.rejects(runTransaction(area, plan, { ...options, failAfter }), {
      code: 'injected-failure',
    })
    const active = JSON.parse(await readFile(join(dir, plan.txId + '.json'), 'utf8'))
    assert.notEqual(active.schema, 1)
    const report = await recoverTransactions(root, options)
    assert.deepEqual(report.unresolved, [])
    assert.equal(
      (await readdir(dir)).some((name) => name.endsWith('.json')),
      false,
    )
    const stored = await findReceipt(area, failAfter, options)
    if (failAfter === 'new-note') {
      assert.equal(stored, null)
      assert.equal(existsSync(join(vaultRoot, plan.creates[0].path)), false)
    } else {
      assert.equal(stored.txId, plan.txId)
      assert.equal((await runTransaction(area, plan, options)).txId, plan.txId)
    }
  }
})

for (const kind of ['library', 'bound']) {
  test(
    kind + ' receipts and unfinished transactions belong to their area across recovery',
    async (t) => {
      const options = await fixture(t)
      const { vaultRoot, dataRoot } = options
      await mkdir(join(vaultRoot, '_meta'), { recursive: true })
      const projectId = kind === 'library' ? null : randomUUID()
      const target = { kind, projectId, vaultRoot, areaId: randomUUID(), atRoot: false }
      const sibling = { ...target, areaId: randomUUID() }
      const key = 'retry'
      const plan = {
        txId: newTransactionId(),
        idempotencyKey: key,
        creates: [{ path: 'committed.md', contents: 'stable' }],
        receipt: { action: 'write' },
      }
      await assert.rejects(
        runTransaction(target, plan, { ...options, failAfter: 'receipt-store' }),
        {
          code: 'injected-failure',
        },
      )
      assert.equal(await hasTransactionEvidence(sibling, key, options), false)
      assert.equal(await hasTransactionEvidence(target, key, options), true)
      const second = await runTransaction(
        sibling,
        { ...plan, txId: newTransactionId(), creates: [{ path: 'sibling.md', contents: 'other' }] },
        options,
      )
      assert.notEqual(second.txId, plan.txId)
      assert.equal((await findReceipt(target, key, options)).txId, plan.txId)
      assert.equal((await findReceipt(sibling, key, options)).txId, second.txId)
      assert.equal((await runTransaction(target, plan, options)).txId, plan.txId)
      const hash = (text) => createHash('sha256').update(text).digest('hex')
      const base = projectId === null ? 'library' : join(projectId, 'areas')
      const path = join(
        dataRoot,
        'receipts',
        hash(vaultRoot),
        base,
        target.areaId,
        hash(key) + '.json',
      )
      assert.equal(JSON.parse(await readFile(path, 'utf8')).txId, plan.txId)
      if (projectId !== null) {
        const root = { ...target, atRoot: true }
        assert.equal(await findReceipt(root, key, options), null)
        const third = await runTransaction(
          root,
          { ...plan, txId: newTransactionId(), creates: [{ path: 'root.md', contents: 'root' }] },
          options,
        )
        assert.equal((await findReceipt({ projectId, vaultRoot }, key, options)).txId, third.txId)
      }
    },
  )
}
