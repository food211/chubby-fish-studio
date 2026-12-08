/**
 * Path geometry in canvas pixels, shared by canvas_draw and by painting scripts:
 * rounding, pressure ramps, wobble, and the paths that draw or fill an ellipse.
 */

// A spatially smooth displacement keeps neighbouring marks together, including
// the two ends of a closed outline and adjacent turns of a filled ellipse.
export function wobble(points, amount, anchorEnds, minStep = 0) {
  if (!amount || points.length < 2) return points
  const phase = Array.from({length:4}, () => Math.random() * 2 * Math.PI)
  const scale = Math.max(8, amount * 3)
  const result = []
  const first = points[0], last = points[points.length-1]
  function displaced(p) {
    const x = p[0]/scale, y = p[1]/scale
    const fade = anchorEnds ? Math.min(1, Math.hypot(p[0]-first[0],p[1]-first[1])/scale,
      Math.hypot(p[0]-last[0],p[1]-last[1])/scale) : 1
    const dx = 0.55*Math.sin(x+0.7*y+phase[0]) + 0.45*Math.sin(0.45*x-y+phase[1])
    const dy = 0.55*Math.sin(0.8*x-y+phase[2]) + 0.45*Math.sin(x+0.35*y+phase[3])
    return [p[0]+amount*fade*dx, p[1]+amount*fade*dy, ...p.slice(2)]
  }
  result.push(displaced(first))
  for (let i=1; i<points.length; i++) {
    const a=points[i-1], b=points[i]
    const steps=Math.min(512, Math.ceil(Math.hypot(b[0]-a[0], b[1]-a[1])/Math.max(scale*0.75,minStep)))
    for (let j=1; j<steps; j++) {
      const t=j/steps
      const p=[a[0]+(b[0]-a[0])*t, a[1]+(b[1]-a[1])*t]
      if (a.length>2 || b.length>2) p.push((a[2]??1)*(1-t)+(b[2]??1)*t)
      result.push(displaced(p))
    }
    result.push(displaced(b))
  }
  return result
}

/**
 * Round the corners of a polyline with Chaikin's algorithm, so three or four
 * points read as a curve instead of a zigzag.
 * @param {number[][]} points - the polyline.
 * @param {number} rounds - subdivision rounds (2 is plenty).
 * @returns {number[][]} a smoother polyline with the same endpoints.
 */
export const smoothPoints = (points, rounds) => {
  let current = points
  for (let round = 0; round < rounds && current.length > 2; round += 1) {
    const next = [current[0]]
    for (let index = 0; index < current.length - 1; index += 1) {
      const a = current[index]
      const b = current[index + 1]
      const blend = (t) => {
        const point = [a[0] * (1 - t) + b[0] * t, a[1] * (1 - t) + b[1] * t]
        if (a.length > 2 || b.length > 2) {
          point.push(Number(a[2] ?? 1) * (1 - t) + Number(b[2] ?? 1) * t)
        }
        return point
      }
      next.push(blend(0.25), blend(0.75))
    }
    next.push(current[current.length - 1])
    current = next
  }
  return current
}

/**
 * Give a stroke a pointed end without writing a pressure array by hand.
 * @param {number[][]} points - pixel points.
 * @param {'in'|'out'|'both'} mode - which end tapers.
 * @returns {number[][]} points carrying pressures.
 */
export const applyTaper = (points, mode) => {
  if (points.length < 2) return points
  const out = points.map((point) => [point[0], point[1], Number(point[2] ?? 1)])
  const last = out.length - 1
  if (mode === 'out' || mode === 'both') {
    const start = Math.floor(last * 0.55)
    for (let index = start; index <= last; index += 1) {
      const t = (index - start) / Math.max(1, last - start)
      out[index][2] = Math.min(out[index][2], 1 - 0.7 * t)
    }
  }
  if (mode === 'in' || mode === 'both') {
    const end = Math.ceil(last * 0.45)
    for (let index = 0; index <= end; index += 1) {
      const t = 1 - index / Math.max(1, end)
      out[index][2] = Math.min(out[index][2], 1 - 0.7 * t)
    }
  }
  return out
}

/**
 * How far one stamp reaches from the path, as a share of the stroke size, measured
 * on the panel as half the width of a line: about 0.9 of the size for the round and
 * wash brushes, less for the bristle and block ones.
 */
export const BRUSH_REACH = { circle: 0.9, flat: 0.8, soft: 0.8, watercolor: 0.95, dry: 0.75, splatter: 0.85 }

/**
 * Expand an ellipse spec into one path that fills it, and the brush size to sweep it.
 *
 * The brush reaches half the ellipse's shorter radius, whatever size was asked, and
 * its centre winds outward inside the ellipse shrunk by that reach, so the stamps
 * touch the rim and stop there. A narrow brush would wind many passes, and on a wet
 * or translucent brush every pass leaves its own rim: the disc reads as concentric
 * rings. A brush as wide as the ellipse lays a single streaky pass instead.
 * @param {number[]} center - [cx, cy] in canvas pixels.
 * @param {number[]} radii - [rx, ry] in canvas pixels.
 * @param {string | undefined} type - the brush type.
 * @returns {{ points: number[][], size: number }} the path, centre outward, and the size.
 */
export const ellipseFill = ([cx, cy], [rx, ry], type) => {
  const reach = Math.max(0.5, Math.min(rx, ry) / 2)
  const size = Math.max(1, Math.min(600, reach / (BRUSH_REACH[type] ?? BRUSH_REACH.circle)))
  const ix = Math.max(0, rx - reach)
  const iy = Math.max(0, ry - reach)
  const far = Math.max(ix, iy)
  if (far < 0.5) return { points: [[cx, cy]], size }
  // Rings a little closer than the reach, so neighbouring passes overlap without gaps.
  const turns = Math.max(1, far / (reach * 0.8))
  const steps = Math.ceil(turns * 28)
  const points = []
  for (let index = 0; index <= steps; index += 1) {
    const u = index / steps
    const theta = u * turns * Math.PI * 2
    points.push([cx + ix * u * Math.cos(theta), cy + iy * u * Math.sin(theta)])
  }
  // One more lap on the rim, so the outer edge is as even as the inside.
  for (let index = 1; index <= 28; index += 1) {
    const theta = (turns + index / 28) * Math.PI * 2
    points.push([cx + ix * Math.cos(theta), cy + iy * Math.sin(theta)])
  }
  return { points, size }
}

/**
 * Walk an ellipse or an arc as one outline path.
 * @param {number[]} center - [cx, cy] in canvas pixels.
 * @param {number[]} radii - [rx, ry] in canvas pixels.
 * @param {number} fromDeg - start angle in degrees (0 = right, clockwise).
 * @param {number} toDeg - end angle; a full turn closes the ring.
 * @returns {number[][]} the outline.
 */
export const ellipsePath = ([cx, cy], [rx, ry], fromDeg, toDeg) => {
  const span = ((toDeg - fromDeg) % 360 + 360) % 360 || 360
  const steps = Math.max(16, Math.round(span / 3))
  const points = []
  for (let index = 0; index <= steps; index += 1) {
    const turn = (fromDeg + (span * index) / steps) * (Math.PI / 180)
    points.push([cx + rx * Math.cos(turn), cy + ry * Math.sin(turn)])
  }
  return points
}
