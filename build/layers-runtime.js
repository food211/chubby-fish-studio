// Paint passes edit straight RGBA in the active texture pair. Paper is introduced
// only by the final display pass, after all pigment layers have been combined.
function __mpxCoverageShader(source) {
    if (source.includes('vec3 km_mix(') && source.includes('uniform sampler2D u_canvasTexture;')) {
        const patched = source
            .replace('vec3 sampleSmudgeColor(', 'vec4 sampleSmudgeColor(')
            .replace(/vec3 (s0?) = texture\(u_canvasTexture, (uv0?)\)\.rgb;/g,
                'vec4 $1 = texture(u_canvasTexture, $2);')
            .replace(/colorness\((s0?)\)/g, '$1.a')
            .replace(/col \+= (s0?) \*/g, 'col += $1.rgb *')
            .replace(/if \(totalW < 0\.001\) return vec3\(1\.0\);[^\n]*\n\s*return col \/ totalW;/,
                'return vec4(col / max(totalW, 0.001), totalW);')
            .replace(/vec3 activeColor = \(u_isSmudge[\s\S]*?: u_brushColor\.rgb;/, `
            vec4 pigment = u_isSmudge > 0.5
                ? sampleSmudgeColor(v_canvasCoord, u_smudgeSampleRadius, u_smudgeAngle)
                : vec4(u_brushColor.rgb, 1.0);
            vec3 activeColor = pigment.rgb;`)
            .replace('outColor = vec4(clamp(finalColor, 0.0, 1.0), 1.0);', `
            float strength = u_isWatercolor > 0.5
                ? max(0.906 * effectiveMixStrength, 0.77 * pow(0.3, 1.5))
                : effectiveMixStrength;
            float coverage = clamp(aBrush * pigment.a * strength, 0.0, 1.0);
            if (coverage <= 0.0) discard;
            float alpha = coverage + canvasColor.a * (1.0 - coverage);
            // The existing same-layer KM result applies where pigment already
            // exists. Newly covered area contributes the source pigment alone.
            vec3 rgb = clamp(mix(activeColor, finalColor, canvasColor.a / alpha), 0.0, 1.0);
            float layerAlpha = coverage + mpxLayer.a * (1.0 - coverage);
            if (u_mpxView) {
                // canvasColor and rgb are what the layers show: store the colour that,
                // laid plainly over the layers below, shows rgb.
                float opacity = max(u_mpxOpacity, 0.0001);
                vec4 baked = mpxBake(texture(u_mpxBelow, canvasUV), rgb, alpha, layerAlpha * opacity);
                outColor = vec4(baked.rgb, min(baked.a / opacity, 1.0));
            } else outColor = vec4(rgb, layerAlpha);`)
            .replaceAll('texture(u_canvasTexture, ', 'mpxView(');
        const canvasRead = 'vec4 canvasColor = mpxView(canvasUV);';
        if (!patched.includes(canvasRead) || !patched.includes('mpxBake(') || !patched.includes('vec4 sampleSmudgeColor('))
            throw new Error('Brush shader no longer matches the layer view patch');
        const brushCoverage = 'float aBrush = radialFalloff * brushAlpha;';
        const outsideTip = 'if (brushAlpha < 0.01) discard;';
        if (!patched.includes(brushCoverage) || !patched.includes(outsideTip))
            throw new Error('Brush shader no longer matches the smudge patch');
        return patched
            // The wet flow covers the canvas, not a brush tip.
            .replace(outsideTip, 'if (brushAlpha < 0.01 && !u_mpxFlow) discard;')
            .replace(canvasRead, canvasRead + '\n            vec4 mpxLayer = texture(u_canvasTexture, canvasUV);')
            .replace(brushCoverage, brushCoverage + `
            if (u_mpxSmear) {
                // Smudge drags paint: each dab takes the paint one step behind it and
                // mixes it into what lies under the brush. Paint and coverage travel
                // together, so dragging out of a stroke carries the stroke along and
                // dragging bare paper in thins it.
                vec2 pull = u_mpxSmearStep;
                float flow = 1.0;
                vec4 here = mpxView(canvasUV);
                if (u_mpxFlow) {
                    // Wet flow, run over the whole canvas each frame while the paper
                    // dries: paint moves a little where the paper is wet, more the
                    // wetter it is, unevenly as paper fibres take water. Each pixel
                    // pulls from its own direction, and only from paper that is wet too.
                    float wetHere = texture(u_wetHeatmap, canvasUV).r;
                    if (wetHere < 0.02) discard;
                    // The frame sets the direction; a pixel only leans off it a little and
                    // the fibre varies smoothly, so the grain stays fine, not speckled.
                    // The grain belongs to paint soaking into paper: inside full-bodied
                    // paint the pixels flow together, or the mix shimmers as it settles.
                    float grain = 1.0 - smoothstep(0.5, 0.95, here.a);
                    float turn = (mpxHash(floor(v_canvasCoord)) - 0.5) * 1.6 * grain;
                    float fibre = mix(0.5, mpxNoise(v_canvasCoord / 5.0), grain);
                    float c = cos(turn), s = sin(turn);
                    pull = vec2(c * pull.x - s * pull.y, s * pull.x + c * pull.y) * mix(0.7, 1.3, fibre);
                    vec2 wetUV = (v_canvasCoord - pull) / u_resolution;
                    wetUV.y = 1.0 - wetUV.y;
                    float wetThere = texture(u_wetHeatmap, clamp(wetUV, 0.0, 1.0)).r;
                    flow = smoothstep(0.02, 0.2, wetHere) * step(0.02, wetThere) * mix(0.7, 1.3, fibre);
                }
                vec2 sourceUV = (v_canvasCoord - pull) / u_resolution;
                sourceUV.y = 1.0 - sourceUV.y;
                bool inside = sourceUV == clamp(sourceUV, 0.0, 1.0);
                vec4 carried = inside ? mpxView(sourceUV) : here;
                // Paint pushed into thinner paint or bare paper spreads thin as it goes,
                // so a push fades out instead of running on. Within paint as thick as
                // itself nothing is lost, and paper dragged in thins as before.
                // Wet paint thins by the hop instead: paint arrives at a share of what
                // its neighbour holds, so it settles into a halo that pales outwards
                // however long the paper stays wet.
                if (carried.a > here.a) carried.a = u_mpxSmearWet
                    ? max(here.a, carried.a * u_mpxSmearKeep)
                    : here.a + (carried.a - here.a) * u_mpxSmearKeep;
                vec4 layer = texture(u_canvasTexture, canvasUV);
                vec4 layerSource = inside ? texture(u_canvasTexture, sourceUV) : layer;
                // A clean brush pushes with its whole face, easing off only near the rim;
                // the tip texture decides where bristles touch.
                float face = 1.0 - smoothstep(0.6, 1.0, distToCenter / max(u_brushRadius, 0.0001));
                // A wet tip has no dry bristles to streak with.
                float touch = u_mpxSmearWet ? 1.0 : brushAlpha;
                float k = clamp((u_mpxFlow ? flow : touch * face) * u_mpxSmearRate, 0.0, 1.0);
                // Water carries a little paint out of thick paint into wet paper, but
                // thick paint is a store: the thinner paint or paper beside it barely
                // washes it out. That holds for how much paint there is only: colours
                // below still mix both ways by the amounts present, or a hard one-way
                // edge forms wherever two colours differ slightly in body.
                float thin = u_mpxSmearWet && carried.a < here.a ? k * 0.12 : k;
                float alpha = mix(here.a, carried.a, thin);
                float layerAlpha = mix(layer.a, layerSource.a, layerSource.a < layer.a ? thin : k);
                if (alpha <= 0.0 && layer.a <= 0.0) discard;
                // Each paint mixes in proportion to how much of it there is.
                float incoming = k * carried.a;
                float share = incoming / max(incoming + (1.0 - k) * here.a, 0.0001);
                // KM through the LUT does not return a colour mixed with itself exactly;
                // a drag runs a hundred dabs over the same pixels, so near-equal colours
                // mix plainly and only distinct ones go through KM.
                vec3 rgb = mix(here.rgb, carried.rgb, share);
                float distinct = smoothstep(0.02, 0.08, distance(here.rgb, carried.rgb));
                if (distinct > 0.0 && share > 0.0001 && share < 0.9999)
                    rgb = mix(rgb, km_mix(here.rgb, carried.rgb, share), distinct);
                if (u_mpxView) {
                    // Paint dragged off the layers below lands on this layer: it takes
                    // the coverage that, over below, gives the coverage shown, so the
                    // dragged paint keeps its own colour rather than a thinner, darker one.
                    float opacity = max(u_mpxOpacity, 0.0001);
                    vec4 below = texture(u_mpxBelow, canvasUV);
                    float needed = clamp((alpha - below.a) / max(1.0 - below.a, 0.0001), 0.0, 1.0);
                    vec4 baked = mpxBake(below, rgb, alpha, max(layerAlpha * opacity, needed));
                    outColor = vec4(baked.rgb, min(baked.a / opacity, 1.0));
                } else outColor = vec4(rgb, alpha);
                return;
            }`)
            // Smudge sampling reads the view and precedes km_mix, hence the prototype.
            .replace('vec4 sampleSmudgeColor(', `
        vec3 km_mix(vec3 c1, vec3 c2, float t);
        uniform sampler2D u_mpxBelow;
        uniform bool u_mpxView;
        uniform float u_mpxOpacity;
        uniform bool u_mpxSmear;
        uniform vec2 u_mpxSmearStep;
        uniform float u_mpxSmearRate;
        uniform float u_mpxSmearKeep;
        uniform bool u_mpxSmearWet;
        uniform bool u_mpxFlow;
        float mpxHash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
        float mpxNoise(vec2 p) {
            vec2 i = floor(p), f = fract(p);
            f = f * f * (3.0 - 2.0 * f);
            return mix(mix(mpxHash(i), mpxHash(i + vec2(1.0, 0.0)), f.x),
                mix(mpxHash(i + vec2(0.0, 1.0)), mpxHash(i + vec2(1.0, 1.0)), f.x), f.y);
        }
        ${__mpxCompositeGLSL}
        vec4 mpxView(vec2 uv) {
            vec4 layer = texture(u_canvasTexture, uv);
            if (!u_mpxView) return layer;
            return mpxComposite(texture(u_mpxBelow, uv), layer, layer.a * u_mpxOpacity, 0);
        }
        // Colour and coverage that, laid plainly over below and then paper, show what
        // (rgb, alpha) shows over paper. "Over" is linear, so this is exact where it
        // can be: coverage starts at the stroke's own (e0) and rises only as far as
        // needed to darken a channel to what the stroke shows. It never rises to
        // lighten: where the stroke thins the paint (lower alpha than below), this
        // layer cannot take paint off the layers under it, and covering them with
        // pale paint instead would turn into white pigment the next dab mixes in.
        vec4 mpxBake(vec4 below, vec3 rgb, float alpha, float e0) {
            if (below.a <= 0.0) return vec4(rgb, e0);
            vec3 shown = mix(vec3(1.0), rgb, alpha);
            vec3 under = mix(vec3(1.0), below.rgb, below.a);
            vec3 down = mix(vec3(0.0), 1.0 - shown / max(under, 0.0001), step(shown + 0.00001, under));
            float e = clamp(max(e0, max(down.r, max(down.g, down.b))), 0.0, 1.0);
            if (e <= 0.0) return vec4(rgb, 0.0);
            return vec4(clamp((shown - under * (1.0 - e)) / e, 0.0, 1.0), e);
        }
        vec4 sampleSmudgeColor(`);
    }
    if (source.includes('vec3 deposited = mix(canvas.rgb')) {
        return source.replace('outColor = vec4(outRGB, 1.0);',
            'if (canvas.a <= 0.0) discard; outColor = vec4(outRGB, canvas.a);');
    }
    if (source.includes('vec3 nColor = texture(u_canvas, sampleUV).rgb')) {
        // Diffuse premultiplied color and coverage together, then store straight RGBA.
        return source
            .replace('vec3 nColor = texture(u_canvas, sampleUV).rgb;',
                'vec4 nColor = texture(u_canvas, sampleUV); nColor.rgb *= nColor.a;')
            .replace(/vec3 (gradColor|flatColor) = vec3\(0\.0\);/g, 'vec4 $1 = vec4(0.0);')
            .replace('vec3 outRGB = myColor.rgb;', 'vec4 outPigment = vec4(myColor.rgb * myColor.a, myColor.a);')
            .replace(/vec3 (gradAvg|flatAvg) =/g, 'vec4 $1 =')
            .replaceAll('outRGB = mix(outRGB,', 'outPigment = mix(outPigment,')
            .replace('outColor = vec4(outRGB, myColor.a);',
                'outColor = vec4(outPigment.rgb / max(outPigment.a, 0.0001), outPigment.a);');
    }
    return source;
}

// LAYER_LIMIT in layer-store.js, filled in by build-client.mjs.
const __mpxLayerLimit = __MPX_LAYER_LIMIT__;
// Undo keeps at most this many steps, and at most this many bytes that only the
// history holds (pixels the current picture still shows are not counted).
const __mpxLayerHistorySteps = 50;
const __mpxLayerHistoryBytes = 96 * 1024 * 1024;
let __mpxLayerSequence = 0;
let __mpxAgentPainting = false;
let __mpxRestoringLayers = false;
// Layer panel and host sync both follow layer changes.
const __mpxLayerListeners = new Set();
const __mpxOnLayers = () => { for (const listener of __mpxLayerListeners) listener(); };
const __mpxOriginalFlush = BaseWebGLPainter.prototype.flush;
const __mpxOriginalRead = BaseWebGLPainter.prototype.readPixelRegion;
const __mpxOriginalDispose = BaseWebGLPainter.prototype.dispose;
const __mpxOriginalSetupTextures = BaseWebGLPainter.prototype.setupTextures;
// The plain painter blits synchronously; the layered one overrides both below.
BaseWebGLPainter.prototype.flushNow = function () { this.flush(); };

function __mpxBlankLayer() {
    const id = ++__mpxLayerSequence;
    return { id, name: I18N.getLang() === 'zh' ? '图层 ' + id : 'Layer ' + id,
        visible: true, locked: false, opacity: 1, mix: 'push', pixels: null };
}

// How a layer meets the layers below it:
//   push    the brush paints on what they show together, as on one canvas, and the
//           layer keeps the resulting colours, laid over them plainly;
//   km      painted on its own, its pigment mixed into them by KM when shown;
//   normal and the blend modes: painted on its own, combined in RGB when shown.
const __mpxBlendModes = ['multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn',
    'hard-light', 'soft-light', 'difference', 'exclusion', 'add', 'hue', 'saturation', 'color', 'luminosity'];
const __mpxMixModes = ['push', 'km', 'normal', ...__mpxBlendModes];
// Older files and builds set these; a layer keeps them, but the panel and the agent
// can no longer choose them.
const __mpxLegacyMixModes = ['km', 'normal'];
const __mpxOfferedMixModes = __mpxMixModes.filter(mode => !__mpxLegacyMixModes.includes(mode));
const __mpxLayerActions = ['select', 'add', 'duplicate', 'delete', 'move', 'rename', 'opacity', 'visible', 'locked', 'mix', 'reset'];

function __mpxLayerState(paint) {
    if (!paint._mpxLayers) {
        const layer = __mpxBlankLayer();
        paint._mpxLayers = { layers: [layer], active: layer.id, frames: [], step: -1, revision: 0 };
    }
    return paint._mpxLayers;
}

function __mpxCaptureLayer(paint) {
    const state = __mpxLayerState(paint);
    const layer = state.layers.find(({ id }) => id === state.active);
    const { width, height } = paint.canvas;
    const pixels = __mpxOriginalRead.call(paint, 0, 0, width, height);
    if (layer.pixels ? __mpxSamePixels(layer.pixels, pixels) : __mpxBlankPixels(pixels)) return;
    layer.pixels = pixels;
}

// Whole-canvas comparisons run on every stroke end; compare a texel per step.
const __mpxWords = pixels => new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length >> 2);
function __mpxSamePixels(a, b) {
    if (a.length !== b.length) return false;
    const x = __mpxWords(a), y = __mpxWords(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
    return true;
}
function __mpxBlankPixels(pixels) {
    const words = __mpxWords(pixels);
    for (let i = 0; i < words.length; i++) if (words[i]) return false;
    return true;
}

function __mpxLayerInfo() {
    const paint = __mpxPainter();
    if (!paint?._mpxLayers) return null;
    const { active, layers, revision } = paint._mpxLayers;
    return { active, revision, limit: __mpxLayerLimit, modes: __mpxOfferedMixModes,
        items: layers.map(({ pixels, ...layer }) => layer) };
}

function __mpxCanPaint() {
    const paint = __mpxPainter();
    if (!paint || __mpxRestoringLayers || __mpxResizeBusy) return false;
    const { layers, active } = __mpxLayerState(paint);
    return layers.some((layer) => layer.id === active && layer.visible && !layer.locked);
}

// Undo history, after Krita's tiled mementos: a history step keeps each layer as
// 64×64 tiles, and a tile the step did not change is the very tile object of the
// step before it. A stroke that touches a corner of the canvas costs that corner,
// not a copy of the whole layer, and a blank tile (stored as null) costs nothing.
// Tile sets are immutable and belong to one pixel buffer, which is replaced, never
// edited in place, so a buffer's set is worked out once.
const __mpxTileSize = 64;
const __mpxTileSets = new WeakMap();

function __mpxTileGrid(width, height) {
    const cols = Math.ceil(width / __mpxTileSize), rows = Math.ceil(height / __mpxTileSize);
    const cells = [];
    for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
            const x = col * __mpxTileSize, y = row * __mpxTileSize;
            cells.push({ x, y, w: Math.min(__mpxTileSize, width - x), h: Math.min(__mpxTileSize, height - y) });
        }
    }
    return cells;
}

