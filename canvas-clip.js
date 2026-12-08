/**
 * What is left of a shape once the canvas edge has cut it.
 *
 * A stroke or an outline may run past the canvas: rain that starts above the sky, a hill
 * whose foot is below the picture. Those are cut at the edge, the way paper cuts a brush
 * that runs off it. Pulling each stray point onto the edge instead would bend the shape:
 * a circle half off the canvas would come out flattened against the border.
 */

/**
 * Cut a closed outline to the canvas.
 * @param {number[][]} polygon - vertices in canvas pixels.
 * @param {number} width - canvas width.
 * @param {number} height - canvas height.
 * @returns {number[][]} the part inside, or [] when nothing of it is.
 */
export function clipPolygon(polygon, width, height) {
  // One pass per edge of the canvas (Sutherland–Hodgman): keep what is on the inner side,
  // and add the crossing wherever the outline steps over that edge.
  const edges = [
    { inside: ([x]) => x >= 0, cross: (a, b) => meet(a, b, (0 - a[0]) / (b[0] - a[0])) },
    { inside: ([x]) => x <= width, cross: (a, b) => meet(a, b, (width - a[0]) / (b[0] - a[0])) },
    { inside: ([, y]) => y >= 0, cross: (a, b) => meet(a, b, (0 - a[1]) / (b[1] - a[1])) },
    { inside: ([, y]) => y <= height, cross: (a, b) => meet(a, b, (height - a[1]) / (b[1] - a[1])) },
  ]
  let kept = polygon.map(([x, y]) => [x, y])
  for (const edge of edges) {
    const next = []
    for (let index = 0; index < kept.length; index += 1) {
      const here = kept[index]
      const before = kept[(index + kept.length - 1) % kept.length]
      if (edge.inside(here)) {
        if (!edge.inside(before)) next.push(edge.cross(before, here))
        next.push(here)
      } else if (edge.inside(before)) next.push(edge.cross(before, here))
    }
    kept = next
    if (kept.length < 3) return []
  }
  const area = kept.reduce((sum, p, i) => { const q = kept[(i + 1) % kept.length]; return sum + p[0] * q[1] - p[1] * q[0] }, 0)
  return Math.abs(area) < 1 ? [] : kept
}

/** The point a fraction of the way from a to b, pressure included when the path has one. */
function meet(a, b, t) {
  const point = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
  if (a.length > 2 || b.length > 2) point.push((a[2] ?? 1) + ((b[2] ?? 1) - (a[2] ?? 1)) * t)
  return point
}

/**
 * Cut a brush path to the canvas, keeping it one path.
 *
 * The cut is made `margin` outside the canvas, so a stamp centred just past the edge still
 * lays the half of itself that is inside. Where the path leaves and comes back, the two
 * ends are joined around the outside along that margin line — out of sight — rather than
 * straight across the picture.
 * @param {number[][]} points - [x, y] or [x, y, pressure] in canvas pixels.
 * @param {number} width - canvas width.
 * @param {number} height - canvas height.
 * @param {number} margin - how far outside the canvas the cut runs; at least the brush's reach.
 * @returns {number[][]} the path inside the margin, or [] when none of it is.
 */
export function clipPath(points, width, height, margin) {
  const left = -margin
  const top = -margin
  const right = width + margin
  const bottom = height + margin
  const within = ([x, y]) => x >= left && x <= right && y >= top && y <= bottom
  if (points.length === 1) return within(points[0]) ? [points[0]] : []
  const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6
  const spanX = right - left
  const spanY = bottom - top
  const around = 2 * (spanX + spanY)
  // A place on the margin line as a distance along it, clockwise from its top-left corner.
  const along = ([x, y]) => {
    const gaps = [Math.abs(y - top), Math.abs(x - right), Math.abs(y - bottom), Math.abs(x - left)]
    const side = gaps.indexOf(Math.min(...gaps))
    return side === 0 ? x - left : side === 1 ? spanX + (y - top) : side === 2 ? spanX + spanY + (right - x) : 2 * spanX + spanY + (bottom - y)
  }
  const place = (distance) => {
    const d = ((distance % around) + around) % around
    if (d <= spanX) return [left + d, top]
    if (d <= spanX + spanY) return [right, top + (d - spanX)]
    if (d <= 2 * spanX + spanY) return [right - (d - spanX - spanY), bottom]
    return [left, bottom - (d - 2 * spanX - spanY)]
  }
  /** The corners between two places on the margin line, going the shorter way round. */
  const walk = (from, to) => {
    const start = along(from)
    const forward = (((along(to) - start) % around) + around) % around
    const sign = forward <= around / 2 ? 1 : -1
    const length = sign === 1 ? forward : around - forward
    // A point either side of each corner keeps a later rounding of the path from cutting
    // the corner far enough to show on the canvas.
    const guard = Math.min(margin / 2, spanX / 4, spanY / 4)
    const steps = []
    for (const corner of [0, spanX, spanX + spanY, 2 * spanX + spanY]) {
      const ahead = (((corner - start) * sign) % around + around) % around
      if (ahead > 1e-6 && ahead < length - 1e-6) {
        for (const at of [ahead - guard, ahead, ahead + guard]) if (at > 1e-6 && at < length - 1e-6) steps.push(at)
      }
    }
    steps.sort((a, b) => a - b)
    return steps.map((at) => (to.length > 2 ? [...place(start + sign * at), to[2]] : place(start + sign * at)))
  }
  const kept = []
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1]
    const b = points[index]
    // Liang–Barsky: the stretch of a→b that lies inside the margin box, as two fractions.
    let enter = 0
    let leave = 1
    let visible = true
    for (const [travel, room] of [[a[0] - b[0], a[0] - left], [b[0] - a[0], right - a[0]], [a[1] - b[1], a[1] - top], [b[1] - a[1], bottom - a[1]]]) {
      if (travel === 0) { if (room < 0) visible = false; continue }
      const at = room / travel
      if (travel < 0) enter = Math.max(enter, at)
      else leave = Math.min(leave, at)
    }
    if (!visible || enter > leave) continue
    const first = enter === 0 ? a : meet(a, b, enter)
    const last = leave === 1 ? b : meet(a, b, leave)
    if (!kept.length) kept.push(first)
    else if (!same(kept.at(-1), first)) kept.push(...walk(kept.at(-1), first), first)
    if (!same(first, last)) kept.push(last)
  }
  return kept
}
