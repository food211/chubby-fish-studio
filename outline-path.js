/**
 * Path strings, shared by brush strokes, filled shapes and the painting selection.
 *
 * Tokens are `x,y` or `x,y:pressure`, separated by spaces. A lone `q` or `c` puts the
 * next two (or three) points into a quadratic (or cubic) Bézier that starts at the point
 * before it, so a curve costs three or four points instead of a dense polyline — which is
 * both easier to get right and cheaper to send. `m` / `l` return to straight segments and
 * `z` closes back to the first point.
 */

/**
 * Sample one quadratic Bézier.
 * @param {number[]} from - start point.
 * @param {number[]} control - the single control point.
 * @param {number[]} to - end point.
 * @param {number} steps - segments to sample.
 * @returns {number[][]} points after `from`, ending on `to`.
 */
function sampleQuadratic(from, control, to, steps) {
  const out = []
  for (let step = 1; step <= steps; step += 1) {
    const t = step / steps
    const u = 1 - t
    out.push([
      u * u * from[0] + 2 * u * t * control[0] + t * t * to[0],
      u * u * from[1] + 2 * u * t * control[1] + t * t * to[1],
      ...([from,control,to].some(p=>p.length>2) ? [u*u*(from[2]??1)+2*u*t*(control[2]??1)+t*t*(to[2]??1)] : []),
    ])
  }
  return out
}

/**
 * Sample one cubic Bézier.
 * @param {number[]} from - start point.
 * @param {number[]} controlA - first control point.
 * @param {number[]} controlB - second control point.
 * @param {number[]} to - end point.
 * @param {number} steps - segments to sample.
 * @returns {number[][]} points after `from`, ending on `to`.
 */
function sampleCubic(from, controlA, controlB, to, steps) {
  const out = []
  for (let step = 1; step <= steps; step += 1) {
    const t = step / steps
    const u = 1 - t
    out.push([
      u * u * u * from[0] + 3 * u * u * t * controlA[0] + 3 * u * t * t * controlB[0] + t * t * t * to[0],
      u * u * u * from[1] + 3 * u * u * t * controlA[1] + 3 * u * t * t * controlB[1] + t * t * t * to[1],
      ...([from,controlA,controlB,to].some(p=>p.length>2) ? [u*u*u*(from[2]??1)+3*u*u*t*(controlA[2]??1)+3*u*t*t*(controlB[2]??1)+t*t*t*(to[2]??1)] : []),
    ])
  }
  return out
}

// Linear interpolation error is bounded by max |B''| / (8 * steps²).
function curveSteps(control) {
  let bend = 0
  for (let i = 2; i < control.length; i++) {
    const [a,b,c] = control.slice(i-2, i+1)
    bend = Math.max(bend, Math.hypot(a[0]-2*b[0]+c[0], a[1]-2*b[1]+c[1]))
  }
  const degree = control.length - 1
  return Math.min(512, Math.max(2, Math.ceil(Math.sqrt(bend * degree * (degree-1) / 2))))
}

/**
 * Turn one path string into points.
 * @param {unknown} text - the path string.
 * @param {boolean} [pixelCurves] - the points are canvas pixels: sample each curve finely
 *   enough to stay within about a pixel of the true curve, instead of a fixed count.
 * @returns {{ points: number[][], curved: boolean }} parsed path and whether Bézier commands were used.
 */
export function parsePath(text, pixelCurves = false) {
  if (typeof text !== 'string') return { points: [], curved: false }
  const points = []
  let pending = []
  let curved = false
  let mode = 'line'
  for (const token of text.trim().split(/[\s;]+/)) {
    if (!token) continue
    const lower = token.toLowerCase()
    if (lower === 'z' && points.length) { points.push(points[0]); continue }
    if (lower === 'm' || lower === 'l') { mode = 'line'; pending = []; continue }
    if (lower === 'q') { mode = 'q'; pending = []; curved = true; continue }
    if (lower === 'c') { mode = 'c'; pending = []; curved = true; continue }
    const [pair, pressure] = token.split(':')
    const [x, y] = pair.split(',')
    const point = [Number(x), Number(y)]
    if (pressure !== undefined && pressure !== '') point.push(Number(pressure))
    if (!Number.isFinite(point[0]) || !Number.isFinite(point[1])) continue
    if (mode === 'line') { points.push(point); continue }
    pending.push(point)
    const from = points[points.length - 1]
    if (!from) continue
    if (mode === 'q' && pending.length === 2) {
      points.push(...sampleQuadratic(from, pending[0], pending[1], pixelCurves ? curveSteps([from,...pending]) : 12))
      pending = []
      mode = 'line'
    } else if (mode === 'c' && pending.length === 3) {
      points.push(...sampleCubic(from, pending[0], pending[1], pending[2], pixelCurves ? curveSteps([from,...pending]) : 16))
      pending = []
      mode = 'line'
    }
  }
  return { points, curved }
}

/**
 * Read one closed outline — the shape of a fill or of a selection — into pixel vertices.
 *
 * Unlike a brush path, an outline is strict: every token must be a vertex or a segment
 * letter and every curve complete, because a dropped point changes which area is meant.
 * The authored vertices are scaled before the curves are sampled, so curves are sampled
 * in pixels and the straight segments and joins keep their authored corners.
 * @param {unknown} text - e.g. "100,150 q 130,70 200,120 c 185,145 145,185 100,150".
 * @param {(vertices: number[][]) => number[][]} toPixels - scales the authored vertices
 *   (all of them at once, so the caller can tell fractions from pixels); may throw.
 * @returns {number[][]} the outline in pixels, not repeating its first point at the end.
 */
export function closedOutline(text, toPixels) {
  if (typeof text !== 'string') throw Error('Expected the outline as one path string.')
  const tokens = text.trim().split(/[\s;]+/)
  if (/^m$/i.test(tokens[0])) tokens.shift()
  if (/^z$/i.test(tokens.at(-1))) tokens.pop()
  const coords = []
  let needed = 0
  for (const token of tokens) {
    if (/^[qlc]$/i.test(token)) {
      if (!coords.length || needed) throw Error('Incomplete segment in the outline.')
      needed = { l:1, q:2, c:3 }[token.toLowerCase()]
    } else {
      const pair = token.split(',')
      if (pair.length !== 2 || pair.some(n => !n || !Number.isFinite(Number(n)))) throw Error('Expected x,y in the outline.')
      coords.push(pair.map(Number))
      if (needed) needed--
    }
  }
  if (needed || coords.length < 3) throw Error('An outline needs a complete curve or at least three vertices.')
  const scaled = toPixels(coords)
  let index = 0
  const path = tokens.map(token => (token.includes(',') ? scaled[index++].join(',') : token)).join(' ')
  const points = parsePath(path, true).points
  const [first, last] = [points[0], points.at(-1)]
  if (points.length > 1 && first[0] === last[0] && first[1] === last[1]) points.pop()
  return points
}
