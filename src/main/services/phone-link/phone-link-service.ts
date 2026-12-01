/**
 * Capri Link, the PC side: Capri Mobile pairs with this PC by scanning a QR in Settings → Phone, then
 * talks to it over the local network. The phone can borrow her brain (`chat`) or send her here to do
 * something with all her desktop tools (`task`): she glitches onto the desktop, does it, and goes back.
 * The protocol is in src/shared/phone-link.ts (the same file lives in the mobile repo).
 */
import { app, desktopCapturer, ipcMain, safeStorage, screen } from 'electron'
import { randomInt, timingSafeEqual } from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { IncomingMessage } from 'http'
import nacl from 'tweetnacl'
import QRCode from 'qrcode'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  encodeInvite,
  LINK_DEFAULT_PORT,
  LINK_PATH,
  LINK_VERSION,
  PAIR_CODE_TTL_MS,
  type BoxFrame,
  type ChatTurn,
  type Frame,
  type HelloFrame,
  type LinkErrorCode,
  type PcMessage,
  type PhoneMessage,
  type PowerAction,
  type Presence,
  type VoiceShare
} from '../../../shared/phone-link'
import { phoneLine, type PhoneLine } from './phone-lines'
import { findFile, mimeOf } from './file-finder'
import { powerAction } from './power'
import { ScreenStream } from './screen-stream'
import { boredomService } from '../boredom-service'
import { proactiveDialogueService } from '../proactive-dialogue-service'
import { systemObserver } from '../system-observer'
import { gamePresenceService } from '../game-presence-service'
import { voiceService } from '../voice-service'
import { detectLanguage } from '../language-detect'
import type { PhoneLinkStatus } from '../../../shared/phone-link-status'
import { IPC_CHANNELS, type AgentEventPayload } from '../../ipc/channels'
import { agentManager } from '../../agents/agent-manager'
import { windowManager } from '../../windows/window-manager'
import { getLocalModel, isCloudMode, llmFetch } from '../llm-gateway'
import { ollamaService } from '../ollama-service'
import { getUserName } from '../user-profile'
import { consciousnessService } from '../consciousness-service'

const STORE_FILE = 'capri_phone_link.json'
const HELLO_TIMEOUT_MS = 6000
const MAX_FRAME_BYTES = 1024 * 1024
const MAX_PAIR_TRIES = 5
const CHAT_TIMEOUT_MS = 110_000
const MAX_CHAT_TURNS = 40
const MAX_TASK_CHARS = 2000
const MAX_REPLY_CHARS = 700
/** How long she waits for a phone that dropped before coming back to the desktop */
const PHONE_GONE_MS = 2 * 60 * 1000
const SCREENSHOT_MAX_W = 1600
/** Files bigger than this aren't sent over the link (the phone decodes them in JavaScript) */
const MAX_FILE_BYTES = 15 * 1024 * 1024
const LIVE_MAX_W = 854

/** "Go to my phone" said to her on the PC (in the languages she speaks) */
const GO_TO_PHONE =
  /(?<!\p{L})(?:and[aá](?:te)?|ve(?:te)?|v[aá]|voy|volv[eé]|me\s+voy|vamos|pas[aá](?:te)?|salt[aá]|go|going|jump|move|hop|head|vai|geh|иди|перейди)(?!\p{L}).{0,25}(?<!\p{L})(?:celu(?:lar)?|tel[eé]fono|phone|m[oó]vil|smartphone|handy|cellulare|telefone|t[eé]l[eé]phone|portable|телефон)(?!\p{L})|スマホ.{0,6}(?:行|戻)|휴대폰.{0,6}가|去.{0,4}手机/iu

interface Device {
  /** base64 X25519 public key of the phone: what identifies it */
  pub: string
  id: string
  name: string
  platform: string
  pairedAt: number
  lastSeen: number
}

interface Store {
  enabled: boolean
  /** Where Capri lives: on the PC or on the phone (never both) */
  presence: Presence
  port: number
  publicKey: string
  /** The secret key, encrypted with the OS keychain when there is one */
  secretEnc?: string
  secretPlain?: string
  devices: Device[]
}

interface Pairing {
  code: string
  expiresAt: number
  tries: number
  qr: string
  hosts: string[]
}

interface Session {
  ws: WebSocket
  pub: string
  shared: Uint8Array
  device: Device | null
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const unb64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'base64'))
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Virtual adapters (WSL, VMs, VPNs) go last: the phone tries the addresses in order */
const VIRTUAL_ADAPTER = /vethernet|wsl|hyper-v|vmware|virtualbox|vbox|docker|loopback|tailscale|zerotier|hamachi|radmin|vpn|tap|tun/i

