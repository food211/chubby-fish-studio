// ===================== symmetry ruler (the hand's) =====================
// While a ruler is out, every stamp the user's brush, smudge or eraser lays is laid again
// at each mirrored or turned place. The places come from symmetry.js, the same file the
// host repeats the agent's script strokes with. The agent's own strokes are not repeated
// here: a script asks for symmetry itself, and a ruler left out on the panel must not
// silently multiply what it paints.

const __MPX_SYM_MODES = ['off', 'lr', 'ud', 'cross', 'turn'];
// angle turns the whole ruler, in degrees clockwise from upright.
const __mpxSym = { mode: 'off', center: null, count: 6, mirror: true, angle: 0 };
let __mpxEchoes = [];
let __mpxEchoing = false;

function __mpxSymCenter() {
    const { width, height } = mixCanvas;
    const center = __mpxSym.center || [width / 2, height / 2];
    return [Math.max(0, Math.min(width, center[0])), Math.max(0, Math.min(height, center[1]))];
}

/** The rulers that are out, in symmetry.js's own words; none when the tool is off. */
function __mpxSymmetryRulers() {
    const [cx, cy] = __mpxSymCenter();
    const turned = __mpxSym.angle;
    // Upright, a ruler is written the short way; turned, as a line through the centre.
    const upright = turned ? { through: [cx, cy], angle: 90 + turned } : { x: cx };
    const level = turned ? { through: [cx, cy], angle: turned } : { y: cy };
    if (__mpxSym.mode === 'lr') return [upright];
    if (__mpxSym.mode === 'ud') return [level];
    if (__mpxSym.mode === 'cross') return [upright, level];
    if (__mpxSym.mode === 'turn') {
        return [{ center: [cx, cy], count: __mpxSym.count, mirror: __mpxSym.mirror, ...(turned ? { angle: 90 + turned } : {}) }];
    }
    return [];
}

/** Lay one stamp again at every other place; `draw` gets the stamp's two points moved. */
function __mpxEcho(x, y, px, py, draw) {
    if (__mpxEchoing || __mpxAgentPainting || !__mpxEchoes.length) return;
    __mpxEchoing = true;
    try {
        for (const matrix of __mpxEchoes) {
            const [ex, ey] = symmetryPoint(matrix, x, y);
            const [epx, epy] = symmetryPoint(matrix, px, py);
            draw(ex, ey, epx, epy);
        }
    } finally {
        __mpxEchoing = false;
    }
}

/** A path and its copies, for tools that work on whole paths (the eraser). */
function __mpxEchoPaths(path) {
    return [path, ...__mpxEchoes.map(matrix => path.map(([x, y]) => symmetryPoint(matrix, x, y)))];
}

// ---- what the user sees: guide lines over the canvas, a handle at the centre ----

const __mpxSymGuide = (() => {
    const brushCursor = document.getElementById('brushCursor');
    if (!brushCursor) throw new Error('Symmetry ruler: the canvas cursor is missing');
    const guide = window.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    guide.setAttribute('aria-hidden', 'true');
    guide.setAttribute('preserveAspectRatio', 'none');
    guide.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none;display:none;overflow:hidden;';
    brushCursor.after(guide);
    return guide;
})();

const __mpxSymHandle = (() => {
    const handle = document.createElement('div');
    handle.title = I18N.getLang() === 'zh' ? '拖动：移动对称中心' : 'Drag to move the centre of symmetry';
    handle.style.cssText = 'position:absolute;top:0;left:0;width:14px;height:14px;margin:-7px 0 0 -7px;display:none;cursor:move;'
        + 'box-sizing:border-box;border-radius:50%;background:#4f9cf7;border:2px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,0.6);touch-action:none;';
    __mpxSymGuide.after(handle);
    let dragging = null;
    handle.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        event.stopPropagation();
        dragging = event.pointerId;
        handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener('pointermove', (event) => {
        if (event.pointerId !== dragging) return;
        const rect = mixCanvas.getBoundingClientRect();
        __mpxSym.center = [(event.clientX - rect.left) * (mixCanvas.width / rect.width),
            (event.clientY - rect.top) * (mixCanvas.height / rect.height)];
        __mpxSymmetryChanged();
    });
    for (const type of ['pointerup', 'pointercancel']) {
        handle.addEventListener(type, (event) => { if (event.pointerId === dragging) dragging = null; });
    }
    return handle;
})();