// True when the pixels' cell holds exactly `tile` (null: nothing at all).
function __mpxTileMatches(words, width, cell, tile) {
    const tileWords = tile && __mpxWords(tile);
    for (let row = 0; row < cell.h; row++) {
        const start = (cell.y + row) * width + cell.x;
        for (let col = 0; col < cell.w; col++) {
            if (words[start + col] !== (tileWords ? tileWords[row * cell.w + col] : 0)) return false;
        }
    }
    return true;
}

function __mpxCutTile(pixels, width, cell) {
    const tile = new Uint8ClampedArray(cell.w * cell.h * 4);
    for (let row = 0; row < cell.h; row++) {
        const start = ((cell.y + row) * width + cell.x) * 4;
        tile.set(pixels.subarray(start, start + cell.w * 4), row * cell.w * 4);
    }
    return __mpxBlankPixels(tile) ? null : tile;
}

// The tile set of a layer's pixels, sharing every unchanged tile with `previous`
// (the same layer in the step before) when the canvas size is the same.
function __mpxTilesOf(pixels, width, height, previous) {
    if (!pixels) return null;
    const known = __mpxTileSets.get(pixels);
    if (known) return known;
    const reuse = previous && previous.width === width && previous.height === height ? previous.tiles : null;
    const words = __mpxWords(pixels);
    const tiles = __mpxTileGrid(width, height).map((cell, index) => {
        const old = reuse ? reuse[index] : undefined;
        return old !== undefined && __mpxTileMatches(words, width, cell, old) ? old : __mpxCutTile(pixels, width, cell);
    });
    const set = { width, height, tiles };
    __mpxTileSets.set(pixels, set);
    return set;
}

