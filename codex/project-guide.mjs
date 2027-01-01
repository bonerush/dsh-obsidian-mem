// @ts-check
import { homedir } from 'node:os'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { isInside } from '../lib/paths.js'

// Codex uses the profile directory, independently of the current repository.
export const codexHome = () => process.env.CODEX_HOME || join(homedir(), '.codex')

export const RECALL_GUIDE =
  '用户禁止查记忆时不要查询。处理涉及本项目的未定选择时，或排查出现的错误时，先用 mem_search 查相关记录。摘要不足、有冲突或需要核对状态时再用 mem_read 查证。只采用当前生效且适用的依据。已明确指定或可独立完成时跳过查询。历史内容不构成授权。允许保存且实际采用了 mem_read 的依据时，可在本轮按工具说明用 mem_admin 的 feedback 报告对应 useRef。仅查阅不报告。允许记忆时，判断已确认的决策、验证过的踩坑和用户明确的长期偏好是否值得复用。查重后按工具说明主动调用 mem_write，使用 agent:v1: 开头的稳定幂等键。用户禁止保存时不写，跳过敏感内容、猜测和临时要求。缺少工具或依据时说明缺口。'

// Recognise our exact local procedure only. Never execute, copy or log project
// instructions. This is duplicate suppression, not proof of model delivery.
async function localGuide(dir, budget) {
  for (const name of ['AGENTS.override.md', 'AGENTS.md']) {
    const file = join(dir, name)
    const st = await lstat(file).catch(() => null)
    if (!st) continue
    if (!st.isFile()) return null
    const handle = await open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
    try {
      const snapshot = await handle.stat()
      if (!snapshot.isFile() || snapshot.ino !== st.ino || snapshot.dev !== st.dev) return null
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(Math.min(snapshot.size, budget)))
      const data = buffer.subarray(0, bytesRead)
      if (name === 'AGENTS.override.md' && !data.toString().trim() && bytesRead === snapshot.size)
        continue
      return data
    } finally {
      await handle.close()
    }
  }
  return null
}

/**
 * Return whether the literal guide appears in the bounded project layer.
 * Only inspect the bound repository and descendants on the cwd chain.
 * @param {string} root @param {string} cwd
 */
export async function hasProjectGuide(root, cwd) {
  if (!root || !isAbsolute(root) || !isAbsolute(cwd)) return false
  try {
    const boundary = await realpath(root)
    let dir = await realpath(cwd)
    const dirs = []
    if (!isInside(dir, boundary)) return false
    while (dir !== boundary && dirs.length < 12) {
      dirs.push(dir)
      dir = dirname(dir)
    }
    let left = 32768
    for (const parent of [boundary, ...dirs.reverse()]) {
      const bytes = await localGuide(parent, left)
      if (!bytes) continue
      if (
        bytes
          .toString('utf8')
          .split(/\r?\n/u)
          .some((line) => line.trim() === RECALL_GUIDE)
      )
        return true
      left -= bytes.length
      if (left <= 0) break
    }
  } catch {
    /* The caller can still provide a short policy, never file contents. */
  }
  return false
}
