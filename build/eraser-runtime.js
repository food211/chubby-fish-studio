// Erasing. One base (begin, apply, end) rubs pixels out of the active layer; the agent's
// erase op, a script's erase() and the panel's eraser button all go through it.
//
// A layer is straight RGBA, so erasing only lowers alpha: what lies below, or the paper,
// shows through. A shape is a closed outline, or a path with a width (a dragged eraser);
// its antialiased coverage is how much alpha goes, so the edge is as smooth as a brush's.
// A selection, when one is set, limits it like any stroke.

// A closed outline as { outline: [[x, y], …] }, or a line as { path: [[x, y], …], size },
// in canvas pixels; a line with no size is as wide as the brush.
function __mpxEraseBegin() {
    const paint = __mpxPainter();
    if (!paint || isDrawing || __mpxAgentPainting || !__mpxCanPaint()) return null;
    const state = __mpxLayerState(paint);
    __mpxRefreshLayerHistoryTip(paint);
    const layer = state.layers.find(item => item.id === state.active);
    const { width, height } = paint.canvas;
    return {
        paint, state, layer, width, height,
        // Worked on as a copy: history tiles point into the buffer the layer holds now.
        pixels: layer.pixels ? new Uint8Array(layer.pixels) : null,
        selection: __mpxMask && layer.pixels
            ? __mpxRasterOutline(__mpxMask.map(([x, y]) => [x * width, y * height]), width, height)
                .getContext('2d').getImageData(0, 0, width, height).data
            : null,
        erased: 0,
    };
}

function __mpxEraseApply(work, shape) {
    if (!work.pixels) return 0;
    const points = shape.outline || shape.path;
    if (!Array.isArray(points) || !points.length) return 0;
    const wide = Math.max(1, Number(shape.size) || brushSize);
    const reach = shape.outline ? 1 : wide / 2 + 1;
    const x0 = Math.max(0, Math.floor(Math.min(...points.map(p => p[0])) - reach));
    const y0 = Math.max(0, Math.floor(Math.min(...points.map(p => p[1])) - reach));
    const x1 = Math.min(work.width, Math.ceil(Math.max(...points.map(p => p[0])) + reach));
    const y1 = Math.min(work.height, Math.ceil(Math.max(...points.map(p => p[1])) + reach));
    if (x1 <= x0 || y1 <= y0) return 0;
    const raster = document.createElement('canvas');
    raster.width = x1 - x0;
    raster.height = y1 - y0;
    const ctx = raster.getContext('2d');
    ctx.translate(-x0, -y0);
    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i][0], points[i][1]);
    if (shape.outline) {
        ctx.closePath();
        ctx.fill('evenodd');
    } else {
        // A single point is a dab: a zero-length line with round caps.
        if (points.length === 1) ctx.lineTo(points[0][0], points[0][1]);
        ctx.lineWidth = wide;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();
    }
    const cover = ctx.getImageData(0, 0, raster.width, raster.height).data;
    const { pixels, selection, width } = work;
    let changed = 0;
    for (let y = 0; y < raster.height; y++) {
        for (let x = 0; x < raster.width; x++) {
            let amount = cover[(y * raster.width + x) * 4 + 3];
            if (!amount) continue;
            const at = ((y0 + y) * width + x0 + x) * 4;
            if (selection) amount = Math.round(amount * selection[at + 3] / 255);
            const alpha = pixels[at + 3];
            if (!amount || !alpha) continue;
            const left = Math.round(alpha * (255 - amount) / 255);
            pixels[at + 3] = left;
            if (!left) pixels[at] = pixels[at + 1] = pixels[at + 2] = 0;
            changed += 1;
        }
    }
    if (!changed) return 0;
    if (!work.erased) {
        // Wet paint and run-off under an eraser would flow back over what was rubbed out.
        work.paint.clearWetHeatmap();
        work.paint.clearDepositHeatmap();
        if (work.paint._dripParticles) work.paint._dripParticles.length = 0;
    }
    work.erased += changed;
    work.paint.writeFromPixels(pixels, work.width, work.height);
    work.paint.flush();
    return changed;
}

// Returns how many pixels changed; nothing changed means no undo step.
function __mpxEraseEnd(work, joinsPrevious) {
    if (!work.erased) return 0;
    work.layer.pixels = work.pixels;
    work.state.generation = (work.state.generation || 0) + 1;
    __mpxFoldInto = joinsPrevious ? __mpxLastAgentStep : null;
    work.paint.pushHistoryFrame();
    updateHistoryButtons();
    saveCanvasToStorage();
    return work.erased;
}

// The agent's erase: one shape, one undo step or part of its previous one.
function __mpxErase(shape, options) {
    const work = __mpxEraseBegin();
    if (!work) return { ok: false, reason: 'layer-unavailable' };
    __mpxEraseApply(work, shape);
    const erased = __mpxEraseEnd(work, Boolean(options && options.joinsPrevious === true));
    if (erased) __mpxLastAgentStep = __mpxHistoryTip(work.paint);
    return { ok: true, erased };
}