function lanHosts(): string[] {
  const found: { address: string; score: number }[] = []
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue
      let score = VIRTUAL_ADAPTER.test(name) ? 10 : 0
      if (a.address.startsWith('192.168.')) score += 0
      else if (a.address.startsWith('10.')) score += 1
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) score += 2
      else score += 5
      found.push({ address: a.address, score })
    }
  }
  return found.sort((x, y) => x.score - y.score).map((f) => f.address)
}

class PhoneLinkService {
  private store: Store | null = null
  private secret: Uint8Array | null = null
  private server: WebSocketServer | null = null
  private serverError: string | null = null
  private pairing: Pairing | null = null
  private pairingTimer: ReturnType<typeof setTimeout> | null = null
  private sessions = new Set<Session>()
  private taskRunning = false
  private chatsRunning = 0
  private phoneGoneTimer: ReturnType<typeof setTimeout> | null = null
  private live: { session: Session; active: boolean; acked: boolean } | null = null
  private stream = new ScreenStream()

  // ---------- storage ----------

  private file(): string {
    return path.join(app.getPath('userData'), STORE_FILE)
  }

  private load(): Store {
    if (this.store) return this.store
    let saved: Partial<Store> = {}
    try {
      saved = JSON.parse(fs.readFileSync(this.file(), 'utf8')) as Partial<Store>
    } catch {}
    let secret: Uint8Array | null = null
    try {
      if (saved.secretEnc && safeStorage.isEncryptionAvailable()) secret = unb64(safeStorage.decryptString(Buffer.from(saved.secretEnc, 'base64')))
      else if (saved.secretPlain) secret = unb64(saved.secretPlain)
    } catch (err) {
      console.warn('[PhoneLink] Could not read the saved key, making a new one (paired phones must pair again):', err)
    }
    const store: Store = {
      enabled: !!saved.enabled,
      presence: saved.presence === 'phone' ? 'phone' : 'pc',
      port: Number(saved.port) || LINK_DEFAULT_PORT,
      publicKey: saved.publicKey || '',
      devices: Array.isArray(saved.devices) ? saved.devices : []
    }
    if (!secret || secret.length !== nacl.box.secretKeyLength || !store.publicKey) {
      const kp = nacl.box.keyPair()
      secret = kp.secretKey
      store.publicKey = b64(kp.publicKey)
      // A new key: phones paired with the old one can't talk to this one
      store.devices = []
    }
    this.secret = secret
    this.store = store
    this.save()
    return store
  }

  private save(): void {
    const store = this.store
    if (!store || !this.secret) return
    const out: Store = { enabled: store.enabled, presence: store.presence, port: store.port, publicKey: store.publicKey, devices: store.devices }
    if (safeStorage.isEncryptionAvailable()) out.secretEnc = safeStorage.encryptString(b64(this.secret)).toString('base64')
    else out.secretPlain = b64(this.secret)
    try {
      fs.writeFileSync(this.file(), JSON.stringify(out, null, 2), { encoding: 'utf8', mode: 0o600 })
    } catch (err) {
      console.warn('[PhoneLink] Could not save:', err)
    }
  }

  // ---------- server ----------

  /** At launch: listens only if the user turned it on before (the first listen asks the firewall) */
  init(): void {
    const store = this.load()
    if (store.enabled) this.startServer()
    // She was on the phone when the app closed: until the phone shows up again she's on the desktop
    if (store.presence === 'phone') {
      store.presence = 'pc'
      this.save()
    }
    agentManager.addPromptInterceptor((prompt) => this.interceptGoToPhone(prompt))
    // "Show Capri" in the tray while she's on the phone brings her back here
    windowManager.setPhoneRecall(() => void this.movePresence('pc', consciousnessService.getPreferredLanguage(), true))
  }

  /**
   * While she lives on the phone the desktop goes quiet: no comments on what's on screen, no boredom
   * (opening things), no game reactions. All back when she returns
   */
  private desktopLife(on: boolean): void {
    try {
      if (on) {
        systemObserver.start()
        boredomService.start()
        proactiveDialogueService.start()
        gamePresenceService.start()
      } else {
        systemObserver.stop()
        boredomService.stop()
        proactiveDialogueService.stop()
        gamePresenceService.stop()
      }
      console.log(`[PhoneLink] Desktop reactions ${on ? 'resumed' : 'paused'} (Capri ${on ? 'is back' : 'is on the phone'})`)
    } catch (err) {
      console.warn('[PhoneLink] Could not pause or resume her desktop reactions:', err)
    }
  }

