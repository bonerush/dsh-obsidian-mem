#!/usr/bin/env node
// Explicit build only. CI and prepack verify the shipped module and its source
// receipt without downloading a toolchain or modifying the working tree.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'blood')
const wasm = join(root, 'lib/blood.wasm')
const receipt = join(src, 'build.json')
const target = [
  'build',
  'obsidian',
  '--target',
  'wasm32-unknown-unknown',
  '--emit',
  'cdylib',
  '--opt',
  's',
]
const hash = (data) => createHash('sha256').update(data).digest('hex')
const source = readdirSync(src)
  .filter((name) => name.endsWith('.blood') && !name.endsWith('_tests.blood'))
  .sort()
  .map((name) => [name, hash(readFileSync(join(src, name), 'utf8').replaceAll('\r\n', '\n'))])

function validate(bytes) {
  const module = new WebAssembly.Module(bytes)
  assert.deepEqual(WebAssembly.Module.imports(module), [], 'Blood must have no host imports')
  const { exports } = new WebAssembly.Instance(module)
  assert.ok(exports.memory instanceof WebAssembly.Memory)
  for (const key of ['blood_alloc', 'blood_free', 'run_memory', 'cosines', 'graph_order'])
    assert.equal(typeof exports[key], 'function', key)
  return { source: hash(JSON.stringify([target, source])), wasm: hash(bytes) }
}

function environment() {
  const env = { ...process.env }
  if (env.BLOOD_WASM_LD) return env
  // rustup also supplies wasm-ld on macOS where the Xcode CLI tools do not.
  try {
    execFileSync('wasm-ld', ['--version'], { stdio: 'ignore' })
  } catch {
    try {
      const rustc = (...args) =>
        execFileSync('rustc', args, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim()
      const host = /^host: (.+)$/mu.exec(rustc('-vV'))[1]
      const binary = process.platform === 'win32' ? 'wasm-ld.exe' : 'wasm-ld'
      const path = join(rustc('--print', 'sysroot'), 'lib/rustlib', host, 'bin/gcc-ld', binary)
      if (existsSync(path)) env.BLOOD_WASM_LD = path
    } catch {
      // Blood also searches for a linker and explains what is missing.
    }
  }
  return env
}

const mode = process.argv[2] ?? '--build'
if (mode === '--check') {
  assert.deepEqual(
    validate(readFileSync(wasm)),
    JSON.parse(readFileSync(receipt, 'utf8')),
    'Stale Blood module. Run npm run blood:build',
  )
} else {
  assert.ok(['--build', '--reproduce'].includes(mode))
  const dir = mkdtempSync(join(tmpdir(), 'obsidian-blood-'))
  try {
    const out = join(dir, 'memory.wasm')
    execFileSync('blood', [...target, '-o', out], {
      cwd: src,
      env: environment(),
      stdio: 'inherit',
    })
    const bytes = readFileSync(out)
    const record = validate(bytes)
    if (mode === '--reproduce') {
      assert.equal(
        hash(readFileSync(wasm)),
        record.wasm,
        'Compiled Wasm differs from lib/blood.wasm',
      )
      assert.deepEqual(JSON.parse(readFileSync(receipt, 'utf8')), record)
    } else {
      writeFileSync(wasm, bytes)
      writeFileSync(receipt, JSON.stringify(record, null, 2) + '\n')
    }
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
}
console.log('Blood ' + mode + ' OK')
