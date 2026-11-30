/**
 * Setup output (pip, model downloads, installers) is shown to the user in the window that started
 * it, but it also has to reach the main process console: that is what the terminal of a dev run
 * prints and what the bug report copies (see log-capture.ts). Without this, an install that fails
 * leaves nothing behind to send.
 *
 * Progress bars are the catch: a 2.5 GB download prints hundreds of thousands of "\r" updates, and
 * the log keeps only the last 5000 lines, so they would push out everything useful. They are
 * thinned out here; the window still receives every line.
 */

export type MirrorLevel = 'log' | 'warn' | 'error'
export type MirrorWrite = (level: MirrorLevel, text: string) => void

/** tqdm ("42%|####"), pip/rich ("45 MB/s", "eta 0:00:30") and similar */
const PROGRESS = /\d{1,3}(?:\.\d+)?\s?%|\b\d+(?:\.\d+)?\s?[kKMGT]?i?B\/s\b|\bit\/s\b|\bs\/it\b|\beta\s+\d/i
const ERROR = /^error\b|\berror:|\btraceback\b|\bexception\b|\bfailed\b|\bcould not\b|\bcannot\b|\bno matching distribution\b/i
const WARN = /^warning\b|\bwarn(?:ing)?:|\bdeprecat|\bnot supported\b|\bsymlink/i

/** Labels and percentages are what tell two progress lines of the same file apart from two files */
function progressKey(line: string): { key: string; pct: number | null } {
  const pct = /(\d{1,3}(?:\.\d+)?)\s?%/.exec(line)
  const label = line
    .replace(/[\u2580-\u259f\u2500-\u257f#=>\-|]+/g, ' ')
    .replace(/\d+(?:\.\d+)?/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
  return { key: label, pct: pct ? Number(pct[1]) : null }
}

export function levelOf(line: string): MirrorLevel {
  if (ERROR.test(line)) return 'error'
  if (WARN.test(line)) return 'warn'
  return 'log'
}

export interface SetupLogMirror {
  (step: string, line: string): void
}

/**
 * @param write where the line goes (console.log / warn / error in the app)
 * @param now   clock, replaceable in tests
 */
export function createSetupLogMirror(write: MirrorWrite, now: () => number = Date.now): SetupLogMirror {
  const progress = new Map<string, { pct: number | null; at: number }>()
  let previous = ''
  return (step, rawLine) => {
    const line = String(rawLine ?? '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trim()
    if (!line) return
    const tag = `[Setup:${step}]`
    if (PROGRESS.test(line) && !ERROR.test(line)) {
      const { key, pct } = progressKey(line)
      const id = `${step}|${key}`
      const last = progress.get(id)
      const t = now()
      const due =
        !last ||
        (pct !== null && last.pct !== null && (pct >= last.pct + 10 || (pct >= 100 && last.pct < 100) || pct < last.pct)) ||
        (pct === null && t - last.at >= 10_000)
      if (!due) return
      progress.set(id, { pct, at: t })
      // Many files, many keys: keep the map small
      if (progress.size > 200) progress.delete(progress.keys().next().value as string)
      write('log', `${tag} ${line}`)
      previous = ''
      return
    }
    // The same line twice in a row (retries, repeated warnings) is said once
    if (line === previous) return
    previous = line
    write(levelOf(line), `${tag} ${line}`)
  }
}
