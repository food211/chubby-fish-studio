/**
 * The project file, `.cfs`: every layer of a painting, its settings, and a thumbnail.
 *
 * It is a ZIP archive under our own name, the way .kra and .ora are: any unzip tool can
 * take the layers out, and a field can be added later without breaking older files.
 * Inside, in this order:
 *
 *   mimetype        the format's name, stored first and unsqueezed, so the file can be
 *                   recognised from its first bytes
 *   thumbnail.png   a small picture of the painting, for showing the file before opening it
 *   project.json    the project; each layer's `png` names its picture below, or is null
 *   layers/N.png    the layer pictures, stored as they are: PNG is squeezed already, and
 *                   doing it again costs time and gains nothing
 *
 * Files saved before this format are the project as plain JSON with the pictures inline;
 * they are read too, and have no thumbnail.
 */

/** What a project file's name ends with. */
export const PROJECT_FILE_SUFFIX = '.cfs'
/** The format's name, as the archive's first entry. */
export const PROJECT_FILE_TYPE = 'application/x-chubby-fish-project'

const THUMBNAIL_ENTRY = 'thumbnail.png'
const PROJECT_ENTRY = 'project.json'
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const STORED = 0
const DEFLATED = 8

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()

function crc32(bytes) {
  let crc = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

const failure = (code, message) => Object.assign(new Error(message), { code })
const utf8 = (text) => new TextEncoder().encode(text)
const fromUtf8 = (bytes) => new TextDecoder().decode(bytes)
// ZIP numbers are little-endian.
const u16 = (value) => Uint8Array.of(value & 0xff, (value >>> 8) & 0xff)
const u32 = (value) => Uint8Array.of(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24)
const readU16 = (bytes, at) => bytes[at] | (bytes[at + 1] << 8)
const readU32 = (bytes, at) => (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0

function joinBytes(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) { out.set(part, at); at += part.length }
  return out
}

/** Run bytes through the platform's deflate, one way or the other. */
async function throughStream(bytes, stream) {
  const writer = stream.writable.getWriter()
  // Not awaited before reading: the readable side has to be drained for the write to finish.
  const written = writer.write(bytes).then(() => writer.close())
  const parts = []
  const reader = stream.readable.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
    }
    await written
  } catch (error) {
    // The write fails for the same reason; it is reported once, from here.
    written.catch(() => {})
    throw error
  }
  return joinBytes(parts)
}

/** Whether these bytes start as a PNG does. */
export function isPng(bytes) {
  return bytes.length >= 8 && PNG_SIGNATURE.every((value, index) => bytes[index] === value)
}

/** The bytes a data: address holds. */
export function bytesOfDataUrl(url) {
  const comma = typeof url === 'string' ? url.indexOf(',') : -1
  if (comma < 0 || !url.startsWith('data:')) throw failure('bad-picture', 'not a data: address')
  const binary = atob(url.slice(comma + 1))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** PNG bytes as a data: address. */
export function pngDataUrl(bytes) {
  let binary = ''
  // In slices: one call with a whole picture's bytes as arguments overflows the stack.
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  return 'data:image/png;base64,' + btoa(binary)
}

/** A moment as the two 16-bit numbers a ZIP entry dates itself with. */
function dosStamp(when) {
  const date = new Date(when)
  const year = Math.min(2107, Math.max(1980, date.getFullYear()))
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  }
}

/**
 * Write a ZIP archive.
 * @param {{ name: string, data: Uint8Array, squeeze: boolean }[]} entries - in file order.
 * @param {number} when - the moment every entry is dated.
 * @returns {Promise<Uint8Array>}
 */
async function writeArchive(entries, when) {
  const stamp = dosStamp(when)
  const parts = []
  const directory = []
  let offset = 0
  for (const entry of entries) {
    const name = utf8(entry.name)
    const body = entry.squeeze ? await throughStream(entry.data, new CompressionStream('deflate-raw')) : entry.data
    // Bit 11: the name is UTF-8.
    const shared = joinBytes([u16(20), u16(0x0800), u16(entry.squeeze ? DEFLATED : STORED), u16(stamp.time), u16(stamp.date),
      u32(crc32(entry.data)), u32(body.length), u32(entry.data.length), u16(name.length), u16(0)])
    const local = joinBytes([u32(0x04034b50), shared, name])
    directory.push(joinBytes([u32(0x02014b50), u16(20), shared, u16(0), u16(0), u16(0), u32(0), u32(offset), name]))
    parts.push(local, body)
    offset += local.length + body.length
  }
  const index = joinBytes(directory)
  // The plain ZIP layout counts in 32 and 16 bits; a painting is nowhere near either.
  if (offset + index.length > 0xfffffffe || entries.length > 0xfffe) throw failure('too-big', 'the project is too large for one file')
  return joinBytes([...parts, index,
    u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(index.length), u32(offset), u16(0)])
}

