import { recommendedLocalModel } from '../../shared/platform-policy'
/**
 * First-run setup: Python voice environment, FFmpeg, Ollama and the local models.
 * Downloads go through winget / pip and stream their output to the onboarding window.
 * When winget is missing or fails (fresh or stripped-down Windows), the official installers
 * are downloaded directly and run silently, so a PC with nothing installed still works.
 * On Linux, FFmpeg and Ollama are unpacked into the app's own folder with no password; only what
 * has to be a system package (Python) goes through the package manager and its password prompt.
 */

import { getStorageRoot, ollamaModelsDir, programDirs, setStorageRoot, storageDir } from './storage-location'
import { copyTree, dirSize, isInside, MovePlan, planMove, samePath } from './storage-move'
import { app, dialog } from 'electron'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { spawn, execFile } from 'child_process'
import { huggingFaceEnv, huggingFaceHome, speechModelsDir, voiceDataDir, localFfmpegPath, pythonEnvDir, scriptPath, toolsDir, venvPython } from './app-paths'
import { findOnPath, isMac, isWindows, killProcesses, linuxInstallCommand, linuxPackageManager } from './platform'
import { ollamaService } from './ollama-service'
import { voiceService } from './voice-service'
import { createHash } from 'crypto'
import { effectiveQwenSize, normalizeQwenConfig, qwenDownloadBytes, qwenDownloadSize, qwenModelFolder, type QwenTtsConfig } from '../../shared/qwen-tts'
import { consciousnessService } from './consciousness-service'
import { isCloudMode } from './llm-gateway'
import { windowManager } from '../windows/window-manager'
import { localizeLine } from '../../shared/lines'
import { getUserName } from './user-profile'
import { createSetupLogMirror } from './setup-log-mirror'
import { canCreateSymlink, freeBytesAt, venvArgsFor } from './fs-capabilities'
import { materializeLinks, parseTarLinks } from './archive-links'

export type SetupStep = 'python' | 'ffmpeg' | 'ollama' | 'model' | 'persona' | 'whisper' | 'vision' | 'qwen3tts'

export interface SetupStatus {
  python: { systemPython: string | null; envReady: boolean }
  ffmpeg: boolean
  ollama: { installed: boolean; running: boolean; models: string[] }
  model: boolean
  persona: boolean
  recommendedModel: string
  /** A model that sees is installed, for watching the screen and the scanner */
  vision: boolean
  recommendedVision: string
}

export const DEFAULT_MODEL = recommendedLocalModel(process.platform, os.totalmem())

/**
 * The model she sees the screen with. Qwen3-VL 8B reads drawings, small text and games far better
 * (~6 GB, wants 16 GB of RAM); Gemma 3 4B is lighter and quicker (~3.3 GB) for smaller PCs
 */
export const DEFAULT_VISION_MODEL = os.totalmem() >= 15 * 1024 ** 3 ? 'qwen3-vl:8b' : 'gemma3:4b'
const VISION_MODEL_NAME = /llava|vision|-vl\b|vl:|qwen2\.5vl|minicpm-v|moondream|bakllava|cogvlm|^gemma3(?::(?!1b)|$)|llama4/i

// Linux distros move to new versions quickly: the voice packages were checked on 3.14 there
const SUPPORTED_PYTHON = isMac ? /Python 3\.11\./ : isWindows ? /Python 3\.(1[0-3])/ : /Python 3\.(1[0-4])/

/** Direct-download fallbacks used when winget is not available */
const PYTHON_INSTALLER_URL = 'https://www.python.org/ftp/python/3.11.9/python-3.11.9-amd64.exe'
const OLLAMA_INSTALLER_URL = 'https://ollama.com/download/OllamaSetup.exe'
const FFMPEG_ZIP_URL = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'

const LINUX_ARCH = process.arch === 'arm64' ? 'arm64' : 'amd64'
const LINUX_OLLAMA_URL = `https://ollama.com/download/ollama-linux-${LINUX_ARCH}.tar.zst`
const LINUX_OLLAMA_SCRIPT = 'curl -fsSL https://ollama.com/install.sh | sh'
const LINUX_FFMPEG_URL = `https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux${process.arch === 'arm64' ? 'arm64' : '64'}-gpl.tar.xz`

type Logger = (step: SetupStep | 'storage', line: string) => void

/** What `capri_voice.py check-qwen --part env` found out about the Python side of Qwen3-TTS */
interface QwenEnvReport {
  ready: boolean
  reason: string
  /** Distribution names that are not installed, wrong versions, and imports that fail */
  missing: string[]
  wrong: string[]
  broken: string[]
  /** pip requirements that would repair it */
  fix: string[]
  device: string
  torch: string
  note: string
}

/**
 * Every setup line also goes to the main process console: the terminal of a dev run prints it and
 * the bug report copies it. The window that started the step still gets every line through `log`.
 */
const mirrorToConsole = createSetupLogMirror((level, text) => console[level](text))

function withConsoleMirror(log: Logger): Logger {
  return (step, line) => {
    try {
      mirrorToConsole(step, line)
    } catch {
      // Logging never breaks a setup step
    }
    log(step, line)
  }
}

/**
 * Windows answers "access denied" (Node: spawn EPERM) or "in use" (EBUSY) while an antivirus is still
 * scanning a program that was just downloaded, or while the download's file is not closed yet. That
 * passes in a few seconds, so she tries again before giving up, and then says which program it was.
 */
const BLOCKED = new Set(['EPERM', 'EACCES', 'EBUSY'])

async function run(cmd: string, args: string[], onLine: (l: string) => void, opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    const result = await runOnce(cmd, args, onLine, opts)
    if (typeof result === 'number') return result
    if (!BLOCKED.has(result) || attempt >= 5) {
      onLine(`error: spawn ${result} (${cmd})`)
      if (BLOCKED.has(result)) onLine(`Windows did not let Capri start ${path.basename(cmd)}. An antivirus, Smart App Control or a folder protection may be blocking it: allow it there, or run the setup with Capri opened as administrator.`)
      return 1
    }
    onLine(`${path.basename(cmd)} is still locked (${result}), probably by the antivirus scanning it. Trying again...`)
    await new Promise((r) => setTimeout(r, attempt * 2000))
  }
}

