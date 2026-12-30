// @ts-check
import { readFileSync } from 'node:fs'

// One synchronous call owns the instance until the result has been copied
// out. The module imports nothing, so it cannot re-enter the JS host.
const module = loadCore()
/** @type {any} */
let engine
const MAX_FRAME = 128 * 1024 * 1024

function loadCore() {
  try {
    const compiled = new WebAssembly.Module(readFileSync(new URL('./blood.wasm', import.meta.url)))
    const exports = new Map(
      WebAssembly.Module.exports(compiled).map(({ name, kind }) => [name, kind]),
    )
    if (
      WebAssembly.Module.imports(compiled).length ||
      exports.get('memory') !== 'memory' ||
      ['blood_alloc', 'blood_free', 'run_memory', 'cosines', 'graph_order'].some(
        (key) => exports.get(key) !== 'function',
      )
    )
      throw new Error('Incompatible memory engine interface')
    return compiled
  } catch (cause) {
    throw Object.assign(
      new Error(
        'The bundled memory engine could not load. Reinstall the plugin and reconnect. In a development checkout, run npm run blood:build first.',
        { cause },
      ),
      { code: 'memory-engine-unavailable' },
    )
  }
}

function instance() {
  if (!engine) {
    const { exports } = new WebAssembly.Instance(module)
    const start = exports.__wasm_call_ctors
    if (typeof start === 'function') start()
    engine = exports
  }
  return engine
}

/** Reserve private exchange space. No Wasm view may outlive a call that can grow memory. */
function frame(bytes, execute) {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_FRAME)
    throw new RangeError('Memory calculation exceeds the exchange buffer budget')
  const wasm = instance()
  try {
    const ptr = wasm.blood_alloc(bytes, 16) >>> 0
    if (!ptr) throw new Error('Could not reserve memory for the calculation')
    const result = execute(wasm, ptr)
    new Uint8Array(wasm.memory.buffer, ptr, bytes).fill(0)
    wasm.blood_free(ptr, bytes)
    // Linear memory never shrinks, so retire a peak-sized instance.
    if (wasm.memory.buffer.byteLength > 32 * 1024 * 1024) engine = undefined
    return result
  } catch (error) {
    // Traps leave Blood's runtime latched. Never reuse it or retry effects.
    engine = undefined
    throw error
  }
}

/** Call a pure Blood operation. Serialize only its explicit inputs.
 * @param {string} operation @param {unknown} input @returns {any}
 */
export function blood(operation, input) {
  // Markdown is already a string. Keep the original JSON path for malformed
  // UTF-16 so that the host and guest cannot disagree on replacement behavior.
  const direct = operation === 'sections' && typeof input === 'string' && input.isWellFormed()
  const op = Buffer.from(direct ? 'sections_utf8' : operation)
  const data = Buffer.from(direct ? input : JSON.stringify(input))
  const header = op.length + data.length
  // The result repeats the body alongside its headings. Avoid computing
  // ordinary notes twice. Limit the extra space and leave large frames alone.
  const reserve = direct && data.length <= 256 * 1024 ? Math.min(data.length, 64 * 1024) : 0
  let capacity = Math.max(512, data.length + reserve)
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = frame(header + capacity, (wasm, ptr) => {
      const bytes = Buffer.from(wasm.memory.buffer, ptr, header)
      op.copy(bytes)
      data.copy(bytes, op.length)
      const length =
        wasm.run_memory(ptr, op.length, ptr + op.length, data.length, ptr + header, capacity) >>> 0
      if (length === 0) throw new TypeError('Invalid Blood request for ' + operation)
      if (length > capacity) return { needed: length }
      return {
        value: JSON.parse(Buffer.from(wasm.memory.buffer, ptr + header, length).toString('utf8')),
      }
    })
    if (!result.needed) return result.value
    capacity = result.needed
  }
  throw new Error('Unstable Blood output size for ' + operation)
}

/** Reuse host string identities without exposing untrusted strings to a
 * fixed-seed hash table in the guest. IDs last for a single calculation. */
export function keysForCall() {
  const ids = new Map()
  return {
    id(value) {
      if (!ids.has(value)) ids.set(value, ids.size)
      return ids.get(value)
    },
    keys: () => [...ids.keys()],
  }
}

/** Score a bounded batch in one allocation. The input rows keep their order.
 * @param {ArrayLike<number>} query @param {ArrayLike<number>[]} rows
 * @returns {Float64Array|null}
 */
export function cosines(query, rows) {
  const width = query.length
  if (!width || !rows.length) return null
  const count = rows.length * width
  return frame(8 * (width + count + rows.length), (wasm, ptr) => {
    const buffer = new Float64Array(wasm.memory.buffer, ptr, width + count)
    buffer.set(query)
    for (let i = 0; i < rows.length; i++) buffer.set(rows[i], (i + 1) * width)
    const dest = ptr + 8 * (width + count)
    if (!wasm.cosines(ptr, width, ptr + 8 * width, count, dest, rows.length)) return null
    return new Float64Array(wasm.memory.buffer, dest, rows.length).slice()
  })
}

/** Send only numeric endpoints to Blood. Copy back indices after possible memory growth.
 * @param {string[]} keys @param {{source:string, target:string}[]} links @param {number|null} limit
 * @returns {{nodes:number[], edges:number[]}}
 */
export function graphOrder(keys, links, limit) {
  const n = keys.length,
    m = links.length
  const take = Math.min(limit ?? n, n)
  if (!Number.isSafeInteger(take) || take < 0) throw new RangeError('Invalid graph limit')
  if (!take) return { nodes: [], edges: [] }
  return frame(4 * (n + take + 3 * m), (wasm, ptr) => {
    const input = new Uint32Array(wasm.memory.buffer, ptr, n + 2 * m)
    const ids = new Map()
    for (let i = 0; i < n; i++) {
      const key = keys[i]
      if (!ids.has(key)) ids.set(key, ids.size)
      input[i] = ids.get(key)
    }
    for (let i = 0; i < m; i++) {
      input[n + 2 * i] = ids.get(links[i].source) ?? n
      input[n + 2 * i + 1] = ids.get(links[i].target) ?? n
    }
    const out = ptr + input.byteLength
    const count = wasm.graph_order(ptr, n, ptr + 4 * n, 2 * m, out, take, out + 4 * take, m) - 1
    if (count < 0 || count > m) throw new Error('Invalid graph result')
    const words = new Uint32Array(wasm.memory.buffer, out, take + count)
    return { nodes: Array.from(words.subarray(0, take)), edges: Array.from(words.subarray(take)) }
  })
}
