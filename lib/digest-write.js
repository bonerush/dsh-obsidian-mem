// Owned `_meta/digest.md` renderer and transactional publisher.
import { promises as fs } from 'node:fs'

import { parseNote } from './frontmatter.js'
import { assertPluginOwnedNote } from './memory.js'
import { localDate } from './note-health.js'
import { resolveVaultFile } from './paths.js'
import { noteIdFor, sha256Hex } from './routing.js'
import { newTransactionId, runTransaction } from './transaction.js'

/** Project-relative path of the generated digest note. */
export const DIGEST_NOTE_PATH = '_meta/digest.md'
/** Hard code-point ceiling for `_meta/digest.md`. */
export const DIGEST_NOTE_MAX_CHARS = 8000
const req = (ok, msg) => {
  if (!ok) throw new RangeError(msg)
}

/** Render one `collectDigest` result as the owned `_meta/digest.md` Markdown note. @param {object} digest @param {{project: object, id: string, created: string, now?: Date}} input @returns {string} */
export function renderDigestNote(digest, { project, id, created, now = new Date() }) {
  req(digest && typeof digest === 'object', 'renderDigestNote requires a digest object')
  req(
    project && typeof project === 'object' && typeof project.projectId === 'string',
    'renderDigestNote requires a bound project',
  )
  req(typeof id === 'string' && id !== '', 'renderDigestNote requires a note id')
  const updated = localDate(now),
    w = digest.window ?? {},
    notes = digest.notes ?? {},
    col = digest.collection ?? {}
  const toDay = String(w.to ?? updated).slice(0, 10),
    byType = Array.isArray(notes.byType) ? notes.byType : [],
    recent = Array.isArray(digest.recent) ? digest.recent : [],
    app = digest.appraisal,
    findings = Array.isArray(app?.findings) ? app.findings : []
  const text = [
    '---',
    `id: ${id}`,
    'type: doc',
    `title: ${JSON.stringify(`项目摘要 ${toDay}`)}`,
    'status: active',
    'trust: agent',
    'harness: dsh',
    `project: ${project.projectId}`,
    `created: ${created}`,
    `updated: ${updated}`,
    'generated_by: dsh-obsidian-mem',
    '---',
    '',
    `# 项目摘要（${w.days ?? 1} 天）`,
    '',
    `> 窗口 ${String(w.from ?? '').slice(0, 10)} → ${toDay}。`,
    `> 检查 ${col.inspected ?? 0} 条来源；生成于 ${String(digest.snapshot?.at ?? updated).slice(0, 10)}。`,
    '',
    '## 变化计数',
    '',
    `- 新建：${notes.created ?? 0}`,
    `- 更新：${notes.updated ?? 0}`,
    `- 取代（当前快照）：${notes.superseded ?? 0}`,
    '',
    '## 类型分布',
    '',
    ...(byType.length === 0
      ? ['- 本窗口没有新建或更新。']
      : byType.map((r) => `- ${r.type}：新建 ${r.created}，更新 ${r.updated}`)),
    '',
    '## 热层',
    '',
    ...(digest.hot == null
      ? ['- 热层不可用。']
      : [
          `- 使用 ${digest.hot.used} / ${digest.hot.capacity} 码点，触发线 ${digest.hot.trigger}。`,
          ...(Array.isArray(digest.hot.sections) ? digest.hot.sections : []).map(
            (s) =>
              `- ${s.name}：${s.entries} 条完整条目，${s.pointers} 条指针，可搬出 ${s.moveable}。`,
          ),
        ]),
    '',
    '## 队列',
    '',
    digest.queue == null
      ? '- 队列不可用。'
      : `- 排队 ${digest.queue.queued}，失败 ${digest.queue.failed}，延后 ${digest.queue.deferred}。`,
    '',
    '## 最近引用',
    '',
    ...(recent.length === 0
      ? ['- 没有可引用的最近条目。']
      : recent.map((r) => `- [[${r.path}|${r.title}]]（${r.updated ?? '无日期'}）`)),
    '',
    '## 待复核',
    '',
    ...(app == null
      ? ['- 鉴定不可用。']
      : findings.length === 0
        ? ['- 没有需要复核的条目。']
        : [
            ...findings.map(
              (f) => `- [${f.severity}] \`${f.code}\` ${f.title}（\`${f.path}\`）：${f.detail}`,
            ),
            ...(app.truncated === true ? ['- 扫描已截断，仅显示部分结果。'] : []),
          ]),
    ...(col.incomplete === true
      ? ['', `> 采集不完整：${Array.isArray(col.reasons) ? col.reasons.join('、') : '未知原因'}。`]
      : []),
    ...(col.truncated === true ? ['> 来源超过本次上限，计数仅覆盖已检查的来源。'] : []),
    '',
  ].join('\n')
  const chars = [...text].length
  if (chars > DIGEST_NOTE_MAX_CHARS) {
    throw Object.assign(
      new RangeError(
        `the rendered digest is ${chars} code points, over the ${DIGEST_NOTE_MAX_CHARS}-code-point note ceiling`,
      ),
      { code: 'digest-too-large' },
    )
  }
  return text
}

/** Create or update the project's plugin-owned `_meta/digest.md`. @param {object} binding @param {object} digest @param {{dataRoot: string, home?: string, now?: Date}} [options] @returns {Promise<{status: 'created'|'updated'|'unchanged', path: string, id: string, charCount: number, txId: string|null}>} */
export async function writeDigestNote(binding, digest, { dataRoot, home, now = new Date() } = {}) {
  req(
    binding && typeof binding === 'object' && binding.kind === 'bound',
    'writeDigestNote requires a bound project',
  )
  req(typeof dataRoot === 'string' && dataRoot !== '', 'writeDigestNote requires a dataRoot')
  const path = `${binding.relativeDir}/${DIGEST_NOTE_PATH}`
  const absolute = await resolveVaultFile(binding.vaultRoot, path)
  let before = null,
    id = null,
    created = localDate(now)
  try {
    before = await fs.readFile(absolute)
    const note = parseNote(before)
    assertPluginOwnedNote(note, path)
    id = note.data.id
    if (typeof note.data.created === 'string') created = note.data.created
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  id ??= noteIdFor('doc')
  const text = renderDigestNote(digest, { project: binding, id, created, now })
  const charCount = [...text].length,
    contents = Buffer.from(text)
  if (before !== null && before.equals(contents))
    return { status: 'unchanged', path, id, charCount, txId: null }
  const receipt = await runTransaction(
    binding,
    {
      txId: newTransactionId(),
      ...(before === null
        ? { creates: [{ path, contents }] }
        : { updates: [{ path, hash: sha256Hex(before), contents }] }),
      receipt: { action: 'digest-refresh' },
    },
    { dataRoot, home },
  )
  return {
    status: before === null ? 'created' : 'updated',
    path,
    id,
    charCount,
    txId: receipt.txId,
  }
}
