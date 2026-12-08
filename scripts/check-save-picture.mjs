//   PLAYWRIGHT_MODULE=... BROWSER_EXE=... node scripts/check-save-picture.mjs
// Checks the PNG button: the picture lands in the folder from the settings, and a folder
// that cannot be used is said out loud instead of quietly writing somewhere else.
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const repo = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href)
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'cfs-png-'))
const chosen = await mkdtemp(join(tmpdir(), 'cfs-png-chosen-'))
// A folder cannot be made underneath a file, on any platform.
const blocker = join(chosen, 'a-file')
await writeFile(blocker, 'x')
const unusable = join(blocker, 'pictures')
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
const pngs = async () => (await readdir(chosen)).filter(name => /^CFS-.*\.png$/.test(name))
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 860 } })
  page.on('pageerror', e => fail('pageerror ' + e))
  const open = async (recordDir) => {
    await page.goto(url)
    await page.evaluate((dir) => { localStorage.setItem('mpx:settings:v1', JSON.stringify({ recordDir: dir })) }, recordDir)
    await page.goto(url)
    await page.evaluate(async () => { window.studio = mountTestStudio('png', await seedTestStudio('png')) })
    await page.waitForFunction(() => document.querySelector('[data-mpx-root]')?.shadowRoot.querySelector('.app-ready'))
  }
  const toast = page.locator('.mpx-rec-toast[data-on="true"]')

  await open(chosen)
  await page.locator('#rectSelectBtn').click()
  await toast.waitFor({ timeout: 8000 })
  const said = await toast.textContent()
  if (!/Picture saved/.test(said)) fail('toast after a good save: ' + said)
  let found = await pngs()
  if (found.length !== 1) fail('expected one picture in the chosen folder, found ' + JSON.stringify(found))
  else if ((await readFile(join(chosen, found[0]))).subarray(1, 4).toString() !== 'PNG') fail('the saved file is not a PNG')
  // A second save in the same second keeps both.
  await page.locator('#rectSelectBtn').click()
  await page.waitForTimeout(600)
  found = await pngs()
  if (found.length !== 2) fail('a second save should add a file, found ' + JSON.stringify(found))

  // A folder that cannot be used: not written anywhere on the host, and said so.
  await open(unusable)
  const download = page.waitForEvent('download', { timeout: 8000 })
  await page.locator('#rectSelectBtn').click()
  const file = await download
  if (!/^CFS-\d+\.png$/.test(file.suggestedFilename())) fail('fallback download name ' + file.suggestedFilename())
  await toast.waitFor({ timeout: 8000 })
  const loud = await toast.textContent()
  if (!/Could not save to the folder/.test(loud) || !/cannot be used/.test(loud)) fail('toast after a failed save: ' + loud)
  if ((await pngs()).length !== 2) fail('a failed save still wrote into the other folder')
  const refused = await page.evaluate(async (dir) => {
    const reply = await fetch('/mpx/canvas/picture', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: btoa('not a png at all'), dir }) })
    return { status: reply.status, body: await reply.json() }
  }, chosen)
  if (refused.status !== 500 || !/not a PNG/.test(refused.body.reason)) fail('non-PNG bytes accepted ' + JSON.stringify(refused))
  console.log(process.exitCode ? 'FAILED' : 'save picture ok')
} finally { await browser.close(); server.close() }
