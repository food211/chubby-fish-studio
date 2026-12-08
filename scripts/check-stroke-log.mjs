//   PLAYWRIGHT_MODULE=... BROWSER_EXE=... node scripts/check-stroke-log.mjs
// Checks the stroke log: the hidden debug switch, what a recording writes, the file beside the clip,
// and that the layer menu still draws after a gradient or an erase.
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const repo = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href)
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'cfs-log-'))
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
  await page.evaluate(async () => { window.studio = mountTestStudio('log', await seedTestStudio('log')) })
  await page.waitForFunction(() => document.querySelector('[data-mpx-root]')?.shadowRoot.querySelector('.app-ready'))
  // The switch is a debug feature: out of sight until the version label is clicked five times.
  await page.locator('[data-mpx-open]').click()
  const hidden = () => page.locator('[data-mpx-debug]').evaluate(node => node.hidden)
  if (!await hidden()) fail('the stroke-data switch shows without being asked for')
  for (let click = 0; click < 5; click += 1) await page.locator('.mpx-version').click()
  if (await hidden()) fail('five clicks on the version did not reveal the switch')
  await page.locator('[data-mpx-strokelog="on"]').click()
  await page.locator('[data-mpx-apply]').click()
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('mpx:settings:v1')))
  if (saved.strokeLog !== true) fail('the switch was not saved: ' + JSON.stringify(saved))
  await page.locator('[data-mpx-open]').click()
  if (await hidden()) fail('the switch is on but hidden: it could not be turned off')
  await page.locator('[data-mpx-cancel]').first().click()

  // A recording with the switch on: the user's stroke, the agent's gradient and erase, an undo.
  await page.locator('[data-mpx-record]').click()
  const box = await page.locator('#mixCanvas').boundingBox()
  await page.mouse.move(box.x + 80, box.y + 120)
  await page.mouse.down()
  await page.mouse.move(box.x + 300, box.y + 160, { steps: 10 })
  await page.mouse.up()
  await page.waitForTimeout(500)
  await page.evaluate(() => {
    const api = window.studio.api
    api.gradient([[340, 230], [640, 230], [640, 400], [340, 400]], { from: [340, 0], to: [640, 0], colors: ['#f6d9a0', '#c2833c'] })
    api.erase({ outline: [[360, 250], [420, 250], [420, 300], [360, 300]] })
    api.undo()
  })
  await page.waitForTimeout(400)
  const [request] = await Promise.all([
    page.waitForRequest(r => r.url().endsWith('/mpx/canvas/save')),
    page.locator('[data-mpx-record]').click(),
  ])
  const response = await (await request.response()).json()
  const records = request.postDataJSON().strokes.trim().split('\n').map(line => JSON.parse(line))
  const kinds = records.map(r => (r.k === 'stroke' ? `${r.by}:${r.tool}` : r.k)).join(' ')
  if (kinds !== 'session user:brush agent:gradient agent:erase undo end') fail('recorded: ' + kinds)
  const stroke = records[1]
  if (!(stroke.x.length > 5 && stroke.x.length === stroke.y.length && stroke.x.length === stroke.dt.length)) fail('stroke path ' + JSON.stringify(stroke).slice(0, 200))
  if (!(stroke.t1 >= stroke.t0 && stroke.brush && stroke.brush.mix > 0 && /^#[0-9a-f]{6}$/i.test(stroke.color))) fail('stroke fields ' + JSON.stringify(stroke).slice(0, 200))
  if (records[0].v !== 1 || records[0].canvas.length !== 2) fail('session line ' + JSON.stringify(records[0]))
  if (!/\.strokes\.ndjson$/.test(response.strokesFile || '')) fail('no stroke file beside the clip: ' + JSON.stringify(response))
  else {
    const stem = response.strokesFile.replace(/\.strokes\.ndjson$/, '')
    if (!response.files.some(file => file.startsWith(stem + '.'))) fail('the stroke file does not carry its clip\'s name')
    if ((await readFile(response.strokesFile, 'utf8')).trim().split('\n').length !== records.length) fail('the file on disk is not the log that was sent')
  }

  // With the switch off nothing is collected.
  const quiet = await page.evaluate(async () => {
    const recorder = window.studio.api.recorder
    recorder.start({ strokeLog: false })
    window.studio.api.erase({ outline: [[10, 10], [60, 10], [60, 60], [10, 60]] })
    await new Promise(r => setTimeout(r, 300))
    return (await recorder.stop()).strokes
  })
  if (quiet !== '') fail('strokes were collected with the switch off')

  // A gradient or an erase leaves pixels the layer menu must still be able to draw.
  await page.evaluate(() => {
    window.studio.api.gradient([[40, 300], [300, 300], [300, 500], [40, 500]], { from: [40, 0], to: [300, 0], colors: ['#1f3fbf', '#f2d21f'] })
  })
  await page.locator('.cfs-layers-trigger').click()
  await page.waitForTimeout(300)
  if (!await page.locator('.cfs-layer-row[data-active="true"] .cfs-layer-thumb canvas').count()) fail('the layer menu has no thumbnail after a gradient')
  console.log(process.exitCode ? 'FAILED' : 'stroke log ok')
} finally { await browser.close(); server.close() }
