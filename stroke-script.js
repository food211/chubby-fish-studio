/**
 * Runs a painting script and returns the strokes it asked for.
 *
 * The script is plain synchronous JavaScript. It sees the canvas size, the current
 * brush settings and one way to paint: `stroke(points, options)`. Nothing is painted
 * here; the caller sends the collected strokes down the same road as any other stroke,
 * so the look-first guard, the undo step, the selection and the recording all apply.
 *
 * This is a convenience for the model, not a security boundary: the agent that writes
 * the script can already run commands on the machine. The limits below only stop a
 * runaway loop from hanging the studio.
 */
import { Script, createContext } from 'node:vm'

/**
 * The most strokes one script may ask for. Every stroke is real pigment mixed on the
 * canvas at a hand's pace, about half a second each, so this is half a minute of
 * painting between two looks, and one undo step.
 */
export const SCRIPT_STROKE_LIMIT = 60
/** The most points one script may ask for, over all its strokes. */
export const SCRIPT_POINT_LIMIT = 6000
/** How long a script may compute before it is stopped. */
export const SCRIPT_TIME_LIMIT_MS = 1000
/** How much text a script may print back. */
const PRINT_LIMIT = 2000

const SCRIPT_NAME = 'script.js'
/** What a stroke's options may carry; anything else is a mistake worth naming. */
const STROKE_OPTIONS = ['color', 'size', 'strength', 'wetness', 'spacing', 'brushType', 'tool',
  'usePressure', 'pressureCurve', 'drip', 'dripAmount']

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
 * @returns {{ strokes: object[], printed: string }} the strokes in the order they were asked for.
 */
export function runStrokeScript(code, env) {
  if (typeof code !== 'string' || !code.trim()) throw new StrokeScriptError('the script is empty')
  const strokes = []
  let pointCount = 0
  let printed = ''

  // Thrown from inside the script's own call, so the stack names the script line.
  const stroke = (points, options = {}) => {
    if (!Array.isArray(points) || points.length === 0) {
      throw new TypeError('stroke(points, options): points must be a non-empty array of [x, y] or [x, y, pressure]')
    }
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('stroke(points, options): options must be an object')
    }
    const unknown = Object.keys(options).filter((key) => !STROKE_OPTIONS.includes(key))
    if (unknown.length) {
      throw new TypeError(`stroke options: unknown ${unknown.join(', ')}; the options are ${STROKE_OPTIONS.join(', ')}`)
    }
    if (strokes.length >= SCRIPT_STROKE_LIMIT) {
      throw new RangeError(`more than ${SCRIPT_STROKE_LIMIT} strokes in one script; paint this part, look, then run the next part`)
    }
    const path = points.map((point, index) => {
      const ok = Array.isArray(point) && (point.length === 2 || point.length === 3)
        && point.every((value) => typeof value === 'number' && Number.isFinite(value))
      if (!ok) throw new TypeError(`stroke points[${index}] must be [x, y] or [x, y, pressure] of finite numbers`)
      return [...point]
    })
    pointCount += path.length
    if (pointCount > SCRIPT_POINT_LIMIT) {
      throw new RangeError(`more than ${SCRIPT_POINT_LIMIT} points in one script; use fewer points per stroke or split the script`)
    }
    const picked = {}
    for (const key of STROKE_OPTIONS) if (options[key] !== undefined) picked[key] = options[key]
    strokes.push({ ...picked, points: path })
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
  })
  try {
    new Script(code, { filename: SCRIPT_NAME }).runInContext(context, { timeout: SCRIPT_TIME_LIMIT_MS })
  } catch (error) {
    if (error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      throw new StrokeScriptError(`stopped after ${SCRIPT_TIME_LIMIT_MS} ms; a script only computes paths, so this is usually a loop that never ends`)
    }
    const name = typeof error?.name === 'string' ? error.name : 'Error'
    throw new StrokeScriptError(`${name}: ${error?.message ?? String(error)}`, lineOf(error))
  }
  return { strokes, printed }
}
