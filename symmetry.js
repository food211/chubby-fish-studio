/**
 * Symmetry rulers: what a stroke is repeated as.
 *
 * One source for both painters. The host repeats the agent's script strokes with it, and
 * the panel build inlines this file (minus the `export` words) to repeat the user's hand
 * strokes stamp by stamp, so the two can never disagree on where a copy lands.
 *
 * A ruler is one of:
 *   { x: 340 }                              a vertical line: left and right mirror each other
 *   { y: 352 }                              a horizontal line: top and bottom mirror each other
 *   { through: [x, y], angle: 30 }          any line, by a point on it and its angle in degrees
 *   { center: [x, y], count: 6 }            copies turned around a centre
 *   { center: [x, y], count: 6, mirror: true, angle: 90 }
 *                                           each of those copies mirrored too (a kaleidoscope);
 *                                           angle is the mirror line's, 90 = upright
 * Several rulers multiply: a vertical and a horizontal line give four of everything.
 */

/** The most a stroke may become, itself included. */
export const SYMMETRY_COPY_LIMIT = 32

const SYMMETRY_USAGE = 'a ruler is { x }, { y }, { through: [x, y], angle }, or { center: [x, y], count, mirror, angle }'

function symmetryNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function symmetryPair(value) {
  return Array.isArray(value) && value.length === 2 && value.every(symmetryNumber)
}

/**
 * Check rulers and return them in one shape.
 * @param {unknown} rulers - what the script or the panel asked for.
 * @returns {Array<{ kind: 'line', through: number[], angle: number } | { kind: 'turn', center: number[], count: number, mirror: boolean, angle: number }>}
 */
export function readSymmetryRulers(rulers) {
  if (!Array.isArray(rulers)) throw new TypeError('symmetry: expected a list of rulers; ' + SYMMETRY_USAGE)
  return rulers.map((ruler) => {
    if (ruler === null || typeof ruler !== 'object' || Array.isArray(ruler)) throw new TypeError('symmetry: ' + SYMMETRY_USAGE)
    const keys = Object.keys(ruler).filter((key) => key !== 'kind')
    const only = (...allowed) => keys.every((key) => allowed.includes(key))
    if ('x' in ruler && only('x') && symmetryNumber(ruler.x)) return { kind: 'line', through: [ruler.x, 0], angle: 90 }
    if ('y' in ruler && only('y') && symmetryNumber(ruler.y)) return { kind: 'line', through: [0, ruler.y], angle: 0 }
    if ('through' in ruler && only('through', 'angle') && symmetryPair(ruler.through) && symmetryNumber(ruler.angle)) {
      return { kind: 'line', through: [...ruler.through], angle: ruler.angle }
    }
    if ('center' in ruler && only('center', 'count', 'mirror', 'angle') && symmetryPair(ruler.center)) {
      const { count, mirror = false, angle = 90 } = ruler
      if (!Number.isInteger(count) || count < 1 || count > SYMMETRY_COPY_LIMIT) {
        throw new TypeError(`symmetry: count is how many copies stand around the centre, 1-${SYMMETRY_COPY_LIMIT}`)
      }
      if (typeof mirror !== 'boolean' || !symmetryNumber(angle)) throw new TypeError('symmetry: mirror is true or false, angle is in degrees')
      return { kind: 'turn', center: [...ruler.center], count, mirror, angle }
    }
    throw new TypeError('symmetry: ' + SYMMETRY_USAGE)
  })
}

/** Matrices are [a, b, c, d, e, f]: x' = a·x + c·y + e, y' = b·x + d·y + f. */
function symmetryCompose(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ]
}

/** Keep a linear part and choose the shift that leaves `point` where it is. */
function symmetryAbout(a, b, c, d, point) {
  const [x, y] = point
  return [a, b, c, d, x - (a * x + c * y), y - (b * x + d * y)]
}

function symmetryReflection(through, degrees) {
  const twice = (2 * degrees * Math.PI) / 180
  return symmetryAbout(Math.cos(twice), Math.sin(twice), Math.sin(twice), -Math.cos(twice), through)
}

function symmetryRotation(center, radians) {
  return symmetryAbout(Math.cos(radians), Math.sin(radians), -Math.sin(radians), Math.cos(radians), center)
}

/**
 * Every place a stroke is repeated at, the stroke's own place left out.
 * @param {ReturnType<typeof readSymmetryRulers>} rulers - checked rulers.
 * @returns {number[][]} matrices, see symmetryPoint().
 */
export function symmetryTransforms(rulers) {
  const identity = [1, 0, 0, 1, 0, 0]
  let all = [identity]
  for (const ruler of rulers) {
    const own = [identity]
    if (ruler.kind === 'line') own.push(symmetryReflection(ruler.through, ruler.angle))
    else {
      for (let turn = 1; turn < ruler.count; turn += 1) own.push(symmetryRotation(ruler.center, (turn * 2 * Math.PI) / ruler.count))
      if (ruler.mirror) {
        const flip = symmetryReflection(ruler.center, ruler.angle)
        for (const turned of own.slice()) own.push(symmetryCompose(turned, flip))
      }
    }
    const next = []
    const seen = new Set()
    for (const outer of own) {
      for (const inner of all) {
        const matrix = symmetryCompose(outer, inner)
        // Two rulers can land a copy on the same place; painting it twice would double the paint.
        const key = matrix.map((value) => Math.round(value * 1e4)).join(',')
        if (!seen.has(key)) { seen.add(key); next.push(matrix) }
      }
    }
    all = next
    if (all.length > SYMMETRY_COPY_LIMIT) {
      throw new RangeError(`symmetry: these rulers make ${all.length} of every stroke; the most is ${SYMMETRY_COPY_LIMIT}`)
    }
  }
  const same = identity.join(',')
  return all.filter((matrix) => matrix.map((value) => Math.round(value * 1e4) / 1e4).join(',') !== same)
}

/** Where a point lands under one of symmetryTransforms(). */
export function symmetryPoint(matrix, x, y) {
  return [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]]
}

/** Whether a transform keeps upright things upright (a flip or a half turn at most). */
export function symmetryKeepsAxes(matrix) {
  return Math.abs(matrix[1]) < 1e-6 && Math.abs(matrix[2]) < 1e-6
}
