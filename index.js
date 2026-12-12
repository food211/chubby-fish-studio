/**
 * Host half of the 肥鱼画室 bundle.
 *
 * The painting canvas lives in the browser half. This half keeps the latest
 * snapshot each session pushed, hands it to the model as an image, and sends
 * the agent's strokes back to the open panel over a Server-Sent Events stream.
 *
 * Wire surface (same origin as the GUI, loopback only):
 *   POST /mpx/canvas/push    { sessionId, png: dataURL, meta, project: layer manifest }
 *   POST /mpx/canvas/layer   PNG bytes -> { hash }   (GET ?hash= reads one back)
 *   GET  /mpx/canvas/stream?sessionId=...   -> `ops` events
 *   POST /mpx/canvas/render  { sessionId, id, png }   <- a glance or a zoom
 */

const PUSH_PATH = '/mpx/canvas/push'
const STREAM_PATH = '/mpx/canvas/stream'
const NUDGE_PATH = '/mpx/canvas/nudge'
const ASK_PATH = '/mpx/canvas/ask'
const SAMPLE_PATH = '/mpx/canvas/sample'
const DONE_PATH = '/mpx/canvas/done'
const RENDER_PATH = '/mpx/canvas/render'
const RECORD_PATH = '/mpx/canvas/record'
const SAVE_PATH = '/mpx/canvas/save'
const OPEN_PATH = '/mpx/canvas/open'
const PROJECTS_PATH = '/mpx/canvas/projects'
const SETTINGS_PATH = '/mpx/canvas/settings'
const LAST_PATH = '/mpx/canvas/last'
const LAYER_PATH = '/mpx/canvas/layer'
const DEBUG_PATH = '/mpx/canvas/debug'

/**
 * How far past 1 a fraction may slip before it stops looking like one.
 *
 * Every value inside 0-1 is unambiguously a fraction of the canvas, and a shape that runs
 * off the canvas (a hill down to 1.4, rain from -0.5) is still written in fractions: it is
 * cut at the edge, not read as pixels. Pixels on this canvas run to hundreds, and a shape
 * whose every coordinate is under 3 pixels is not a shape, so the band can be this wide
 * and still keep every real pixel coordinate on the pixel side.
 * @type {number}
 */
const RATIO_SLACK = 2
/** Whether one number could have been meant as a fraction of the canvas. */
const withinRatioBand = (value) => Number.isFinite(value) && Math.abs(value) <= 1 + RATIO_SLACK
/**
 * The most points one selection outline may hold, after its curves are sampled and its
 * edge is wobbled. The browser rasterises the outline, so this only keeps the stored
 * canvas state small; a whole-canvas outline with a busy curved edge stays far below it.
 * @type {number}
 */
const MASK_POINT_LIMIT = 4096
/**
 * About how long the panel spends on one stroke: it paints each one across animation
 * frames, as a hand would, so the wet passes accumulate, then pauses before the next.
 * @type {number}
 */
const STROKE_PAINT_MS = 500
/**
 * A tool reply with the pictures that actually came back. A picture that is missing is
 * left out as a key: the host refuses a reply holding an undefined value, and the model
 * would then lose the text that says what was painted.
 */
const pictured = (text, images) => {
  const kept = images.filter(Boolean)
  return kept.length ? { text, image: kept[0], images: kept } : { text }
}

/** Clamp, but leave NaN alone so the caller's own validation can still see it. */
const clampIntoRange = (value, low, high) => (Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : value)

import { createHash, randomUUID } from 'node:crypto'
import { polygonFill } from './polygon-fill.js'
import { applyTaper, ellipseFill, ellipsePath, smoothPoints, wobble } from './stroke-shapes.js'
import { SCRIPT_STROKE_LIMIT, SCRIPT_VIEW_LIMIT, StrokeScriptError, readView, runStrokeScript } from './stroke-script.js'
import { closedOutline, parsePath } from './outline-path.js'
import { clipPath, clipPolygon } from './canvas-clip.js'
import { LAYER_LIMIT, createLayerStore, isLayerHash, manifestProblem, namesIn, pictureType } from './layer-store.js'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROJECT_FILE_SUFFIX, pngDataUrl, projectThumbnail, thumbnailInHead } from './project-file.js'

// Retention for the on-disk snapshots. One file per session, overwritten in place, so
// a painting never grows; only the number of sessions can grow, and that is capped.
const MAX_STATE_FILES = 16
const MAX_STATE_AGE_MS = 30 * 24 * 60 * 60 * 1000
/** At most this often the layer folder is swept for pictures no session names any more. */
const LAYER_SWEEP_INTERVAL_MS = 30 * 1000
const MAX_MEMORY_SNAPSHOTS = 24
/** How long a glance or a zoom waits for the panel to paint one out. */
const RENDER_TIMEOUT_MS = 6000
/** How long a stop waits for the panel to flush the encoder and upload the clip. */
const RECORD_TIMEOUT_MS = 45000
/** A recording upload is base64 inside JSON, so it needs more room than a snapshot. */
const RECORD_BODY_BYTES = 96 * 1024 * 1024
/** Pushes arriving this soon after the agent's own strokes are its own wet paint settling. */
const OWN_DRAW_GRACE_MS = 2500
/**
 * The shared painting memory: a small directory of Markdown notes.
 *
 * One file per topic, so a session loads the index (cheap) and then only the note it
 * needs. Every session reads and writes the same directory, which is how one
 * conversation's hard-won lesson reaches the next one.
 */
const NOTE_MAX_CHARS = 2400
const NOTES_MAX_TOTAL = 12000
/** A note with less room than this is flagged in the index: about two more lines. */
const NOTE_NEARLY_FULL = 300
const NOTE_SEEDS = {
  'brushes.md': [
    '# 笔刷与参数',
    '',
    '- 可以按想要的笔迹选笔：氛围 → `watercolor`（浓度 100 / 湿度 100）；清晰造型 → `circle`、`soft`；线稿 → `flat` 小 size + `spacing` 1 + 浓度 75~90（像铅笔）；纹理 → `splatter`、`dry`。',
    '- `watercolor` 是氛围笔：浓度和湿度都设为 100 时适合铺湿润的色层，湿度降到 20 左右会出现干涩斑驳的边缘。',
    '- `dry` 是"同样纹理但不带水彩效果"的干笔；`splatter` 做喷溅纹理。',
    '- 只有 `circle`/`flat`/`soft` 是实色不透明；水彩白压深永远是灰的。',
    '- 宽度：一条线约 1.5~2×size（水彩 ≈1.9×、`circle` ≈1.8×、喷溅 ≈1.7×、`soft` ≈1.6×、干笔 ≈1.5×），`flat` 窄边约 1×size。',
    '- 拿不准笔迹时，可以用 `canvas_brushes` 看实际样张。涂抹笔像手指推颜料，适合局部混色，也能沿笔路拉出纹理。',
    '- `wetness` 只管边缘扩散多远，不管深浅；要深靠浓度和叠笔。',
  ].join('\n'),
  'composition.md': [
    '# 构图与步骤',
    '',
    '- 可以先看走势和大色块，再按需要补轮廓、细节和高光。',
    '- 重画一遍通常比在旧稿上补丁更快：叠多了会发糊。',
    '- 画 Q 版时，可以试试让头部约占人物高度的一半，再根据角色调整。',
  ].join('\n'),
  'mistakes.md': [
    '# 踩过的坑',
    '',
    '- 用皮肤色盖回眼线会把眼睛上缘切平，看着眯眼——宁可从整只眼睛重画。',
    '- 白色颜料能盖住深色，修外轮廓的鼓包可行，但会留下比纸略冷的白。',
  ].join('\n'),
}

/**
 * Resolve the harness data root.
 *
 * The desktop launcher hands this process neither `DSH_HOME` nor `DSH_PROFILE_DIR`, so
 * the working directory is the only reliable clue: it is the profile directory, which
 * always sits at `$DSH_HOME/profiles/<name>`.
 * @returns {string} absolute data root.
 */
function resolveHarnessHome() {
  const candidates = [
    (process.env.DSH_PROFILE_DIR || '').trim(),
    process.cwd(),
    (process.env.DSH_HOME || '').trim(),
  ]
  for (const candidate of candidates) {
    const match = /^(.*)[\\/]profiles[\\/][^\\/]+$/i.exec(candidate)
    if (match && match[1]) return match[1]
  }
  const home = (process.env.DSH_HOME || '').trim()
  if (home && !/[\\/]profiles([\\/]|$)/i.test(home)) return home
  return process.cwd()
}

// The panel's own snapshot lives in the browser's localStorage, which is keyed by
// origin — and this host picks a new port on every launch. Keeping a copy under the
// harness home makes the painting survive a restart and reachable before the panel
// pushes again.
const HARNESS_HOME = resolveHarnessHome()
const STATE_DIR = join(HARNESS_HOME, 'canvas-state')
/** Layer pictures and composites, named by content hash and shared by every session (layer-store.js). */
const PICTURE_DIR = join(STATE_DIR, 'pictures')
const NOTES_DIR = join(HARNESS_HOME, 'canvas-notes')
/** Recorded drawing clips land here, one webm per recording. */
const RECORD_DIR = join(HARNESS_HOME, 'canvas-recordings')
/** Where saved projects go until the user picks a folder of their own. */
const PROJECT_DIR = join(HARNESS_HOME, 'canvas-projects')
/** The most projects one folder listing names; the newest are the ones kept. */
const PROJECT_LIST_LIMIT = 200
/** Panel preferences survive a restart here: the web origin (and its localStorage) does not. */
const SETTINGS_FILE = join(HARNESS_HOME, 'canvas-settings.json')
/** Earlier builds wrote inside the profile; read from there once so nothing is lost. */
const LEGACY_STATE_DIR = process.env.DSH_PROFILE_DIR
  ? join(process.env.DSH_PROFILE_DIR.trim(), 'canvas-state')
  : undefined

/**
 * One filesystem-safe file name for a session.
 * @param {string} sessionId - session identity.
 * @returns {string} file name.
 */
function stateFileName(sessionId) {
  return `${String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')}.json`
}
const MAX_BODY_BYTES = 16 * 1024 * 1024
/** One layer picture: twice the canvas width of lossless RGBA, which noise barely compresses. */
const LAYER_BODY_BYTES = 32 * 1024 * 1024
const SNAPSHOT_TTL_MS = 30 * 60 * 1000

/** Loader identity for this plugin row. */
export const name = 'chubby-fish-studio'

/** The HTTP carrier hosts the canvas bridge; the rest is injected optionally. */
export const inject = ['webServer']

const NEW_CANVAS_HINT = 'New canvas: only when the user requests a fresh canvas, call canvas_draw with {"action":"new"}, review the warning, then repeat with {"action":"new","confirm":true}. This replaces all layers (undoable). "clear" empties one layer.'

const CANVAS_PROMPT = [
  'The user has a pigment-mixing painting canvas: the 肥鱼画室 panel in the right sidebar. You can see it and paint on it through the same pigment pipeline the user paints with.',
  NEW_CANVAS_HINT,
  'Three looks, by price: `canvas_glance` (the whole canvas as a thumbnail), `canvas_zoom` (one area enlarged), `canvas_look` (full size, when colour or an exact edge matters, or before advising on the painting). `canvas_state` gives facts without a picture and is not a look.',
  'You cannot paint blind: painting is refused until you have looked at the whole canvas this session, and again if it changed since that look (the user painted, undid, cleared, or the panel reloaded). After a refusal, look (a glance is enough), then paint; never retry it unchanged. Your own strokes need no new look, and a paint call already replies with a glance of the result, so never call `canvas_glance` right after one.',
  '`canvas_draw` takes strokes as path strings, about eight a call. `canvas_script` takes a short script, up to 60 strokes, and is the only way to paint circles, ellipses, arcs and polygons; one script can also change or add layers, set a selection, erase and choose its pictures. To change one part of what you painted (a mouth, one eye), erase that part and repaint it; undo takes back a whole call.',
  'With more than one layer every paint call names its `layer` (an id; visible and unlocked). Give a part its own layer only if it may change alone, never one per stroke; `canvas_layers` (the "layers" group of `canvas_tools`) edits them.',
  'Two things catch people out. A line comes out about 1.5-2x its size wide (flat about 1x). And `strength` is not transparency: every brush but watercolor both lays colour and pushes the paint already there, and below about 50 it only pushes, so a colour laid over another takes 90-100.',
  '**Before a new painting, load the `canvas-studio` skill** (the `skill` tool): this studio\'s manual, with the working rhythm, the craft, every stroke field, selection, recording, the known traps and the shared painting memory. A single touch-up stroke does not need it.',
  'When the user asks for help with painting, look first, name one concrete problem, and demonstrate with one short stroke instead of a long description.',
  'The panel may start a turn when it decides the painting changed enough: treat that as an invitation to glance and say one useful sentence, not to re-describe the canvas; look closer only when the thumbnail cannot answer the question.',
  'If a canvas tool reports that no canvas is open, say so and suggest opening the 肥鱼画室 panel rather than guessing what is on it.',
].join(' ')

const CARD_TEXT = {
  noSession: 'No agent session is attached to this call, so there is no canvas to read.',
  notOpen: 'No canvas is open for this session. Ask the user to open the 肥鱼画室 panel from the 画室 entry at the foot of the left sidebar, then try again.',
  noAttachments: 'This deployment has no attachment store, so the canvas image cannot be handed to the model. The canvas state is still available through canvas_state.',
}

/**
 * The optional canvas tools, by group.
 *
 * DSH re-sends every visible tool schema on every request, so these four — which are read
 * once per painting and never again — are registered with a `when` condition instead: their
 * schemas and their execution stay out of the step until the model asks for the group
 * through canvas_tools. Looking and painting are always available.
 */
const LAZY_TOOL_GROUPS = {
  layers: 'canvas_layers',
  brushes: 'canvas_brushes',
  notes: 'canvas_notes',
  sample: 'canvas_sample',
}

/** What canvas_layers can do: the same edits as the panel's layer buttons. */
const LAYER_ACTIONS = ['select', 'add', 'duplicate', 'delete', 'move', 'rename', 'opacity', 'visible', 'locked', 'mix']
const LAYER_EDITS_PER_CALL = 16

/**
 * Why the panel refused a layer edit, in words.
 * @param {string} reason - the panel's reason code.
 * @param {{ items?: unknown[], limit?: number }} state - the layer state after the edits.
 */
function layerRefusal(reason, state) {
  switch (reason) {
    case 'limit': return `the canvas holds the most layers it can (${state.items?.length ?? '?'} of ${state.limit ?? '?'}); delete one first`
    case 'last-layer': return 'the last layer cannot be deleted'
    case 'locked': return 'a layer it would change is locked; unlock it first'
    case 'no-layer': return 'there is no layer with that id'
    case 'unchanged': return 'it is already that way'
    case 'busy': return 'the canvas was busy (a stroke, a resize or a load in progress); try again'
    case 'bad-position': return 'that position is outside the stack'
    default: return `refused (${reason})`
  }
}

/**
 * The layer stack in one line per layer, bottom first.
 * @param {{ items?: object[], active?: number, limit?: number }} state - layer state from the panel.
 */
function describeLayers(state) {
  const items = Array.isArray(state?.items) ? state.items : []
  const rows = items.map((layer) => {
    const flags = [layer.mix, `${Math.round((Number(layer.opacity) || 0) * 100)}%`]
    if (!layer.visible) flags.push('hidden')
    if (layer.locked) flags.push('locked')
    return `${layer.id === state.active ? '* ' : '  '}${layer.id} "${layer.name}" (${flags.join(', ')})`
  })
  return `Layers, bottom first, * = active (${items.length} of ${state?.limit ?? '?'}):\n${rows.join('\n')}`
}

/** The swatch sheet that ships with the bundle, resolved next to this module. */
const BRUSH_SHEET_URL = new URL('./docs/brushes.png', import.meta.url)

/**
 * Job first, brush second: which brush to reach for, the settings that make it work, and
 * the width each one paints (measured on the real engine, km, navy on paper). A model
 * that assumes every brush is opaque paints white over dark and gets grey.
 */
const BRUSH_GUIDE = [
  '| brushType | reach for it when | its settings | the mark |',
  '| --- | --- | --- | --- |',
  '| `circle` | a shape that has to read as itself | strength 100, low wetness | solid, opaque, crisp edge — full colour at any size |',
  '| `soft` | the same clean shape, with a soft edge | strength 100 | solid core, blurred rim |',
  '| `flat` | flat blocks; pencil line art | 100 for blocks; for a graphite line a small size with `spacing` 1 and strength 75-90 | solid with chiselled ends, or a fine graphite line |',
  '| `watercolor` | atmosphere: washes, mood, background, soft masses | **strength 100 + wetness 100** (its own panel default) | pale, bleeds, the edge pools and drifts |',
  '| `dry` | a dry brush 毛笔: split, forking bristles, deliberately rough — useful for broken texture | strength 100, low wetness | broken hairs with white gaps |',
  '| `splatter` | texture: spray, speckle, dust | strength 100 | dots, no solid core |',
  '| `smudge` (tool) | fingertip blending or a dragged texture | — | drags colour along the path |',
  '',
  'The drip run-off is its own switch, not a wetness value: `drip: "on" | "off" | "auto"` per stroke, and `dripAmount` 0-2 for how eagerly drops spawn and how many may run at once. It needs `watercolor` at wetness 50 or more; below that nothing spawns whatever the switch says. `dripAmount` changes density only — the distance a drop travels is set by the brush size and the wetness, so a longer run wants a bigger brush or wetter paint rather than a higher amount.',
  '',
  'Possible starting points include watercolor for atmosphere, circle for crisp shapes, soft for soft edges, and a small flat brush at spacing 1 and strength 75-90 for pencil-like marks. Smudge can blend neighbouring colours or pull an existing colour into streaks. Three things no setting changes: a watercolor white over dark stays grey however many passes it gets; circle/flat/soft cannot make a wash; and strength is not transparency: every brush but watercolor both lays its colour and pushes the paint behind it along the stroke, and below about 50 it is nearly all push (a pale blush at 50 over blue shows nothing and drags streaks), so a colour laid over another takes strength 90-100, and a see-through tint is a layer of its own with its opacity lowered. Width: circle/flat/soft paint about 1 x size, watercolor/dry/splatter about 2 x size.',
].join('\n')

/**
 * The canvas usage manual, as a skill the model loads when it paints.
 *
 * Every long page about this studio — the craft, the tools, the stroke fields, recording,
 * selection, the traps — lives in `skills/canvas-studio/`, and `SKILL.md` is the only
 * index. Nothing here repeats it: the system prompt carries the rules that must never be
 * missed, and points at the skill for everything else.
 */
const SKILL_NAME = 'canvas-studio'
const SKILL_DIR = dirname(fileURLToPath(new URL('./skills/canvas-studio/SKILL.md', import.meta.url)))

/**
 * Read the manual once, at plugin start.
 * @returns {string | undefined} the SKILL.md body, or undefined when the file is missing.
 */
function readStudioSkill() {
  try {
    return readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8')
  } catch {
    return undefined
  }
}

