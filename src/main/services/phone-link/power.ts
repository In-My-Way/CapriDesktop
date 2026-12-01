/**
 * Turning the PC off, restarting it, putting it to sleep or locking it, when asked from the phone.
 * Shutdown and restart wait a little so a mistake can still be cancelled ("cancel the shutdown").
 */
import { execFile } from 'child_process'
import type { PowerAction } from '../../../shared/phone-link'

export const POWER_DELAY_S = 30

let pending: ReturnType<typeof setTimeout> | null = null

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true }, (err) => (err ? reject(err) : resolve()))
  })
}

/** Does it, and says how many seconds until it happens */
export async function powerAction(action: PowerAction): Promise<number> {
  const win = process.platform === 'win32'
  const mac = process.platform === 'darwin'
  switch (action) {
    case 'shutdown':
    case 'restart':
      if (win) {
        await run('shutdown', [action === 'shutdown' ? '/s' : '/r', '/t', String(POWER_DELAY_S), '/c', action === 'shutdown' ? 'Capri: shutting down (asked from the phone)' : 'Capri: restarting (asked from the phone)'])
        return POWER_DELAY_S
      }
      if (pending) clearTimeout(pending)
      pending = setTimeout(() => {
        pending = null
        const cmd = mac
          ? ['osascript', ['-e', `tell application "System Events" to ${action === 'shutdown' ? 'shut down' : 'restart'}`]]
          : ['systemctl', [action === 'shutdown' ? 'poweroff' : 'reboot']]
        void run(cmd[0] as string, cmd[1] as string[]).catch((err) => console.warn('[PhoneLink] Power action failed:', err))
      }, POWER_DELAY_S * 1000)
      return POWER_DELAY_S
    case 'cancel':
      if (pending) {
        clearTimeout(pending)
        pending = null
      }
      if (win) await run('shutdown', ['/a']).catch(() => undefined)
      return 0
    case 'sleep':
      if (win) await run('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'])
      else if (mac) await run('pmset', ['sleepnow'])
      else await run('systemctl', ['suspend'])
      return 0
    case 'lock':
      if (win) await run('rundll32.exe', ['user32.dll,LockWorkStation'])
      else if (mac) await run('pmset', ['displaysleepnow'])
      else await run('loginctl', ['lock-session'])
      return 0
  }
}
