// Capri Link from the phone's side: pairing with the code (and the wrong code, an expired session,
// too many tries), a phone the PC doesn't know, borrowing her brain, a task on the PC with its
// progress, busy, and unpairing. Electron, her agent and her window are replaced by small fakes; the
// phone side uses the real tweetnacl box, the same as Capri Mobile.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { test, after } from 'node:test'

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-phone-link-test-'))
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }))

const port = 47700 + Math.floor(Math.random() * 200)
const userData = path.join(work, 'userData')
fs.mkdirSync(userData)
fs.writeFileSync(path.join(userData, 'capri_phone_link.json'), JSON.stringify({ enabled: false, port }))

const state = {
  userData,
  broadcasts: [],
  visits: [],
  prompts: [],
  chats: [],
  agentBusy: false,
  slowPrompt: 0,
  said: [],
  moves: [],
  onPhone: false,
  captures: 0,
  interceptors: [],
  life: []
}
globalThis.__phoneTest = state

const mocks = {
  electron: `const s = globalThis.__phoneTest
const img = { isEmpty: () => false, getSize: () => ({ width: 1600, height: 900 }), toJPEG: () => Buffer.from('fake-jpeg') }
module.exports = {
  app: { getPath: () => s.userData },
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: { handle: () => {} },
  screen: { getPrimaryDisplay: () => ({ id: 1, size: { width: 1920, height: 1080 }, scaleFactor: 1 }) },
  desktopCapturer: { getSources: async () => { s.captures++; return [{ display_id: '1', thumbnail: img }] } }
}`,
  'agent-manager': `const { EventEmitter } = require('events')
const s = globalThis.__phoneTest
class Fake extends EventEmitter {
  addPromptInterceptor(fn) { s.interceptors.push(fn) }
  setCompanionSpeech(text) { s.said.push(text) }
  getStatus() { return { isRunning: s.agentBusy, mode: 'capri-local' } }
  async sendPrompt(text, _cwd, _mode, source) {
    s.prompts.push({ text, source })
    this.emit('agent-event', { type: 'session.started', source })
    this.emit('agent-event', { type: 'tool.started', toolName: 'open_application', source })
    if (s.slowPrompt) await new Promise((r) => setTimeout(r, s.slowPrompt))
    this.emit('agent-event', { type: 'assistant.delta', text: 'Listo, ', source })
    this.emit('agent-event', { type: 'assistant.delta', text: 'abrí Discord.', source })
    this.emit('agent-event', { type: 'session.finished', source })
  }
}
module.exports = { agentManager: new Fake() }`,
  'window-manager': `const s = globalThis.__phoneTest
module.exports = { windowManager: {
  broadcast: (channel, payload) => s.broadcasts.push({ channel, payload }),
  phoneVisitStart: () => s.visits.push('start'),
  phoneVisitEnd: async () => { s.visits.push('end') },
  isOnPhone: () => s.onPhone,
  setOnPhone: async (on) => { s.onPhone = on; s.moves.push(on ? 'phone' : 'pc') },
  waitForSpeech: async () => {},
  setPhoneRecall: (fn) => { s.recall = fn }
} }`,
  'llm-gateway': `const s = globalThis.__phoneTest
module.exports = {
  getLocalModel: () => 'capri',
  isCloudMode: () => true,
  llmFetch: async (url, init) => {
    const body = JSON.parse(init.body)
    s.chats.push({ url, body })
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"say":"hola","actions":[]}' } }] }), { status: 200 })
  }
}`,
  'ollama-service': `module.exports = { ollamaService: { ensureRunning: async () => ({ running: true, models: [] }) } }`,
  'voice-service': `module.exports = { voiceService: {
    getConfig: () => ({ provider: 'fish-audio', active_voice: 'en-US-AriaNeural', voice_es: 'es-AR-ElenaNeural', pitch: '+28Hz', rate: '+25%', fish_audio: { api_key: 'fish-key', reference_id: 'ref' } }),
    isFishAudioActive: () => true,
    prewarm: async () => {},
    synthesize: async (text) => ({ success: true, audioDataUrl: 'data:audio/mpeg;base64,' + Buffer.from('mp3:' + text).toString('base64') })
  } }`,
  'boredom-service': `const s = globalThis.__phoneTest; module.exports = { boredomService: { start: () => s.life.push('boredom:on'), stop: () => s.life.push('boredom:off') } }`,
  'proactive-dialogue-service': `module.exports = { proactiveDialogueService: { start() {}, stop() {} } }`,
  'system-observer': `module.exports = { systemObserver: { start() {}, stop() {} } }`,
  'game-presence-service': `module.exports = { gamePresenceService: { start() {}, stop() {} } }`,
  'language-detect': `module.exports = { detectLanguage: (t) => (/[áéíóúñ]|\\b(abr[ií]|and[aá]|celu)\\b/i.test(t) ? 'es' : 'en') }`,
  'user-profile': `module.exports = { getUserName: () => 'Tester' }`,
  'consciousness-service': `module.exports = { consciousnessService: { getPreferredLanguage: () => 'es' } }`
}
const mockFiles = {}
for (const [name, code] of Object.entries(mocks)) {
  mockFiles[name] = path.join(work, `${name}-mock.cjs`)
  fs.writeFileSync(mockFiles[name], code)
}

