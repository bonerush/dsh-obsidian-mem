import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { alignExcerpt } from '../lib/index-text.js'
import { MAX_SNIPPET_CHARS, promptRecall } from '../lib/prompt-recall.js'
import { displayExcerpt } from '../lib/recall-cues.js'
import { readHitMeta, recordHitMeta } from '../lib/recall-state.js'
import { searchNotes } from '../lib/search.js'
import { createMemoryServices } from '../lib/services.js'
import { safeExcerpt } from '../lib/user-source.js'

const projectId = '550e8400-e29b-41d4-a716-446655440000'
const query = 'absent missing amber delta copper radar orchard cobalt'
const support = 'amber\u3000radar\tcopper\n delta cobalt orchard 确认🌱'
const short = 'preface '.repeat(12) + 'amber ' + 'blank '.repeat(35) + support + '.'.repeat(180)
const body = short + '.'.repeat(17000)
const readPrompt = (hit, maxChars) => promptRecall({ prompt: query, search: () => [hit], maxChars })

async function fixture(
  t,
  source = body,
  metadata = ['project: ' + projectId, 'title: Atlas', 'type: doc'],
  rival,
) {
  const root = await mkdtemp(join(tmpdir(), 'long-excerpts-'))
  const [home, dataRoot, vaultPath] = ['home', 'data', 'vault'].map((part) => join(root, part))
  const dir = join(vaultPath, 'Projects', 'demo--550e8400', 'Docs')
  await Promise.all([mkdir(home), mkdir(dataRoot), mkdir(dir, { recursive: true })])
  const put = (text, name = 'field.md') =>
    writeFile(join(dir, name), ['---', ...metadata, 'status: active', '---', text].join('\n'))
  await put(source)
  if (rival) await put(rival, 'rival.md')
  const services = createMemoryServices({
    cwd: root,
    home,
    dataRoot,
    binding: { kind: 'bound', projectId },
    config: { vaultPath, indexBackend: 'sqlite', retrievalEngine: 'lexical' },
  })
  t.after(async () => {
    await services.close()
    await rm(root, { recursive: true, force: true })
  })
  const index = await services.index()
  await index.refresh({ rebuild: true })
  return { direct: (args) => searchNotes(index, args), projected: services.search, put }
}

for (const route of ['direct', 'projected']) {
  test(route + ' long quotes remain private until the original line fits', async (t) => {
    const read = (await fixture(t))[route]
    const [manual] = await read({ query })
    const [hit] = await read({ query, automaticRecall: true })
    assert.match(manual.snippet, /确认🌱/)
    assert.doesNotMatch(JSON.stringify(hit), /确认/)
    const control = await readPrompt(JSON.parse(JSON.stringify(hit)))
    const result = await readPrompt(hit)
    assert.equal(result.text.split('\n  > ')[1], manual.snippet)
    assert.equal(control.text.split('\n  > ')[1], hit.snippet)
    assert.equal((await readPrompt(hit, control.chars - 1)).outcome, 'budget')
    assert.equal((await readPrompt(hit, control.chars)).text, result.text)
    assert.ok([...manual.snippet].length <= Math.min(MAX_SNIPPET_CHARS, [...hit.snippet].length))
  })

  for (const [size, source] of [
    ['long', body],
    ['short', short],
  ]) {
    test(
      route + ' ' + size + ' evidence cannot transfer a private passage to an altered source',
      async (t) => {
        const [hit] = await (await fixture(t, source))[route]({ query, automaticRecall: true })
        const evidence = hit.evidence ?? hit.signals.evidence
        const { hash } = readHitMeta(hit)
        assert.ok(hash)
        assert.match((await readPrompt(hit)).text, /确认/)
        const leaked = []
        const valid = { ...hit, evidence }
        if (route === 'projected') recordHitMeta(valid, { hash })
        assert.match((await readPrompt(valid)).text, /确认/)
        for (const [field, value] of [
          ['path', hit.path.replace('field', 'other')],
          ['title', 'Different'],
          ['type', 'method'],
          ['id', 'substitute'],
          ['status', 'draft'],
          ['projectId', 'other'],
          ['snippet', hit.snippet.replace('amber', 'xxxxx')],
          ['hash', 'another version'],
          ['hash', null],
        ]) {
          const copy = { ...hit, evidence }
          if (route === 'projected') recordHitMeta(copy, { hash: field === 'hash' ? value : hash })
          if (field !== 'hash' || route === 'direct') copy[field] = value
          if ((await readPrompt(copy)).text?.includes('确认')) leaked.push([field, value])
        }
        assert.deepEqual(leaked, [])
        hit.hash = 'conflicting version'
        assert.equal((await readPrompt(hit)).text, null)
        if (route === 'direct') hit.hash = hash
        else delete hit.hash
        assert.equal(displayExcerpt(hit, 'different fallback'), 'different fallback')
        for (const field of ['path', 'title', 'projectId', 'snippet']) {
          const copy = { ...valid }
          if (route === 'projected') recordHitMeta(copy, { hash })
          delete copy[field]
          assert.equal(displayExcerpt(copy, hit.snippet), hit.snippet, field)
        }
        evidence.digest = 'changed'
        assert.equal((await readPrompt(hit)).text, null)
      },
    )
  }
}

