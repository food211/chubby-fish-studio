# 用脚本下笔

`canvas_script` 让你写一小段 JavaScript 来算路径，再一笔一笔画出来。它和 `canvas_draw` 走同一条路：先看过整张画才能画、每一笔都是真实的颜料混色、整段脚本算一步撤销、选区和录制照常生效。

## 什么时候用

- 有规律、要重复的东西：排线、草、发丝、雨、栅栏、一圈花瓣。
- 路径来自公式：螺旋、波浪、放射线、沿一条曲线等距分布。
- 笔触之间有渐变：越远越细、越淡、越稀。

单独一两笔、或者形状不规则要边看边改的，直接用 `canvas_draw` 更省事。

## 脚本里有什么

| 名字 | 内容 |
|---|---|
| `canvas` | `{ width, height }`，画布像素尺寸 |
| `brush` | `{ type, size, strength, wetness, color }`，面板当前的设置 |
| `stroke(points, options)` | 画一笔 |
| `print(...)` | 把数值带回来，调试用 |

标准 JavaScript 都能用（`Math`、循环、函数、数组）。脚本是同步的，不能读画布，也没有文件、网络之类的东西。

### stroke

- `points`：`[[x, y], …]` 或 `[[x, y, 笔压], …]`，**画布像素**，笔压 0~1。
- **路径原样照画，不会自动圆滑**。要曲线就自己多取几个点；要笔压起作用，带上 `usePressure: true`。
- `options` 可以带：`color`、`size`、`strength`、`wetness`、`spacing`、`brushType`、`tool`、`usePressure`、`pressureCurve`、`drip`、`dripAmount`，含义和范围同 `parameters.md`。不写的沿用面板当前设置。
- `canvas_draw` 里的形状写法（椭圆、多边形填充、镜像、收笔、抖动）这里都没有，路径完全由你算。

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

自己带一个随机数种子（像上面的 `rand`），同一段脚本重跑会得到同一幅画，撤销后微调参数才有可比性。`Math.random()` 也能用，只是每次不一样。
