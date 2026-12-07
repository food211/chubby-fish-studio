// Painting selection in normalised, top-left canvas coordinates. The overlay is DOM
// only; export, recording, sampling and history continue to read the pigment canvas.
let __mpxMask = null;
const __mpxMaskPrograms = new Map();
// The pigment engine reserves units 0–7; a fill clip borrows 8 for one stroke and the
// selection keeps 9 bound while it is active.
const __mpxFillUnit = 8;
const __mpxSelectionUnit = 9;
// Per context, the selection rasterised at drawing-buffer size, and which outline it holds.
const __mpxMaskTextures = new Map();
function __mpxMaskShader(source) {
    if (!/uniform sampler2D (?:u_canvasTexture|u_canvas|u_heatmapTexture|u_heatmap)\s*;/.test(source)) return source;
    return source.replace(/void main\s*\(\s*\)\s*\{/, `
        uniform bool u_mpxMaskActive;
        uniform sampler2D u_mpxMaskClip;
        uniform vec2 u_mpxCanvas;
        uniform bool u_mpxFillActive;
        uniform sampler2D u_mpxFillClip;
        void main() {
            if (u_mpxFillActive) {
                ivec2 pixel = ivec2(gl_FragCoord.xy);
                pixel.y = textureSize(u_mpxFillClip, 0).y - 1 - pixel.y;
                if (texelFetch(u_mpxFillClip, pixel, 0).a < 0.5) discard;
            }
            if (u_mpxMaskActive) {
                vec2 p = gl_FragCoord.xy / u_mpxCanvas;
                p.y = 1.0 - p.y;
                if (texture(u_mpxMaskClip, p).a < 0.5) discard;
            }`);
}
// Draw the outline as a picture once, so the shader reads one texel per fragment instead
// of walking the outline: a curved selection can hold as many points as it needs.
function __mpxRasterOutline(points, width, height) {
    const raster = document.createElement('canvas');
    raster.width = width;
    raster.height = height;
    const ctx = raster.getContext('2d');
    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    for (let i=1; i<points.length; i++) ctx.lineTo(points[i][0], points[i][1]);
    ctx.closePath();
    ctx.fill('evenodd');
    return raster;
}
function __mpxUploadClip(gl, unit, texture, raster) {
    const active = gl.getParameter(gl.ACTIVE_TEXTURE);
    const flip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
    try {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, raster);
    } finally {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flip);
        gl.activeTexture(active);
    }
}
// Bring one context's selection texture in line with the current outline and buffer size.
function __mpxSyncSelection(gl) {
    const held = __mpxMaskTextures.get(gl);
    if (!__mpxMask) {
        if (!held) return;
        const active = gl.getParameter(gl.ACTIVE_TEXTURE);
        gl.activeTexture(gl.TEXTURE0 + __mpxSelectionUnit);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.activeTexture(active);
        gl.deleteTexture(held.texture);
        __mpxMaskTextures.delete(gl);
        return;
    }
    const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
    if (held && held.mask === __mpxMask && held.width === width && held.height === height) return;
    const texture = held?.texture || gl.createTexture();
    __mpxMaskTextures.set(gl, {texture, mask:__mpxMask, width, height});
    __mpxUploadClip(gl, __mpxSelectionUnit, texture,
        __mpxRasterOutline(__mpxMask.map(([x,y]) => [x*width, y*height]), width, height));
}
function __mpxMaskUniforms(gl, program, loc) {
    __mpxSyncSelection(gl);
    const previous = gl.getParameter(gl.CURRENT_PROGRAM);
    gl.useProgram(program);
    gl.uniform1i(loc.fillSampler, __mpxFillUnit);
    gl.uniform1i(loc.maskSampler, __mpxSelectionUnit);
    gl.uniform1i(loc.maskActive, __mpxMask ? 1 : 0);
    if (__mpxMask) gl.uniform2f(loc.canvas, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.useProgram(previous);
}
function __mpxRegisterMask(gl, program) {
    const maskActive = gl.getUniformLocation(program, 'u_mpxMaskActive');
    if (maskActive === null) return;
    const loc = {gl, maskActive, fillSampler:gl.getUniformLocation(program,'u_mpxFillClip'),
        fillActive:gl.getUniformLocation(program,'u_mpxFillActive'), maskSampler:gl.getUniformLocation(program,'u_mpxMaskClip'), canvas:gl.getUniformLocation(program,'u_mpxCanvas')};
    __mpxMaskPrograms.set(program, loc);
    __mpxMaskUniforms(gl, program, loc);
}
// A separate per-stroke mask intersects the user selection.
function __mpxSetFillActive(gl, active) {
    const previous = gl.getParameter(gl.CURRENT_PROGRAM);
    for (const [program, loc] of __mpxMaskPrograms) {
        if (loc.gl !== gl || !gl.isProgram(program)) continue;
        gl.useProgram(program);
        gl.uniform1i(loc.fillActive, active ? 1 : 0);
    }
    gl.useProgram(previous);
}
function __mpxClipFill(gl, points) {
    const raster = __mpxRasterOutline(points, gl.drawingBufferWidth, gl.drawingBufferHeight);
    const unit = gl.getParameter(gl.ACTIVE_TEXTURE);
    gl.activeTexture(gl.TEXTURE0 + __mpxFillUnit);
    const previous = gl.getParameter(gl.TEXTURE_BINDING_2D);
    gl.activeTexture(unit);
    const texture = gl.createTexture();
    function release() {
        __mpxSetFillActive(gl, false);
        const current = gl.getParameter(gl.ACTIVE_TEXTURE);
        gl.activeTexture(gl.TEXTURE0 + __mpxFillUnit);
        gl.bindTexture(gl.TEXTURE_2D, previous);
        gl.deleteTexture(texture);
        gl.activeTexture(current);
    }
    try {
        __mpxUploadClip(gl, __mpxFillUnit, texture, raster);
        __mpxSetFillActive(gl, true);
        return release;
    } catch (error) {
        release();
        throw error;
    }
}
function __mpxSetMask(points) {
    const painter = __mpxPainter();
    if (__mpxMask && painter) {
        painter.clearWetHeatmap();
        painter.clearDepositHeatmap();
        if (painter._dripParticles) painter._dripParticles.length = 0;
    }
    __mpxMask = points;
    for (const [program, loc] of __mpxMaskPrograms) {
        if (!loc.gl.isProgram(program)) __mpxMaskPrograms.delete(program);
        else __mpxMaskUniforms(loc.gl,program,loc);
    }
    for (const gl of __mpxMaskTextures.keys()) {
        if (![...__mpxMaskPrograms.values()].some((loc) => loc.gl === gl)) __mpxMaskTextures.delete(gl);
    }
    const parent = mixCanvas.parentNode;
    parent.querySelector('[data-mpx-selection]')?.remove();
    if (!points) return;
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = mixCanvas.ownerDocument.createElementNS(svgNS,'svg');
    svg.setAttribute('data-mpx-selection','');
    svg.setAttribute('viewBox','0 0 1 1');
    svg.setAttribute('preserveAspectRatio','none');
    svg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:2';
    for (const color of ['white','#443b60']) {
        const edge = mixCanvas.ownerDocument.createElementNS(svgNS,'polygon');
        edge.setAttribute('points',points.map(p=>p.join(',')).join(' '));
        edge.setAttribute('fill','none');edge.setAttribute('stroke',color);
        edge.setAttribute('vector-effect','non-scaling-stroke');
        if (color !== 'white') edge.setAttribute('stroke-dasharray','4 4');
        svg.appendChild(edge);
    }
    parent.appendChild(svg);
}
