// Direct edits to the active layer's pixels: rubbing out, and laying a gradient. One base
// (begin, apply, end) does both; the agent's erase and gradient ops, a script's erase() and
// fillGradient(), and the panel's eraser button all go through it.
//
// A layer is straight RGBA. Erasing only lowers alpha, so what lies below, or the paper,
// shows through; ink is laid "over" what the layer holds. A shape is a closed outline, or
// a path with a width (a dragged eraser); its antialiased coverage is how much of the edit
// lands, so the edge is as smooth as a brush's. A selection, when one is set, limits it
// like any stroke.

// A closed outline as { outline: [[x, y], …] }, or a line as { path: [[x, y], …], size },
// in canvas pixels; a line with no size is as wide as the brush.
function __mpxEditBegin() {
    const paint = __mpxPainter();
    if (!paint || __mpxHandBusy() || __mpxAgentPainting || !__mpxCanPaint()) return null;
    const state = __mpxLayerState(paint);
    __mpxRefreshLayerHistoryTip(paint);
    const layer = state.layers.find(item => item.id === state.active);
    const { width, height } = paint.canvas;
    return {
        paint, state, layer, width, height,
        // Worked on as a copy: history tiles point into the buffer the layer holds now.
        pixels: layer.pixels ? new Uint8ClampedArray(layer.pixels) : null,
        selection: __mpxMask
            ? __mpxRasterOutline(__mpxMask.map(([x, y]) => [x * width, y * height]), width, height)
                .getContext('2d').getImageData(0, 0, width, height).data
            : null,
        erased: 0,
    };
}

