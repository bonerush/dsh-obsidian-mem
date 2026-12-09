// @ts-check

const MAX_PATH_CHARS = 200
const ENABLE_REASONS = Object.freeze(['no-pointer', 'cwd-missing', 'no-git-root'])
const POINTER_REASONS = Object.freeze([
  'pointer-corrupt',
  'pointer-unsupported-schema',
  'pointer-unreadable',
  'pointer-not-a-file',
  'pointer-oversize',
])

export const BIND_HINT_REASONS = Object.freeze([...ENABLE_REASONS, ...POINTER_REASONS])

/** @param {unknown} value @returns {string} */
function quotePath(value) {
  const text = typeof value === 'string' ? value : ''
  const cleaned = text
    // eslint-disable-next-line no-control-regex -- stripping the control characters that would break the one-line frame
    .replace(/[\u0000-\u001f\u007f`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned === '') return '(未记录)'
  const points = [...cleaned]
  return points.length <= MAX_PATH_CHARS
    ? cleaned
    : `${points.slice(0, MAX_PATH_CHARS - 1).join('')}…`
}

const NO_MEMORY_TAIL =
  '本次会话没有项目记忆可注入，mem_search 也无法解析到项目。这件事请如实告诉用户，不要假装有记忆。'

/** @param {object|null} resolution @returns {string|null} */
export function bindHintText(resolution) {
  if (resolution === null || typeof resolution !== 'object') return null
  const reason = typeof resolution.reason === 'string' ? resolution.reason : ''
  if (!BIND_HINT_REASONS.includes(reason)) return null
  if (reason === 'cwd-missing') {
    return (
      `obsidian-mem：本会话记录的目录 \`${quotePath(resolution.cwd)}\` 已不存在或不再是一个目录（导入的历史会话常带着旧机器、旧名字的路径）。` +
      `${NO_MEMORY_TAIL}\n` +
      '恢复方法：让用户在现在存在的那个项目目录里新开一个会话；不要尝试创建该目录，也不要改写任何指针。'
    )
  }
  if (reason === 'no-pointer') {
    return (
      `obsidian-mem：仓库 \`${quotePath(resolution.repoRoot ?? resolution.cwd)}\` 还没有记忆指针（.obsidian-mem），` +
      `${NO_MEMORY_TAIL}\n` +
      '把这个选择交给用户，按用户的选择行动，在用户表态前不要调用 bind、也不要写任何文件：\n' +
      '1. 现在启用：调用 mem_admin(action="bind", mode="local")，插件会创建指针并初始化 vault 骨架；\n' +
      '2. 暂不启用：什么都不写，本次会话按没有记忆继续（下次会话仍会再问一次）。'
    )
  }
  if (reason === 'no-git-root') {
    return (
      `obsidian-mem：\`${quotePath(resolution.cwd)}\` 不在 git 仓库里，因此默认不进入长期记忆，` +
      `${NO_MEMORY_TAIL}\n` +
      '问用户是否要为这个目录单独建一个项目（非 git 目录也支持），在用户表态前不要调用 bind：\n' +
      '1. 需要：调用 mem_admin(action="bind", mode="local")，指针会写在该目录自己身上；\n' +
      '2. 暂不启用：什么都不做，之后本次会话不再提这件事。'
    )
  }
  if (!POINTER_REASONS.includes(reason)) return null
  return (
    `obsidian-mem：仓库根目录的 .obsidian-mem 指针无法读取（${reason}），插件不会猜测、修复或覆盖它，` +
    `${NO_MEMORY_TAIL}\n` +
    '请让用户自行处理：检查该文件（必要时从 git 恢复），然后重开会话；不要在用户确认前删除或重写它。'
  )
}

/** @param {object|null} resolution @returns {string|null} */
export function bindHintCompactText(resolution) {
  if (resolution === null || typeof resolution !== 'object') return null
  const reason = typeof resolution.reason === 'string' ? resolution.reason : ''
  if (!BIND_HINT_REASONS.includes(reason)) return null
  if (reason === 'cwd-missing') {
    return 'obsidian-mem：本会话记录的目录已不存在，本次没有项目记忆。请告诉用户在现存的项目目录新开会话；不要创建该目录或改写指针。'
  }
  if (reason === 'no-pointer') {
    return 'obsidian-mem：本仓库没有记忆指针，本次没有项目记忆。问用户是否启用；若同意再调用 mem_admin(action="bind", mode="local")。'
  }
  if (reason === 'no-git-root') {
    return 'obsidian-mem：本目录不在 git 仓库里，默认不进入长期记忆。问用户是否单独建项目；若同意再调用 mem_admin(action="bind", mode="local")。'
  }
  if (!POINTER_REASONS.includes(reason)) return null
  return `obsidian-mem：记忆指针无法读取（${reason}），本次没有项目记忆。请用户检查或从 git 恢复，不要删除或重写它。`
}

/** @param {object|null} resolution @param {number} [budget] @returns {string|null} */
export function bindHintWithin(resolution, budget = Number.POSITIVE_INFINITY) {
  const limit = Number.isSafeInteger(budget) && budget > 0 ? budget : Number.POSITIVE_INFINITY
  const detailed = bindHintText(resolution)
  if (detailed !== null && [...detailed].length <= limit) return detailed
  const compact = bindHintCompactText(resolution)
  return compact !== null && [...compact].length <= limit ? compact : null
}
