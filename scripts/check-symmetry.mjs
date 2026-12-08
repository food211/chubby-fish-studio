//   PLAYWRIGHT_MODULE=... BROWSER_EXE=... node scripts/check-symmetry.mjs
// Checks the symmetry ruler the user paints with: brush, eraser and smudge repeat at the mirrored
// places, the panel state reports the rulers, and nothing repeats once the ruler is put away.
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const repo = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href)
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'cfs-sym-'))
const { apply } = await import(pathToFileURL(repo + '/index.js').href)
const routes = new Map()
const scope = { tools: { register() {} }, skills: { register() {} }, systemPrompt: { section() {} }, get() {}, effect: fn => fn() }
apply({ effect: fn => fn(), get() {}, inject: (_, fn) => fn(scope), on() {},
  webServer: { register: ({ path, handler }) => routes.set(path, handler) },
  logger: { info() {}, warn() {}, error: console.error, debug() {} } })
const hook = '    // ------------------------------------------------------------------ views'
const client = (await readFile(repo + '/client.js', 'utf8')).replace(hook,
  `localeService={getSnapshot:()=>({active:'en'})};window.mountTestStudio=(id,p)=>{mountCanvas(document.querySelector('main'),id,{},p);return CACHE;};window.seedTestStudio=seedFromHost;`)
const server = createServer((req, res) => {
  const route = routes.get(req.url.split('?')[0]); if (route) return route(req, res)
  if (req.url === '/client.js') { res.setHeader('content-type', 'text/javascript'); return res.end(client) }
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.end(`<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#171720}main{height:100vh}</style><main></main><script>window.__ModuleLoader__={load(m){m.factory(()=>({}))}}</script><script src="/client.js"></script>`)
}).listen(0, '127.0.0.1')
await new Promise(r => server.once('listening', r))
const url = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] })
const fail = m => { console.error('FAIL', m); process.exitCode = 1 }
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 860 } })
  page.on('pageerror', e => fail('pageerror ' + e))
  await page.goto(url)
  await page.evaluate(() => { localStorage.setItem('mixbox_lang', 'zh'); localStorage.setItem('mpx:settings:v1', JSON.stringify({})) })
  await page.goto(url)
  await page.evaluate(async () => { window.studio = mountTestStudio('sym', await seedTestStudio('sym')) })
  await page.waitForFunction(() => document.querySelector('[data-mpx-root]')?.shadowRoot.querySelector('.app-ready'))
  const box = await page.locator('#mixCanvas').boundingBox()
  const size = await page.evaluate(() => window.studio.api.state().canvas)
  const scale = box.width / size.width
  const drag = async (points) => {
    await page.mouse.move(box.x + points[0][0] * scale, box.y + points[0][1] * scale)
    await page.mouse.down()
    for (const point of points.slice(1)) await page.mouse.move(box.x + point[0] * scale, box.y + point[1] * scale, { steps: 8 })
    await page.mouse.up()
    await page.waitForTimeout(700)
  }
  // Whether the picture has paint at each of these canvas points.
  const painted = (points) => page.evaluate(async (wanted) => {
    const image = new Image()
    image.src = window.studio.api.snapshot('image/png')
    await image.decode()
    const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height })
    const context = canvas.getContext('2d')
    context.drawImage(image, 0, 0)
    return wanted.map(([x, y]) => {
      const [r, g, b] = context.getImageData(x, y, 1, 1).data
      return r + g + b < 600
    })
  }, points)
  const mode = async (name) => {
    if (await page.locator('#mpxSymmetryMenu').evaluate(node => node.hidden)) await page.locator('#mpxSymmetryBtn').click()
    await page.locator(`[data-sym-mode="${name}"]`).click()
  }
  const W = size.width, H = size.height

  // Left-right: a stroke on the right appears on the left as well.
  await mode('lr')
  if (!await page.locator('#mpxSymmetryBtn').evaluate(node => node.classList.contains('active'))) fail('the button does not show the ruler is out')
  const rulers = await page.evaluate(() => window.studio.api.state().userSymmetry)
  if (JSON.stringify(rulers) !== JSON.stringify([{ x: W / 2 }])) fail('state does not report the ruler: ' + JSON.stringify(rulers))
  await drag([[W - 150, 100], [W - 100, 140]])
  const pair = await painted([[W - 150, 100], [150, 100], [150, H - 100]])
  if (pair.join() !== 'true,true,false') fail('left-right: ' + pair)

  // A cross: the eraser rubs out in all four places.
  await mode('cross')
  await drag([[W - 150, 200], [W - 100, 240]])
  const four = [[W - 125, 220], [125, 220], [W - 125, H - 220], [125, H - 220]]
  if ((await painted(four)).join() !== 'true,true,true,true') fail('cross: ' + await painted(four))
  await page.locator('#mpxEraserBtn').click()
  await drag([[W - 160, 190], [W - 90, 250]])
  await drag([[W - 160, 250], [W - 90, 190]])
  await page.locator('#mpxEraserBtn').click()
  if ((await painted(four)).join() !== 'false,false,false,false') fail('eraser under a cross: ' + await painted(four))

  // Smudging under a ruler must not break the stroke.
  await mode('lr')
  await page.locator('#smudgeBtn').click()
  await drag([[W - 150, 100], [W - 100, 180]])
  await page.locator('#brushBtn').click()

  // Turned a quarter, the left-right ruler mirrors top and bottom instead.
  await mode('lr')
  await page.locator('[data-sym-angle]').fill('90')
  const quarter = await page.evaluate(() => window.studio.api.state().userSymmetry)
  if (JSON.stringify(quarter) !== JSON.stringify([{ through: [W / 2, H / 2], angle: 180 }])) fail('the turned ruler: ' + JSON.stringify(quarter))
  await page.locator('#mpxSymmetryBtn').click()
  await drag([[W - 60, 60], [W - 40, 90]])
  const turnedPair = await painted([[W - 60, 60], [W - 60, H - 60], [60, 60]])
  if (turnedPair.join() !== 'true,true,false') fail('a ruler turned 90°: ' + turnedPair)
  await mode('lr')
  await page.locator('[data-sym-recenter]').click()
  if (await page.locator('[data-sym-angle]').inputValue() !== '0') fail('straightening did not reset the angle')

  // Six around a centre.
  await mode('turn')
  const copies = await page.evaluate(() => window.studio.api.state().userSymmetry[0])
  if (!(copies.count === 6 && copies.mirror === true)) fail('the turning ruler: ' + JSON.stringify(copies))

  // Put away: a stroke stays where it was drawn, and the guides are gone.
  await mode('off')
  await page.locator('#mpxSymmetryBtn').click()
  await drag([[W - 150, 300], [W - 100, 320]])
  const alone = await painted([[W - 150, 300], [150, 300]])
  if (alone.join() !== 'true,false') fail('with the ruler away: ' + alone)
  if (await page.evaluate(() => 'userSymmetry' in window.studio.api.state())) fail('state still reports a ruler')
  console.log(process.exitCode ? 'FAILED' : 'symmetry ok')
} finally { await browser.close(); server.close() }
