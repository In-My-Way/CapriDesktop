/**
 * What the disk a folder lives on can do. exFAT and FAT32 (most external drives and USB sticks)
 * have no symbolic links: a setup step that creates one there fails halfway. Asking first lets the
 * step use real copies instead.
 */

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/** Nearest folder that exists, so a location that is not created yet can still be probed */
function existingAncestor(dir: string): string | null {
  let probe = path.resolve(dir)
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe)
    if (parent === probe) return null
    probe = parent
  }
  return probe
}

/**
 * Whether a symbolic link can be created in this folder (or in the closest folder that exists).
 * Tries it for real: the file system type says less than the answer does (an NTFS disk without
 * the Windows privilege for links says no too).
 */
export function canCreateSymlink(dir: string): boolean {
  const base = existingAncestor(dir)
  if (!base) return false
  let probeDir: string | null = null
  try {
    probeDir = fs.mkdtempSync(path.join(base, '.capri-link-probe-'))
    const target = path.join(probeDir, 'target.txt')
    fs.writeFileSync(target, 'x')
    fs.symlinkSync('target.txt', path.join(probeDir, 'link.txt'))
    return fs.readFileSync(path.join(probeDir, 'link.txt'), 'utf-8') === 'x'
  } catch {
    return false
  } finally {
    if (probeDir) {
      try {
        fs.rmSync(probeDir, { recursive: true, force: true })
      } catch {
        // A leftover empty folder is harmless
      }
    }
  }
}

/**
 * Arguments for `python -m venv` on this disk. Without symlinks the interpreter is copied instead
 * (--copies), and on 64-bit Linux the `lib64 -> lib` link that venv always makes is replaced by a
 * real folder, which it leaves alone when it already exists. Returns the extra arguments and
 * whether that folder has to be created first.
 */
export function venvArgsFor(envDir: string, platform: NodeJS.Platform = process.platform, symlinks: boolean = canCreateSymlink(path.dirname(envDir))): { args: string[]; precreate: string[]; symlinks: boolean } {
  // Windows copies the interpreter by default and never makes links
  if (platform === 'win32' || symlinks) return { args: [], precreate: [], symlinks }
  return { args: ['--copies'], precreate: platform === 'linux' ? [path.join(envDir, 'lib64')] : [], symlinks }
}

/** Free bytes on the disk of a folder that may not exist yet, or null when it can't be read */
export function freeBytesAt(dir: string): number | null {
  const base = existingAncestor(dir) || os.homedir()
  try {
    const s = fs.statfsSync(base)
    return Number(s.bavail) * Number(s.bsize)
  } catch {
    return null
  }
}