// Without ink the shape is rubbed out; with ink(x, y, into), which writes that pixel's
// colour as bytes into `into`, it is filled.
function __mpxEditApply(work, shape, ink) {
    if (!work.pixels) {
        if (!ink) return 0;
        work.pixels = new Uint8ClampedArray(work.width * work.height * 4);
    }
    const points = shape.outline || shape.path;
    if (!Array.isArray(points) || !points.length) return 0;
    // The picture is about to change without a brush stroke: the recorder must look.
    __mpxRecorder.poke();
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
    const rgb = [0, 0, 0];
    let changed = 0;
    for (let y = 0; y < raster.height; y++) {
        for (let x = 0; x < raster.width; x++) {
            let amount = cover[(y * raster.width + x) * 4 + 3];
            if (!amount) continue;
            const at = ((y0 + y) * width + x0 + x) * 4;
            if (selection) amount = Math.round(amount * selection[at + 3] / 255);
            const alpha = pixels[at + 3];
            if (!amount) continue;
            if (ink) {
                ink(x0 + x + 0.5, y0 + y + 0.5, rgb);
                const a = amount / 255;
                const under = alpha / 255 * (1 - a);
                const total = a + under;
                for (let c = 0; c < 3; c++) pixels[at + c] = Math.round((rgb[c] * a + pixels[at + c] * under) / total);
                pixels[at + 3] = Math.round(total * 255);
                changed += 1;
                continue;
            }
            if (!alpha) continue;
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
function __mpxEditEnd(work, joinsPrevious) {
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
    __mpxAgentFold(Boolean(options && options.joinsPrevious === true));
    const work = __mpxEditBegin();
    if (!work) return { ok: false, reason: 'layer-unavailable' };
    __mpxEditApply(work, shape);
    const erased = __mpxEditEnd(work, Boolean(options && options.joinsPrevious === true));
    if (erased) __mpxLogShape('erase', 'agent', shape.outline || shape.path, shape.outline ? { fill: true } : { size: shape.size });
    if (erased) __mpxLastAgentStep = __mpxHistoryTip(work.paint);
    return { ok: true, erased };
}

// The colours of a gradient, 256 steps from the first stop to the last, mixed by the same
// KM pigment model the brush mixes with: halfway between blue and yellow is the green the
// two paints make, not the grey their RGB average is.
function __mpxKmRamp(paint, colors) {
    const gl = paint.gl;
    const STEPS = 256;
    if (!paint._mpxRamp) {
        const brushShader = paint._buildFragmentShader();
        const spectral = brushShader.slice(brushShader.indexOf('const mat3 XYZ_TO_RGB'), brushShader.indexOf('void main()'));
        const vs = paint.createShader(gl.VERTEX_SHADER, `#version 300 es
            in vec2 a_pos;
            void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`);
        const fs = paint.createShader(gl.FRAGMENT_SHADER, `#version 300 es
            precision highp float;
            precision highp sampler3D;
            uniform sampler3D u_lut;
            uniform vec3 u_from;
            uniform vec3 u_to;
            out vec4 color;
            ${spectral}
            void main() {
                float t = (gl_FragCoord.x - 0.5) / ${(STEPS - 1).toFixed(1)};
                color = vec4(km_mix(u_from, u_to, t), 1.0);
            }`);
        if (!vs || !fs) throw new Error('Gradient shader compilation failed');
        const program = paint.createProgram(vs, fs);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        if (!program) throw new Error('Gradient program link failed');
        const texture = paint.createEmptyTexture(STEPS, 1);
        const framebuffer = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        paint._mpxRamp = { program, framebuffer, texture };
    }
    const { program, framebuffer } = paint._mpxRamp;
    gl.useProgram(program);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.viewport(0, 0, STEPS, 1);
    paint._disableAllVertexAttribs();
    const pos = gl.getAttribLocation(program, 'a_pos');
    gl.bindBuffer(gl.ARRAY_BUFFER, paint._blitBuffer);
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_3D, paint.textures.lut);
    gl.uniform1i(gl.getUniformLocation(program, 'u_lut'), 2);
    const blending = gl.isEnabled(gl.BLEND);
    gl.disable(gl.BLEND);
    // One strip per pair of neighbouring stops, then the ramp reads across them.
    const unit = (hex) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
    const strips = [];
    for (let i = 0; i + 1 < colors.length; i++) {
        gl.uniform3fv(gl.getUniformLocation(program, 'u_from'), unit(colors[i]));
        gl.uniform3fv(gl.getUniformLocation(program, 'u_to'), unit(colors[i + 1]));
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        const strip = new Uint8Array(STEPS * 4);
        gl.readPixels(0, 0, STEPS, 1, gl.RGBA, gl.UNSIGNED_BYTE, strip);
        strips.push(strip);
    }
    if (blending) gl.enable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, paint.canvas.width, paint.canvas.height);
    const ramp = new Uint8Array(STEPS * 3);
    for (let k = 0; k < STEPS; k++) {
        const along = k / (STEPS - 1) * strips.length;
        const index = Math.min(strips.length - 1, Math.floor(along));
        const at = Math.round((along - index) * (STEPS - 1)) * 4;
        ramp.set(strips[index].subarray(at, at + 3), k * 3);
    }
    return ramp;
}

// The agent's gradient fill: a closed outline filled with colours running from `from` to
// `to` (linear), or outward from `center` to `radius` (radial; a pair is an ellipse).
function __mpxGradient(outline, gradient, options) {
    const colors = gradient && Array.isArray(gradient.colors) ? gradient.colors : [];
    if (colors.length < 2 || !colors.every(color => /^#[0-9a-f]{6}$/i.test(color))) throw new Error('A gradient needs two or more #RRGGBB colours');
    __mpxAgentFold(Boolean(options && options.joinsPrevious === true));
    const work = __mpxEditBegin();
    if (!work) return { ok: false, reason: 'layer-unavailable' };
    const ramp = __mpxKmRamp(work.paint, colors);
    let along;
    if (gradient.center) {
        const [cx, cy] = gradient.center;
        const [rx, ry] = Array.isArray(gradient.radius) ? gradient.radius : [gradient.radius, gradient.radius];
        along = (x, y) => Math.hypot((x - cx) / rx, (y - cy) / ry);
    } else {
        const [x0, y0] = gradient.from;
        const dx = gradient.to[0] - x0;
        const dy = gradient.to[1] - y0;
        const span = dx * dx + dy * dy;
        along = (x, y) => ((x - x0) * dx + (y - y0) * dy) / span;
    }
    __mpxEditApply(work, { outline }, (x, y, into) => {
        const at = Math.round(Math.min(1, Math.max(0, along(x, y))) * 255) * 3;
        into[0] = ramp[at]; into[1] = ramp[at + 1]; into[2] = ramp[at + 2];
    });
    const filled = __mpxEditEnd(work, Boolean(options && options.joinsPrevious === true));
    if (filled) __mpxLogShape('gradient', 'agent', outline, { fill: true, gradient });
    if (filled) __mpxLastAgentStep = __mpxHistoryTip(work.paint);
    return { ok: true, filled };
}

// The panel's eraser: a tool button beside smudge. While it is on, a drag on the canvas
// rubs out along the pointer at the current brush size, as one undo step per drag.
let __mpxEraserOn = false;
let __mpxEraserDrag = null;
// The user's hand is on the canvas: a brush stroke, or an eraser drag, which works on a
// copy of the layer until it lifts. Nothing else may change the layers meanwhile, or the
// drag would write its copy over that change.
function __mpxHandBusy() { return isDrawing || __mpxEraserDrag !== null; }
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
    const work = __mpxEditBegin();
    if (!work) return;
    const at = __mpxEraserPoint(event);
    __mpxEraserCursor(event);
    __mpxEraserDrag = { work, pointer: event.pointerId, last: at };
    __mpxLogOpen('erase', 'user', null);
    __mpxLogPoint(at[0], at[1], 1);
    try { mixCanvas.setPointerCapture(event.pointerId); } catch (_error) {}
    for (const path of __mpxEchoPaths([at])) __mpxEditApply(work, { path, size: brushSize });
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
    for (const path of __mpxEchoPaths([drag.last, at])) __mpxEditApply(drag.work, { path, size: brushSize });
    drag.last = at;
    __mpxLogPoint(at[0], at[1], 1);
}, true);
for (const type of ['pointerup', 'pointercancel']) {
    mixCanvas.addEventListener(type, (event) => {
        const drag = __mpxEraserDrag;
        if (!drag || event.pointerId !== drag.pointer) return;
        event.stopImmediatePropagation();
        __mpxEraserDrag = null;
        try { mixCanvas.releasePointerCapture(event.pointerId); } catch (_error) {}
        __mpxEditEnd(drag.work, false);
        __mpxLogClose({ size: brushSize });
    }, true);
}
mixCanvas.addEventListener('pointerleave', () => { __mpxEraserRing.style.display = 'none'; }, true);

// E picks the eraser up and, pressed again, puts it down. While it is held, the app's own
// tool keys put it down first, and Shift does not borrow the smudge tool.
document.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    const key = String(event.key).toLowerCase();
    if (key === 'e') {
        if (__mpxEraserDrag) return;
        if (!__mpxEraserOn && isEyedropperMode) document.getElementById('eyedropperBtn').click();
        __mpxSetEraser(!__mpxEraserOn);
        event.stopImmediatePropagation();
    } else if (__mpxEraserOn && key === 'shift') {
        event.stopImmediatePropagation();
    } else if (__mpxEraserOn && key === 'b') {
        __mpxSetEraser(false);
        // Already the brush underneath: the app would read a second B as "back to the last tool".
        if (currentTool === 'brush') event.stopImmediatePropagation();
    } else if (__mpxEraserOn && (key === 's' || key === 'i')) {
        __mpxSetEraser(false);
    }
}, true);