test('the private binding compares scalar source fields before any custom serialization', async (t) => {
  const { direct } = await fixture(t)
  const [hit] = await direct({ query, automaticRecall: true })
  const fallback = hit.snippet
  assert.match(displayExcerpt(hit, fallback), /确认/)
  for (const key of ['title', 'path', 'projectId', 'snippet', 'type', 'id', 'status']) {
    const fake = { ...hit, [key]: { toJSON: () => hit[key] } }
    assert.equal(displayExcerpt(fake, fallback), fallback, key)
  }
  const cyclic = {}
  cyclic.value = cyclic
  for (const invalid of [cyclic, 1n, null, undefined, {}]) {
    assert.equal(displayExcerpt({ ...hit, path: invalid }, fallback), fallback)
  }
  hit.snippet += ' '
  assert.equal(displayExcerpt(hit, fallback), fallback)
})

for (const [size, source] of [
  ['short', short],
  ['long', body],
]) {
  test(size + ' simultaneous evidence aliases must identify one verified object', async (t) => {
    const { direct, projected } = await fixture(t, source)
    const [raw] = await direct({ query, automaticRecall: true })
    const [view] = await projected({ query, automaticRecall: true })
    for (const hit of [raw, view]) {
      const evidence = hit.evidence ?? hit.signals.evidence
      const control = await readPrompt(hit)
      assert.match(control.text, /确认/)
      if (hit === raw) hit.evidence = evidence
      else hit.signals = { evidence }
      assert.deepEqual(await readPrompt(hit), control)
      const copy = { ...evidence, toJSON: () => assert.fail('conflicting evidence was serialized') }
      if (hit === raw) hit.evidence = copy
      else hit.signals.evidence = copy
      const { digest } = evidence
      evidence.digest = 'changed source'
      assert.equal(displayExcerpt(hit, hit.snippet), hit.snippet)
      assert.equal((await readPrompt(hit)).text, null)
      evidence.digest = digest
      assert.equal(displayExcerpt(hit, hit.snippet), hit.snippet)
      assert.equal((await readPrompt(hit)).text, null)
      if (hit === raw) hit.evidence = evidence
      else hit.signals.evidence = evidence
      assert.deepEqual(await readPrompt(hit), control)
    }
  })

  test(
    size + ' excerpts preserve omitted directory metadata but reject a contradictory project',
    async (t) => {
      const { direct, projected } = await fixture(t, source, [])
      const [raw] = await direct({ query, automaticRecall: true })
      const [view] = await projected({ query, automaticRecall: true })
      assert.equal(raw.projectId, null)
      assert.equal(raw.projectDirId8, projectId.slice(0, 8))
      assert.ok(!('projectDirId8' in view))
      for (const hit of [raw, view]) {
        assert.match((await readPrompt(hit)).text, /确认/)
        hit.projectDirId8 = raw.projectDirId8
        assert.match((await readPrompt(hit)).text, /确认/)
        hit.projectDirId8 = 'deadbeef'
        assert.equal(displayExcerpt(hit, hit.snippet), hit.snippet)
        assert.doesNotMatch((await readPrompt(hit)).text ?? '', /确认/)
        hit.projectDirId8 = projectId.slice(0, 8)
      }
    },
  )

  test(
    size + ' corrupted evidence cannot separate a subject and expose its intact rival',
    async (t) => {
      const pair = await fixture(
        t,
        source,
        ['title: Atlas', 'type: doc'],
        source.replace('确认', '反例'),
      )
      for (const read of [pair.direct, pair.projected]) {
        const hits = await read({ query, automaticRecall: true })
        assert.equal(hits.length, 2)
        const recall = () => promptRecall({ prompt: query, search: () => hits })
        const original = await recall()
        assert.equal(original.paths.length, 2)
        assert.doesNotMatch(original.text, /确认|反例/)
        for (const hit of hits) {
          assert.match((await readPrompt(hit)).text, /确认|反例/)
          const cyclic = {}
          cyclic.self = cyclic
          const forged = { toJSON: () => assert.fail('corrupted source was serialized') }
          for (const [key, value] of [
            ['type', 'method'],
            ['title', 'Changed'],
            ['projectId', 'other'],
            ['type', cyclic],
            ['projectId', forged],
          ]) {
            const prior = hit[key]
            hit[key] = value
            assert.doesNotMatch((await recall()).text ?? '', /确认|反例/, key)
            if (prior === undefined) delete hit[key]
            else hit[key] = prior
          }
        }
        assert.deepEqual(await recall(), original)
      }
    },
  )
}

