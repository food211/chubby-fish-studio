//   PLAYWRIGHT_MODULE=... BROWSER_EXE=... node scripts/check-project-files.mjs [screenshot.png]
// Checks the project dialogs in a real panel: saving writes a .cfs into the remembered
// folder, a taken name is asked about before it is replaced, the open dialog shows the
// folder by its thumbnails and loads what is picked, an older text .cfs still opens, a
// broken file is refused, and the PNG button keeps a remembered folder of its own.
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const repo = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href)
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'cfs-proj-'))
const { apply } = await import(pathToFileURL(repo + '/index.js').href)
const { unpackProjectFile, projectThumbnail } = await import(pathToFileURL(repo + '/project-file.js').href)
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
const folder = await mkdtemp(join(tmpdir(), 'cfs-proj-folder-'))
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 860 } })
  page.on('pageerror', e => fail('pageerror ' + e))
  await page.addInitScript(() => {
    // The system dialogs cannot be shown headless; these stand in for them.
    window.dialogs = { save: [], head: '', elsewhere: 0 }
    window.showSaveFilePicker = async (options) => {
      window.dialogs.save.push(options)
      return {
        name: options.suggestedName,
        createWritable: async () => ({
          write: async (blob) => {
            const head = Array.from(new Uint8Array(await blob.slice(0, 4).arrayBuffer())).join(',')
            if (options.id === 'cfs-picture') window.dialogs.head = head
            else window.dialogs.elsewhere = blob.size
          },
          close: async () => {},
        }),
      }
    }
    window.showOpenFilePicker = async () => { throw Object.assign(new Error('closed'), { name: 'AbortError' }) }
  })
  await page.goto(url)
  await page.evaluate((dir) => { localStorage.setItem('mpx:settings:v1', JSON.stringify({ projectDir: dir })) }, folder)
  await page.goto(url)
  await page.evaluate(async () => { window.studio = mountTestStudio('proj', await seedTestStudio('proj')) })
  await page.waitForFunction(() => document.querySelector('[data-mpx-root]')?.shadowRoot.querySelector('.app-ready'))
  const ui = key => page.locator(`[data-layer-control="${key}"]`)
  const act = key => page.locator(`[data-cfs-projects-action="${key}"]`)
  const dialog = page.locator('[data-cfs-projects]')
  const status = page.locator('[data-cfs-status]')
  const layers = () => page.evaluate(() => studio.api.state().layers.items.length)
  const projectsOnDisk = async () => (await readdir(folder)).filter(name => name.endsWith('.cfs')).sort()
  await page.locator('.cfs-layers-trigger').click()
  await ui('add').click()
  if (await layers() !== 2) fail('expected two layers before saving')

  // ---- save: into the remembered folder, under the name typed
  await ui('export').click()
  if (await page.locator('[data-cfs-folder]').textContent() !== folder) {
    await page.waitForFunction((dir) => document.querySelector('[data-mpx-root]').shadowRoot.querySelector('[data-cfs-folder]')?.textContent === dir, folder, { timeout: 8000 })
      .catch(() => fail('the save dialog does not show the remembered folder'))
  }
  await page.locator('.cfs-projects-empty').waitFor({ timeout: 8000 }).catch(() => fail('an empty folder is not said to be empty'))
  await page.locator('[data-cfs-project-name]').fill('a/b')
  await act('save').click()
  await page.waitForFunction(() => /cannot hold/.test(document.querySelector('[data-mpx-root]').shadowRoot.querySelector('[data-cfs-status]')?.textContent), null, { timeout: 8000 })
    .catch(async () => fail('a name with a slash was not refused: ' + await status.textContent()))
  if ((await readdir(folder)).length) fail('a refused name still wrote a file')
  await page.locator('[data-cfs-project-name]').fill('晚霞 one')
  await act('save').click()
  await dialog.waitFor({ state: 'detached', timeout: 8000 }).catch(async () => fail('saving did not close the dialog: ' + await status.textContent()))
  if (JSON.stringify(await projectsOnDisk()) !== '["晚霞 one.cfs"]') fail('files after saving: ' + JSON.stringify(await readdir(folder)))
  const saved = await unpackProjectFile(new Uint8Array(await readFile(join(folder, '晚霞 one.cfs'))))
  if (saved.layers?.length !== 2) fail('the saved project should hold both layers')
  const thumb = Buffer.from(await projectThumbnail(new Uint8Array(await readFile(join(folder, '晚霞 one.cfs')))))
  const thumbWidth = thumb.readUInt32BE(16)
  if (thumbWidth < 16 || thumbWidth > 320) fail('thumbnail width ' + thumbWidth)

  // ---- save again under the same name: asked first, then replaced
  await ui('export').click()
  await page.locator('[data-cfs-project="晚霞 one.cfs"]').click()
  if (await page.locator('[data-cfs-project-name]').inputValue() !== '晚霞 one') fail('picking a project in the save dialog should take its name')
  await act('save').click()
  await page.waitForFunction(() => /already exists/.test(document.querySelector('[data-mpx-root]').shadowRoot.querySelector('[data-cfs-status]')?.textContent), null, { timeout: 8000 })
    .catch(async () => fail('a taken name was not asked about: ' + await status.textContent()))
  if (await act('save').textContent() !== 'Replace') fail('the button should offer to replace')
  await act('save').click()
  await dialog.waitFor({ state: 'detached', timeout: 8000 }).catch(() => fail('replacing did not close the dialog'))
  if ((await projectsOnDisk()).length !== 1 || (await readdir(folder)).some(name => name.endsWith('.part'))) fail('files after replacing: ' + JSON.stringify(await readdir(folder)))

  // ---- open: the folder with thumbnails; an older text file beside it
  await writeFile(join(folder, 'old one.cfs'), JSON.stringify({ ...saved, active: saved.layers[0].id, layers: saved.layers.slice(0, 1) }))
  if (await ui('details').getAttribute('aria-expanded') !== 'true') await ui('details').click()
  await ui('delete').click()
  if (await layers() !== 1) fail('expected one layer after deleting')
  await ui('import').click()
  const card = page.locator('[data-cfs-project="晚霞 one.cfs"]')
  await card.locator('img').waitFor({ timeout: 8000 }).catch(() => fail('the project shows no thumbnail'))
  const drawn = await card.locator('img').evaluate(image => image.decode().then(() => image.naturalWidth))
  if (drawn !== thumbWidth) fail('the thumbnail shown is not the one in the file: ' + drawn)
  await page.locator('[data-cfs-project="old one.cfs"] .cfs-project-picture', { hasText: 'no preview' }).waitFor({ timeout: 8000 })
    .catch(() => fail('an older file should say it has no preview'))
  if (process.argv[2]) await page.screenshot({ path: process.argv[2] })
  await card.click()
  await dialog.waitFor({ state: 'detached', timeout: 8000 }).catch(async () => fail('opening did not close the dialog: ' + await status.textContent()))
  if (await layers() !== 2) fail('opening the saved project did not bring the layers back')
  await ui('import').click()
  await page.locator('[data-cfs-project="old one.cfs"]').click()
  await dialog.waitFor({ state: 'detached', timeout: 8000 }).catch(async () => fail('the older file did not open: ' + await status.textContent() + ' / ' + (await page.locator('.mpx-notice').allTextContents()).join(' | ')))
  if (await layers() !== 1) fail('the older file should have loaded its one layer')

  // ---- a file that is not a project is refused where it is picked, and changes nothing
  await writeFile(join(folder, 'broken.cfs'), 'PK this is not an archive')
  await ui('import').click()
  await page.locator('[data-cfs-project="broken.cfs"] .cfs-project-picture', { hasText: 'cannot be read' }).waitFor({ timeout: 8000 })
    .catch(() => fail('a broken file should say so in place of a thumbnail'))
  await page.locator('[data-cfs-project="broken.cfs"]').click()
  await page.locator('.mpx-notice', { hasText: 'Could not open this project' }).waitFor({ timeout: 8000 })
    .catch(() => fail('opening a broken file was not explained'))
  if (await layers() !== 1) fail('a broken file changed the layers')
  // This test host has no folder picker: said, not ignored.
  await page.locator('[data-cfs-folder-pick]').click()
  await page.waitForFunction(() => /no folder picker/.test(document.querySelector('[data-mpx-root]').shadowRoot.querySelector('[data-cfs-status]')?.textContent), null, { timeout: 8000 })
    .catch(() => fail('a missing folder picker was not said'))
  await act('cancel').click()

  // ---- elsewhere: the system dialog, under the projects' own id
  await ui('export').click()
  await act('elsewhere').click()
  await page.waitForFunction(() => window.dialogs.elsewhere > 0, null, { timeout: 8000 }).catch(() => fail('saving elsewhere wrote nothing'))
  const elsewhere = await page.evaluate(() => window.dialogs.save.at(-1))
  if (elsewhere.id !== 'cfs-project' || !elsewhere.suggestedName.endsWith('.cfs')) fail('save-elsewhere dialog ' + JSON.stringify(elsewhere))

  // ---- the PNG button keeps its own remembered folder
  await page.locator('#rectSelectBtn').click()
  await page.waitForFunction(() => window.dialogs.head !== '')
  const picture = await page.evaluate(() => ({ options: window.dialogs.save.at(-1), head: window.dialogs.head }))
  if (picture.options.id !== 'cfs-picture') fail('picture dialog id ' + picture.options.id)
  if (!/^CFS-.*\.png$/.test(picture.options.suggestedName)) fail('picture name ' + picture.options.suggestedName)
  if (picture.head !== '137,80,78,71') fail('the picture written is not a PNG: ' + picture.head)
  console.log(process.exitCode ? 'FAILED' : 'project files ok')
} finally { await browser.close(); server.close() }
