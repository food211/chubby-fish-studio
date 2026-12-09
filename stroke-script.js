/**
 * Runs a painting script and returns the strokes it asked for.
 *
 * The script is plain synchronous JavaScript. It sees the canvas size, the current
 * brush settings, `stroke(points, options)`, and a few helpers that shape a path or
 * fill a closed shape (the same geometry canvas_draw uses). Nothing is painted
 * here; the caller sends the collected strokes down the same road as any other stroke,
 * so the look-first guard, the undo step, the selection and the recording all apply.
 *
 * This is a convenience for the model, not a security boundary: the agent that writes
 * the script can already run commands on the machine. The limits below only stop a
 * runaway loop from hanging the studio.
 */
import { Script, createContext } from 'node:vm'
import { parsePath } from './outline-path.js'
import { applyTaper, ellipsePath, smoothPoints, wobble } from './stroke-shapes.js'
import { readSymmetryRulers, symmetryKeepsAxes, symmetryPoint, symmetryTransforms } from './symmetry.js'

/**
 * The most strokes one script may ask for. Every stroke is real pigment mixed on the
 * canvas at a hand's pace, about half a second each, so this is half a minute of
 * painting between two looks, and one undo step.
 */
export const SCRIPT_STROKE_LIMIT = 60
/** The most points one script may ask for, over all its strokes. */
export const SCRIPT_POINT_LIMIT = 6000
/** The most pictures one script may send back. */
export const SCRIPT_VIEW_LIMIT = 4
/** How long a script may compute before it is stopped. */
export const SCRIPT_TIME_LIMIT_MS = 1000
/** How much text a script may print back. */
const PRINT_LIMIT = 2000

const SCRIPT_NAME = 'script.js'
/** What a stroke's options may carry; anything else is a mistake worth naming. */
const STROKE_OPTIONS = ['color', 'size', 'strength', 'wetness', 'spacing', 'brushType', 'tool',
  'usePressure', 'pressureCurve', 'drip', 'dripAmount']
/**
 * Options that shape the path, as canvas_draw's fields of the same name do: the same thing
 * as wrapping the points in smooth() or taper(), for a stroke written the canvas_draw way.
 */
const PATH_OPTIONS = ['smooth', 'taper']

/**
 * Read which picture of the result is wanted, as the `see` of a paint call and a script's
 * see() both write it: the whole canvas as a thumbnail, that thumbnail trimmed to what is
 * painted, or one area enlarged.
 * @param {unknown} what - "glance" (or nothing), "content", or "x,y x,y" in canvas fractions.
 * @param {unknown} [width] - longest side of the picture in pixels; each kind has its own range.
 * @returns {{ kind: 'glance' | 'content' | 'area', area?: string, width?: number }} the view.
 */
export function readView(what, width) {
  const view = {}
  if (width !== undefined && width !== null) {
    if (typeof width !== 'number' || !(width > 0)) throw new TypeError('the picture width is a number of pixels')
    view.width = width
  }
  if (what === undefined || what === null || what === '' || what === 'glance') return { kind: 'glance', ...view }
  if (what === 'content') return { kind: 'content', ...view }
  const parts = typeof what === 'string' ? what.trim().split(/[\s,;]+/).map(Number) : []
  if (parts.length !== 4 || !parts.every((value) => Number.isFinite(value))) {
    throw new TypeError('a view is "glance" (the whole canvas), "content" (trimmed to what is painted) or an area of four canvas fractions such as "0.2,0.3 0.45,0.55"')
  }
  // A corner past the canvas means "to the edge".
  return { kind: 'area', area: parts.map((value) => Math.min(1, Math.max(0, value))).join(','), ...view }
}

/** A script that could not be run to the end, with the line it stopped on when known. */
export class StrokeScriptError extends Error {
  /**
   * @param {string} message - what went wrong, in words the script's author can act on.
   * @param {number} [line] - 1-based line of the script.
   */
  constructor(message, line) {
    super(line ? `line ${line}: ${message}` : message)
    this.name = 'StrokeScriptError'
    this.line = line
  }
}