const out = path.join(work, 'phone-link.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/services/phone-link/phone-link-service.ts')],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['bufferutil', 'utf-8-validate'],
  nodePaths: [path.join(root, 'node_modules')],
  logLevel: 'silent',
  plugins: [
    {
      name: 'phone-link-fakes',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: mockFiles.electron }))
        b.onResolve({ filter: /(agent-manager|window-manager|llm-gateway|ollama-service|user-profile|consciousness-service|voice-service|language-detect|boredom-service|proactive-dialogue-service|system-observer|game-presence-service)$/ }, (args) => ({
          path: mockFiles[args.path.split('/').pop()]
        }))
      }
    }
  ]
})

const require = createRequire(path.join(root, 'package.json'))
const { phoneLinkService } = require(out)
const nacl = require('tweetnacl')
const WebSocket = require('ws')
const { encodeInvite, decodeInvite } = await import(
  'data:text/javascript,' +
    encodeURIComponent(
      (
        await build({ entryPoints: [path.join(root, 'src/shared/phone-link.ts')], bundle: true, format: 'esm', platform: 'neutral', write: false })
      ).outputFiles[0].text
    )
)

const b64 = (u8) => Buffer.from(u8).toString('base64')
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'))

/** A phone as Capri Mobile does it: X25519 keys, clear hello, then sealed boxes */
function makePhone() {
  const keys = nacl.box.keyPair()
  return {
    keys,
    async connect() {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/capri-link`)
      const inbox = []
      let waiting = null
      let shared = null
      let pcHello = null
      ws.on('message', (data) => {
        const frame = JSON.parse(String(data))
        let msg
        if (frame.t === 'hello') {
          pcHello = frame
          shared = nacl.box.before(unb64(frame.pub), keys.secretKey)
          msg = frame
        } else {
          const opened = nacl.box.open.after(unb64(frame.b), unb64(frame.n), shared)
          msg = JSON.parse(Buffer.from(opened).toString('utf8'))
        }
        if (waiting) {
          const w = waiting
          waiting = null
          w(msg)
        } else inbox.push(msg)
      })
      const closed = new Promise((r) => ws.on('close', r))
      await new Promise((r, j) => {
        ws.on('open', r)
        ws.on('error', j)
      })
      const next = (ms = 8000) =>
        inbox.length
          ? Promise.resolve(inbox.shift())
          : new Promise((resolve, reject) => {
              const timer = setTimeout(() => reject(new Error('no message')), ms)
              waiting = (m) => {
                clearTimeout(timer)
                resolve(m)
              }
            })
      ws.send(JSON.stringify({ t: 'hello', v: 1, pub: b64(keys.publicKey), id: 'test-phone' }))
      const hello = await next()
      const send = (msg) => {
        const n = nacl.randomBytes(24)
        ws.send(JSON.stringify({ t: 'box', n: b64(n), b: b64(nacl.box.after(Buffer.from(JSON.stringify(msg)), n, shared)) }))
      }
      return { ws, hello, send, next, closed, get pcHello() { return pcHello } }
    }
  }
}

phoneLinkService.init()
after(() => phoneLinkService.shutdown())

test('both repos carry the same protocol file', () => {
  const mobile = path.resolve(root, '..', 'mobile-capri', 'src', 'link', 'protocol.ts')
  if (!fs.existsSync(mobile)) return
  assert.equal(fs.readFileSync(path.join(root, 'src/shared/phone-link.ts'), 'utf8'), fs.readFileSync(mobile, 'utf8'))
})

test('the invite in the QR survives the round trip', () => {
  const inv = { v: 1, hosts: ['192.168.1.20', '10.0.0.5'], port: 47615, key: 'a+b/c=', code: '012345', name: 'MI PC' }
  assert.deepEqual(decodeInvite(encodeInvite(inv)), inv)
  assert.equal(decodeInvite(encodeInvite({ ...inv, code: '12a456' })), null)
  assert.equal(decodeInvite('https://example.com'), null)
})

test('off by default: nothing listens until it is turned on', async () => {
  assert.equal(phoneLinkService.status().enabled, false)
  await assert.rejects(makePhone().connect())
})

test('pairing: wrong code refused, right code pairs, and the code is single use', async () => {
  const st = await phoneLinkService.startPairing()
  assert.equal(st.enabled, true)
  assert.match(st.pairing.code, /^\d{6}$/)
  assert.match(st.pairing.qr, /^data:image\/png;base64,/)
  await new Promise((r) => setTimeout(r, 150))

  const phone = makePhone()
  let c = await phone.connect()
  assert.equal(c.hello.t, 'hello')
  assert.equal(c.hello.v, 1)
  assert.equal(c.hello.pub, JSON.parse(fs.readFileSync(path.join(userData, 'capri_phone_link.json'), 'utf8')).publicKey)
  const wrong = st.pairing.code === '000000' ? '111111' : '000000'
  c.send({ type: 'pair', code: wrong, deviceName: 'Pixel', platform: 'android' })
  assert.deepEqual(await c.next(), { type: 'error', code: 'bad-code' })
  await c.closed

  c = await phone.connect()
  c.send({ type: 'pair', code: st.pairing.code, deviceName: 'Pixel', platform: 'android' })
  const paired = await c.next()
  assert.equal(paired.type, 'paired')
  assert.equal(phoneLinkService.status().pairing, null)
  // Just paired: she goes to live in the phone
  await new Promise((r) => setTimeout(r, 2300))
  assert.deepEqual(state.moves, ['phone'])
  // On the phone the desktop goes quiet
  assert.deepEqual(state.life, ['boredom:off'])
  const devices = phoneLinkService.status().devices
  assert.equal(devices.length, 1)
  assert.equal(devices[0].name, 'Pixel')
  assert.equal(devices[0].online, true)
  c.ws.close()
  await c.closed

  // Another phone with the same (now used) code
  const other = await makePhone().connect()
  other.send({ type: 'pair', code: st.pairing.code, deviceName: 'Intruso', platform: 'android' })
  assert.deepEqual(await other.next(), { type: 'error', code: 'code-expired' })

  // The paired phone comes back with a ping and is welcomed
  const back = await phone.connect()
  back.send({ type: 'ping' })
  const welcome = await back.next()
  assert.equal(welcome.type, 'welcome')
  assert.equal(welcome.userName, 'Tester')
  assert.equal(welcome.lang, 'es')
  assert.equal(welcome.presence, 'phone')
  assert.equal(welcome.voice.provider, 'fish-audio')
  assert.equal(welcome.voice.fish.apiKey, 'fish-key')
  assert.equal(welcome.voice.edge.voiceEs, 'es-AR-ElenaNeural')

  // Her voice, made on the PC
  back.send({ type: 'speak', id: 'v1', text: 'hola', lang: 'es' })
  const audio = await back.next()
  assert.equal(audio.type, 'speak.audio')
  assert.equal(Buffer.from(audio.data, 'base64').toString(), 'mp3:hola')
  assert.equal(audio.mime, 'audio/mpeg')

  // A screenshot, and the live screen
  back.send({ type: 'screenshot', id: 's1' })
  const shot = await back.next()
  assert.equal(shot.type, 'screenshot.image')
  assert.equal(Buffer.from(shot.data, 'base64').toString(), 'fake-jpeg')
  assert.equal(shot.width, 1600)
  back.send({ type: 'screen.start', fps: 4 })
  const frame = await back.next()
  assert.equal(frame.type, 'screen.frame')
  // A file found by its name in the user's folders (accents and case don't matter)
  fs.mkdirSync(path.join(userData, 'Facu', 'Análisis'), { recursive: true })
  fs.writeFileSync(path.join(userData, 'Facu', 'Análisis', 'A.2 Derivadas y Parciales.pdf'), 'pdf-bytes')
  fs.writeFileSync(path.join(userData, 'otra cosa.txt'), 'no')
  back.send({ type: 'file.get', id: 'f1', query: 'a.2 derivadas y parciales' })
  let file = await back.next(10000)
  while (file.type === 'screen.frame') file = await back.next(10000)
  assert.equal(file.type, 'file.data')
  assert.equal(file.name, 'A.2 Derivadas y Parciales.pdf')
  assert.equal(file.mime, 'application/pdf')
  assert.equal(Buffer.from(file.data, 'base64').toString(), 'pdf-bytes')
  back.send({ type: 'file.get', id: 'f2', query: 'algo que no existe' })
  let missing = await back.next(10000)
  while (missing.type === 'screen.frame') missing = await back.next(10000)
  assert.equal(missing.type, 'error')
  assert.equal(missing.code, 'not-found')

  back.send({ type: 'screen.stop' })
  await new Promise((r) => setTimeout(r, 400))
  const before = state.captures
  await new Promise((r) => setTimeout(r, 700))
  assert.equal(state.captures, before)
  while ((await back.next(300).catch(() => null)) !== null) {}

  // Borrowing her brain
  back.send({ type: 'chat', id: 'c1', messages: [{ role: 'system', content: 'x' }, { role: 'user', content: 'hola' }], json: true })
  const reply = await back.next()
  assert.deepEqual(reply, { type: 'chat.reply', id: 'c1', text: '{"say":"hola","actions":[]}' })
  assert.equal(state.chats.at(-1).body.model, 'capri')
  assert.equal(state.chats.at(-1).body.messages.length, 2)

  // A task: she visits the PC, runs it as a pet prompt, reports progress, comes back
  back.send({ type: 'task', id: 't1', text: 'abrí Discord', lang: 'es' })
  assert.deepEqual(await back.next(), { type: 'task.started', id: 't1' })
  const msgs = []
  for (;;) {
    const m = await back.next(15000)
    msgs.push(m)
    if (m.type === 'task.done') break
  }
  assert.deepEqual(state.prompts.at(-1), { text: 'abrí Discord', source: 'pet' })
  assert.ok(msgs.some((m) => m.type === 'task.progress' && m.tool === 'open_application'))
  assert.ok(msgs.some((m) => m.type === 'task.progress' && m.text === 'abrí Discord.'))
  assert.deepEqual(msgs.at(-1), { type: 'task.done', id: 't1', ok: true, text: 'Listo, abrí Discord.' })
  assert.deepEqual(state.visits, ['start', 'end'])
  assert.ok(state.said.includes('¡Llegué desde tu celu! Ya lo hago.'), state.said.join(' | '))
  assert.ok(state.said.includes('Listo. Vuelvo a tu celu.'))

  // The phone moves her to the PC and back
  back.send({ type: 'presence', where: 'pc', lang: 'en' })
  await new Promise((r) => setTimeout(r, 300))
  assert.deepEqual(state.moves, ['phone', 'pc'])
  assert.ok(state.said.includes('Here I am! Came over from your phone.'))
  assert.deepEqual(state.life, ['boredom:off', 'boredom:on'])
  back.send({ type: 'presence', where: 'phone', lang: 'en' })
  await new Promise((r) => setTimeout(r, 2200))
  assert.deepEqual(state.moves, ['phone', 'pc', 'phone'])

  // "Go to my phone" said on the PC while she's there: intercepted, the phone is told
  back.send({ type: 'presence', where: 'pc', lang: 'en' })
  await new Promise((r) => setTimeout(r, 300))
  const handled = await state.interceptors[0]('che, andá a mi celu')
  assert.equal(handled, true)
  assert.deepEqual(await back.next(4000), { type: 'presence', where: 'phone' })
  assert.equal(await state.interceptors[0]('abrí spotify'), false)

  // Asked from the phone for her desktop agent: done there as a 'phone' prompt, no visit
  const visitsBefore = state.visits.length
  back.send({ type: 'ask', id: 'a1', text: 'pickeá a Ahri', lang: 'es' })
  const askMsgs = []
  for (;;) {
    const m = await back.next(15000)
    askMsgs.push(m)
    if (m.type === 'ask.reply' || m.type === 'error') break
  }
  assert.deepEqual(state.prompts.at(-1), { text: 'pickeá a Ahri', source: 'phone' })
  assert.deepEqual(askMsgs.at(-1), { type: 'ask.reply', id: 'a1', text: 'Listo, abrí Discord.', acted: true })
  assert.equal(state.visits.length, visitsBefore)

  // Busy while she's doing something on the desktop
  state.agentBusy = true
  back.send({ type: 'task', id: 't2', text: 'otra cosa', lang: 'es' })
  assert.deepEqual(await back.next(), { type: 'error', code: 'busy', id: 't2' })
  state.agentBusy = false

  // Garbage inside a box is answered, not fatal
  back.ws.send(JSON.stringify({ t: 'box', n: b64(nacl.randomBytes(24)), b: b64(nacl.randomBytes(40)) }))
  assert.deepEqual(await back.next(), { type: 'error', code: 'bad-message' })

  // Unpair from the phone
  back.send({ type: 'unpair' })
  await back.closed
  assert.equal(phoneLinkService.status().devices.length, 0)

  // Now it's a stranger again
  const stranger = await phone.connect()
  stranger.send({ type: 'ping' })
  assert.deepEqual(await stranger.next(), { type: 'error', code: 'not-paired' })
})

test('five wrong codes end the pairing session', async () => {
  const st = await phoneLinkService.startPairing()
  const wrong = st.pairing.code === '999999' ? '888888' : '999999'
  const codes = []
  for (let i = 0; i < 5; i++) {
    const c = await makePhone().connect()
    c.send({ type: 'pair', code: wrong, deviceName: 'x', platform: 'x' })
    codes.push((await c.next()).code)
  }
  assert.deepEqual(codes, ['bad-code', 'bad-code', 'bad-code', 'bad-code', 'too-many-tries'])
  assert.equal(phoneLinkService.status().pairing, null)
  const late = await makePhone().connect()
  late.send({ type: 'pair', code: st.pairing.code, deviceName: 'x', platform: 'x' })
  assert.deepEqual(await late.next(), { type: 'error', code: 'code-expired' })
})

test('the setting, the port and the key pair are saved', () => {
  const saved = JSON.parse(fs.readFileSync(path.join(userData, 'capri_phone_link.json'), 'utf8'))
  assert.equal(saved.enabled, true)
  assert.equal(saved.port, port)
  assert.ok(saved.publicKey)
  // safeStorage is off in this fake: the plain fallback is used
  assert.ok(saved.secretPlain && !saved.secretEnc)
})

test('turning it off closes the server', async () => {
  phoneLinkService.setEnabled(false)
  await new Promise((r) => setTimeout(r, 100))
  await assert.rejects(makePhone().connect())
})