/**
 * Read a request body up to a fixed bound.
 * @param {import('node:http').IncomingMessage} req - incoming request.
 * @param {number} [limit] - byte cap; a recorded clip is far bigger than a snapshot.
 * @returns {Promise<Buffer>} the collected bytes.
 */
function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > limit) {
        reject(new Error('canvas snapshot exceeds the size limit'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/**
 * ffmpeg, if this host happens to have it.
 *
 * Bundling it would put tens of megabytes inside a 700 KB plugin, so it stays optional:
 * when it is on PATH a finished recording gets a duration index and an mp4 copy; when it
 * is absent the plain webm is still a valid, playable file.
 * @returns {Promise<boolean>} whether ffmpeg answered.
 */
let ffmpegProbe
function ffmpegAvailable() {
  if (!ffmpegProbe) {
    ffmpegProbe = new Promise((resolve) => {
      let settled = false
      const finish = (value) => { if (!settled) { settled = true; resolve(value) } }
      try {
        const child = spawn('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true })
        const timer = setTimeout(() => { try { child.kill() } catch { /* gone */ } finish(false) }, 4000)
        child.on('error', () => { clearTimeout(timer); finish(false) })
        child.on('exit', (code) => { clearTimeout(timer); finish(code === 0) })
      } catch {
        finish(false)
      }
    })
  }
  return ffmpegProbe
}

/**
 * Run one short ffmpeg pass over a recording.
 * @param {string[]} args - ffmpeg arguments.
 * @returns {Promise<boolean>} whether it exited cleanly inside the timeout.
 */
function runFfmpeg(args) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => { if (!settled) { settled = true; resolve(value) } }
    try {
      const child = spawn('ffmpeg', args, { stdio: 'ignore', windowsHide: true })
      const timer = setTimeout(() => { try { child.kill() } catch { /* gone */ } finish(false) }, 120000)
      child.on('error', () => { clearTimeout(timer); finish(false) })
      child.on('exit', (code) => { clearTimeout(timer); finish(code === 0) })
    } catch {
      finish(false)
    }
  })
}

const RECORD_FORMATS = ['webm', 'mp4', 'gif']

/**
 * The export formats a request names: a non-empty list drawn from RECORD_FORMATS.
 * @param {unknown} value - the panel's list.
 * @returns {string[]} the formats, in RECORD_FORMATS order.
 * @throws when the list is missing, empty or names a format this host cannot make — a
 *   clip silently saved in some other format is worse than a clear refusal.
 */
function recordingFormats(value) {
  if (!Array.isArray(value) || !value.length) throw new Error('recording formats must be a non-empty list')
  const unknown = value.filter((format) => !RECORD_FORMATS.includes(format))
  if (unknown.length) throw new Error(`unknown recording format: ${unknown.join(', ')}`)
  return RECORD_FORMATS.filter((format) => value.includes(format))
}

/**
 * Turn a raw recording into every format the panel asked for.
 *
 * The webm is the source; mp4 and gif are converted from it with ffmpeg on PATH. The webm
 * is dropped only when it was not asked for and every conversion worked — otherwise it is
 * the one copy of the clip. Without ffmpeg the webm is kept and `needsFfmpeg` says why.
 * @param {string} file - the webm just written.
 * @param {string[]} formats - from recordingFormats().
 * @returns {Promise<{ indexed: boolean, mp4: string | null, gif: string | null, needsFfmpeg: boolean, failed: string[] }>}
 */
async function exportRecording(file, formats) {
  const converted = formats.filter((format) => format !== 'webm')
  if (!await ffmpegAvailable()) {
    return { indexed: false, mp4: null, gif: null, needsFfmpeg: converted.length > 0, failed: [] }
  }
  // A stream copy fixes the missing duration index without touching a pixel.
  const temp = file.replace(/\.webm$/, '.indexed.webm')
  let indexed = false
  const copied = await runFfmpeg(['-v', 'error', '-y', '-i', file, '-c', 'copy', temp])
  if (copied) {
    try {
      await rename(temp, file)
      indexed = true
    } catch {
      try { await unlink(temp) } catch { /* gone */ }
    }
  } else {
    try { await unlink(temp) } catch { /* gone */ }
  }

  let mp4 = null
  if (formats.includes('mp4')) {
    const target = file.replace(/\.webm$/, '.mp4')
    const done = await runFfmpeg([
      '-v', 'error', '-y', '-i', file,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '20',
      '-movflags', '+faststart', target,
    ])
    if (done) mp4 = target
  }

  let gif = null
  if (formats.includes('gif')) {
    const target = file.replace(/\.webm$/, '.gif')
    // The recorder already cuts the still stretches out of the timeline, so there is
    // nothing to decimate here — mpdecimate would also eat the slow watercolour ramps,
    // whose frame-to-frame change sits under its threshold. Palette pass: one to build it,
    // one to dither through it, or the colours band.
    const done = await runFfmpeg([
      '-v', 'error', '-y', '-i', file,
      '-vf', 'fps=12,scale=680:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=3',
      '-loop', '0', target,
    ])
    if (done) gif = target
  }

  const failed = converted.filter((format) => !{ mp4, gif }[format])
  // A webm nobody asked for is clutter, but only once every asked-for copy exists.
  if (!formats.includes('webm') && !failed.length) { try { await unlink(file) } catch { /* gone */ } }
  return { indexed, mp4, gif, needsFfmpeg: false, failed }
}

/**
 * The folder clips are written to.
 *
 * The panel picks it, but only an absolute path is honoured and the folder is created on
 * demand: a typo or a folder that cannot be made falls back to the harness default rather
 * than swallowing a recording.
 * @param {unknown} wanted - the folder the panel asked for.
 * @returns {Promise<string>} an existing absolute folder.
 */
async function prepareRecordingDir(wanted) {
  return prepareFolder(wanted, RECORD_DIR)
}

/**
 * The folder to write into or read from: the one asked for, or the default when none is.
 * @param {unknown} wanted - an absolute folder path, or nothing for the default.
 * @param {string} fallback - the default folder.
 * @returns {Promise<string>} the folder, existing.
 */
async function prepareFolder(wanted, fallback) {
  const path = typeof wanted === 'string' ? wanted.trim() : ''
  if (path && isAbsolute(path)) {
    // The folder the user picked is where they will look. If it cannot be used, say so:
    // writing somewhere else instead would leave them searching for a file that "saved".
    try {
      await mkdir(path, { recursive: true })
    } catch (error) {
      throw new Error(`the folder ${path} cannot be used (${error?.code || error?.message || error})`)
    }
    return path
  }
  // A path that is not absolute would land wherever this process happens to be running.
  if (path) throw new Error(`the folder ${path} is not a full path`)
  await mkdir(fallback, { recursive: true })
  return fallback
}

/**
 * A project's file name, made safe to put in a folder.
 *
 * The name comes from a text box. It must stay a name: a slash, a drive letter or ".."
 * would write somewhere other than the folder the user is looking at.
 * @param {unknown} wanted - what was typed, with or without the ending.
 * @returns {string} the file name, ending in .cfs.
 */
function projectFileName(wanted) {
  let name = typeof wanted === 'string' ? wanted.trim() : ''
  if (name.toLowerCase().endsWith(PROJECT_FILE_SUFFIX)) name = name.slice(0, -PROJECT_FILE_SUFFIX.length).trim()
  if (!name) throw new Error('the project needs a name')
  if (name.length > 120) throw new Error('that name is too long')
  // eslint-disable-next-line no-control-regex
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(name) || name.startsWith('.') || name.endsWith('.')) {
    throw new Error('a name cannot hold < > : " / \\ | ? * or start or end with a dot')
  }
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)) throw new Error('that name is reserved by the system')
  return name + PROJECT_FILE_SUFFIX
}

/**
 * The thumbnail of one project file, reading only as much of the file as holds it.
 * @param {string} file - the project file.
 * @returns {Promise<string | null>} a PNG data: address, or null for a file of the older
 *   format, which has none.
 */
async function projectThumbnailOf(file) {
  const handle = await open(file, 'r')
  try {
    let wanted = 256 * 1024
    for (let round = 0; round < 3; round += 1) {
      const head = Buffer.alloc(wanted)
      const { bytesRead } = await handle.read(head, 0, wanted, 0)
      const found = thumbnailInHead(new Uint8Array(head.buffer, head.byteOffset, bytesRead))
      if (found === null) return null
      if (found.png) return pngDataUrl(found.png)
      // Asking for more than the file has means the file stops short.
      if (bytesRead < wanted || found.need > 16 * 1024 * 1024) break
      wanted = found.need
    }
    throw new Error('the file is cut short')
  } finally {
    await handle.close()
  }
}

/**
 * The projects in a folder, newest first.
 * @param {unknown} wantedDir - the panel's project folder.
 * @returns {Promise<{ dir: string, items: { name: string, modified: number, size: number }[], hidden: number }>}
 *   `hidden` counts older projects left out of a very long listing.
 */
async function listProjects(wantedDir) {
  const dir = await prepareFolder(wantedDir, PROJECT_DIR)
  const found = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(PROJECT_FILE_SUFFIX)) continue
    const info = await stat(join(dir, entry.name))
    found.push({ name: entry.name, modified: info.mtimeMs, size: info.size })
  }
  found.sort((a, b) => b.modified - a.modified)
  return { dir, items: found.slice(0, PROJECT_LIST_LIMIT), hidden: Math.max(0, found.length - PROJECT_LIST_LIMIT) }
}

/**
 * Write a project file into the project folder.
 * @param {unknown} wantedDir - the panel's project folder.
 * @param {unknown} wantedName - the name typed for it.
 * @param {Buffer} bytes - the packed project.
 * @param {boolean} overwrite - whether a file of that name may be replaced.
 * @param {(from: string, to: string) => Promise<void>} replace - moves a file over another, waiting
 *   out a reader that holds the old one open (the dialog reading thumbnails does).
 * @returns {Promise<{ dir: string, name: string, exists: boolean }>} `exists` is true when
 *   nothing was written because the name is taken.
 */
async function saveProject(wantedDir, wantedName, bytes, overwrite, replace) {
  // Refuse anything that would not open again, before it replaces a file that does.
  await projectThumbnail(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length))
  const name = projectFileName(wantedName)
  const dir = await prepareFolder(wantedDir, PROJECT_DIR)
  const file = join(dir, name)
  if (!overwrite) {
    const taken = await stat(file).then(() => true, (error) => { if (error?.code === 'ENOENT') return false; throw error })
    if (taken) return { dir, name, exists: true }
  }
  // Written beside it and moved over: a save that dies halfway leaves the old file whole.
  const partial = file + '.' + randomUUID().slice(0, 8) + '.part'
  try {
    await writeFile(partial, bytes)
    await replace(partial, file)
  } catch (error) {
    await unlink(partial).catch(() => {})
    throw error
  }
  return { dir, name, exists: false }
}

/**
 * A project file's name as the folder listing gave it: used as it is, so the file opened is
 * the one shown, and only if it names a project file in that folder.
 * @param {unknown} listed - the name from the listing.
 * @returns {string} the same name.
 */
function listedProjectName(listed) {
  if (typeof listed !== 'string' || !listed || listed !== basename(listed) || /[\\/:]/.test(listed) ||
      !listed.toLowerCase().endsWith(PROJECT_FILE_SUFFIX)) throw new Error('not a project file in this folder')
  return listed
}

/**
 * Read one project file from the project folder.
 * @param {unknown} wantedDir - the panel's project folder.
 * @param {unknown} wantedName - the file's name, as listed.
 * @returns {Promise<Buffer>} the file.
 */
async function readProject(wantedDir, wantedName) {
  const dir = await prepareFolder(wantedDir, PROJECT_DIR)
  return readFile(join(dir, listedProjectName(wantedName)))
}

/**
 * The folder to report when nothing needs creating.
 * @param {unknown} wanted - the folder the panel asked for.
 * @returns {string} an absolute folder path.
 */
function recordingDirName(wanted) {
  const path = typeof wanted === 'string' ? wanted.trim() : ''
  return path && isAbsolute(path) ? path : RECORD_DIR
}

/**
 * Write one finished recording into the recording folder and export it.
 *
 * Both the agent's `canvas_record` stop and the panel's own ● button land here, so the
 * folder and the export format the user picked in the settings apply to either.
 * @param {Buffer} bytes - the webm the panel uploaded.
 * @param {unknown} wantedDir - the panel's recording folder.
 * @param {unknown} wantedFormats - the panel's format list, see recordingFormats().
 * @param {unknown} strokes - the clip's stroke log as NDJSON text, when the panel kept one.
 * @returns {Promise<{ dir: string, files: string[], strokesFile: string | null, needsFfmpeg: boolean, indexed: boolean, failed: string[] }>}
 */
async function saveRecordingClip(bytes, wantedDir, wantedFormats, strokes) {
  const formats = recordingFormats(wantedFormats)
  const dir = await prepareRecordingDir(wantedDir)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const file = join(dir, `chubby-fish-${stamp}.webm`)
  await writeFile(file, bytes)
  // The stroke log is stamped with times on this clip's timeline, so it carries the clip's
  // name: whichever format the video ends up in, the two are found together.
  let strokesFile = null
  if (typeof strokes === 'string' && strokes.trim()) {
    strokesFile = join(dir, `chubby-fish-${stamp}.strokes.ndjson`)
    await writeFile(strokesFile, strokes, 'utf8')
  }
  const polished = await exportRecording(file, formats)
  // An export-only format deletes the webm once the conversion worked, so list what is
  // actually on disk instead of announcing a file the next step removed.
  const files = []
  for (const candidate of [file, polished.mp4, polished.gif]) {
    if (!candidate) continue
    try {
      await stat(candidate)
      files.push(candidate)
    } catch { /* converted away, or the export failed */ }
  }
  return { dir, files, strokesFile, needsFfmpeg: polished.needsFfmpeg, indexed: polished.indexed, failed: polished.failed }
}

/**
 * Show a folder in the desktop's file manager.
 *
 * This host composes a verified opener (Explorer, Finder, xdg-open) that rejects paths it
 * cannot map, so it is tried first; when it is missing or refuses, the platform command is
 * spawned directly. The spawn is detached because Explorer reports a non-zero exit even
 * when the window opened, and the panel must not sit waiting for a window.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {string} dir - existing absolute folder.
 * @returns {Promise<'host' | 'spawn'>} which opener took it.
 */
async function openFolder(ctx, dir) {
  const controller = ctx.get('sessionController')
  if (controller && typeof controller.openWorkspacePath === 'function') {
    try {
      await controller.openWorkspacePath({ path: dir }, AbortSignal.timeout(15000))
      return 'host'
    } catch { /* fall through to the platform command */ }
  }
  const command = process.platform === 'win32'
    ? 'explorer.exe'
    : process.platform === 'darwin' ? 'open' : 'xdg-open'
  try {
    const child = spawn(command, [dir], { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => { /* no desktop, or no such opener */ })
    child.unref()
  } catch { /* nothing else to try */ }
  return 'spawn'
}

/**
 * Answer one JSON response.
 * @param {import('node:http').ServerResponse} res - response to write.
 * @param {number} status - HTTP status.
 * @param {unknown} body - JSON-serializable payload.
 */
function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

/**
 * Parse a `data:<media>;base64,<payload>` snapshot URL.
 * @param {string} dataUrl - the snapshot URL.
 * @returns {{ mediaType: string, bytes: Buffer } | undefined} parsed snapshot.
 */
function parseDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return undefined
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl)
  if (!match) return undefined
  return { mediaType: match[1], bytes: Buffer.from(match[2], 'base64') }
}

/**
 * Register the canvas bridge and the model-facing surface.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 */
