/**
 * Finds a file the user asked for from the phone ("send me the one called A.2 Derivadas y parciales"),
 * by name, in the folders people keep their files in. Only those folders, never the whole disk.
 */
import { app } from 'electron'
import fs from 'fs'
import os from 'os'
import path from 'path'

export interface FoundFile {
  path: string
  name: string
  size: number
  modified: number
}

const SKIP_DIRS = /^(?:node_modules|\.git|\.svn|\.cache|\.venv|venv|__pycache__|AppData|\$RECYCLE\.BIN|System Volume Information|build|dist|out|target|\.gradle|\.idea|\.vscode)$/i
const MAX_ENTRIES = 40000
const MAX_MS = 6000
const MAX_DEPTH = 6

const MIME: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  zip: 'application/zip',
  rar: 'application/vnd.rar',
  apk: 'application/vnd.android.package-archive'
}

export function mimeOf(name: string): string {
  return MIME[path.extname(name).slice(1).toLowerCase()] || 'application/octet-stream'
}

/** Lowercase, no accents, no punctuation: "A.2 Derivadas y Parciales.pdf" -> "a 2 derivadas y parciales pdf" */
export function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function roots(): string[] {
  const home = os.homedir()
  const named = (['desktop', 'documents', 'downloads', 'pictures', 'videos', 'music'] as const).map((k) => {
    try {
      return app.getPath(k)
    } catch {
      return ''
    }
  })
  const extra: string[] = []
  try {
    for (const entry of fs.readdirSync(home)) if (/^OneDrive/i.test(entry)) extra.push(path.join(home, entry))
  } catch {}
  return [...new Set([...named, ...extra].filter((p) => p && fs.existsSync(p)))]
}

/** How well a file name answers the query: 0 = not at all */
export function score(fileName: string, query: string): number {
  const q = normalize(query.replace(/\.(\w{1,5})$/, ' $1'))
  if (!q) return 0
  const base = normalize(fileName.replace(/\.[^.]+$/, ''))
  const full = normalize(fileName)
  if (base === q || full === q) return 100
  if (base.startsWith(q) || full.startsWith(q)) return 85
  if (base.includes(q) || full.includes(q)) return 75
  const words = q.split(' ').filter((w) => w.length > 1 || /\d/.test(w))
  if (!words.length) return 0
  const have = words.filter((w) => full.split(' ').includes(w) || full.includes(w)).length
  if (have === words.length) return 60
  // Most of it (a word mistyped or missing)
  return have / words.length >= 0.75 && words.length >= 3 ? 40 : 0
}

/** The best match for the query in the user's folders, newest first on a tie */
export async function findFile(query: string): Promise<FoundFile | null> {
  const started = Date.now()
  let seen = 0
  let best: (FoundFile & { score: number }) | null = null
  const queue: { dir: string; depth: number }[] = roots().map((dir) => ({ dir, depth: 0 }))
  while (queue.length && seen < MAX_ENTRIES && Date.now() - started < MAX_MS) {
    const { dir, depth } = queue.shift() as { dir: string; depth: number }
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      seen++
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH && !SKIP_DIRS.test(e.name) && !e.name.startsWith('.')) queue.push({ dir: full, depth: depth + 1 })
        continue
      }
      if (!e.isFile()) continue
      const s = score(e.name, query)
      if (!s || (best && s < best.score)) continue
      let stat: fs.Stats
      try {
        stat = await fs.promises.stat(full)
      } catch {
        continue
      }
      if (!best || s > best.score || stat.mtimeMs > best.modified) {
        best = { path: full, name: e.name, size: stat.size, modified: stat.mtimeMs, score: s }
      }
    }
  }
  if (!best) return null
  const { score: _score, ...file } = best
  return file
}