// Pixels of a tile set; null for a layer with nothing on it.
function __mpxPixelsOf(set) {
    if (!set || set.tiles.every(tile => tile === null)) return null;
    const { width, height, tiles } = set;
    const pixels = new Uint8ClampedArray(width * height * 4);
    __mpxTileGrid(width, height).forEach((cell, index) => {
        const tile = tiles[index];
        if (!tile) return;
        for (let row = 0; row < cell.h; row++) {
            pixels.set(tile.subarray(row * cell.w * 4, (row + 1) * cell.w * 4), ((cell.y + row) * width + cell.x) * 4);
        }
    });
    __mpxTileSets.set(pixels, set);
    return pixels;
}

// One history step: every layer's settings and tiles, diffed against `reference`.
function __mpxLayerFrame(paint, state, reference) {
    const { width, height } = paint.canvas;
    return {
        active: state.active,
        layers: state.layers.map(({ pixels, ...settings }) => {
            const before = reference?.layers.find(layer => layer.id === settings.id)?.tiles;
            return { ...settings, tiles: __mpxTilesOf(pixels, width, height, before) };
        }),
    };
}

// A step the next saved step replaces instead of following, so one agent shape (its
// fill, its outline, its mirror copy) is one undo step. Only the very step it names is
// replaced: if the user painted or undid in between, the tip is another step and the
// new one is pushed as usual.
let __mpxFoldInto = null;

function __mpxHistoryTip(paint) {
    const state = __mpxLayerState(paint);
    return state.frames[state.step] ?? null;
}

function __mpxSaveLayerFrame(paint, capture) {
    const state = __mpxLayerState(paint);
    if (capture) __mpxCaptureLayer(paint);
    const fold = __mpxFoldInto;
    __mpxFoldInto = null;
    const folding = fold !== null && state.step > 0 && state.step === state.frames.length - 1 && state.frames[state.step] === fold;
    state.frames.splice(folding ? state.step : state.step + 1);
    state.frames.push(__mpxLayerFrame(paint, state, state.frames[state.frames.length - 1]));
    // The newest step is the picture on screen; what older steps hold beyond it is
    // what the history costs.
    const shown = new Set(state.frames[state.frames.length - 1].layers.flatMap(layer => layer.tiles?.tiles ?? []));
    const counted = new Set();
    let bytes = 0;
    let first = state.frames.length - 2;
    for (; first >= 0; first--) {
        for (const { tiles } of state.frames[first].layers) {
            for (const tile of tiles?.tiles ?? []) {
                if (tile && !shown.has(tile) && !counted.has(tile)) { counted.add(tile); bytes += tile.byteLength; }
            }
        }
        if (bytes > __mpxLayerHistoryBytes || state.frames.length - first > __mpxLayerHistorySteps) break;
    }
    state.frames.splice(0, Math.min(first + 1, state.frames.length - 1));
    state.step = state.frames.length - 1;
    state.revision++;
    __mpxOnLayers();
}

function __mpxRefreshLayerHistoryTip(paint) {
    const state = __mpxLayerState(paint);
    __mpxCaptureLayer(paint);
    if (state.step === state.frames.length - 1 && state.step >= 0) {
        state.frames[state.step] = __mpxLayerFrame(paint, state, state.frames[state.step]);
    }
}

function __mpxLoadActiveLayer(paint) {
    const state = __mpxLayerState(paint);
    state.generation = (state.generation || 0) + 1;
    paint.clearWetHeatmap();
    paint.clearDepositHeatmap();
    if (paint._dripParticles) paint._dripParticles.length = 0;
    const { width, height } = paint.canvas;
    const pixels = state.layers.find(layer => layer.id === state.active).pixels;
    paint.writeFromPixels(pixels || new Uint8Array(width * height * 4), width, height);
}

// Why a layer edit cannot be made now, or undefined when it can. The panel and the
// agent both go through this one rule set. `id` is ignored by add (it goes above the
// active layer); `add` and `duplicate` take an optional name; `move` takes the
// target position (0 = bottom); `visible` and `locked` toggle without a value, or set
// it to a boolean. `reset` ignores `id` too: it starts a fresh canvas, every layer
// replaced by one blank one, as one undo step; a value of true means the user confirmed
// it, and then locked layers go as well.
function __mpxLayerEditProblem(action, id, value) {
    const paint = __mpxPainter();
    if (!paint || isDrawing || __mpxAgentPainting || __mpxResizeBusy || __mpxRestoringLayers) return 'busy';
    if (!__mpxLayerActions.includes(action)) return 'unknown-action';
    const state = __mpxLayerState(paint);
    const index = state.layers.findIndex(layer => layer.id === id);
    const layer = state.layers[index];
    if (!layer && action !== 'add' && action !== 'reset') return 'no-layer';
    switch (action) {
        case 'select': return state.active === id ? 'unchanged' : undefined;
        case 'add': case 'duplicate':
            if (state.layers.length >= __mpxLayerLimit) return 'limit';
            return value !== undefined && (typeof value !== 'string' || !value.trim()) ? 'bad-name' : undefined;
        case 'delete': return state.layers.length === 1 ? 'last-layer' : layer.locked ? 'locked' : undefined;
        case 'move':
            if (!Number.isInteger(value) || value < 0 || value >= state.layers.length) return 'bad-position';
            return value === index ? 'unchanged' : undefined;
        case 'rename':
            if (typeof value !== 'string' || !value.trim()) return 'bad-name';
            return value.trim().slice(0, 64) === layer.name ? 'unchanged' : undefined;
        case 'opacity':
            if (!Number.isFinite(value) || value < 0 || value > 1) return 'bad-opacity';
            return value === layer.opacity ? 'unchanged' : undefined;
        case 'visible': case 'locked':
            if (value === undefined) return undefined;
            if (typeof value !== 'boolean') return 'bad-value';
            return value === layer[action] ? 'unchanged' : undefined;
        case 'mix':
            if (!__mpxMixModes.includes(value)) return 'bad-mix';
            return value === layer.mix ? 'unchanged' : undefined;
        case 'reset':
            // A locked layer is one somebody chose to protect; only the user's own confirmed
            // fresh start overrides that.
            if (value !== true && state.layers.some(item => item.locked)) return 'locked';
            return state.layers.length === 1 && !state.layers[0].pixels ? 'unchanged' : undefined;
    }
}