export function apply(ctx) {
  /** @type {Map<string, { png: string, meta: unknown, at: number }>} */
  const snapshots = new Map()
  /** @type {Map<string, Set<import('node:http').ServerResponse>>} */
  const listeners = new Map()
  /** @type {Map<string, (colors: unknown) => void>} */
  const pendingSamples = new Map()
  /** @type {Map<string, (receipt: { layerUnavailable: boolean, layers: object[] }) => void>} */
  const pendingDone = new Map()
  /** @type {Map<string, Promise<void>>} */
  const writeChains = new Map()
  const layerStore = createLayerStore(PICTURE_DIR, renameReplacing)
  /** @type {Map<string, (payload: { png?: string }) => void>} */
  const pendingRenders = new Map()
  /** @type {Map<string, (payload: unknown) => void>} */
  const pendingRecords = new Map()
  /**
   * The picture each session's agent last looked at whole, as a content hash.
   *
   * A draw compares this against the snapshot on the host: equal means the model is
   * painting the canvas it actually saw, unequal means someone else changed it since
   * (the user painted, undid, cleared, or the panel restored a different picture) and
   * the stroke would land blind.
   * @type {Map<string, string>}
   */
  const lastSeen = new Map()
  // A fresh canvas is asked for twice: the first `new` only warns and records the picture
  // it warned about here; `confirm` goes ahead only while that picture is still the one
  // on the panel, so the model always knows what it is about to wipe.
  const freshWarned = new Map()

  /**
   * When this agent last finished painting, per session.
   *
   * The panel pushes once more a few hundred milliseconds after a batch while the wet
   * paint settles; that push is our own work, so it refreshes the seen stamp instead of
   * locking the model out of its next batch.
   * @type {Map<string, number>}
   */
  const ownDrawAt = new Map()

  /**
   * Content hash of one snapshot, memoised on the entry.
   * @param {{ png?: string, stamp?: string } | undefined} entry - a snapshot entry.
   * @returns {string | undefined} the hash, or undefined for no entry.
   */
  function stampOf(entry) {
    if (!entry || typeof entry.png !== 'string') return undefined
    if (!entry.stamp) entry.stamp = createHash('sha1').update(entry.png)
      .update(JSON.stringify(entry.meta?.layers ?? null)).digest('hex')
    return entry.stamp
  }

  /**
   * The state a look actually needs, one line instead of the whole dump.
   *
   * A glance or a zoom is about where things are; re-sending brush, palette, colour list
   * and viewport on every one of them is paying for something the model read once. The
   * full state still comes with canvas_look and canvas_state.
   * @param {unknown} meta - the snapshot's meta from the panel.
   * @returns {string} compact JSON.
   */
  function compactState(meta) {
    const view = meta && typeof meta === 'object' ? meta : {}
    const brush = view.brush && typeof view.brush === 'object' ? view.brush : {}
    const colours = view.colors && typeof view.colors === 'object' ? view.colors : {}
    return JSON.stringify({
      canvas: view.canvas,
      brush: brush.type,
      size: brush.size,
      strength: view.concentration,
      wetness: view.wetness,
      fg: colours.foreground,
      history: view.history,
      layers: briefLayers(view.layers),
    })
  }

  /** The layers as a look needs them: the fixed limit and mode list stay in canvas_state. */
  function briefLayers(layers) {
    if (!layers || typeof layers !== 'object') return layers
    const { limit: _limit, modes: _modes, revision: _revision, ...rest } = layers
    return rest
  }

  /**
   * Refuse a draw that would land on a picture the model has not seen.
   *
   * The model may paint only the canvas it last looked at whole: never one it has not
   * looked at at all (a fresh session, or after the panel reloaded), and never one that
   * changed underneath it (the user painted, undone, cleared, or the panel restored a
   * different picture). The refusal is cheap and explicit, so the fix is obvious: look,
   * then draw.
   * @param {string} sessionId - target session.
   * @returns {string | undefined} refusal text, or undefined when painting is safe.
   */
  function drawGuardText(sessionId) {
    const entry = snapshots.get(sessionId)
    if (!entry) return CARD_TEXT.notOpen
    const seen = lastSeen.get(sessionId)
    if (!seen) {
      return 'Not painted: you have not looked at the whole canvas since it last changed, or not at all in this session. Call canvas_glance (a cheap thumbnail) or canvas_look first, then send the strokes again; canvas_zoom alone does not count, since it shows only a part.'
    }
    if (stampOf(entry) !== seen) {
      const seconds = Math.max(1, Math.round((Date.now() - (entry.at || Date.now())) / 1000))
      return `Not painted: the canvas changed since your last look — the picture on the host now is ${seconds}s old and is not the one you saw. Call canvas_glance or canvas_look again, then send the strokes again.`
    }
    return undefined
  }

  /**
   * Read the last snapshot this host saved for a session.
   * @param {string} sessionId - session identity.
   * @returns {Promise<{ png: string, meta: unknown, at: number } | undefined>} the entry.
   */
  async function readPersisted(sessionId) {
    const fileName = stateFileName(sessionId)
    for (const dir of [STATE_DIR, LEGACY_STATE_DIR]) {
      if (!dir) continue
      let data
      try {
        data = JSON.parse(await readFile(join(dir, fileName), 'utf8'))
      } catch {
        continue // no file here, try the next location
      }
      try {
        if (isLayerHash(data?.composite)) {
          const bytes = await layerStore.read(data.composite)
          const png = `data:${pictureType(bytes)};base64,` + bytes.toString('base64')
          return { png, meta: data.meta ?? null, project: data.project ?? null, at: Number(data.at) || 0 }
        }
        if (typeof data?.png === 'string') {
          // Written by 0.12 or earlier, every picture inline: move them into the layer store once.
          const entry = {
            png: data.png,
            meta: data.meta ?? null,
            project: data.project ? await layerStore.fromInlineProject(data.project) : null,
            at: Number(data.at) || 0,
          }
          await writeState(sessionId, entry)
          ctx.logger?.info?.(`canvas-state: moved ${fileName} to the layer store`)
          return entry
        }
        ctx.logger?.warn?.(`canvas-state: ${join(dir, fileName)} holds no painting`)
      } catch (error) {
        ctx.logger?.warn?.(`canvas-state: cannot read ${join(dir, fileName)}: ${String(error && error.message || error)}`)
      }
    }
    return undefined
  }

  /**
   * Keep the snapshot directory bounded: newest MAX_STATE_FILES, nothing older than
   * MAX_STATE_AGE_MS.
   */
  async function pruneStateFiles() {
    try {
      const names = await readdir(STATE_DIR)
      const files = []
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        const full = join(STATE_DIR, name)
        try {
          const info = await stat(full)
          files.push({ full, mtime: info.mtimeMs })
        } catch {
          // vanished; nothing to prune
        }
      }
      files.sort((left, right) => right.mtime - left.mtime)
      const now = Date.now()
      for (let index = 0; index < files.length; index += 1) {
        const tooMany = index >= MAX_STATE_FILES
        const tooOld = now - files[index].mtime > MAX_STATE_AGE_MS
        if (!tooMany && !tooOld) continue
        try { await unlink(files[index].full) } catch { /* already gone */ }
      }
    } catch {
      // no directory yet
    }
  }

  /**
   * Save one session's snapshot before answering the push that carried it, so the
   * panel learns a failed save from the reply. Writes of one session run one after
   * another; a write whose snapshot was already replaced is skipped, the newer
   * write behind it covers it.
   * @param {string} sessionId - session identity.
   * @param {object} entry - the snapshot just pushed.
   * @returns {Promise<void>} settles when it is on disk; rejects if it could not be written.
   */
  function persistSnapshot(sessionId, entry) {
    const write = (writeChains.get(sessionId) ?? Promise.resolve())
      .catch(() => {})
      .then(() => {
        const current = snapshots.get(sessionId)
        return current && current !== entry ? undefined : writeState(sessionId, entry)
      })
    writeChains.set(sessionId, write)
    write.finally(() => { if (writeChains.get(sessionId) === write) writeChains.delete(sessionId) }).catch(() => {})
    return write
  }

  /**
   * Write a session's state file: the composite goes into the layer store like any
   * layer picture, the file keeps its name next to the layer manifest.
   * @param {string} sessionId - session identity.
   * @param {{ png: string, meta: unknown, project: unknown, at: number }} entry - the snapshot.
   */
  async function writeState(sessionId, entry) {
    const parsed = parseDataUrl(entry.png)
    if (!parsed) throw new Error('the composite is not a picture')
    const composite = await layerStore.put(parsed.bytes)
    const target = join(STATE_DIR, stateFileName(sessionId))
    const temp = target + '.' + randomUUID() + '.tmp'
    try {
      await mkdir(STATE_DIR, { recursive: true })
      await writeFile(temp, JSON.stringify({ composite, meta: entry.meta ?? null, project: entry.project ?? null, at: entry.at }), 'utf8')
      await renameReplacing(temp, target)
    } finally {
      await unlink(temp).catch(() => {})
    }
    await pruneStateFiles()
    sweepLayers()
  }

  let lastSweep = 0
  let storeTurn = Promise.resolve()
  /**
   * Run one step that reads which pictures are named, alone: a sweep, or a push
   * checking its pictures and recording its manifest.
   * @template T
   * @param {() => Promise<T>} step - the step.
   * @returns {Promise<T>} its result.
   */
  function inStoreTurn(step) {
    const run = storeTurn.then(step, step)
    storeTurn = run.catch(() => {})
    return run
  }
  /**
   * Delete layer pictures no saved or in-memory session names, at most once per
   * LAYER_SWEEP_INTERVAL_MS. Runs in the background; a failure is logged.
   * @param {boolean} [force] - sweep now regardless of the interval.
   */
  function sweepLayers(force = false) {
    if (!force && Date.now() - lastSweep < LAYER_SWEEP_INTERVAL_MS) return
    lastSweep = Date.now()
    inStoreTurn(async () => {
      const named = new Set()
      for (const entry of snapshots.values()) for (const name of namesIn(entry.project)) named.add(name)
      let files = []
      try { files = (await readdir(STATE_DIR)).filter(name => name.endsWith('.json')) } catch { return }
      for (const file of files) {
        let data
        try {
          data = JSON.parse(await readFile(join(STATE_DIR, file), 'utf8'))
        } catch (error) {
          // A state file that cannot be read may still name pictures: keep everything.
          ctx.logger?.warn?.(`canvas-state: sweep skipped, cannot read ${file}: ${String(error && error.message || error)}`)
          return
        }
        if (isLayerHash(data?.composite)) named.add(data.composite)
        for (const name of namesIn(data?.project)) named.add(name)
      }
      const removed = await layerStore.collect(named)
      if (removed) ctx.logger?.info?.(`canvas-state: removed ${removed} layer pictures no session uses`)
    }).catch(error => ctx.logger?.warn?.(`canvas-state: layer sweep failed: ${String(error && error.message || error)}`))
  }

  /**
   * Rename over an existing file. Windows refuses (EPERM, EACCES, EBUSY) while
   * another process, a reader or a virus scanner, holds the target open; that
   * clears within moments, so a few short waits are tried before giving up.
   * @param {string} from - source path.
   * @param {string} to - destination path.
   */
  async function renameReplacing(from, to) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await rename(from, to)
      } catch (error) {
        const busy = ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)
        if (!busy || attempt >= 5) throw error
        ctx.logger?.debug?.(`canvas-state: ${error.code} replacing ${basename(to)}, retry ${attempt + 1}`)
        await new Promise(resolve => setTimeout(resolve, 25 * 2 ** attempt))
      }
    }
  }

  /**
   * Resolve the live agent of one session.
   *
   * Reads the registry instead of tracking `agent/created`: a session that started
   * before this plugin loaded still has to be reachable.
   * @param {string} sessionId - session identity.
   * @returns {unknown} the agent, or undefined.
   */
  function agentFor(sessionId) {
    const registry = ctx.get('agents')
    if (!registry || typeof registry.get !== 'function') return undefined
    try { return registry.get(sessionId) } catch { return undefined }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PUSH_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false, reason: 'method' }); return }
      let payload
      try {
        payload = JSON.parse((await readBody(req)).toString('utf8'))
      } catch (error) {
        json(res, 400, { ok: false, reason: 'bad-json', message: String(error && error.message || error) })
        return
      }
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
      const parsed = parseDataUrl(payload?.png)
      if (!sessionId || !parsed || !pictureType(parsed.bytes)) { json(res, 400, { ok: false, reason: 'bad-payload' }); return }
      const rawMeta = payload?.meta ?? null
      // The panel tags each push with whatever changed the canvas last. A push that only
      // carries the model's own strokes must not invalidate the look it just took, or the
      // guard would force a fresh glance between every batch of strokes it paints.
      const origin = rawMeta && typeof rawMeta === 'object' && rawMeta.origin === 'agent' ? 'agent' : 'user'
      const meta = rawMeta && typeof rawMeta === 'object' ? { ...rawMeta } : rawMeta
      if (meta && typeof meta === 'object') delete meta.origin
      const project = payload.project ?? null
      const problem = project === null ? undefined : manifestProblem(project, LAYER_LIMIT)
      if (problem) { json(res, 400, { ok: false, reason: 'bad-layer-project', problem }); return }
      // Each picture is uploaded before the push that names it; one missing was never
      // sent or has been swept, and the panel sends it again.
      // Checked and recorded in one store turn, so a sweep cannot delete a picture between.
      const entry = { png: payload.png, meta, project, at: Date.now() }
      const missing = await inStoreTurn(async () => {
        const absent = project === null ? [] : await layerStore.missing(project)
        if (!absent.length) snapshots.set(sessionId, entry)
        return absent
      })
      if (missing.length) { json(res, 409, { ok: false, reason: 'missing-layers', missing }); return }
      const paintedAt = ownDrawAt.get(sessionId) || 0
      if (lastSeen.has(sessionId) && (origin === 'agent' || Date.now() - paintedAt <= OWN_DRAW_GRACE_MS)) {
        lastSeen.set(sessionId, stampOf(entry))
      }
      // Bound the in-memory map too: one entry per session, oldest evicted first.
      if (snapshots.size > MAX_MEMORY_SNAPSHOTS) {
        const oldest = [...snapshots.entries()]
          .filter(([key]) => key !== sessionId)
          .sort((left, right) => (left[1].at || 0) - (right[1].at || 0))[0]
        if (oldest) snapshots.delete(oldest[0])
      }
      try {
        await persistSnapshot(sessionId, entry)
      } catch (error) {
        const message = String(error && error.message || error)
        ctx.logger?.warn?.(`canvas-state write failed: ${message}`)
        json(res, 500, { ok: false, reason: 'not-saved', message })
        return
      }
      json(res, 200, { ok: true })
    },
  }), 'mixbox-palette: snapshot push route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: STREAM_PATH,
    handler: (req, res) => {
      const url = new URL(req.url ?? STREAM_PATH, 'http://127.0.0.1')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })
      res.write(': connected\n\n')
      if (!sessionId) { res.end(); return }
      let set = listeners.get(sessionId)
      if (!set) { set = new Set(); listeners.set(sessionId, set) }
      set.add(res)
      const keepAlive = setInterval(() => { try { res.write(': ping\n\n') } catch { /* closed */ } }, 25000)
      const cleanup = () => {
        clearInterval(keepAlive)
        const current = listeners.get(sessionId)
        if (current) { current.delete(res); if (!current.size) listeners.delete(sessionId) }
      }
      req.on('close', cleanup)
      res.on('close', cleanup)
    },
  }), 'mixbox-palette: ops stream route')

  /**
   * Wake the agent of one session to look at the canvas.
   *
   * The panel decides when (its inbox threshold), this route only relays: the model is
   * asked to glance first and only look closer on its own judgement, so a live-mode nudge
   * costs a thumbnail instead of the full picture, and the look stays a normal tool call.
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: NUDGE_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false, reason: 'method' }); return }
      let payload
      try {
        payload = JSON.parse((await readBody(req)).toString('utf8'))
      } catch {
        json(res, 400, { ok: false, reason: 'bad-json' })
        return
      }
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
      const agent = sessionId ? agentFor(sessionId) : undefined
      if (!agent) { json(res, 200, { ok: false, reason: 'no-agent' }); return }
      const stats = payload?.stats && typeof payload.stats === 'object' ? payload.stats : {}
      const strokes = Number(stats.strokes) || 0
      const change = Number(stats.change) || 0
      const text = `画布有新内容：${strokes} 笔新笔触，画面变化约 ${change}%。`
        + ' 先用 canvas_glance 瞟一眼（缩略图，最省）；只有缩略图上真的看不清、又需要判断细节时，才自己决定 canvas_zoom 或 canvas_look，不要默认直接整张看图。'
        + ' 然后用一两句话点评：指出一个具体问题，或肯定一个具体做法。'
        + ' 不要复述你在这次对话里已经说过的内容；如果用户此刻不像是想要反馈，就只回一句最要紧的。'
      // `role` is not optional here: the request serializer reads it straight off
      // the message, so a role-less message reaches the provider as
      // `{"content":[...]}` and every later request fails with
      // `messages[N]: missing field role` (INVALID_REQUEST). The id keeps two
      // pending nudges from colliding as two messages without identity.
      const message = {
        role: 'user',
        id: globalThis.crypto.randomUUID(),
        content: [{ type: 'text', text }],
        source: { kind: 'mpx-canvas', form: 'notice' },
      }
      try {
        agent.followup(message)
      } catch (error) {
        try {
          agent.followup({ role: 'user', id: globalThis.crypto.randomUUID(), content: message.content, source: { kind: 'user' } })
        } catch (retryError) {
          json(res, 200, {
            ok: false,
            reason: 'followup-failed',
            message: String(retryError && retryError.message || retryError || error),
          })
          return
        }
      }
      json(res, 200, { ok: true })
    },
  }), 'mixbox-palette: canvas nudge route')

  /**
   * Answer one pixel probe the panel executed.
   *
   * `canvas_sample` sends a `sample` op down the event stream and waits here; only the
   * panel can read exact canvas pixels, the host snapshot is a lossy downscale.
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SAMPLE_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false, reason: 'method' }); return }
      let payload
      try {
        payload = JSON.parse((await readBody(req)).toString('utf8'))
      } catch {
        json(res, 400, { ok: false, reason: 'bad-json' })
        return
      }
      const id = typeof payload?.id === 'string' ? payload.id : ''
      const resolve = id ? pendingSamples.get(id) : undefined
      if (resolve) resolve(payload?.colors)
      json(res, 200, { ok: true, matched: Boolean(resolve) })
    },
  }), 'mixbox-palette: canvas sample route')

  /**
   * Answer one "strokes are painted" receipt.
   *
   * Strokes now paint across animation frames, so `canvas_draw` dispatches a
   * `flush-ack` op and waits here for the panel to report the finished picture.
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: DONE_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false, reason: 'method' }); return }
      let payload
      try {
        payload = JSON.parse((await readBody(req)).toString('utf8'))
      } catch {
        json(res, 400, { ok: false, reason: 'bad-json' })
        return
      }
      const id = typeof payload?.id === 'string' ? payload.id : ''
      const resolve = id ? pendingDone.get(id) : undefined
      if (resolve) resolve({ layerUnavailable: payload?.layerUnavailable === true, layers: Array.isArray(payload?.layers) ? payload.layers : [] })
      json(res, 200, { ok: true, matched: Boolean(resolve) })
    },
  }), 'mixbox-palette: canvas done route')

  /**
   * Answer one glance or zoom the panel painted out.
   *
   * The panel renders these on demand (shrunk whole canvas, or one enlarged crop) and
   * posts the picture back here; the waiting tool hands it to the model.
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: RENDER_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false, reason: 'method' }); return }
      let payload
      try {
        payload = JSON.parse((await readBody(req)).toString('utf8'))
      } catch {
        json(res, 400, { ok: false, reason: 'bad-json' })
        return
      }
      const id = typeof payload?.id === 'string' ? payload.id : ''
      const resolve = id ? pendingRenders.get(id) : undefined
      if (resolve) resolve({ png: payload?.png, region: payload?.region, empty: payload?.empty })
      json(res, 200, { ok: true, matched: Boolean(resolve) })
    },
  }), 'mixbox-palette: canvas render route')

  /**
   * Take a finished recording upload from the panel.
   *
   * The encoder runs in the browser, so the clip can only leave it as an upload; the
   * waiting `canvas_record` call turns these bytes into a file and hands the model a path.
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: RECORD_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false, reason: 'method' }); return }
      let payload
      try {
        payload = JSON.parse((await readBody(req, RECORD_BODY_BYTES)).toString('utf8'))
      } catch {
        json(res, 400, { ok: false, reason: 'bad-json' })
        return
      }
      const id = typeof payload?.id === 'string' ? payload.id : ''
      const resolve = id ? pendingRecords.get(id) : undefined
      if (resolve) resolve(payload)
      json(res, 200, { ok: true, matched: Boolean(resolve) })
    },
  }), 'mixbox-palette: canvas recording route')

  /**
   * Keep the panel's preferences across restarts.
   *
   * DSH web changes its port every launch, and localStorage is per origin, so a folder or
   * an export format kept only in the browser is gone the next time the app opens. The
   * panel writes the same object here on every apply and reads it back on mount.
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SETTINGS_PATH,
    handler: async (req, res) => {
      if (req.method === 'GET') {
        let settings = {}
        try {
          const parsed = JSON.parse(await readFile(SETTINGS_FILE, 'utf8'))
          settings = parsed && typeof parsed === 'object' ? parsed : {}
        } catch { /* first run, or a torn file: the defaults below are the answer */ }
        // The panel shows the real folder instead of describing it, so the dialog can also
        // offer to open it before a single clip exists.
        let dir = recordingDirName(settings.recordDir)
        try { dir = await prepareRecordingDir(settings.recordDir) } catch { /* report the name only */ }
        json(res, 200, { ok: true, settings, dir, defaultDir: RECORD_DIR })
        return
      }
      if (req.method !== 'POST') { json(res, 405, { ok: false, reason: 'method' }); return }
      let payload
      try {
        payload = JSON.parse((await readBody(req)).toString('utf8'))
      } catch {
        json(res, 400, { ok: false, reason: 'bad-json' })
        return
      }
      const settings = payload?.settings && typeof payload.settings === 'object' ? payload.settings : {}
      try {
        await mkdir(HARNESS_HOME, { recursive: true })
        await writeFile(SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8')
        json(res, 200, { ok: true })
      } catch (error) {
        json(res, 500, { ok: false, reason: String(error && error.message || error) })
      }
    },
  }), 'mixbox-palette: canvas settings route')

  /**
   * Save the clip the panel recorded with its own ● button.
   *
   * The encoder runs in the browser, so the bytes can only reach the disk as an upload.
   * Sending them here — instead of a browser download — means the recording folder and the
   * export format the user picked apply to their own recordings too, not only the agent's,
   * and the same folder button reaches them afterwards.
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SAVE_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false, reason: 'method' }); return }
      let payload
      try {
        payload = JSON.parse((await readBody(req, RECORD_BODY_BYTES)).toString('utf8'))
      } catch {
        json(res, 400, { ok: false, reason: 'bad-json' })
        return
      }
      const base64 = typeof payload?.data === 'string' ? payload.data : ''
      const bytes = base64 ? Buffer.from(base64, 'base64') : Buffer.alloc(0)
      if (!bytes.length) { json(res, 400, { ok: false, reason: 'empty-recording' }); return }
      try {
        const clip = await saveRecordingClip(bytes, payload?.dir, payload?.formats, payload?.strokes)
        json(res, 200, {
          ok: true,
          dir: clip.dir,
          file: clip.files[0] ?? null,
          files: clip.files,
          strokesFile: clip.strokesFile,
          needsFfmpeg: clip.needsFfmpeg,
          failed: clip.failed,
          indexed: clip.indexed,
        })
      } catch (error) {
        json(res, 500, { ok: false, reason: String(error && error.message || error) })
      }
    },
  }), 'mixbox-palette: canvas clip save route')

  /**
   * The project folder: list it, read a thumbnail, save into it, open from it.
   *
   * The system's file dialog cannot draw a thumbnail for a format it does not know, so
   * the panel shows the folder itself, and only the host can read a folder.
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PROJECTS_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false, reason: 'method' }); return }
      // Only the panel's own JSON calls: a page elsewhere cannot send this type unasked.
      if (!String(req.headers['content-type'] || '').includes('application/json')) { json(res, 415, { ok: false, reason: 'content type' }); return }
      let body
      try {
        body = await readBody(req, RECORD_BODY_BYTES)
      } catch {
        json(res, 413, { ok: false, reason: `the project is larger than ${Math.round(RECORD_BODY_BYTES / 1048576)} MB` })
        return
      }
      let payload
      try {
        payload = JSON.parse(body.toString('utf8'))
      } catch {
        json(res, 400, { ok: false, reason: 'bad-json' })
        return
      }
      try {
        if (payload?.action === 'list') {
          json(res, 200, { ok: true, ...(await listProjects(payload.dir)) })
        } else if (payload?.action === 'thumbnail') {
          const dir = await prepareFolder(payload.dir, PROJECT_DIR)
          json(res, 200, { ok: true, thumbnail: await projectThumbnailOf(join(dir, listedProjectName(payload.name))) })
        } else if (payload?.action === 'save') {
          const bytes = typeof payload.data === 'string' ? Buffer.from(payload.data, 'base64') : Buffer.alloc(0)
          const saved = await saveProject(payload.dir, payload.name, bytes, payload.overwrite === true, renameReplacing)
          json(res, saved.exists ? 409 : 200, { ok: !saved.exists, ...(saved.exists ? { reason: 'exists' } : {}), dir: saved.dir, name: saved.name })
        } else if (payload?.action === 'read') {
          json(res, 200, { ok: true, data: (await readProject(payload.dir, payload.name)).toString('base64') })
        } else {
          json(res, 400, { ok: false, reason: 'unknown action' })
        }
      } catch (error) {
        json(res, 500, { ok: false, reason: String(error && error.message || error) })
      }
    },
  }), 'mixbox-palette: canvas projects route')

  /**
   * Show the recording folder in the user's file manager.
   *
   * The panel runs in the browser and can neither list nor open a local folder, so a click
   * on 打开文件夹 comes here: the folder is created if the very first clip has not landed
   * yet, then handed to the desktop.
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: OPEN_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false, reason: 'method' }); return }
      let payload = {}
      try {
        payload = JSON.parse((await readBody(req)).toString('utf8')) || {}
      } catch { /* no body: the default folder */ }
      try {
        const dir = await prepareRecordingDir(payload?.dir)
        const opened = await openFolder(ctx, dir)
        json(res, 200, { ok: true, dir, opened })
      } catch (error) {
        json(res, 500, { ok: false, reason: String(error && error.message || error) })
      }
    },
  }), 'mixbox-palette: canvas folder route')

  /**
   * Relay the user's own message about the painting, with the canvas attached.
   *   * The panel owns the text box; this route turns it into an ordinary user turn so the
   * picture arrives with the words instead of costing a separate `canvas_look` call.
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ASK_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false, reason: 'method' }); return }
      let payload
      try {
        payload = JSON.parse((await readBody(req)).toString('utf8'))
      } catch {
        json(res, 400, { ok: false, reason: 'bad-json' })
        return
      }
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
      const text = typeof payload?.text === 'string' ? payload.text.trim().slice(0, 4000) : ''
      if (!text) { json(res, 400, { ok: false, reason: 'empty-text' }); return }
      const agent = sessionId ? agentFor(sessionId) : undefined
      if (!agent) { json(res, 200, { ok: false, reason: 'no-agent' }); return }

      const content = [{ type: 'text', text }]
      let attached = false
      const entry = snapshots.get(sessionId)
      const attachments = ctx.get('attachments')
      const parsed = entry ? parseDataUrl(entry.png) : undefined
      if (parsed && attachments) {
        try {
          const ref = await attachments.saveImage({ data: parsed.bytes, mediaType: parsed.mediaType, name: 'canvas.webp' })
          content.push({ type: 'image', attachment: ref })
          attached = true
        } catch (error) {
          // A missing image must not swallow the user's message.
          ctx.logger?.warn?.(`canvas ask: attachment refused (${String(error && error.message || error)})`)
        }
      }
      try {
        agent.followup({
          role: 'user',
          id: globalThis.crypto.randomUUID(),
          content,
          source: { kind: 'user' },
        })
      } catch (error) {
        json(res, 200, {
          ok: false,
          reason: 'followup-failed',
          message: String(error && error.message || error),
        })
        return
      }
      json(res, 200, { ok: true, attached })
    },
  }), 'mixbox-palette: canvas ask route')

  /**
   * Layer pictures. POST stores PNG bytes and answers their name; GET reads one back.
   * A name is the hash of the bytes, so a picture under a name never changes.
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: LAYER_PATH,
    handler: async (req, res) => {
      if (req.method === 'POST') {
        let hash
        try {
          hash = await layerStore.put(await readBody(req, LAYER_BODY_BYTES), 'image/png')
        } catch (error) {
          const bad = error?.code === 'bad-picture'
          if (!bad) ctx.logger?.warn?.(`canvas-state: layer upload failed: ${String(error && error.message || error)}`)
          json(res, bad ? 400 : 500, { ok: false, reason: bad ? 'bad-picture' : 'not-saved', message: String(error && error.message || error) })
          return
        }
        json(res, 200, { ok: true, hash })
        return
      }
      if (req.method !== 'GET') { json(res, 405, { ok: false, reason: 'method' }); return }
      const hash = new URL(req.url ?? LAYER_PATH, 'http://127.0.0.1').searchParams.get('hash') ?? ''
      if (!isLayerHash(hash)) { json(res, 400, { ok: false, reason: 'bad-layer-hash' }); return }
      let bytes
      try { bytes = await layerStore.read(hash) } catch { json(res, 404, { ok: false, reason: 'missing-layer' }); return }
      res.writeHead(200, { 'content-type': pictureType(bytes) || 'application/octet-stream', 'content-length': bytes.length, 'cache-control': 'private, max-age=31536000, immutable' })
      res.end(bytes)
    },
  }), 'mixbox-palette: layer picture route')

  /**
   * Hand the panel the last snapshot this host knows, so a fresh origin (a new port
   * after a restart) can seed its canvas instead of starting empty.
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: LAST_PATH,
    handler: async (req, res) => {
      const url = new URL(req.url ?? LAST_PATH, 'http://127.0.0.1')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      if (!sessionId) { json(res, 400, { ok: false, reason: 'no-session' }); return }
      const entry = snapshots.get(sessionId) ?? await readPersisted(sessionId)
      if (!entry) { json(res, 200, { ok: false, reason: 'none' }); return }
      snapshots.set(sessionId, entry)
      json(res, 200, { ok: true, png: entry.png, meta: entry.meta ?? null, project: entry.project ?? null, at: entry.at })
    },
  }), 'mixbox-palette: last snapshot route')

  /**
   * Report where this host persists snapshots.
   *
   * Path resolution depends on launcher-provided environment variables, so the panel
   * (and a human) can read the resolved answer instead of guessing.
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: DEBUG_PATH,
    handler: async (req, res) => {
      json(res, 200, {
        ok: true,
        home: HARNESS_HOME,
        stateDir: STATE_DIR,
        legacyStateDir: LEGACY_STATE_DIR ?? null,
        env: {
          DSH_HOME: process.env.DSH_HOME ?? null,
          DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR ?? null,
        },
        cwd: process.cwd(),
        sessions: [...snapshots.keys()],
        maxFiles: MAX_STATE_FILES,
        pictureDir: PICTURE_DIR,
      })
    },
  }), 'mixbox-palette: state debug route')

  /**
   * Send operations to the panel of one session and wait for its receipt.
   * @param {string} sessionId - target session.
   * @param {unknown[]} ops - operations to apply.
   * @returns {Promise<{ layerUnavailable: boolean, layers: object[] } | false | null>} the
   *   receipt once the canvas shows the result; false if none came in time; null if no panel is open.
   */
  async function dispatchAndWait(sessionId, ops, waitMs = 20000) {
    const id = `draw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const finished = new Promise((resolve) => {
      // Generous wait: strokes paint one at a time with a pause between them, so a
      // full batch legitimately takes seconds. A client without the ack still gives
      // up early rather than stalling the tool.
      const timer = setTimeout(() => { pendingDone.delete(id); resolve(false) }, waitMs)
      pendingDone.set(id, (result) => { clearTimeout(timer); pendingDone.delete(id); resolve(result) })
    })
    if (!dispatch(sessionId, [...ops, { type: 'flush-ack', id }])) {
      pendingDone.delete(id)
      return null
    }
    return finished
  }

  function dispatch(sessionId, ops) {
    const set = listeners.get(sessionId)
    if (!set || set.size === 0) return false
    const frame = `event: ops\ndata: ${JSON.stringify({ ops })}\n\n`
    let delivered = false
    for (const res of set) {
      try { res.write(frame); delivered = true } catch { /* closed */ }
    }
    return delivered
  }

  /**
   * Ask the open panel to paint a picture out right now.
   *
   * Only the panel can render: a glance is the whole canvas shrunk, a zoom is one crop
   * enlarged. The host's stored snapshot is always the same size, so it can serve
   * neither.
   * @param {string} sessionId - target session.
   * @param {{ maxWidth?: number, crop?: { x: number, y: number, width: number, height: number } }} spec - what to render.
   * @returns {Promise<{ png: string } | undefined>} the rendered data URL, or undefined.
   */
  async function renderFromPanel(sessionId, spec) {
    const id = `render-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const waiting = new Promise((resolve) => {
      const timer = setTimeout(() => { pendingRenders.delete(id); resolve(undefined) }, RENDER_TIMEOUT_MS)
      pendingRenders.set(id, (payload) => { clearTimeout(timer); pendingRenders.delete(id); resolve(payload) })
    })
    if (!dispatch(sessionId, [{ type: 'render', id, ...spec }])) {
      pendingRenders.delete(id)
      return undefined
    }
    const payload = await waiting
    if (spec.scope === 'content' && payload?.empty === true) return payload
    if (!payload || typeof payload.png !== 'string' || !parseDataUrl(payload.png)) return undefined
    return payload
  }

  /**
   * Resolve the snapshot of the calling agent's session, falling back to the copy on disk.
   * @param {{ agent?: { session?: { id?: string } } }} exec - tool execution context.
   * @returns {Promise<{ sessionId: string, entry: { png: string, meta: unknown, at: number }, stale: boolean } | undefined>} the snapshot.
   */
  async function snapshotFor(exec) {
    const sessionId = exec?.agent?.session?.id
    if (!sessionId) return undefined
    let entry = snapshots.get(sessionId)
    if (!entry) {
      entry = await readPersisted(sessionId)
      if (entry) snapshots.set(sessionId, entry)
    }
    if (!entry) return undefined
    return { sessionId, entry, stale: Date.now() - entry.at > 120000 }
  }

  /**
   * Which optional tool groups this session has loaded.
   *
   * Kept per session in memory: a fresh conversation pays for the guide and the brush sheet
   * again only if it needs them, which is the point.
   * @type {Map<string, Set<string>>}
   */
  const loadedToolGroups = new Map()
  /**
   * @param {unknown} agent - the calling agent from a tool execution or a step condition.
   * @returns {string} its session id, or ''.
   */
  const toolSessionKey = (agent) => {
    try {
      return String((agent && typeof agent === 'object' ? agent.session?.id : '') || '')
    } catch {
      return ''
    }
  }
  /**
   * @param {unknown} agent - the calling agent.
   * @param {string} group - one of LAZY_TOOL_GROUPS.
   * @returns {boolean} whether the group's tool is visible to this agent.
   */
  const toolGroupLoaded = (agent, group) => {
    const key = toolSessionKey(agent)
    return Boolean(key) && Boolean(loadedToolGroups.get(key)?.has(group))
  }
  /**
   * @param {unknown} agent - the calling agent.
   * @param {string} group - one of LAZY_TOOL_GROUPS.
   * @returns {boolean} whether the load was recorded.
   */
  const loadToolGroup = (agent, group) => {
    const key = toolSessionKey(agent)
    if (!key) return false
    let set = loadedToolGroups.get(key)
    if (!set) {
      set = new Set()
      loadedToolGroups.set(key, set)
    }
    set.add(group)
    return true
  }
  /**
   * A `when` condition for one lazy group. A throwing condition fails step preparation, so
   * this keeps every path total and returns false when anything is missing.
   * @param {string} group - one of LAZY_TOOL_GROUPS.
   * @returns {(context: { agent?: unknown }) => boolean} the condition.
   */
  const whenToolGroupLoaded = (group) => (context) => {
    try {
      return toolGroupLoaded(context?.agent, group)
    } catch {
      return false
    }
  }

  ctx.inject(['tools'], (scope) => {
    scope.tools.register({
      name: 'canvas_tools',
      description: 'Load the optional canvas tools when you need them: "layers" (the layer stack), "brushes" (labelled swatch sheet and one line per brush), "notes" (the shared painting memory), "sample" (exact pixel colours). A loaded tool is available from your next step, so load it the moment you need it. Looking and painting need no loading.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['load'],
        properties: {
          load: {
            type: 'string',
            enum: Object.keys(LAZY_TOOL_GROUPS),
            description: 'Which group of optional tools to load.',
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) { return [{ type: 'text', text: value.text }] },
      },
      async execute(args, exec) {
        const group = typeof args?.load === 'string' ? args.load : ''
        const toolName = LAZY_TOOL_GROUPS[group]
        if (!toolName) {
          return { text: `Load which group? ${Object.keys(LAZY_TOOL_GROUPS).map((key) => `"${key}"`).join(', ')}.` }
        }
        if (!loadToolGroup(exec?.agent, group)) return { text: CARD_TEXT.noSession }
        return { text: `${toolName} is loaded; call it from your next step.` }
      },
    })
    scope.tools.register({
      name: 'canvas_look',
      description: 'See the whole canvas at full size (picture, pixel size, brush, palette, colours). The most expensive look: a glance or a zoom is cheaper. Use it when the user refers to what they painted, and before advising on the painting.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          const blocks = [{ type: 'text', text: value.text }]
          if (value.image) blocks.push({ type: 'image', attachment: value.image })
          return blocks
        },
      },
      async execute(_args, exec) {
        const found = await snapshotFor(exec)
        if (!found) {
          const sessionId = exec?.agent?.session?.id
          return { text: sessionId ? CARD_TEXT.notOpen : CARD_TEXT.noSession }
        }
        const { entry } = found
        const parsed = parseDataUrl(entry.png)
        if (!parsed) return { text: 'The canvas snapshot on the host is unreadable; ask the user to redraw one stroke or reopen the panel.' }
        const meta = (entry.meta && typeof entry.meta === 'object') ? entry.meta : {}
        const canvas = meta.canvas && typeof meta.canvas === 'object' ? meta.canvas : {}
        const width = Number(canvas.width) || 0
        const height = Number(canvas.height) || 0
        const attachments = scope.get('attachments')
        if (!attachments) {
          return {
            text: `${CARD_TEXT.noAttachments}\n\nCanvas: ${width}x${height}px. State: ${JSON.stringify(meta)}`,
          }
        }
        const ref = await attachments.saveImage({ data: parsed.bytes, mediaType: parsed.mediaType, name: 'canvas.webp' })
        const scaledX = width && ref.width ? width / ref.width : 1
        const scaledY = height && ref.height ? height / ref.height : 1
        const lines = [
          '<path>canvas</path>',
          `<canvas>${width}x${height} px</canvas>`,
          `<image>${ref.width}x${ref.height} px</image>`,
        ]
        if (found.stale) {
          lines.push(`<snapshot>saved ${new Date(found.entry.at).toISOString()}; the panel may be closed, so this is the last picture this host has</snapshot>`)
        }
        if (ref.width !== width || ref.height !== height) {
          lines.push(`<scale>x ${scaledX.toFixed(3)}, y ${scaledY.toFixed(3)} (multiply coordinates measured on the picture by these to get canvas coordinates)</scale>`)
        }
        lines.push(`<state>${JSON.stringify(meta)}</state>`)
        lines.push('Canvas coordinates span the full canvas: x from 0 to the canvas width, y from 0 to the canvas height, origin at the top-left.')
        lastSeen.set(found.sessionId, stampOf(entry))
        return { text: lines.join('\n'), image: ref }
      },
    })

    /**
     * Hand one rendered picture to the model.
     * @param {{ png: string }} rendered - what the panel painted out.
     * @returns {Promise<{ width: number, height: number } | undefined>} the stored image.
     */
    async function storeRender(rendered) {
      const parsed = parseDataUrl(rendered?.png)
      const attachments = scope.get('attachments')
      if (!parsed || !attachments) return undefined
      return attachments.saveImage({ data: parsed.bytes, mediaType: parsed.mediaType, name: 'canvas.webp' })
    }

    /**
     * Take a whole-canvas thumbnail and record it as the model's look.
     * @param {string} sessionId - target session.
     * @param {{ maxWidth?: number, scope?: string }} args - thumbnail size and crop.
     * @returns {Promise<{ text: string, image?: object }>} the look, or why there is none.
     */
    async function glanceReply(sessionId, args) {
      const maxWidth = Math.max(160, Math.min(640, Math.round(Number(args?.maxWidth) || 360)))
      const rendered = await renderFromPanel(sessionId, { maxWidth, scope: args?.scope })
      if (!rendered) {
        return { text: 'The panel did not paint a thumbnail back (it is closed, or still painting). Call canvas_look for the picture the host already holds, or ask the user to keep the 肥鱼画室 panel open.' }
      }
      const region = args?.scope === 'content' ? rendered.region : undefined
      // A blank canvas is a picture too: having seen it, the model may paint on it.
      if (rendered.empty) {
        lastSeen.set(sessionId, stampOf(snapshots.get(sessionId)))
        return { text: 'The canvas is blank; no image returned.' }
      }
      const ref = await storeRender(rendered)
      if (!ref) return { text: CARD_TEXT.noAttachments }
      const entry = snapshots.get(sessionId)
      if (!region) lastSeen.set(sessionId, stampOf(entry))
      const meta = entry?.meta && typeof entry.meta === 'object' ? entry.meta : {}
      const canvas = meta.canvas && typeof meta.canvas === 'object' ? meta.canvas : {}
      const width = Number(canvas.width) || 0
      const height = Number(canvas.height) || 0
      const lines = [
        '<path>canvas</path>',
        `<canvas>${width}x${height} px</canvas>`,
        `<glance>thumbnail ${ref.width}x${ref.height} px: placement and big shapes are reliable, a fine edge or an exact colour is not; call canvas_zoom on the region that matters</glance>`,
        `<state>${compactState(meta)}</state>`,
      ]
      const { from, to } = region || { from: [0, 0], to: [1, 1] }
      lines.push(`<region>from ${JSON.stringify(from)} to ${JSON.stringify(to)} (ratios on the original canvas)</region>`)
      if (!region && width && ref.width) {
        lines.splice(2, 0, `<scale>x ${(width / ref.width).toFixed(3)}, y ${(height / ref.height).toFixed(3)} (multiply a coordinate measured on this picture by these to get canvas coordinates)</scale>`)
      }
      return { text: lines.join('\n'), image: ref }
    }

    scope.tools.register({
      name: 'canvas_glance',
      description: 'Cheap look: the whole canvas as a thumbnail, so placement and big shapes cost a fraction of canvas_look. It also counts as having looked, so you may draw after it. Use scope: content only when outer whitespace is irrelevant; a cropped preview does not qualify as a whole-canvas look. Follow with canvas_zoom when a detail matters.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: { type: 'string', enum: ['full', 'content'], description: 'Defaults to full for composition; content optionally trims outer blank space.' },
          maxWidth: {
            type: 'number',
            description: 'Longest side of the thumbnail in pixels, 160-640. Defaults to 360.',
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          const blocks = [{ type: 'text', text: value.text }]
          if (value.image) blocks.push({ type: 'image', attachment: value.image })
          return blocks
        },
      },
      async execute(args, exec) {
        const sessionId = exec?.agent?.session?.id
        if (!sessionId) return { text: CARD_TEXT.noSession }
        return glanceReply(sessionId, args)
      },
    })

    scope.tools.register({
      name: 'canvas_zoom',
      description: 'Look closely at one part of the canvas: one crop, enlarged, so a detail costs tokens for the crop instead of the whole picture. Both points are fractions of the canvas (0 = left or top edge), so they can be read straight off a glance: area "0.2,0.3 0.45,0.55".',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['area'],
        properties: {
          // One string, like a stroke path: two bracketed arrays in a row are what models
          // mis-close, and the host ends the whole turn on a tool call that is not JSON.
          area: {
            type: 'string',
            description: 'Two opposite corners as one string, "x,y x,y", in fractions of canvas width and height: "0.2,0.3 0.45,0.55" runs from 20% across, 30% down to 45% across, 55% down. Either corner may come first.',
          },
          maxWidth: {
            type: 'number',
            description: 'Longest side of the returned picture, 240-1200; defaults to 640. Bigger costs more tokens, so ask for only as much as the detail needs.',
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          const blocks = [{ type: 'text', text: value.text }]
          if (value.image) blocks.push({ type: 'image', attachment: value.image })
          return blocks
        },
      },
      async execute(args, exec) {
        const sessionId = exec?.agent?.session?.id
        if (!sessionId) return { text: CARD_TEXT.noSession }
        return zoomReply(sessionId, args)
      },
    })

    /**
     * Render one crop of the canvas, enlarged.
     * @param {string} sessionId - target session.
     * @param {{ area?: string, maxWidth?: number }} args - the crop and its longest side.
     * @returns {Promise<{ text: string, image?: object }>} the crop, or why there is none.
     */
    async function zoomReply(sessionId, args) {
      const entry = snapshots.get(sessionId)
      const meta = entry?.meta && typeof entry.meta === 'object' ? entry.meta : {}
      const canvas = meta.canvas && typeof meta.canvas === 'object' ? meta.canvas : {}
      const canvasWidth = Number(canvas.width) || 0
      const canvasHeight = Number(canvas.height) || 0
      if (!canvasWidth || !canvasHeight) {
        return { text: 'The host does not know the canvas size yet, so these fractions cannot be turned into pixels. Call canvas_glance (or canvas_look) once, then zoom.' }
      }
      /** Clamp one fraction into the canvas. */
      const fraction = (value) => {
        const number = Number(value)
        return Number.isFinite(number) ? Math.max(0, Math.min(1, number)) : 0
      }
      const corners = typeof args?.area === 'string' ? args.area.trim().split(/[\s,;]+/).map(Number) : []
      if (corners.length !== 4 || !corners.every(Number.isFinite)) {
        return { text: 'canvas_zoom takes area, two corners as one string of four fractions from 0 to 1, for example area "0.2,0.3 0.45,0.55". Nothing was rendered.' }
      }
      const from = corners.slice(0, 2)
      const to = corners.slice(2)
      const leftRatio = Math.min(fraction(from[0]), fraction(to[0]))
      const rightRatio = Math.max(fraction(from[0]), fraction(to[0]))
      const topRatio = Math.min(fraction(from[1]), fraction(to[1]))
      const bottomRatio = Math.max(fraction(from[1]), fraction(to[1]))
      const crop = {
        x: Math.min(Math.round(leftRatio * canvasWidth), canvasWidth - 1),
        y: Math.min(Math.round(topRatio * canvasHeight), canvasHeight - 1),
        width: Math.max(8, Math.round((rightRatio - leftRatio) * canvasWidth)),
        height: Math.max(8, Math.round((bottomRatio - topRatio) * canvasHeight)),
      }
      crop.width = Math.min(crop.width, canvasWidth - crop.x)
      crop.height = Math.min(crop.height, canvasHeight - crop.y)
      const maxWidth = Math.max(240, Math.min(1200, Math.round(Number(args?.maxWidth) || 640)))
      const rendered = await renderFromPanel(sessionId, { crop, maxWidth })
      if (!rendered) {
        return { text: 'The panel did not paint the crop back (it is closed, or still painting). Ask the user to keep the 肥鱼画室 panel open, or call canvas_look for the picture the host already holds.' }
      }
      const ref = await storeRender(rendered)
      if (!ref) return { text: CARD_TEXT.noAttachments }
      const lines = [
        '<path>canvas</path>',
        `<region>from (${leftRatio.toFixed(3)}, ${topRatio.toFixed(3)}) to (${rightRatio.toFixed(3)}, ${bottomRatio.toFixed(3)}) of the canvas</region>`,
        `<crop>x=${crop.x}, y=${crop.y}, w=${crop.width}, h=${crop.height} (canvas pixels)</crop>`,
        `<image>${ref.width}x${ref.height} px</image>`,
        `<scale>x ${(crop.width / ref.width).toFixed(3)}, y ${(crop.height / ref.height).toFixed(3)} (canvas x = ${crop.x} + x_on_image * scale_x, y = ${crop.y} + y_on_image * scale_y)</scale>`,
      ]
      return { text: lines.join('\n'), image: ref }
    }

    /**
     * A selection from a closed outline in canvas pixels: cut to the canvas, its edge
     * given a hand wobble, and scaled to the fractions the panel keeps.
     * @param {number[][]} outline - the vertices, in pixels.
     * @param {number} width - canvas width.
     * @param {number} height - canvas height.
     * @param {number} [jitter] - edge wobble in pixels, 0-20; 1 when left out.
     * @returns {{ mask: number[][], pulled: boolean }} the selection, and whether part of it was outside.
     */
    function selectionFrom(outline, width, height, jitter) {
      // An outline that overshoots the canvas is cut at the edge; its shape inside is kept.
      const pulled = outline.some(([x, y]) => x < 0 || x > width || y < 0 || y > height)
      const pts = clipPolygon(outline, width, height)
      if (!pts.length) throw Error(pulled ? 'The selection lies outside the canvas.' : 'The selection must enclose an area.')
      const amount = Math.max(0, Math.min(20, jitter ?? 1))
      const edge = wobble([...pts, pts[0]], amount, false).slice(0, -1)
      if (edge.length > MASK_POINT_LIMIT) throw Error(`the outline came to ${edge.length} points, over the ${MASK_POINT_LIMIT} a selection holds. Use fewer curves or a smaller jitter.`)
      return { mask: edge.map(([x, y]) => [Math.max(0, Math.min(1, x / width)), Math.max(0, Math.min(1, y / height))]), pulled }
    }

    scope.tools.register({
      name: 'canvas_mask',
      description: 'Set a shared painting selection on this canvas, inspect it or clear it. Brush and smudge writes are clipped, including their soft edges. Use it whenever strokes must stay inside a boundary and what lies outside must not be touched. The dashed preview is not exported. Clear/undo/redo still act on the whole canvas. Selection lasts until released or the panel reloads. Jitter is sampled once when setting it.',
      // No bracketed pairs: a model that mis-closes one ends its whole turn (see canvas_zoom).
      parameters: {type:'object',properties:{
        action:{type:'string',enum:['set','clear','status']},
        rect:{type:'array',items:{type:'number'},description:'[x1,y1,x2,y2], opposite corners'},
        path:{type:'string',description:'Any other outline as one string, written like a filled path: x,y vertices joined by straight segments ("100,100 200,120 150,180" is a triangle), with q and c curves where the edge bends, optional final z. Example: 100,150 q 130,70 200,120 c 185,145 145,185 100,150'},
        unit:{type:'string',enum:['pixels','ratio']},
        jitter:{type:'number',minimum:0,maximum:20,description:'Edge wobble in canvas pixels, default 1. Use 0 for a precise edge.'}
      }},
      output:{schema:{type:'object',additionalProperties:true},render(_args,v){return [{type:'text',text:v.text}]}},
      async execute(args,exec) {
        const found = await snapshotFor(exec)
        if (!found) return {text:CARD_TEXT.notOpen}
        const {entry,sessionId} = found
        const action = args.action || 'status'
        if (action === 'status') return {text:JSON.stringify({unit:'ratio',polygon:entry.meta?.mask || null})}
        let mask = null
        let pulled = false
        if (action === 'set') {
          if (args.polygon !== undefined) return {text:'Selection not set: polygon is written as a path now, its vertices in one string: path "100,100 200,120 150,180".'}
          const shapes = ['rect','path'].filter((key) => args[key] !== undefined)
          if (shapes.length !== 1) return {text:'Supply exactly one of rect or path.'}
          const {width,height} = entry.meta?.canvas || {}
          if (!width || !height) return {text:'Canvas dimensions unavailable.'}
          const toPixels = (coords) => {
            const ratio = args.unit === 'ratio' || (!args.unit && coords.every(p=>p.every(withinRatioBand)))
            return ratio ? coords.map(([x,y])=>[x*width,y*height]) : coords
          }
          let outline
          try {
            if (args.path !== undefined) outline = closedOutline(args.path, toPixels)
            else {
              const r = args.rect
              if (!Array.isArray(r) || r.length !== 4 || !r.every(Number.isFinite)) throw Error('Expected rect as [x1,y1,x2,y2].')
              outline = toPixels([[r[0],r[1]],[r[2],r[1]],[r[2],r[3]],[r[0],r[3]]])
            }
            ;({ mask, pulled } = selectionFrom(outline, width, height, args.jitter))
          } catch (error) {
            return {text:'Selection not set: ' + error.message}
          }
        } else if (action !== 'clear') return {text:'Expected set, clear or status.'}
        const ok = await dispatchAndWait(sessionId,[{type:'mask',mask}])
        if (!ok || JSON.stringify(snapshots.get(sessionId)?.meta?.mask ?? null)!==JSON.stringify(mask)) return {text:'Selection change not confirmed; inspect canvas_mask status.'}
        const fixed = pulled ? ' Part of the outline was outside the canvas and was cut at the edge.' : ''
        return {text: (mask ? 'Selection active. Brush and smudge are clipped to the displayed boundary.' : 'Selection cleared.') + fixed}
      }
    })

    scope.tools.register({
      name: 'canvas_state',
      description: 'Read the user painting canvas state (size, brush, palette, colours, undo position) without sending a picture. Cheaper than canvas_glance, but it does not count as having looked — use canvas_look or canvas_glance for that.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) { return [{ type: 'text', text: value.text }] },
      },
      async execute(_args, exec) {
        const found = await snapshotFor(exec)
        if (!found) return { text: exec?.agent?.session?.id ? CARD_TEXT.notOpen : CARD_TEXT.noSession }
        return { text: JSON.stringify(found.entry.meta ?? {}, null, 2) }
      },
    })

    /** The swatch sheet bytes, read once from the bundle. @type {Buffer | undefined} */
    let brushSheetBytes

    scope.tools.register({
      name: 'canvas_brushes',
      description: 'How each brush paints: a labelled swatch sheet from this engine plus one line per brush on what the mark is. One image, needs no open canvas, paints nothing. Call it once before choosing brushes for a new painting.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          const blocks = [{ type: 'text', text: value.text }]
          if (value.image) blocks.push({ type: 'image', attachment: value.image })
          return blocks
        },
      },
      async execute() {
        const header = 'Brush swatches painted by this engine: colour #2a3557, strength 100, wetness as labelled, one stroke per bar. It is a fixed sample — use it to tell the brushes apart, not to predict one particular size.'
        const text = [header, '', BRUSH_GUIDE].join('\n')
        const attachments = scope.get('attachments')
        if (!attachments) return { text: `${text}\n\n${CARD_TEXT.noAttachments}` }
        if (!brushSheetBytes) {
          try {
            brushSheetBytes = await readFile(BRUSH_SHEET_URL)
          } catch (error) {
            return { text: `${text}\n\nThe bundled swatch sheet could not be read (${String(error && error.message || error)}); the table above still holds.` }
          }
        }
        try {
          const ref = await attachments.saveImage({ data: brushSheetBytes, mediaType: 'image/png', name: 'brushes.png' })
          return { text, image: ref }
        } catch (error) {
          return { text: `${text}\n\nThe swatch sheet could not be handed over (${String(error && error.message || error)}); the table above still holds.` }
        }
      },
    }, { when: whenToolGroupLoaded('brushes') })

    /**
     * Make sure the notes directory exists and holds the seed notes.
     *
     * Seeds are written only when the directory has no notes at all, so a session that
     * deleted one seed does not have it resurrected under it.
     */
    async function ensureNotesDir() {
      try {
        await mkdir(NOTES_DIR, { recursive: true })
        const names = await readdir(NOTES_DIR)
        if (names.some((name) => name.endsWith('.md'))) return
      } catch {
        // fall through to writing the seeds
      }
      try {
        await mkdir(NOTES_DIR, { recursive: true })
        for (const [name, body] of Object.entries(NOTE_SEEDS)) {
          await writeFile(join(NOTES_DIR, name), `${body}\n`, 'utf8')
        }
      } catch (error) {
        ctx.logger?.warn?.(`canvas-notes: seeds failed (${String(error && error.message || error)})`)
      }
    }

    /**
     * Normalise a note name to a `something.md` file inside the notes directory.
     * @param {unknown} name - what the model asked for.
     * @returns {string} a safe file name, or '' when nothing usable was given.
     */
    const noteFileName = (name) => {
      const clean = String(name || '').trim().replace(/[\\/:*?"<>|]/g, '-')
      if (!clean) return ''
      return clean.endsWith('.md') ? clean : `${clean}.md`
    }

    /** List the notes with their title, first line and size. */
    async function listNotes() {
      const names = (await readdir(NOTES_DIR)).filter((name) => name.endsWith('.md')).sort()
      const notes = []
      for (const name of names) {
        try {
          const body = await readFile(join(NOTES_DIR, name), 'utf8')
          const title = (/^#\s+(.*)$/m.exec(body)?.[1] ?? name.replace(/\.md$/, '')).trim()
          const first = body.split('\n').map((line) => line.trim()).find((line) => line && !line.startsWith('#')) ?? ''
          notes.push({ name, title, first, chars: body.length })
        } catch {
          // a note that cannot be read is skipped rather than fatal
        }
      }
      return notes
    }

    /** Total size of the notes directory, in characters. */
    async function notesTotalChars() {
      const notes = await listNotes()
      return notes.reduce((total, note) => total + note.chars, 0)
    }

    scope.tools.register({
      name: 'canvas_notes',
      description: 'Shared painting memory: Markdown notes earlier sessions wrote about this pipeline. Call with no arguments for the index, read only the note you need, append the line that would have saved a repaint. Hard size cap: when an append pushes it over, merge duplicates and drop stale conclusions first.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['index', 'read', 'append', 'replace', 'delete'],
            description: 'index (default) lists the notes cheaply; read returns one note in full; append adds a line to a note; replace overwrites a whole note; delete removes one.',
          },
          file: { type: 'string', description: 'Which note, e.g. "brushes" or "brushes.md". A new name creates a new note on append.' },
          text: { type: 'string', description: 'The Markdown to append, or the whole new body for replace. One conclusion per line.' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) { return [{ type: 'text', text: value.text }] },
      },
      async execute(args) {
        await ensureNotesDir()
        const action = ['index', 'read', 'append', 'replace', 'delete'].includes(args?.action) ? args.action : 'index'
        const file = noteFileName(args?.file)
        const text = typeof args?.text === 'string' ? args.text.trim() : ''

        /**
         * Refuse a write that breaks the budget, and say how to get back under it.
         * @param {string} detail - what would be over the line.
         * @returns {Promise<{ text: string }>} the refusal, listing the notes and their sizes.
         */
        const overBudget = async (detail) => {
          const notes = await listNotes()
          const total = notes.reduce((sum, note) => sum + note.chars, 0)
          const listing = notes.map((note) => `- ${note.name}（${note.chars} 字）${note.title}`).join('\n')
          return {
            text: `超出预算：${detail}\n\n现在 ${notes.length} 篇共 ${total} 字（单篇上限 ${NOTE_MAX_CHARS}，总量上限 ${NOTES_MAX_TOTAL}）。\n先压缩再写：合并讲同一件事的笔记、删掉已经被推翻或过时的结论，用 replace 写回压缩版、用 delete 删掉该走的，然后重新 append 这一条。\n现有：\n${listing}`,
          }
        }

        /**
         * One note is full while the notes as a whole have room: the line is not written,
         * and the reply carries the note itself, so the next call can settle it without a read.
         * @param {string} name - the note.
         * @param {string} body - what it holds now.
         * @param {string} addition - the line that did not fit.
         * @param {number} size - how long the note would have become.
         * @returns {{ text: string }} the refusal, with both ways out.
         */
        const noteFull = (name, body, addition, size) => ({
          text: `没写进去：${name} 会到 ${size} 字，单篇上限 ${NOTE_MAX_CHARS}。这一条还没记下，下一步二选一，别就此放下：\n`
            + `1. 压缩这一篇：把下面的原文合并同类、删掉过时的，连同新这一条一起用 replace 写回（不用再 read）。\n`
            + `2. 另起一篇：换一个更具体的 file 名字再 append，比如按主题分出去。\n\n`
            + `新这一条：\n${addition}\n\n${name} 现在的全文：\n${body.trim()}`,
        })

        if (action === 'index') {
          const notes = await listNotes()
          const total = notes.reduce((sum, note) => sum + note.chars, 0)
          if (!notes.length) return { text: '画布记忆还是空的。画完把结论 append 进来，下一篇会话就能继承。' }
          const lines = notes.map((note, index) => {
            const brief = note.first.length > 80 ? `${note.first.slice(0, 80)}…` : note.first
            // A note about to fill up is said so here, before a line is written for it.
            const room = NOTE_MAX_CHARS - note.chars
            return `${index + 1}. ${note.name} · ${note.title} — ${brief}（${note.chars}/${NOTE_MAX_CHARS} 字${room < NOTE_NEARLY_FULL ? '，快满了：再记先压缩，或另起一篇' : ''}）`
          })
          return { text: `肥鱼画室·画布记忆（${notes.length} 篇，共 ${total}/${NOTES_MAX_TOTAL} 字）\n${lines.join('\n')}\n\n读一篇：canvas_notes { action: "read", file: "<名字>" }` }
        }

        if (action === 'read') {
          if (!file) return { text: 'read 需要 file：读哪一篇，比如 "brushes"。先看 index 也行。' }
          try {
            const body = await readFile(join(NOTES_DIR, file), 'utf8')
            return { text: `## ${file}\n${body.trim()}` }
          } catch {
            return { text: `没有这篇笔记：${file}。先看 index 里有哪些。` }
          }
        }

        if (action === 'append') {
          if (!file) return { text: 'append 需要 file：写进哪一篇，比如 "brushes"；新名字就是新建一篇。' }
          if (!text) return { text: 'append 需要 text：要写进笔记的那几行。' }
          let existing = ''
          try { existing = await readFile(join(NOTES_DIR, file), 'utf8') } catch { existing = `# ${file.replace(/\.md$/, '')}\n` }
          const addition = text.startsWith('-') ? text : `- ${text}`
          const next = `${existing.trimEnd()}\n${addition}\n`
          if (next.length > NOTE_MAX_CHARS) return noteFull(file, existing, addition, next.length)
          const total = (await notesTotalChars()) - existing.length + next.length
          if (total > NOTES_MAX_TOTAL) return overBudget(`整份记忆会到 ${total} 字。`)
          await writeFile(join(NOTES_DIR, file), next, 'utf8')
          return { text: `已写进 ${file}（${next.length}/${NOTE_MAX_CHARS} 字，整份 ${total}/${NOTES_MAX_TOTAL} 字）。` }
        }

        if (action === 'replace') {
          if (!file) return { text: 'replace 需要 file：替换哪一篇。' }
          if (!text) return { text: 'replace 需要 text：这一篇的新全文。' }
          let existing = ''
          try { existing = await readFile(join(NOTES_DIR, file), 'utf8') } catch { existing = '' }
          if (text.length > NOTE_MAX_CHARS) return overBudget(`这一篇会到 ${text.length} 字。`)
          const total = (await notesTotalChars()) - existing.length + text.length
          if (total > NOTES_MAX_TOTAL) return overBudget(`整份记忆会到 ${total} 字。`)
          await writeFile(join(NOTES_DIR, file), `${text}\n`, 'utf8')
          return { text: `已替换 ${file}（${text.length}/${NOTE_MAX_CHARS} 字，整份 ${total}/${NOTES_MAX_TOTAL} 字）。` }
        }

        if (action === 'delete') {
          if (!file) return { text: 'delete 需要 file：删哪一篇。' }
          try {
            await unlink(join(NOTES_DIR, file))
            const total = await notesTotalChars()
            return { text: `已删除 ${file}。整份记忆现在 ${total}/${NOTES_MAX_TOTAL} 字。` }
          } catch {
            return { text: `没有这篇笔记：${file}。` }
          }
        }

        return { text: `Unknown action "${action}".` }
      },
    }, { when: whenToolGroupLoaded('notes') })

    /** Stroke fields canvas_draw used to take, and what paints them in a script. */
    const MOVED_TO_SCRIPT = {
      ellipse: 'fillEllipse(cx, cy, rx, ry, options)',
      ring: 'stroke(arc(cx, cy, rx, ry), options)',
      from: 'stroke(arc(cx, cy, rx, ry, fromDeg, toDeg), options)',
      to: 'stroke(arc(cx, cy, rx, ry, fromDeg, toDeg), options)',
      polygon: 'fill([[x, y], …], options)',
      mirror: 'stroke(mirror(points, "x"), options)',
      jitter: 'stroke(wobble(points, pixels), options)',
    }
    const drawTool = {
      name: 'canvas_draw',
      description: NEW_CANVAS_HINT + ' Paint strokes with real pigment, undo or redo. A stroke is a path, or a closed path filled; circles, ellipses, arcs and polygons are painted with canvas_script. Coordinates are canvas pixels, or fractions of the canvas when every value is within 0-1 (read those straight off a glance). About eight strokes a call: a long call that gets mangled costs the whole batch. One call is one undo step. Out-of-range values are clamped and the reply lists them; an unknown field refuses the call. Refused until you have looked at the canvas, and again if it changed since.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['undo', 'redo', 'clear', 'new'],
            description: 'Instead of strokes. undo takes back your last paint call whole (or the user\'s last stroke or layer edit, whichever came last) and replies with a glance, which counts as your look. clear empties one layer, needs no permission and can be undone. new, for when the user asks to start over, replaces every layer (locked ones too) with one blank layer and releases the selection, as one step undo brings back: the first call only warns; repeat it with confirm: true.',
          },
          layer: { type: 'integer', description: 'The layer to paint on or clear, by id (canvas_state and every canvas_layers reply list them). Required as soon as the canvas has more than one layer; that layer becomes the active one, so no select is needed first.' },
          see: { type: 'string', description: 'The picture in the reply, saving a separate look: "glance" (default) is the whole canvas as a thumbnail; "content" the same trimmed to what is painted; "x,y x,y" in canvas fractions (as in canvas_zoom) that area enlarged; "none" when more strokes follow before there is anything to judge.' },
          seeWidth: { type: 'number', description: 'Longest side of that picture in pixels: a thumbnail is 160-640 (default 360), an area 240-1200 (default 640). Ask for the size you would otherwise zoom again for; bigger costs more tokens.' },
          steps: { type: 'number', description: 'With undo or redo: how many steps, 1-20. Defaults to 1.' },
          confirm: { type: 'boolean', description: 'With new: true to go ahead after its warning. Without that warning first, it only warns.' },
          strokes: {
            type: 'array',
            description: 'Strokes to paint, in order.',
            items: {
              type: 'object',
              // Unknown fields are refused by execute, which can say where a moved one went.
              properties: {
                path: {
                  type: 'string',
                  description: 'The path as one string of x,y points: "0.36,0.60 0.37,0.65", canvas pixels, or fractions of the canvas when every value is in 0-1; optional pressure 0-1 after a colon ("0.40,0.70:0.4"). A lone q or c makes the next two or three points a Bézier: "0.30,0.40 q 0.50,0.10 0.70,0.40" is one arc.',
                },
                fill: { type: 'boolean', description: 'With path: close the outline and fill it in one stroke, with a brush sized to the shape (size does not apply). Mix straight segments with q and c curves; optional final z. Example: 100,150 q 130,70 200,120 c 185,145 145,185 100,150.' },
                outline: {
                  type: 'object', additionalProperties: false, required: ['color', 'size'],
                  properties: { color: {type:'string', pattern:'^#[0-9a-fA-F]{6}$'}, size: {type:'number', minimum:1, maximum:600} },
                  description: 'With fill: true: a round-pen outline on its exact contour, in the same undo step. Size in canvas pixels.',
                },
                smooth: {
                  type: 'boolean',
                  description: 'Round the points into a curve (default for open paths of three or more points); closed paths keep their corners by default. Paths with q or c are left alone.',
                },
                taper: {
                  type: 'string',
                  enum: ['in', 'out', 'both'],
                  description: 'Write a pressure ramp for you, 1 down to 0.3 on a soft curve. It narrows and pales together; try it rather than assuming.',
                },
                unit: {
                  type: 'string',
                  enum: ['pixels', 'ratio'],
                  description: 'Force pixels or fractions; rarely needed. Coordinates may run past the canvas in either unit (1.4, -0.2, or pixels beyond the size): the shape is cut at the edge and keeps its form inside.',
                },
                usePressure: { type: 'boolean', description: 'Use the per-point pressures even when the panel pen switch is off. Pressure narrows and pales together, so look at what it gives.' },
                pressureCurve: { type: 'string', description: 'Pressure response: linear, soft, firm (holds width, tapers late) or ink (gives way early).' },
                color: { type: 'string', description: 'Hex colour, e.g. #3355cc; defaults to the foreground colour. An unreadable value is ignored.' },
                size: { type: 'number', description: 'Canvas pixels, clamped to 0.5-600. A line comes out about 1.5-2x this wide (flat about 1x); defaults to the brush size.' },
                strength: { type: 'number', description: 'Pigment 1-100. A brush both lays its colour and pushes the paint already there along the stroke; this sets the balance. Over existing paint: under 24 it only pushes (like smudge); 24-50 is nearly all push, so the colour does not show and neighbouring colours get dragged; 60-80 is muddy; 90-100 covers. For a see-through tint, paint at 100 on a layer of its own and lower that layer\'s opacity. On bare paper there is nothing to push: 100 is solid, 20 pale. watercolor never pushes; strength only dilutes it. Defaults to the panel slider.' },
                wetness: { type: 'number', description: 'Edge bleed 0-100, clamped: 100 bleeds, 20 holds. Defaults to the panel slider.' },
          drip: {
            type: 'string',
            enum: ['auto', 'on', 'off'],
            description: 'Watercolor run-off: "on", "off", or "auto" (the panel setting). Drops only form at wetness 50 or more.',
          },
          dripAmount: {
            type: 'number',
            description: 'Drip density 0-2, default 1; 0 disables. It does not lengthen the runs: brush size and wetness do.',
          },
                spacing: { type: 'number', description: 'Stamp spacing 1-100 percent of the brush size, clamped; 1 with a small size is the pencil setting.' },
                brushType: { type: 'string', description: 'watercolor bleeds and pools (a line ~1.9x size wide, about half the pigment lands); circle is solid and opaque (~1.8x); soft is the same with a blurred rim (~1.6x); flat paints blocks (~1x across its narrow side), or a pencil line at a small size with spacing 1 and strength 75-90; dry gives split bristles (~1.5x); splatter gives dots (~1.7x). Defaults to the current brush; canvas_brushes shows them all.' },
                tool: { type: 'string', enum: ['brush', 'smudge', 'erase'], description: 'brush paints (default); smudge moves existing pigment like a fingertip for blending colours or pulling streaks; erase rubs the layer out along the path, a band exactly `size` wide, or with fill: true the whole inside of the path, so the layers below or the paper show again. A soft brush can paint a soft edge directly.' },
              },
            },
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          const blocks = [{ type: 'text', text: value.text }]
          // A script may send back several pictures; they follow the text in its order.
          for (const image of value.images ?? (value.image ? [value.image] : [])) blocks.push({ type: 'image', attachment: image })
          return blocks
        },
      },
      async execute(args, exec) {
        const known = Object.keys(drawTool.parameters.properties.strokes.items.properties)
        const strokes = Array.isArray(args?.strokes) ? args.strokes : []
        const unknown = [...new Set(strokes.flatMap((stroke) => Object.keys(stroke ?? {})))].filter((key) => !known.includes(key))
        if (unknown.length) {
          const moved = unknown.filter((key) => MOVED_TO_SCRIPT[key])
          const lost = unknown.filter((key) => !MOVED_TO_SCRIPT[key] && key !== 'points')
          return { text: [
            'Not painted.',
            unknown.includes('points') ? 'points is written as path now, one string: "x,y x,y", pressure after a colon ("x,y:0.5").' : '',
            moved.length ? `These shapes are painted with canvas_script now (pixels, one script is one undo step): ${moved.map((key) => `${key} → ${MOVED_TO_SCRIPT[key]}`).join('; ')}.` : '',
            lost.length ? `Unknown stroke field(s): ${lost.join(', ')}. A stroke takes ${known.join(', ')}.` : '',
          ].filter(Boolean).join(' ') }
        }
        return drawTool.paint(args, exec)
      },
      /**
       * Paint strokes, or run an action. Besides the public stroke fields, a stroke may be
       * what a script asked for: `points` ([[x, y] or [x, y, pressure], …]), or a shape,
       * `polygon` (pixel vertices) or `ellipse` ([cx, cy, rx, ry]).
       */
      async paint(args, exec) {
        const sessionId = exec?.agent?.session?.id
        if (!sessionId) return { text: CARD_TEXT.noSession }

        // Paint names its layer. With several layers a stroke on the wrong one looks like a
        // stroke that never landed, so the call says where it goes instead of trusting
        // whichever layer happens to be active.
        const layerState = snapshots.get(sessionId)?.meta?.layers
        const layerItems = Array.isArray(layerState?.items) ? layerState.items : []
        const askedLayer = args?.layer ?? undefined
        const layerId = askedLayer ?? layerState?.active
        const layer = layerItems.find(item => item?.id === layerId) ?? null
        const layerMissing = askedLayer !== undefined && !layer
          ? `Nothing done: there is no layer ${askedLayer}.\n${describeLayers(layerState ?? {})}`
          : askedLayer === undefined && layerItems.length > 1
            ? `Nothing done: this canvas has ${layerItems.length} layers, so say which one with layer (an id below).\n${describeLayers(layerState)}`
            : ''
        // Sent ahead of the strokes in the same batch; the panel runs them in order.
        const selectFirst = layer && layerId !== layerState?.active ? [{ type: 'layer', action: 'select', layer: layerId }] : []
        const layerChanged = 'The layers changed or that layer became unavailable during the request. Check canvas_state and look again before painting.'
        const layerBlocked = layer && (layer.locked || !layer.visible)
        const blockedText = `Nothing done: layer ${layerId} is ${layer?.locked ? 'locked' : 'hidden'}. Pick a visible, unlocked layer.`
        const action = typeof args?.action === 'string' ? args.action : ''
        if (action) {
          if (!['undo', 'redo', 'clear', 'new'].includes(action)) return { text: `Unknown action "${action}".` }
          if (action === 'new') {
            const entry = snapshots.get(sessionId)
            if (!entry) return { text: CARD_TEXT.notOpen }
            const stamp = stampOf(entry)
            if (args?.confirm !== true || freshWarned.get(sessionId) !== stamp) {
              freshWarned.set(sessionId, stamp)
              const layers = entry.meta?.layers
              const locked = (layers?.items ?? []).filter((item) => item?.locked).length
              return { text: [
                'Not done yet: a fresh canvas wipes every layer below, locked ones included, and releases the selection, leaving one blank layer. The user can undo it, but do it only when they asked to start over.',
                describeLayers(layers ?? {}),
                locked ? `${locked} of them locked: the user protected those on purpose.` : '',
                'To go ahead, call canvas_draw again with action "new" and confirm: true.',
              ].filter(Boolean).join('\n') }
            }
            freshWarned.delete(sessionId)
            lastSeen.delete(sessionId)
            const receipt = await dispatchAndWait(sessionId, [{ type: 'layer', action: 'reset', value: true }])
            if (receipt === null) return { text: CARD_TEXT.notOpen }
            if (!receipt) return { text: 'Asked for a fresh canvas; the panel has not confirmed it. Check with canvas_glance before painting.' }
            const result = receipt.layers?.[0]
            if (!result?.ok && result?.reason !== 'unchanged') {
              return { text: `No fresh canvas: ${layerRefusal(result?.reason ?? 'busy', snapshots.get(sessionId)?.meta?.layers ?? {})}.` }
            }
            // Sent after the reset succeeded, so a refused reset keeps its selection too.
            dispatch(sessionId, [{ type: 'mask', mask: null }])
            lastSeen.set(sessionId, stampOf(snapshots.get(sessionId)))
            return { text: 'Started a fresh canvas: one blank layer, no selection. One undo brings the old layers back. Ready to paint.' }
          }
          if (action === 'clear') {
            if (layerMissing) return { text: layerMissing }
            if (layerBlocked) return { text: blockedText }
            const confirmed = await dispatchAndWait(sessionId, [...selectFirst, { type: action, layerId }])
            if (confirmed === null) return { text: CARD_TEXT.notOpen }
            if (confirmed?.layerUnavailable) { lastSeen.delete(sessionId); return { text: layerChanged } }
            if (!confirmed) {
              lastSeen.delete(sessionId)
              return { text: 'Clear requested; the panel has not confirmed the new canvas. Check with canvas_glance before painting.' }
            }
            lastSeen.set(sessionId, stampOf(snapshots.get(sessionId)))
            return { text: `Cleared layer ${layerId}. Ready to paint.` }
          }
          const steps = Math.max(1, Math.min(20, Math.round(Number(args?.steps) || 1)))
          // The canvas moves under the model's feet, so the old look is void either way.
          lastSeen.delete(sessionId)
          const confirmed = await dispatchAndWait(sessionId, Array.from({ length: steps }, () => ({ type: action })))
          if (confirmed === null) return { text: CARD_TEXT.notOpen }
          const said = `${action === 'undo' ? 'Undid' : 'Redid'} ${steps} step(s).`
          if (!confirmed) return { text: `${said} The panel has not confirmed the new canvas yet; look again (canvas_glance) before the next stroke.` }
          // Undoing is how the model corrects itself, and it always wants to see what is
          // left: hand the look back with the undo instead of costing it another call.
          const look = await glanceReply(sessionId, {})
          return pictured(`${said} The canvas now:\n${look.text}`, [look.image])
        }

        const refusal = drawGuardText(sessionId)
        if (refusal) return { text: refusal }
        // Most paint calls are followed by a look, and a look on its own is a whole model
        // step; so the reply carries one unless told otherwise.
        let ownView = null
        if (args?.see !== 'none') {
          try {
            ownView = readView(typeof args?.see === 'string' ? args.see.trim() : args?.see, args?.seeWidth)
          } catch (error) {
            return { text: `Not painted: see is "none", or ${error.message}.` }
          }
        }

        // What to do, in order. canvas_draw has only strokes; a script may put a layer
        // change, a selection or a view between them.
        let steps = Array.isArray(args?.steps) ? args.steps
          : (Array.isArray(args?.strokes) ? args.strokes : []).map((stroke) => ({ stroke }))
        if (!steps.length) return { text: 'Nothing to do: pass strokes, or an action of undo, redo or clear.' }
        const entryMeta = snapshots.get(sessionId)?.meta
        const metaObject = entryMeta && typeof entryMeta === 'object' ? entryMeta : {}
        const canvasMeta = metaObject.canvas && typeof metaObject.canvas === 'object' ? metaObject.canvas : {}
        const canvasWidth = Number(canvasMeta.width) || 0
        const canvasHeight = Number(canvasMeta.height) || 0

        /**
         * What had to be corrected this call.
         *
         * A value that cannot be used as given has two honest answers: refuse the call, or
         * take the nearest legal value and say so. Painting is the point, so it clamps — but
         * silently clamping would teach the model nothing, hence this list in the reply.
         */
        const corrections = []
        const corrected = (note) => { if (!corrections.includes(note)) corrections.push(note) }
        // Strokes that lay wholly outside the canvas: cut away to nothing.
        let outsideStrokes = 0

        /**
         * One bounded numeric field, clamped to its range.
         * @param {unknown} value - what the caller sent.
         * @param {number} min - inclusive low bound.
         * @param {number} max - inclusive high bound.
         * @param {string} name - field name, for the correction note.
         * @returns {number | undefined} a value inside the range, or undefined when absent.
         */
        const boundedNumber = (value, min, max, name) => {
          if (value === undefined || value === null || value === '') return undefined
          const number = Number(value)
          if (!Number.isFinite(number)) { corrected(`${name} was not a number`); return undefined }
          if (number < min) { corrected(`${name} ${number} → ${min}`); return min }
          if (number > max) { corrected(`${name} ${number} → ${max}`); return max }
          return number
        }




        /** Every coordinate inside the band reads as a fraction of the canvas. */
        const looksLikeFractions = (points) => points.length > 0
          && points.every((point) => withinRatioBand(Number(point?.[0])) && withinRatioBand(Number(point?.[1])))

        /** Pressure outside 0-1 is clamped like any other bounded knob. */
        const clampPressure = (value) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1)

        const readStroke = (stroke) => {
          const shape = Array.isArray(stroke?.ellipse) ? stroke.ellipse.map(Number) : undefined
          const declaredUnit = stroke?.unit === 'ratio' ? true : stroke?.unit === 'pixels' ? false : undefined
          if (shape && shape.length === 4 && shape.every((value) => Number.isFinite(value))) {
            const asRatio = declaredUnit === undefined ? shape.every(withinRatioBand) : declaredUnit
            const maxRadius = Math.max(canvasWidth || 0, canvasHeight || 0) || 0
            const center = asRatio ? [shape[0] * canvasWidth, shape[1] * canvasHeight] : [shape[0], shape[1]]
            let radii = asRatio ? [shape[2] * canvasWidth, shape[3] * canvasHeight] : [shape[2], shape[3]]
            // The centre may lie off the canvas (a sun half below the horizon line): the
            // part outside is cut later. A radius only has to be sane.
            radii = radii.map((value) => (maxRadius ? Math.min(maxRadius, Math.max(0, value)) : Math.max(0, value)))
            // Not a clip: a soft or wet ellipse keeps its soft edge.
            const { points: fill, size } = ellipseFill(center, radii, stroke?.brushType ?? metaObject.brush?.type)
            return { raw: fill, curved: true, asRatio: false, size, contour: ellipsePath(center, radii, 0, 360).slice(0, -1) }
          }
          const parsed = Array.isArray(stroke?.points)
            ? { points: stroke.points, curved: false }
            : parsePath(stroke?.path)
          const declared = stroke?.unit === 'ratio' ? true : stroke?.unit === 'pixels' ? false : undefined
          return { raw: parsed.points, curved: parsed.curved, asRatio: declared === undefined ? looksLikeFractions(parsed.points) : declared }
        }
        /** A polygon stroke arrives as vertices; turn it into pixel-space vertices. */
        const readPolygon = (stroke) => {
          const raw = Array.isArray(stroke?.polygon) ? stroke.polygon : undefined
          if (!raw || raw.length < 3) return undefined
          const points = raw.map((point) => (Array.isArray(point)
            ? [Number(point[0]), Number(point[1])]
            : [Number(point?.x), Number(point?.y)]))
          if (!points.every((point) => Number.isFinite(point[0]) && Number.isFinite(point[1]))) return undefined
          const declared = stroke?.unit === 'ratio' ? true : stroke?.unit === 'pixels' ? false : undefined
          const asRatio = declared === undefined
            ? points.every((point) => withinRatioBand(point[0]) && withinRatioBand(point[1]))
            : declared
          // An outline that runs off the canvas is cut at the edge: what is inside keeps its shape.
          const pixels = points.map((point) => (asRatio ? [point[0] * canvasWidth, point[1] * canvasHeight] : point))
          return canvasWidth && canvasHeight ? clipPolygon(pixels, canvasWidth, canvasHeight) : pixels
        }
        /** How far past the edge a brush of this size still reaches the canvas. */
        const reachOf = (size) => Math.min(600, Number(size) || Number(metaObject.brush?.size) || 100) * 1.5 + 8
        /** A brush path cut where it runs off the canvas. */
        const onCanvas = (points, size) => (canvasWidth && canvasHeight
          && points.every((point) => Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1]))
          ? clipPath(points, canvasWidth, canvasHeight, reachOf(size))
          : points)
        // Convert a single closed outline to pixel coordinates before sampling Béziers.
        // Straight segments and the joins between curves keep their authored corners.
        function filledPath(stroke) {
          if (stroke?.outline !== undefined && (!(stroke.fill || Array.isArray(stroke.polygon) || Array.isArray(stroke.ellipse)) ||
              !/^#[0-9a-f]{6}$/i.test(stroke.outline?.color) || !Number.isFinite(stroke.outline?.size) ||
              stroke.outline.size < 1 || stroke.outline.size > 600)) {
            throw Error('Use outline with a filled shape, a #RRGGBB color and size 1–600.')
          }
          if (!stroke?.fill) return stroke
          if (typeof stroke.path !== 'string' || stroke.points || stroke.polygon || stroke.ellipse) {
            throw Error('Use fill: true with one path string.')
          }
          const polygon = closedOutline(stroke.path, (coords) => {
            const ratio = stroke.unit === 'ratio' || (!stroke.unit && looksLikeFractions(coords))
            if (ratio && (!canvasWidth || !canvasHeight)) throw Error('Look at the canvas first to get its size.')
            return ratio ? coords.map(([x, y]) => [x * canvasWidth, y * canvasHeight]) : coords
          })
          return { ...stroke, path: undefined, unit: 'pixels', polygon }
        }
        try {
          steps = steps.map((step) => (step.stroke ? { stroke: filledPath(step.stroke) } : step))
        } catch (error) {
          return { text: 'Not painted: ' + error.message }
        }
        if (steps.some((step) => step.stroke && readStroke(step.stroke).asRatio) && (!canvasWidth || !canvasHeight)) {
          return { text: 'These strokes are given as fractions of the canvas, but the host does not know the canvas size yet, so the fractions cannot be turned into pixels. Call canvas_glance (or canvas_look) once, then send them again.' }
        }
        /** Build the pigment path and, for a fill, its pixel-space clipping contour. */
        const planFor = (stroke) => {
          const outline = readPolygon(stroke)
          if (outline && outline.length < 3) return { points: [] }
          if (outline) {
            // Like an ellipse, the brush follows the shape, not the size asked: a quarter of
            // its narrow side, narrowing further only where the shape does. A thin brush
            // rings the inside with seams, one ring per pass.
            const xs = outline.map((point) => point[0])
            const ys = outline.map((point) => point[1])
            const narrow = Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys))
            const fill = polygonFill(outline, Math.min(600, Math.max(1, narrow / 4)))
            stroke.size = fill.size
            return { points: fill.points, clip: outline, contour: outline }
          }
          const { raw, curved, asRatio, size, contour } = readStroke(stroke)
          if (size !== undefined) stroke.size = size
          let points = raw.map((point) => {
            const x = Number(point?.[0])
            const y = Number(point?.[1])
            if (!Number.isFinite(x) || !Number.isFinite(y)) return point
            const placed = [asRatio ? x * canvasWidth : x, asRatio ? y * canvasHeight : y]
            if (Array.isArray(point) && point.length > 2) placed.push(clampPressure(Number(point[2])))
            return placed
          })
          // One rule for both units: where the path runs off the canvas it is cut, as paper
          // cuts a brush that runs off it. Its shape on the canvas stays as written.
          points = onCanvas(points, stroke.size)
          // Loose points and generated shapes alike get rounded; a Bézier is already a curve,
          // so it needs no corner cutting, and a shape needs only one light pass.
          const closed = points.length > 2 && points[0][0] === points.at(-1)[0] && points[0][1] === points.at(-1)[1]
          const wantsSmoothing = stroke?.smooth === true || (stroke?.smooth === undefined && points.length >= 3 && !closed)
          if (wantsSmoothing) points = smoothPoints(points, curved ? 1 : 2)
          const taper = ['in', 'out', 'both'].includes(stroke?.taper) ? stroke.taper : undefined
          if (taper) points = applyTaper(points, taper)
          return { points, contour }
        }
        const BRUSH_TYPES = ['watercolor', 'dry', 'splatter', 'circle', 'soft', 'flat']
        const PRESSURE_CURVES = ['linear', 'soft', 'firm', 'ink']
        /** A hex colour, or nothing: an unreadable colour would fall back silently otherwise. */
        const boundedColor = (value) => {
          if (value === undefined || value === null || value === '') return undefined
          if (typeof value !== 'string') { corrected('the colour was not a string and was ignored'); return undefined }
          const text = value.trim()
          if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(text)) return text
          corrected(`colour "${text}" is not a hex value and was ignored`)
          return undefined
        }
        /** One name from a closed set, or nothing. */
        const boundedChoice = (value, allowed, name) => {
          if (value === undefined || value === null || value === '') return undefined
          if (typeof value === 'string' && allowed.includes(value)) return value
          corrected(`${name} "${String(value)}" is not one of ${allowed.join('/')} and was ignored`)
          return undefined
        }
        /** One stroke as the ops the panel paints: the pigment, then its outline if it has one. */
        const opsFor = (input) => {
          const stroke = { ...input }
          const { points, clip, contour } = planFor(stroke)
          if (!points.length) { outsideStrokes += 1; return [] }
          // The eraser takes the same shapes a brush does: a filled shape rubs out its
          // inside, a line rubs out a band exactly `size` wide (the brush size if none).
          if (stroke?.tool === 'erase') {
            return [contour
              ? { type: 'erase', points: contour }
              : { type: 'erase', line: true, points, size: boundedNumber(stroke?.size, 0.5, 600, 'size') }]
          }
          const taper = ['in', 'out', 'both'].includes(stroke?.taper) ? stroke.taper : undefined
          const fillOp = {
            type: 'stroke',
            tool: stroke?.tool === 'smudge' ? 'smudge' : 'brush',
            points, clip,
            color: boundedColor(stroke?.color),
            size: boundedNumber(stroke?.size, 0.5, 600, 'size'),
            strength: boundedNumber(stroke?.strength, 1, 100, 'strength'),
            wetness: boundedNumber(stroke?.wetness, 0, 100, 'wetness'),
            spacing: boundedNumber(stroke?.spacing, 1, 100, 'spacing'),
            usePressure: Boolean(taper) || Boolean(stroke?.usePressure) || points.some((point) => point.length > 2),
            pressureCurve: boundedChoice(stroke?.pressureCurve, PRESSURE_CURVES, 'pressureCurve') || (taper ? 'soft' : undefined),
            brushType: boundedChoice(stroke?.brushType, BRUSH_TYPES, 'brushType'),
            drip: boundedChoice(stroke?.drip, ['auto', 'on', 'off'], 'drip'),
            dripAmount: boundedNumber(stroke?.dripAmount, 0, 2, 'dripAmount'),
          }
          const ops = [fillOp]
          if (contour && stroke.outline) {
            ops.push({ type:'stroke', points:onCanvas([...contour, contour[0]], stroke.outline.size), color:stroke.outline.color,
              size:stroke.outline.size, brushType:'circle', strength:100, wetness:0, drip:'off' })
          }
          return ops
        }

        // The steps become one batch for the panel, and the views are taken once it is
        // painted. Nothing is sent before every step has been checked, so a bad step
        // paints nothing.
        const ops = []
        const wanted = []
        // The layer the next stroke lands on: an id, or null for the layer a script just added.
        let target = layerId
        let targetChecked = false
        let strokeOps = 0
        // Whether the next stroke joins the undo step of the one before it.
        let joins = false
        let painted = 0
        let smudges = 0
        let added = 0
        let erased = 0
        let gradients = 0
        /** Paint on the layer the call named: checked once, at the first step that needs it. */
        const settleTarget = () => {
          if (targetChecked) return ''
          if (layerMissing) return layerMissing
          if (layerBlocked) return blockedText
          ops.push(...selectFirst)
          targetChecked = true
          return ''
        }
        for (const step of steps) {
          if (step.stroke) {
            const problem = settleTarget()
            if (problem) return { text: problem }
            const parts = opsFor(step.stroke)
            if (!parts.length) continue
            if (parts[0].type === 'erase') erased += 1
            else if (parts[0].tool === 'smudge') smudges += 1
            else painted += 1
            // One call is one undo step: every stroke after the first joins its step, so an
            // undo takes back what the call painted, the unit the model thinks and corrects in.
            for (const op of parts) {
              ops.push({ ...op, layerId: target, ...(joins ? { joinsPrevious: true } : {}) })
              joins = true
              strokeOps += 1
            }
          } else if (step.erase) {
            const problem = settleTarget()
            if (problem) return { text: problem }
            let outline
            try {
              outline = step.erase.polygon ?? closedOutline(step.erase.path, (coords) => coords)
            } catch (error) {
              return { text: 'Nothing done, erase: ' + error.message }
            }
            // Part of the same undo step as the strokes around it.
            ops.push({ type: 'erase', points: outline, layerId: target, ...(joins ? { joinsPrevious: true } : {}) })
            joins = true
            strokeOps += 1
            erased += 1
          } else if (step.gradient) {
            const problem = settleTarget()
            if (problem) return { text: problem }
            const { polygon, path, ...gradient } = step.gradient
            let outline
            try {
              outline = polygon ?? closedOutline(path, (coords) => coords)
            } catch (error) {
              return { text: 'Nothing done, fillGradient: ' + error.message }
            }
            ops.push({ type: 'gradient', points: outline, gradient, layerId: target, ...(joins ? { joinsPrevious: true } : {}) })
            joins = true
            strokeOps += 1
            gradients += 1
          } else if (step.layer !== undefined) {
            const found = layerItems.find((item) => item?.id === step.layer)
            if (!found) return { text: `Nothing done: there is no layer ${step.layer}.\n${describeLayers(layerState ?? {})}` }
            if (found.locked || !found.visible) return { text: `Nothing done: layer ${step.layer} is ${found.locked ? 'locked' : 'hidden'}. Pick a visible, unlocked layer.` }
            // required: if the panel cannot do it, the strokes after it are not painted elsewhere.
            ops.push({ type: 'layer', action: 'select', layer: step.layer, required: true })
            target = step.layer
            targetChecked = true
          } else if (step.addLayer !== undefined) {
            added += 1
            if (layerItems.length + added > LAYER_LIMIT) return { text: `Nothing done: addLayer would make more than the ${LAYER_LIMIT} layers a canvas holds.\n${describeLayers(layerState ?? {})}` }
            // The new layer goes above the one being painted on, so make that one active first.
            if (!targetChecked && askedLayer !== undefined) {
              if (layerMissing) return { text: layerMissing }
              ops.push(...selectFirst)
            }
            ops.push({ type: 'layer', action: 'add', layer: null, ...(step.addLayer ? { value: step.addLayer } : {}), required: true })
            target = null
            targetChecked = true
            // The new layer is an undo step of its own, so the strokes on it start another.
            joins = false
          } else if (step.select !== undefined) {
            if (step.select === null) { ops.push({ type: 'mask', mask: null }); continue }
            try {
              const outline = step.select.polygon ?? closedOutline(step.select.path, (coords) => coords)
              ops.push({ type: 'mask', mask: selectionFrom(outline, canvasWidth, canvasHeight, step.select.jitter).mask })
            } catch (error) {
              return { text: 'Nothing done, select: ' + error.message }
            }
          } else if (step.see) {
            wanted.push(step.see)
          }
        }
        if (strokeOps > 400) {
          return { text: `That expands to ${strokeOps} strokes, which is more than this tool will send in one call. Split it into smaller calls.` }
        }
        // A script that chose its own views gets those; otherwise the reply shows the result
        // as see says.
        if (!wanted.length && ownView) wanted.push(ownView)

        let acked = true
        if (ops.length) {
          // Waited for in proportion: the panel paints at a hand's pace, never faster.
          acked = await dispatchAndWait(sessionId, ops, 20000 + strokeOps * STROKE_PAINT_MS)
          if (acked === null) return { text: CARD_TEXT.notOpen }
          if (acked?.layerUnavailable) { lastSeen.delete(sessionId); return { text: layerChanged } }
        }
        const views = []
        for (const view of acked ? wanted : []) {
          const shown = view.kind === 'area'
            ? await zoomReply(sessionId, { area: view.area, maxWidth: view.width })
            : await glanceReply(sessionId, { scope: view.kind === 'content' ? 'content' : undefined, maxWidth: view.width })
          views.push({ ...shown, area: view.kind === 'area' })
        }
        // Its own strokes are the one change it is allowed not to look at again; a timed
        // out ack means the picture may not have reached the host yet, so look next time.
        if (acked) lastSeen.set(sessionId, stampOf(snapshots.get(sessionId)))
        else lastSeen.delete(sessionId)
        if (acked) ownDrawAt.set(sessionId, Date.now())
        const parts = []
        if (painted) parts.push(`${painted} brush stroke(s)`)
        if (smudges) parts.push(`${smudges} smudge stroke(s)`)
        if (erased) parts.push(`${erased} erased`)
        if (gradients) parts.push(`${gradients} gradient fill(s)`)
        if (added) parts.push(`${added} new layer(s)`)
        const tail = acked ? 'The canvas is updated.' : 'Still painting; call canvas_glance in a moment for the result.'
        // Every clamp that happened along the way, including the ones counted while a
        // polygon or a curve was still being expanded.
        const fixed = (corrections.length ? ` Corrected to a legal value: ${corrections.join('; ')}.` : '')
          + (outsideStrokes ? ` ${outsideStrokes} stroke(s) lay wholly outside the canvas and painted nothing.` : '')
        const undo = !strokeOps ? '' : added
          ? ' Undo goes back in steps here: the strokes after a new layer, the layer itself, then the strokes before it.'
          : ' One undo takes the whole call back.'
        const done = parts.length ? `Applied ${parts.join(' and ')}. ${tail}` : (acked ? 'Done.' : tail)
        const said = `${done}${undo}${fixed}`
        if (!views.length) return { text: said }
        const shownAs = (view, index) => (views.length === 1
          ? (view.area ? 'That area now' : 'The canvas now')
          : `Picture ${index + 1} of ${views.length}, ${view.area ? 'that area' : 'the canvas'} now`)
        return pictured(
          [said, ...views.map((view, index) => `${shownAs(view, index)}:\n${view.text}`)].join('\n'),
          views.map((view) => view.image),
        )
      },
    }
    scope.tools.register(drawTool)

    scope.tools.register({
      name: 'canvas_script',
      description: `Paint by writing a short synchronous JavaScript script that computes paths and calls stroke(points, options). Best for anything regular or repeated (hatching, grass, hair, fades, curves from a formula), and the only way to paint a circle, ellipse, arc or polygon. One script can also change or add layers, set a selection, erase a shape and choose the pictures that come back, so it replaces several calls; a script cannot act on a picture, so to look and then decide, end it there. At most ${SCRIPT_STROKE_LIMIT} strokes, about half a second each; they are one undo step and need a look first, like canvas_draw. Nothing is painted if the script throws or a step cannot be done; the reply names the line or the step.`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['code'],
        properties: {
          see: { type: 'string', description: 'The picture in the reply, saving a separate look: "glance" (default) is the whole canvas as a thumbnail; "content" the same trimmed to what is painted; "x,y x,y" in canvas fractions (as in canvas_zoom) that area enlarged; "none" when more strokes follow before there is anything to judge. Ignored when the script calls see().' },
          seeWidth: { type: 'number', description: 'Longest side of that picture in pixels: a thumbnail is 160-640 (default 360), an area 240-1200 (default 640). Ask for the size you would otherwise zoom again for; bigger costs more tokens.' },
          layer: { type: 'integer', description: 'The layer the script starts on, by id (canvas_state and every canvas_layers reply list them). With more than one layer, give this or call layer(id) in the script before the first stroke.' },
          code: {
            type: 'string',
            description: 'The script. Globals: canvas {width, height} in pixels; brush {type, size, strength, wetness, color}, the panel settings now; stroke(points, options) with points [[x, y] or [x, y, pressure 0-1], …] in canvas pixels, painted exactly as given (no smoothing), and options any of color, size, strength, wetness, spacing, brushType, tool, usePressure, pressureCurve, drip, dripAmount, smooth, taper with the meanings they have in canvas_draw; print(…) to send values back. Path helpers return points, to pass to stroke: smooth(points) rounds a polyline into a curve (a three-point path is a sharp V without it); taper(points, "in"|"out"|"both") adds a pressure ramp; arc(cx, cy, rx, ry, fromDeg, toDeg) is an ellipse outline or part of one; path("x,y q x,y x,y") samples a curved path string; wobble(points, pixels) adds a hand tremor; mirror(pointsOrPathString, "x"|"y", at) reflects left-right or top-bottom about the canvas centre line, or about the line at pixel `at` (a waterline: fill(mirror(shape, "y", 352), ...) is the reflection). symmetry(ruler, ...) is a symmetry ruler: every stroke, fill, erase and gradient after it is also laid at each mirrored or turned place, until symmetry() puts it away; a ruler is "x" or "y" (the canvas centre line), {x: 340}, {y: 352}, {through: [x, y], angle: degrees}, or {center: [x, y], count: 6, mirror: true} for copies turned around a centre; several rulers multiply, and each copy counts as a stroke. Fills paint at once, their brush sized to the shape, so their options take no size: fill(polygonOrPathString, options), fillEllipse(cx, cy, rx, ry, options), plus outline {color, size} for a line on the edge. fillGradient(polygonOrPathString, { from: [x, y], to: [x, y], colors: ["#…", "#…"] }) fills a shape with two to eight colours running evenly from one point to the other, and { center: [x, y], radius: r or [rx, ry], colors } runs them outward from a centre, which may lie outside the shape: opaque, in one go, the colours between mixed as pigment. It is the way to shade a volume or a sky; laying soft strokes over each other for that leaves seams. Steps, all in canvas pixels, taking effect for what follows them: layer(id) paints on that layer; addLayer(name) adds one above the layer being painted and paints on it; select(polygonOrPathString, jitterPixels = 1) keeps everything painted after it, fills included, inside that outline until deselect() (a selection left on stays after the script); erase(polygonOrPathString) makes that shape transparent on the layer being painted, so what lies below shows again (erase(arc(cx, cy, rx, ry)) for an ellipse), and only on that layer; see() sends back the whole canvas as a thumbnail, see("content") that thumbnail trimmed to what is painted, and see(x1, y1, x2, y2) that rectangle enlarged (or see("0.2,0.3 0.45,0.55") in fractions), each with an optional last argument for the picture width, as seeWidth; they go at the end of the script, after the last stroke, and may be repeated, at most ' + SCRIPT_VIEW_LIMIT + ' a script. Examples: fillEllipse(340, 200, 60, 60, { color: "#d33" }) is a disc, stroke(arc(340, 200, 60, 60), { size: 3 }) its ring. Standard JavaScript (Math, loops, functions); the script cannot read the canvas.',
          },
        },
      },
      output: drawTool.output,
      async execute(args, exec) {
        const sessionId = exec?.agent?.session?.id
        if (!sessionId) return { text: CARD_TEXT.noSession }
        // Refused before the script runs: a stale view makes its coordinates meaningless.
        const refusal = drawGuardText(sessionId)
        if (refusal) return { text: refusal }
        const meta = snapshots.get(sessionId)?.meta ?? {}
        const width = Number(meta.canvas?.width) || 0
        const height = Number(meta.canvas?.height) || 0
        if (!width || !height) return { text: CARD_TEXT.notOpen }
        let script
        try {
          script = runStrokeScript(args?.code, {
            canvas: { width, height },
            brush: { type: meta.brush?.type, size: meta.brush?.size, strength: meta.concentration,
              wetness: meta.wetness, color: meta.colors?.foreground },
          })
        } catch (error) {
          if (!(error instanceof StrokeScriptError)) throw error
          return { text: `Nothing painted, the script failed at ${error.message}` }
        }
        const printed = script.printed ? `\nPrinted:\n${script.printed.trimEnd()}` : ''
        if (!script.steps.length) return { text: `Nothing done: the script ran but asked for nothing (no stroke, fill, gradient, erase, layer, select or see).${printed}` }
        // A script owns its paths: pixels as written, no corner rounding. A fill is a
        // shape rather than a path, and is wound exactly as canvas_draw winds one.
        const steps = script.steps.map((step) => (!step.stroke ? step : { stroke: step.stroke.points
          ? { ...step.stroke, unit: 'pixels', smooth: false } : { ...step.stroke, unit: 'pixels' } }))
        const painted = await drawTool.paint({ steps, layer: args?.layer, see: args?.see, seeWidth: args?.seeWidth }, exec)
        return { ...painted, text: `${painted.text}${printed}` }
      },
    })

    scope.tools.register({
      name: 'canvas_layers',
      description: `Edit layers as the user can in the panel. At most ${LAYER_LIMIT} layers. Painting names its own layer (the layer argument of canvas_draw and canvas_script), so select is not needed before a stroke; every edit but select is one undo step. canvas_state lists layers bottom first and the mix modes.`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['edits'],
        properties: {
          edits: {
            type: 'array',
            minItems: 1,
            maxItems: LAYER_EDITS_PER_CALL,
            description: 'Run in order. add/duplicate make the new layer active; an edit without layer acts on the active one.',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['action'],
              properties: {
                action: { type: 'string', enum: LAYER_ACTIONS, description: 'delete needs no permission and can be undone; check the result.' },
                layer: { type: 'integer', description: 'Layer id; default active. add goes above the active layer.' },
                name: { type: 'string', description: 'rename, or the new layer\'s name for add/duplicate; up to 64 chars.' },
                opacity: { type: 'number', description: '0-1.' },
                mix: { type: 'string', description: 'One of canvas_state layers.modes. push mixes into the pigment below; the rest are blend modes.' },
                to: { type: 'string', description: 'move: up, down, top, bottom, or a position (0 = bottom).' },
                on: { type: 'boolean', description: 'visible / locked.' },
              },
            },
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) { return [{ type: 'text', text: value.text }] },
      },
      async execute(args, exec) {
        const sessionId = exec?.agent?.session?.id
        if (!sessionId) return { text: CARD_TEXT.noSession }
        const layerState = snapshots.get(sessionId)?.meta?.layers
        if (!layerState || !Array.isArray(layerState.items)) return { text: CARD_TEXT.notOpen }
        const edits = Array.isArray(args?.edits) ? args.edits : []
        if (!edits.length) return { text: 'Nothing to do: pass edits, each with an action.' }
        if (edits.length > LAYER_EDITS_PER_CALL) return { text: `At most ${LAYER_EDITS_PER_CALL} edits per call; split them.` }
        const modes = Array.isArray(layerState.modes) ? layerState.modes : []
        const notes = []
        const ops = []
        for (const [index, edit] of edits.entries()) {
          const action = edit?.action
          const at = `edit ${index + 1} (${action})`
          if (!LAYER_ACTIONS.includes(action)) return { text: `${at}: unknown action. Use one of ${LAYER_ACTIONS.join(', ')}.` }
          if (edit.layer != null && !Number.isInteger(edit.layer)) return { text: `${at}: layer is a layer id from canvas_state.` }
          const op = { type: 'layer', action, layer: edit.layer ?? null }
          if (action === 'rename') {
            if (typeof edit.name !== 'string' || !edit.name.trim()) return { text: `${at}: pass the new name.` }
            op.value = edit.name
          } else if (action === 'add' || action === 'duplicate') {
            if (edit.name !== undefined && (typeof edit.name !== 'string' || !edit.name.trim())) return { text: `${at}: name, if given, is the new layer's name.` }
            if (edit.name !== undefined) op.value = edit.name
          } else if (action === 'opacity') {
            let opacity = Number(edit.opacity)
            if (!Number.isFinite(opacity)) return { text: `${at}: pass opacity, 0-1.` }
            // 60 means 60%: a percentage is read as one, and said so.
            if (opacity > 1 && opacity <= 100) { notes.push(`${at}: opacity ${opacity} read as ${opacity}%`); opacity /= 100 }
            const clamped = Math.max(0, Math.min(1, opacity))
            if (clamped !== opacity) notes.push(`${at}: opacity clamped to ${clamped}`)
            op.value = clamped
          } else if (action === 'mix') {
            if (!modes.includes(edit.mix)) return { text: `${at}: mix is one of ${modes.join(', ')}.` }
            op.value = edit.mix
          } else if (action === 'move') {
            const to = String(edit.to ?? '').trim()
            if (/^\d+$/.test(to)) op.value = Number(to)
            else if (['up', 'down', 'top', 'bottom'].includes(to)) op.value = to
            else return { text: `${at}: to is up, down, top, bottom or a position (0 = bottom).` }
          } else if (action === 'visible' || action === 'locked') {
            if (typeof edit.on !== 'boolean') return { text: `${at}: pass on: true or false.` }
            op.value = edit.on
          }
          ops.push(op)
        }
        // Its own edits are a change it knows about, like its own strokes: a look that
        // was current before them stays current, so it can paint straight after.
        const lookedAtThis = lastSeen.get(sessionId) !== undefined && lastSeen.get(sessionId) === stampOf(snapshots.get(sessionId))
        const receipt = await dispatchAndWait(sessionId, ops)
        if (receipt === null) return { text: CARD_TEXT.notOpen }
        if (!receipt) return { text: 'The panel has not confirmed the layer edits yet. Check canvas_state in a moment before relying on them.' }
        if (lookedAtThis) {
          lastSeen.set(sessionId, stampOf(snapshots.get(sessionId)))
          ownDrawAt.set(sessionId, Date.now())
        }
        const after = snapshots.get(sessionId)?.meta?.layers
        const lines = receipt.layers.map((result, index) => {
          const what = `${index + 1}. ${result.action}`
          if (result.ok) return `${what}: done${result.action === 'add' || result.action === 'duplicate' ? ` (new layer ${result.layer}, now active)` : ''}.`
          return `${what}: not done, ${layerRefusal(result.reason, after ?? layerState)}.`
        })
        if (receipt.layers.length < ops.length) lines.push(`${ops.length - receipt.layers.length} edit(s) never ran: the panel closed or stopped.`)
        const fixed = notes.length ? `\nCorrected: ${notes.join('; ')}.` : ''
        return { text: `${lines.join('\n')}\n${describeLayers(after ?? layerState)}${fixed}` }
      },
    }, { when: whenToolGroupLoaded('layers') })

    scope.tools.register({
      name: 'canvas_sample',
      description: 'Read the exact colour of one or more canvas pixels. Use it instead of guessing colours from the picture: points "120,80 340,210" in canvas pixels, returns #RRGGBB and rgb for each point.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['points'],
        properties: {
          // One string, not bracketed pairs: see canvas_zoom.
          points: {
            type: 'string',
            description: 'Points to sample in canvas pixels, as one string: "x,y x,y …", at most 24, e.g. "120,80 340,210".',
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) { return [{ type: 'text', text: value.text }] },
      },
      async execute(args, exec) {
        const sessionId = exec?.agent?.session?.id
        if (!sessionId) return { text: CARD_TEXT.noSession }
        const pairs = typeof args?.points === 'string' ? args.points.trim().split(/\s+/).filter(Boolean).map((pair) => pair.split(',').map(Number)) : []
        if (!pairs.length || !pairs.every((pair) => pair.length === 2 && pair.every(Number.isFinite))) {
          return { text: 'Nothing sampled: points is one string of "x,y" pairs in canvas pixels, separated by spaces, e.g. "120,80 340,210".' }
        }
        if (pairs.length > 24) return { text: `Nothing sampled: ${pairs.length} points, at most 24 in one call.` }
        const points = pairs
        const id = `sample-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        const pending = new Promise((resolve) => {
          const timer = setTimeout(() => { pendingSamples.delete(id); resolve(undefined) }, 3000)
          pendingSamples.set(id, (colors) => { clearTimeout(timer); pendingSamples.delete(id); resolve(colors) })
        })
        if (!dispatch(sessionId, [{ type: 'sample', id, points }])) {
          pendingSamples.delete(id)
          return { text: CARD_TEXT.notOpen }
        }
        const colors = await pending
        if (!Array.isArray(colors) || !colors.length) {
          return { text: 'The panel did not return the sample in time. Ask the user to keep the canvas panel open and try again.' }
        }
        const lines = colors.map((color) => `(${color.x}, ${color.y}) → ${color.hex} rgb(${color.rgb.join(', ')})`)
        return { text: `Canvas pixels:\n${lines.join('\n')}` }
      },
    }, { when: whenToolGroupLoaded('sample') })

    scope.tools.register({
      name: 'canvas_record',
      description: 'Record the painting process as a webm video. Start before you paint, stop when the painting is finished: the file is saved to the folder set in the panel settings and its path comes back. Still moments are skipped, so pauses cost nothing. The panel has to be open.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['start', 'stop'],
            description: 'start begins a recording; stop ends it, saves the webm and returns its path.',
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) { return [{ type: 'text', text: value.text }] },
      },
      async execute(args, exec) {
        const sessionId = exec?.agent?.session?.id
        if (!sessionId) return { text: CARD_TEXT.noSession }
        const action = args?.action === 'stop' ? 'stop' : 'start'
        const id = `record-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        // A start answers straight away; a stop has to flush the encoder and upload
        // the clip, which is one big base64 body.
        const timeout = action === 'start' ? 8000 : RECORD_TIMEOUT_MS
        const pending = new Promise((resolve) => {
          const timer = setTimeout(() => { pendingRecords.delete(id); resolve(undefined) }, timeout)
          pendingRecords.set(id, (payload) => { clearTimeout(timer); pendingRecords.delete(id); resolve(payload) })
        })
        if (!dispatch(sessionId, [{ type: 'recorder', action, id }])) {
          pendingRecords.delete(id)
          return { text: CARD_TEXT.notOpen }
        }
        const reply = await pending
        if (!reply || typeof reply !== 'object') {
          return { text: 'The panel did not answer in time. Keep the canvas panel open, and reload it after a bundle update.' }
        }
        if (!reply.ok) {
          return { text: action === 'start'
            ? `Could not start recording (${reply.reason ?? 'unknown'}). Reload the panel and try again.`
            : `Nothing was recorded (${reply.reason ?? 'unknown'}).` }
        }
        if (action === 'start') {
          return { text: 'Recording started. Paint, then call canvas_record stop to finish — the pause between strokes costs no frames.' }
        }
        const base64 = typeof reply.data === 'string' ? reply.data : ''
        if (!base64) return { text: 'The panel returned an empty recording.' }
        const bytes = Buffer.from(base64, 'base64')
        if (!bytes.length) return { text: 'The panel returned an empty recording.' }
        try {
          // The panel's settings carry a recording folder and an export format; the clip
          // goes where the user's own ● button puts it.
          const clip = await saveRecordingClip(bytes, reply.recordDir, reply.recordFormats, reply.strokes)
          const seconds = Math.round((Number(reply.durationMs) || 0) / 1000)
          const frames = Number(reply.frames) || 0
          const lines = [
            `Recording saved in ${clip.dir}:`,
            ...clip.files.map((saved) => `- ${saved}`),
            `${Math.round(bytes.length / 1024)} KB, ${frames} frames, about ${seconds}s of painting.`,
          ]
          if (clip.strokesFile) lines.push(`Stroke data (the user turned it on): ${clip.strokesFile}`)
          if (clip.needsFfmpeg) {
            lines.push('The chosen mp4/gif formats need ffmpeg, which is not on this host: the clip was kept as webm. Install ffmpeg, or choose only WebM in the panel settings.')
          } else if (clip.failed.length) {
            lines.push(`ffmpeg could not make ${clip.failed.join(', ')}; the webm was kept.`)
          } else if (!clip.indexed) {
            lines.push('No ffmpeg on this host, so the webm carries no duration index: it plays, but editors may show an unknown length. Fix it with: ffmpeg -i in.webm -c copy out.webm')
          }
          return { text: lines.join('\n') }
        } catch (error) {
          return { text: `Recording could not be written: ${String(error && error.message || error)}` }
        }
      },
    })
  })

  ctx.inject(['systemPrompt'], (scope) => {
    scope.systemPrompt.section({ name: 'ui:mixbox-palette-canvas', order: 820, text: CANVAS_PROMPT })
  })

  // The studio's manual is a skill, not a prompt section: SKILL.md is the only index and
  // the long pages sit next to it, read only when a page is actually needed. The prompt
  // keeps the rules that must never be missed and points here for everything else.
  const studioSkill = readStudioSkill()
  if (studioSkill) {
    ctx.inject(['skills'], (scope) => {
      scope.effect(() => scope.skills.register({
        name: SKILL_NAME,
        description: 'Work on the 肥鱼画室 pigment canvas: the rhythm of a painting, the craft, every stroke field and shape, recording and export, local selections, the known traps, and the shared painting memory. Load it before starting a new painting or recording the process; a single touch-up stroke does not need it.',
        whenToUse: 'A new picture on the 肥鱼画室 canvas, recording the process, or changing one small region through a selection.',
        source: 'custom',
        provider: 'chubby-fish-studio',
        content: studioSkill,
        resourceBase: { kind: 'directory', path: SKILL_DIR },
        invocation: { modelInvocable: true, userInvocable: true },
      }))
    })
  }

  sweepLayers(true)

  ctx.on('dispose', () => {
    for (const set of listeners.values()) {
      for (const res of set) { try { res.end() } catch { /* closed */ } }
    }
    listeners.clear()
    snapshots.clear()
  })
}
