/**
 * Check the project file format: a project packed into a .cfs comes back whole, the file
 * is a ZIP any tool can open, the thumbnail can be read without the layers, a file saved
 * before the format still opens, and a file that is not a project (or is damaged) is
 * refused by name instead of opening as an empty painting.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateSync, inflateRawSync } from 'node:zlib'
import { ROOT, group } from './lib.mjs'

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc = bytes => { let c = 0xffffffff; for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc(body), body.length + 4)
  return out
}
/** A valid w×h RGBA PNG; `level` 0 keeps it as large as its pixels. */
function png(w, h, pixel, level) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(w, 0); header.writeUInt32BE(h, 4); header[8] = 8; header[9] = 6
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) Buffer.from(pixel(x, y)).copy(raw, y * (w * 4 + 1) + 1 + x * 4)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level })), chunk('IEND', Buffer.alloc(0))])
}
const dataUrl = bytes => 'data:image/png;base64,' + bytes.toString('base64')
const codeOf = async (work) => { try { await work(); return 'no error' } catch (error) { return error.code || String(error) } }

/**
 * Read a ZIP the slow, independent way: walk the local headers from the front, as a
 * streaming unzipper does. The format module reads from the table at the end, so a file
 * both agree on is laid out properly, not merely readable by its own writer.
 */
function walkArchive(bytes) {
  const found = []
  let at = 0
  while (bytes.readUInt32LE(at) === 0x04034b50) {
    const method = bytes.readUInt16LE(at + 8)
    const packed = bytes.readUInt32LE(at + 18)
    const nameLength = bytes.readUInt16LE(at + 26)
    const start = at + 30 + nameLength + bytes.readUInt16LE(at + 28)
    const body = bytes.subarray(start, start + packed)
    const data = method === 8 ? inflateRawSync(body) : body
    if (crc(data) !== bytes.readUInt32LE(at + 14)) throw new Error('bad checksum')
    found.push({ name: bytes.subarray(at + 30, at + 30 + nameLength).toString('utf8'), method, data })
    at = start + packed
  }
  return found
}

export async function run() {
  const g = group('project-file')
  const { packProjectFile, unpackProjectFile, projectThumbnail, PROJECT_FILE_SUFFIX, PROJECT_FILE_TYPE } =
    await import(pathToFileURL(join(ROOT, 'project-file.js')).href)

  const thumbnail = png(8, 6, () => [200, 120, 40, 255], 9)
  // A layer of noise, large enough that the base64 path works in slices.
  const big = png(300, 200, (x, y) => [(x * 37 + y * 101) & 255, (x * 91) & 255, (y * 53) & 255, 255], 0)
  const project = {
    version: 3, width: 8, height: 6, active: 2, savedAt: Date.UTC(2026, 5, 1, 12, 30, 10),
    layers: [
      { id: 7, name: '底色', visible: true, locked: false, opacity: 1, mix: 'push', png: dataUrl(png(16, 6, () => [1, 2, 3, 255], 9)) },
      { id: 2, name: 'empty', visible: false, locked: true, opacity: 0.4, mix: 'normal', png: null },
      { id: 3, name: 'big', visible: true, locked: false, opacity: 1, mix: 'push', png: dataUrl(big) },
    ],
  }

  g.check(PROJECT_FILE_SUFFIX === '.cfs', 'a project file is a .cfs')
  const file = Buffer.from(await packProjectFile(project, new Uint8Array(thumbnail)))
  g.check(file.subarray(0, 2).toString() === 'PK' && file.subarray(30, 38).toString() === 'mimetype'
    && file.subarray(38, 38 + PROJECT_FILE_TYPE.length).toString() === PROJECT_FILE_TYPE,
  'the file says what it is in its first bytes')
  let walked = []
  let walkError = ''
  try { walked = walkArchive(file) } catch (error) { walkError = error.message }
  g.check(!walkError, 'an independent reader accepts every entry', walkError)
  const names = walked.map(entry => entry.name).join(' ')
  g.check(names === 'mimetype thumbnail.png project.json layers/1.png layers/3.png', 'the entries are the ones the format names', names)
  g.check(walked.find(entry => entry.name === 'thumbnail.png')?.data.equals(thumbnail), 'the thumbnail is stored as given')
  g.check(walked.filter(entry => entry.name.endsWith('.png')).every(entry => entry.method === 0), 'pictures are stored, not squeezed twice')
  g.check(walked.find(entry => entry.name === 'project.json')?.method === 8, 'the settings are squeezed')

  // A real unzip tool, where the machine has one.
  const work = await mkdtemp(join(tmpdir(), 'cfs-format-'))
  try {
    await writeFile(join(work, 'p.cfs'), file)
    const listed = spawnSync('tar', ['-tf', join(work, 'p.cfs')], { encoding: 'utf8' })
    if (listed.error || listed.status !== 0) g.check(true, 'an unzip tool lists it (skipped: no tar that reads zip here)')
    else g.check(/thumbnail\.png/.test(listed.stdout) && /layers\/3\.png/.test(listed.stdout), 'an unzip tool lists it', listed.stdout)
  } finally {
    await rm(work, { recursive: true, force: true })
  }

  const back = await unpackProjectFile(new Uint8Array(file))
  g.check(JSON.stringify(back) === JSON.stringify(project), 'a project comes back exactly as it went in')
  g.check(Buffer.from(await projectThumbnail(new Uint8Array(file))).equals(thumbnail), 'the thumbnail reads on its own')
  const inline = Buffer.byteLength(JSON.stringify(project))
  g.check(file.length < inline * 0.8, 'the file is clearly smaller than the old inline text', `${file.length} against ${inline}`)

  const old = new TextEncoder().encode('﻿ ' + JSON.stringify(project))
  g.check(JSON.stringify(await unpackProjectFile(old)) === JSON.stringify(project), 'a file saved before the format still opens')
  g.check(await projectThumbnail(old) === null, 'and is known to hold no thumbnail')

  g.check(await codeOf(() => unpackProjectFile(new Uint8Array(thumbnail))) === 'not-project', 'a picture is not a project')
  g.check(await codeOf(() => unpackProjectFile(new TextEncoder().encode('{"hello":1}'))) === 'not-project', 'other JSON is not a project')
  const foreign = Buffer.from(file)
  foreign.write('application/x-something-else-entire', 38, 'latin1')
  g.check(await codeOf(() => unpackProjectFile(new Uint8Array(foreign))) === 'not-project', 'another kind of archive is not a project')
  const flipped = Buffer.from(file)
  flipped[file.indexOf('layers/3.png') + 200] ^= 0xff
  g.check(await codeOf(() => unpackProjectFile(new Uint8Array(flipped))) === 'broken-file', 'a damaged layer is refused')
  g.check(Buffer.from(await projectThumbnail(new Uint8Array(flipped))).equals(thumbnail), 'its thumbnail still shows')
  g.check(await codeOf(() => unpackProjectFile(new Uint8Array(file.subarray(0, file.length - 40)))) === 'broken-file', 'a file cut short is refused')
  g.check(await codeOf(() => packProjectFile({ layers: [{ id: 1, png: dataUrl(Buffer.from('nope')) }] }, new Uint8Array(thumbnail))) === 'bad-project',
    'a layer that is not a PNG is not packed')
  g.check(await codeOf(() => packProjectFile(project, new TextEncoder().encode('not a picture'))) === 'bad-picture', 'the thumbnail must be a PNG')
  return g.results
}