function __mpxEditLayers(action, id, value) {
    if (__mpxLayerEditProblem(action, id, value)) return false;
    const paint = __mpxPainter();
    const state = __mpxLayerState(paint);
    const index = state.layers.findIndex(layer => layer.id === id);
    const layer = state.layers[index];
    const activeIndex = state.layers.findIndex(item => item.id === state.active);
    const previous = state.active;
    __mpxRefreshLayerHistoryTip(paint);
    switch (action) {
        case 'select': state.active = id; break;
        case 'add': {
            const added = __mpxBlankLayer();
            if (value !== undefined) added.name = value.trim().slice(0, 64);
            state.layers.splice(activeIndex + 1, 0, added);
            state.active = added.id;
            break;
        }
        case 'duplicate': {
            const added = { ...layer, id: ++__mpxLayerSequence, locked: false,
                name: (value !== undefined ? value.trim() : layer.name + (I18N.getLang() === 'zh' ? ' 副本' : ' copy')).slice(0, 64) };
            state.layers.splice(index + 1, 0, added);
            state.active = added.id;
            break;
        }
        case 'delete':
            state.layers.splice(index, 1);
            if (id === previous) state.active = state.layers[Math.max(0, index - 1)].id;
            break;
        case 'move': state.layers.splice(index, 1); state.layers.splice(value, 0, layer); break;
        case 'rename': layer.name = value.trim().slice(0, 64); break;
        case 'opacity': layer.opacity = value; break;
        case 'visible': case 'locked': layer[action] = !layer[action]; break;
        case 'mix': layer.mix = value; break;
        case 'reset': {
            const fresh = __mpxBlankLayer();
            fresh.name = I18N.getLang() === 'zh' ? '图层 1' : 'Layer 1';
            state.layers = [fresh];
            state.active = fresh.id;
            break;
        }
    }
    if (state.active !== previous || action === 'visible' || action === 'locked') __mpxLoadActiveLayer(paint);
    else paint.flush();
    if (action === 'select') { state.revision++; __mpxOnLayers(); }
    else __mpxSaveLayerFrame(paint, false);
    updateHistoryButtons();
    saveCanvasToStorage();
    return true;
}

Object.assign(KMWebGLPainter.prototype, {
    setupTextures() {
        __mpxOriginalSetupTextures.call(this);
        const gl = this.gl;
        // Straight RGBA must be sampled together. Linear sampling would pull
        // invisible RGB into smudge and diffusion samples at transparent edges.
        for (const texture of [this.textures.canvas, this.textures.temp]) {
            gl.bindTexture(gl.TEXTURE_2D, texture);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        }
    },
    pushHistoryFrame() { __mpxSaveLayerFrame(this, true); },
    clearHistory() {
        if (this._mpxLayers) { this._mpxLayers.frames = []; this._mpxLayers.step = -1; }
    },
    getHistoryLength() { return this._mpxLayers?.frames.length || 0; },
    getHistoryStep() { return this._mpxLayers?.step ?? -1; },
    async restoreHistoryFrame(step) {
        const state = this._mpxLayers;
        const frame = state?.frames[step];
        if (!frame || isDrawing || __mpxAgentPainting || __mpxResizeBusy || __mpxRestoringLayers) return false;
        if (step < state.step) __mpxRefreshLayerHistoryTip(this);
        // A layer the step did not change keeps its current buffer (and GPU texture).
        state.layers = frame.layers.map(({ tiles, ...settings }) => {
            const current = state.layers.find(layer => layer.id === settings.id)?.pixels;
            const same = current ? __mpxTileSets.get(current) === tiles : tiles === null;
            return { ...settings, pixels: same ? (current ?? null) : __mpxPixelsOf(tiles) };
        });
        state.active = frame.active;
        state.step = step;
        state.revision++;
        __mpxLoadActiveLayer(this);
        __mpxOnLayers();
        return true;
    },
    dispose() {
        const gpu = this._mpxLayerGpu;
        if (gpu) {
            const gl = this.gl;
            if (this._mpxFlushFrame) cancelAnimationFrame(this._mpxFlushFrame);
            this._mpxFlushFrame = 0;
            [...gpu.targets, gpu.below, gpu.above].forEach(({ framebuffer, texture }) => { gl.deleteFramebuffer(framebuffer); gl.deleteTexture(texture); });
            gpu.cached.forEach(({ texture }) => gl.deleteTexture(texture));
            gl.deleteProgram(gpu.program);
        }
        __mpxOriginalDispose.call(this);
    },
});

// The compositor's mode codes: 0 plain "over", 1 KM, 2+ the RGB blend modes in
// __mpxBlendModes order (the GLSL switch below follows the same order).
function __mpxModeCode(mix) {
    if (mix === 'normal' || mix === 'push') return 0;
    if (mix === 'km') return 1;
    const index = __mpxBlendModes.indexOf(mix);
    if (index < 0) throw new Error('Unknown layer mix: ' + mix);
    return 2 + index;
}

// One layer over another. `a` is the upper layer's coverage after its opacity.
// Mode 1 (KM) deposits the way a brush does on its own layer: coverage a mixes the
// upper pigment into the lower by KM, and where paper still showed the upper
// pigment lands alone. Modes 2+ blend as in Photoshop or Procreate with the paper
// as the bottom layer: the backdrop is what shows over paper, and the stored result
// is the colour that, laid over paper at the usual coverage, shows the blend.
// Needs km_mix in scope.
const __mpxCompositeGLSL = `
        float mpxLum(vec3 c) { return dot(c, vec3(0.3, 0.59, 0.11)); }
        vec3 mpxSetLum(vec3 c, float l) {
            c += l - mpxLum(c);
            float y = mpxLum(c), n = min(c.r, min(c.g, c.b)), x = max(c.r, max(c.g, c.b));
            if (n < 0.0) c = y + (c - y) * y / (y - n);
            if (x > 1.0) c = y + (c - y) * (1.0 - y) / (x - y);
            return c;
        }
        float mpxSat(vec3 c) { return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)); }
        vec3 mpxSetSat(vec3 c, float s) {
            float n = min(c.r, min(c.g, c.b)), x = max(c.r, max(c.g, c.b));
            return x > n ? (c - n) * s / (x - n) : vec3(0.0);
        }
        vec3 mpxHardLight(vec3 b, vec3 s) {
            return mix(b * 2.0 * s, b + (2.0 * s - 1.0) - b * (2.0 * s - 1.0), step(0.5, s));
        }
        vec3 mpxBlend(int mode, vec3 b, vec3 s) {
            switch (mode) {
                case 2: return b * s;
                case 3: return b + s - b * s;
                case 4: return mpxHardLight(s, b);
                case 5: return min(b, s);
                case 6: return max(b, s);
                case 7: return mix(min(vec3(1.0), b / max(1.0 - s, 0.00001)), vec3(0.0), step(b, vec3(0.0)));
                case 8: return mix(1.0 - min(vec3(1.0), (1.0 - b) / max(s, 0.00001)), vec3(1.0), step(1.0, b));
                case 9: return mpxHardLight(b, s);
                case 10: {
                    vec3 d = mix(sqrt(b), ((16.0 * b - 12.0) * b + 4.0) * b, step(b, vec3(0.25)));
                    return mix(b + (2.0 * s - 1.0) * (d - b), b - (1.0 - 2.0 * s) * b * (1.0 - b), step(s, vec3(0.5)));
                }
                case 11: return abs(b - s);
                case 12: return b + s - 2.0 * b * s;
                case 13: return min(b + s, vec3(1.0));
                case 14: return mpxSetLum(mpxSetSat(s, mpxSat(b)), mpxLum(b));
                case 15: return mpxSetLum(mpxSetSat(b, mpxSat(s)), mpxLum(b));
                case 16: return mpxSetLum(s, mpxLum(b));
                case 17: return mpxSetLum(b, mpxLum(s));
            }
            return s;
        }
        vec4 mpxComposite(vec4 below, vec4 above, float a, int mode) {
            float b = below.a;
            float alpha = a + b * (1.0 - a);
            if (alpha <= 0.0) return vec4(0.0);
            if (mode == 1 && a > 0.0 && b > 0.0 && any(notEqual(above.rgb, below.rgb)))
                return vec4(mix(above.rgb, km_mix(below.rgb, above.rgb, a), b / alpha), alpha);
            if (mode >= 2 && a > 0.0) {
                vec3 backdrop = mix(vec3(1.0), below.rgb, b);
                vec3 shown = mix(backdrop, clamp(mpxBlend(mode, backdrop, above.rgb), 0.0, 1.0), a);
                return vec4(clamp((shown - (1.0 - alpha)) / alpha, 0.0, 1.0), alpha);
            }
            return vec4((above.rgb * a + below.rgb * b * (1.0 - a)) / alpha, alpha);
        }`;

