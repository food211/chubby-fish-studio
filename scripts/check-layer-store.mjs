/**
 * Check the host's picture store and its push contract: pictures are stored once by
 * content, a push naming a picture the host lacks is refused with the names, a
 * painting saved by 0.12 (pictures inline) is moved into the store on first read, and
 * the sweep deletes only pictures no session names that are past the grace period.
 */
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm, utimes, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'
import { ROOT, group } from './lib.mjs'

/** A valid w×h RGBA PNG filled with one colour. */
function png(w, h, rgba) {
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
  const header = Buffer.alloc(13)
  header.writeUInt32BE(w, 0); header.writeUInt32BE(h, 4); header[8] = 8; header[9] = 6
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) Buffer.from(rgba).copy(raw, y * (w * 4 + 1) + 1 + x * 4)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
const dataUrl = bytes => 'data:image/png;base64,' + bytes.toString('base64')

export async function run() {
  const g = group('layer-store')
  const { createLayerStore, manifestProblem } = await import(pathToFileURL(join(ROOT, 'layer-store.js')).href)
  const work = await mkdtemp(join(tmpdir(), 'cfs-store-'))
  try {
    const store = createLayerStore(join(work, 'pictures'))
    const red = png(4, 4, [255, 0, 0, 255])
    const blue = png(4, 4, [0, 0, 255, 128])
    const redName = await store.put(red, 'image/png')
    g.check(redName === await store.put(red, 'image/png'), 'a picture stored twice keeps one name')
    g.check((await store.read(redName)).equals(red), 'a picture reads back byte for byte')
    let refused = ''
    try { await store.put(Buffer.from('not a picture at all'), 'image/png') } catch (error) { refused = error.code }
    g.check(refused === 'bad-picture', 'bytes that are not a PNG are refused', refused)

    const blueName = await store.put(blue, 'image/png')
    const manifest = { version: 3, layers: [{ id: 1, layer: redName }, { id: 2, layer: null }, { id: 3, layer: 'f'.repeat(64) }] }
    g.check(JSON.stringify(await store.missing(manifest)) === JSON.stringify(['f'.repeat(64)]), 'missing lists the names the folder lacks')
    g.check(manifestProblem({ version: 2, layers: [{ id: 1, png: null }] }, 32) === 'version', 'an inline project is not a manifest')
    g.check(manifestProblem({ version: 3, layers: Array.from({ length: 33 }, (_, id) => ({ id, layer: null })) }, 32) === 'layer-count', 'the layer cap holds')
    g.check(manifestProblem({ version: 3, layers: [{ id: 1, layer: '../x' }] }, 32) === 'layer-name', 'a name must be a hash')

    // The sweep: an old picture nobody names goes, a named one and a fresh one stay.
    const old = new Date(Date.now() - 60 * 60 * 1000)
    await utimes(join(work, 'pictures', blueName), old, old)
    await utimes(join(work, 'pictures', redName), old, old)
    const fresh = await store.put(png(2, 2, [0, 255, 0, 255]), 'image/png')
    const removed = await store.collect(new Set([redName]))
    const left = (await readdir(join(work, 'pictures'))).sort()
    g.check(removed === 1 && left.includes(redName) && left.includes(fresh) && !left.includes(blueName),
      'the sweep deletes only old pictures no session names', `${removed} removed, left ${left.length}`)
    await utimes(join(work, 'pictures', redName), old, old)
    await utimes(join(work, 'pictures', fresh), old, old)
    await store.put(red, 'image/png')
    g.check((await store.collect(new Set())) === 1 && await store.has(redName) && !(await store.has(fresh)),
      'storing a picture again restarts its grace period')

    // The host: push contract and migration, over the real routes.
    process.env.DSH_HOME = work
    const routes = new Map()
    const scope = { tools: { register() {} }, skills: { register: () => () => {} }, systemPrompt: { section() {} }, get() {}, effect: fn => fn() }
    // A fresh module instance resolves its folders from DSH_HOME, not from an earlier import.
    const { apply } = await import(pathToFileURL(join(ROOT, 'index.js')).href + '?store=' + Date.now())
    const warnings = []
    apply({
      effect: fn => fn(), get() {}, inject: (_, fn) => fn(scope), on() {},
      webServer: { register: ({ path, handler }) => routes.set(path, handler) },
      logger: { warn: message => warnings.push(message), info() {}, debug() {} },
    })
    const request = async (path, method, body, contentType = 'application/json') => {
      const req = new EventEmitter()
      req.method = method
      req.url = path
      req.destroy = () => {}
      req.headers = { 'content-type': contentType }
      const res = { status: 200, body: Buffer.alloc(0), writeHead(code) { this.status = code }, setHeader() {},
        end(text) { this.body = Buffer.from(text ?? '') } }
      const pending = routes.get(path.split('?')[0])(req, res)
      if (body !== undefined) req.emit('data', Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)))
      req.emit('end')
      await pending
      return res
    }
    const upload = await request('/mpx/canvas/layer', 'POST', red, 'image/png')
    const { hash } = JSON.parse(upload.body)
    g.check(upload.status === 200 && hash === redName, 'POST layer answers the content name')
    const served = await request('/mpx/canvas/layer?hash=' + hash, 'GET')
    g.check(served.status === 200 && served.body.equals(red), 'GET layer serves the stored bytes')
    const layers = [{ id: 1, name: 'a', visible: true, locked: false, opacity: 1, mix: 'push', layer: hash },
      { id: 2, name: 'b', visible: true, locked: false, opacity: 1, mix: 'push', layer: 'e'.repeat(64) }]
    const project = { version: 3, width: 4, height: 4, active: 1, savedAt: 1, layers }
    const push = body => request('/mpx/canvas/push', 'POST', { sessionId: 'store', png: dataUrl(blue), meta: {}, ...body })
    const lacking = await push({ project })
    g.check(lacking.status === 409 && JSON.parse(lacking.body).missing?.[0] === 'e'.repeat(64),
      'a push naming an unknown picture is refused with its name', String(lacking.status))
    layers[1].layer = null
    const saved = await push({ project })
    g.check(saved.status === 200, 'a push naming stored pictures saves', String(saved.body))
    const onDisk = JSON.parse(await readFile(join(work, 'canvas-state', 'store.json'), 'utf8'))
    g.check(onDisk.project.layers[0].layer === hash && typeof onDisk.composite === 'string' && !('png' in onDisk),
      'the state file holds names only')
    const last = JSON.parse((await request('/mpx/canvas/last?sessionId=store', 'GET')).body)
    g.check(last.png === dataUrl(blue) && last.project.layers[0].layer === hash, 'last hands back the composite and manifest')

    // A painting 0.12 saved, every picture inline.
    await mkdir(join(work, 'canvas-state'), { recursive: true })
    await writeFile(join(work, 'canvas-state', 'old.json'), JSON.stringify({
      png: dataUrl(blue), meta: { canvas: { width: 4, height: 4 } }, at: 5,
      project: { version: 2, width: 4, height: 4, active: 1, savedAt: 5,
        layers: [{ id: 1, name: 'a', visible: true, locked: false, opacity: 1, mix: 'km', png: dataUrl(red) }] },
    }))
    const migrated = JSON.parse((await request('/mpx/canvas/last?sessionId=old', 'GET')).body)
    const rewritten = JSON.parse(await readFile(join(work, 'canvas-state', 'old.json'), 'utf8'))
    g.check(migrated.project?.version === 3 && migrated.project.layers[0].layer === redName && migrated.project.layers[0].mix === 'km',
      'a 0.12 painting reads back as a manifest', JSON.stringify(migrated.project?.layers?.[0]))
    g.check(rewritten.project.layers[0].layer === redName && !('png' in rewritten), 'and its state file is rewritten once')
    g.check(warnings.length === 0, 'no warnings', warnings.join(' | '))
  } finally {
    await rm(work, { recursive: true, force: true })
  }
  return g.results
}