/** The exit code, or the error code when the program could not even start */
function runOnce(cmd: string, args: string[], onLine: (l: string) => void, opts: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<number | string> {
  return new Promise((resolve) => {
    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn(cmd, args, { windowsHide: true, cwd: opts.cwd, env: opts.env || process.env })
    } catch (err: any) {
      // EPERM and EBUSY come out of spawn() itself, not as an error event
      resolve(String(err?.code || 'EPERM'))
      return
    }
    const feed = (buf: Buffer) =>
      buf
        .toString()
        .split(/\r?\n|\r/)
        .map((l) => l.trim())
        .filter(Boolean)
        .forEach(onLine)
    proc.stdout?.on('data', feed)
    proc.stderr?.on('data', feed)
    proc.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code && BLOCKED.has(err.code)) return resolve(err.code)
      onLine(`error: ${err.message}`)
      resolve(1)
    })
    proc.on('close', (code) => resolve(code ?? 1))
  })
}

function quick(cmd: string, args: string[], timeoutMs = 8000, env?: NodeJS.ProcessEnv): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { windowsHide: true, timeout: timeoutMs, ...(env ? { env } : {}) }, (err, stdout, stderr) => {
        resolve({ ok: !err, out: `${stdout || ''}${stderr || ''}`.trim() })
      })
    } catch (err: any) {
      // EPERM and EBUSY can throw synchronously from spawn() on Windows (e.g. Microsoft Store aliases)
      resolve({ ok: false, out: String(err?.code || err?.message || err) })
    }
  })
}

export class SetupService {
  private static instance: SetupService
  private busy = false
  /** Whether qwen_tts imports in the voice environment: slow to ask, so the answer is kept for a moment */
  private qwenPackages: { ok: boolean; reason: string; at: number } | null = null
  /** The last "not ready" reason that was logged, so asking again does not repeat it */
  private lastQwenReason = ''

  public static getInstance(): SetupService {
    if (!SetupService.instance) SetupService.instance = new SetupService()
    return SetupService.instance
  }

  // Detection

  /** A real Python 3.10-3.13 (the Microsoft Store "python" alias doesn't count) */
  private async findSystemPython(): Promise<string | null> {
    if (isMac) {
      for (const py of [findOnPath('python3.11'), '/opt/homebrew/opt/python@3.11/bin/python3.11', '/Library/Frameworks/Python.framework/Versions/3.11/bin/python3.11'].filter((p): p is string => !!p)) {
        const result = await quick(py, ['--version'])
        if (result.ok && SUPPORTED_PYTHON.test(result.out)) return py
      }
      return null
    }
    if (!isWindows) {
      for (const cmd of ['python3.12', 'python3.11', 'python3.13', 'python3.10', 'python3.14', 'python3', 'python']) {
        const r = await quick(cmd, ['--version'])
        if (r.ok && SUPPORTED_PYTHON.test(r.out)) return cmd
      }
      return null
    }
    const candidates: [string, string[]][] = [
      ['py', ['-3.11', '--version']],
      ['py', ['-3.12', '--version']],
      ['py', ['-3.10', '--version']],
      ['py', ['-3.13', '--version']],
      ['python', ['--version']]
    ]
    for (const [cmd, args] of candidates) {
      const r = await quick(cmd, args)
      if (r.ok && SUPPORTED_PYTHON.test(r.out)) return cmd === 'py' ? `py ${args[0]}` : cmd
    }
    // Fresh install not yet on PATH (per-user or all-users location)
    for (const v of ['Python311', 'Python312', 'Python313', 'Python310']) {
      const places = [
        ...programDirs('Python').map((dir) => path.join(dir, 'python.exe')),
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', v, 'python.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', v, 'python.exe')
      ]
      for (const p of places) if (fs.existsSync(p)) return p
    }
    return null
  }

  /**
   * Her voice lives in an environment made by the first-run setup, which can be skipped or fail
   * halfway. If it's missing she rebuilds it by herself in the background. She doesn't install
   * Python without asking: that stays in the setup.
   */
  public async repairVoiceEnv(): Promise<void> {
    if (!app.isPackaged || this.busy || (await this.voiceEnvReady())) return
    if (!(await this.findSystemPython())) {
      console.warn('[Setup] The voice environment is missing and this PC has no Python: run the setup again.')
      return
    }
    this.busy = true
    console.log('[Setup] The voice environment is missing or incomplete, rebuilding it...')
    try {
      // No password prompts out of nowhere: on Linux a missing system package waits for the setup
      const ok = await this.installVoiceEnv((_step, line) => console.log(`[Setup] ${line}`), false)
      console.log(ok ? '[Setup] Voice environment ready.' : '[Setup] The voice environment is still incomplete.')
      if (ok) voiceService.restartWorker()
    } finally {
      this.busy = false
    }
  }

  /**
   * What's still missing for her to work. With Ollama closed its models can't be read, and that
   * doesn't mean they're gone, so only a missing Ollama counts then. Any local model is enough: the
   * user may have chosen another one.
   */
  public async missingSetup(): Promise<SetupStep[]> {
    const s = await this.getStatus()
    const missing: SetupStep[] = []
    if (!s.python.envReady) missing.push('python')
    if (!s.ffmpeg) missing.push('ffmpeg')
    if (!isCloudMode()) {
      if (!s.ollama.installed) missing.push('ollama')
      else if (s.ollama.running && s.ollama.models.length === 0) missing.push('model')
    }
    return missing
  }

  /**
   * New location for what's installed from now on. What's already somewhere else stays there and
   * keeps working. Ollama is told too: the copy that starts with Windows would otherwise keep
   * filling the old disk.
   */
  public async changeStorage(root: string | null): Promise<void> {
    const previous = getStorageRoot()
    setStorageRoot(root)
    if (root) fs.mkdirSync(root, { recursive: true })
    if (!root) await this.forgetOllamaFolder(previous)
    await this.pointOllamaAtStorage()
    console.log(`[Setup] Requirements will go to ${root || 'the default folders'}`)
  }

  /** Back to the default folders: Ollama stops being told to use the folder she gave it */
  private async forgetOllamaFolder(previousRoot: string | null): Promise<void> {
    const current = process.env.OLLAMA_MODELS
    if (!isWindows || !previousRoot || !current || !isInside(current, previousRoot)) return
    delete process.env.OLLAMA_MODELS
    await quick('reg', ['delete', 'HKCU\\Environment', '/v', 'OLLAMA_MODELS', '/f'])
  }

