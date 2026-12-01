/**
 * The PC's screen for the phone's live view, as a real video capture (getDisplayMedia in a hidden
 * window) instead of asking desktopCapturer for a fresh thumbnail every frame, which was slow (1-2
 * fps) and made the PC stutter. Frames are taken from the running capture with ImageCapture.
 * Measured on a 1080p screen at 960 px wide: 11.5 fps at ~2% CPU, against 2.4 fps at ~8%.
 */
import { app, BrowserWindow, desktopCapturer, screen, session } from 'electron'
import fs from 'fs'
import path from 'path'

const PAGE = `<!doctype html><meta charset="utf-8"><body><canvas id="c"></canvas><script>
let track = null, capture = null
window.startCapture = async (fps) => {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: fps }, audio: false })
  track = stream.getVideoTracks()[0]
  capture = new ImageCapture(track)
  return true
}
window.grab = async (maxW, quality) => {
  if (!capture || !track || track.readyState !== 'live') return null
  const bmp = await capture.grabFrame()
  const scale = Math.min(1, maxW / bmp.width)
  const c = document.getElementById('c')
  c.width = Math.round(bmp.width * scale)
  c.height = Math.round(bmp.height * scale)
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height)
  bmp.close()
  const url = c.toDataURL('image/jpeg', quality)
  return [url.slice(url.indexOf(',') + 1), c.width, c.height]
}
window.stopCapture = () => { if (track) track.stop(); track = null; capture = null }
</script>`

export class ScreenStream {
  private win: BrowserWindow | null = null
  private starting: Promise<boolean> | null = null

  /** Opens the capture (once); false when it can't, and the caller falls back to thumbnails */
  start(fps: number): Promise<boolean> {
    if (this.win && !this.win.isDestroyed()) return Promise.resolve(true)
    if (this.starting) return this.starting
    this.starting = (async () => {
      try {
        const ses = session.fromPartition('capri-screen-stream')
        // The capture asks for "a screen": it gets the main one, with no picker
        ses.setDisplayMediaRequestHandler((_req, callback) => {
          void desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
            const main = String(screen.getPrimaryDisplay().id)
            callback({ video: sources.find((s) => s.display_id === main) || sources[0] })
          })
        })
        const win = new BrowserWindow({ show: false, width: 200, height: 200, webPreferences: { session: ses, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false } })
        // From a file: a data: page isn't a secure context, and only secure ones may capture the screen
        const page = path.join(app.getPath('temp'), 'capri-screen-stream.html')
        fs.writeFileSync(page, PAGE)
        await win.loadFile(page)
        await win.webContents.executeJavaScript(`window.startCapture(${Math.max(1, Math.min(15, fps))})`, true)
        this.win = win
        return true
      } catch (err) {
        console.warn('[PhoneLink] Live capture unavailable, using thumbnails:', err)
        this.stop()
        return false
      } finally {
        this.starting = null
      }
    })()
    return this.starting
  }

  async grab(maxWidth: number, quality: number): Promise<{ data: string; width: number; height: number } | null> {
    const win = this.win
    if (!win || win.isDestroyed()) return null
    const res = (await win.webContents.executeJavaScript(`window.grab(${maxWidth}, ${quality})`)) as [string, number, number] | null
    return res ? { data: res[0], width: res[1], height: res[2] } : null
  }

  stop(): void {
    const win = this.win
    this.win = null
    if (win && !win.isDestroyed()) {
      void win.webContents.executeJavaScript('window.stopCapture && window.stopCapture()').catch(() => undefined)
      win.destroy()
    }
  }
}
