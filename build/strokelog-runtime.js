// ===================== stroke log =====================
// What was painted during a recording, as data: one record per stroke, each stamped with
// where it sits on the clip's own timeline, so the video beside it supplies the picture
// before and after every stroke. Nothing is kept unless the recording asked for it.

const __MPX_LOG_VERSION = 1;
/** A point closer than this to the last kept one says nothing new (canvas pixels). */
const __MPX_LOG_MIN_STEP = 0.5;

let __mpxLogLines = null;   // null: this recording keeps no log
let __mpxLogOpenStroke = null;
let __mpxLogCount = 0;

function __mpxLogRound(value) {
    return Math.round(value * 10) / 10;
}

/** Milliseconds into the clip, the clock every record is stamped with. */
function __mpxLogClock() {
    return Math.round(__mpxRecorder.state().elapsedMs);
}

/** A recording starts: keep a log for it, or none. */
function __mpxLogReset(wanted) {
    __mpxLogOpenStroke = null;
    __mpxLogCount = 0;
    __mpxLogLines = wanted ? [JSON.stringify({
        v: __MPX_LOG_VERSION,
        k: 'session',
        app: 'chubby-fish-studio',
        started: new Date().toISOString(),
        canvas: [mixCanvas.width, mixCanvas.height],
        engine: currentEngine,
    })] : null;
}

/** A stroke begins. `by` is who holds the tool: 'user' or 'agent'. */
function __mpxLogOpen(tool, by, color) {
    if (!__mpxLogLines) return;
    const paint = __mpxPainter();
    const record = {
        k: 'stroke',
        i: __mpxLogCount,
        by: by,
        tool: tool,
        t0: __mpxLogClock(),
        t1: 0,
        layer: paint ? __mpxLayerState(paint).active : null,
    };
    if (tool === 'brush' || tool === 'smudge') {
        // What the engine is holding at this moment, not the sliders: an agent stroke sets
        // the engine directly. `mix` is the shader's mix strength (0-0.85, density = mix²).
        record.brush = {
            type: currentBrush.type,
            size: brushSize,
            mix: paint ? Math.round(paint.baseMixStrength * 1000) / 1000 : null,
            wetness: toolStates.watercolor.wetness,
        };
        if (tool === 'smudge') record.brush.smudge = smudgeStrength;
    }
    if (color) record.color = color;
    if (by === 'user' && __mpxEchoes.length) record.sym = __mpxSymmetryRulers();
    if (__mpxMask) record.sel = __mpxMask.map(([x, y]) => [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000]);
    __mpxLogOpenStroke = { record: record, x: [], y: [], p: [], dt: [], pressed: false, startedAt: performance.now() };
}

/** One more place the tool touched, in canvas pixels. */
function __mpxLogPoint(x, y, pressure) {
    const open = __mpxLogOpenStroke;
    // The copies a symmetry ruler lays are not the hand's path; the rulers are noted instead.
    if (!open || __mpxEchoing) return;
    const count = open.x.length;
    if (count && Math.hypot(x - open.x[count - 1], y - open.y[count - 1]) < __MPX_LOG_MIN_STEP) return;
    const force = Number.isFinite(pressure) ? Math.round(pressure * 100) / 100 : 1;
    if (force !== 1) open.pressed = true;
    open.x.push(__mpxLogRound(x));
    open.y.push(__mpxLogRound(y));
    open.p.push(force);
    open.dt.push(Math.round(performance.now() - open.startedAt));
}

/** The stroke is done; `extra` carries what only this kind of stroke has. */
function __mpxLogClose(extra) {
    const open = __mpxLogOpenStroke;
    __mpxLogOpenStroke = null;
    if (!open || !__mpxLogLines || !open.x.length) return;
    const record = Object.assign(open.record, extra || {});
    record.t1 = __mpxLogClock();
    record.x = open.x;
    record.y = open.y;
    if (open.pressed) record.p = open.p;
    record.dt = open.dt;
    __mpxLogLines.push(JSON.stringify(record));
    __mpxLogCount += 1;
}

/** A whole shape laid in one go (the agent's erase and gradient). */
function __mpxLogShape(tool, by, points, extra) {
    __mpxLogOpen(tool, by, null);
    for (const point of points) __mpxLogPoint(point[0], point[1], 1);
    __mpxLogClose(extra);
}

/** Something that changes the picture without a stroke: undo, redo, clear. */
function __mpxLogEvent(kind, extra) {
    if (!__mpxLogLines) return;
    __mpxLogLines.push(JSON.stringify(Object.assign({ k: kind, t: __mpxLogClock() }, extra || {})));
}

/** The recording ends: hand over its log as NDJSON text ('' when none was kept). */
function __mpxLogTake() {
    const lines = __mpxLogLines;
    __mpxLogLines = null;
    __mpxLogOpenStroke = null;
    if (!lines) return '';
    lines.push(JSON.stringify({ k: 'end', t: __mpxLogClock(), strokes: __mpxLogCount }));
    return lines.join('\n') + '\n';
}