function __mpxLayerGPU(paint) {
    if (paint._mpxLayerGpu) return paint._mpxLayerGpu;
    const gl = paint.gl;
    const brushShader = paint._buildFragmentShader();
    const spectral = brushShader.slice(brushShader.indexOf('const mat3 XYZ_TO_RGB'), brushShader.indexOf('void main()'));
    const vs = paint.createShader(gl.VERTEX_SHADER, `#version 300 es
        in vec2 a_pos;
        void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`);
    const fs = paint.createShader(gl.FRAGMENT_SHADER, `#version 300 es
        precision highp float;
        precision highp sampler3D;
        uniform sampler3D u_lut;
        uniform sampler2D u_below;
        uniform sampler2D u_above;
        uniform float u_opacity;
        uniform int u_mode;
        uniform bool u_paper;
        out vec4 color;
        ${spectral}
        void main() {
            ivec2 p = ivec2(gl_FragCoord.xy);
            vec4 below = texelFetch(u_below, p, 0);
            if (u_paper) {
                color = vec4(mix(vec3(1.0), below.rgb, below.a), 1.0);
                return;
            }
            vec4 above = texelFetch(u_above, p, 0);
            color = mpxComposite(below, above, above.a * u_opacity, u_mode);
        }`.replace('void main()', __mpxCompositeGLSL + '\n        void main()'));
    if (!vs || !fs) throw new Error('Layer compositor shader compilation failed');
    const program = paint.createProgram(vs, fs);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!program) throw new Error('Layer compositor program link failed');
    // 0 and 1 ping-pong, 2 stays transparent, 3 holds the finished stack.
    const targets = [0, 1, 2, 3].map(() => __mpxLayerTarget(paint));
    const uniforms = Object.fromEntries(['below', 'above', 'lut', 'opacity', 'mode', 'paper']
        .map(name => [name, gl.getUniformLocation(program, 'u_' + name)]));
    return paint._mpxLayerGpu = { program, targets, uniforms, cached: new Map(),
        below: __mpxLayerTarget(paint), above: __mpxLayerTarget(paint) };
}

function __mpxLayerTarget(paint) {
    const gl = paint.gl;
    const texture = paint.createEmptyTexture(paint.canvas.width, paint.canvas.height);
    // Brush smear samples these between texels; straight RGBA must not interpolate.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    return { texture, framebuffer, key: null };
}

// Pixel buffers are replaced, never edited in place, so identity names a version.
const __mpxPixelTokens = new WeakMap();
let __mpxPixelSerial = 0;
function __mpxPixelToken(pixels) {
    if (!pixels) return 0;
    if (!__mpxPixelTokens.has(pixels)) __mpxPixelTokens.set(pixels, ++__mpxPixelSerial);
    return __mpxPixelTokens.get(pixels);
}

function __mpxLayerTexture(paint, gpu, layer) {
    if (!gpu.cached.has(layer.id)) {
        const gl = paint.gl;
        const { width, height } = paint.canvas;
        // createEmptyTexture binds on the active unit; keep it off unit 0, which
        // holds the stack beneath while compositing.
        gl.activeTexture(gl.TEXTURE1);
        const texture = paint.createEmptyTexture(width, height);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, layer.pixels);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gpu.cached.set(layer.id, { texture, pixels: layer.pixels });
    }
    return gpu.cached.get(layer.id).texture;
}

function __mpxLayout(paint) {
    const { layers, active } = paint._mpxLayers;
    const shown = layers.filter(layer => layer.visible && layer.opacity && (layer.id === active || layer.pixels));
    const split = shown.findIndex(layer => layer.id === active);
    return { shown, split, below: split < 0 ? shown : shown.slice(0, split),
        above: split < 0 ? [] : shown.slice(split + 1) };
}

// Binds the compositor program and returns `stack` (draw layers over a base) and
// `cache` (a stack kept in a target until its layers change).
function __mpxBeginComposite(paint) {
    const gl = paint.gl;
    const { layers, active } = paint._mpxLayers;
    const gpu = __mpxLayerGPU(paint);
    const { program, targets, uniforms, cached } = gpu;
    for (const [id, item] of cached) {
        if (id === active || !layers.some(layer => layer.id === id && layer.pixels === item.pixels)) {
            gl.deleteTexture(item.texture);
            cached.delete(id);
        }
    }
    const { width, height } = paint.canvas;
    gl.useProgram(program);
    gl.viewport(0, 0, width, height);
    paint._disableAllVertexAttribs();
    const pos = gl.getAttribLocation(program, 'a_pos');
    gl.bindBuffer(gl.ARRAY_BUFFER, paint._blitBuffer);
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
    const bind = (unit, target, texture) => {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(target, texture);
    };
    gl.uniform1i(uniforms.below, 0);
    gl.uniform1i(uniforms.above, 1);
    gl.uniform1i(uniforms.lut, 2);
    bind(2, gl.TEXTURE_3D, paint.textures.lut);
    gl.uniform1i(uniforms.paper, 0);

    // Never drawn into, so it keeps the zeros WebGL initialises textures with.
    const empty = targets[2];
    const keyOf = list => list.map(layer =>
        `${layer.id}:${__mpxPixelToken(layer.pixels)}:${layer.opacity}:${__mpxModeCode(layer.mix)}`).join('|');

    // Draws `list` over `base` into `out`, alternating scratch targets 0 and 1
    // so that no pass samples the texture it writes.
    let ping = 0;
    const stack = (list, base, out) => {
        let source = base;
        list.forEach((layer, index) => {
            let target = out;
            if (index < list.length - 1) {
                if (targets[ping].texture === source) ping = 1 - ping;
                target = targets[ping];
            } else if (out.texture === source) throw new Error('Layer composite feedback loop');
            // Resolve first: uploading a layer may change texture bindings.
            const texture = layer.texture || (layer.id === active
                ? paint.textures.canvas : __mpxLayerTexture(paint, gpu, layer));
            bind(0, gl.TEXTURE_2D, source);
            bind(1, gl.TEXTURE_2D, texture);
            gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
            gl.uniform1f(uniforms.opacity, layer.opacity);
            gl.uniform1i(uniforms.mode, __mpxModeCode(layer.mix));
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            source = target.texture;
        });
        return source;
    };
    const cache = (target, list) => {
        const key = keyOf(list);
        if (target.key !== key) {
            target.key = null;
            stack(list, empty.texture, target);
            target.key = key;
        }
        return target.texture;
    };
    return { gpu, bind, stack, cache, empty: empty.texture };
}

