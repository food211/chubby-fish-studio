//   PLAYWRIGHT_MODULE=... BROWSER_EXE=... node scripts/check-record-formats.mjs [screenshot.png]
// Checks the export-format chips: multi-select, last one can't be cleared, legacy migration, host route.
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const repo = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href)
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'cfs-fmt-'))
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
  await page.evaluate(() => { localStorage.setItem('mixbox_lang', 'zh'); localStorage.setItem('mpx:settings:v1', JSON.stringify({ recordFormat: 'gif' })) })
  await page.goto(url)
  await page.evaluate(async () => { window.studio = mountTestStudio('fmt', await seedTestStudio('fmt')) })
  await page.waitForFunction(() => document.querySelector('[data-mpx-root]')?.shadowRoot.querySelector('.app-ready'))
  await page.locator('[data-mpx-open]').click()
  const pressed = () => page.$$eval('[data-mpx-format]', bs => bs.map(b => `${b.dataset.mpxFormat}:${b.getAttribute('aria-pressed')}:${b.disabled}`).join(' '))
  const first = await pressed()
  if (first !== 'webm:false:false mp4:false:false gif:true:true') fail('legacy gif not migrated: ' + first)
  await page.locator('[data-mpx-format="gif"]').click({ force: true })
  if (await pressed() !== first) fail('last chip could be cleared')
  await page.locator('[data-mpx-format="webm"]').click()
  await page.locator('[data-mpx-format="mp4"]').click()
  const three = await pressed()
  if (three !== 'webm:true:false mp4:true:false gif:true:false') fail('multi-select: ' + three)
  await page.locator('[data-mpx-format="gif"]').click()
  if (process.argv[2]) await page.screenshot({ path: process.argv[2] })
  await page.locator('[data-mpx-apply]').click()
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('mpx:settings:v1')))
  if (JSON.stringify(saved.recordFormats) !== '["webm","mp4"]' || 'recordFormat' in saved) fail('saved settings ' + JSON.stringify(saved))
  const post = formats => page.evaluate(async f => { const r = await fetch('/mpx/canvas/save', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: btoa('notawebm'), dir: '', formats: f }) }); return { status: r.status, body: await r.json() } }, formats)
  const ok = await post(['webm'])
  if (ok.status !== 200 || ok.body.files.length !== 1) fail('webm save ' + JSON.stringify(ok))
  const bad = await post(['vivid'])
  if (bad.status !== 500 || !/unknown recording format/.test(bad.body.reason)) fail('unknown format accepted ' + JSON.stringify(bad))
  const none = await post([])
  if (none.status !== 500) fail('empty formats accepted ' + JSON.stringify(none))
  const multi = await post(['webm', 'mp4', 'gif'])
  console.log('multi (fake bytes):', JSON.stringify({ files: multi.body.files?.length, needsFfmpeg: multi.body.needsFfmpeg, failed: multi.body.failed }))
  if (multi.status !== 200 || !multi.body.files.some(f => f.endsWith('.webm'))) fail('webm should be kept when a conversion fails ' + JSON.stringify(multi))
  console.log(process.exitCode ? 'FAILED' : 'formats ok')
} finally { await browser.close(); server.close() }