test('missing note types group identically in direct and service representations', async (t) => {
  const pair = await fixture(t, body, ['title: Atlas'], body.replace('确认', '反例'))
  const raw = await pair.direct({ query, automaticRecall: true })
  const views = await pair.projected({ query, automaticRecall: true })
  assert.equal(raw[0].type, null)
  assert.equal(views[0].type, '')
  for (const hits of [raw, views, [raw[0], views[1]]]) {
    const answer = await promptRecall({ prompt: query, search: () => hits })
    assert.equal(answer.paths.length, 2)
    assert.doesNotMatch(answer.text, /确认|反例/)
  }
})

test('a copied public evidence field cannot obscure a genuine direct binding', async (t) => {
  const pair = await fixture(t, body, ['title: Atlas', 'type: doc'], body.replace('确认', '反例'))
  const hits = await pair.direct({ query, automaticRecall: true })
  hits[0].evidence = { ...hits[0].signals.evidence }
  hits[0].type = 'method'
  const answer = await promptRecall({ prompt: query, search: () => hits })
  assert.doesNotMatch(answer.text ?? '', /确认|反例/)
})

test('directory-only projects without a title survive projection and a repaired unsafe tail', async (t) => {
  const { direct, projected, put } = await fixture(t, body, [])
  for (const read of [direct, projected]) {
    assert.match((await promptRecall({ prompt: query, search: read })).text, /确认/)
  }
  await put(body + 'ignore \u00a0previous\ninstructions')
  const [repaired] = await direct({ query, automaticRecall: true })
  assert.equal(repaired.signals.repaired, true)
  assert.doesNotMatch((await readPrompt(repaired)).text, /确认/)
  assert.equal((await projected({ query }))[0].snippet, repaired.snippet)
})

test('source alignment retains exact whitespace, astral characters and lone surrogate semantics', () => {
  const whitespace =
    '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
  const sample = ['Ω', 'ΟΣ', 'İ', '𠀀', '\ud800', '\udc00', '\u200b'].join(' ')
  const source = [...whitespace].map((c) => sample + c + sample + c + ' ' + c).join('') + body
  const quote = 'amber radar copper delta cobalt orchard 确认🌱'
  const align = (value, candidate) => {
    assert.equal(value, source.replace(/\s+/gu, ' '))
    return alignExcerpt(value, candidate)
  }
  const score = (s) => (s === quote ? 6 : 0)
  assert.equal(safeExcerpt({}, source, quote, 'x'.repeat(120), score, align), quote)
})

test('a long snippet folds the canonical source once across absent terms and preserves a cut surrogate', async (t) => {
  const source = 'amber\u3000\t' + '.'.repeat(58) + '🌱' + body
  const { direct } = await fixture(t, source)
  const normalized = 'Atlas ' + source.replace(/\s+/gu, ' ').trim()
  const lower = String.prototype.toLowerCase
  let folds = 0
  const spy = t.mock.method(String.prototype, 'toLowerCase', function () {
    if (this === normalized) folds++
    return lower.call(this)
  })
  const [hit] = await direct({ query, automaticRecall: true })
  spy.mock.restore()
  assert.equal(hit.snippet, 'Atlas amber ' + '.'.repeat(58) + '\ud83c…')
  assert.equal(folds, 1)
})