// A second handle out along the ruler: dragging it round the centre turns the ruler.
const __MPX_SYM_ARM = 64;
const __mpxSymTurner = (() => {
    const turner = document.createElement('div');
    turner.title = I18N.getLang() === 'zh' ? '拖动：旋转对称尺（按住 Shift 每 15° 一档）' : 'Drag to turn the ruler (hold Shift for 15° steps)';
    turner.style.cssText = 'position:absolute;top:0;left:0;width:12px;height:12px;margin:-6px 0 0 -6px;display:none;cursor:grab;'
        + 'box-sizing:border-box;border-radius:50%;background:#fff;border:2px solid #4f9cf7;box-shadow:0 0 0 1px rgba(0,0,0,0.6);touch-action:none;';
    __mpxSymHandle.after(turner);
    let dragging = null;
    turner.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        event.stopPropagation();
        dragging = event.pointerId;
        turner.setPointerCapture(event.pointerId);
    });
    turner.addEventListener('pointermove', (event) => {
        if (event.pointerId !== dragging) return;
        const rect = mixCanvas.getBoundingClientRect();
        const [cx, cy] = __mpxSymCenter();
        const dx = event.clientX - (rect.left + (cx / mixCanvas.width) * rect.width);
        const dy = event.clientY - (rect.top + (cy / mixCanvas.height) * rect.height);
        if (Math.hypot(dx, dy) < 4) return;
        const step = event.shiftKey ? 15 : 1;
        __mpxSetSymAngle(Math.round(((Math.atan2(dy, dx) * 180) / Math.PI + 90) / step) * step);
    });
    for (const type of ['pointerup', 'pointercancel']) {
        turner.addEventListener(type, (event) => { if (event.pointerId === dragging) dragging = null; });
    }
    return turner;
})();

/** Turn the ruler; kept within -180..180 so the number reads the way it was turned. */
function __mpxSetSymAngle(degrees) {
    const wanted = Number(degrees);
    if (!Number.isFinite(wanted)) return;
    __mpxSym.angle = ((((Math.round(wanted) + 180) % 360) + 360) % 360) - 180;
    __mpxSymmetryChanged();
}

function __mpxSymDraw() {
    const on = __mpxSym.mode !== 'off';
    __mpxSymGuide.style.display = on ? 'block' : 'none';
    __mpxSymHandle.style.display = on ? 'block' : 'none';
    __mpxSymTurner.style.display = on ? 'block' : 'none';
    if (!on) return;
    const rect = mixCanvas.getBoundingClientRect();
    const zoom = typeof getCurrentZoom === 'function' ? getCurrentZoom() : 1;
    const wide = rect.width / zoom;
    const high = rect.height / zoom;
    const { width, height } = mixCanvas;
    __mpxSymGuide.style.width = wide + 'px';
    __mpxSymGuide.style.height = high + 'px';
    __mpxSymGuide.setAttribute('viewBox', `0 0 ${width} ${height}`);
    const [cx, cy] = __mpxSymCenter();
    const far = 2 * (width + height);
    // Each entry is an angle in degrees and whether the line runs both ways from the centre.
    const lines = [];
    const turned = __mpxSym.angle;
    if (__mpxSym.mode === 'lr' || __mpxSym.mode === 'cross') lines.push([90 + turned, true]);
    if (__mpxSym.mode === 'ud' || __mpxSym.mode === 'cross') lines.push([turned, true]);
    if (__mpxSym.mode === 'turn') {
        const { count, mirror } = __mpxSym;
        if (mirror) for (let k = 0; k < count; k += 1) lines.push([90 + turned + (k * 180) / count, true]);
        else for (let k = 0; k < count; k += 1) lines.push([-90 + turned + (k * 360) / count, false]);
    }
    const thin = Math.max(1, width / wide);
    __mpxSymGuide.innerHTML = lines.map(([degrees, both]) => {
        const dx = Math.cos((degrees * Math.PI) / 180) * far;
        const dy = Math.sin((degrees * Math.PI) / 180) * far;
        const from = both ? `${cx - dx},${cy - dy}` : `${cx},${cy}`;
        const d = `M${from} L${cx + dx},${cy + dy}`;
        return `<path d="${d}" stroke="rgba(0,0,0,0.55)" stroke-width="${thin * 2.5}" fill="none"/>`
            + `<path d="${d}" stroke="#7fb8ff" stroke-width="${thin}" stroke-dasharray="${thin * 6} ${thin * 4}" fill="none"/>`;
    }).join('');
    const hx = (cx / width) * wide;
    const hy = (cy / height) * high;
    __mpxSymHandle.style.transform = `translate(${hx}px, ${hy}px)`;
    const up = ((turned - 90) * Math.PI) / 180;
    __mpxSymTurner.style.transform = `translate(${hx + Math.cos(up) * __MPX_SYM_ARM}px, ${hy + Math.sin(up) * __MPX_SYM_ARM}px)`;
}

// ---- the tool button and its small menu ----