  /** Her fixed lines in the user's language, made once so they come out without waiting for the voice */
  private prewarmed = ''
  private prewarmLines(lang: string): void {
    if (this.prewarmed === lang) return
    this.prewarmed = lang
    const lines = (['arrive', 'leave', 'presArrive', 'presLeave'] as PhoneLine[]).map((k) => phoneLine(k, lang))
    void voiceService.prewarm(lines, 'phone lines').catch(() => undefined)
  }

  private startServer(): void {
    if (this.server) return
    const store = this.load()
    this.serverError = null
    const wss = new WebSocketServer({ host: '0.0.0.0', port: store.port, path: LINK_PATH, maxPayload: MAX_FRAME_BYTES })
    wss.on('connection', (ws, req) => this.onConnection(ws, req))
    wss.on('listening', () => {
      console.log(`[PhoneLink] Listening on port ${store.port}`)
      this.broadcastStatus()
    })
    wss.on('error', (err: NodeJS.ErrnoException) => {
      console.warn('[PhoneLink] Server error:', err.message)
      this.serverError = err.code === 'EADDRINUSE' ? 'port-busy' : err.message
      this.server = null
      try {
        wss.close()
      } catch {}
      this.broadcastStatus()
    })
    this.server = wss
  }

  private stopServer(): void {
    for (const s of this.sessions) s.ws.close()
    this.sessions.clear()
    this.server?.close()
    this.server = null
    this.broadcastStatus()
  }

  setEnabled(on: boolean): PhoneLinkStatus {
    const store = this.load()
    store.enabled = on
    this.save()
    if (on) this.startServer()
    else {
      this.cancelPairing()
      this.stopServer()
    }
    return this.status()
  }

  // ---------- pairing ----------

  async startPairing(): Promise<PhoneLinkStatus> {
    const store = this.load()
    if (!store.enabled) this.setEnabled(true)
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    const hosts = lanHosts()
    const invite = encodeInvite({ v: LINK_VERSION, hosts, port: store.port, key: store.publicKey, code, name: os.hostname() })
    const qr = await QRCode.toDataURL(invite, { errorCorrectionLevel: 'M', margin: 1, scale: 6, color: { dark: '#ff5f57', light: '#0b0708' } })
    this.pairing = { code, expiresAt: Date.now() + PAIR_CODE_TTL_MS, tries: 0, qr, hosts }
    if (this.pairingTimer) clearTimeout(this.pairingTimer)
    this.pairingTimer = setTimeout(() => this.cancelPairing(), PAIR_CODE_TTL_MS)
    this.broadcastStatus()
    return this.status()
  }

  cancelPairing(): PhoneLinkStatus {
    if (this.pairingTimer) clearTimeout(this.pairingTimer)
    this.pairingTimer = null
    if (this.pairing) {
      this.pairing = null
      this.broadcastStatus()
    }
    return this.status()
  }

  unpairDevice(id: string): PhoneLinkStatus {
    const store = this.load()
    const device = store.devices.find((d) => d.id === id)
    if (device) {
      store.devices = store.devices.filter((d) => d !== device)
      this.save()
      for (const s of this.sessions) if (s.pub === device.pub) s.ws.close()
      this.broadcastStatus()
    }
    return this.status()
  }

  private checkCode(given: string): LinkErrorCode | null {
    const p = this.pairing
    if (!p) return 'code-expired'
    if (Date.now() > p.expiresAt) {
      this.cancelPairing()
      return 'code-expired'
    }
    if (p.tries >= MAX_PAIR_TRIES) return 'too-many-tries'
    p.tries++
    const typed = String(given || '')
    if (/^\d{6}$/.test(typed) && timingSafeEqual(Buffer.from(typed), Buffer.from(p.code))) return null
    if (p.tries >= MAX_PAIR_TRIES) {
      this.cancelPairing()
      return 'too-many-tries'
    }
    return 'bad-code'
  }

  // ---------- connections ----------

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const from = req.socket.remoteAddress || '?'
    let session: Session | null = null
    const helloTimer = setTimeout(() => ws.close(), HELLO_TIMEOUT_MS)