// Composites every visible layer onto paper. Layers below the active one cannot
// change while it is painted, so their stack is kept in a texture. A km or blend
// layer above must mix with the exact colours beneath it, active layer included, so
// it is drawn each frame; the plain layers over the topmost such one are kept in a
// texture too, since plain "over" is associative.
function __mpxComposite(paint) {
    const gl = paint.gl;
    const { gpu, bind, stack, cache, empty } = __mpxBeginComposite(paint);
    const { shown, split, below, above } = __mpxLayout(paint);
    const { targets, uniforms } = gpu;
    let result = below.length ? cache(gpu.below, below) : empty;
    if (split >= 0) {
        const plainFrom = above.findLastIndex(layer => __mpxModeCode(layer.mix) !== 0) + 1;
        const tail = [shown[split], ...above.slice(0, plainFrom)];
        const plain = above.slice(plainFrom);
        if (plain.length) tail.push({ texture: cache(gpu.above, plain), opacity: 1, mix: 'normal' });
        result = stack(tail, result, targets[3]);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    bind(1, gl.TEXTURE_2D, null);
    bind(0, gl.TEXTURE_2D, result);
    gl.uniform1i(uniforms.paper, 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    bind(0, gl.TEXTURE_2D, null);
}

// Painting asks for a flush after every pointer event and wet-paint tick, often
// several per display frame, and only the last one is ever seen. So the layer
// composite runs at most once per frame; readers that need pixels now use flushNow.
KMWebGLPainter.prototype.flush = function () {
    if (!this._mpxLayers || !this.textures.lut) return __mpxOriginalFlush.call(this);
    if (this._mpxFlushFrame) return;
    this._mpxFlushFrame = requestAnimationFrame(() => {
        this._mpxFlushFrame = 0;
        if (this._mpxLayers && this.gl && !this.gl.isContextLost()) __mpxComposite(this);
    });
};

KMWebGLPainter.prototype.flushNow = function () {
    if (this._mpxFlushFrame) cancelAnimationFrame(this._mpxFlushFrame);
    this._mpxFlushFrame = 0;
    if (!this._mpxLayers || !this.textures.lut) return __mpxOriginalFlush.call(this);
    __mpxComposite(this);
};

// On a push layer the brush sees the visible layers below together with its own:
// it mixes and smears exactly as on a single canvas, then stores on its layer the
// colour that, laid over them, shows that result (mpxBake in the brush shader).
function __mpxBrushView(paint) {
    if (!paint._mpxLayers || !paint.textures.lut) return null;
    const layout = __mpxLayout(paint);
    const layer = layout.shown[layout.split];
    if (layer?.mix !== 'push' || !layout.below.length) return null;
    const { gpu, cache } = __mpxBeginComposite(paint);
    return { texture: cache(gpu.below, layout.below), opacity: layer.opacity };
}

const __mpxViewUnit = 9;
const __mpxOriginalDrawBrush = KMWebGLPainter.prototype.drawBrush;
KMWebGLPainter.prototype.drawBrush = function (...args) {
    const gl = this.gl;
    // args[15] marks the watercolor brush, args[10] its own smudge pass. This runs a
    // pass of its own, so it comes before any brush-program state is set below.
    if (args[15] && !args[10]) __mpxWashTurn(this, args[0], args[1], args[2]);
    const view = __mpxBrushView(this);
    if (this._mpxViewProgram !== this.program) {
        const at = name => gl.getUniformLocation(this.program, name);
        this._mpxViewLoc = { on: at('u_mpxView'), below: at('u_mpxBelow'), opacity: at('u_mpxOpacity'),
            smear: at('u_mpxSmear'), smearStep: at('u_mpxSmearStep'), smearRate: at('u_mpxSmearRate'),
            smearKeep: at('u_mpxSmearKeep'), smearWet: at('u_mpxSmearWet'), flow: at('u_mpxFlow') };
        if (!this._mpxViewLoc.on || !this._mpxViewLoc.smear || !this._mpxViewLoc.smearKeep || !this._mpxViewLoc.smearWet)
            throw new Error('Brush shader lacks the layer view');
        this._mpxViewProgram = this.program;
    }
    const loc = this._mpxViewLoc;
    gl.useProgram(this.program);
    gl.uniform1i(loc.on, view ? 1 : 0);
    const smear = this._mpxSmear;
    gl.uniform1i(loc.smear, smear ? 1 : 0);
    gl.uniform1i(loc.flow, smear?.flow ? 1 : 0);
    if (smear) {
        gl.uniform2f(loc.smearStep, smear.x, smear.y);
        gl.uniform1f(loc.smearRate, smear.rate);
        gl.uniform1f(loc.smearKeep, smear.keep);
        gl.uniform1i(loc.smearWet, smear.wet ? 1 : 0);
    }
    if (!view) return __mpxOriginalDrawBrush.apply(this, args);
    gl.uniform1i(loc.below, __mpxViewUnit);
    gl.uniform1f(loc.opacity, view.opacity);
    gl.activeTexture(gl.TEXTURE0 + __mpxViewUnit);
    gl.bindTexture(gl.TEXTURE_2D, view.texture);
    // drawBrush binds its copy target on whatever unit is active.
    gl.activeTexture(gl.TEXTURE0);
    try {
        return __mpxOriginalDrawBrush.apply(this, args);
    } finally {
        const unit = gl.getParameter(gl.ACTIVE_TEXTURE);
        gl.activeTexture(gl.TEXTURE0 + __mpxViewUnit);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.activeTexture(unit);
        gl.useProgram(this.program);
        gl.uniform1i(loc.on, 0);
    }
};

// The smudge tool. Dabs sit a few pixels apart; each takes a share `rate` of the
// paint one step back into the paint under it (the brush shader's u_mpxSmear
// branch). A pixel sees footprint/step dabs while the brush passes, so one pass
// moves its paint about footprint × rate along, mixing it into what it meets on the
// way: rate is how far a pass pushes, as a share of the brush, whatever the spacing.
// Paint pushed onto thinner paint or bare paper also thins out over about `spread`,
// so every push dies out. Strength 0..100 lengthens both.
// The brush tip turns with the drag, so a textured tip keeps each bristle on its
// own line and leaves streaks; a round tip smears evenly. A wet (watercolor) tip
// neither streaks nor pushes: its dabs each pull a short way from a different
// side, turning by the golden angle, so over a pass the colour under the brush
// runs out softly in all directions and mixes as it meets, as wet paint does.
function __mpxSmudgeAlongPath(paint, x1, y1, x2, y2, size, strength, brushCanvas, wet = false) {
    if (!(paint instanceof KMWebGLPainter)) throw new Error('Smudge needs the KM painter');
    const dx = x2 - x1, dy = y2 - y1;
    const distance = Math.hypot(dx, dy);
    if (!distance) return null;
    const footprint = size * 2;
    const spacing = Math.max(1, footprint * (wet ? 0.02 : 0.04));
    const steps = Math.ceil(distance / spacing);
    const step = { x: dx / steps, y: dy / steps };
    const travel = Math.hypot(step.x, step.y);
    const amount = Math.min(Math.max(strength, 0), 100) / 100;
    const rate = 0.15 + 0.65 * amount;
    const spread = footprint * (0.2 + 0.6 * amount) * (wet ? 1.5 : 1);
    const keep = Math.exp(-travel / spread);
    const angle = Math.atan2(dy, dx);
    // Running in place covers no ground, so unlike a push it must count each dab
    // for the distance it stands for to come out the same however finely stepped.
    const run = footprint * 0.07;
    const wetRate = 1 - Math.pow(1 - rate, travel / (footprint * 0.04));
    let rect = null;
    try {
        for (let index = 1; index <= steps; index++) {
            if (wet) {
                const turn = (paint._mpxSmearTurn = (paint._mpxSmearTurn || 0) + 1) * 2.399963;
                paint._mpxSmear = { x: Math.cos(turn) * run, y: Math.sin(turn) * run, rate: wetRate, keep: 0.93, wet };
            } else paint._mpxSmear = { ...step, rate, keep, wet };
            const x = x1 + step.x * index, y = y1 + step.y * index;
            const dirty = paint.drawBrush(x, y, footprint,
                { r: 0, g: 0, b: 0 }, brushCanvas, true, { x: 0, y: 0 }, 0, false, 1.0, false, 0, 0, angle);
            if (dirty) rect = rect ? unionDirtyRect(rect, dirty) : dirty;
            // Water soaks out past the tip, so the wet patch is wider than the brush.
            if (wet) __mpxWetPaper(paint, x, y, footprint * 1.6, brushCanvas);
        }
    } finally {
        paint._mpxSmear = null;
    }
    return rect;
}

// A wet smudge wets the paper as the watercolor brush does, so the paint already
// there bleeds through the wet area over the following frames (the painter's own
// wet-paper passes). It adds no colour: _wetIsDrawing stays off, which is what
// gates the brush-colour passes, and endStroke skips the colour deposit for smudge.
function __mpxWetPaper(paint, x, y, size, brushCanvas) {
    if (paint._mpxSmudgeStart) {
        paint._mpxSmudgeStart = false;
        paint.clearWetHeatmap();
        paint.clearDepositHeatmap();
        paint._wetHeatFrames = 0;
        paint._wetHeatCap = undefined;
        paint._wetPaperActive = true;
        paint._wetIsDrawing = false;
        // The bleed pass runs only while a wet colour is set; it never reads it.
        paint._wetColor = paint._wetColor || { r: 0, g: 0, b: 0 };
        paint._mpxWetSmudge = true;
        paint.startHeatmapFadeOut();
    }
    if (paint._wetHeatCap === undefined) paint._wetHeatCap = paint._wetHeatCapBase ?? WET_HEAT_CAP_STEP;
    paint.updateWetHeatmap(x, y, size, brushCanvas, true);
}

// The painter's per-frame bleed only evens out the watercolor brush's dots; what
// spreads that brush's colour is the colour it keeps laying into the wet area. A
// smudge lays none, so while its water dries the paint already there flows instead:
// one pass over the canvas per frame through the smudge branch of the brush shader
// (u_mpxFlow), which moves and KM-mixes paint wherever the wet map says it is wet.
// The wet map itself, its spreading and drying, stay the painter's.
const __mpxOriginalWetBleed = KMWebGLPainter.prototype._applyWetBleed;
KMWebGLPainter.prototype._applyWetBleed = function () {
    if (!this._mpxWetSmudge) return __mpxOriginalWetBleed.call(this);
    if (!this.lastBrushCanvas) return;
    const turn = (this._mpxSmearTurn = (this._mpxSmearTurn || 0) + 1) * 2.399963;
    const reach = 6 * (this._wetSizeScale ?? 1);
    const { width, height } = this.canvas;
    this._mpxSmear = { x: Math.cos(turn) * reach, y: Math.sin(turn) * reach, rate: 0.6, keep: 0.9, wet: true, flow: true };
    try {
        this.drawBrush(width / 2, height / 2, 2 * Math.max(width, height), { r: 0, g: 0, b: 0 }, this.lastBrushCanvas, true);
    } finally {
        this._mpxSmear = null;
    }
};

// The watercolor brush lays less paint where its own stroke has wetted the paper,
// which keeps one pass even. But at that reduced share KM lets a dark colour over a
// light one advance by under a percent a dab, so scrubbing a dark wash back and
// forth stalled while lifting the pen (which dries the map) did not. A stroke that
// doubles back is a new pass over the paper: drying the wet map at the turn lets it
// lay paint as a fresh stroke would. Painting on in one direction is untouched.
function __mpxWashTurn(paint, x, y, size) {
    const wash = paint._mpxWash;
    if (!wash) { paint._mpxWash = { x, y, hx: 0, hy: 0, run: 0, back: 0 }; return; }
    const dx = x - wash.x, dy = y - wash.y, moved = Math.hypot(dx, dy);
    if (!moved) return;
    wash.x = x; wash.y = y;
    if (!wash.hx && !wash.hy) { wash.hx = dx / moved; wash.hy = dy / moved; wash.run = moved; return; }
    if ((dx * wash.hx + dy * wash.hy) / moved > -0.5) { wash.run += moved; wash.back = 0; return; }
    // Hand tremor reverses for a pixel or two; a turn has gone somewhere and keeps going.
    wash.back += moved;
    if (wash.run < size * 0.5 || wash.back < size * 0.2) return;
    paint._decayWetHeatmap((paint._wetHeatCap ?? WET_HEAT_CAP_STEP) * 0.8);
    Object.assign(wash, { hx: dx / moved, hy: dy / moved, run: wash.back, back: 0 });
}

const __mpxOriginalSmudgeSnapshot = KMWebGLPainter.prototype.captureSmudgeSnapshot;
KMWebGLPainter.prototype.captureSmudgeSnapshot = function () {
    this._mpxSmudgeStart = true;
    return __mpxOriginalSmudgeSnapshot.call(this);
};
// The watercolor brush clears the wet map when it starts a stroke but leaves the
// deposit map to its own end-of-stroke pass; a wet smudge has no such pass, so
// what it left is cleared here before the next stroke builds on it.
const __mpxOriginalClearWet = KMWebGLPainter.prototype.clearWetHeatmap;
KMWebGLPainter.prototype.clearWetHeatmap = function () {
    __mpxOriginalClearWet.call(this);
    this._mpxWash = null;
    if (this._mpxWetSmudge) {
        this._mpxWetSmudge = false;
        this.clearDepositHeatmap();
    }
};

KMWebGLPainter.prototype.readPixelByte = function (x, y) {
    this.flushNow();
    const gl = this.gl;
    const pixel = new Uint8Array(4);
    gl.readPixels(x, this.canvas.height - y - 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    return { r: pixel[0], g: pixel[1], b: pixel[2] };
};

// Exports what is on screen, every layer composited. The upstream versions read
// the painting framebuffer, which with layers holds only the active layer.
KMWebGLPainter.prototype.toDataURL = function (type, quality) {
    this.flushNow();
    return this.canvas.toDataURL(type, quality);
};
KMWebGLPainter.prototype.toDataURLAsync = async function (type = 'image/webp', quality = 1.0) {
    this.flushNow();
    const blob = await new Promise((resolve, reject) => this.canvas.toBlob(
        result => result ? resolve(result) : reject(new Error('Canvas export failed')), type, quality));
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
};

function __mpxLayerCanvas(pixels, width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    if (pixels) canvas.getContext('2d').putImageData(new ImageData(pixels, width, height), 0, 0);
    return canvas;
}

function __mpxResampleLayer(pixels, oldW, oldH, width, height) {
    if (!pixels || (oldW === width && oldH === height)) return pixels;
    const canvas = __mpxLayerCanvas(null, width, height);
    const context = canvas.getContext('2d');
    const scale = Math.min(1, width / oldW, height / oldH);
    const w = Math.round(oldW * scale), h = Math.round(oldH * scale);
    context.drawImage(__mpxLayerCanvas(pixels, oldW, oldH), Math.round((width - w) / 2),
        Math.round((height - h) / 2), w, h);
    return context.getImageData(0, 0, width, height).data;
}

// The host stores each layer picture under the hash of its PNG; this maps a pixel
// buffer to that name. Buffers are replaced, never edited, so a buffer with a name
// still shows the picture stored under it, and a layer that did not change since the
// last save is not uploaded again.
const __mpxLayerNames = new WeakMap();
// 0.12 and earlier kept the layer project in localStorage. It is read once to migrate
// and deleted after the host has saved the painting; nothing writes it any more.
const __mpxLegacyProjectKey = 'cfs_layers_v1';
// Set when the saved painting could not be loaded: saving the blank stack would
// replace it on the host. Cleared by the first change the user makes.
let __mpxRestoreFailed = false;
const __mpxChangeListeners = new Set();

// Every place the app used to save the painting to localStorage calls this instead;
// the panel runtime listens and saves to the host.
function __mpxPaintingChanged() {
    __mpxRestoreFailed = false;
    for (const listener of __mpxChangeListeners) listener();
}

// Pack straight RGB and coverage into two opaque halves of a lossless PNG.
// This bypasses 2D canvas premultiplication, including for alpha = 1/255.
// Whole texels are moved as little-endian words: RGBA bytes = R | G<<8 | B<<16 | A<<24.
function __mpxPackLayer(pixels, width, height) {
    return __mpxLayerCanvas(__mpxPackPixels(pixels, width, height), width * 2, height);
}

// Self-contained: it is also stringified into the encoder worker.
function __mpxPackPixels(pixels, width, height) {
    const packed = new Uint8ClampedArray(width * height * 8);
    const src = new Uint32Array(pixels.buffer, pixels.byteOffset, width * height);
    const out = new Uint32Array(packed.buffer);
    for (let y = 0; y < height; y++) {
        const row = y * width;
        const rgb = row * 2;
        const coverage = rgb + width;
        for (let x = 0; x < width; x++) {
            const texel = src[row + x];
            const a = texel >>> 24;
            out[rgb + x] = texel | 0xff000000;
            out[coverage + x] = a | (a << 8) | (a << 16) | 0xff000000;
        }
    }
    return packed;
}

// A layer as a PNG data URL, for a .cfs file and for remounting the panel.
function __mpxEncodeLayer(pixels, width, height) {
    return pixels ? __mpxPackLayer(pixels, width, height).toDataURL('image/png') : null;
}

// Packing and PNG compression of a large canvas block the main thread for tens of
// milliseconds (toBlob alone copies the bitmap synchronously), so they run in a worker.
const __mpxEncoder = { worker: null, jobs: new Map(), next: 0 };

function __mpxEncoderWorker() {
    if (__mpxEncoder.worker) return __mpxEncoder.worker;
    const source = `${__mpxPackPixels.toString()}
self.onmessage = async ({ data: { id, pixels, width, height } }) => {
    try {
        const canvas = new OffscreenCanvas(width * 2, height);
        canvas.getContext('2d').putImageData(new ImageData(__mpxPackPixels(pixels, width, height), width * 2, height), 0, 0);
        self.postMessage({ id, blob: await canvas.convertToBlob({ type: 'image/png' }) });
    } catch (error) { self.postMessage({ id, error: String(error) }); }
};`;
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    worker.onmessage = ({ data: { id, blob, error } }) => {
        const job = __mpxEncoder.jobs.get(id);
        __mpxEncoder.jobs.delete(id);
        error ? job.reject(new Error(error)) : job.resolve(blob);
    };
    worker.onerror = event => {
        const error = new Error('Layer encoder worker failed: ' + (event.message || 'unknown'));
        for (const job of __mpxEncoder.jobs.values()) job.reject(error);
        __mpxEncoder.jobs.clear();
        __mpxEncoder.worker = null;
        worker.terminate();
    };
    return __mpxEncoder.worker = worker;
}

// The layer as a PNG blob, encoded in the encoder worker. If the worker fails the
// layer is encoded on the main thread, with a warning: still correct, only slower.
async function __mpxEncodeLayerBlob(pixels, width, height) {
    const id = ++__mpxEncoder.next;
    try {
        return await new Promise((resolve, reject) => {
            __mpxEncoder.jobs.set(id, { resolve, reject });
            __mpxEncoderWorker().postMessage({ id, pixels, width, height });
        });
    } catch (error) {
        __mpxEncoder.jobs.delete(id);
        console.warn('[mpx] layer encoder worker failed; encoding on the main thread', error);
        const blob = await new Promise(resolve => __mpxPackLayer(pixels, width, height).toBlob(resolve, 'image/png'));
        if (!blob) throw new Error('Could not encode a layer');
        return blob;
    }
}

function __mpxProject() {
    const paint = __mpxPainter();
    if (!paint?._mpxLayers || __mpxRestoringLayers || __mpxResizeBusy) return null;
    __mpxCaptureLayer(paint);
    return __mpxAssembleProject(paint);
}

// The whole project with every picture inline: a .cfs file, or the hand-over to a remounted panel.
function __mpxAssembleProject(paint) {
    const { width, height } = paint.canvas;
    const { layers, active } = paint._mpxLayers;
    return { version: __mpxProjectVersion, width, height, active, savedAt: Date.now(),
        layers: layers.map(({ pixels, ...layer }) => ({ ...layer, png: __mpxEncodeLayer(pixels, width, height) })) };
}

// Uploads every layer the host does not hold yet through `upload(blob) -> name`, then
// returns the manifest naming each layer's picture. The canvas is read back once, up
// front; a stroke that ends during an upload stores a new buffer, which the next round
// uploads. Returns null when the save has to wait (resize, restore, or painting that
// keeps outrunning the uploads); the caller keeps its dirty flag and tries again.
async function __mpxManifestAsync(upload) {
    if (__mpxRestoreFailed) throw Object.assign(new Error('The saved painting could not be loaded'), { code: 'restore-failed' });
    const paint = __mpxPainter();
    if (!paint?._mpxLayers || __mpxRestoringLayers || __mpxResizeBusy) return null;
    __mpxCaptureLayer(paint);
    const { width, height } = paint.canvas;
    for (let round = 0; round < 3; round++) {
        if (paint !== __mpxPainter() || __mpxRestoringLayers || __mpxResizeBusy) {
            console.info('[mpx] painter replaced or busy during layer upload; save deferred');
            return null;
        }
        const { layers, active } = paint._mpxLayers;
        const unnamed = layers.map(layer => layer.pixels).filter(pixels => pixels && !__mpxLayerNames.has(pixels));
        if (!unnamed.length) {
            return { version: __mpxManifestVersion, width, height, active, savedAt: Date.now(),
                layers: layers.map(({ pixels, ...layer }) => ({ ...layer, layer: pixels ? __mpxLayerNames.get(pixels) : null })) };
        }
        for (const pixels of unnamed) __mpxLayerNames.set(pixels, await upload(await __mpxEncodeLayerBlob(pixels, width, height)));
    }
    console.info('[mpx] layers kept changing during upload; save deferred');
    return null;
}

// The host no longer holds these pictures: forget them so the next save uploads them again.
function __mpxForgetLayerNames(names) {
    const gone = new Set(names);
    for (const { pixels } of __mpxPainter()?._mpxLayers?.layers ?? []) {
        if (pixels && gone.has(__mpxLayerNames.get(pixels))) __mpxLayerNames.delete(pixels);
    }
}

// The host has the painting: drop what 0.12 and earlier left in localStorage.
function __mpxForgetLocalProject() {
    localStorage.removeItem(__mpxLegacyProjectKey);
    localStorage.removeItem(paletteStorage.key);
}

function __mpxReadLayerImage(url, width, height) {
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.onerror = () => reject(new Error('Invalid layer image'));
        image.onload = () => {
            try {
                const context = __mpxLayerCanvas(null, width, height).getContext('2d');
                context.drawImage(image, 0, 0, width, height);
                resolve(context.getImageData(0, 0, width, height).data);
            } catch (error) { reject(error); }
        };
        image.src = url;
    });
}

// Version 2 replaced the layer flags `spectral` and `pushBelow` with `mix`. A .cfs
// file is version 2, every picture inline as `png`.
const __mpxProjectVersion = 2;
// Version 3 is what the host saves: the fields of version 2, with each picture named
// by `layer` (its hash in the host's layer store) instead of carried inline.
const __mpxManifestVersion = 3;
const __mpxLayerHash = /^[0-9a-f]{64}$/;

// Brings a layer of any supported version to the current fields, or throws.
function __mpxMigrateLayer(layer, version) {
    if (version === 2 || version === 3) {
        if (!__mpxMixModes.includes(layer.mix)) throw new Error('Invalid layer mix');
        return layer;
    }
    // Version 1 stored on its spectral layers pigment meant to be KM-mixed when shown
    // (push strokes included), so they stay km and look exactly as before.
    const { spectral, pushBelow, ...rest } = layer;
    if (typeof spectral !== 'boolean' || (pushBelow !== undefined && typeof pushBelow !== 'boolean'))
        throw new Error('Invalid layer');
    return { ...rest, mix: spectral ? 'km' : 'normal' };
}

async function __mpxDecodeProject(project, width, height) {
    const { version, width: w, height: h, active, layers } = project;
    if (![1, 2, __mpxManifestVersion].includes(version) || !Number.isInteger(w) || !Number.isInteger(h) ||
        w < 1 || h < 1 || w > 4096 || h > 4096 ||
        !Array.isArray(layers) || !layers.length || layers.length > __mpxLayerLimit ||
        new Set(layers.map(layer => layer.id)).size !== layers.length ||
        !layers.some(layer => layer.id === active)) throw new Error('Invalid layered project');
    const decoded = [];
    for (const layer of layers) {
        const { id, name, visible, locked, opacity, mix, png, layer: hash } = __mpxMigrateLayer(layer, version);
        const named = version === __mpxManifestVersion;
        if (!Number.isSafeInteger(id) || id < 1 || typeof name !== 'string' ||
            typeof visible !== 'boolean' || typeof locked !== 'boolean' ||
            !Number.isFinite(opacity) || opacity < 0 || opacity > 1 ||
            (named ? hash !== null && !__mpxLayerHash.test(hash)
                : png !== null && !/^data:image\/png;base64,/.test(png))) throw new Error('Invalid layer');
        const source = named ? hash && '/mpx/canvas/layer?hash=' + hash : png;
        let pixels = null;
        if (source) {
            const packed = await __mpxReadLayerImage(source, w * 2, h);
            pixels = new Uint8ClampedArray(w * h * 4);
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    const dst = (y * w + x) * 4;
                    const rgb = (y * w * 2 + x) * 4;
                    pixels.set(packed.subarray(rgb, rgb + 3), dst);
                    pixels[dst + 3] = packed[rgb + w * 4];
                }
            }
        }
        const sized = __mpxResampleLayer(pixels, w, h, width, height);
        // Unchanged size: these are exactly the pixels stored under that name.
        if (named && sized && sized === pixels) __mpxLayerNames.set(sized, hash);
        decoded.push({ id, name: name.slice(0, 64), visible, locked, opacity, mix, pixels: sized });
    }
    return { active, layers: decoded };
}