/** The script line an error came from, read off its stack. */
function lineOf(error) {
  // The lookbehind keeps this module's own frames (stroke-script.js) from matching.
  const match = new RegExp(`(?<![\\w-])${SCRIPT_NAME.replace('.', '\\.')}:(\\d+)`).exec(String(error?.stack ?? ''))
  return match ? Number(match[1]) : undefined
}

/**
 * Run a painting script.
 * @param {string} code - the script.
 * @param {{ canvas: { width: number, height: number }, brush: object }} env - what the script may read.
 * @returns {{ steps: object[], strokes: object[], printed: string }} what the script asked
 *   for, in order: each step is `{ stroke }`, `{ erase }`, `{ gradient }`, `{ layer }`, `{ addLayer }`, `{ select }` or `{ see }`.
 */
export function runStrokeScript(code, env) {
  if (typeof code !== 'string' || !code.trim()) throw new StrokeScriptError('the script is empty')
  const strokes = []
  // Everything the script asked for, in order: strokes, between them the layer to paint
  // on and the selection to paint inside, and at the end the views to send back.
  const steps = []
  let views = 0
  let erases = 0
  let pointCount = 0
  let printed = ''
  // The symmetry rulers in force: every stroke, fill, erase and gradient that follows is
  // also laid at each of these places. `null` stands for the place it was drawn at.
  let echoes = []
  const places = () => [null, ...echoes]
  const moved = (matrix, [x, y, ...rest]) => (matrix ? [...symmetryPoint(matrix, x, y), ...rest] : [x, y, ...rest])
  /** One more stroke, or the reason there is no room for it. */
  const room = () => {
    if (strokes.length + erases >= SCRIPT_STROKE_LIMIT) {
      throw new RangeError(`more than ${SCRIPT_STROKE_LIMIT} strokes in one script${echoes.length ? ` (under symmetry each stroke counts ${echoes.length + 1} times)` : ''}; paint this part, look, then run the next part`)
    }
  }
  const spend = (points) => {
    pointCount += points
    if (pointCount > SCRIPT_POINT_LIMIT) {
      throw new RangeError(`more than ${SCRIPT_POINT_LIMIT} points in one script; use fewer points per stroke or split the script`)
    }
  }
  /** A closed shape as it lands at one of the places. */
  const shapeAt = (shape, matrix) => {
    if (!matrix) return shape
    if (shape.polygon) return { polygon: shape.polygon.map((point) => moved(matrix, point)) }
    if (shape.path) return { polygon: parsePath(shape.path, true).points.map(([x, y]) => symmetryPoint(matrix, x, y)) }
    const [cx, cy, rx, ry] = shape.ellipse
    if (symmetryKeepsAxes(matrix)) return { ellipse: [...symmetryPoint(matrix, cx, cy), rx, ry] }
    // Turned, an ellipse is no longer upright: hand its outline over instead.
    const outline = []
    for (let step = 0; step < 48; step += 1) {
      const turn = (step / 48) * 2 * Math.PI
      outline.push(symmetryPoint(matrix, cx + rx * Math.cos(turn), cy + ry * Math.sin(turn)))
    }
    return { polygon: outline }
  }

  // Thrown from inside the script's own call, so the stack names the script line.
  const stroke = (points, options = {}) => {
    if (!Array.isArray(points) || points.length === 0) {
      throw new TypeError('stroke(points, options): points must be a non-empty array of [x, y] or [x, y, pressure]')
    }
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('stroke(points, options): options must be an object')
    }
    const unknown = Object.keys(options).filter((key) => !STROKE_OPTIONS.includes(key) && !PATH_OPTIONS.includes(key))
    if (unknown.length) {
      throw new TypeError(`stroke options: unknown ${unknown.join(', ')}; the options are ${[...STROKE_OPTIONS, ...PATH_OPTIONS].join(', ')}`)
    }
    if (options.smooth !== undefined && typeof options.smooth !== 'boolean') throw new TypeError('stroke options: smooth is true or false')
    if (options.taper !== undefined && !['in', 'out', 'both'].includes(options.taper)) throw new TypeError("stroke options: taper is 'in', 'out' or 'both'")
    afterSee('stroke')
    let path = points.map((point, index) => {
      const ok = Array.isArray(point) && (point.length === 2 || point.length === 3)
        && point.every((value) => typeof value === 'number' && Number.isFinite(value))
      if (!ok) throw new TypeError(`stroke points[${index}] must be [x, y] or [x, y, pressure] of finite numbers`)
      return [...point]
    })
    if (options.smooth) path = smoothPoints(path, 2)
    if (options.taper) path = applyTaper(path, options.taper)
    const picked = {}
    for (const key of STROKE_OPTIONS) if (options[key] !== undefined) picked[key] = options[key]
    for (const place of places()) {
      room()
      spend(path.length)
      strokes.push({ ...picked, points: path.map((point) => moved(place, point)) })
      steps.push({ stroke: strokes.at(-1) })
    }
  }

  /**
   * A view shows the finished script: the script cannot act on a picture, so one taken
   * halfway would only cost tokens and look like a check that nothing could follow up.
   */
  const afterSee = (name) => {
    if (views) throw new Error(`${name} after see(): see() goes at the end of a script, since the script cannot act on the picture. To look and then decide, end the script here and send the rest as the next one`)
  }
  /** A path argument of a helper, checked where the script called it. */
  const pathOf = (points, name) => {
    const ok = Array.isArray(points) && points.every((point) => Array.isArray(point) && point.length >= 2
      && point.length <= 3 && point.every((value) => typeof value === 'number' && Number.isFinite(value)))
    if (!ok) throw new TypeError(`${name}: points must be an array of [x, y] or [x, y, pressure] of finite numbers`)
    return points
  }
  const numbers = (values, name) => {
    if (!values.every((value) => typeof value === 'number' && Number.isFinite(value))) {
      throw new TypeError(`${name}: expected finite numbers`)
    }
  }
  /** Stroke options of a fill: the brush follows the shape, so a size would be ignored. */
  const fillOptions = (options, name) => {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError(`${name}: options must be an object`)
    }
    const { outline, ...rest } = options
    const allowed = STROKE_OPTIONS.filter((key) => key !== 'size' && key !== 'tool')
    const unknown = Object.keys(rest).filter((key) => !allowed.includes(key))
    if (unknown.length) {
      throw new TypeError(`${name} options: unknown ${unknown.join(', ')}; a fill takes ${allowed.join(', ')} and outline (its brush is sized to the shape)`)
    }
    if (outline !== undefined && !(outline && /^#[0-9a-f]{6}$/i.test(outline.color)
      && typeof outline.size === 'number' && outline.size >= 1 && outline.size <= 600)) {
      throw new TypeError(`${name}: outline must be { color: '#RRGGBB', size: 1-600 }`)
    }
    const picked = {}
    for (const key of allowed) if (rest[key] !== undefined) picked[key] = rest[key]
    if (outline) picked.outline = { color: outline.color, size: outline.size }
    return picked
  }
  /** Record one filled shape; canvas_draw winds the brush through it and clips to its edge. */
  const pushFill = (shape, pointCost, options, name) => {
    const picked = fillOptions(options, name)
    afterSee(name)
    for (const place of places()) {
      room()
      spend(pointCost)
      const { fill, ...geometry } = shape
      // A path string keeps its curves where it was drawn; a copy is its sampled outline.
      strokes.push({ ...picked, ...(place ? shapeAt(geometry, place) : shape) })
      steps.push({ stroke: strokes.at(-1) })
    }
  }

  const helpers = {
    /** Round a polyline into a curve; the ends stay where they are. */
    smooth(points, rounds = 2) {
      if (!Number.isInteger(rounds) || rounds < 1 || rounds > 4) throw new TypeError('smooth(points, rounds): rounds must be 1-4')
      return smoothPoints(pathOf(points, 'smooth'), rounds)
    },
    /** Add a pressure ramp, 1 down to 0.3, at the start, the end or both. */
    taper(points, mode = 'out') {
      if (!['in', 'out', 'both'].includes(mode)) throw new TypeError("taper(points, mode): mode must be 'in', 'out' or 'both'")
      return applyTaper(pathOf(points, 'taper'), mode)
    },
    /** The outline of an ellipse, or the arc between two angles (degrees, 0 = right, clockwise). */
    arc(cx, cy, rx, ry, from = 0, to = from + 360) {
      numbers([cx, cy, rx, ry, from, to], 'arc(cx, cy, rx, ry, from, to)')
      return ellipsePath([cx, cy], [Math.abs(rx), Math.abs(ry)], from, to)
    },
    /** Points of a path string with q and c Bézier curves, sampled to about a pixel. */
    path(text) {
      if (typeof text !== 'string') throw new TypeError('path(text): expected a string like "100,150 q 130,70 200,120"')
      const { points } = parsePath(text, true)
      if (!points.length) throw new TypeError('path(text): no points could be read from the string')
      return points
    },
    /** A smooth hand wobble of up to amount pixels; different every run. */
    wobble(points, amount, anchorEnds = true) {
      if (typeof amount !== 'number' || !(amount >= 0 && amount <= 20)) throw new TypeError('wobble(points, amount): amount must be 0-20 pixels')
      return wobble(pathOf(points, 'wobble'), amount, Boolean(anchorEnds))
    },
    /**
     * The reflection of a path: left-right ('x') or top-bottom ('y'), about the canvas
     * centre line or about the line at `at` — a waterline, a face's middle.
     */
    mirror(points, axis = 'x', at) {
      if (axis !== 'x' && axis !== 'y') throw new TypeError("mirror(points, axis, at): axis must be 'x' or 'y'")
      if (at !== undefined && !(typeof at === 'number' && Number.isFinite(at))) {
        throw new TypeError('mirror(points, axis, at): at must be a pixel position, the x of the line for "x" or its y for "y"')
      }
      // A path string reflects too, so a curved shape need not be rewritten by hand.
      const source = typeof points === 'string' ? helpers.path(points) : pathOf(points, 'mirror')
      const twice = 2 * (at ?? (axis === 'y' ? env.canvas.height : env.canvas.width) / 2)
      return source.map(([x, y, ...pressure]) => (axis === 'y' ? [x, twice - y, ...pressure] : [twice - x, y, ...pressure]))
    },
    /** Fill a closed shape: polygon vertices, or a path string that may carry curves. */
    fill(shape, options = {}) {
      if (typeof shape === 'string') return pushFill({ path: shape, fill: true }, parsePath(shape, true).points.length, options, 'fill')
      const polygon = pathOf(shape, 'fill').map(([x, y]) => [x, y])
      if (polygon.length < 3) throw new TypeError('fill(shape, options): a polygon needs at least three vertices')
      return pushFill({ polygon }, polygon.length, options, 'fill')
    },
    /** Fill an ellipse. */
    fillEllipse(cx, cy, rx, ry, options = {}) {
      numbers([cx, cy, rx, ry], 'fillEllipse(cx, cy, rx, ry, options)')
      return pushFill({ ellipse: [cx, cy, Math.abs(rx), Math.abs(ry)] }, 4, options, 'fillEllipse')
    },
    /**
     * Rub out the layer being painted inside a closed shape: polygon vertices or a path
     * string. Counts as a stroke toward the script's limit.
     */
    erase(shape) {
      afterSee('erase')
      let drawn
      if (typeof shape === 'string') {
        if (!parsePath(shape, true).points.length) throw new TypeError('erase(shape): no points could be read from the path string')
        drawn = { path: shape }
      } else {
        const polygon = pathOf(shape, 'erase').map(([x, y]) => [x, y])
        if (polygon.length < 3) throw new TypeError('erase(shape): a polygon needs at least three vertices')
        drawn = { polygon }
      }
      for (const place of places()) {
        room()
        steps.push({ erase: shapeAt(drawn, place) })
        erases += 1
      }
    },
    /**
     * Fill a closed shape with colours running into one another, mixed as pigment.
     * Linear: { from: [x, y], to: [x, y], colors }. Radial: { center: [x, y], radius, colors },
     * the first colour at the centre; a radius pair [rx, ry] makes it an ellipse.
     */
    fillGradient(shape, gradient) {
      afterSee('fillGradient')
      const usage = 'fillGradient(shape, { from: [x, y], to: [x, y], colors }) or fillGradient(shape, { center: [x, y], radius, colors })'
      if (gradient === null || typeof gradient !== 'object' || Array.isArray(gradient)) throw new TypeError(usage)
      const unknown = Object.keys(gradient).filter((key) => !['from', 'to', 'center', 'radius', 'colors'].includes(key))
      if (unknown.length) throw new TypeError(`fillGradient: unknown ${unknown.join(', ')}; ${usage}`)
      const point = (value) => Array.isArray(value) && value.length === 2 && value.every((n) => typeof n === 'number' && Number.isFinite(n))
      const { colors } = gradient
      if (!Array.isArray(colors) || colors.length < 2 || colors.length > 8 || !colors.every((color) => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color))) {
        throw new TypeError('fillGradient: colors is two to eight #RRGGBB colours, spread evenly along the gradient')
      }
      const spec = { colors: [...colors] }
      if (gradient.center !== undefined) {
        const radius = Array.isArray(gradient.radius) ? gradient.radius : [gradient.radius, gradient.radius]
        if (!point(gradient.center) || !point(radius) || !(radius[0] > 0 && radius[1] > 0) || gradient.from !== undefined || gradient.to !== undefined) throw new TypeError(usage)
        spec.center = [...gradient.center]
        spec.radius = [...radius]
      } else {
        if (!point(gradient.from) || !point(gradient.to) || gradient.radius !== undefined) throw new TypeError(usage)
        if (gradient.from[0] === gradient.to[0] && gradient.from[1] === gradient.to[1]) throw new TypeError('fillGradient: from and to are the same point')
        spec.from = [...gradient.from]
        spec.to = [...gradient.to]
      }
      let drawn
      if (typeof shape === 'string') {
        if (!parsePath(shape, true).points.length) throw new TypeError('fillGradient(shape): no points could be read from the path string')
        drawn = { path: shape }
      } else {
        const polygon = pathOf(shape, 'fillGradient').map(([x, y]) => [x, y])
        if (polygon.length < 3) throw new TypeError('fillGradient(shape): a polygon needs at least three vertices')
        drawn = { polygon }
      }
      for (const place of places()) {
        room()
        // The colours run the same way across each copy as across the shape drawn.
        const run = !place ? spec : spec.center
          ? { ...spec, center: symmetryPoint(place, ...spec.center) }
          : { ...spec, from: symmetryPoint(place, ...spec.from), to: symmetryPoint(place, ...spec.to) }
        steps.push({ gradient: { ...shapeAt(drawn, place), ...run } })
        erases += 1
      }
    },
    /**
     * Symmetry rulers: what follows is painted at every mirrored or turned place too.
     * symmetry() puts the rulers away. Returns how many of each stroke there will be.
     */
    symmetry(...rulers) {
      afterSee('symmetry')
      const named = { x: { x: env.canvas.width / 2 }, y: { y: env.canvas.height / 2 } }
      echoes = symmetryTransforms(readSymmetryRulers(rulers.map((ruler) => (typeof ruler === 'string' && named[ruler]) || ruler)))
      return echoes.length + 1
    },
    /** Paint the strokes that follow on this layer. */
    layer(id) {
      if (!Number.isInteger(id)) throw new TypeError('layer(id): id is a layer id, as canvas_state lists them')
      afterSee('layer')
      steps.push({ layer: id })
    },
    /** Add a layer above the one being painted on; the strokes that follow go on it. */
    addLayer(name) {
      if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 64)) {
        throw new TypeError('addLayer(name): name, if given, is up to 64 characters')
      }
      afterSee('addLayer')
      steps.push({ addLayer: name ?? '' })
    },
    /** Keep the strokes that follow inside a closed shape: polygon vertices or a path string. */
    select(shape, jitter = 1) {
      if (typeof jitter !== 'number' || !(jitter >= 0 && jitter <= 20)) throw new TypeError('select(shape, jitter): jitter must be 0-20 pixels')
      afterSee('select')
      if (typeof shape === 'string') {
        if (!parsePath(shape, true).points.length) throw new TypeError('select(shape): no points could be read from the path string')
        steps.push({ select: { path: shape, jitter } })
        return
      }
      const polygon = pathOf(shape, 'select').map(([x, y]) => [x, y])
      if (polygon.length < 3) throw new TypeError('select(shape): a polygon needs at least three vertices')
      steps.push({ select: { polygon, jitter } })
    },
    /** Release the selection. */
    deselect() {
      afterSee('deselect')
      steps.push({ select: null })
    },
    /**
     * Send back a picture of the finished script: the whole canvas, or the rectangle
     * between two corners enlarged. Written last; several may follow one another.
     */
    see(...args) {
      // see(), see("content"), see("0.2,0.3 0.45,0.55") or see(x1, y1, x2, y2) in canvas
      // pixels; each may end with the width wanted for the picture.
      const cornered = args.length >= 4
      if (cornered) numbers(args.slice(0, 4), 'see(x1, y1, x2, y2)')
      const named = !cornered && typeof args[0] !== 'number' ? 1 : 0
      const rest = args.slice(cornered ? 4 : named)
      if (rest.length > 1) throw new TypeError('see(): the whole canvas; see("content"): trimmed to what is painted; see(x1, y1, x2, y2) in canvas pixels or see("x,y x,y") in fractions: one area enlarged. Each may end with a picture width')
      const { width, height } = env.canvas
      const what = cornered
        ? [args[0] / width, args[1] / height, args[2] / width, args[3] / height].map((value) => Math.min(1, Math.max(0, value))).join(',')
        : (named ? args[0] : undefined)
      const view = readView(what, rest[0])
      views += 1
      if (views > SCRIPT_VIEW_LIMIT) throw new RangeError(`more than ${SCRIPT_VIEW_LIMIT} see() calls in one script; every picture costs tokens, so keep the ones you will act on`)
      steps.push({ see: view })
    },
  }

  const print = (...values) => {
    if (printed.length >= PRINT_LIMIT) return
    const line = values.map((value) => (typeof value === 'string' ? value : JSON.stringify(value))).join(' ')
    printed = `${printed}${line}\n`.slice(0, PRINT_LIMIT)
  }

  const context = createContext({
    canvas: Object.freeze({ width: env.canvas.width, height: env.canvas.height }),
    brush: Object.freeze({ ...env.brush }),
    stroke,
    print,
    ...helpers,
  // Its promise jobs run before runInContext returns, inside the time limit: left on the
  // host's own queue, a script that awaits in a loop would never let the host run again,
  // and one that painted after returning would change steps already handed over.
  }, { microtaskMode: 'afterEvaluate' })
  try {
    new Script(code, { filename: SCRIPT_NAME }).runInContext(context, { timeout: SCRIPT_TIME_LIMIT_MS })
  } catch (error) {
    if (error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      throw new StrokeScriptError(`stopped after ${SCRIPT_TIME_LIMIT_MS} ms; a script only computes paths, so this is usually a loop that never ends`)
    }
    const name = typeof error?.name === 'string' ? error.name : 'Error'
    throw new StrokeScriptError(`${name}: ${error?.message ?? String(error)}`, lineOf(error))
  }
  return { steps, strokes, printed }
}
