import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSetupLogMirror, levelOf } from '../src/main/services/setup-log-mirror'
import { canCreateSymlink, venvArgsFor } from '../src/main/services/fs-capabilities'
import { materializeLinks, parseTarLinks } from '../src/main/services/archive-links'
import { qwenDownloadBytes } from '../src/shared/qwen-tts'

function capture() {
  const out: { level: string; text: string }[] = []
  let clock = 0
  const mirror = createSetupLogMirror((level, text) => out.push({ level, text }), () => clock)
  return { out, mirror, tick: (ms: number) => (clock += ms) }
}

test('setup lines reach the console log with their step', () => {
  const { out, mirror } = capture()
  mirror('qwen3tts', 'Installing qwen-tts...')
  assert.deepEqual(out, [{ level: 'log', text: '[Setup:qwen3tts] Installing qwen-tts...' }])
})

test('errors and warnings keep their level so the bug report shows them as such', () => {
  const { out, mirror } = capture()
  mirror('qwen3tts', 'error: spawn EPERM (python.exe)')
  mirror('qwen3tts', 'Traceback (most recent call last):')
  mirror('qwen3tts', 'WARNING: symlinks are not supported on this disk')
  assert.deepEqual(out.map((o) => o.level), ['error', 'error', 'warn'])
  assert.equal(levelOf('Downloading model.safetensors'), 'log')
})

test('a progress bar is thinned out instead of flooding the log, and the last update is kept', () => {
  const { out, mirror, tick } = capture()
  for (let pct = 0; pct <= 100; pct++) {
    tick(50)
    mirror('qwen3tts', `model.safetensors:  ${pct}%|${'#'.repeat(pct / 5)}| ${(pct * 24.8).toFixed(0)}M/2.48G [00:20<00:28, 50.1MB/s]`)
  }
  assert.ok(out.length <= 12, `expected about one line per 10%, got ${out.length}`)
  assert.ok(out.length >= 9)
  assert.match(out[out.length - 1].text, /100%/)
})

test('two files downloading are told apart', () => {
  const { out, mirror } = capture()
  mirror('qwen3tts', 'config.json:  5%|#| 1.0k/20k [00:01<00:10, 1.0kB/s]')
  mirror('qwen3tts', 'model.safetensors:  5%|#| 50M/1G [00:01<00:10, 50.0MB/s]')
  assert.equal(out.length, 2)
})

test('pip downloads without a percentage are limited by time', () => {
  const { out, mirror, tick } = capture()
  for (let i = 0; i < 100; i++) {
    tick(500)
    mirror('qwen3tts', `   ━━━━╸━━━━ ${i}.0/2500.0 MB 45 MB/s eta 0:00:30`)
  }
  assert.ok(out.length >= 3 && out.length <= 8, `got ${out.length}`)
})

test('repeated identical lines and terminal colors are cleaned up', () => {
  const { out, mirror } = capture()
  mirror('python', '\u001b[33mRetrying...\u001b[0m')
  mirror('python', 'Retrying...')
  mirror('python', '   ')
  assert.deepEqual(out.map((o) => o.text), ['[Setup:python] Retrying...'])
})

test('a progress line that is really an error is not dropped', () => {
  const { out, mirror } = capture()
  mirror('qwen3tts', 'error: download failed at 42% (connection reset)')
  assert.equal(out.length, 1)
  assert.equal(out[0].level, 'error')
})

test('canCreateSymlink says yes where links work and leaves nothing behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-sym-'))
  try {
    assert.equal(canCreateSymlink(dir), true)
    assert.equal(canCreateSymlink(path.join(dir, 'not', 'created', 'yet')), true, 'probes the closest folder that exists')
    assert.deepEqual(fs.readdirSync(dir), [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('canCreateSymlink says no on a disk that refuses links (exFAT, FAT32)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-sym-'))
  const refuse = mock.method(fs, 'symlinkSync', () => {
    throw Object.assign(new Error('EPERM: operation not permitted, symlink'), { code: 'EPERM' })
  })
  try {
    assert.equal(canCreateSymlink(dir), false)
    assert.deepEqual(fs.readdirSync(dir), [], 'the probe cleans up after itself even when it fails')
  } finally {
    refuse.mock.restore()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('venv is built with copies, and a real lib64 on 64-bit Linux, where links do not work', () => {
  const env = path.join('E:', 'CapriData', 'python-env')
  assert.deepEqual(venvArgsFor(env, 'linux', false), { args: ['--copies'], precreate: [path.join(env, 'lib64')], symlinks: false })
  assert.deepEqual(venvArgsFor(env, 'darwin', false), { args: ['--copies'], precreate: [], symlinks: false })
})

test('venv is left alone where links work, and on Windows, which never makes them', () => {
  const env = path.join('E:', 'CapriData', 'python-env')
  assert.deepEqual(venvArgsFor(env, 'linux', true), { args: [], precreate: [], symlinks: true })
  assert.deepEqual(venvArgsFor(env, 'win32', false), { args: [], precreate: [], symlinks: false })
})

test('links are read out of a tar listing', () => {
  const listing = [
    'drwxr-xr-x root/root         0 2025-01-01 10:00 lib/',
    '-rwxr-xr-x root/root   1000000 2025-01-01 10:00 lib/ollama/libcudart.so.12.8.90',
    'lrwxrwxrwx root/root         0 2025-01-01 10:00 lib/ollama/libcudart.so.12 -> libcudart.so.12.8.90',
    'lrwxrwxrwx root/root         0 2025-01-01 10:00 lib/ollama/libcudart.so -> libcudart.so.12'
  ].join('\n')
  assert.deepEqual(parseTarLinks(listing), [
    { link: 'lib/ollama/libcudart.so.12', target: 'libcudart.so.12.8.90' },
    { link: 'lib/ollama/libcudart.so', target: 'libcudart.so.12' }
  ])
})

test('links become copies, a link to a link too, and nothing outside the folder is touched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-links-'))
  const outside = path.join(dir, 'outside.txt')
  try {
    const dest = path.join(dir, 'ollama')
    fs.mkdirSync(path.join(dest, 'lib'), { recursive: true })
    fs.writeFileSync(outside, 'secret')
    fs.writeFileSync(path.join(dest, 'lib', 'real.so.1.2'), 'library')
    const left = materializeLinks(dest, [
      { link: 'lib/real.so', target: 'real.so.1' }, // waits for the next one
      { link: 'lib/real.so.1', target: 'real.so.1.2' },
      { link: 'lib/escape.so', target: '../../outside.txt' },
      { link: 'lib/abs.so', target: '/etc/hostname' },
      { link: 'lib/gone.so', target: 'nothing.so' }
    ])
    assert.equal(fs.readFileSync(path.join(dest, 'lib', 'real.so'), 'utf-8'), 'library')
    assert.equal(fs.readFileSync(path.join(dest, 'lib', 'real.so.1'), 'utf-8'), 'library')
    assert.equal(fs.existsSync(path.join(dest, 'lib', 'escape.so')), false)
    assert.equal(fs.existsSync(path.join(dest, 'lib', 'abs.so')), false)
    assert.deepEqual(left.map((l) => l.link), ['lib/gone.so'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the download size in bytes follows the model size', () => {
  assert.ok(qwenDownloadBytes({ mode: 'custom', model_size: '0.6B' }) < qwenDownloadBytes({ mode: 'custom', model_size: '1.7B' }))
  assert.equal(qwenDownloadBytes({ mode: 'design', model_size: '0.6B' }), qwenDownloadBytes({ mode: 'custom', model_size: '1.7B' }))
})