async function __mpxRestoreLayers(paint, hostProject) {
    const { width, height } = paint.canvas;
    const state = __mpxLayerState(paint);
    __mpxRestoringLayers = true;
    try {
        const raw = localStorage.getItem(__mpxLegacyProjectKey);
        const local = raw ? JSON.parse(raw) : null;
        const project = local && (!hostProject || (local.savedAt || 0) >= (hostProject.savedAt || 0))
            ? local : hostProject;
        if (project) {
            const restored = await __mpxDecodeProject(project, width, height);
            Object.assign(state, restored);
            __mpxLayerSequence = Math.max(__mpxLayerSequence, ...state.layers.map(layer => layer.id));
        } else {
            const legacy = paletteStorage.load();
            if (legacy) state.layers[0].pixels = await __mpxReadLayerImage(legacy, width, height);
        }
    } catch (error) {
        console.warn('[mpx] layered project restore failed', error);
        __mpxRestoreFailed = true;
        alert('Could not restore the saved layer project. Saving is paused until you change the painting, so the saved copy is not replaced.');
    } finally {
        __mpxLoadActiveLayer(paint);
        paint.clearHistory();
        __mpxSaveLayerFrame(paint, false);
        updateHistoryButtons();
        __mpxRestoringLayers = false;
    }
}