/**
 * Read a ZIP archive's table of contents.
 * @param {Uint8Array} bytes - the whole file.
 * @returns {Map<string, { method: number, crc: number, packed: number, size: number, at: number }>}
 */
function archiveEntries(bytes) {
  // The table's address is in a record at the very end, behind an optional comment.
  let end = -1
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at -= 1) {
    if (readU32(bytes, at) === 0x06054b50) { end = at; break }
  }
  if (end < 0) throw failure('broken-file', 'the file is cut short')
  const count = readU16(bytes, end + 10)
  let at = readU32(bytes, end + 16)
  const entries = new Map()
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > bytes.length || readU32(bytes, at) !== 0x02014b50) throw failure('broken-file', 'the file\'s table of contents is damaged')
    const nameLength = readU16(bytes, at + 28)
    const name = fromUtf8(bytes.subarray(at + 46, at + 46 + nameLength))
    entries.set(name, {
      method: readU16(bytes, at + 10), crc: readU32(bytes, at + 16), packed: readU32(bytes, at + 20),
      size: readU32(bytes, at + 24), at: readU32(bytes, at + 42),
    })
    at += 46 + nameLength + readU16(bytes, at + 30) + readU16(bytes, at + 32)
  }
  return entries
}

/** One entry's content, checked against the checksum the archive holds for it. */
async function archiveRead(bytes, entries, name) {
  const entry = entries.get(name)
  if (!entry) throw failure('broken-file', `the project has no ${name}`)
  if (entry.at + 30 > bytes.length || readU32(bytes, entry.at) !== 0x04034b50) throw failure('broken-file', `${name} is damaged`)
  const start = entry.at + 30 + readU16(bytes, entry.at + 26) + readU16(bytes, entry.at + 28)
  if (start + entry.packed > bytes.length) throw failure('broken-file', `${name} is cut short`)
  const body = bytes.subarray(start, start + entry.packed)
  let data
  if (entry.method === STORED) data = body
  else if (entry.method === DEFLATED) {
    try {
      data = await throughStream(body, new DecompressionStream('deflate-raw'))
    } catch (error) {
      throw failure('broken-file', `${name} cannot be unpacked`)
    }
  } else throw failure('broken-file', `${name} is packed in a way this version cannot read`)
  if (data.length !== entry.size || crc32(data) !== entry.crc) throw failure('broken-file', `${name} is damaged`)
  return data
}

const startsWith = (bytes, text) => text.split('').every((letter, index) => bytes[index] === letter.charCodeAt(0))

/** The entries of a project archive, after checking that it is one. */
function projectEntries(bytes) {
  if (!startsWith(bytes, 'PK')) throw failure('not-project', 'not a project file')
  const entries = archiveEntries(bytes)
  const type = entries.get('mimetype')
  // Stored, so the name sits in the open right after its header.
  if (!type || type.method !== STORED || fromUtf8(bytes.subarray(type.at + 38, type.at + 38 + type.size)) !== PROJECT_FILE_TYPE) {
    throw failure('not-project', 'a ZIP archive, but not a project file')
  }
  return entries
}

/** A project saved before the archive format: plain JSON, pictures inline. */
function legacyProject(bytes) {
  // A text file may open with a byte-order mark and blank space.
  let at = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0
  while (at < bytes.length && (bytes[at] === 0x20 || bytes[at] === 0x09 || bytes[at] === 0x0a || bytes[at] === 0x0d)) at += 1
  if (bytes[at] !== 0x7b) return null
  let project
  try {
    project = JSON.parse(fromUtf8(bytes.subarray(at)))
  } catch (error) {
    throw failure('broken-file', 'the project cannot be read: ' + (error?.message || error))
  }
  if (!project || !Array.isArray(project.layers)) throw failure('not-project', 'not a project file')
  return project
}

/**
 * The thumbnail, from only the start of a project file.
 *
 * A folder of projects is shown by its thumbnails, and reading every file whole for that
 * would mean hundreds of megabytes. The thumbnail is the second entry, so the first part
 * of the file holds it; this walks the entries from the front instead of from the table
 * at the end.
 * @param {Uint8Array} head - the first bytes of the file.
 * @returns {{ png: Uint8Array } | { need: number } | null} the PNG; or how many bytes
 *   from the start are needed when `head` stops short; or null for a file of the older
 *   plain format, which holds no thumbnail.
 * @throws an Error whose code is 'not-project' or 'broken-file'.
 */
