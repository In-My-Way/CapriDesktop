/**
 * Archives such as Ollama's carry symbolic links (libfoo.so -> libfoo.so.1.2). On exFAT and FAT32
 * tar cannot create them: it unpacks everything else, reports an error and the libraries that
 * were only links are missing. These helpers list the links before unpacking and, afterwards,
 * put a copy of the file each one pointed to in its place.
 */

import * as fs from 'fs'
import * as path from 'path'

export interface ArchiveLink {
  /** Path of the link inside the archive */
  link: string
  /** What it points to, as written */
  target: string
}

/** Links out of the verbose listing `tar -tv` prints: "lrwxrwxrwx user/group 0 2025-01-01 00:00 a/b -> c" */
export function parseTarLinks(listing: string): ArchiveLink[] {
  const links: ArchiveLink[] = []
  for (const line of listing.split(/\r?\n/)) {
    if (!line.startsWith('l')) continue
    const match = /^l\S+\s+\S+\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}(?::\d{2})?\s+(.+?) -> (.+)$/.exec(line)
    if (match) links.push({ link: match[1], target: match[2] })
  }
  return links
}

/**
 * Copies what each link pointed to. A link to a link waits for its turn, so a few passes are made.
 * Links that point outside the folder, or to nothing that was unpacked, are skipped.
 * Returns the links that still have no file.
 */
export function materializeLinks(dest: string, links: ArchiveLink[]): ArchiveLink[] {
  const root = path.resolve(dest)
  let pending = links.slice()
  for (let pass = 0; pass < 5 && pending.length; pass++) {
    const left: ArchiveLink[] = []
    for (const item of pending) {
      const linkPath = path.resolve(root, item.link)
      const targetPath = path.resolve(path.dirname(linkPath), item.target)
      const inside = (p: string): boolean => p === root || p.startsWith(root + path.sep)
      if (!inside(linkPath) || !inside(targetPath) || path.isAbsolute(item.target)) continue
      try {
        if (fs.statSync(targetPath).isFile()) {
          fs.mkdirSync(path.dirname(linkPath), { recursive: true })
          fs.copyFileSync(targetPath, linkPath)
          continue
        }
      } catch {
        // the target is not there (yet)
      }
      left.push(item)
    }
    if (left.length === pending.length) return left
    pending = left
  }
  return pending
}