const __mpxSymUi = (() => {
    const eraser = document.getElementById('mpxEraserBtn');
    if (!eraser) throw new Error('Symmetry ruler: the tool row is missing');
    const zh = I18N.getLang() === 'zh';
    const word = (en, cn) => (zh ? cn : en);
    const button = document.createElement('button');
    button.id = 'mpxSymmetryBtn';
    button.className = 'tool-btn';
    button.type = 'button';
    button.title = word('Symmetry ruler', '对称尺');
    button.setAttribute('aria-haspopup', 'true');
    button.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="white" stroke-width="1.3" stroke-linejoin="round">'
        + '<path d="M8 1v14" stroke-dasharray="2 1.6"/><path d="M6 4.5 1.5 11.5H6z" fill="white"/><path d="M10 4.5l4.5 7H10z"/></svg>';
    eraser.after(button);

    const menu = document.createElement('div');
    menu.id = 'mpxSymmetryMenu';
    menu.hidden = true;
    menu.style.cssText = 'position:absolute;top:8px;left:8px;z-index:20;padding:8px;border-radius:8px;font-size:12px;line-height:1.4;'
        + 'background:var(--panel, #252729);color:var(--text, #e8e8e8);border:1px solid rgba(255,255,255,0.14);box-shadow:0 6px 20px rgba(0,0,0,0.45);max-width:260px;';
    const names = {
        off: word('Off', '关'), lr: word('Left-right', '左右'), ud: word('Top-bottom', '上下'),
        cross: word('Both', '十字'), turn: word('Around', '放射'),
    };
    const chip = 'padding:3px 8px;margin:0 4px 4px 0;border-radius:5px;border:1px solid rgba(255,255,255,0.18);background:transparent;color:inherit;font:inherit;cursor:pointer;';
    menu.innerHTML = `<div data-sym-modes>${__MPX_SYM_MODES.map(mode => `<button type="button" data-sym-mode="${mode}" style="${chip}">${names[mode]}</button>`).join('')}</div>`
        + `<div data-sym-turn style="margin:2px 0 6px;"><label>${word('Copies', '份数')} <input type="number" data-sym-count min="2" max="16" step="1" style="width:46px;font:inherit;"></label>`
        + ` <label style="margin-left:8px;"><input type="checkbox" data-sym-mirror> ${word('Mirror each', '每份再镜像')}</label></div>`
        + `<div style="margin:2px 0 6px;"><label>${word('Angle', '角度')} <input type="number" data-sym-angle min="-180" max="180" step="1" style="width:52px;font:inherit;">°</label></div>`
        + `<button type="button" data-sym-recenter style="${chip}">${word('Centre and straighten', '回到中心并摆正')}</button>`
        + `<div style="opacity:0.7;margin-top:2px;">${word('Drag the blue dot on the canvas to move the centre, the white dot to turn the ruler. Lines are guides only: they are not painted, saved or recorded.', '拖动画布上的蓝点移动对称中心，拖白点旋转对称尺。线只是参考，不会画进画里，也不会被保存或录下来。')}</div>`;
    __mpxSymHandle.after(menu);

    const count = menu.querySelector('[data-sym-count]');
    const mirror = menu.querySelector('[data-sym-mirror]');
    const angle = menu.querySelector('[data-sym-angle]');
    function refresh() {
        for (const option of menu.querySelectorAll('[data-sym-mode]')) {
            const chosen = option.dataset.symMode === __mpxSym.mode;
            option.setAttribute('aria-pressed', String(chosen));
            option.style.background = chosen ? '#2f5d8f' : 'transparent';
        }
        menu.querySelector('[data-sym-turn]').style.display = __mpxSym.mode === 'turn' ? 'block' : 'none';
        count.value = String(__mpxSym.count);
        mirror.checked = __mpxSym.mirror;
        // Not while it is being typed in: rewriting the box would fight the typing.
        if (bodyOf(angle) !== angle) angle.value = String(__mpxSym.angle);
        button.classList.toggle('active', __mpxSym.mode !== 'off');
    }
    for (const option of menu.querySelectorAll('[data-sym-mode]')) {
        option.addEventListener('click', () => { __mpxSym.mode = option.dataset.symMode; __mpxSymmetryChanged(); });
    }
    count.addEventListener('change', () => {
        const wanted = Math.round(Number(count.value));
        __mpxSym.count = Number.isFinite(wanted) ? Math.max(2, Math.min(16, wanted)) : __mpxSym.count;
        __mpxSymmetryChanged();
    });
    mirror.addEventListener('change', () => { __mpxSym.mirror = mirror.checked; __mpxSymmetryChanged(); });
    const bodyOf = (node) => node.getRootNode().activeElement;
    angle.addEventListener('input', () => __mpxSetSymAngle(angle.value));
    angle.addEventListener('change', () => { angle.value = String(__mpxSym.angle); });
    menu.querySelector('[data-sym-recenter]').addEventListener('click', () => {
        __mpxSym.center = null;
        __mpxSym.angle = 0;
        angle.value = '0';
        __mpxSymmetryChanged();
    });
    // The menu must not paint through to the canvas under it.
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'click']) menu.addEventListener(type, event => event.stopPropagation());
    button.addEventListener('click', () => { menu.hidden = !menu.hidden; });
    // Starting to paint puts the menu away.
    // Heard on the way down to the canvas: the eraser's own handler stops the event there.
    mixCanvas.parentNode.addEventListener('pointerdown', (event) => { if (event.target === mixCanvas) menu.hidden = true; }, true);
    return { button, menu, refresh };
})();

/** The rulers changed: work the places out again and redraw the guides. */
function __mpxSymmetryChanged() {
    __mpxEchoes = symmetryTransforms(readSymmetryRulers(__mpxSymmetryRulers()));
    __mpxSymUi.refresh();
    __mpxSymDraw();
}

new ResizeObserver(() => __mpxSymDraw()).observe(mixCanvas);
__mpxSymmetryChanged();
