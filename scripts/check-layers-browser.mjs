// Run with PLAYWRIGHT_MODULE pointing to an installed playwright-core entry point.
// BROWSER_EXE optionally selects a local Chromium or Edge executable.
// BROWSER_GL=hardware uses the machine's GPU instead of SwiftShader.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const playwright = process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href
  : 'playwright-core'
const { chromium } = await import(playwright)
const work = await mkdtemp(join(tmpdir(), 'cfs-layers-'))
process.env.DSH_HOME = work
const { apply } = await import('../index.js')
const routes = new Map()
const tools = new Map()
const scope = {
  tools: { register: definition => tools.set(definition.name, definition) }, skills: { register() {} }, systemPrompt: { section() {} },
  get() {}, effect: fn => fn(),
}
let disposeHost
function startHost() {
  apply({
    effect: fn => fn(), get() {}, inject: (_, fn) => fn(scope),
    on: (event, fn) => { if (event === 'dispose') disposeHost = fn },
    webServer: { register: ({ path, handler }) => routes.set(path, handler) },
    logger: console,
  })
}
startHost()

const mountHook = '    // ------------------------------------------------------------------ views'
const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
assert(source.includes(mountHook))
const client = source.replace(mountHook, `
    // The plugin binds the host locale service in apply(); this page mounts without it.
    localeService = { getSnapshot: () => ({ active: 'en' }) };
    window.mountTestStudio = (id, project) => {
      mountCanvas(document.querySelector('main'), id, {}, project);
      return CACHE;
    };
    window.seedTestStudio = seedFromHost;
    window.pushTestStudio = () => pushNow(CACHE, 'test');
`)
let layerUploads = 0
const server = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/mpx/canvas/layer') layerUploads++
  const route = routes.get(req.url.split('?')[0])
  if (route) return route(req, res)
  if (req.url === '/client.js') {
    res.setHeader('content-type', 'text/javascript; charset=utf-8')
    return res.end(client)
  }
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.end(`<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#171720}main{height:100vh}</style>
    <main></main><script>window.__ModuleLoader__={load(m){m.factory(()=>({}))}}</script>
    <script src="/client.js"></script>`)
}).listen(0, '127.0.0.1')
await new Promise(resolve => server.once('listening', resolve))
const url = `http://127.0.0.1:${server.address().port}`