export function thumbnailInHead(head) {
  if (!startsWith(head, 'PK')) {
    // Only its first character is looked at: the whole text is not here to parse.
    let at = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0
    while (at < head.length && (head[at] === 0x20 || head[at] === 0x09 || head[at] === 0x0a || head[at] === 0x0d)) at += 1
    if (head[at] === 0x7b) return null
    throw failure('not-project', 'not a project file')
  }
  let at = 0
  for (let index = 0; index < 2; index += 1) {
    if (at + 30 > head.length) return { need: at + 30 }
    if (readU32(head, at) !== 0x04034b50) throw failure('broken-file', 'the file is damaged near its start')
    const method = readU16(head, at + 8)
    const packed = readU32(head, at + 18)
    const nameLength = readU16(head, at + 26)
    const start = at + 30 + nameLength + readU16(head, at + 28)
    if (start + packed > head.length) return { need: start + packed }
    const name = fromUtf8(head.subarray(at + 30, at + 30 + nameLength))
    const data = head.subarray(start, start + packed)
    if (index === 0) {
      if (name !== 'mimetype' || fromUtf8(data) !== PROJECT_FILE_TYPE) throw failure('not-project', 'a ZIP archive, but not a project file')
    } else {
      if (name !== THUMBNAIL_ENTRY || method !== STORED || !isPng(data)) throw failure('broken-file', 'the file holds no thumbnail where one belongs')
      return { png: data }
    }
    at = start + packed
  }
  throw failure('broken-file', 'the file holds no thumbnail')
}

/**
 * Pack a project into a project file.
 * @param {{ savedAt?: number, layers: { png: string | null }[] }} project - the project,
 *   each layer's picture as a PNG data: address.
 * @param {Uint8Array} thumbnail - a small PNG of the whole painting.
 * @returns {Promise<Uint8Array>} the file.
 */
export async function packProjectFile(project, thumbnail) {
  if (!project || !Array.isArray(project.layers)) throw failure('bad-project', 'there is no project to save')
  if (!isPng(thumbnail)) throw failure('bad-picture', 'the thumbnail is not a PNG')
  const pictures = []
  const layers = project.layers.map(({ png, ...rest }, index) => {
    if (!png) return { ...rest, png: null }
    const data = bytesOfDataUrl(png)
    if (!isPng(data)) throw failure('bad-project', 'a layer picture is not a PNG')
    const name = `layers/${index + 1}.png`
    pictures.push({ name, data, squeeze: false })
    return { ...rest, png: name }
  })
  return writeArchive([
    { name: 'mimetype', data: utf8(PROJECT_FILE_TYPE), squeeze: false },
    { name: THUMBNAIL_ENTRY, data: thumbnail, squeeze: false },
    { name: PROJECT_ENTRY, data: utf8(JSON.stringify({ ...project, layers })), squeeze: true },
    ...pictures,
  ], project.savedAt || Date.now())
}

/**
 * Read a project back out of a file, of this format or the older plain one.
 * @param {Uint8Array} bytes - the file.
 * @returns {Promise<object>} the project, layer pictures as PNG data: addresses.
 * @throws an Error whose code is 'not-project' or 'broken-file'.
 */
export async function unpackProjectFile(bytes) {
  const legacy = legacyProject(bytes)
  if (legacy) return legacy
  const entries = projectEntries(bytes)
  let project
  try {
    project = JSON.parse(fromUtf8(await archiveRead(bytes, entries, PROJECT_ENTRY)))
  } catch (error) {
    if (error?.code) throw error
    throw failure('broken-file', 'the project cannot be read: ' + (error?.message || error))
  }
  if (!project || !Array.isArray(project.layers)) throw failure('broken-file', 'the project has no layers')
  const layers = []
  for (const { png, ...rest } of project.layers) {
    if (png === null) { layers.push({ ...rest, png: null }); continue }
    if (typeof png !== 'string') throw failure('broken-file', 'a layer names no picture')
    const data = await archiveRead(bytes, entries, png)
    if (!isPng(data)) throw failure('broken-file', `${png} is not a picture`)
    layers.push({ ...rest, png: pngDataUrl(data) })
  }
  return { ...project, layers }
}

/**
 * The thumbnail of a project file, without unpacking the layers.
 * @param {Uint8Array} bytes - the file.
 * @returns {Promise<Uint8Array | null>} PNG bytes, or null for a file of the older plain
 *   format, which holds none.
 * @throws as unpackProjectFile does.
 */
export async function projectThumbnail(bytes) {
  if (legacyProject(bytes)) return null
  const data = await archiveRead(bytes, projectEntries(bytes), THUMBNAIL_ENTRY)
  if (!isPng(data)) throw failure('broken-file', 'the thumbnail is not a picture')
  return data
}
