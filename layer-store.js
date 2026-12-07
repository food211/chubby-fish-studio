/**
 * Where a layered painting lives on the host.
 *
 * A session's state file keeps a small manifest: the layer settings, and for each
 * layer the name of its picture, plus the name of the composite the model looks at.
 * The pictures are files named by the SHA-256 of their bytes, in one folder shared by
 * every session. A layer that did not change keeps its name, so the panel uploads only
 * the layers a pause in painting changed, and two sessions holding the same picture
 * hold one file.
 *
 * A file no manifest names is deleted once it is older than the grace period: a
 * picture the panel just uploaded is named by the push that follows it, so the
 * grace period only has to outlast that one round trip.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Most layers a painting may hold. The one number for the panel (built into client.js),
 * the host's manifest check, the model's prompt and tool, and the manual
 * (scripts/check-skill.mjs holds the manual to it).
 */
export const LAYER_LIMIT = 32
/** Manifest version: layers name their picture (`layer`) instead of carrying it. */
export const MANIFEST_VERSION = 3
const HASH = /^[0-9a-f]{64}$/
// An upload is named by the push that follows it within a second or two; a minute is
// ample, and keeps a long painting session from piling up replaced pictures.
const UNREFERENCED_GRACE_MS = 60 * 1000

export function isLayerHash(value) {
  return typeof value === 'string' && HASH.test(value)
}

/**
 * The media type of picture bytes, read from their signature.
 * @param {Buffer} bytes
 * @returns {'image/png' | 'image/webp' | 'image/jpeg' | undefined}
 */
export function pictureType(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return undefined
  if (bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a) return 'image/png'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  return undefined
}

/**
 * @param {string} dir - the shared picture folder.
 * @param {(from: string, to: string) => Promise<void>} renameReplacing - atomic replace that tolerates Windows locks.
 */
export function createLayerStore(dir, renameReplacing = rename) {
  const fileOf = hash => join(dir, hash)

  /**
   * Store picture bytes; returns their name. Storing a picture already there only
   * restarts its grace period.
   * @param {Buffer} bytes
   * @param {string} [mediaType] - the type the bytes must be, when the caller knows it.
   */
  async function put(bytes, mediaType) {
    const type = pictureType(bytes)
    if (!type || (mediaType && type !== mediaType)) {
      throw Object.assign(new Error(`not a ${mediaType || 'PNG, WebP or JPEG'} picture`), { code: 'bad-picture' })
    }
    const hash = createHash('sha256').update(bytes).digest('hex')
    if (await has(hash)) {
      // The manifest naming it is on its way.
      const now = new Date()
      await utimes(fileOf(hash), now, now).catch(() => {})
      return hash
    }
    await mkdir(dir, { recursive: true })
    const temp = join(dir, hash + '.' + randomUUID() + '.tmp')
    try {
      await writeFile(temp, bytes)
      await renameReplacing(temp, fileOf(hash))
    } finally {
      await unlink(temp).catch(() => {})
    }
    return hash
  }

  async function has(hash) {
    if (!isLayerHash(hash)) return false
    try { return (await stat(fileOf(hash))).isFile() } catch { return false }
  }

  /** The bytes stored under a name; rejects if there are none. */
  async function read(hash) {
    if (!isLayerHash(hash)) throw Object.assign(new Error('not a picture name'), { code: 'bad-layer-hash' })
    return readFile(fileOf(hash))
  }

  /** The names a manifest uses that the folder does not hold. */
  async function missing(manifest) {
    const absent = []
    for (const name of new Set(namesIn(manifest))) if (!(await has(name))) absent.push(name)
    return absent
  }

  /**
   * A version 1 or 2 project carries each layer as a PNG data URL. Store the pictures
   * and return the same project as a manifest.
   */
  async function fromInlineProject(project) {
    if (!Array.isArray(project?.layers)) throw new Error('a stored project has no layers')
    const layers = []
    for (const { png, ...layer } of project.layers) {
      let name = null
      if (png !== null && png !== undefined) {
        const match = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/.exec(String(png))
        if (!match) throw Object.assign(new Error('a stored layer is not a PNG data URL'), { code: 'bad-picture' })
        name = await put(Buffer.from(match[1], 'base64'), 'image/png')
      }
      layers.push({ ...layer, layer: name })
    }
    return { ...project, version: MANIFEST_VERSION, sourceVersion: project.version, layers }
  }

  /** Delete pictures not in the set `named` that are past the grace period; returns how many. */
  async function collect(named, now = Date.now()) {
    let names
    try { names = await readdir(dir) } catch { return 0 }
    let removed = 0
    for (const name of names) {
      if (!isLayerHash(name) || named.has(name)) continue
      try {
        if (now - (await stat(fileOf(name))).mtimeMs < UNREFERENCED_GRACE_MS) continue
        await unlink(fileOf(name))
        removed++
      } catch {
        // already gone
      }
    }
    return removed
  }

  return { put, has, read, missing, fromInlineProject, collect }
}

/** Every picture name a manifest uses. */
export function namesIn(manifest) {
  return (manifest?.layers ?? []).map(layer => layer?.layer).filter(isLayerHash)
}

/**
 * Check a manifest's shape; returns the reason it is refused, or undefined.
 * @param {unknown} manifest
 * @param {number} layerLimit
 */
export function manifestProblem(manifest, layerLimit) {
  if (!manifest || typeof manifest !== 'object') return 'not-an-object'
  if (manifest.version !== MANIFEST_VERSION) return 'version'
  if (!Array.isArray(manifest.layers) || manifest.layers.length < 1 || manifest.layers.length > layerLimit) return 'layer-count'
  for (const layer of manifest.layers) {
    if (!layer || typeof layer !== 'object') return 'layer'
    if (layer.layer !== null && !isLayerHash(layer.layer)) return 'layer-name'
    if ('png' in layer) return 'inline-picture'
  }
  return undefined
}