let browser
try {
  browser = await chromium.launch({
    executablePath: process.env.BROWSER_EXE,
    args: process.env.BROWSER_GL === 'hardware' ? [] : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  })
  const page = await browser.newPage({ viewport: { width: 860, height: 820 } })
  // A headless browser cannot show a file dialog; this run takes the plain download path.
  // The dialogs themselves are covered by check-project-files.mjs.
  await page.addInitScript(() => { window.showSaveFilePicker = undefined; window.showOpenFilePicker = undefined })
  const errors = []
  page.on('pageerror', error => errors.push(String(error)))
  page.on('console', message => {
    // '[mpx]' warnings mark a degraded path, e.g. layer encoding off the worker.
    if (message.type() === 'error' || (message.type() === 'warning' && message.text().startsWith('[mpx]') && !message.text().includes('no file dialogs here'))) {
      errors.push(message.text())
    }
  })
  const run = fn => page.evaluate(fn)
  const ui = key => page.locator(`[data-layer-control="${key}"]`)
  async function ready() {
    await page.waitForFunction(() => document.querySelector('[data-mpx-root]')?.shadowRoot.querySelector('.app-ready'))
  }
  async function boot(session = 'check-layers') {
    await page.goto(url)
    await page.evaluate(async id => {
      const project = await seedTestStudio(id)
      window.studio = mountTestStudio(id, project)
    }, session)
    await ready()
  }
  const brush = (color, strength, points, options = {}) => page.evaluate(async args =>
    await studio.api.stroke(args.points, {
      color: args.color, strength: args.strength, size: 116, brushType: 'soft',
      wetness: 0, drip: 'off', ...args.options,
    }), { color, strength, points, options })
  const state = () => run(() => studio.api.state().layers)
  const sample = () => run(() => studio.api.sample([[170, 160]])[0].rgb)
  const raster = (x = 170, y = 160) => page.evaluate(([x, y]) =>
    Array.from(window._painter.readPixelRegion(x, y, 1, 1)), [x, y])
  const edit = (action, id, value) => page.evaluate(([action, id, value]) =>
    studio.api.layerEdit(action, id, value), [action, id, value])
  const trigger = page.locator('.cfs-layers-trigger')
  const panel = page.locator('#cfs-layers')
  // The active layer's blend mode, opacity and actions sit in a drawer its row opens.
  const expand = async () => {
    if (await ui('details').getAttribute('aria-expanded') !== 'true') await ui('details').click()
  }
  const open = async () => { await trigger.click(); await expand() }

  await boot()
  assert.equal(await trigger.count(), 1)
  assert.equal(await page.locator('.header-container .cfs-layers-trigger').count(), 0)
  assert.equal(await trigger.getAttribute('aria-label'), await trigger.getAttribute('title'))
  assert.equal(await trigger.getAttribute('aria-controls'), 'cfs-layers')
  assert.equal(await trigger.locator('svg').getAttribute('stroke'), 'currentColor')
  assert(await run(() => {
    const root = document.querySelector('[data-mpx-root]').shadowRoot
    const ruler = root.querySelector('.value-ruler').getBoundingClientRect()
    const button = root.querySelector('.cfs-layers-trigger').getBoundingClientRect()
    const colors = root.querySelector('.color-indicators').getBoundingClientRect()
    return ruler.right <= button.left && button.right <= colors.left
      && Math.abs(button.top + button.height / 2 - colors.top - colors.height / 2) < 1
  }))
  await run(() => { document.querySelector('main').style.width = '320px' })
  assert(await page.locator('.color-indicators').evaluate(el => el.getBoundingClientRect().right <= 320))
  await trigger.focus()
  await trigger.press('Space')
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true')
  assert(await panel.isVisible())
  assert(await panel.evaluate(el => {
    const bounds = el.getBoundingClientRect()
    return bounds.left >= 0 && bounds.right <= 320
  }))
  assert.equal(await ui('mix').count(), 0)
  await expand()
  await ui('add').click()
  assert.equal((await state()).items.length, 2)
  await ui('delete').click()
  assert.equal((await state()).items.length, 1)
  await ui('add').press('Escape')
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
  assert(await panel.isHidden())
  assert(await trigger.evaluate(el => el.getRootNode().activeElement === el))
  await trigger.press('Enter')
  await ui('close').click()
  assert(await panel.isHidden())
  await run(() => { document.querySelector('main').style.width = '' })
  assert.deepEqual(await sample(), [255, 255, 255])
  assert((await brush('#1155cc', 100, [[125, 160], [220, 160]])).ok)
  const blue = await sample()
  assert(blue[2] > blue[0] + 50)
  await open()
  const bottom = (await state()).active
  await ui('add').click()
  const top = (await state()).active
  assert.notEqual(bottom, top)
  // New layers push pigment by default; this part paints the layer on its own.
  assert.equal(await ui('mix').inputValue(), 'push')
  // The menu offers only blend modes; Normal is the push layer and the legacy modes stay hidden.
  const offered = await ui('mix').locator('option').evaluateAll(options => options.map(option => option.value))
  assert.equal(offered[0], 'push')
  assert(!offered.includes('normal') && !offered.includes('km') && offered.includes('multiply'), String(offered))
  await edit('mix', top, 'normal')
  assert.equal(await ui('mix').inputValue(), 'normal')
  assert.deepEqual(await raster(), [0, 0, 0, 0])
  assert((await brush('#ffdc15', 45, [[170, 160]])).ok)
  const first = await raster()
  const edge = await raster(190, 160)
  assert(first[3] > 0 && first[3] < 255)
  assert.deepEqual(first.slice(0, 3), [255, 220, 21])
  assert(edge[3] > 0 && edge[3] < first[3])
  assert.deepEqual(edge.slice(0, 3), first.slice(0, 3))
  for (let index = 0; index < 3; index++) await brush('#ffdc15', 70, [[170, 160]])
  const yellow = await raster()
  const normal = await sample()
  await edit('mix', top, 'km')
  const km = await sample()
  // 90% yellow coverage over blue: KM leaves a green cast that plain "over" does not.
  const greenOverRed = ([r, g]) => g - r
  assert(greenOverRed(km) > greenOverRed(normal) + 10, `km ${km} vs normal ${normal}`)
  assert.deepEqual(await raster(), yellow)
  const exported = await run(async () => {
    const image = new Image()
    image.src = studio.api.snapshot('image/png')
    await image.decode()
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d')
    context.drawImage(image, -170, -160)
    return Array.from(context.getImageData(0, 0, 1, 1).data)
  })
  assert.deepEqual(exported, [...km, 255])

  await ui('visible-' + bottom).click()
  assert.equal(await ui('visible-' + bottom).getAttribute('aria-pressed'), 'false')
  const onWhite = await sample()
  const expectedWhite = yellow.slice(0, 3).map(x => Math.round(x * yellow[3] / 255 + 255 - yellow[3]))
  assert(onWhite.every((x, i) => Math.abs(x - expectedWhite[i]) <= 1))
  await ui('visible-' + bottom).click()
  await ui('select-' + bottom).click()
  const blueRaster = await raster()
  assert.deepEqual(blueRaster, [...blue, 255])
  await edit('opacity', bottom, 0)
  assert.deepEqual(await sample(), onWhite)
  await edit('opacity', bottom, 1)
  // With the lower layer active, the upper stack goes through the composite cache
  // when it has no km layer, and is drawn live when it does.
  assert.deepEqual(await sample(), km)
  await edit('mix', top, 'normal')
  assert.deepEqual(await sample(), normal)
  await edit('mix', top, 'km')
  assert.deepEqual(await sample(), km)
  await ui('select-' + top).click()
  assert.deepEqual(await sample(), km)
  assert.deepEqual(await raster(), yellow)
  await ui('select-' + top).dblclick()
  await ui('name').fill('黄釉')
  await ui('name').press('Enter')
  assert.equal((await state()).items.find(layer => layer.id === top).name, '黄釉')
  await ui('lock').click()
  assert.equal((await brush('#000000', 100, [[170, 160]])).reason, 'layer-unavailable')
  assert.equal(await run(() => studio.api.clearCanvas()), false)
  await ui('lock').click()
  await ui('down').focus()
  await ui('down').press('Enter')
  assert.equal((await state()).items[0].id, top)
  await ui('up').click()
  await ui('copy').click()
  const copy = (await state()).active
  assert.deepEqual(await raster(), yellow)
  await ui('delete').click()
  assert.equal((await state()).items.length, 2)
  await run(() => studio.api.undo())
  assert.equal((await state()).active, copy)
  await run(() => studio.api.redo())
  assert.equal((await state()).items.length, 2)
  await ui('select-' + top).dragTo(ui('select-' + bottom))
  assert.equal((await state()).items[0].id, top)
  await ui('up').click()
  assert.deepEqual(await sample(), km)
  if (process.env.LAYER_SCREENSHOT) await page.screenshot({ path: process.env.LAYER_SCREENSHOT })

  const downloadPromise = page.waitForEvent('download')
  await ui('export').click()
  const projectFile = join(work, 'test.cfs')
  await (await downloadPromise).saveAs(projectFile)
  const exportedProject = JSON.parse(await readFile(projectFile, 'utf8'))
  // The host is the only saved copy: the state file names each picture, the .cfs
  // file carries them inline, and the settings agree.
  assert(await run(() => pushTestStudio()))
  const disk = join(work, 'canvas-state', 'check-layers.json')
  const pictures = join(work, 'canvas-state', 'pictures')
  const persisted = JSON.parse(await readFile(disk, 'utf8')).project
  const settings = layers => layers.map(({ png, layer, ...rest }) => rest)
  assert.equal(persisted.version, 3)
  assert.equal(persisted.active, exportedProject.active)
  assert.deepEqual(settings(persisted.layers), settings(exportedProject.layers))
  assert.deepEqual(persisted.layers.map(layer => layer.layer !== null), exportedProject.layers.map(layer => layer.png !== null))
  assert.equal(await run(() => localStorage.getItem('mpx:check-layers:cfs_layers_v1')), null)
  // A save after a settings change uploads no picture; painting one layer uploads that one.
  let uploads = layerUploads
  await edit('opacity', bottom, 0.5)
  assert(await run(() => pushTestStudio()))
  assert.equal(layerUploads, uploads)
  await edit('opacity', bottom, 1)
  assert(await run(() => pushTestStudio()))
  assert.equal(layerUploads, uploads)
  await boot()
  assert.deepEqual(await sample(), km)
  assert.deepEqual(await raster(), yellow)
  await run(() => localStorage.clear())
  disposeHost()
  startHost()
  await boot()
  assert.deepEqual(await sample(), km)
  assert.deepEqual(await raster(), yellow)
  assert.equal((await state()).items.find(layer => layer.id === top).name, '黄釉')
  // A picture the host lost (swept) is uploaded again: the push is refused with its
  // name, and the retry sends it.
  const named = JSON.parse(await readFile(disk, 'utf8')).project.layers.find(layer => layer.layer).layer
  await unlink(join(pictures, named))
  uploads = layerUploads
  await edit('opacity', bottom, 0.5)
  assert(await run(() => pushTestStudio()))
  assert.equal(layerUploads, uploads + 1)
  assert((await readdir(pictures)).includes(named))
  await edit('opacity', bottom, 1)

  const resized = await run(() => studio.api.resizeTo(600))
  assert(resized.ok && resized.resized)
  const dx = Math.round((resized.canvas.width - 680) / 2)
  const dy = Math.round((resized.canvas.height - 572) / 2)
  assert((await raster(170 + dx, 160 + dy)).every((value, index) => Math.abs(value - yellow[index]) <= 1))
  await edit('select', bottom)
  assert.deepEqual(await raster(170 + dx, 160 + dy), blueRaster)
  await open()
  await page.locator('.cfs-layer-actions input[type=file]').setInputFiles(projectFile)
  await page.waitForFunction(() => studio.api.state().canvas.width === 680 && studio.api.state().layers.active > 1)
  assert.deepEqual(await sample(), km)
  assert.deepEqual(await raster(), yellow)

  const legacy = await run(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 680
    canvas.height = 572
    const context = canvas.getContext('2d')
    context.fillStyle = '#428771'
    context.fillRect(0, 0, 680, 572)
    return canvas.toDataURL('image/png')
  })
  await page.evaluate(png => localStorage.setItem('mpx:legacy:mixbox_canvas_v1', png), legacy)
  await boot('legacy')
  assert.equal((await state()).items.length, 1)
  assert.deepEqual(await raster(), [66, 135, 113, 255])
  await open()
  // These layers paint on their own, without reading the layers below.
  const addIndependent = async () => {
    await ui('add').click()
    await edit('mix', (await state()).active, 'normal')
  }
  await addIndependent()
  assert((await brush('#d03461', 40, [[170, 160], [205, 160]], { brushType: 'watercolor', wetness: 70 })).ok)
  const wet = await raster()
  assert(wet[3] > 0 && wet[3] < 255 && wet[0] > 195 && wet[1] < 75)
  await addIndependent()
  await brush('#000000', 100, [[150, 160], [210, 160]], { tool: 'smudge' })
  assert.deepEqual(await raster(), [0, 0, 0, 0])
  await brush('#8e4dbd', 50, [[170, 160]], { clip: [[160, 150], [180, 150], [180, 170], [160, 170]] })
  assert((await raster())[3] > 0)
  assert.deepEqual(await raster(190, 160), [0, 0, 0, 0])
  assert(await run(() => studio.api.clearCanvas()))
  assert.deepEqual(await raster(), [0, 0, 0, 0])
  await run(() => studio.api.undo())
  assert((await raster())[3] > 0)
  // Smudging out of a stroke pushes its paint onto the empty layer beside it, in
  // its own colour, and the push dies out rather than running to the end of the drag.
  await addIndependent()
  for (let index = 0; index < 3; index++) await brush('#3a7fa8', 100, [[500, 30], [500, 130]], { size: 50 })
  assert.deepEqual(await raster(560, 80), [0, 0, 0, 0])
  await brush('#000000', 80, [[470, 80], [620, 80]], { tool: 'smudge', size: 40 })
  const smeared = await raster(560, 80)
  assert(smeared[3] > 120 && smeared[2] > smeared[0] + 60, `smudge pushed ${smeared}`)
  assert((await raster(600, 80))[3] <= 8, 'a push runs on instead of dying out')
  // The watercolor tip wets the paper instead of pushing: the paint bleeds out
  // sideways while the water dries, and no brush colour is laid or deposited.
  // The thick paint itself is a store and is not washed out.
  await addIndependent()
  for (let index = 0; index < 3; index++) await brush('#3a7fa8', 100, [[300, 30], [300, 130]], { size: 50 })
  const fringe = async () => {
    let cover = 0
    // Just outside the stroke's edge, where there was next to no paint. The tip is
    // a random scatter of dots, so wetness is patchy: read a patch, not a pixel.
    for (const y of [68, 74, 80, 86, 92]) for (const x of [244, 248, 252, 256]) cover += (await raster(x, y))[3]
    return cover
  }
  const dryFringe = await fringe()
  const dryCore = await raster(300, 80)
  // Drag along the stroke's edge, so the fringe lies under the tip. Smudging down the
  // middle left the fringe at the rim of the wet patch, and the tip's random dots wet it
  // in some runs and not in others: the check measured the dice, not the bleed.
  await brush('#000000', 80, [[262, 60], [262, 100]], { tool: 'smudge', size: 40, brushType: 'watercolor' })
  // The flow runs once per frame while the paper dries; run it here rather than wait on the clock.
  await run(() => { for (let frame = 0; frame < 40; frame++) window._painter._applyWetBleed() })
  const wetFringe = await fringe()
  const wetState = await run(() => {
    const p = window._painter, gl = p.gl, out = []
    gl.bindFramebuffer(gl.FRAMEBUFFER, p.framebuffers.wetHeatmap)
    for (const x of [246, 256, 280, 300]) { const px = new Uint8Array(4); gl.readPixels(x, p.canvas.height - 80, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); out.push(px[0]) }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    return JSON.stringify({ flag: p._wetSmudge, start: p._smudgeStart, wet: out, frames: p._wetHeatFrames, active: p._wetPaperActive })
  })
  assert(wetFringe > dryFringe + 40, `wet smudge did not bleed: ${dryFringe} -> ${wetFringe} ${wetState}`)
  const bled = await raster(266, 80)
  assert(bled[3] === 0 || bled[2] > bled[0] + 40, `wet smudge laid colour: ${bled}`)
  const wetCore = await raster(300, 80)
  assert(wetCore[3] >= dryCore[3] - 12 && wetCore[2] > wetCore[0] + 60, `wet smudge washed out the stroke: ${dryCore} -> ${wetCore}`)

  // A push layer over an opaque blue band. A weak yellow dab mostly drags the
  // blue around, as it would on one canvas; on a normal layer the dab lands on
  // the empty layer at full strength.
  await addIndependent()
  for (let index = 0; index < 3; index++) await brush('#1155cc', 100, [[150, 400], [550, 400]])
  const band = await page.evaluate(() => studio.api.sample([[250, 400]])[0].rgb)
  await ui('add').click()
  assert.equal(await ui('mix').inputValue(), 'push')
  const dab = async (x) => {
    assert((await brush('#ffdc15', 45, [[x, 400]])).ok)
    return page.evaluate(x => studio.api.sample([[x, 400]])[0].rgb, x)
  }
  const pushed = await dab(250)
  await edit('mix', (await state()).active, 'normal')
  const layered = await state()
  assert.equal(layered.items.find(layer => layer.id === layered.active).mix, 'normal')
  const plain = await dab(450)
  const away = color => color.reduce((sum, x, i) => sum + Math.abs(x - band[i]), 0)
  assert(away(pushed) <= 12, `${pushed} vs ${band}`)
  assert(away(plain) > 60, `${plain} vs ${band}`)

  // RGB blend modes follow Photoshop with the paper as the bottom layer.
  await addIndependent()
  for (let index = 0; index < 3; index++) await brush('#ffdc15', 100, [[350, 400], [350, 520]])
  const swatch = await raster(350, 400)
  const offBand = await raster(350, 520)
  assert(swatch[3] === 255 && offBand[3] === 255, `${swatch} ${offBand}`)
  const shownAt = (x, y) => page.evaluate(([x, y]) => studio.api.sample([[x, y]])[0].rgb, [x, y])
  await ui('mix').selectOption('multiply')
  const multiplied = await shownAt(350, 400)
  const expectMultiply = band.map((b, i) => Math.round(b * swatch[i] / 255))
  assert(multiplied.every((x, i) => Math.abs(x - expectMultiply[i]) <= 2), `${multiplied} vs ${expectMultiply}`)
  await ui('mix').selectOption('screen')
  // The legacy picture covers the whole canvas; hidden, bare paper shows off the band.
  const legacyLayer = (await state()).items[0].id
  await edit('visible', legacyLayer)
  assert.deepEqual(await shownAt(350, 520), [255, 255, 255])
  await edit('visible', legacyLayer)
  await ui('mix').selectOption('push')
  assert.deepEqual(await shownAt(350, 400), swatch.slice(0, 3))
  assert.equal(await page.evaluate(() => studio.api.layerEdit('mix', studio.api.state().layers.active, 'vivid')), false)

  // Switching layers does not change the picture: a translucent stroke looks the
  // same whether its layer is active or composited from below.
  assert((await brush('#d0207a', 25, [[200, 560], [520, 560]])).ok)
  const look = () => page.evaluate(() => studio.api.sample([[300, 560], [450, 562]]).map(p => p.rgb))
  const translucent = await page.evaluate(() => Array.from(window._painter.readPixelRegion(300, 560, 1, 1)))
  assert(translucent[3] > 0 && translucent[3] < 255, `${translucent}`)
  const painterLayer = (await state()).active
  const asActive = await look()
  await edit('add', painterLayer)
  const other = (await state()).active
  for (let round = 0; round < 4; round++) {
    const fromBelow = await look()
    for (let i = 0; i < asActive.length; i++) {
      assert(fromBelow[i].every((x, k) => Math.abs(x - asActive[i][k]) <= 1), `round ${round}: ${fromBelow[i]} vs ${asActive[i]}`)
    }
    await edit('select', painterLayer)
    assert.deepEqual(await look(), asActive)
    await edit('select', other)
  }

  // A layer edit made off the canvas (no pointerup) still reaches the host, and the
  // freshly painted layer, encoded by the worker, reloads losslessly from there.
  assert((await brush('#d0207a', 60, [[300, 480], [500, 470]])).ok)
  await edit('add', (await state()).active)
  const painted = await page.evaluate(() => studio.api.sample([[400, 475]])[0].rgb)
  const layerCount = (await state()).items.length
  const legacyDisk = join(work, 'canvas-state', 'legacy.json')
  let hostLayers = 0
  for (let attempt = 0; attempt < 60 && hostLayers !== layerCount; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100))
    hostLayers = JSON.parse(await readFile(legacyDisk, 'utf8').catch(() => '{}')).project?.layers.length
  }
  assert.equal(hostLayers, layerCount)
  await boot('legacy')
  assert.equal((await state()).items.length, layerCount)
  assert.deepEqual(await page.evaluate(() => studio.api.sample([[400, 475]])[0].rgb), painted)

  // A version 1 project loads with spectral layers as km and the rest as normal.
  await edit('mix', (await state()).items[1].id, 'push')
  const current = await run(() => studio.api.project())
  const v1 = { ...current, version: 1, layers: current.layers.map(({ mix, ...layer }) =>
    ({ ...layer, spectral: mix !== 'normal', pushBelow: mix === 'push' })) }
  const expectedMix = current.layers.map(({ mix }) => mix === 'normal' ? 'normal' : 'km')
  assert(expectedMix.includes('km') && expectedMix.includes('normal'))
  await page.evaluate(project => localStorage.setItem('mpx:v1-project:cfs_layers_v1', JSON.stringify(project)), v1)
  await boot('v1-project')
  assert.deepEqual((await state()).items.map(({ mix }) => mix), expectedMix)
  // What 0.12 left in localStorage is gone once the host has saved it.
  assert(await run(() => pushTestStudio()))
  assert.equal(await run(() => localStorage.getItem('mpx:v1-project:cfs_layers_v1')), null)
  assert.equal(JSON.parse(await readFile(join(work, 'canvas-state', 'v1-project.json'), 'utf8')).project.layers.length, v1.layers.length)

  // A saved painting that cannot be loaded is not replaced by the blank stack: saving
  // waits, visibly, until the user changes the painting.
  const brokenDisk = join(work, 'canvas-state', 'broken.json')
  const brokenState = JSON.parse(await readFile(join(work, 'canvas-state', 'v1-project.json'), 'utf8'))
  brokenState.project.layers[0].layer = '0'.repeat(64)
  await writeFile(brokenDisk, JSON.stringify(brokenState))
  await boot('broken')
  assert.equal(await page.locator('[role=alert]').count(), 1)
  assert.equal(await run(() => pushTestStudio()), false)
  assert.equal(JSON.parse(await readFile(brokenDisk, 'utf8')).project.layers[0].layer, '0'.repeat(64))
  assert.equal(await page.locator('.mpx-notice').count(), 1)
  assert((await brush('#1155cc', 90, [[200, 200], [300, 200]])).ok)
  assert(await run(() => pushTestStudio()))
  assert.notEqual(JSON.parse(await readFile(brokenDisk, 'utf8')).project.layers[0].layer, '0'.repeat(64))
  // These are this case working: the missing picture's 404, the failed restore, the
  // alert, the paused saves. Nothing else may warn.
  const expected = ['Failed to load resource', '[mpx] layered project restore failed', '[mpx] alert:', '[mpx] save to host failed']
  for (const prefix of expected) assert(errors.some(text => text.startsWith(prefix)), prefix)
  errors.splice(0, errors.length, ...errors.filter(text => !expected.some(prefix => text.startsWith(prefix))))

  // Undo history on the largest canvas with several painted layers: each small dab
  // costs the tiles it touched, so the full 50 steps fit and undo/redo give the
  // exact pixels back.
  await boot('history')
  assert((await run(() => studio.api.resizeTo(1000))).ok)
  for (let index = 0; index < 5; index++) {
    await edit('add', (await state()).active)
    assert((await brush('#1155cc', 90, [[100, 100 + index * 150], [1300, 100 + index * 150]])).ok)
  }
  const layerHash = () => run(() => {
    const p = window._painter
    const data = p.readPixelRegion(0, 0, p.canvas.width, p.canvas.height)
    let hash = 0
    for (let i = 0; i < data.length; i++) hash = (hash * 31 + data[i]) | 0
    return hash
  })
  const smallDab = index => brush('#d0207a', 60, [[150 + (index % 20) * 55, 900 + Math.floor(index / 20) * 60]], { size: 20 })
  for (let index = 0; index < 40; index++) assert((await smallDab(index)).ok)
  const midway = await layerHash()
  for (let index = 40; index < 60; index++) assert((await smallDab(index)).ok)
  const latest = await layerHash()
  const history = await run(() => {
    const { frames, step } = window._painter._mpxLayers
    const tilesOf = frame => frame.layers.flatMap(layer => layer.tiles?.tiles ?? []).filter(Boolean)
    const shown = new Set(tilesOf(frames[step]))
    const only = new Set(frames.flatMap(tilesOf).filter(tile => !shown.has(tile)))
    let bytes = 0
    for (const tile of only) bytes += tile.byteLength
    return { length: frames.length, step, bytes, layer: window._painter.canvas.width * window._painter.canvas.height * 4 }
  })
  assert.equal(history.length, 50, `history kept ${history.length} steps`)
  assert(history.bytes < history.layer, `50 dabs cost ${history.bytes} bytes, a whole layer is ${history.layer}`)
  for (let index = 0; index < 20; index++) await run(() => studio.api.undo())
  assert.equal(await layerHash(), midway)
  for (let index = 0; index < 20; index++) await run(() => studio.api.redo())
  assert.equal(await layerHash(), latest)
  // The layer cap is the same for the panel and the host project check.
  while ((await state()).items.length < 32) assert(await edit('add', (await state()).active))
  assert.equal(await edit('add', (await state()).active), false)

  // The agent edits layers with the panel's rights, over the same op channel and the
  // same rules, and every edit but select is one undo step.
  await boot('agent-layers')
  assert(await run(() => pushTestStudio()))
  const layersTool = (edits) => tools.get('canvas_layers').execute({ edits }, { agent: { session: { id: 'agent-layers' } } })
  const base = (await state()).active
  let said = await layersTool([{ action: 'add', name: '人物' },
    { action: 'mix', mix: 'multiply' }, { action: 'opacity', opacity: 60 }])
  let layers = await state()
  const figure = layers.active
  const figureLayer = layers.items.find(layer => layer.id === figure)
  assert.notEqual(figure, base)
  assert.deepEqual([figureLayer.name, figureLayer.mix, figureLayer.opacity], ['人物', 'multiply', 0.6], said.text)
  assert(said.text.includes('read as 60%') && said.text.includes(`* ${figure} "人物"`), said.text)
  // The agent's strokes land on the layer it made active.
  assert((await brush('#1155cc', 90, [[200, 200], [300, 200]])).ok)
  assert((await raster(250, 200))[3] > 0)
  // A part that joins the previous stroke (an outline) shares its undo step.
  const steps = () => run(() => studio.api.state().history)
  const beforeShape = await steps()
  assert((await brush('#22aa44', 90, [[200, 360], [300, 360]], { size: 20 })).ok)
  assert((await brush('#113322', 90, [[200, 400], [300, 400]], { size: 20, joinsPrevious: true })).ok)
  assert.equal((await steps()).step, beforeShape.step + 1)
  await run(() => studio.api.undo())
  assert.equal((await raster(250, 360))[3], 0)
  assert.equal((await raster(250, 400))[3], 0)
  assert((await raster(250, 200))[3] > 0)
  await run(() => studio.api.redo())
  assert((await raster(250, 400))[3] > 0)
  // Without the stroke before it as the newest step, a joining part is a step of its own.
  await run(() => studio.api.undo())
  assert((await brush('#113322', 90, [[200, 440], [300, 440]], { size: 20, joinsPrevious: true })).ok)
  assert.equal((await steps()).step, beforeShape.step + 1)
  await run(() => studio.api.undo())
  assert((await raster(250, 200))[3] > 0)
  said = await layersTool([{ action: 'locked', on: true }, { action: 'delete' }, { action: 'visible', on: false }])
  layers = await state()
  assert(layers.items.find(layer => layer.id === figure).locked && !layers.items.find(layer => layer.id === figure).visible, said.text)
  assert.equal(layers.items.length, 2)
  assert(/2\. delete: not done, a layer it would change is locked/.test(said.text), said.text)
  // A legacy mode the panel does not offer is refused before anything is sent.
  said = await layersTool([{ action: 'mix', mix: 'km' }])
  assert(said.text.startsWith('edit 1 (mix): mix is one of push,'), said.text)
  said = await layersTool([{ action: 'move', layer: figure, to: 'bottom' }, { action: 'select', layer: base }])
  layers = await state()
  assert.deepEqual([layers.items[0].id, layers.active], [figure, base], said.text)
  await run(() => studio.api.undo())
  assert.equal((await state()).items[0].id, base)
  await run(() => studio.api.undo())
  assert.equal((await state()).items.find(layer => layer.id === figure).visible, true)
  // The cap: the reply says how many layers there are and what to do.
  said = await layersTool(Array.from({ length: 16 }, () => ({ action: 'add' })))
  said = await layersTool(Array.from({ length: 16 }, () => ({ action: 'add' })))
  assert.equal((await state()).items.length, 32)
  assert(said.text.includes('the canvas holds the most layers it can (32 of 32)'), said.text)

  const shown = () => run(() => studio.api.sample([[250, 200]])[0].rgb)
  const beforeFresh = await shown()
  // A fresh canvas is asked for twice: the first call only warns, naming the locked
  // layers; a confirm without that warning warns too. Then it goes, locked layers included.
  const drawTool = (args) => tools.get('canvas_draw').execute(args, { agent: { session: { id: 'agent-layers' } } })
  said = await drawTool({ action: 'new', confirm: true })
  assert(said.text.startsWith('Not done yet') && said.text.includes('1 of them locked'), said.text)
  assert.equal((await state()).items.length, 32)
  said = await drawTool({ action: 'new', confirm: true })
  assert(said.text.startsWith('Started a fresh canvas'), said.text)
  layers = await state()
  assert.equal(layers.items.length, 1)
  assert.equal(layers.items[0].name, 'Layer 1')
  assert.notDeepEqual(await shown(), beforeFresh)
  await run(() => studio.api.undo())
  assert.equal((await state()).items.length, 32)
  assert.deepEqual(await shown(), beforeFresh)
  // The panel offers the same fresh start as a button.
  if (!(await panel.isVisible())) await trigger.click()
  // Asked first; cancelling changes nothing, confirming wipes even a locked layer.
  await layersTool([{ action: 'locked', layer: figure, on: true }])
  await ui('fresh').click()
  await page.locator('[data-cfs-fresh] [data-mpx-cancel]').click()
  assert.equal((await state()).items.length, 32)
  await ui('fresh').click()
  await page.locator('[data-cfs-fresh] [data-mpx-apply]').click()
  assert.equal(await page.locator('[data-cfs-fresh]').count(), 0)
  assert.equal((await state()).items.length, 1)
  await run(() => studio.api.undo())
  assert.equal((await state()).items.length, 32)

  // A selection reads the same curved path as a filled shape. A circle of four curves
  // comes to far more points than a shader loop over vertices could hold, and strokes
  // stay inside the curve, not inside its bounding box.
  const maskTool = (args) => tools.get('canvas_mask').execute(args, { agent: { session: { id: 'agent-layers' } } })
  await layersTool([{ action: 'select', layer: base }, { action: 'add', name: '选区' }])
  said = await maskTool({ action: 'set',
    path: '300,200 c 366,200 420,254 420,320 c 420,386 366,440 300,440 c 234,440 180,386 180,320 c 180,254 234,200 300,200 z' })
  assert(said.text.startsWith('Selection active'), said.text)
  assert((await run(() => studio.api.state().mask)).length > 64)
  assert((await brush('#1155cc', 100, [[100, 320], [500, 320]], { size: 60 })).ok)
  assert((await brush('#1155cc', 100, [[100, 225], [500, 225]], { size: 30 })).ok)
  assert((await raster(300, 320))[3] > 0)
  assert((await raster(300, 225))[3] > 0)
  for (const [x, y] of [[140, 320], [470, 320], [200, 225], [400, 225]]) assert.equal((await raster(x, y))[3], 0, `${x},${y} is outside the curve`)
  said = await maskTool({ action: 'set', path: '300,200 q 400,300' })
  assert(said.text.startsWith('Selection not set: '), said.text)
  said = await maskTool({ action: 'clear' })
  assert.equal(said.text, 'Selection cleared.')
  assert((await brush('#1155cc', 100, [[100, 225], [500, 225]], { size: 30 })).ok)
  assert((await raster(200, 225))[3] > 0)
  // The same on a layer with paint beneath it: the brush's view of the layers below
  // must not take the selection's place.
  const upper = (await state()).active
  await layersTool([{ action: 'select', layer: base }])
  assert((await brush('#aa3311', 100, [[100, 520], [500, 520]], { size: 20 })).ok)
  await layersTool([{ action: 'select', layer: upper }])
  said = await maskTool({ action: 'set', rect: [200, 460, 400, 500], jitter: 0 })
  assert(said.text.startsWith('Selection active'), said.text)
  assert((await brush('#1155cc', 100, [[100, 480], [500, 480]], { size: 20 })).ok)
  assert((await raster(300, 480))[3] > 0, 'a selection clips on a layer with paint below it')
  assert.equal((await raster(150, 480))[3], 0)
  await maskTool({ action: 'clear' })

  // A page that hides saves at once instead of after the pause: closing comes next.
  assert(await run(() => pushTestStudio()))
  const agentDisk = join(work, 'canvas-state', 'agent-layers.json')
  const savedAt = () => readFile(agentDisk, 'utf8').then(text => JSON.parse(text).project.savedAt)
  const beforeHide = await savedAt()
  assert((await brush('#d0207a', 80, [[400, 300], [500, 300]])).ok)
  await run(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  let afterHide = beforeHide
  // Well inside the 700 ms pause the change would otherwise wait for.
  for (let attempt = 0; attempt < 10 && afterHide === beforeHide; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 40))
    afterHide = await savedAt()
  }
  assert.notEqual(afterHide, beforeHide, 'hiding the page did not save it')
  await run(() => { delete document.visibilityState })
  // Closing waits for the save: with a change not yet on the host the page asks, and
  // once the save has landed it closes without asking.
  const closing = () => run(() => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  })
  assert((await brush('#d0207a', 80, [[400, 360], [500, 360]])).ok)
  assert.equal(await closing(), true)
  const beforeClose = await savedAt()
  let afterClose = beforeClose
  for (let attempt = 0; attempt < 20 && afterClose === beforeClose; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50))
    afterClose = await savedAt()
  }
  assert.notEqual(afterClose, beforeClose, 'the close did not start a save')
  await run(() => pushTestStudio())
  assert.equal(await closing(), false)

  assert.deepEqual(errors, [])
  console.log('WebGL layer checks passed', { blue, first, edge, yellow, normal, km, onWhite, wet })
} finally {
  await browser?.close()
  disposeHost()
  await new Promise(resolve => server.close(resolve))
  await rm(work, { recursive: true, force: true })
}
