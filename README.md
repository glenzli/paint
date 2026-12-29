# Paint

Paint 是一个基于 Tauri 的位图编辑与绘画工作台。打开应用会载入一份可编辑的翠鸟习作，也可以从自己的扫描稿、照片或透明画布开始。

## 运行

    npm ci
    npm run desktop

运行 npm run dev 可以启动浏览器预览。运行 npm run desktop:build -- --debug 可以生成本地 macOS 调试包。Web 预览和桌面端都需要 WebGL2。

## 编辑

- 像素图层可以置入、复制、重命名、排序、隐藏和锁定，并调整不透明度。打开图片时，应用将原图锁为底层，提供一层可编辑的补笔图层。
- 使用矩形选区限制落笔范围，或为其下方的图层建立局部调整。图层面板的调整菜单包含基础光色、阴影与高光、亮度与对比度、RGB 色阶和曲线、曝光、白平衡、分色相调节、自然饱和度、色彩平衡、黑白、照片滤镜、通道混合、可选颜色、三维 .cube LUT、质感、反相、色调分离、阈值和渐变映射。每层可重调单独的参数、范围、羽化和强度。
- 画笔和橡皮擦有硬圆、柔圆和铅笔预设，支持颜色、直径、硬度、流量和笔尖压感。另有吸管、移动、图层翻转、裁切、画布旋转和自动色阶。
- 保存为 .paintdoc 可继续编辑原图、像素图层和调整层。项目会嵌入已载入的 LUT，并兼容打开旧版项目。PNG 导出保留透明度，JPEG 导出使用白色底。当前处理范围是 8 位 RGBA、最长边 8192 px 和总计 4800 万像素的文档。

| 快捷键 | 操作 |
| --- | --- |
| B / E / I | 画笔 / 橡皮擦 / 吸管 |
| V / M / C / H | 移动 / 矩形选区 / 裁切 / 抓手 |
| 空格拖动 / 滚轮 | 平移 / 缩放 |
| [ / ] | 减小 / 增大笔刷 |
| ⌘Z / ⇧⌘Z | 撤销 / 重做 |
| ⌘N / ⌘O / ⌘S | 新建 / 打开 / 保存项目 |
| ⌘0 / ⌘1 | 适应窗口 / 实际像素 |

## 与 Codex 协作

桌面版在右侧 **Codex** 面板连接本机已登录的 Codex。输入区右下角的模型菜单同时提供该模型支持的思考强度。圈选画面后发送消息，Paint 会附带当前画布快照和选区裁图。选区是本次提案的编辑边界。处理期间可以继续使用画布工具。

每条笔画和每项调整各有一个预览层。取消勾选可在画布里对照差异。点击「保留所选」把勾选层加入图层栈，这次采用可整体撤销。后续提问会使用更新后的画布。会话随当前文档在本次运行中续接。

「打开提案文件」也可以读取本地 JSON。笔画坐标以当前选区为基准，未选择时以画布为基准。调整操作可通过归一化 region 和像素 feather 指定区域及羽化。模型发现使用本机 Codex CLI，环境变量 PAINT_CODEX_BIN 可显式指定 CLI 路径。

    {
      "version": 1,
      "name": "补一笔",
      "actions": [
        {"kind": "stroke", "color": "#354758", "size": 6, "points": [[0.23, 0.53], [0.28, 0.58], [0.34, 0.59]]},
        {"kind": "adjustment", "tone": {"exposure": 0.12, "saturation": -0.05}}
      ]
    }

## 源码入口

- [编辑界面](src/ui/App.tsx)负责工具、面板和文件操作。
- [文档模型](src/editor/document.ts)、[撤销历史](src/editor/store.ts)和[像素区块](src/editor/raster.ts)定义可编辑数据及其生命周期。
- [WebGL2 合成器](src/editor/renderer.ts)由交互预览、色阶采样和原分辨率导出共用。
- [项目格式](src/editor/project.ts)保存原始图片和改动区块。[桌面入口](src-tauri/src/main.rs)通过原生文件对话框读写二进制数据。
- [协作面板](src/ui/CodexDock.tsx)和[提案执行](src/editor/proposal.ts)处理画布上下文与预览。[Codex 桥接](src-tauri/src/codex/mod.rs)在桌面进程中管理本机会话和图片输入。

## 示例素材

[翠鸟习作](public/kingfisher.png)由内置 ImageGen 生成。生成提示如下。

> Use case: illustration-story. Asset type: a single flat, edge-to-edge sample scan for a lightweight desktop image editor called Paint. Original naturalist sketchbook study of a warm rust-and-indigo kingfisher perched on one diagonal budding branch. The bird is the main subject, with open unpainted warm off-white paper around it and a few loose graphite studies of feather shapes in the lower right. Scanned cotton paper with genuine fine tooth and a little uneven natural warmth, graphite and fine ink contour lines visible through rich transparent watercolor washes, subtle pooling and dry-brush details, observant rather than stylized. Landscape, roughly 4:3, calm centered composition, generous but not excessive empty paper, subject fills more than half the composition. Flat scan, directly overhead, crop to paper edges. No captions, no lettering, no hand, no physical border, no branding, no logos, no watermark.
