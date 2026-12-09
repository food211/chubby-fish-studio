/**
 * Check that canvas_draw legalises what it is given instead of failing or painting nowhere.
 *
 * No panel is involved: a fake SSE stream receives the ops and the ack goes back through the
 * same done route a real panel uses. Covers the fraction band, the numeric knobs, pixel
 * coordinates, a filled path and pressure.
 */
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT, group } from './lib.mjs'

export async function run() {
  const g = group('draw')
  const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const routes = new Map()
  const tools = new Map()
  const frames = []
  const attachments = { saveImage: async () => ({ width: 680, height: 572, mediaType: 'image/webp' }) }
  const scope = () => ({
    tools: { register: (definition) => tools.set(definition.name, definition) },
    get: (name) => (name === 'attachments' ? attachments : undefined),
    systemPrompt: { section() {} },
    // index.js also registers its skill; this check does not care about it.
    skills: { register: () => () => {} },
    effect: (fn) => { fn(); return () => {} },
  })
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    webServer: { register: (definition) => { routes.set(definition.path, definition.handler); return () => {} } },
    get: () => undefined,
    inject: (_names, callback) => callback(scope()),
    on: () => {},
    logger: { warn() {} },
  }
  const { apply } = await import(pathToFileURL(join(ROOT, 'index.js')).href)
  apply(ctx)

  const request = async (path, method, body) => {
    const handler = routes.get(path)
    if (!handler) throw new Error(`missing route ${path}`)
    const req = new EventEmitter()
    req.method = method
    req.url = path
    req.destroy = () => {}
    const res = { status: 0, text: '', writeHead(code) { this.status = code }, end(text) { this.text = text } }
    const pending = handler(req, res)
    if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
    req.emit('end')
    await pending
    return res.text ? JSON.parse(res.text) : null
  }

  // Stand up one fake panel and its snapshot, then take a look so the draw guard is satisfied.
  const streamReq = new EventEmitter()
  streamReq.method = 'GET'
  streamReq.url = '/mpx/canvas/stream?sessionId=check'
  streamReq.destroy = () => {}
  const streamRes = new EventEmitter()
  streamRes.write = (chunk) => { frames.push(chunk); return true }
  streamRes.end = () => {}
  streamRes.writeHead = () => {}
  streamRes.setHeader = () => {}
  routes.get('/mpx/canvas/stream')(streamReq, streamRes)
  await request('/mpx/canvas/push', 'POST', {
    sessionId: 'check',
    png: PIXEL,
    meta: { canvas: { width: 680, height: 572 } },
  })
  const exec = { agent: { session: { id: 'check' } } }
  await tools.get('canvas_look').execute({}, exec)

  // Play the panel: confirm each batch and paint back each render the tool asks for.
  const call = async (name, args) => {
    frames.length = 0
    let settled = false
    const pending = tools.get(name).execute(args, exec).finally(() => { settled = true })
    const answered = new Set()
    let acked = false
    for (let tick = 0; tick < 400 && !settled; tick += 1) {
      await new Promise((resolve) => setImmediate(resolve))
      for (const frame of frames) {
        const match = /data: (.*)\n\n/s.exec(frame)
        if (!match) continue
        for (const op of JSON.parse(match[1]).ops) {
          if (!op.id || answered.has(op.id)) continue
          answered.add(op.id)
          if (op.type === 'flush-ack') { acked = true; await request('/mpx/canvas/done', 'POST', { sessionId: 'check', id: op.id }) }
          if (op.type === 'render') await request('/mpx/canvas/render', 'POST', { id: op.id, png: PIXEL })
        }
      }
    }
    if (!acked) throw new Error('the tool never asked for an ack')
    const result = await pending
    const ops = []
    // Every op as the panel got it, to check the order a script's steps go out in.
    const sent = []
    for (const frame of frames) {
      const match = /data: (.*)\n\n/s.exec(frame)
      if (!match) continue
      for (const op of JSON.parse(match[1]).ops) {
        sent.push(op)
        if (['stroke', 'undo', 'redo', 'layer', 'erase', 'gradient'].includes(op.type)) ops.push(op)
      }
    }
    return { text: result.text, image: result.image, images: result.images, ops, sent }
  }

  const draw = (args) => call('canvas_draw', args)

  const inside = (points) => points.every(([x, y]) => x >= 0 && y >= 0 && x <= 680 && y <= 572)

  const overshoot = await draw({ strokes: [{ path: '0.2,0.2 0.3,1.02', brushType: 'circle', size: 30 }] })
  const overshootPoints = overshoot.ops.flatMap((op) => op.points)
  g.check(overshoot.ops.length === 1, 'fraction with one overshoot value still paints', `${overshoot.ops.length} stroke`)
  g.check(Math.abs(overshootPoints.at(-1)[1] - 583.44) < 0.01 && !/Corrected/.test(overshoot.text),
    'a stroke may run a little off the canvas, uncorrected', JSON.stringify(overshootPoints.at(-1)) + overshoot.text)
  // Far off the canvas a stroke is cut, keeping its direction: not bent onto the edge.
  const cut = await draw({ strokes: [{ path: '340,286 2340,2286', unit: 'pixels', brushType: 'circle', size: 20, smooth: false }] })
  const cutEnd = cut.ops[0].points.at(-1)
  g.check(Math.abs(cutEnd[0] - 340 - (cutEnd[1] - 286)) < 0.01 && cutEnd[1] > 572 && cutEnd[1] < 572 + 60,
    'a stroke that runs far off the canvas is cut just past the edge, still on its line', JSON.stringify(cutEnd))
  const fractions = await draw({ strokes: [{ path: '0.5,0.5 1.8,0.5', brushType: 'circle', size: 20 }] })
  g.check(fractions.ops[0].points[0][0] === 340 && fractions.ops[0].points.at(-1)[0] > 680,
    'fractions that run well past the edge are still fractions', JSON.stringify(fractions.ops[0].points))
  const fillCut = await draw({ strokes: [{ path: '-200,-200 300,-200 300,300 -200,300', fill: true, unit: 'pixels', color: '#112233' }] })
  g.check(JSON.stringify(fillCut.ops[0].clip) === '[[0,300],[0,0],[300,0],[300,300]]' || fillCut.ops[0].clip.every(([x, y]) => x >= 0 && y >= 0 && x <= 300 && y <= 300),
    'a fill that overhangs the canvas is cut at the edge', JSON.stringify(fillCut.ops[0].clip))
  const gone = await draw({ strokes: [{ path: '340,286 400,300', size: 10 }, { path: '-900,-900 -800,-850', unit: 'pixels', size: 10 }] })
  g.check(gone.ops.length === 1 && /1 stroke\(s\) lay wholly outside the canvas/.test(gone.text), 'a stroke wholly outside paints nothing and is reported', gone.text)

  const knobs = await draw({ strokes: [{ path: '0.2,0.2 0.3,0.3', brushType: 'oil', color: 'blue', size: 900, strength: 150, wetness: 120, spacing: 0, dripAmount: 5 }] })
  const op = knobs.ops[0] || {}
  g.check(op.size === 600, 'size clamps to 600', String(op.size))
  g.check(op.strength === 100, 'strength clamps to 100', String(op.strength))
  g.check(op.wetness === 100, 'wetness clamps to 100', String(op.wetness))
  g.check(op.spacing === 1, 'spacing clamps to 1', String(op.spacing))
  g.check(op.dripAmount === 2, 'dripAmount clamps to 2', String(op.dripAmount))
  g.check(op.brushType === undefined, 'unknown brush dropped', String(op.brushType))
  g.check(op.color === undefined, 'unreadable colour dropped', String(op.color))

  const pixels = await draw({ strokes: [{ path: '0.5,0.5 -20,700', unit: 'pixels', size: 30 }] })
  g.check(pixels.ops[0].points.every(([x, y]) => x > -60 && y < 572 + 60), 'pixel coordinates past the canvas are cut near the edge', JSON.stringify(pixels.ops[0].points))

  const filled = await draw({ strokes: [{ path: '0.2,0.2 q 0.4,0.1 0.6,0.2 l 0.62,1.05 l 0.2,1.04 z', fill: true, size: 20 }] })
  g.check(filled.ops.length === 1 && filled.ops[0].points.length > 10, 'filled path expands', `${filled.ops[0]?.points.length ?? 0} points`)
  g.check(inside(filled.ops.flatMap((entry) => entry.points)), 'filled path stays on the canvas')

  const pressure = await draw({ strokes: [{ path: '0.2,0.2:2 0.3,1.1:-1', unit: 'ratio', usePressure: true, size: 30 }] })
  const pressures = pressure.ops.flatMap((entry) => entry.points).filter((point) => point.length > 2).map((point) => point[2])
  g.check(pressures.every((value) => value >= 0 && value <= 1), 'pressure clamps into 0-1', pressures.join('/'))

  // A filled ellipse sizes its own brush: it reaches half the shorter radius, whatever
  // size was asked, and its path stays inside the ellipse shrunk by that reach.
  const run = (code) => call('canvas_script', { code })
  const dot = await run("fillEllipse(300, 300, 6, 8, { brushType: 'circle' })")
  g.check(dot.ops.length === 1 && Math.abs(dot.ops[0].size - 3 / 0.9) < 1e-9, 'a small ellipse gets a small brush', String(dot.ops[0]?.size))
  const glow = await run("fillEllipse(300, 300, 160, 90, { brushType: 'soft' })")
  g.check(Math.abs(glow.ops[0]?.size - 45 / 0.8) < 1e-9, 'a thin brush widens, so a wash is not rings of passes', String(glow.ops[0]?.size))
  const reach = 45
  g.check(glow.ops[0].points.every(([x, y]) => ((x - 300) / (160 - reach)) ** 2 + ((y - 300) / (90 - reach)) ** 2 <= 1 + 1e-6),
    'the brush centre stays a reach inside the rim')
  const square = await run("fill([[100, 100], [200, 100], [200, 200], [100, 200]], { brushType: 'watercolor' })")
  g.check(square.ops[0]?.size === 25, 'a polygon fill sizes its brush from the shape too', String(square.ops[0]?.size))

  // One shape as written is one stroke: its outline joins it.
  const outlined = await run("fillEllipse(300, 300, 30, 20, { brushType: 'circle', outline: { color: '#1a2350', size: 3 } })")
  const joins = outlined.ops.map((entry) => Boolean(entry.joinsPrevious))
  g.check(JSON.stringify(joins) === '[false,true]', 'an outline joins its fill', JSON.stringify(joins))
  const rim = outlined.ops[1]?.points ?? []
  g.check(rim.length > 16 && rim.every(([x, y]) => Math.abs(((x - 300) / 30) ** 2 + ((y - 300) / 20) ** 2 - 1) < 1e-6),
    'a filled ellipse takes an outline on its own contour', `${rim.length} points`)
  g.check(/Applied 1 brush stroke\(s\)/.test(outlined.text), 'the reply counts the stroke once', outlined.text)

  // One call is one undo step: every stroke after the first joins it.
  const pair = await draw({ strokes: [{ path: '0.2,0.2 0.3,0.3', size: 10 }, { path: '0.5,0.5 0.6,0.6', size: 10 }] })
  const pairJoins = pair.ops.map((entry) => Boolean(entry.joinsPrevious))
  g.check(JSON.stringify(pairJoins) === '[false,true]', 'a whole call shares one undo step', JSON.stringify(pairJoins))
  g.check(/Applied 2 brush stroke\(s\)/.test(pair.text), 'the reply counts each stroke as written', pair.text)

  // Undo takes several steps at once and hands back a look, so painting may follow.
  const undone = await draw({ action: 'undo', steps: 3 })
  g.check(undone.ops.filter((entry) => entry.type === 'undo').length === 3, 'undo sends the steps asked for', String(undone.ops.length))
  g.check(/Undid 3 step/.test(undone.text) && Boolean(undone.image), 'undo replies with a fresh glance', undone.text.slice(0, 80))
  const after = await draw({ strokes: [{ path: '0.2,0.2 0.3,0.3', size: 10 }] })
  g.check(/Applied 1 brush/.test(after.text), 'that glance counts as a look', after.text.slice(0, 80))

  // A script paints through the same road: one call, one undo step, paths as written.
  const script = (code) => tools.get('canvas_script').execute({ code }, exec)
  const fan = await call('canvas_script', { code: [
    'for (let i = 0; i < 5; i++) {',
    '  const x = 100 + i * 40',
    "  stroke([[x, 100], [x + 13, 180], [x, 260]], { size: 6, brushType: 'circle', color: '#224488' })",
    '}',
    'print(canvas.width, canvas.height)',
  ].join('\n') })
  g.check(fan.ops.length === 5, 'a script paints every stroke it asks for', String(fan.ops.length))
  g.check(fan.ops.slice(1).every((entry) => entry.joinsPrevious) && !fan.ops[0].joinsPrevious, 'a whole script is one undo step')
  g.check(JSON.stringify(fan.ops[1].points) === '[[140,100],[153,180],[140,260]]', 'script paths are painted as written, unsmoothed', JSON.stringify(fan.ops[1].points))
  g.check(fan.ops[0].size === 6 && fan.ops[0].brushType === 'circle' && fan.ops[0].color === '#224488', 'stroke options reach the brush')
  g.check(/Applied 5 brush stroke\(s\)/.test(fan.text) && /Printed:\n680 572/.test(fan.text), 'the reply counts the strokes and returns what was printed', fan.text)

  const thrown = await script('const a = 1\nstroke([[10, 10], [20, "x"]])')
  g.check(/Nothing painted/.test(thrown.text) && /line 2/.test(thrown.text) && /points\[1\]/.test(thrown.text), 'a bad point names its line and index', thrown.text)
  const syntax = await script('const a = 1\nfor (')
  g.check(/Nothing painted/.test(syntax.text) && /line 2/.test(syntax.text) && /SyntaxError/.test(syntax.text), 'a syntax error names its line', syntax.text)
  const option = await script('stroke([[1, 1], [2, 2]], { colour: "#fff" })')
  g.check(/unknown colour/.test(option.text), 'an unknown option is named', option.text)
  const endless = await script('while (true) {}')
  g.check(/stopped after/.test(endless.text), 'a loop that never ends is stopped', endless.text)
  // Awaiting in a loop returns at once and then never lets go of the promise queue.
  const waiting = await script('(async () => { for (;;) await 0 })()')
  g.check(/stopped after/.test(waiting.text), 'a loop that awaits for ever is stopped too', waiting.text)
  const late = await run('Promise.resolve().then(() => stroke([[1, 1], [2, 2]]))')
  g.check(late.ops.length === 1, 'a stroke made in a promise is part of the script', String(late.ops.length))
  const tooMany = await script('for (let i = 0; i < 61; i++) stroke([[1, 1], [2, 2]])')
  g.check(/more than 60 strokes/.test(tooMany.text), 'the stroke limit is enforced', tooMany.text)
  const idle = await script('const unused = canvas.width')
  g.check(/asked for nothing/.test(idle.text), 'a script that paints nothing says so', idle.text)
  const escape = await script('print(typeof require, typeof process, typeof fetch)')
  g.check(/undefined undefined undefined/.test(escape.text), 'a script has no host globals', escape.text)

  // The script helpers are the same geometry canvas_draw uses for its own paths.
  const same = (a, b) => JSON.stringify(a.ops.map((op) => [op.points, op.clip, op.size, op.usePressure, op.pressureCurve]))
    === JSON.stringify(b.ops.map((op) => [op.points, op.clip, op.size, op.usePressure, op.pressureCurve]))
  const tri = [[100, 100], [300, 120], [180, 320]]
  const filledTri = await run(`fill(${JSON.stringify(tri)}, { color: '#aa3311', outline: { color: '#111111', size: 3 } })`)
  g.check(filledTri.ops.length === 2 && JSON.stringify(filledTri.ops[0].clip) === JSON.stringify(tri)
    && JSON.stringify(filledTri.ops[1].points) === JSON.stringify([...tri, tri[0]]) && filledTri.ops[1].size === 3,
  'fill(polygon) is clipped to its vertices and outlined on them')
  const leaf = '100,150 q 130,70 200,120 c 185,145 145,185 100,150'
  g.check(same(await draw({ strokes: [{ path: leaf, fill: true, unit: 'pixels' }] }), await run(`fill('${leaf}')`)),
    'fill(path string) paints what a filled path paints')
  const bend = [[100, 400], [200, 300], [300, 420], [400, 330]]
  g.check(same(await draw({ strokes: [{ path: bend.map((point) => point.join(',')).join(' '), unit: 'pixels', taper: 'out' }] }),
    await run(`stroke(taper(smooth(${JSON.stringify(bend)}), 'out'), { usePressure: true, pressureCurve: 'soft' })`)),
  'smooth and taper give the default rounding and the taper field')
  const ringed = await run('stroke(arc(300, 200, 80, 50), { size: 4 })\nstroke(arc(300, 200, 80, 50, 0, 90))')
  const onRim = (points) => points.every(([x, y]) => Math.abs(((x - 300) / 80) ** 2 + ((y - 200) / 50) ** 2 - 1) < 1e-6)
  const quarter = ringed.ops[1].points
  g.check(onRim(ringed.ops[0].points) && onRim(quarter) && ringed.ops[0].points.length > 100
    && Math.abs(quarter[0][0] - 380) < 1e-6 && Math.abs(quarter.at(-1)[1] - 250) < 1e-6, 'arc walks the ellipse, whole or between two angles')

  // The shapes that moved to scripts are refused by canvas_draw, with the way to paint them.
  const tools0 = tools.get('canvas_draw')
  const refusedShape = await tools0.execute({ strokes: [{ ellipse: [300, 200, 80, 50], ring: true }, { path: '1,1 2,2', mirror: 'x' }] }, exec)
  g.check(/Not painted/.test(refusedShape.text) && /ellipse → fillEllipse/.test(refusedShape.text) && /ring → stroke\(arc/.test(refusedShape.text)
    && /mirror → stroke\(mirror/.test(refusedShape.text), 'a moved shape field names its script helper', refusedShape.text)
  const typo = await tools0.execute({ strokes: [{ path: '1,1 2,2', colour: '#fff' }] }, exec)
  g.check(/Not painted/.test(typo.text) && /Unknown stroke field\(s\): colour/.test(typo.text), 'an unknown stroke field is refused by name', typo.text)
  const schema = tools0.parameters.properties.strokes.items.properties
  g.check(['ellipse', 'ring', 'from', 'to', 'polygon', 'mirror', 'jitter'].every((key) => !(key in schema)), 'the moved fields are gone from the schema')
  const pair2 = await run(`const p = path('100,100 q 200,40 300,100')\nstroke(p)\nstroke(mirror(p, 'y'))\nprint(p.length)`)
  g.check(pair2.ops.length === 2 && pair2.ops[1].points.every(([x, y], i) => x === pair2.ops[0].points[i][0] && y === 572 - pair2.ops[0].points[i][1])
    && pair2.ops[0].points.length > 3, 'path samples a curve and mirror reflects it', pair2.text)
  const water = await run(`stroke(mirror([[100, 300], [120, 340]], 'y', 352))\nstroke(mirror('100,300 q 150,250 200,300', 'y', 352))\nstroke(mirror([[100, 300], [120, 340]], 'x', 200))`)
  g.check(water.ops.length === 3 && JSON.stringify(water.ops[0].points.map(([x, y]) => [x, y])) === '[[100,404],[120,364]]'
    && water.ops[1].points.length > 3 && water.ops[1].points[0][1] === 404
    && JSON.stringify(water.ops[2].points.map(([x, y]) => [x, y])) === '[[300,300],[280,340]]',
  'mirror reflects about a given line, and takes a path string', water.text)
  const ruled = await run(`const n = symmetry({ x: 340 }, { y: 286 })\nstroke([[100, 100], [120, 130]])\nsymmetry()\nstroke([[1, 1], [2, 2]])\nprint(n)`)
  g.check(ruled.ops.length === 5 && /\b4\b/.test(ruled.text)
    && JSON.stringify(ruled.ops.slice(0, 4).map((op) => op.points[0].slice(0, 2).map(Math.round))) === '[[100,100],[580,100],[100,472],[580,472]]',
  'symmetry repeats a stroke at every mirrored place, and symmetry() ends it', ruled.text)
  const turned = await run(`symmetry({ center: [340, 286], count: 4 })\nstroke([[340, 186], [340, 150]])`)
  g.check(JSON.stringify(turned.ops.map((op) => op.points[0].slice(0, 2).map(Math.round))) === '[[340,186],[440,286],[340,386],[240,286]]',
    'symmetry turns copies around a centre', turned.text)
  const crowded = await script(`symmetry({ center: [340, 286], count: 8, mirror: true })\nfor (let i = 0; i < 4; i++) stroke([[300, 100 + i], [320, 120]])`)
  g.check(/under symmetry each stroke counts 16 times/.test(crowded.text), 'symmetry copies count toward the stroke limit', crowded.text)
  const wob = await run('stroke(wobble([[100, 100], [400, 100]], 2))')
  g.check(wob.ops[0].points.length > 2 && wob.ops[0].points.every(([, y]) => Math.abs(y - 100) <= 2.01), 'wobble stays within its amount')
  const badHelper = await script("const a = 1\nfill([[1, 1], [2, 2]])")
  g.check(/line 2/.test(badHelper.text) && /three vertices/.test(badHelper.text), 'a bad helper call names its line', badHelper.text)
  const sized = await script("fillEllipse(100, 100, 30, 30, { size: 5 })")
  g.check(/unknown size/.test(sized.text), 'a fill refuses a size it would ignore', sized.text)

  // A zoom takes its two corners as one string; the old pair of arrays is refused, not guessed.
  const zoomTool = tools.get('canvas_zoom')
  const zoomed = await zoomTool.execute({ area: '0.2,0.3 0.45,0.55' }, exec).catch((error) => ({ text: String(error) }))
  const oldZoom = await zoomTool.execute({ from: [0.2, 0.3], to: [0.45, 0.55] }, exec)
  g.check(!/takes area/.test(zoomed.text) && /takes area/.test(oldZoom.text) && zoomTool.parameters.required.join() === 'area',
    'zoom reads one corner string and refuses anything else', zoomed.text.slice(0, 80))
  // No tool takes bracketed pairs: the old forms are refused with the string form to use.
  const oldSample = await tools.get('canvas_sample').execute({ points: [[10, 10]] }, exec)
  const oldMask = await tools.get('canvas_mask').execute({ action: 'set', polygon: [[100, 100], [200, 120], [150, 180]] }, exec)
  const oldPoints = await tools.get('canvas_draw').execute({ strokes: [{ points: [[10, 10], [50, 50]] }] }, exec)
  g.check(/one string of/.test(oldSample.text) && /written as a path now/.test(oldMask.text) && /points is written as path now/.test(oldPoints.text),
    'sample, selection and stroke points take strings only', [oldSample.text, oldMask.text, oldPoints.text].join(' | ').slice(0, 200))
  const nested = (schema) => Object.values(schema.properties ?? {}).some((p) => p.items?.type === 'array' || nested(p.items ?? {}) || nested(p))
  const offenders = [...tools.keys()].filter((name) => nested(tools.get(name).parameters ?? {}))
  g.check(offenders.length === 0, 'no tool parameter is an array of arrays', offenders.join(', '))
  // A paint call shows its result, so no separate look is needed after it.
  const shown = await draw({ strokes: [{ path: '10,10 50,50' }] })
  g.check(Boolean(shown.image) && /Applied 1 brush stroke\(s\)\..*\nThe canvas now:\n/s.test(shown.text), 'a paint reply carries a glance by default', shown.text.slice(0, 120))
  const blind = await draw({ see: 'none', strokes: [{ path: '10,10 50,50' }] })
  g.check(!blind.image && !/canvas now/.test(blind.text), 'see: none returns no picture', blind.text)
  const close = await call('canvas_script', { see: '0.1,0.1 0.4,0.4', code: 'stroke([[80, 80], [200, 200]])' })
  g.check(Boolean(close.image) && /That area now:\n/.test(close.text) && /<crop>/.test(close.text), 'see: an area returns that crop', close.text.slice(0, 160))
  const badSee = await tools.get('canvas_draw').execute({ see: 'everything', strokes: [{ path: '10,10 50,50' }] }, exec)
  g.check(/Not painted: see is/.test(badSee.text), 'an unreadable see refuses the call', badSee.text)
  // The picture can be chosen: trimmed to what is painted, and at a size.
  const trimmed = await call('canvas_draw', { see: 'content', seeWidth: 500, strokes: [{ path: '10,10 50,50' }] })
  const chosen = await call('canvas_script', { code: 'stroke([[80, 80], [200, 200]])\nsee("content")\nsee(0, 0, 340, 286, 1000)\nsee(480)' })
  g.check(Boolean(trimmed.image) && /canvas now/.test(trimmed.text) && chosen.images?.length === 3, 'see takes content and a picture width, as a parameter and in a script', trimmed.text.slice(0, 120) + ' / ' + chosen.text.slice(0, 120))

  // With several layers, paint names its layer.
  await request('/mpx/canvas/push', 'POST', { sessionId: 'check', png: PIXEL, meta: { canvas: { width: 680, height: 572 },
    layers: { active: 3, items: [1, 2, 3].map((id) => ({ id, name: 'L' + id, visible: true, locked: false, opacity: 1, mix: 'push' })) } } })
  await tools.get('canvas_look').execute({}, exec)
  const unplaced = await tools.get('canvas_draw').execute({ strokes: [{ path: '10,10 50,50' }] }, exec)
  g.check(/say which one with layer/.test(unplaced.text) && /3 "L3"/.test(unplaced.text), 'with several layers a stroke must name its layer', unplaced.text)
  const nowhere = await tools.get('canvas_script').execute({ code: 'stroke([[1, 1], [2, 2]])', layer: 9 }, exec)
  g.check(/there is no layer 9/.test(nowhere.text), 'a layer that does not exist is refused', nowhere.text)
  const placed = await draw({ layer: 1, strokes: [{ path: '10,10 50,50' }] })
  g.check(placed.ops[0]?.type === 'layer' && placed.ops[0].action === 'select' && placed.ops[0].layer === 1
    && placed.ops[1]?.type === 'stroke' && placed.ops[1].layerId === 1, 'naming another layer selects it ahead of the strokes', JSON.stringify(placed.ops.map((op) => op.type)))
  const inPlace = await call('canvas_script', { code: 'stroke([[1, 1], [2, 2]])', layer: 3 })
  g.check(inPlace.ops.length === 1 && inPlace.ops[0].layerId === 3, 'naming the active layer sends no select')

  // A script orders its own steps: which layer, what selection, and what to send back.
  const staged = await call('canvas_script', { code: [
    'layer(1)', 'stroke([[10, 10], [50, 50]])',
    'layer(2)', 'select([[100, 100], [300, 100], [200, 300]], 0)', 'stroke([[120, 120], [200, 200]])', 'deselect()',
    'see(100, 100, 300, 300)', 'see()',
  ].join('\n') })
  const order = staged.sent.map((op) => (op.type === 'layer' ? op.action + op.layer : op.type === 'stroke' ? 'stroke' + op.layerId
    : op.type === 'mask' ? (op.mask ? 'mask' : 'unmask') : op.type === 'render' ? (op.crop ? 'crop' : 'whole') : op.type))
  g.check(order.join(' ') === 'select1 stroke1 select2 mask stroke2 unmask flush-ack crop whole',
    'a script runs its layer and selection steps in order, then takes its views', order.join(' '))
  g.check(staged.images?.length === 2 && /Picture 1 of 2, that area now/.test(staged.text) && /Picture 2 of 2, the canvas/.test(staged.text)
    && staged.sent.filter((op) => op.type === 'stroke')[1].joinsPrevious === true,
    'each see() sends its own picture, and the strokes are one undo step', staged.text.slice(0, 200))
  const mask = staged.sent.find((op) => op.type === 'mask').mask
  g.check(mask.length === 3 && Math.abs(mask[0][0] - 100 / 680) < 1e-9 && Math.abs(mask[2][1] - 300 / 572) < 1e-9, 'select takes canvas pixels', JSON.stringify(mask[0]))
  const fresh = await call('canvas_script', { layer: 1, see: 'none', code: 'addLayer("glaze")\nstroke([[10, 10], [50, 50]])' })
  const add = fresh.sent.find((op) => op.type === 'layer' && op.action === 'add')
  g.check(fresh.sent[0].action === 'select' && add?.value === 'glaze' && add.required === true
    && fresh.sent.find((op) => op.type === 'stroke').layerId == null && /1 new layer\(s\)/.test(fresh.text) && !fresh.image,
    'addLayer goes above the named layer and takes the strokes after it', fresh.text)
  const quiet = await call('canvas_script', { layer: 3, code: 'stroke([[10, 10], [50, 50]])\nsee(0, 0, 100, 100)' })
  g.check(quiet.images?.length === 1 && /That area now/.test(quiet.text), 'a script that calls see() gets that view instead of the default glance', quiet.text.slice(0, 120))
  const script2 = (code) => tools.get('canvas_script').execute({ code }, exec)
  const lost = await script2('layer(9)\nstroke([[1, 1], [2, 2]])')
  const greedy = await script2('for (let i = 0; i < 5; i++) see()')
  const flat = await script2('layer(1)\nselect([[1, 1], [2, 2], [3, 3]])\nstroke([[1, 1], [2, 2]])')
  const unnamed = await script2('stroke([[1, 1], [2, 2]])\nlayer(1)')
  const midway = await script2('layer(1)\nstroke([[1, 1], [2, 2]])\nsee()\nstroke([[3, 3], [4, 4]])')
  g.check(/line 4: Error: stroke after see\(\): see\(\) goes at the end/.test(midway.text), 'a see() in the middle of a script is refused', midway.text)
  g.check(/there is no layer 9/.test(lost.text) && /line 1: RangeError: more than 4 see/.test(greedy.text)
    && /select: The selection must enclose an area/.test(flat.text) && /say which one with layer/.test(unnamed.text),
    'a bad step stops the script before anything is painted', [lost.text, greedy.text, flat.text, unnamed.text].map((t) => t.slice(0, 60)).join(' | '))

  // A part is fixed by rubbing it out and repainting it, as one undo step.
  const fixed = await call('canvas_script', { layer: 2, see: 'none', code: 'erase(arc(300, 300, 40, 30))\nfillEllipse(300, 300, 20, 15, { color: "#aa3344" })\nerase("100,100 200,100 150,180")' })
  const rubbed = fixed.ops.filter((op) => op.type === 'erase')
  g.check(rubbed.length === 2 && rubbed[0].layerId === 2 && rubbed[0].points.length > 8 && rubbed[1].points.length === 3
    && fixed.ops.findIndex((op) => op.type === 'erase') < fixed.ops.findIndex((op) => op.type === 'stroke')
    && !rubbed[0].joinsPrevious && rubbed[1].joinsPrevious && /2 erased/.test(fixed.text),
    'erase rubs out a shape on the layer being painted, in the script\'s undo step', fixed.text)
  // A stroke written the canvas_draw way is understood: smooth and taper as options, see as a fraction string.
  const shaped = await call('canvas_script', { layer: 2, code: 'stroke([[100,100],[200,140],[300,100]], { size: 6, smooth: true, taper: "out" })\nsee("0.1,0.1 0.5,0.4")' })
  const curve = shaped.ops.find((op) => op.type === 'stroke')
  g.check(curve && curve.points.length > 3 && curve.points.at(-1).length === 3 && curve.points.at(-1)[2] < 1
    && /That area now/.test(shaped.text),
    'a script stroke takes smooth and taper as options, and see() a fraction string', shaped.text.slice(0, 200))
  // A gradient is one op for the panel, which mixes the colours between the stops.
  const shade = await call('canvas_script', { layer: 2, see: 'none', code: 'fillGradient(arc(300, 300, 80, 60), { center: [270, 270], radius: [120, 90], colors: ["#ffd9a0", "#c2833c"] })\nfillGradient("0,0 100,0 100,50 0,50", { from: [0, 0], to: [100, 0], colors: ["#112233", "#445566", "#778899"] })' })
  const fills = shade.ops.filter((op) => op.type === 'gradient')
  const badShade = await tools.get('canvas_script').execute({ layer: 2, code: 'fillGradient(arc(300, 300, 80, 60), { from: [0, 0], to: [0, 0], colors: ["#ffd9a0", "#c2833c"] })' }, exec)
  g.check(fills.length === 2 && fills[0].layerId === 2 && fills[0].points.length > 8 && fills[0].gradient.center[0] === 270
    && fills[0].gradient.radius[1] === 90 && fills[1].gradient.colors.length === 3 && fills[1].gradient.from[0] === 0
    && !fills[0].joinsPrevious && fills[1].joinsPrevious && /2 gradient fill/.test(shade.text)
    && /from and to are the same point/.test(badShade.text),
    'fillGradient sends one gradient op per shape, in the script\'s undo step', shade.text + ' | ' + badShade.text.slice(0, 120))
  // The eraser is also a tool a stroke can hold: a line rubs a band, a filled shape its inside.
  const wiped = await call('canvas_draw', { layer: 2, see: 'none', strokes: [
    { tool: 'erase', path: '100,100 200,100', size: 24 },
    { tool: 'erase', fill: true, path: '260,270 340,270 340,330 260,330' },
    { path: '100,100 200,100', color: '#112233' }] })
  const wipes = wiped.ops.filter((op) => op.type === 'erase')
  g.check(wipes.length === 2 && wipes[0].line === true && wipes[0].size === 24 && wipes[0].points.length >= 2
    && !wipes[1].line && wipes[1].points.length === 4 && wipes.every((op) => op.layerId === 2)
    && !wipes[0].joinsPrevious && wipes[1].joinsPrevious && wiped.ops.at(-1).joinsPrevious
    && /1 brush stroke\(s\) and 2 erased/.test(wiped.text),
    'tool: "erase" rubs out along a line or a whole shape, in the call\'s undo step', wiped.text + JSON.stringify(wipes).slice(0, 200))
  // Its own layer edits do not cost the model another look.
  await tools.get('canvas_glance') && await call('canvas_glance', {}).catch(() => {})
  const edited = await call('canvas_layers', { edits: [{ action: 'rename', layer: 1, name: 'paper' }] })
  await request('/mpx/canvas/push', 'POST', { sessionId: 'check', png: PIXEL, meta: { canvas: { width: 680, height: 572 },
    layers: { active: 3, items: [1, 2, 3].map((id) => ({ id, name: id === 1 ? 'paper' : 'L' + id, visible: true, locked: false, opacity: 1, mix: 'push' })) } } })
  const straight = await call('canvas_draw', { layer: 1, see: 'none', strokes: [{ path: '10,10 50,50' }] }).catch((error) => ({ text: String(error) }))
  g.check(/Applied 1 brush/.test(straight.text), 'painting right after its own layer edit needs no new look', (edited.text + ' | ' + straight.text).slice(0, 200))

  streamRes.emit('close')
  return g.results
}