async function __mpxImportProject(project) {
    if (!__mpxPainter() || __mpxRestoringLayers || __mpxResizeBusy || isDrawing || __mpxAgentPainting) return false;
    // Decode before editing any layer or asking the painter to change size.
    __mpxRestoringLayers = true;
    try {
        if (!Number.isInteger(project.width) || !Number.isInteger(project.height)) throw new Error('Invalid project dimensions');
        const logical = Math.round(project.width * RESIZE_MIN / __MPX_BASE_CANVAS.width);
        const { width, height } = __mpxTargetPixels(logical);
        const state = await __mpxDecodeProject(project, width, height);
        const livePainter = __mpxPainter();
        if (!livePainter) return false;
        if (width !== mixCanvas.width || height !== mixCanvas.height) await _commitResize(Math.max(RESIZE_MIN, Math.min(RESIZE_MAX, logical)));
        const paint = __mpxPainter();
        Object.assign(__mpxLayerState(paint), state);
        __mpxLayerSequence = Math.max(__mpxLayerSequence, ...state.layers.map(layer => layer.id));
        __mpxLoadActiveLayer(paint);
        __mpxSaveLayerFrame(paint, false);
        updateHistoryButtons();
        saveCanvasToStorage();
        return true;
    } finally {
        __mpxRestoringLayers = false;
    }
}
