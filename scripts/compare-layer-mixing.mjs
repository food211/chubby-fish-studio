// Paints the same strokes twice: once all on one layer, once with the top strokes on
// a push layer above, and reports how far the two composites differ (CIELAB ΔE).
//
//   PLAYWRIGHT_MODULE=... BROWSER_EXE=... node scripts/compare-layer-mixing.mjs [client.js]
//
// Exits non-zero when the mean ΔE exceeds MAX_MEAN_DE or any sample exceeds
// MAX_SINGLE_DE. COMPARE_SCREENSHOT=<path> also saves both canvases side by side.
import { createServer } from 'node:http'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const MAX_MEAN_DE = 1
const MAX_SINGLE_DE = 3

const playwright = process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href
  : 'playwright-core'
const { chromium } = await import(playwright)
const clientPath = resolve(process.argv[2] || fileURLToPath(new URL('../client.js', import.meta.url)))
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'cfs-compare-'))
const { apply } = await import('../index.js')
const routes = new Map()
const scope = {
  tools: { register() {} }, skills: { register() {} }, systemPrompt: { section() {} },
  get() {}, effect: fn => fn(),
}
apply({
  effect: fn => fn(), get() {}, inject: (_, fn) => fn(scope), on() {},
  webServer: { register: ({ path, handler }) => routes.set(path, handler) },
  logger: { info() {}, warn() {}, error: console.error, debug() {} },
})

const mountHook = '    // ------------------------------------------------------------------ views'
let source = await readFile(clientPath, 'utf8')
// COMPARE_NO_SMEAR=1 makes the brush deposit only, without dragging the paint it
// lands on, which isolates the layer mixing formula from the smear.
if (process.env.COMPARE_NO_SMEAR) {
  const smear = 'float density = effectiveMixStrength * effectiveMixStrength;'
  if (!source.includes(smear)) throw new Error('smear density not found')
  source = source.replace(smear, 'float density = 1.0;')
}
if (!source.includes(mountHook)) throw new Error('mount hook not found in ' + clientPath)
const client = source.replace(mountHook, `
    localeService = { getSnapshot: () => ({ active: 'en' }) };
    window.mountTestStudio = (id, project) => {
      mountCanvas(document.querySelector('main'), id, {}, project);
      return CACHE;
    };
    window.seedTestStudio = seedFromHost;
`)
const server = createServer((req, res) => {
  const route = routes.get(req.url.split('?')[0])
  if (route) return route(req, res)
  if (req.url === '/client.js') {
    res.setHeader('content-type', 'text/javascript; charset=utf-8')
    return res.end(client)
  }
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.end(`<!doctype html><meta charset="utf-8"><style>body{margin:0}main{height:100vh}</style>
    <main></main><script>window.__ModuleLoader__={load(m){m.factory(()=>({}))}}</script>
    <script src="/client.js"></script>`)
}).listen(0, '127.0.0.1')
await new Promise(r => server.once('listening', r))
const url = `http://127.0.0.1:${server.address().port}`

// Each case: a base colour stroked across a row, then the top colour dabbed
// 1, 2 and 4 times in three columns of that row.
const CASES = [
  { name: '蓝底 + 黄', base: '#1155cc', top: '#ffdc15', strength: 45 },
  { name: '黄底 + 蓝', base: '#ffdc15', top: '#1155cc', strength: 45 },
  { name: '深蓝 + 白', base: '#14286e', top: '#ffffff', strength: 60 },
  { name: '红 + 蓝', base: '#d01c1c', top: '#1d3fbf', strength: 45 },
  { name: '浅底(单笔) + 品红', base: '#40b0a0', top: '#d0207a', strength: 70, baseStrokes: 1 },
]
const COLUMNS = [{ x: 130, dabs: 1 }, { x: 330, dabs: 2 }, { x: 530, dabs: 4 }]
const rowY = index => 70 + index * 105
const SIZE = 70

function lab([r, g, b]) {
  const lin = c => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
  const [R, G, B] = [lin(r), lin(g), lin(b)]
  const X = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047
  const Y = 0.2126 * R + 0.7152 * G + 0.0722 * B
  const Z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883
  const f = t => t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116
  return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))]
}
const deltaE = (p, q) => Math.hypot(...lab(p).map((v, i) => v - lab(q)[i]))

