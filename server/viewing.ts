import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { mediaFileIdentity } from './fingerprints'
import type { ViewingLut, ViewingProfile } from '../shared/viewing'

const files: Record<ViewingProfile, string> = {
  'sony-slog3-cine': 'sony-s709.cube',
  'apple-log': 'apple-log-rec709.cube'
}

// Snapshot optional resources once, before serving previews or generating thumbnails.
export async function loadViewingLuts() {
  const tables = new Map<ViewingProfile, { path: string; identity: string; table: ViewingLut }>()
  const directories = [process.env.SHOT_MANAGER_LUT_DIRECTORY, process.env.SHOT_MANAGER_FALLBACK_LUT_DIRECTORY]
  await Promise.all((Object.keys(files) as ViewingProfile[]).map(async profile => {
    for (const directory of directories) {
      if (!directory) continue
      const path = join(directory, files[profile])
      try {
        tables.set(profile, await readTable(profile, path))
        return
      } catch { /* Missing or unsupported viewing LUTs are optional. */ }
    }
  }))
  return tables
}

async function readTable(profile: ViewingProfile, path: string) {
  const info = await stat(path)
  if (!info.isFile()) throw new Error('Invalid viewing LUT file.')
  if (info.size > 24 * 1024 * 1024) throw new Error('Viewing LUT is too large.')
  const text = await readFile(path, 'utf8')
  let size = 0
  const values: number[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim()
    if (!line || line.startsWith('TITLE')) continue
    const fields = line.split(/\s+/)
    if (fields[0] === 'LUT_3D_SIZE') { size = Number(fields[1]); continue }
    if (fields[0] === 'DOMAIN_MIN' && fields.slice(1).every((v) => Number(v) === 0)) continue
    if (fields[0] === 'DOMAIN_MAX' && fields.slice(1).every((v) => Number(v) === 1)) continue
    if (fields.length !== 3 || fields.some((v) => !Number.isFinite(Number(v)))) throw new Error('Unsupported viewing LUT.')
    values.push(...fields.map(Number))
  }
  if (!Number.isInteger(size) || size < 2 || size > 65 || values.length !== size ** 3 * 3) throw new Error('Invalid viewing LUT grid.')
  const table = { profile, size, values, fingerprint: createHash('sha256').update(text).digest('hex') }
  return { path, table, identity: mediaFileIdentity(info) }
}
