//   PLAYWRIGHT_MODULE=... BROWSER_EXE=... node scripts/check-project-files.mjs
// Checks the layer panel's Save project / Open project and the PNG button: they go
// through the file dialogs, projects under one id and pictures under another (the id is
// what makes the browser reopen a dialog in the folder used last, so the two kinds keep
// separate folders); what is written is the project, and what is read back is loaded.
// A headless browser cannot show the dialogs, so they are stood in for here.
import { createServer } from 'node:http'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const repo = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href)
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'cfs-proj-'))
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
  await page.addInitScript(() => {
    window.dialogs = { save: [], open: [], written: '', head: '', cancel: false }
    const cancelled = () => Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' })
    window.showSaveFilePicker = async (options) => {
      window.dialogs.save.push(options)
      if (window.dialogs.cancel) throw cancelled()
      return {
        name: options.suggestedName,
        createWritable: async () => ({ write: async (blob) => {
          if (options.id === 'cfs-picture') window.dialogs.head = Array.from(new Uint8Array(await blob.slice(0, 4).arrayBuffer())).join(',')
          else window.dialogs.written += await blob.text()
        }, close: async () => {} }),
      }
    }
    window.showOpenFilePicker = async (options) => {
      window.dialogs.open.push(options)
      if (window.dialogs.cancel) throw cancelled()
      return [{ getFile: async () => new File([window.dialogs.written], 'picked.cfs') }]
    }
  })
  await page.goto(url)
  await page.evaluate(async () => { window.studio = mountTestStudio('proj', await seedTestStudio('proj')) })
  await page.waitForFunction(() => document.querySelector('[data-mpx-root]')?.shadowRoot.querySelector('.app-ready'))
  const ui = key => page.locator(`[data-layer-control="${key}"]`)
  const layers = () => page.evaluate(() => studio.api.state().layers.items.length)
  await page.locator('.cfs-layers-trigger').click()
  await ui('add').click()
  if (await layers() !== 2) fail('expected two layers before saving')

  await ui('export').click()
  await page.waitForFunction(() => window.dialogs.written.length > 0)
  const saved = await page.evaluate(() => ({ options: window.dialogs.save[0], project: JSON.parse(window.dialogs.written) }))
  if (saved.options.id !== 'cfs-project') fail('save dialog id ' + saved.options.id)
  if (!/^chubby-fish-.*\.cfs$/.test(saved.options.suggestedName)) fail('suggested name ' + saved.options.suggestedName)
  if (saved.project.layers?.length !== 2) fail('the saved project should hold both layers')
  const note = await page.locator('.mpx-notice').last().textContent()
  if (!/Saved: chubby-fish-/.test(note)) fail('notice after saving: ' + note)

  if (await ui('details').getAttribute('aria-expanded') !== 'true') await ui('details').click()
  await ui('delete').click()
  if (await layers() !== 1) fail('expected one layer after deleting')
  await ui('import').click()
  await page.waitForFunction(() => studio.api.state().layers.items.length === 2, null, { timeout: 8000 })
    .catch(() => fail('opening the saved project did not bring the layers back'))
  const opened = await page.evaluate(() => window.dialogs.open[0])
  if (opened.id !== 'cfs-project') fail('open dialog id ' + opened.id)

  await page.locator('#rectSelectBtn').click()
  await page.waitForFunction(() => window.dialogs.head !== '')
  const picture = await page.evaluate(() => ({ options: window.dialogs.save.at(-1), head: window.dialogs.head }))
  if (picture.options.id !== 'cfs-picture') fail('picture dialog id ' + picture.options.id)
  if (!/^CFS-.*\.png$/.test(picture.options.suggestedName)) fail('picture name ' + picture.options.suggestedName)
  if (picture.head !== '137,80,78,71') fail('the picture written is not a PNG: ' + picture.head)

  // Closing a dialog is not an error: nothing is written, nothing is said.
  await page.evaluate(() => { window.dialogs.cancel = true; window.dialogs.written = '' })
  const notices = await page.locator('.mpx-notice').count()
  await ui('export').click()
  await ui('import').click()
  await page.locator('#rectSelectBtn').click()
  await page.waitForTimeout(400)
  if (await page.evaluate(() => window.dialogs.written) !== '') fail('a cancelled save wrote something')
  if (await page.locator('.mpx-notice').count() > notices) fail('a cancelled dialog raised a notice')
  console.log(process.exitCode ? 'FAILED' : 'project files ok')
} finally { await browser.close(); server.close() }