// The panel's eraser: a tool button beside smudge. While it is on, a drag on the canvas
// rubs out along the pointer at the current brush size, as one undo step per drag.
let __mpxEraserOn = false;
let __mpxEraserDrag = null;
const __mpxEraserButton = (() => {
    const smudge = document.getElementById('smudgeBtn');
    if (!smudge) throw new Error('Eraser: the tool row is missing');
    const button = document.createElement('button');
    button.id = 'mpxEraserBtn';
    button.className = 'tool-btn';
    button.type = 'button';
    button.title = I18N.getLang() === 'zh' ? '橡皮擦' : 'Eraser';
    // Bootstrap Icons "eraser-fill" (MIT, see docs/CREDITS.md)
    button.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 16 16" fill="white"><path d="M8.086 2.207a2 2 0 0 1 2.828 0l3.879 3.879a2 2 0 0 1 0 2.828l-5.5 5.5A2 2 0 0 1 7.879 15H5.12a2 2 0 0 1-1.414-.586l-2.5-2.5a2 2 0 0 1 0-2.828zm.66 11.34L3.453 8.254 1.914 9.793a1 1 0 0 0 0 1.414l2.5 2.5a1 1 0 0 0 .707.293H7.88a1 1 0 0 0 .707-.293z"/></svg>';
    smudge.after(button);
    button.addEventListener('click', () => __mpxSetEraser(!__mpxEraserOn));
    // Picking any other tool puts the eraser down.
    for (const id of ['brushBtn', 'smudgeBtn', 'eyedropperBtn', 'rectSelectBtn']) {
        const other = document.getElementById(id);
        if (other) other.addEventListener('click', () => __mpxSetEraser(false));
    }
    return button;
})();

// The eraser's own cursor: a ring exactly as wide as what a dab rubs out. The app's brush
// cursor shows the brush's mark, which is neither the eraser's shape nor its size.
const __mpxEraserRing = (() => {
    const brushCursor = document.getElementById('brushCursor');
    if (!brushCursor) throw new Error('Eraser: the canvas cursor is missing');
    const ring = document.createElement('div');
    ring.setAttribute('aria-hidden', 'true');
    ring.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none;display:none;will-change:transform;'
        + 'box-sizing:border-box;border-radius:50%;border:1px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,0.65), inset 0 0 0 1px rgba(0,0,0,0.65);';
    brushCursor.after(ring);
    return ring;
})();

function __mpxEraserCursor(event) {
    const rect = mixCanvas.getBoundingClientRect();
    const zoom = typeof getCurrentZoom === 'function' ? getCurrentZoom() : 1;
    const wide = Math.max(3, brushSize * (rect.width / mixCanvas.width) / zoom);
    __mpxEraserRing.style.width = __mpxEraserRing.style.height = wide + 'px';
    __mpxEraserRing.style.transform = `translate(${(event.clientX - rect.left) / zoom - wide / 2}px, ${(event.clientY - rect.top) / zoom - wide / 2}px)`;
    __mpxEraserRing.style.display = 'block';
    document.getElementById('brushCursor').style.display = 'none';
    mixCanvas.style.cursor = 'none';
}

function __mpxSetEraser(on) {
    __mpxEraserOn = Boolean(on);
    __mpxEraserButton.classList.toggle('active', __mpxEraserOn);
    if (__mpxEraserOn) {
        document.getElementById('brushBtn').classList.remove('active');
        document.getElementById('smudgeBtn').classList.remove('active');
        document.getElementById('brushCursor').style.display = 'none';
    } else {
        __mpxEraserRing.style.display = 'none';
        syncToolModeButtons();
    }
}

function __mpxEraserPoint(event) {
    const rect = mixCanvas.getBoundingClientRect();
    return [(event.clientX - rect.left) * (mixCanvas.width / rect.width),
        (event.clientY - rect.top) * (mixCanvas.height / rect.height)];
}

// Capture phase on the canvas itself: these run before the app's own brush handlers,
// which must not also paint while the eraser is held.
mixCanvas.addEventListener('pointerdown', (event) => {
    if (!__mpxEraserOn || event.button !== 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (__mpxEraserDrag) return;
    const work = __mpxEraseBegin();
    if (!work) return;
    const at = __mpxEraserPoint(event);
    __mpxEraserCursor(event);
    __mpxEraserDrag = { work, pointer: event.pointerId, last: at };
    try { mixCanvas.setPointerCapture(event.pointerId); } catch (_error) {}
    __mpxEraseApply(work, { path: [at], size: brushSize });
}, true);
mixCanvas.addEventListener('pointermove', (event) => {
    if (!__mpxEraserOn && !__mpxEraserDrag) return;
    // Hovering or dragging, the pointer is the eraser's: the app would draw its brush cursor.
    event.preventDefault();
    event.stopImmediatePropagation();
    __mpxEraserCursor(event);
    const drag = __mpxEraserDrag;
    if (!drag || event.pointerId !== drag.pointer) return;
    const at = __mpxEraserPoint(event);
    __mpxEraseApply(drag.work, { path: [drag.last, at], size: brushSize });
    drag.last = at;
}, true);
for (const type of ['pointerup', 'pointercancel']) {
    mixCanvas.addEventListener(type, (event) => {
        const drag = __mpxEraserDrag;
        if (!drag || event.pointerId !== drag.pointer) return;
        event.stopImmediatePropagation();
        __mpxEraserDrag = null;
        try { mixCanvas.releasePointerCapture(event.pointerId); } catch (_error) {}
        __mpxEraseEnd(drag.work, false);
    }, true);
}
mixCanvas.addEventListener('pointerleave', () => { __mpxEraserRing.style.display = 'none'; }, true);
