import type { ScreenCommentStatus } from '../shared/mac-types'
import type { DesktopPreferences } from '../shared/mac-types'
import type { PlacementCommand } from '../shared/placement'
import type { LlmPublicSettings, LlmSettingsUpdate } from '../main/services/llm-gateway'
import type { MemoryAddResult, MemorySnapshot } from '../main/services/memory-service'
import type { KnownApp, KnownAppResult } from '../main/services/known-apps'
import type { ModelPullProgress } from '../main/services/ollama-service'
import type { InstalledPart, LocalModelInfo } from '../main/services/installed-parts'
import type { AiAppInfo } from '../main/services/ai-apps'
import type { CyberpunkFolderInfo, CyberpunkFoldersState } from '../main/services/game/adapters/cyberpunk/cyberpunk-folders'
import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron'
import type { HotkeyAction, HotkeyProblem, Hotkeys } from '../shared/hotkeys'
import type { BenchmarkRequest, BenchmarkResult } from '../shared/benchmark'
import type { QwenTtsConfig } from '../shared/qwen-tts'
import type { GpuBudget, QwenTtsSize, TtsProviderId } from '../shared/gpu-budget'
import type { BugReportResult, LogLine } from '../shared/logs'
import type { BackupResult, ModInstallResult } from '../shared/backup'
import type { PhoneLinkStatus } from '../shared/phone-link-status'
import {
  IPC_CHANNELS,
  CompanionEmotionState,
  AgentEventPayload,
  RoamingStatusPayload,
  AgentMode,
  AgentConfigPayload,
  SystemPromptPayload,
  ScannerBounds,
  ScannerStatusPayload,
  ScannerScanResult,
  ScannerEventPayload,
  WatchPartyStatusPayload
} from '../main/ipc/channels'

// Linux: mouse moves over a click-through window arrive from the main process (Electron only
// forwards them by itself on Windows and macOS). The page handles them as ordinary mouse events.
let forwardedTarget: Element | null = null
ipcRenderer.on(IPC_CHANNELS.WINDOW_FORWARDED_MOUSE, (_event, m: { x: number; y: number; inside: boolean }) => {
  const init = { bubbles: true, cancelable: true, clientX: m.x, clientY: m.y, view: window }
  if (m.inside) {
    const target = document.elementFromPoint(m.x, m.y) || document.documentElement
    if (target !== forwardedTarget) {
      forwardedTarget?.dispatchEvent(new MouseEvent('mouseout', { ...init, relatedTarget: target }))
      target.dispatchEvent(new MouseEvent('mouseover', { ...init, relatedTarget: forwardedTarget }))
      forwardedTarget = target
    }
    target.dispatchEvent(new MouseEvent('mousemove', init))
  } else {
    forwardedTarget?.dispatchEvent(new MouseEvent('mouseout', { ...init, relatedTarget: null }))
    document.documentElement.dispatchEvent(new MouseEvent('mouseleave', { ...init, bubbles: false }))
    forwardedTarget = null
  }
})

import type { PlatformStatus, MacPermission } from '../shared/mac-types'
import type { SpotifySettings, SpotifyMethod, SpotifyDevice } from '../main/services/spotify-service'

