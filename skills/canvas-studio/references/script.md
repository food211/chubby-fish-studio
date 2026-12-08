# 用脚本下笔

`canvas_script` 让你写一小段 JavaScript 来算路径，再一笔一笔画出来。规矩和 `canvas_draw` 一样：先看过整张画才能画、多层时要说明画在哪层、整段脚本的笔算一步撤销、录制照常生效。脚本还能自己排步骤——换层、圈选区、看图——所以一次调用能做完原来三四次调用的事。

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
| 步骤函数 | `layer`、`addLayer`、`select`、`deselect`、`see`：管后面的笔落在哪、回复带回什么图 |

标准 JavaScript 都能用（`Math`、循环、函数、数组）。脚本是同步的，自己读不到画布（`see()` 的图是随回复交给你的，不是交给脚本），也没有文件、网络之类的东西。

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
| `mirror(points, 'x' \| 'y', at)` | 镜像：`'x'` 左右翻、`'y'` 上下翻；不给 `at` 就关于画布中线，给了就关于那条线（像素）。`points` 也可以直接是路径字符串。水面倒影：`fill(mirror(形状, 'y', 水面的y), …)`，不用自己把每个坐标算一遍 |

### 填色函数

调用就画，各算一笔。笔刷大小跟着形状走，所以 `options` 里**不能带 `size`**，其余同 `stroke`；另外可以带 `outline: { color, size }`，沿形状边缘描一圈线。

| 函数 | 作用 |
|---|---|
| `fill(vertices, options)` | 填一个多边形，`[[x, y], …]` 至少三个顶点 |
| `fill('x,y q … c …', options)` | 填一条带曲线的闭合轮廓，写法同选区和 `canvas_draw` 的 `fill: true` |
| `fillEllipse(cx, cy, rx, ry, options)` | 填一个椭圆 |

多边形和曲线轮廓的填色会被裁在轮廓之内，边缘是硬的；椭圆不裁，软笔、水彩笔的边仍然是软的。

### 渐变填色

`fillGradient(shape, 渐变)` 把一个闭合形状一次填成渐变，不透明，中间的颜色按颜料混出来（蓝到黄的中间是绿，不是灰）。要做体积的明暗、天空、汤面这种平滑过渡就用它——拿软笔一层层叠会留下接缝。

```js
// 线性：从 from 到 to，2~8 个颜色均匀排开
fillGradient('0,0 680,0 680,300 0,300', { from: [0, 0], to: [0, 300], colors: ['#8ec5ff', '#fff3d6'] })
// 径向：第一个颜色在圆心，向外到 radius；圆心可以在形状外面，radius 写 [rx, ry] 是椭圆
fillGradient(arc(200, 390, 150, 150), { center: [150, 330], radius: 230, colors: ['#8fb4bd', '#3f5f68', '#1c2f36'] })
```

`shape` 是顶点数组或路径字符串。渐变只落在这个形状里（有选区时再裁一次），画在正在画的那一层，算在 60 笔的上限里。

### 步骤函数

图层和选区写在哪一行，就从那一行起生效；`see` 只能写在最后。坐标都是画布像素。

| 函数 | 作用 |
|---|---|
| `layer(id)` | 之后的笔落在这一层。层要存在、可见、没锁 |
| `addLayer(name)` | 在正在画的那层上面新建一层，之后的笔落在新层上。名字可不写 |
| `symmetry(尺, …)` | 对称尺：之后的每一笔、填色、橡皮、渐变都会在每个对称位置再来一份，`symmetry()` 收起。尺的写法：`'x'` / `'y'`（画布中线）、`{x: 340}` 竖线、`{y: 352}` 横线、`{through: [x, y], angle: 30}` 任意斜线、`{center: [x, y], count: 6}` 绕中心转 6 份、再加 `mirror: true` 每份还镜像（万花筒）。可以同时放几把尺，效果相乘（一竖一横 = 4 份）。每一份都算一笔，受 60 笔上限约束。适合脸、花、雪花、纹样；倒影要换颜色，用 `mirror` |
| `select(shape, jitter = 1)` | 之后的笔只落在这个闭合形状里。`shape` 是顶点数组（比如 `arc(...)` 的结果）或路径字符串；`jitter` 是边缘手抖的像素数，要整齐的边写 0 |
| `deselect()` | 放开选区。脚本结束时没放开的选区会一直留着 |
| `erase(shape)` | 把正在画的那层上这个闭合形状擦成透明，露出下面的层或纸。`shape` 同 `select`。有选区时只擦选区里的部分 |
| `see()` | 把画完后的整幅画作为缩略图带回来 |
| `see("content")` | 同上，但裁掉四周的空白，只留有画的部分 |
| `see(x1, y1, x2, y2)` | 把画完后的这个矩形放大带回来。也可以写成比例字符串 `see("0.2,0.3 0.45,0.55")`，和调用的 `see` 参数同一种写法 |

每种 `see` 最后都可以再加一个数字，指定这张图最长边多少像素：`see(480)`、`see("content", 600)`、`see(90, 300, 620, 566, 1000)`。缩略图 160–640（默认 360），放大图 240–1200（默认 640）。默认的不够看清就直接在这里要大一点，省得画完再单独放大一次。

- **多层画布**：要么调用时带 `layer`，要么在第一笔之前写 `layer(id)`，否则一笔不画。
- **看图由你定**：脚本里写了 `see`，回复就只带这几张（最多 4 张，每张都花 token）；一张都没写，按调用的 `see` 参数来——默认一张整幅缩略图，`"none"` 不带。有东西要判断才看：铺底色、排一片草这类不会出错的步骤不用看，改完五官、对齐边缘这类才值得放大看。
- **`see` 只能放在脚本末尾**，可以连着写几个（整幅加几处放大）。它后面再下笔、换层、圈选区会报错、整段不画：脚本看不懂图，中途的图救不了后面的笔。想看了再决定下一步，就在那里结束脚本，剩下的写成下一段。
- **改局部用橡皮**：`erase(形状)` 擦掉再补几笔，比撤销整段重写省得多。要擦一条线而不是一块，给 `stroke` 加 `tool: "erase"`，擦出正好 `size` 宽的一条。擦也算在 60 笔的上限里。
- **选区管所有落笔**：`select` 之后的 `stroke`、`fill`、`fillEllipse`、`erase` 都只作用在选区里。
- **撤销**：一段脚本的笔（跨几层也一样）是一步。中间新建了图层的话分三步退：新层上的笔、图层本身、之前的笔。

## 上限

- 一段脚本最多 **60 笔**、6000 个点，计算时间 1 秒。
- 每一笔都要真的在画布上混色，大约半秒一笔，60 笔就是半分钟。想画一大片，分几段脚本。
- 一段脚本最多 4 个 `see`。
- 脚本出错、或哪一步做不了（图层不存在、选区没围出面积）时**什么都不会做**，回复里会给出行号或那一步的原因，改了重发就行。

## 例子

底色、新层、圈住再画、放大看，一次做完：

```js
layer(1)
fill('60,60 620,60 620,500 60,500', { color: '#f0e2c0', brushType: 'circle', strength: 100, wetness: 0 })
addLayer('披萨')
fillEllipse(340, 280, 190, 190, { color: '#d9a441', brushType: 'circle', strength: 100, wetness: 0 })
select(arc(340, 280, 170, 170))                  // 酱只落在饼边以内
for (let i = 0; i < 8; i++)
  stroke([[150, 120 + i * 45], [530, 130 + i * 45]], { color: '#c8452c', size: 44, brushType: 'circle' })
deselect()
see(140, 80, 540, 480)
```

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
