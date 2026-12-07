# 图层

画布可以分层，你和用户的权限一样：用户在图层面板里能做的，`canvas_layers` 都能做。DSH 先 `canvas_tools` 加载 `layers` 组。

## 先弄清现状

`canvas_state` 的 `layers` 给出：`items`（从下往上）、`active`（当前层 id）、`limit`（最多几层，现在是 32）、`modes`（可选的混合模式）。

- **落笔和清空只作用于当前层**，当前层必须可见、没锁。被拒时先看是不是锁了或藏了。
- `canvas_glance` / `canvas_look` / `canvas_sample` 看到的是所有可见层合成后的样子。

## 什么时候分层

- 以后可能要单独改、单独藏、单独调透明度的部分分一层：背景、人物、一遍罩染、草稿。
- **不要一笔一层**。每层都占内存，还会让用户的图层面板变得难用。一张画通常三到八层就够。
- 起草稿：新建一层画草稿，正式稿另起一层画；画完把草稿层藏起来（`visible` + `on: false`），别删，用户可能还要对照。

## 操作

一次调用可以带多条 `edits`，按顺序执行。`add` 和 `duplicate` 会把新层设为当前层，后面不写 `layer` 的编辑就落在新层上：

```json
{ "edits": [
  { "action": "add" },
  { "action": "rename", "name": "人物" },
  { "action": "mix", "mix": "multiply" }
] }
```

| action | 参数 | 说明 |
|---|---|---|
| `select` | `layer` | 切换当前层 |
| `add` | — | 在当前层上方新建空白层 |
| `duplicate` | `layer` | 复制一层，放在它上方 |
| `delete` | `layer` | 删除；锁定的层和最后一层删不掉 |
| `move` | `layer`, `to` | `up` / `down` / `top` / `bottom`，或位置数字（0 是最底层） |
| `rename` | `layer`, `name` | 最多 64 字 |
| `opacity` | `layer`, `opacity` | 0~1；写成 60 会按 60% 理解并在回复里说明 |
| `visible` | `layer`, `on` | 显示 / 隐藏 |
| `locked` | `layer`, `on` | 锁定后不能画、不能删 |
| `mix` | `layer`, `mix` | 见下 |

除了 `select`，每条编辑都是一步撤销，用户随时可以撤回。

## 混合模式

- `push`（面板里叫"正常"）：这层的笔触会推动、混合下面的颜料，像在同一张纸上画。默认就是它。
- 其余是 Photoshop 式的混合模式（`multiply` 正片叠底、`screen` 滤色、`overlay` 叠加……）：层内照常按颜料混色，整层再按模式叠到下面（纸面也算）。阴影常用 `multiply`，提亮用 `screen`。

## 回复怎么读

每条编辑一行：做了，或没做和原因（层数到上限、层被锁、已经是这样……）。最后列出整个图层栈，`*` 是当前层。到上限时先删掉用不上的层，再新建。