const api = {
  desktop: {
    commentStatus: (): Promise<ScreenCommentStatus> => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_COMMENT_STATUS),
    openSettings: (voice = false): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_OPEN_SETTINGS, voice),
    onOpenVoiceSettings: (callback:()=>void):(()=>void) => {const listener=()=>callback();ipcRenderer.on('desktop:open-voice-settings',listener);return ()=>ipcRenderer.removeListener('desktop:open-voice-settings',listener)},
    onOpenSettings: (callback:()=>void):(()=>void) => {const listener=()=>callback();ipcRenderer.on('desktop:open-settings',listener);return ()=>{ipcRenderer.removeListener('desktop:open-settings',listener)}},
    configure: (update:{screenCommentMinutes?:number;gameCommentMinutes?:number;speechModel?:'base'|'small'}):Promise<DesktopPreferences> => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_CONFIGURE,update),
    preferences: ():Promise<DesktopPreferences> => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_PREFERENCES),
    setOpenAtLogin: (enabled:boolean):Promise<DesktopPreferences> => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_LOGIN,enabled),
    place: (target:PlacementCommand):Promise<DesktopPreferences> => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_PLACE,target)
  },
  platform: {
    status: (): Promise<PlatformStatus> => ipcRenderer.invoke(IPC_CHANNELS.PLATFORM_STATUS),
    requestPermission: (permission: MacPermission): Promise<PlatformStatus> => ipcRenderer.invoke(IPC_CHANNELS.PLATFORM_PERMISSION, permission),
    openPermission: (permission: MacPermission): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.PLATFORM_OPEN_PERMISSION, permission)
  },
  spotify: {
    settings: (): Promise<SpotifySettings> => ipcRenderer.invoke(IPC_CHANNELS.SPOTIFY_SETTINGS),
    configure: (settings: {method?: SpotifyMethod; clientId?: string; deviceId?: string}): Promise<SpotifySettings> => ipcRenderer.invoke(IPC_CHANNELS.SPOTIFY_CONFIGURE, settings),
    connect: (): Promise<{success: boolean; output: string}> => ipcRenderer.invoke(IPC_CHANNELS.SPOTIFY_CONNECT),
    disconnect: (): Promise<SpotifySettings> => ipcRenderer.invoke(IPC_CHANNELS.SPOTIFY_DISCONNECT),
    devices: (): Promise<SpotifyDevice[]> => ipcRenderer.invoke(IPC_CHANNELS.SPOTIFY_DEVICES),
    play: (query: string): Promise<{success: boolean; output: string}> => ipcRenderer.invoke(IPC_CHANNELS.SPOTIFY_PLAY, query)
  },

  // Deck Window Controls
  deck: {
    toggle: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.DECK_TOGGLE),
    show: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.DECK_SHOW),
    hide: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.DECK_HIDE),
    getStatus: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.DECK_STATUS),
    onStatusChanged: (callback: (isOpen: boolean) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, isOpen: boolean): void => callback(isOpen)
      ipcRenderer.on(IPC_CHANNELS.DECK_STATUS, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.DECK_STATUS, subscription)
      }
    }
  },

  // Window Controls
  window: {
    minimize: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MINIMIZE),
    close: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CLOSE)
  },

  // Roaming & Desktop Walking
  roaming: {
    toggle: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.ROAMING_TOGGLE),
    setActive: (active: boolean): Promise<RoamingStatusPayload> =>
      ipcRenderer.invoke(IPC_CHANNELS.ROAMING_SET_ACTIVE, active),
    getStatus: (): Promise<RoamingStatusPayload> =>
      ipcRenderer.invoke(IPC_CHANNELS.ROAMING_GET_STATUS),
    onStateChanged: (callback: (status: RoamingStatusPayload) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, status: RoamingStatusPayload): void => callback(status)
      ipcRenderer.on(IPC_CHANNELS.ROAMING_STATE_CHANGED, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.ROAMING_STATE_CHANGED, subscription)
      }
    }
  },

  // Mini-Games & Playful actions
  game: {
    startCatchGame: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.GAME_CATCH_START),
    catchSuccess: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.GAME_CATCH_SUCCESS),
    markCyberpunkPoi: (target?: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.CYBERPUNK_MARK_POI, target),
    clearCyberpunkPoi: (): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.CYBERPUNK_CLEAR_POI),
    markCyberpunkGig: (gigId?: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.CYBERPUNK_MARK_GIG, gigId),
    openExternal: (url: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_OPEN_EXTERNAL, url)
  },

  // Companion Character Controls & Events
  companion: {
    setChatActive: (active:boolean): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.COMPANION_CHAT_ACTIVE, active),
    showMenu: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.COMPANION_MENU),
    setState: (state: CompanionEmotionState): Promise<string> =>
      ipcRenderer.invoke(IPC_CHANNELS.COMPANION_SET_STATE, state),

    setTabMode: (enabled: boolean, keepPosition = true): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.COMPANION_SET_TAB_MODE, enabled, keepPosition),

    setEyeMode: (enabled: boolean): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.COMPANION_SET_EYE_MODE, enabled),

    setGamingMode: (enabled: boolean, corner?: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.COMPANION_SET_GAMING_MODE, enabled, corner),

    getGamingMode: (): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.COMPANION_GET_GAMING_MODE),

    onScriptEvent: (callback: (event: any) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, event: any): void => callback(event)
      ipcRenderer.on(IPC_CHANNELS.COMPANION_SCRIPT_EVENT, subscription)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.COMPANION_SCRIPT_EVENT, subscription)
      }
    },
    scriptLineDone: (id: number): void => ipcRenderer.send(IPC_CHANNELS.COMPANION_SCRIPT_LINE_DONE, id),
    cancelScript: (): void => ipcRenderer.send(IPC_CHANNELS.COMPANION_SCRIPT_CANCEL),
    setVoiceBusy: (busy: boolean): void => ipcRenderer.send(IPC_CHANNELS.COMPANION_VOICE_BUSY, busy),

    setHitThrough: (ignore: boolean): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.COMPANION_SET_HIT_THROUGH, ignore),
    listDisplays: (): Promise<{ id: number; label: string; width: number; height: number; primary: boolean; current: boolean }[]> => ipcRenderer.invoke(IPC_CHANNELS.DISPLAYS_LIST),
    moveToDisplay: (id: number): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.DISPLAYS_MOVE, id),
    setClickThrough: (ignore: boolean): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.COMPANION_SET_CLICK_THROUGH, ignore),

    getUserProfile: (): Promise<{ name: string; hasName: boolean; onboardingDone: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.COMPANION_GET_USER_PROFILE),

    getMusicPlatform: (): Promise<'youtube_music' | 'spotify'> => ipcRenderer.invoke(IPC_CHANNELS.COMPANION_GET_MUSIC_PLATFORM),
    setMusicPlatform: (platform: 'youtube_music' | 'spotify'): Promise<'youtube_music' | 'spotify'> =>
      ipcRenderer.invoke(IPC_CHANNELS.COMPANION_SET_MUSIC_PLATFORM, platform),

    setUserName: (name: string): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.COMPANION_SET_USER_NAME, name),

    onUserNameChanged: (callback: (name: string) => void): (() => void) => {
      const sub = (_e: IpcRendererEvent, name: string): void => callback(name)
      ipcRenderer.on(IPC_CHANNELS.COMPANION_USER_NAME_CHANGED, sub)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.COMPANION_USER_NAME_CHANGED, sub)
    },

    getLanguageSettings: (): Promise<{ textLang: string; speechLang: string; micLang: string; sttEngine: string; cloudStt?: string | null }> =>
      ipcRenderer.invoke(IPC_CHANNELS.COMPANION_GET_LANGUAGE_SETTINGS),

    setLanguageSettings: (next: { textLang?: string; speechLang?: string; micLang?: string; sttEngine?: string }): Promise<{ textLang: string; speechLang: string; micLang: string; sttEngine: string; cloudStt?: string | null }> =>
      ipcRenderer.invoke(IPC_CHANNELS.COMPANION_SET_LANGUAGE_SETTINGS, next),

    onToggleChat: (callback: () => void): (() => void) => {
      const sub = (): void => callback()
      ipcRenderer.on(IPC_CHANNELS.COMPANION_TOGGLE_CHAT, sub)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.COMPANION_TOGGLE_CHAT, sub)
    },

    getGamingOpacity: (): Promise<number> => ipcRenderer.invoke(IPC_CHANNELS.GAMING_OPACITY_GET),

    getScale: (): Promise<{ desktop: number; gaming: number }> => ipcRenderer.invoke(IPC_CHANNELS.COMPANION_SCALE_GET),

    getAdminMode: (): Promise<{ enabled: boolean; elevated: boolean }> => ipcRenderer.invoke(IPC_CHANNELS.ADMIN_GET),

    setAdminMode: (enabled: boolean): Promise<{ enabled: boolean; elevated: boolean; relaunching: boolean }> => ipcRenderer.invoke(IPC_CHANNELS.ADMIN_SET, enabled),

    setScale: (kind: 'desktop' | 'gaming', value: number): Promise<number> => ipcRenderer.invoke(IPC_CHANNELS.COMPANION_SCALE_SET, kind, value),

    setGamingOpacity: (value: number): Promise<number> => ipcRenderer.invoke(IPC_CHANNELS.GAMING_OPACITY_SET, value),

    onGamingOpacityChanged: (callback: (value: number) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, value: number): void => callback(value)
      ipcRenderer.on(IPC_CHANNELS.GAMING_OPACITY_CHANGED, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.GAMING_OPACITY_CHANGED, subscription)
      }
    },

    onGamingModeChanged: (callback: (enabled: boolean) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, enabled: boolean): void => callback(enabled)
      ipcRenderer.on(IPC_CHANNELS.COMPANION_GAMING_MODE_CHANGED, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.COMPANION_GAMING_MODE_CHANGED, subscription)
      }
    },

    moveBy: (dx: number, dy: number): Promise<{ x: number; y: number } | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.COMPANION_MOVE_BY, { dx, dy }),

    getConsciousness: (): Promise<{
      shutdownCount: number
      bootCount: number
      lastShutdownTimestamp: number
      lastBootTimestamp: number
      totalConversations: number
      preferredLanguage?: string
      bootGreeting: string
    }> => ipcRenderer.invoke(IPC_CHANNELS.COMPANION_GET_CONSCIOUSNESS),

    getLanguage: (): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.COMPANION_GET_LANGUAGE),
    onLineLanguage: (callback: (lang: string) => void): (() => void) => {
      const sub = (_e: IpcRendererEvent, lang: string): void => callback(lang)
      ipcRenderer.on(IPC_CHANNELS.COMPANION_LINE_LANGUAGE, sub)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.COMPANION_LINE_LANGUAGE, sub)
    },

    setLanguage: (lang: string): Promise<string> =>
      ipcRenderer.invoke(IPC_CHANNELS.COMPANION_SET_LANGUAGE, lang),

    speak: (text: string, durationMs?: number, speakVoice?: boolean, cameo?: boolean): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.COMPANION_SPEAK, { text, durationMs, speakVoice, cameo }),
    endCameo: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.COMPANION_END_CAMEO),
    rememberSupporter: (name: string, message: string, line: string): Promise<string> =>
      ipcRenderer.invoke(IPC_CHANNELS.COMPANION_REMEMBER_SUPPORTER, { name, message, line }),
    warmSupporters: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.COMPANION_WARM_SUPPORTERS),

    onStateChanged: (callback: (state: CompanionEmotionState) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, state: CompanionEmotionState): void => callback(state)
      ipcRenderer.on(IPC_CHANNELS.COMPANION_STATE_CHANGED, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.COMPANION_STATE_CHANGED, subscription)
      }
    },

    /** Her window is listening for lines: whatever waited for it (the patch notes) can be said */
    ready: (): void => ipcRenderer.send(IPC_CHANNELS.COMPANION_READY),

    /** She started or stopped talking (synthesis included) */
    speaking: (on: boolean): void => ipcRenderer.send(IPC_CHANNELS.COMPANION_SPEAKING, on),

    onSpeechChanged: (
      callback: (payload: { text: string; durationMs: number; speakVoice?: boolean; live?: boolean }) => void
    ): (() => void) => {
      const subscription = (
        _event: IpcRendererEvent,
        payload: { text: string; durationMs: number; speakVoice?: boolean; live?: boolean }
      ): void => callback(payload)
      ipcRenderer.on(IPC_CHANNELS.COMPANION_SPEECH_CHANGED, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.COMPANION_SPEECH_CHANGED, subscription)
      }
    },

    onPortal: (callback: (direction: 'out' | 'in' | 'clear') => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, direction: 'out' | 'in' | 'clear'): void => callback(direction)
      ipcRenderer.on(IPC_CHANNELS.COMPANION_PORTAL, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.COMPANION_PORTAL, subscription)
      }
    },

    onLanguageChanged: (callback: (lang: string) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, lang: string): void => callback(lang)
      ipcRenderer.on(IPC_CHANNELS.COMPANION_LANGUAGE_CHANGED, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.COMPANION_LANGUAGE_CHANGED, subscription)
      }
    }
  },

  // Agent Controls & Real-time Events
  agent: {
    sendPrompt: (
      prompt: string,
      projectPath: string,
      mode?: AgentMode,
      source?: 'pet' | 'editor'
    ): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SEND_PROMPT, { prompt, projectPath, mode, source }),

    getConfig: (): Promise<AgentConfigPayload> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_GET_CONFIG),

    setConfig: (config: Partial<AgentConfigPayload>): Promise<AgentConfigPayload> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SET_CONFIG, config),

    detectOllama: (): Promise<{ running: boolean; models: string[] }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_DETECT_OLLAMA),

    // Editable system prompt
    getSystemPrompt: (): Promise<SystemPromptPayload> => ipcRenderer.invoke(IPC_CHANNELS.AGENT_GET_SYSTEM_PROMPT),

    setSystemPrompt: (text: string): Promise<SystemPromptPayload> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SET_SYSTEM_PROMPT, text),

    resetSystemPrompt: (): Promise<SystemPromptPayload> => ipcRenderer.invoke(IPC_CHANNELS.AGENT_RESET_SYSTEM_PROMPT),

    setPersonaStyle: (style: { tone?: SystemPromptPayload['tone']; teasing?: SystemPromptPayload['teasing'] }): Promise<SystemPromptPayload> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SET_PERSONA_STYLE, style),

    // Her long-term memory
    getMemory: (): Promise<MemorySnapshot> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_GET),
    setMemoryEnabled: (enabled: boolean): Promise<MemorySnapshot> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_SET_ENABLED, enabled),
    addMemory: (text: string): Promise<MemoryAddResult> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_ADD, text),
    deleteMemory: (id: string): Promise<MemorySnapshot> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_DELETE, id),
    clearMemory: (): Promise<MemorySnapshot> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_CLEAR),
    onMemoryChanged: (callback: (memory: MemorySnapshot) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, memory: MemorySnapshot): void => callback(memory)
      ipcRenderer.on(IPC_CHANNELS.MEMORY_CHANGED, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.MEMORY_CHANGED, subscription)
      }
    },

    // The apps she knows by name (Dev Deck > Apps)
    listApps: (): Promise<KnownApp[]> => ipcRenderer.invoke(IPC_CHANNELS.APPS_LIST),
    pickApp: (): Promise<KnownAppResult | null> => ipcRenderer.invoke(IPC_CHANNELS.APPS_PICK),
    renameApp: (id: string, name: string): Promise<KnownAppResult> => ipcRenderer.invoke(IPC_CHANNELS.APPS_RENAME, id, name),
    removeApp: (id: string): Promise<KnownApp[]> => ipcRenderer.invoke(IPC_CHANNELS.APPS_REMOVE, id),
    openApp: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.APPS_OPEN, id),
    onAppsChanged: (callback: (apps: KnownApp[]) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, apps: KnownApp[]): void => callback(apps)
      ipcRenderer.on(IPC_CHANNELS.APPS_CHANGED, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.APPS_CHANGED, subscription)
      }
    },

    // Downloading local models
    pullModel: (model: string): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.OLLAMA_PULL, model),
    cancelPullModel: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.OLLAMA_PULL_CANCEL),
    importGgufModel: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.OLLAMA_IMPORT_GGUF),

    listAiApps: (): Promise<AiAppInfo[]> => ipcRenderer.invoke(IPC_CHANNELS.AI_APPS_LIST),
    testAiApp: (app: string, model: string): Promise<{ ok: boolean; error?: string; detail?: string }> => ipcRenderer.invoke(IPC_CHANNELS.AI_APPS_TEST, app, model),

    // Local models and installed parts
    listLocalModels: (): Promise<LocalModelInfo[]> => ipcRenderer.invoke(IPC_CHANNELS.MODELS_LIST),
    deleteLocalModel: (name: string): Promise<LocalModelInfo[] | null> => ipcRenderer.invoke(IPC_CHANNELS.MODEL_DELETE, name),
    getVisionModel: (): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.VISION_MODEL_GET),
    setVisionModel: (model: string): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.VISION_MODEL_SET, model),
    listInstalledParts: (): Promise<InstalledPart[]> => ipcRenderer.invoke(IPC_CHANNELS.PARTS_LIST),
    removeInstalledPart: (id: InstalledPart['id']): Promise<InstalledPart[]> => ipcRenderer.invoke(IPC_CHANNELS.PART_REMOVE, id),
    onPullProgress: (callback: (progress: ModelPullProgress) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, progress: ModelPullProgress): void => callback(progress)
      ipcRenderer.on(IPC_CHANNELS.OLLAMA_PULL_PROGRESS, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.OLLAMA_PULL_PROGRESS, subscription)
      }
    },

    // Where Cyberpunk 2077 and her mod are
    getCyberpunkFolders: (): Promise<CyberpunkFoldersState> => ipcRenderer.invoke(IPC_CHANNELS.CYBERPUNK_FOLDERS_GET),
    pickCyberpunkFolder: (): Promise<{ state: CyberpunkFoldersState; info: CyberpunkFolderInfo } | null> => ipcRenderer.invoke(IPC_CHANNELS.CYBERPUNK_FOLDER_PICK),
    removeCyberpunkFolder: (folder: string): Promise<CyberpunkFoldersState> => ipcRenderer.invoke(IPC_CHANNELS.CYBERPUNK_FOLDER_REMOVE, folder),

    getLlmSettings: (): Promise<LlmPublicSettings> => ipcRenderer.invoke(IPC_CHANNELS.LLM_GET_SETTINGS),

    setLlmSettings: (update: LlmSettingsUpdate): Promise<{ success: boolean; error?: string; settings: LlmPublicSettings }> =>
      ipcRenderer.invoke(IPC_CHANNELS.LLM_SET_SETTINGS, update),

    listLlmModels: (baseUrl: string, apiKey?: string): Promise<{ ok: boolean; models: string[]; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.LLM_LIST_MODELS, baseUrl, apiKey),

    testLlm: (baseUrl: string, model: string, apiKey?: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.LLM_TEST, baseUrl, model, apiKey),

    clearHistory: (options?: { startup?: boolean }): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_CLEAR_HISTORY, options),

    respondPermission: (requestId: string, approved: boolean): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_PERMISSION_RESPONSE, { requestId, approved }),

    cancel: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.AGENT_CANCEL),

    getStatus: (): Promise<{ isRunning: boolean; mode: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_GET_STATUS),

    onEvent: (callback: (event: AgentEventPayload) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, event: AgentEventPayload): void => callback(event)
      ipcRenderer.on(IPC_CHANNELS.AGENT_EVENT, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.AGENT_EVENT, subscription)
      }
    }
  },

  // Terminal Controls & Output
  terminal: {
    input: (command: string, cwd: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_INPUT, { command, cwd }),

    onData: (callback: (data: string) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, data: string): void => callback(data)
      ipcRenderer.on(IPC_CHANNELS.TERMINAL_DATA, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.TERMINAL_DATA, subscription)
      }
    }
  },

  // System Utilities & Project Files
  setup: {
    getStatus: (): Promise<any> => ipcRenderer.invoke(IPC_CHANNELS.SETUP_STATUS),
    run: (step: string, options?: { qwen?: Partial<QwenTtsConfig> }): Promise<{ ok: boolean; status: any }> => ipcRenderer.invoke(IPC_CHANNELS.SETUP_RUN, step, options),
    qwenStatus: (qwen?: Partial<QwenTtsConfig>): Promise<{ ready: boolean; reason: string }> => ipcRenderer.invoke(IPC_CHANNELS.SETUP_QWEN_STATUS, qwen),
    onLog: (callback: (entry: { step: string; line: string }) => void): (() => void) => {
      const sub = (_e: IpcRendererEvent, entry: { step: string; line: string }): void => callback(entry)
      ipcRenderer.on(IPC_CHANNELS.SETUP_LOG, sub)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SETUP_LOG, sub)
    },
    finish: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.ONBOARDING_FINISH),
    open: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.ONBOARDING_OPEN),
    getStorage: (): Promise<string | null> => ipcRenderer.invoke(IPC_CHANNELS.SETUP_GET_STORAGE),
    chooseStorage: (reset?: boolean): Promise<any> => ipcRenderer.invoke(IPC_CHANNELS.SETUP_CHOOSE_STORAGE, reset),
    moveStorage: (root: string | null): Promise<{ ok: boolean; root: string | null; status: any }> => ipcRenderer.invoke(IPC_CHANNELS.SETUP_MOVE_STORAGE, root)
  },

  system: {
    selectDirectory: (): Promise<string | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_DIRECTORY),

    getCwd: (): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_GET_CWD),

    listFiles: (rootDir: string): Promise<string[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.FS_LIST_FILES, rootDir),

    listDir: (rootDir: string, relDir?: string): Promise<{ name: string; path: string; isDir: boolean }[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.FS_LIST_DIR, { rootDir, relDir }),

    readFile: (rootDir: string, relPath: string): Promise<string | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.FS_READ_FILE, { rootDir, relPath }),

    writeFile: (rootDir: string, relPath: string, content: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.FS_WRITE_FILE, { rootDir, relPath, content })
  },

  // Voice Core (Speech-to-Text & Text-to-Speech)
  voice: {
    transcribe: (audioData: ArrayBuffer | Uint8Array, partial?: boolean): Promise<{ success: boolean; text?: string; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_TRANSCRIBE, audioData, partial),
    sttState: (): Promise<'off' | 'loading' | 'ready' | 'failed'> => ipcRenderer.invoke(IPC_CHANNELS.VOICE_STT_STATE),
    /** The mic is about to be used: Whisper loads while the user talks */
    warmStt: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.VOICE_WARM_STT),
    getArrowKeys: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.ARROW_KEYS_GET),
    setArrowKeys: (enabled: boolean): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.ARROW_KEYS_SET, enabled),
    getHotkeys: (): Promise<Hotkeys> => ipcRenderer.invoke(IPC_CHANNELS.HOTKEYS_GET),
    setHotkey: (action: HotkeyAction, accelerator: string): Promise<{ hotkeys: Hotkeys; problem: HotkeyProblem | null }> =>
      ipcRenderer.invoke(IPC_CHANNELS.HOTKEYS_SET, action, accelerator),
    resetHotkeys: (): Promise<Hotkeys> => ipcRenderer.invoke(IPC_CHANNELS.HOTKEYS_RESET),
    onHotkeysChanged: (callback: (hotkeys: Hotkeys) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, hotkeys: Hotkeys): void => callback(hotkeys)
      ipcRenderer.on(IPC_CHANNELS.HOTKEYS_CHANGED, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.HOTKEYS_CHANGED, subscription)
      }
    },

    synthesize: (text: string, langOverride?: string): Promise<{ success: boolean; audioDataUrl?: string; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_SYNTHESIZE, text, langOverride),

    previewQwen: (text: string, qwen: Partial<QwenTtsConfig>): Promise<{ success: boolean; audioDataUrl?: string; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_QWEN_PREVIEW, text, qwen),
    pickReference: (): Promise<{ path: string; name: string } | null> => ipcRenderer.invoke(IPC_CHANNELS.VOICE_PICK_REFERENCE),
    transcribeReference: (file: string): Promise<{ success: boolean; text?: string; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_TRANSCRIBE_REFERENCE, file),
    designReference: (text: string, description: string, lang?: string): Promise<{ success: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_DESIGN_REFERENCE, text, description, lang),

    getConfig: (): Promise<any> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_GET_CONFIG),

    setConfig: (config: any): Promise<{ success: boolean; config?: any; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_SET_CONFIG, config),

    onToggleAlwaysListening: (callback: () => void): (() => void) => {
      const sub = (): void => callback()
      ipcRenderer.on(IPC_CHANNELS.VOICE_TOGGLE_ALWAYS_LISTENING, sub)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.VOICE_TOGGLE_ALWAYS_LISTENING, sub)
    },

    wakeCheck: (text: string): Promise<{ addressed: boolean; text: string; reason: 'wake_word' | 'macro' | 'none' }> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_WAKE_CHECK, text),

    onToggleRecording: (callback: () => void): (() => void) => {
      const sub = (): void => callback()
      ipcRenderer.on(IPC_CHANNELS.VOICE_TOGGLE_RECORDING, sub)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.VOICE_TOGGLE_RECORDING, sub)
    },

    setRecordingState: (active: boolean): void => ipcRenderer.send(IPC_CHANNELS.VOICE_RECORDING_STATE, active),

    onCancelRecording: (callback: () => void): (() => void) => {
      const sub = (): void => callback()
      ipcRenderer.on(IPC_CHANNELS.VOICE_CANCEL_RECORDING, sub)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.VOICE_CANCEL_RECORDING, sub)
    }
  },

  benchmark: {
    run: (req: BenchmarkRequest): Promise<BenchmarkResult> => ipcRenderer.invoke(IPC_CHANNELS.BENCHMARK_RUN, req)
  },

  gpu: {
    budget: (preview?: { provider?: TtsProviderId; qwenSize?: QwenTtsSize }): Promise<GpuBudget> => ipcRenderer.invoke(IPC_CHANNELS.GPU_BUDGET_GET, preview)
  },

  // Her logs: the bug report and the live view in Settings
  logs: {
    get: (): Promise<LogLine[]> => ipcRenderer.invoke(IPC_CHANNELS.LOGS_GET),
    copyBugReport: (): Promise<BugReportResult> => ipcRenderer.invoke(IPC_CHANNELS.BUG_REPORT_COPY),
    /** New lines while the panel is open; returns the function that stops them */
    watch: (callback: (lines: LogLine[]) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, lines: LogLine[]): void => callback(lines)
      ipcRenderer.on(IPC_CHANNELS.LOGS_LINES, handler)
      void ipcRenderer.invoke(IPC_CHANNELS.LOGS_SUBSCRIBE)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.LOGS_LINES, handler)
        void ipcRenderer.invoke(IPC_CHANNELS.LOGS_UNSUBSCRIBE)
      }
    }
  },

  // Her data in one file: export it, import it (she restarts), show the saved file
  data: {
    exportBackup: (lang: string): Promise<BackupResult> => ipcRenderer.invoke(IPC_CHANNELS.DATA_EXPORT, lang),
    importBackup: (lang: string): Promise<BackupResult> => ipcRenderer.invoke(IPC_CHANNELS.DATA_IMPORT, lang),
    showFile: (file: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.DATA_SHOW_FILE, file)
  },

  // Capri Link: pair Capri Mobile with this PC and see the paired phones
  phoneLink: {
    get: (): Promise<PhoneLinkStatus> => ipcRenderer.invoke(IPC_CHANNELS.PHONE_LINK_GET),
    setEnabled: (on: boolean): Promise<PhoneLinkStatus> => ipcRenderer.invoke(IPC_CHANNELS.PHONE_LINK_ENABLE, on),
    startPairing: (): Promise<PhoneLinkStatus> => ipcRenderer.invoke(IPC_CHANNELS.PHONE_LINK_PAIR),
    cancelPairing: (): Promise<PhoneLinkStatus> => ipcRenderer.invoke(IPC_CHANNELS.PHONE_LINK_CANCEL),
    unpair: (id: string): Promise<PhoneLinkStatus> => ipcRenderer.invoke(IPC_CHANNELS.PHONE_LINK_UNPAIR, id),
    move: (where: 'pc' | 'phone'): Promise<PhoneLinkStatus> => ipcRenderer.invoke(IPC_CHANNELS.PHONE_LINK_MOVE, where),
    onStatus: (callback: (status: PhoneLinkStatus) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, status: PhoneLinkStatus): void => callback(status)
      ipcRenderer.on(IPC_CHANNELS.PHONE_LINK_STATUS, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.PHONE_LINK_STATUS, subscription)
      }
    }
  },

  // Everything Capri needs in Minecraft, installed in a "Capri Craft" launcher profile
  minecraft: {
    installMod: (): Promise<ModInstallResult> => ipcRenderer.invoke(IPC_CHANNELS.MINECRAFT_INSTALL_MOD)
  },

  // Media Controls (Spotify)
  media: {
    control: (action: 'play' | 'pause' | 'play_pause' | 'next' | 'prev'): Promise<{ success: boolean; output: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.MEDIA_CONTROL, action),

    getStatus: (): Promise<{ isPlaying: boolean; title: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.MEDIA_GET_STATUS)
  },

  // NVIDIA ShadowPlay Instant Replay Clipping
  triggerClip: (): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_TRIGGER_CLIP),

  // Autonomous Boredom
  boredom: {
    getEnabled: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.BOREDOM_GET_ENABLED),
    setEnabled: (enabled: boolean): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.BOREDOM_SET_ENABLED, enabled),
    trigger: (category?: 'spotify' | 'youtube' | 'web_search'): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.BOREDOM_TRIGGER, category)
  },

  // Neural Scanner Mode (Screen Region Vision)
  scanner: {
    fitScreen: (): Promise<ScannerBounds | null> => ipcRenderer.invoke(IPC_CHANNELS.SCANNER_FIT_SCREEN),
    setLocalAIEnabled: (enabled:boolean): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.SCANNER_LOCAL_AI,enabled),
    open: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.SCANNER_OPEN),
    close: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.SCANNER_CLOSE),
    toggle: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.SCANNER_TOGGLE),
    getStatus: (): Promise<ScannerStatusPayload> => ipcRenderer.invoke(IPC_CHANNELS.SCANNER_GET_STATUS),
    setBounds: (bounds: Partial<ScannerBounds>): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.SCANNER_SET_BOUNDS, bounds),
    scan: (query?: string): Promise<ScannerScanResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.SCANNER_SCAN, query),
    setContinuous: (enabled: boolean): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.SCANNER_SET_CONTINUOUS, enabled),
    startWatchScreen: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.SCANNER_WATCH_SCREEN_START),
    stopWatchScreen: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.SCANNER_WATCH_SCREEN_STOP),
    toggleWatchScreen: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.SCANNER_WATCH_SCREEN_TOGGLE),
    setIgnoreMouse: (ignore: boolean): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.SCANNER_SET_IGNORE_MOUSE, ignore),
    onEvent: (callback: (event: ScannerEventPayload) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, event: ScannerEventPayload): void => callback(event)
      ipcRenderer.on(IPC_CHANNELS.SCANNER_EVENT, subscription)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.SCANNER_EVENT, subscription)
      }
    }
  },

  // Watch Party & Desktop Control
  watchParty: {
    getStatus: (): Promise<WatchPartyStatusPayload> => ipcRenderer.invoke('watchParty:getStatus'),
    startTiktok: (): Promise<boolean> => ipcRenderer.invoke('watchParty:startTiktok'),
    startYoutube: (): Promise<boolean> => ipcRenderer.invoke('watchParty:startYoutube'),
    startGaming: (): Promise<boolean> => ipcRenderer.invoke('watchParty:startGaming'),
    stop: (): Promise<boolean> => ipcRenderer.invoke('watchParty:stop'),
    next: (): Promise<boolean> => ipcRenderer.invoke('watchParty:next'),
    like: (): Promise<boolean> => ipcRenderer.invoke('watchParty:like'),
    onStateChanged: (callback: (payload: WatchPartyStatusPayload) => void): (() => void) => {
      const sub = (_e: IpcRendererEvent, payload: WatchPartyStatusPayload): void => callback(payload)
      ipcRenderer.on(IPC_CHANNELS.WATCH_PARTY_STATE_CHANGED, sub)
      return (): void => {
        ipcRenderer.removeListener(IPC_CHANNELS.WATCH_PARTY_STATE_CHANGED, sub)
      }
    }
  },
  desktopController: {
    action: (action: string, params?: Record<string, unknown>): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_CONTROLLER_ACTION, action, params)
  }
}

contextBridge.exposeInMainWorld('api', api)