    ws.on('message', (data) => {
      let frame: Frame
      try {
        frame = JSON.parse(String(data)) as Frame
      } catch {
        ws.close()
        return
      }
      if (!session) {
        clearTimeout(helloTimer)
        session = this.hello(ws, frame)
        if (!session) ws.close()
        return
      }
      const msg = frame.t === 'box' ? this.open(session, frame) : null
      if (!msg) {
        this.send(session, { type: 'error', code: 'bad-message' })
        return
      }
      void this.onMessage(session, msg, from).catch((err) => console.warn('[PhoneLink] Message failed:', err))
    })
    ws.on('close', () => {
      clearTimeout(helloTimer)
      if (session) {
        this.sessions.delete(session)
        if (this.live?.session === session) this.stopLive()
        this.broadcastStatus()
        this.watchPhoneGone()
      }
    })
    ws.on('error', () => undefined)
  }

  private hello(ws: WebSocket, frame: Frame): Session | null {
    const store = this.load()
    const reply: HelloFrame = { t: 'hello', v: LINK_VERSION, pub: store.publicKey, name: os.hostname() }
    ws.send(JSON.stringify(reply))
    if (frame.t !== 'hello' || frame.v !== LINK_VERSION || typeof frame.pub !== 'string') return null
    let phonePub: Uint8Array
    try {
      phonePub = unb64(frame.pub)
    } catch {
      return null
    }
    if (phonePub.length !== nacl.box.publicKeyLength || !this.secret) return null
    const session: Session = {
      ws,
      pub: frame.pub,
      shared: nacl.box.before(phonePub, this.secret),
      device: store.devices.find((d) => d.pub === frame.pub) || null
    }
    this.sessions.add(session)
    return session
  }

  private open(session: Session, frame: BoxFrame): PhoneMessage | null {
    try {
      const opened = nacl.box.open.after(unb64(frame.b), unb64(frame.n), session.shared)
      if (!opened) return null
      const msg = JSON.parse(Buffer.from(opened).toString('utf8')) as PhoneMessage
      return msg && typeof msg.type === 'string' ? msg : null
    } catch {
      return null
    }
  }

  private send(session: Session, msg: PcMessage): void {
    if (session.ws.readyState !== session.ws.OPEN) return
    const nonce = nacl.randomBytes(nacl.box.nonceLength)
    const sealed = nacl.box.after(Buffer.from(JSON.stringify(msg), 'utf8'), nonce, session.shared)
    const frame: BoxFrame = { t: 'box', n: b64(nonce), b: b64(sealed) }
    session.ws.send(JSON.stringify(frame))
  }

  private async onMessage(session: Session, msg: PhoneMessage, from: string): Promise<void> {
    const store = this.load()

    if (!session.device) {
      if (msg.type !== 'pair') {
        this.send(session, { type: 'error', code: 'not-paired' })
        session.ws.close()
        return
      }
      const problem = this.checkCode(msg.code)
      if (problem) {
        console.warn(`[PhoneLink] Pairing refused from ${from}: ${problem}`)
        this.send(session, { type: 'error', code: problem })
        session.ws.close()
        this.broadcastStatus()
        return
      }
      const device: Device = {
        pub: session.pub,
        id: `${Date.now().toString(36)}${randomInt(0, 1e9).toString(36)}`,
        name: String(msg.deviceName || 'Phone').slice(0, 60),
        platform: String(msg.platform || '').slice(0, 20),
        pairedAt: Date.now(),
        lastSeen: Date.now()
      }
      store.devices = [...store.devices.filter((d) => d.pub !== session.pub), device]
      this.save()
      session.device = device
      this.cancelPairing()
      console.log(`[PhoneLink] Paired with ${device.name} (${device.platform})`)
      this.send(session, { type: 'paired', pcName: os.hostname() })
      this.broadcastStatus()
      // Just paired: she goes to live in the phone (it shows her arriving when it says hello)
      void this.movePresence('phone', consciousnessService.getPreferredLanguage(), false)
      return
    }

    session.device.lastSeen = Date.now()
    switch (msg.type) {
      case 'pair':
        // Already paired (it scanned the QR again): fine
        this.send(session, { type: 'paired', pcName: os.hostname() })
        return
      case 'ping':
        this.clearPhoneGone()
        this.prewarmLines(consciousnessService.getPreferredLanguage())
        this.send(session, {
          type: 'welcome',
          pcName: os.hostname(),
          userName: getUserName(),
          lang: consciousnessService.getPreferredLanguage(),
          presence: store.presence,
          voice: this.voiceShare()
        })
        this.broadcastStatus()
        return
      case 'speak':
        return this.speak(session, msg.id, msg.text, msg.lang)
      case 'screenshot':
        return this.screenshot(session, msg.id)
      case 'screen.start':
        return this.startLive(session, msg.fps)
      case 'screen.stop':
        if (this.live?.session === session) this.stopLive()
        return
      case 'screen.ack':
        if (this.live?.session === session) this.live.acked = true
        return
      case 'presence':
        return this.movePresence(msg.where === 'phone' ? 'phone' : 'pc', msg.lang, false)
      case 'file.get':
        return this.sendFile(session, msg.id, String(msg.query || ''))
      case 'power':
        return this.power(session, msg.id, msg.action)
      case 'ask':
        return this.ask(session, msg.id, String(msg.text || ''))
      case 'chat':
        return this.chat(session, msg.id, msg.messages, !!msg.json)
      case 'task':
        return this.task(session, msg.id, msg.text)
      case 'unpair':
        store.devices = store.devices.filter((d) => d.pub !== session.pub)
        this.save()
        session.device = null
        session.ws.close()
        this.broadcastStatus()
        return
      default:
        this.send(session, { type: 'error', code: 'bad-message' })
    }
  }

  // ---------- what the phone asks for ----------

  /** The phone borrows her brain: one completion with the model she uses here */
  private async chat(session: Session, id: string, messages: ChatTurn[], json: boolean): Promise<void> {
    if (!Array.isArray(messages) || !messages.length || this.chatsRunning >= 2) {
      this.send(session, { type: 'error', code: messages?.length ? 'busy' : 'bad-message', id })
      return
    }
    const clean = messages
      .slice(-MAX_CHAT_TURNS)
      .filter((m) => m && ['system', 'user', 'assistant'].includes(m.role) && typeof m.content === 'string')
      .map((m) => ({ role: m.role, content: m.content.slice(0, 12000) }))
    this.chatsRunning++
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS)
    try {
      if (!isCloudMode()) await ollamaService.ensureRunning()
      const res = await llmFetch('http://127.0.0.1:11434/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // No response_format: not every provider takes it, and the phone reads JSON even inside fences
        body: JSON.stringify({ model: getLocalModel(), messages: clean, stream: false, temperature: json ? 0.4 : 0.7 }),
        signal: controller.signal
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
      const data = (await res.json()) as { choices?: { message?: { content?: string } }[] }
      this.send(session, { type: 'chat.reply', id, text: String(data.choices?.[0]?.message?.content || '') })
    } catch (err) {
      console.warn('[PhoneLink] Chat for the phone failed:', err)
      this.send(session, { type: 'error', code: 'brain', id, detail: err instanceof Error ? err.message.slice(0, 200) : String(err) })
    } finally {
      clearTimeout(timer)
      this.chatsRunning--
    }
  }

  /**
   * She jumps from the phone to the desktop (the portal glitch), does it like anything said to her
   * here, and goes back once she's done saying it
   */
  private async task(session: Session, id: string, text: string): Promise<void> {
    const request = String(text || '').trim().slice(0, MAX_TASK_CHARS)
    if (!request) {
      this.send(session, { type: 'error', code: 'bad-message', id })
      return
    }
    if (this.taskRunning || agentManager.getStatus().isRunning) {
      this.send(session, { type: 'error', code: 'busy', id })
      return
    }
    this.taskRunning = true
    const store = this.load()
    const deviceName = session.device?.name || 'phone'
    console.log(`[PhoneLink] Task from ${deviceName}: "${request.slice(0, 120)}"`)
    this.send(session, { type: 'task.started', id })

    let said = ''
    let failed = ''
    const onEvent = (ev: AgentEventPayload): void => {
      if (ev.source === 'editor') return
      if (ev.type === 'assistant.delta' && ev.text) {
        said += ev.text
        const line = ev.text.replace(/\s+/g, ' ').trim()
        if (line) this.send(session, { type: 'task.progress', id, text: line.slice(0, 160) })
      } else if (ev.type === 'tool.started' && ev.toolName) {
        this.send(session, { type: 'task.progress', id, tool: ev.toolName })
      } else if (ev.type === 'session.error' && ev.error) {
        failed = ev.error
      }
    }

    const lang = String(text ? detectLanguage(request) : '') || undefined
    const sayLang = lang && lang !== 'unknown' ? lang : consciousnessService.getPreferredLanguage()
    try {
      windowManager.phoneVisitStart()
      // Let her land, and say why she's here
      await sleep(950)
      // Only when she really comes over from the phone (on the PC already, she just does it)
      if (store.presence === 'phone' || windowManager.isOnPhone()) {
        this.say('arrive', sayLang)
        // She does it only once she's said why she came
        await windowManager.waitForSpeech(8000, 15000)
      }
      agentManager.on('agent-event', onEvent)
      try {
        await agentManager.sendPrompt(request, os.homedir(), undefined, 'pet')
      } catch (err) {
        failed = err instanceof Error ? err.message : String(err)
      } finally {
        agentManager.off('agent-event', onEvent)
      }
      // She says her answer here too: leave once it's been said (roughly)
      const reply = said.replace(/\s+/g, ' ').trim()
      // Her answer is said when the prompt ends: she finishes it before anything else
      if (reply) await windowManager.waitForSpeech(9000, 40000)
      // Only when she goes back: if she was already on the desktop she stays
      if (store.presence === 'phone' || windowManager.isOnPhone()) {
        this.say('leave', sayLang)
        await windowManager.waitForSpeech(8000, 15000)
      }
      await windowManager.phoneVisitEnd()
      this.send(session, { type: 'task.done', id, ok: !failed, text: (reply || failed).slice(0, MAX_REPLY_CHARS) })
    } finally {
      this.taskRunning = false
    }
  }

  // ---------- where she lives ----------

  private say(line: PhoneLine, lang: string | undefined): void {
    agentManager.setCompanionSpeech(phoneLine(line, lang), 4500, true)
  }

  private phoneOnline(): Session | null {
    for (const s of this.sessions) if (s.device) return s
    return null
  }

  /**
   * She moves: to the phone (glitches off the desktop) or back to the PC (glitches on). `tellPhone`
   * when the move was asked on the PC, so the phone shows her arriving or leaving too.
   */
  private async movePresence(where: Presence, lang: string | undefined, tellPhone: boolean): Promise<void> {
    const store = this.load()
    if (store.presence === where && windowManager.isOnPhone() === (where === 'phone')) return
    store.presence = where
    this.save()
    this.broadcastStatus()
    console.log(`[PhoneLink] Capri moves to the ${where}`)
    if (where === 'phone') {
      this.say('presLeave', lang)
      // Gone only after saying goodbye
      await windowManager.waitForSpeech(8000, 15000)
      if (tellPhone) for (const s of this.sessions) if (s.device) this.send(s, { type: 'presence', where: 'phone' })
      await windowManager.setOnPhone(true)
      this.desktopLife(false)
    } else {
      await windowManager.setOnPhone(false)
      this.desktopLife(true)
      if (tellPhone) for (const s of this.sessions) if (s.device) this.send(s, { type: 'presence', where: 'pc' })
      this.say('presArrive', lang)
    }
  }

  /** "Go to my phone" said to her on the desktop */
  private interceptGoToPhone(prompt: string): boolean {
    if (this.taskRunning || !GO_TO_PHONE.test(prompt) || prompt.length > 120) return false
    const lang = detectLanguage(prompt)
    const sayLang = lang !== 'unknown' ? lang : consciousnessService.getPreferredLanguage()
    if (!this.phoneOnline()) {
      this.say('noPhone', sayLang)
      return true
    }
    void this.movePresence('phone', sayLang, true)
    return true
  }

  private clearPhoneGone(): void {
    if (this.phoneGoneTimer) clearTimeout(this.phoneGoneTimer)
    this.phoneGoneTimer = null
  }

  /** The phone dropped while she lived there: after a while with no phone she comes back */
  private watchPhoneGone(): void {
    if (this.load().presence !== 'phone' || this.phoneOnline()) return
    this.clearPhoneGone()
    this.phoneGoneTimer = setTimeout(() => {
      this.phoneGoneTimer = null
      if (this.phoneOnline() || this.load().presence !== 'phone') return
      void this.movePresence('pc', consciousnessService.getPreferredLanguage(), false).then(() => this.say('phoneGone', consciousnessService.getPreferredLanguage()))
    }, PHONE_GONE_MS)
  }

  /** Her voice settings, so the phone sounds the same when the PC is off (only inside the sealed link) */
  private voiceShare(): VoiceShare | undefined {
    try {
      const cfg = voiceService.getConfig() || {}
      const share: VoiceShare = {
        provider: String(cfg.provider || 'edge-tts'),
        edge: { voice: String(cfg.active_voice || 'en-US-AriaNeural'), voiceEs: cfg.voice_es ? String(cfg.voice_es) : undefined, pitch: cfg.pitch ? String(cfg.pitch) : undefined, rate: cfg.rate ? String(cfg.rate) : undefined }
      }
      const fish = cfg.fish_audio || {}
      if (voiceService.isFishAudioActive() && fish.api_key) {
        share.fish = { apiKey: String(fish.api_key), referenceId: fish.reference_id ? String(fish.reference_id) : undefined, model: fish.model ? String(fish.model) : undefined, latency: fish.latency ? String(fish.latency) : undefined }
      }
      return share
    } catch {
      return undefined
    }
  }

  // ---------- her voice, screenshots and the live screen ----------

  /** A line in her voice, made with whatever engine she uses here */
  private async speak(session: Session, id: string, text: string, lang?: string): Promise<void> {
    try {
      const res = await voiceService.synthesize(String(text || '').slice(0, 1200), lang, { silent: true })
      const url = res.audioDataUrl || ''
      const comma = url.indexOf(',')
      if (!res.success || comma < 0) throw new Error(res.error || 'no audio')
      const mime = url.slice(5, url.indexOf(';')) || 'audio/mpeg'
      this.send(session, { type: 'speak.audio', id, data: url.slice(comma + 1), mime })
    } catch (err) {
      this.send(session, { type: 'error', code: 'voice', id, detail: err instanceof Error ? err.message.slice(0, 200) : String(err) })
    }
  }

  private async grabScreen(maxWidth: number, quality: number): Promise<{ data: string; width: number; height: number }> {
    const display = screen.getPrimaryDisplay()
    const { width, height } = display.size
    const scale = Math.min(1, maxWidth / Math.max(1, width * display.scaleFactor))
    const size = { width: Math.round(width * display.scaleFactor * scale), height: Math.round(height * display.scaleFactor * scale) }
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size })
    const source = sources.find((s) => s.display_id === String(display.id)) || sources[0]
    if (!source || source.thumbnail.isEmpty()) throw new Error('no screen')
    const img = source.thumbnail
    const real = img.getSize()
    return { data: img.toJPEG(quality).toString('base64'), width: real.width, height: real.height }
  }

  private async screenshot(session: Session, id: string): Promise<void> {
    try {
      const shot = await this.grabScreen(SCREENSHOT_MAX_W, 80)
      this.send(session, { type: 'screenshot.image', id, ...shot })
    } catch (err) {
      this.send(session, { type: 'error', code: 'screen', id, detail: err instanceof Error ? err.message : String(err) })
    }
  }

  /** The phone watches the screen: a frame every so often, one viewer at a time */
  /**
   * The phone watches the screen: frames from a running video capture, paced to the fps asked for,
   * and skipped while the Wi-Fi is still sending the previous one (so it never piles up)
   */
  private startLive(session: Session, fps?: number): void {
    this.stopLive()
    const rate = Math.min(12, Math.max(1, Number(fps) || 8))
    const every = Math.round(1000 / rate)
    const live = { session, active: true, acked: true }
    this.live = live
    const ws = session.ws as WebSocket & { bufferedAmount: number }
    const loop = async (): Promise<void> => {
      const useStream = await this.stream.start(rate)
      console.log(`[PhoneLink] Live screen to ${session.device?.name || 'phone'} at ${rate} fps (${useStream ? 'video capture' : 'thumbnails'})`)
      while (live.active && this.live === live && ws.readyState === ws.OPEN) {
        const t0 = Date.now()
        if (ws.bufferedAmount < 300_000) {
          try {
            const frame = useStream ? await this.stream.grab(LIVE_MAX_W, 0.5) : await this.grabScreen(LIVE_MAX_W, 50)
            if (frame && live.active) {
              live.acked = false
              this.send(session, { type: 'screen.frame', ...frame })
            }
          } catch {
            // a frame lost, the next one comes
          }
        }
        // One frame at a time: the next only once the phone has shown this one (it decodes them in
        // JavaScript, and too many at once froze it). An ack lost doesn't stall it for long
        const sentAt = Date.now()
        while (live.active && !live.acked && Date.now() - sentAt < 1500) await sleep(15)
        await sleep(Math.max(15, every - (Date.now() - t0)))
      }
    }
    void loop()
  }

  private stopLive(): void {
    if (!this.live) return
    this.live.active = false
    this.live = null
    this.stream.stop()
  }

  /**
   * Something said on the phone that the phone doesn't handle: her desktop agent takes it with all its
   * commands (games, apps, memory, macros...) or answers it, without her showing up or talking here
   */
  private async ask(session: Session, id: string, text: string): Promise<void> {
    const request = text.trim().slice(0, MAX_TASK_CHARS)
    if (!request) {
      this.send(session, { type: 'error', code: 'bad-message', id })
      return
    }
    if (this.taskRunning || agentManager.getStatus().isRunning) {
      this.send(session, { type: 'error', code: 'busy', id })
      return
    }
    this.taskRunning = true
    let said = ''
    let acted = false
    const onEvent = (ev: AgentEventPayload): void => {
      if (ev.source !== 'phone') return
      if (ev.type === 'assistant.delta' && ev.text) said += ev.text
      else if (ev.type === 'tool.started' && ev.toolName) {
        acted = true
        this.send(session, { type: 'task.progress', id, tool: ev.toolName })
      }
    }
    agentManager.on('agent-event', onEvent)
    try {
      await agentManager.sendPrompt(request, os.homedir(), undefined, 'phone')
      this.send(session, { type: 'ask.reply', id, text: said.replace(/\s+/g, ' ').trim().slice(0, 2000), acted })
    } catch (err) {
      this.send(session, { type: 'error', code: 'brain', id, detail: err instanceof Error ? err.message.slice(0, 200) : String(err) })
    } finally {
      agentManager.off('agent-event', onEvent)
      this.taskRunning = false
    }
  }

  /** Off, restart, sleep, lock or cancel, asked from the phone */
  private async power(session: Session, id: string, action: PowerAction): Promise<void> {
    if (!['shutdown', 'restart', 'sleep', 'lock', 'cancel'].includes(action)) {
      this.send(session, { type: 'error', code: 'bad-message', id })
      return
    }
    console.log(`[PhoneLink] Power: ${action} (asked by ${session.device?.name || 'the phone'})`)
    try {
      if (action === 'sleep' || action === 'lock') {
        // Answered first: once asleep or locked the answer might not get out
        this.send(session, { type: 'power.ok', id, action, delay: 0 })
        await sleep(700)
        await powerAction(action)
        return
      }
      const delay = await powerAction(action)
      this.send(session, { type: 'power.ok', id, action, delay })
    } catch (err) {
      this.send(session, { type: 'error', code: 'bad-message', id, detail: err instanceof Error ? err.message : String(err) })
    }
  }

  /** A file the phone asked for by name: found in the user's folders and sent sealed like everything else */
  private async sendFile(session: Session, id: string, query: string): Promise<void> {
    const q = query.trim().slice(0, 200)
    if (!q) {
      this.send(session, { type: 'error', code: 'bad-message', id })
      return
    }
    try {
      const file = await findFile(q)
      if (!file) {
        this.send(session, { type: 'error', code: 'not-found', id, detail: q })
        return
      }
      if (file.size > MAX_FILE_BYTES) {
        this.send(session, { type: 'error', code: 'too-big', id, detail: `${file.name}|${Math.ceil(file.size / 1e6)}|${MAX_FILE_BYTES / 1e6}` })
        return
      }
      const data = await fs.promises.readFile(file.path)
      console.log(`[PhoneLink] Sending ${file.name} (${Math.round(file.size / 1024)} KB) to ${session.device?.name || 'the phone'}`)
      this.send(session, { type: 'file.data', id, name: file.name, mime: mimeOf(file.name), size: file.size, path: file.path, data: data.toString('base64') })
    } catch (err) {
      this.send(session, { type: 'error', code: 'not-found', id, detail: err instanceof Error ? err.message : String(err) })
    }
  }

  // ---------- status for Settings ----------

  status(): PhoneLinkStatus {
    const store = this.load()
    const online = new Set([...this.sessions].filter((s) => s.device).map((s) => s.pub))
    const p = this.pairing && Date.now() < this.pairing.expiresAt ? this.pairing : null
    return {
      enabled: store.enabled,
      running: !!this.server && !this.serverError,
      error: this.serverError,
      port: store.port,
      pcName: os.hostname(),
      hosts: p?.hosts || lanHosts(),
      pairing: p ? { code: p.code, expiresAt: p.expiresAt, qr: p.qr } : null,
      presence: store.presence,
      devices: store.devices.map((d) => ({ id: d.id, name: d.name, platform: d.platform, pairedAt: d.pairedAt, lastSeen: d.lastSeen, online: online.has(d.pub) }))
    }
  }

  private broadcastStatus(): void {
    windowManager.broadcast(IPC_CHANNELS.PHONE_LINK_STATUS, this.status())
  }

  registerHandlers(): void {
    ipcMain.handle(IPC_CHANNELS.PHONE_LINK_GET, () => this.status())
    ipcMain.handle(IPC_CHANNELS.PHONE_LINK_ENABLE, (_e, on: unknown) => this.setEnabled(on === true))
    ipcMain.handle(IPC_CHANNELS.PHONE_LINK_PAIR, () => this.startPairing())
    ipcMain.handle(IPC_CHANNELS.PHONE_LINK_CANCEL, () => this.cancelPairing())
    ipcMain.handle(IPC_CHANNELS.PHONE_LINK_UNPAIR, (_e, id: unknown) => this.unpairDevice(String(id || '')))
    ipcMain.handle(IPC_CHANNELS.PHONE_LINK_MOVE, async (_e, where: unknown) => {
      const lang = consciousnessService.getPreferredLanguage()
      if (where === 'phone' && !this.phoneOnline()) this.say('noPhone', lang)
      else await this.movePresence(where === 'phone' ? 'phone' : 'pc', lang, true)
      return this.status()
    })
  }

  shutdown(): void {
    this.cancelPairing()
    this.stopLive()
    this.clearPhoneGone()
    this.stopServer()
  }
}

export const phoneLinkService = new PhoneLinkService()