  /**
   * The Ollama program, when it can go somewhere else. Not one in Program Files: that one needs
   * administrator rights and isn't hers.
   */
  private movableOllamaProgram(root: string | null): { from: string; to: string } | null {
    if (!isWindows) return null
    const binary = ollamaService.findOllamaBinary()
    if (!binary) return null
    const from = path.dirname(binary)
    if (path.basename(from).toLowerCase() !== 'ollama') return null
    for (const protectedDir of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (protectedDir && isInside(from, protectedDir)) return null
    }
    return { from, to: root ? path.join(root, 'Ollama') : path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama') }
  }

  /** What moving there would take, for the user to confirm */
  public planStorageMove(root: string | null): Promise<MovePlan> {
    return planMove(root, this.movableOllamaProgram(root))
  }

  /**
   * Takes what's already installed to a new location. Nothing old is deleted until the copies are
   * complete and the location has changed: if a copy fails, she stays exactly as she was.
   */
  public async moveStorage(root: string | null, windowLog: Logger): Promise<boolean> {
    const log = withConsoleMirror(windowLog)
    if (this.busy) {
      log('storage', 'Another setup step is still running...')
      return false
    }
    this.busy = true
    const say = (line: string) => log('storage', line)
    let stopped = false
    const resume = async () => {
      if (!stopped) return
      voiceService.restartWorker()
      if (!isCloudMode()) await ollamaService.ensureRunning()
    }
    try {
      const plan = await this.planStorageMove(root)
      if (plan.invalid || !plan.enoughSpace) {
        say(plan.invalid ? "That folder is inside what's being moved." : 'There is not enough free space there.')
        return false
      }
      if (!plan.items.length && !plan.ollamaProgram) {
        await this.changeStorage(root)
        return true
      }

      if(isMac && plan.items.some(item=>item.kind==='models') && !ollamaService.servingModelsDir()) {
        const external=await fetch('http://127.0.0.1:11434/',{signal:AbortSignal.timeout(1200)}).then(r=>r.ok).catch(()=>false)
        if(external) {say('Quit standalone Ollama before moving its Capri-managed model folder. No files were changed.');return false}
      }
      // Their files stay open while they run, and Windows wouldn't let them be deleted
      say('Closing Ollama and her hearing while everything moves...')
      stopped = true
      voiceService.stopServer()
      if (isWindows) {
        await quick('taskkill', ['/IM', 'ollama app.exe', '/F'])
        await quick('taskkill', ['/IM', 'ollama.exe', '/F'])
      } else if(isMac) {
        await ollamaService.stop() // only a server Capri owns; do not kill unrelated Mac processes
      } else {
        killProcesses(['ollama'])
      }
      await new Promise((r) => setTimeout(r, 1500))

      const toCopy = plan.items.reduce((sum, i) => sum + i.bytes, 0)
      let copied = 0
      let lastPct = -10
      const created: string[] = []
      try {
        for (const item of plan.items) {
          say(`Copying ${item.from} to ${item.to}`)
          if (!fs.existsSync(item.to)) created.push(item.to)
          await copyTree(item.from, item.to, (n) => {
            copied += n
            const pct = toCopy ? Math.floor((copied / toCopy) * 100) : 100
            if (pct >= lastPct + 10) {
              lastPct = pct
              say(`${pct}% (${(copied / 1048576).toFixed(0)} / ${(toCopy / 1048576).toFixed(0)} MB)`)
            }
          })
        }
      } catch (err: any) {
        say(`The copy failed, nothing was moved: ${err?.message || err}`)
        for (const dir of created) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})
        await resume()
        return false
      }

      // A voice environment doesn't always survive being moved. Better to know before relying on it
      const movedEnv = plan.items.find((i) => i.kind === 'voiceEnv')
      let rebuildEnv = false
      if (movedEnv) {
        const py = isWindows ? path.join(movedEnv.to, 'Scripts', 'python.exe') : path.join(movedEnv.to, 'bin', 'python')
        if (!(await quick(py, ['-c', 'import edge_tts, faster_whisper'], 60000)).ok) {
          say('The voice environment needs rebuilding in the new location.')
          await fs.promises.rm(movedEnv.to, { recursive: true, force: true }).catch(() => {})
          rebuildEnv = true
        }
      }

      const previous = getStorageRoot()
      setStorageRoot(root)
      if (root) fs.mkdirSync(root, { recursive: true })
      if (!root) await this.forgetOllamaFolder(previous)

      if (plan.ollamaProgram) {
        // By its installer: Windows has it registered, and it updates itself from that folder
        const { from, to } = plan.ollamaProgram
        say(`Reinstalling the Ollama program in ${to}`)
        await this.installOllamaDirect(log, to)
        if (fs.existsSync(path.join(to, 'ollama.exe'))) {
          await quick('taskkill', ['/IM', 'ollama app.exe', '/F'])
          await quick('taskkill', ['/IM', 'ollama.exe', '/F'])
          await fs.promises.rm(from, { recursive: true, force: true }).catch(() => say(`Couldn't delete ${from}, you can do it by hand.`))
        } else {
          say(`The Ollama program couldn't be moved, it stays in ${from} and keeps working.`)
        }
      }
      await this.pointOllamaAtStorage()

      if (rebuildEnv && !(await this.installVoiceEnv(log, false))) {
        // Never delete the usable old environment if rebuilding at the destination failed.
        setStorageRoot(previous)
        await this.pointOllamaAtStorage()
        say('Voice setup failed at the new location. The previous location and files have been retained.')
        await resume()
        return false
      }

      for (const item of plan.items) {
        await fs.promises.rm(item.from, { recursive: true, force: true }).catch(() => say(`Couldn't delete ${item.from}, you can do it by hand.`))
      }
      if (previous && !samePath(previous, root || '')) {
        await fs.promises.rm(path.join(previous, 'pip-cache'), { recursive: true, force: true }).catch(() => {})
        // Only if nothing's left: Python and any other program stay in it
        await fs.promises.rmdir(previous).catch(() => {})
      }

      await resume()
      say('Done.')
      return true
    } catch (err: any) {
      say(`error: ${err?.message || err}`)
      await resume()
      return false
    } finally {
      this.busy = false
    }
  }

  /** Ollama starts with Windows on its own, so it has to be told too or it fills the old disk */
  private async pointOllamaAtStorage(): Promise<void> {
    const models = ollamaModelsDir()
    // Her own environment says nothing about the Ollama that's running: its installer starts one by
    // itself. Only one she started knows for sure where it's keeping models
    if (!isWindows || !models || ollamaService.servingModelsDir() === models) return
    fs.mkdirSync(models, { recursive: true })
    process.env.OLLAMA_MODELS = models
    await quick('setx', ['OLLAMA_MODELS', models])
    await quick('taskkill', ['/IM', 'ollama app.exe', '/F'])
    await quick('taskkill', ['/IM', 'ollama.exe', '/F'])
  }

  /** An update can change her persona: an installed model keeps the old one until it's rebuilt */
  public async refreshPersona(): Promise<void> {
    if (!app.isPackaged || this.busy || isCloudMode()) return
    const version = createHash('sha256').update(fs.readFileSync(scriptPath('Modelfile.capri'))).digest('hex')
    if (consciousnessService.getPersonaVersion() === version) return
    const tags = await ollamaService.queryTags()
    // With Ollama closed there's no way to know: it waits for the next start
    if (!tags.running) return
    if (tags.models.some((m) => m.toLowerCase().startsWith('capri'))) {
      this.busy = true
      try {
        if (!(await this.createPersona((_step, line) => console.log(`[Setup] ${line}`)))) return
      } finally {
        this.busy = false
      }
    }
    consciousnessService.setPersonaVersion(version)
  }

  /** Offers the setup when it was left incomplete. Never in the middle of a game. */
  public async warnIfIncomplete(): Promise<void> {
    if (!app.isPackaged || consciousnessService.isSetupNoticeDismissed() || windowManager.isGamingModeActive()) return
    const missing = await this.missingSetup()
    if (!missing.length) return
    console.log(`[Setup] Incomplete: ${missing.join(', ')}`)
    const lang = consciousnessService.getPreferredLanguage()
    const { response, checkboxChecked } = await dialog.showMessageBox({
      type: 'warning',
      title: 'Capri Desktop',
      message: localizeLine("Part of my setup is missing, so some things might not work. Want to open it and finish?", lang),
      buttons: [localizeLine('Open setup', lang), localizeLine('Not now', lang)],
      defaultId: 0,
      cancelId: 1,
      checkboxLabel: localizeLine("Don't ask me again", lang)
    })
    if (checkboxChecked) consciousnessService.dismissSetupNotice()
    if (response === 0) windowManager.openOnboarding()
  }

  private async voiceEnvReady(): Promise<boolean> {
    const py = venvPython()
    if (!fs.existsSync(py)) return false
    const r = await quick(py, ['-c', 'import edge_tts, faster_whisper'], 20000)
    return r.ok
  }

  private async hasFfmpeg(): Promise<boolean> {
    if (localFfmpegPath()) return true
    if (findOnPath('ffmpeg')) return true
    if (!isWindows) return false
    const winget = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages')
    try {
      return fs.readdirSync(winget).some((d) => d.startsWith('Gyan.FFmpeg'))
    } catch {
      return false
    }
  }

  public async getStatus(): Promise<SetupStatus> {
    const [systemPython, envReady, ffmpeg, tags] = await Promise.all([
      this.findSystemPython(),
      this.voiceEnvReady(),
      this.hasFfmpeg(),
      ollamaService.queryTags()
    ])
    const installed = !!ollamaService.findOllamaBinary() || tags.running
    return {
      python: { systemPython, envReady },
      ffmpeg,
      ollama: { installed, running: tags.running, models: tags.models },
      model: tags.models.some((m) => m.startsWith(DEFAULT_MODEL)),
      persona: tags.models.some((m) => m.toLowerCase().startsWith('capri')),
      recommendedModel: DEFAULT_MODEL,
      vision: tags.models.some((m) => VISION_MODEL_NAME.test(m)),
      recommendedVision: DEFAULT_VISION_MODEL
    }
  }

  // Installation steps

  private async hasWinget(): Promise<boolean> {
    return (await quick('winget', ['--version'])).ok
  }

  private async winget(id: string, step: SetupStep, log: Logger): Promise<boolean> {
    if (!(await this.hasWinget())) {
      log(step, 'winget is not available on this PC, using the direct download instead.')
      return false
    }
    log(step, `winget install ${id}`)
    const code = await run(
      'winget',
      ['install', '-e', '--id', id, '--silent', '--accept-package-agreements', '--accept-source-agreements', ...(id === 'Ollama.Ollama' && storageDir('Ollama') ? ['--location', storageDir('Ollama') as string] : []),
        ...(id.startsWith('Python.') && storageDir('Python') ? ['--location', storageDir('Python') as string] : [])],
      (l) => log(step, l)
    )
    // winget returns non-zero when the package is already installed; detection decides afterwards
    return code === 0
  }

  /** Downloads a file with progress lines every 10% */
  private async download(url: string, dest: string, step: SetupStep, log: Logger): Promise<boolean> {
    log(step, `Downloading ${url}`)
    try {
      const res = await fetch(url, { redirect: 'follow' })
      if (!res.ok || !res.body) {
        log(step, `Download failed: HTTP ${res.status}`)
        return false
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      const total = Number(res.headers.get('content-length')) || 0
      const out = fs.createWriteStream(dest)
      const reader = res.body.getReader()
      let received = 0
      let lastPct = -10
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        received += value.length
        if (!out.write(Buffer.from(value))) await new Promise<void>((r) => out.once('drain', () => r()))
        if (total) {
          const pct = Math.floor((received / total) * 100)
          if (pct >= lastPct + 10) {
            lastPct = pct
            log(step, `${pct}% (${(received / 1048576).toFixed(0)} / ${(total / 1048576).toFixed(0)} MB)`)
          }
        }
      }
      await new Promise<void>((resolve, reject) => {
        out.once('close', () => resolve())
        out.once('error', reject)
        out.end()
      })
      return true
    } catch (err: any) {
      log(step, `Download failed: ${err?.message || err}`)
      return false
    }
  }

  private async installPythonDirect(log: Logger): Promise<void> {
    const exe = path.join(storageDir('downloads') || os.tmpdir(), 'capri-python-3.11.9-amd64.exe')
    if (!(await this.download(PYTHON_INSTALLER_URL, exe, 'python', log))) return
    log('python', 'Installing Python 3.11 (per user, no admin needed)...')
    await run(exe, ['/quiet', ...(storageDir('Python') ? [`TargetDir=${storageDir('Python')}`] : []), 'InstallAllUsers=0', 'PrependPath=1', 'Include_launcher=1', 'Include_test=0'], (l) => log('python', l))
    fs.rmSync(exe, { force: true })
  }

  private async installOllamaDirect(log: Logger, dir = storageDir('Ollama')): Promise<void> {
    // The installer weighs over a GB: the system disk may be full, which is why she's elsewhere
    const exe = path.join(storageDir('downloads') || os.tmpdir(), 'OllamaSetup.exe')
    if (!(await this.download(OLLAMA_INSTALLER_URL, exe, 'ollama', log))) return
    log('ollama', 'Installing Ollama...')
    await run(exe, ['/VERYSILENT', '/NORESTART', '/SUPPRESSMSGBOXES', ...(dir ? [`/DIR=${dir}`] : [])], (l) => log('ollama', l))
    fs.rmSync(exe, { force: true })
  }

  /** Portable FFmpeg extracted into the app's own tools folder (no PATH changes) */
  private async installFfmpegDirect(log: Logger): Promise<void> {
    const zip = path.join(os.tmpdir(), 'capri-ffmpeg.zip')
    if (!(await this.download(FFMPEG_ZIP_URL, zip, 'ffmpeg', log))) return
    const dest = path.join(toolsDir(), 'ffmpeg')
    log('ffmpeg', `Extracting to ${dest}`)
    fs.rmSync(dest, { recursive: true, force: true })
    fs.mkdirSync(dest, { recursive: true })
    const ps = `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], (l) => log('ffmpeg', l))
    fs.rmSync(zip, { force: true })
  }

  /** Installs system packages. The desktop asks for the password; cancelling just fails the step */
  private async installLinuxPackages(what: 'python' | 'ffmpeg', step: SetupStep, log: Logger): Promise<boolean> {
    const pm = linuxPackageManager()
    if (!pm || !findOnPath('pkexec')) {
      const hint = pm ? `: sudo ${linuxInstallCommand(pm, what).slice(1).join(' ')}` : ' with your package manager'
      log(step, `Can't install ${what} from here. Install it${hint}, then run this step again.`)
      return false
    }
    const [cmd, ...args] = linuxInstallCommand(pm, what)
    log(step, `${cmd} ${args.join(' ')} (your system will ask for your password)`)
    return (await run(cmd, args, (l) => log(step, l))) === 0
  }

  /** Static FFmpeg build in the app's own tools folder: no password, nothing on the system changes */
  private async installFfmpegLinux(log: Logger): Promise<void> {
    const archive = path.join(os.tmpdir(), 'capri-ffmpeg.tar.xz')
    if (await this.download(LINUX_FFMPEG_URL, archive, 'ffmpeg', log)) {
      const dest = path.join(toolsDir(), 'ffmpeg')
      log('ffmpeg', `Extracting to ${dest}`)
      fs.rmSync(dest, { recursive: true, force: true })
      fs.mkdirSync(dest, { recursive: true })
      // Only the program: the archive also carries 300 MB of docs and tools Capri doesn't use
      await run('tar', ['-xJf', archive, '-C', dest, '--no-same-owner', '--wildcards', '*/bin/ffmpeg'], (l) => log('ffmpeg', l))
      fs.rmSync(archive, { force: true })
    }
    if (!(await this.hasFfmpeg())) await this.installLinuxPackages('ffmpeg', 'ffmpeg', log)
  }

  /** The official archive, unpacked in the tools folder. Without zstd, the official script (asks for the password) */
  private async installOllamaLinux(log: Logger): Promise<void> {
    if (findOnPath('zstd')) {
      const archive = path.join(os.tmpdir(), 'capri-ollama.tar.zst')
      if (await this.download(LINUX_OLLAMA_URL, archive, 'ollama', log)) {
        const dest = path.join(toolsDir(), 'ollama')
        log('ollama', `Extracting to ${dest}`)
        fs.mkdirSync(dest, { recursive: true })
        // exFAT and FAT32 cannot hold the archive's symbolic links: tar skips them with an error,
        // so they are listed first and replaced by copies once everything else is unpacked
        const linksWork = canCreateSymlink(dest)
        const links = linksWork ? [] : parseTarLinks((await quick('tar', ['--zstd', '-tvf', archive], 60000)).out)
        if (!linksWork) log('ollama', `Symbolic links are not available here (disk format or missing permission): ${links.length} of them become real copies.`)
        await run('tar', ['--zstd', '-xf', archive, '-C', dest, '--no-same-owner'], (l) => log('ollama', l))
        if (links.length) {
          const missing = materializeLinks(dest, links)
          if (missing.length) log('ollama', `error: ${missing.length} library link(s) could not be replaced, for example ${missing[0].link}`)
        }
        fs.rmSync(archive, { force: true })
      }
    }
    if (ollamaService.findOllamaBinary()) return
    if (!findOnPath('pkexec')) {
      log('ollama', `Install Ollama with: ${LINUX_OLLAMA_SCRIPT}`)
      return
    }
    log('ollama', 'Running the official Ollama installer (your system will ask for your password)')
    await run('pkexec', ['sh', '-c', LINUX_OLLAMA_SCRIPT], (l) => log('ollama', l))
  }

  public async run(step: SetupStep, windowLog: Logger, options: { qwen?: Partial<QwenTtsConfig> } = {}): Promise<boolean> {
    const log = withConsoleMirror(windowLog)
    if (this.busy) {
      log(step, 'Another setup step is still running...')
      return false
    }
    this.busy = true
    const startedAt = Date.now()
    log(step, `Started${options.qwen ? ` (${JSON.stringify(options.qwen)})` : ''} on ${process.platform}/${process.arch}`)
    try {
      const ok = await this.runStep(step, log, options)
      log(step, `${ok ? 'Finished' : 'FAILED'} after ${Math.round((Date.now() - startedAt) / 1000)}s`)
      return ok
    } catch (err: any) {
      log(step, `error: ${err?.stack || err?.message || err}`)
      log(step, `FAILED after ${Math.round((Date.now() - startedAt) / 1000)}s`)
      return false
    } finally {
      this.busy = false
      // Packages may have come or gone: ask again next time
      this.qwenPackages = null
    }
  }

  private async runStep(step: SetupStep, log: Logger, options: { qwen?: Partial<QwenTtsConfig> }): Promise<boolean> {
    switch (step) {
      case 'whisper': {
        if (!isMac) return false
        if (!(await this.voiceEnvReady())) {log(step, 'Install the Python voice environment first.'); return false}
        log(step, 'Downloading the selected speech model (base about 150 MB; small about 500 MB). Future recognition runs offline on CPU.')
        const ok = (await run(venvPython(), [scriptPath('capri_voice.py'), 'prepare-whisper'], l => log(step, l), {env: {...process.env, ...huggingFaceEnv(), CAPRI_VOICE_DIR: voiceDataDir(), CAPRI_WHISPER_DIR: speechModelsDir(), CAPRI_ALLOW_MODEL_DOWNLOAD: '1'}})) === 0
        if(ok) voiceService.restartWorker()
        return ok
      }
      case 'qwen3tts':
        return await this.installQwenTts(log, options.qwen)
      case 'python': {
        const ok = await this.installVoiceEnv(log)
        // It may have started before Whisper was here, and it wouldn't notice on its own
        if (ok) voiceService.restartWorker()
        return ok
      }
      case 'ffmpeg':
        if (isMac) {
          if (!(await this.hasFfmpeg())) log(step, 'Install FFmpeg yourself: brew install ffmpeg. Then refresh setup.')
          return this.hasFfmpeg()
        }
        if (!isWindows) {
          if (!(await this.hasFfmpeg())) await this.installFfmpegLinux(log)
          return this.hasFfmpeg()
        }
        // winget always puts it on the system disk; the direct download goes to the chosen folder
        if (!storageDir('tools')) await this.winget('Gyan.FFmpeg', 'ffmpeg', log)
        if (!(await this.hasFfmpeg())) await this.installFfmpegDirect(log)
        return this.hasFfmpeg()
      case 'ollama': {
        if (isMac) {
          if (!ollamaService.findOllamaBinary()) { log(step, 'Install Ollama from https://ollama.com/download/mac, then run this step again.'); return false }
          return (await ollamaService.ensureRunning()).running
        }
        if (!isWindows) {
          if (!ollamaService.findOllamaBinary()) await this.installOllamaLinux(log)
        } else {
          if (!ollamaService.findOllamaBinary()) await this.winget('Ollama.Ollama', 'ollama', log)
          if (!ollamaService.findOllamaBinary()) await this.installOllamaDirect(log)
        }
        await this.pointOllamaAtStorage()
        const st = await ollamaService.ensureRunning()
        return st.running
      }
      case 'model':
        await this.pointOllamaAtStorage()
        return await this.pullModel(DEFAULT_MODEL, log)
      case 'persona':
        return await this.createPersona(log)
      case 'vision':
        await this.pointOllamaAtStorage()
        return await this.pullModel(DEFAULT_VISION_MODEL, log, 'vision')
    }
  }

  /**
   * Can Qwen3-TTS run for this model? The Python packages must import and the model must be fully on
   * disk: a folder that exists is not enough (the voice environment may have been rebuilt, or the
   * download stopped half way).
   */
  public async qwenStatus(requested?: Partial<QwenTtsConfig>): Promise<{ ready: boolean; reason: string }> {
    const py = venvPython()
    if (!fs.existsSync(py)) return this.qwenAnswer(false, 'voice environment missing')
    const hf = huggingFaceHome()
    // Packages and GPU: slow to ask, so the answer is kept for a moment
    if (!this.qwenPackages || Date.now() - this.qwenPackages.at > 30_000) {
      const report = await this.checkQwenEnvironment(py, this.qwenPythonEnv(hf))
      this.qwenPackages = { ok: report.ready, reason: report.reason, at: Date.now() }
    }
    if (!this.qwenPackages.ok) return this.qwenAnswer(false, this.qwenPackages.reason)
    const qwen = normalizeQwenConfig(requested ?? voiceService.getConfig()?.qwen3_tts)
    const model = await this.checkQwenModel(py, qwen, hf)
    return this.qwenAnswer(model.ready, model.reason)
  }

  /** Says why Qwen is not ready in the log, once, so a bug report shows what the window showed */
  private qwenAnswer(ready: boolean, reason: string): { ready: boolean; reason: string } {
    if (!ready && reason !== this.lastQwenReason) console.warn(`[Setup] Qwen3-TTS is not ready: ${reason}`)
    this.lastQwenReason = ready ? '' : reason
    return { ready, reason }
  }

  private qwenPythonEnv(_hf?: string | null, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return { ...process.env, PYTHONUTF8: '1', ...huggingFaceEnv(), ...extra }
  }

  /** The JSON line a capri_voice.py check prints last, or null */
  private lastJson(out: string): any | null {
    const line = out.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{'))
    try {
      return JSON.parse(line || '')
    } catch {
      return null
    }
  }

  /**
   * Are all the Python packages Qwen3-TTS needs installed and loading, and does PyTorch use the GPU
   * this PC has? Installed alone is not enough: without the right packages it still starts, then
   * crawls or fails in odd ways.
   */
  private async checkQwenEnvironment(py: string, env: NodeJS.ProcessEnv): Promise<QwenEnvReport> {
    const res = await quick(py, [scriptPath('capri_voice.py'), 'check-qwen', '--part', 'env'], 180000, env)
    const parsed = this.lastJson(res.out)
    if (!parsed) {
      const detail = res.out.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ').slice(0, 300)
      return { ready: false, reason: `could not check the Python packages${detail ? `: ${detail}` : ''}`, missing: [], wrong: [], broken: [], fix: [], device: '', torch: '', note: '' }
    }
    return {
      ready: !!parsed.ready,
      reason: String(parsed.reason || ''),
      missing: Array.isArray(parsed.missing) ? parsed.missing.map(String) : [],
      wrong: Array.isArray(parsed.wrong) ? parsed.wrong.map(String) : [],
      broken: Array.isArray(parsed.broken) ? parsed.broken.map(String) : [],
      fix: Array.isArray(parsed.fix) ? parsed.fix.map(String) : [],
      device: String(parsed.device || ''),
      torch: String(parsed.torch || ''),
      note: String(parsed.note || '')
    }
  }

  /** Is the model of this mode and size completely on disk? */
  private async checkQwenModel(py: string, qwen: QwenTtsConfig, hf: string | null | undefined): Promise<{ ready: boolean; reason: string }> {
    const res = await quick(py, [scriptPath('capri_voice.py'), 'check-qwen', '--part', 'model', '--mode', qwen.mode, '--size', effectiveQwenSize(qwen)], 60000, this.qwenPythonEnv(hf))
    const parsed = this.lastJson(res.out)
    return parsed ? { ready: !!parsed.ready, reason: String(parsed.reason || '') } : { ready: false, reason: 'could not check the model' }
  }

  /** The version pip has installed for a package in the voice environment, or null */
  private async installedVersion(envPython: string, ...names: string[]): Promise<string[] | null> {
    const code = `import importlib.metadata as m\nfor n in ${JSON.stringify(names)}: print(m.version(n))`
    const r = await quick(envPython, ['-c', code], 60000)
    if (!r.ok) return null
    const versions = r.out.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^\d+(\.\d+)*([+.\w-]*)$/.test(l))
    return versions.length >= names.length ? versions.slice(-names.length) : null
  }

  private async installQwenTts(log: Logger, requested?: Partial<QwenTtsConfig>): Promise<boolean> {
    const step: SetupStep = 'qwen3tts'
    if (!(await this.voiceEnvReady())) {
      log(step, 'Install the Python voice environment first.')
      return false
    }
    const envPython = venvPython()
    const hf = huggingFaceHome()
    const pipCache = storageDir('pip-cache')
    const pipEnv: NodeJS.ProcessEnv = { ...process.env, ...(pipCache ? { PIP_CACHE_DIR: pipCache } : {}) }

    // What a bug report needs to know about where this runs
    const free = freeBytesAt(hf)
    log(step, `Voice environment: ${envPython}`)
    log(step, `Model folder: ${path.join(hf, 'hub')} (${free === null ? 'free space unknown' : `${(free / 1024 ** 3).toFixed(1)} GB free`}; symbolic links ${canCreateSymlink(hf) ? 'work there' : 'are not available there (a disk format without them, such as exFAT or FAT32, or on Windows no permission to create them, e.g. Developer Mode is off), so the model is stored as plain files'})`)

    const nvidia = !isMac && (await quick('nvidia-smi', ['-L'], 5000)).ok
    const cudaIndex = nvidia ? ['--index-url', 'https://download.pytorch.org/whl/cu128'] : []
    const torchReady = (await quick(envPython, ['-c', nvidia ? 'import torch,sys; sys.exit(0 if torch.cuda.is_available() else 1)' : 'import torch'], 60000)).ok
    const audioReady = torchReady && (await quick(envPython, ['-c', 'import torch, torchaudio'], 60000)).ok
    const pipInstall = (packages: string[], extra: string[] = []): Promise<number> =>
      run(envPython, ['-m', 'pip', 'install', ...extra, ...packages], (l) => log(step, l), { env: pipEnv })
    if (!torchReady) {
      // torch and torchaudio come together from the same index so their builds match
      log(step, nvidia ? 'Installing PyTorch with CUDA (about 2.5 GB)...' : 'Installing PyTorch (no NVIDIA GPU found: the voice will run on the CPU or Apple GPU)...')
      if ((await pipInstall(['torch', 'torchaudio'], ['--upgrade', ...cudaIndex])) !== 0) return false
    } else if (!audioReady) {
      // torch is fine: add the torchaudio that belongs to it, without touching torch
      log(step, 'Adding torchaudio to match the installed PyTorch...')
      const torchVersion = (await this.installedVersion(envPython, 'torch'))?.[0]
      const matched = torchVersion ? (await pipInstall([`torch==${torchVersion}`, `torchaudio==${torchVersion}`], cudaIndex)) === 0 : false
      if (!matched && (await pipInstall(['torch', 'torchaudio'], ['--upgrade', ...cudaIndex])) !== 0) return false
    }

    // Is everything Qwen3-TTS needs there, and does it load? What is already fine is left alone:
    // a retry after a failed model download should not reinstall (and upgrade) every package again
    const checkEnv = this.qwenPythonEnv(hf)
    let report = await this.checkQwenEnvironment(envPython, checkEnv)
    if (report.missing.length || report.wrong.length || report.broken.length) {
      log(step, `The Python packages need work: ${report.reason}`)
      // qwen-tts asks for an unpinned torchaudio: without this, pip may replace the CUDA torch with a newer CPU one
      const pinned = await this.installedVersion(envPython, 'torch', 'torchaudio')
      if (!pinned) {
        log(step, 'Could not read the installed PyTorch versions, so qwen-tts was not installed.')
        return false
      }
      const constraints = path.join(storageDir('downloads') || os.tmpdir(), 'capri-qwen-constraints.txt')
      try {
        fs.mkdirSync(path.dirname(constraints), { recursive: true })
        fs.writeFileSync(constraints, `torch==${pinned[0]}\ntorchaudio==${pinned[1]}\n`, 'utf-8')
      } catch (err: any) {
        log(step, `error: could not write ${constraints}: ${err?.message || err}`)
        return false
      }
      log(step, 'Installing qwen-tts and what it needs...')
      const repair = report.fix.filter((requirement) => !/^(torch|torchaudio)\b/i.test(requirement))
      if ((await pipInstall([...new Set(['qwen-tts', 'soundfile', ...repair])], ['-U', '-c', constraints])) !== 0) return false
      this.qwenPackages = null
      report = await this.checkQwenEnvironment(envPython, checkEnv)
    } else {
      log(step, 'The Python packages are already complete.')
    }
    // Not "good enough": without the packages or the GPU it would start anyway, then crawl or fail
    if (!report.ready) {
      log(step, `error: Qwen3-TTS cannot run on this setup yet: ${report.reason}`)
      return false
    }
    log(step, `PyTorch ${report.torch} runs it on ${report.device}.${report.note ? ` ${report.note}` : ''}`)

    // What was chosen in the panel, saved or not: nothing is activated from here
    const qwen = normalizeQwenConfig(requested ?? voiceService.getConfig()?.qwen3_tts)
    const size = effectiveQwenSize(qwen)
    const already = await this.checkQwenModel(envPython, qwen, hf)
    if (!already.ready) {
      // A full disk otherwise shows up as an error halfway through gigabytes of download
      const left = free === null ? null : (freeBytesAt(hf) ?? free) + (await dirSize(path.join(hf, 'hub', `models--Qwen--${qwenModelFolder(qwen)}`)))
      const need = qwenDownloadBytes(qwen) * 1.1
      if (left !== null && left < need) {
        log(step, `error: not enough free space for the model: it needs about ${(need / 1024 ** 3).toFixed(1)} GB and ${(left / 1024 ** 3).toFixed(1)} GB are free on that disk. Free some space or choose another location for the requirements.`)
        return false
      }
    }
    log(step, `Downloading the Qwen3-TTS ${size} ${qwen.mode} model (about ${qwenDownloadSize(qwen)})...`)
    const downloaded =
      (await run(envPython, [scriptPath('capri_voice.py'), 'prepare-qwen', '--mode', qwen.mode, '--size', size], (l) => log(step, l), {
        env: this.qwenPythonEnv(hf, { CAPRI_ALLOW_MODEL_DOWNLOAD: '1', HF_HUB_DISABLE_SYMLINKS_WARNING: '1' })
      })) === 0
    if (!downloaded) return false
    // The download said it finished: ask the same offline check the app will use when it speaks
    const model = await this.checkQwenModel(envPython, qwen, hf)
    if (!model.ready) {
      log(step, `error: the model was downloaded but cannot be used: ${model.reason}`)
      return false
    }
    log(step, 'The model is complete on disk and ready for offline use.')
    voiceService.stopTtsWorker()
    return true
  }

  private async installVoiceEnv(log: Logger, mayAskForPassword = true): Promise<boolean> {
    let sys = await this.findSystemPython()
    if (!sys && isMac) { log('python', 'Install Python yourself: brew install python@3.11. Then run this step again.'); return false }
    if (!sys) {
      log('python', 'Python 3.11 not found, installing it...')
      if (isWindows) {
        await this.winget('Python.Python.3.11', 'python', log)
        sys = await this.findSystemPython()
        if (!sys) {
          await this.installPythonDirect(log)
          sys = await this.findSystemPython()
        }
      } else {
        await this.installLinuxPackages('python', 'python', log)
        sys = await this.findSystemPython()
      }
      if (!sys) {
        log('python', 'Python was installed but is not visible yet. Restart Capri and run this step again.')
        return false
      }
    }

    const envDir = pythonEnvDir()
    const envPython = venvPython()
    // Debian and Ubuntu leave a half-built environment with no pip when python3-venv is missing
    const envUsable = async () => fs.existsSync(envPython) && (isWindows || (await quick(envPython, ['-m', 'pip', '--version'], 20000)).ok)
    // exFAT and FAT32 disks have no symbolic links, and venv makes some: there it builds with copies
    let usedCopies = false
    const createEnv = async (forceCopies = false) => {
      log('python', `Creating the voice environment in ${envDir}`)
      if (!isWindows) fs.rmSync(envDir, { recursive: true, force: true })
      const layout = forceCopies ? venvArgsFor(envDir, process.platform, false) : venvArgsFor(envDir)
      usedCopies = !layout.symlinks
      if (usedCopies && !isWindows) log('python', 'Symbolic links are not available here (disk format or missing permission): the environment is built with real copies.')
      for (const dir of layout.precreate) fs.mkdirSync(dir, { recursive: true })
      const [cmd, ...pre] = /^py -3\.\d+$/.test(sys as string) ? (sys as string).split(' ') : [sys as string]
      const code = await run(cmd, [...pre, '-m', 'venv', ...layout.args, envDir], (l) => log('python', l))
      return code === 0 && (await envUsable())
    }
    if (!(await envUsable())) {
      let created = await createEnv()
      if (!created && !isWindows && !usedCopies) {
        log('python', 'Trying again with real copies instead of symbolic links...')
        created = await createEnv(true)
      }
      if (!created && !isWindows && !isMac && mayAskForPassword) {
        log('python', 'This Python has no venv module, installing it...')
        if (await this.installLinuxPackages('python', 'python', log)) created = await createEnv()
      }
      if (!created) return false
    }

    log('python', 'Installing voice packages (edge-tts, faster-whisper). This can take a few minutes...')
    // pip's downloads weigh hundreds of MB: they stay on the chosen disk too
    const pipCache = storageDir('pip-cache')
    const pipOptions = pipCache ? { env: { ...process.env, PIP_CACHE_DIR: pipCache } } : {}
    await run(envPython, ['-m', 'pip', 'install', '--upgrade', 'pip'], (l) => log('python', l), pipOptions)
    // On its own first: pip installs a list all or nothing, and speaking shouldn't depend on hearing
    await run(envPython, ['-m', 'pip', 'install', 'edge-tts>=6.1'], (l) => log('python', l), pipOptions)
    const code = await run(envPython, ['-m', 'pip', 'install', '-r', scriptPath('requirements.txt')], (l) => log('python', l), pipOptions)
    return code === 0 && (await this.voiceEnvReady())
  }

  private async ollamaCli(): Promise<string | null> {
    const bin = ollamaService.findOllamaBinary()
    if (bin) return bin
    return findOnPath('ollama') ? 'ollama' : null
  }

  private async pullModel(model: string, log: Logger, step: SetupStep = 'model'): Promise<boolean> {
    const cli = await this.ollamaCli()
    if (!cli) {
      log(step, 'Ollama is not installed yet.')
      return false
    }
    await ollamaService.ensureRunning()
    const size: Record<string, string> = { 'qwen3:1.7b': 'about 1.4 GB', 'qwen3-vl:8b': 'about 6.1 GB', 'gemma3:4b': 'about 3.3 GB' }
    log(step, `ollama pull ${model} (${size[model] || 'about 4.7 GB'})`)
    const code = await run(cli, ['pull', model], (l) => log(step, l))
    return code === 0
  }

  /** Builds the "capri" model from scripts/Modelfile.capri with the user's name baked in */
  private async createPersona(log: Logger): Promise<boolean> {
    const cli = await this.ollamaCli()
    if (!cli) {
      log('persona', 'Ollama is not installed yet.')
      return false
    }
    const template = fs.readFileSync(scriptPath('Modelfile.capri'), 'utf-8')
    const modelfile = path.join(os.tmpdir(), 'capri.Modelfile')
    // Her prompt (persona, tools, conversation) is about 5400 tokens before anything is said, and
    // Ollama's default cut it at 2048, leaving a plain assistant ("I'm sorry, but I can't assist
    // with that"). The Modelfile asks for 12288, which also holds when the Ollama app started the
    // server instead of Capri. A Mac keeps the 2048 Capri gives Ollama there: 8 GB of shared memory
    const content = isMac
      ? template.replace(/^FROM\s+.+$/m, `FROM ${DEFAULT_MODEL}`).replace(/^PARAMETER num_ctx .*(?:\r?\n|$)/m, '')
      : template
    fs.writeFileSync(modelfile, content.replace(/\{name\}/g, getUserName()), 'utf-8')
    log('persona', `ollama create capri (persona for ${getUserName()})`)
    const code = await run(cli, ['create', 'capri', '-f', modelfile], (l) => log('persona', l))
    return code === 0
  }
}

export const setupService = SetupService.getInstance()