const browser = await chromium.launch({
  executablePath: process.env.BROWSER_EXE,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
})
try {
  const page = await browser.newPage({ viewport: { width: 860, height: 820 } })
  page.on('pageerror', error => console.error('pageerror', String(error)))

  async function paint(session, layered) {
    await page.goto(url)
    await page.evaluate(async id => {
      window.studio = mountTestStudio(id, await seedTestStudio(id))
    }, session)
    await page.waitForFunction(() => document.querySelector('[data-mpx-root]')?.shadowRoot.querySelector('.app-ready'))
    const stroke = (color, strength, points) => page.evaluate(args => studio.api.stroke(args.points, {
      color: args.color, strength: args.strength, size: args.size, brushType: 'soft', wetness: 0, drip: 'off',
    }), { color, strength, points, size: SIZE })
    for (const [index, c] of CASES.entries()) {
      for (let k = 0; k < (c.baseStrokes ?? 3); k++) {
        const result = await stroke(c.base, 100, [[40, rowY(index)], [640, rowY(index)]])
        if (!result.ok) throw new Error('base stroke failed: ' + JSON.stringify(result))
      }
    }
    if (layered) {
      const layers = () => page.evaluate(() => studio.api.state().layers)
      const before = await layers()
      if (!await page.evaluate(id => studio.api.layerEdit('add', id), before.active)) throw new Error('add layer failed')
      const top = (await layers()).active
      const mix = (await layers()).items.find(layer => layer.id === top).mix
      if (mix !== 'push') throw new Error('new layer should default to push, got ' + mix)
    }
    for (const [index, c] of CASES.entries()) {
      for (const { x, dabs } of COLUMNS) {
        for (let k = 0; k < dabs; k++) {
          const result = await stroke(c.top, c.strength, [[x, rowY(index)]])
          if (!result.ok) throw new Error('top stroke failed: ' + JSON.stringify(result))
        }
      }
    }
    const points = []
    for (const [index] of CASES.entries()) {
      for (const { x } of COLUMNS) for (const dx of [0, 22]) points.push([x + dx, rowY(index)])
    }
    const samples = []
    for (let i = 0; i < points.length; i += 24) {
      samples.push(...await page.evaluate(batch => studio.api.sample(batch), points.slice(i, i + 24)))
    }
    const shot = await page.evaluate(() => studio.api.snapshot('image/png'))
    return { samples: samples.map(s => s.rgb), shot }
  }

  const single = await paint('compare-single', false)
  const layered = await paint('compare-layered', true)

  const hex = rgb => '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('')
  const rows = []
  let i = 0
  for (const c of CASES) {
    for (const { dabs } of COLUMNS) {
      for (const where of ['中心', '边缘']) {
        const a = single.samples[i], b = layered.samples[i]
        rows.push({ case: c.name, dabs, where, single: hex(a), layered: hex(b), dE: +deltaE(a, b).toFixed(1) })
        i++
      }
    }
  }
  console.table(rows)
  const all = rows.map(r => r.dE)
  const summary = {
    client: clientPath,
    meanDE: +(all.reduce((s, v) => s + v, 0) / all.length).toFixed(2),
    maxDE: Math.max(...all),
    oneDabMeanDE: +(rows.filter(r => r.dabs === 1).reduce((s, r) => s + r.dE, 0) / (rows.length / 3)).toFixed(2),
  }
  console.log(JSON.stringify(summary))
  // ΔE ≈ 1 is the edge of what an eye notices side by side.
  if (summary.meanDE > MAX_MEAN_DE || summary.maxDE > MAX_SINGLE_DE) {
    console.error(`layered differs from single layer: meanDE ${summary.meanDE} (limit ${MAX_MEAN_DE}), maxDE ${summary.maxDE} (limit ${MAX_SINGLE_DE})`)
    process.exitCode = 1
  }

  if (process.env.COMPARE_SCREENSHOT) {
    await page.setContent(`<body style="margin:0;background:#222;color:#eee;font:14px sans-serif">
      <div style="display:flex;gap:12px;padding:12px">
      <figure style="margin:0"><figcaption>单层</figcaption><img src="${single.shot}" width="560"></figure>
      <figure style="margin:0"><figcaption>分层（上层光谱）</figcaption><img src="${layered.shot}" width="560"></figure>
      </div></body>`)
    await page.setViewportSize({ width: 1160, height: 520 })
    await page.screenshot({ path: process.env.COMPARE_SCREENSHOT })
  }
} finally {
  await browser.close()
  server.close()
}
