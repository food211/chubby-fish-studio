# 素材与出处 / Credits

## 上游绘画应用

`client.js` 由 Mixbox Palette（本项目作者自己的颜料混色作画应用）的源码在构建期打包生成：

- 打包方式：`build/build-client.mjs` 默认读取仓库内 `vendor/app-src/`（上游源码的 vendored 副本，已打 DSH
  补丁），拼上 `build/runtime.js` 生成 `client.js`；`--src` 仍可从原样上游 checkout 构建并自行打补丁。
- 上游源码以 vendored 副本随本仓库分发在 `vendor/app-src/`（取自 [Mixbox Palette](https://github.com/food211/Mixbox-Palette)，已打补丁）。
- 生成的 `client.js` 里包含该应用的运行时代码，其版权归原作者（本仓库作者）所有，按本仓库的 MIT 许可一并提供。

## 图标

工具栏与界面中的部分图标来自 [Bootstrap Icons](https://icons.getbootstrap.com/)（MIT）。原始声明：

- Bootstrap Icons, Copyright (c) The Bootstrap Authors, licensed under MIT.
- 许可全文见上游仓库 <https://github.com/twbs/icons/blob/main/LICENSE>。

插件的 `icon.svg`（叼着笔的胖鱼）由本仓库自行绘制，同样按 MIT 提供。

## 颜料混色引擎

KM 混色查找表与内核来自上游应用自写的实现（不使用 npm 上的 `mixbox` 包），随 `client.js` 一并分发。
