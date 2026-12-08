# 用脚本下笔

`canvas_script` 让你写一小段 JavaScript 来算路径，再一笔一笔画出来。它和 `canvas_draw` 走同一条路：先看过整张画才能画、每一笔都是真实的颜料混色、整段脚本算一步撤销、选区和录制照常生效。

## 什么时候用

- **圆、椭圆、弧、多边形**：只有这里能画（`fillEllipse`、`arc`、`fill`），`canvas_draw` 不再有这些形状。镜像和手抖线也在这里。
- 有规律、要重复的东西：排线、草、发丝、雨、栅栏、一圈花瓣。
- 路径来自公式：螺旋、波浪、放射线、沿一条曲线等距分布。
- 笔触之间有渐变：越远越细、越淡、越稀。

单独一两笔自由的线、带曲线的路径、闭合轮廓填色（`fill: true`）、收笔（`taper`），直接用 `canvas_draw` 更省事，坐标还能用比例。

## 脚本里有什么

| 名字 | 内容 |
|---|---|
| `canvas` | `{ width, height }`，画布像素尺寸 |
| `brush` | `{ type, size, strength, wetness, color }`，面板当前的设置 |
| `stroke(points, options)` | 画一笔 |
| `print(...)` | 把数值带回来，调试用 |
| 路径函数 | `smooth`、`taper`、`arc`、`path`、`wobble`、`mirror`：算出点，交给 `stroke` |
| 填色函数 | `fill`、`fillEllipse`：直接画一块填满的形状 |

标准 JavaScript 都能用（`Math`、循环、函数、数组）。脚本是同步的，不能读画布，也没有文件、网络之类的东西。

### stroke

- `points`：`[[x, y], …]` 或 `[[x, y, 笔压], …]`，**画布像素**，笔压 0~1。
- **路径原样照画，不会自动圆滑**——三个点就是一个尖角。要曲线就套一层 `smooth(points)`，或自己多取几个点；要笔压起作用，带上 `usePressure: true`。
- `options` 可以带：`color`、`size`、`strength`、`wetness`、`spacing`、`brushType`、`tool`、`usePressure`、`pressureCurve`、`drip`、`dripAmount`，含义和范围同 `parameters.md`。不写的沿用面板当前设置。

### 路径函数

都是"点进、点出"，不下笔，可以套着用：`stroke(taper(smooth(pts)), { usePressure: true })`。和 `canvas_draw` 里同名的写法是同一套算法，画出来一样。

| 函数 | 作用 |
|---|---|
| `smooth(points, rounds = 2)` | 把折线磨圆成曲线，两端不动。三四个点就能出一条顺的弧 |
| `taper(points, 'in' \| 'out' \| 'both')` | 给起笔、收笔或两头加笔压渐变（1 降到 0.3）。下笔时带 `usePressure: true`，想和 `canvas_draw` 的收笔一样再加 `pressureCurve: 'soft'` |
| `arc(cx, cy, rx, ry, from, to)` | 椭圆的轮廓线；给了角度就是一段弧（度，0 朝右，顺时针）。不给角度是整圈 |
| `path('x,y q x,y x,y c …')` | 把带 `q` / `c` 贝塞尔曲线的路径字符串取成点，写法同 `canvas_draw` 的 `path` |
| `wobble(points, amount)` | 手抖：整条线平滑地偏移最多 `amount` 像素（0~20），两端默认不动。每次跑结果不同 |
| `mirror(points, 'x' \| 'y')` | 关于画布中线的镜像 |

### 填色函数

调用就画，各算一笔。笔刷大小跟着形状走，所以 `options` 里**不能带 `size`**，其余同 `stroke`；另外可以带 `outline: { color, size }`，沿形状边缘描一圈线。

| 函数 | 作用 |
|---|---|
| `fill(vertices, options)` | 填一个多边形，`[[x, y], …]` 至少三个顶点 |
| `fill('x,y q … c …', options)` | 填一条带曲线的闭合轮廓，写法同选区和 `canvas_draw` 的 `fill: true` |
| `fillEllipse(cx, cy, rx, ry, options)` | 填一个椭圆 |

多边形和曲线轮廓的填色会被裁在轮廓之内，边缘是硬的；椭圆不裁，软笔、水彩笔的边仍然是软的。

## 上限

- 一段脚本最多 **60 笔**、6000 个点，计算时间 1 秒。
- 每一笔都要真的在画布上混色，大约半秒一笔。60 笔就是半分钟，画完再看一眼，再写下一段。想画一大片，分几段脚本，每段之间 glance。
- 脚本出错时**一笔都不会画**，回复里会给出行号和原因，改了重发就行。

## 例子

一丛草，近处的高而粗，随一阵慢风倾斜：

```js
let seed = 7
const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647
const ground = canvas.height * 0.62
const greens = ['#2f6b2a', '#3f8a34', '#5aa63c', '#1f4f24']
for (let i = 0; i < 45; i++) {
  const x = rand() * canvas.width
  const depth = rand()                       // 0 远，1 近
  const y = ground + depth * (canvas.height - ground)
  const tall = 18 + depth * 60
  const lean = Math.sin(x / 120) * 0.5 + (rand() - 0.5) * 0.4
  const pts = []
  for (let t = 0; t <= 1; t += 0.2) pts.push([x + lean * tall * t * t, y - tall * t, 1 - t * 0.85])
  stroke(pts, { brushType: 'circle', color: greens[i % greens.length], size: 1.5 + depth * 3,
    strength: 90, wetness: 0, usePressure: true })
}
```

一排树，每棵是一个梯形树干加三团树冠，远小近大：

```js
for (let i = 0; i < 6; i++) {
  const x = 70 + i * 105, s = 0.6 + i * 0.12, base = canvas.height * 0.8
  fill([[x - 6 * s, base], [x + 6 * s, base], [x + 3 * s, base - 70 * s], [x - 3 * s, base - 70 * s]],
    { color: '#5a3a22', brushType: 'circle', strength: 100, wetness: 0 })
  for (const [dx, dy, r] of [[-16, -78, 22], [16, -80, 22], [0, -104, 26]])
    fillEllipse(x + dx * s, base + dy * s, r * s, r * s * 0.9, { color: '#2f7a3a', brushType: 'soft', strength: 90, wetness: 0 })
}
```

自己带一个随机数种子（像上面的 `rand`），同一段脚本重跑会得到同一幅画，撤销后微调参数才有可比性。`Math.random()` 也能用，只是每次不一样。
