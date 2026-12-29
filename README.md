# Paint

Paint 是一个基于 Tauri 的桌面绘图、修图与二创工作台。从扫描稿、照片或透明画布开始，可以在本机完成绘制、合成、调色和导出。Codex 协作和 Infer Runtime 各有独立入口，手工编辑流程可以离线使用。首次打开会载入一份可编辑的翠鸟习作。

## 运行

    npm ci
    npm run desktop

运行 npm run dev 可以启动浏览器预览。运行 npm run desktop:build -- --debug 可以生成本地 macOS 调试包。Web 预览和桌面端都需要 WebGL2。

## 编辑

- 像素图层可以置入、复制、重命名、排序、隐藏和锁定，并调整不透明度。像素层和调整层都支持正常、正片叠底、滤色、叠加、柔光、变暗和变亮。打开图片时，应用将原图锁为底层，提供一层可编辑的补笔图层。
- 矩形、套索和选区画笔可以新增、相加、减去和反选。桌面版也能用本地 SAM 点选主体。选区限制落笔与修复范围，也可以转为像素层或调整层的可编辑蒙版。图层面板的调整菜单包含基础光色、阴影与高光、亮度与对比度、RGB 色阶和曲线、曝光、白平衡、分色相调节、自然饱和度、色彩平衡、黑白、照片滤镜、通道混合、可选颜色、三维 .cube LUT、质感、反相、色调分离、阈值和渐变映射。
- 选区可以复制到独立像素层，也可以从导出菜单保存为透明 PNG。两条路径都使用已采纳的合成画面，并保留选区边缘的透明度。
- 在属性面板点「添加蒙版」或「编辑蒙版」，可直接在当前像素层或调整层上画出、擦除蒙版范围。画完每一笔即可看到图层效果，也可以单独撤销。工具栏可切换蒙版覆盖预览，点「完成蒙版编辑」回到原工具。
- 画笔和橡皮擦有硬圆、柔圆和铅笔预设，支持颜色、直径、硬度、流量和笔尖压感。另有吸管、移动、图层翻转、裁切、画布旋转和自动色阶。
- 选中可编辑的像素层，按 T 进入图层变换。拖动角点等比缩放，拖动圆形手柄旋转，按住 Shift 可按 15° 吸附，拖动框内可移动。属性面板也可输入缩放百分比和旋转角度。图层蒙版跟随变换，松手后可单次撤销。项目保留原始像素，重开后仍可改这些参数。
- 仿制图章和修复画笔从已采纳的合成画面取样。第一次单击设置取样点，之后按住 Option 单击可换点。图章直接复制纹理和颜色，修复画笔把取样纹理与目标区域的周边色调结合。每笔以独立像素层保存，支持撤销和图层不透明度。
- 保存为 .paintdoc 可继续编辑原图、像素图层和调整层。当前写入 v6，支持打开 v1–v5 文件。项目会嵌入已载入的 LUT。PNG 导出保留透明度，JPEG 导出使用白色底。当前处理范围是 8 位 RGBA、最长边 8192 px 和总计 4800 万像素的文档。
- 桌面版会自动保存已经落定的改动，状态栏显示保存进度。重新启动时会恢复上一次的草稿和活动图层。恢复副本存放在 Paint 的本机应用数据目录，手动保存项目会更新项目文件并清理恢复副本。

| 快捷键 | 操作 |
| --- | --- |
| B / E / I | 画笔 / 橡皮擦 / 吸管 |
| V / M / C / H | 移动 / 矩形选区 / 裁切 / 抓手 |
| T / ⌘T | 图层变换 |
| L / Q / W | 套索 / 选区画笔 / 主体选择 |
| S / J / R | 仿制图章 / 修复画笔 / 本地 AI 修复 |
| ⇧ / ⌥ | 绘制选区时添加 / 减去 |
| 空格拖动 / 滚轮 | 平移 / 缩放 |
| [ / ] | 减小 / 增大笔刷 |
| ⌘Z / ⇧⌘Z | 撤销 / 重做 |
| ⌘N / ⌘O / ⌘S | 新建 / 打开 / 保存项目 |
| ⌘0 / ⌘1 | 适应窗口 / 实际像素 |

## 本地 AI 修复与主体选择

在 Infer Runtime 的「Apps 与访问」为 Paint 建立 Consumer，按需授予 `vision.complete_image` 和 `vision.segment_subject`，并允许本地专用、离线和无回退的请求约束。随后在 Paint 的「本地 AI 修复」或「主体选择」面板选择该 App 的凭证文件，两项功能共用这份连接设置。Paint 使用与 Shadow 同版本的 Infer Runtime Rust SDK，从本机服务发现连接地址。开发环境也可用 `PAINT_INFER_CREDENTIAL_FILE` 指定凭证文件，用 `PAINT_INFER_ENDPOINT` 指定数值型 loopback 调试地址。

应用记录中的请求约束如下。

```toml
[apps.paint.request_overrides]
placement = ["local_only"]
offline_required = true
fallback = ["none"]
```

圈选或涂画污点，点击「生成修复」。Paint 把选区及周边裁成模型所需的 512 × 512 图像，发送给本机 LaMa。返回的像素按原比例放回蒙版内，预览可取消、独立开关或采纳为修复图层。推理时可继续绘制。采纳前会核对修复区域的底图是否已经变化。

按 W 后在主体内部点一下，Paint 从本机 SAM 获取灰度蒙版，并切换到选区画笔。直接涂画可以添加，按住 Option 涂画可以减去。点「新建局部调整」把当前蒙版带入所选调整层。保存项目会同时保存 SAM 蒙版和手动修边。

## 与 Codex 协作

桌面版在右侧 **Codex** 面板连接本机已登录的 Codex。输入区右下角的模型菜单同时提供该模型支持的思考强度。圈选画面后发送消息，Paint 会附带当前画布快照和选区裁图。选区是本次提案的编辑边界。处理期间可以继续使用画布工具。

每条笔画和每项调整各有一个预览层。多轮提案各自保留，可通过「待选提案」切换，取消勾选可在画布里对照差异。点击「保留所选」把勾选的层加入图层栈，这次采纳可整体撤销。会话中的图层链接可以选中已采纳的图层。

重开同一项目时，桌面版会恢复本机保存的近期对话和采纳记录。再次发送时，Codex 会结合近期对话，以及当前画布和选区。项目文件可单独分享，对话文本留在本机的 Paint 数据中。待选预览在当前会话内有效，需要保留的结果可以先采纳并保存成图层。

点亮对话框里的「草图生成」后，输入想要的效果。Paint 会把圈选区域内的草图发送给已登录的 Codex；没有选区时使用整幅画布。生成的图片作为独立候选层预览，可以采纳后继续调色、画蒙版或与 Codex 对话。

「打开提案文件」也可以读取本地 JSON。笔画坐标以当前选区为基准，未选择时以画布为基准。调整操作可通过归一化 region 和像素 feather 指定区域及羽化。模型发现使用本机 Codex CLI，环境变量 PAINT_CODEX_BIN 可显式指定 CLI 路径。

    {
      "version": 1,
      "name": "补一笔",
      "actions": [
        {"kind": "stroke", "color": "#354758", "size": 6, "points": [[0.23, 0.53], [0.28, 0.58], [0.34, 0.59]]},
        {"kind": "adjustment", "tone": {"exposure": 0.12, "saturation": -0.05}}
      ]
    }

## 后续开发目标

Paint 的目标是让插画、照片修饰和图像二创都可以在一个项目中独立完成，并让 AI 参与可以回看和修改的创作过程。后续优先用实际作品验证以下流程。

1. **多素材组稿与交付。** 先补图层分组、剪贴调整、可编辑文字和分层交换。用一份混合照片、手绘、文字的项目验证跨应用交接，明确哪些层能保留编辑性。OpenRaster 适合作为基础交换目标，再按项目需要验证 PSD 的兼容范围。 [Krita OpenRaster](https://docs.krita.org/en/general_concepts/file_formats/file_ora.html) · [Photoshop 局部调整](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/color-adjustment-fill-layers/use-layer-masks-to-target-adjustments.html)
2. **笔刷和大图精度。** 完善压感曲线、笔画稳定和可管理的笔刷预设，再补 ICC 色彩管理及高位深。以 6000 × 4000、30 层的工程记录绘制预览延迟、峰值内存和保存恢复表现，并检查导出颜色。 [Clip Studio 笔刷设置](https://help.clip-studio.com/en-us/manual_en/240_brushes/Customizing_brush_tools.htm) · [Krita 色彩管理](https://docs.krita.org/en/general_concepts/colors/color_managed_workflow.html)
3. **用画布表达意图。** 让用户用草图、蒙版和参考层指定 AI 可以查看与修改的范围。把候选方案保存为可对照的项目版本，留下输入范围、提示和已采纳图层，便于重开后继续手工调整或交给 AI 改下一稿。 [Photoshop 参考图](https://helpx.adobe.com/photoshop/desktop/create-open-import-images/create-images/use-reference-images-for-consistent-results.html) · [Photoshop 图层复合](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/create-layer-compositions/create-and-manage-layer-comps.html)

## 源码入口

- [编辑界面](src/ui/App.tsx)负责工具、面板和文件操作。
- [文档模型](src/editor/document.ts)、[撤销历史](src/editor/store.ts)和[像素区块](src/editor/raster.ts)定义可编辑数据及其生命周期。
- [WebGL2 合成器](src/editor/renderer.ts)由交互预览、色阶采样和原分辨率导出共用。
- [项目格式](src/editor/project.ts)保存原始图片和改动区块。[桌面入口](src-tauri/src/main.rs)通过原生文件对话框读写二进制数据。
- [协作面板](src/ui/CodexDock.tsx)和[提案执行](src/editor/proposal.ts)处理画布上下文与预览。[Codex 桥接](src-tauri/src/codex/mod.rs)在桌面进程中管理本机会话和图片输入。

## 示例素材

[翠鸟习作](public/kingfisher.png)由内置 ImageGen 生成。生成提示如下。

> Use case: illustration-story. Asset type: a single flat, edge-to-edge sample scan for a lightweight desktop image editor called Paint. Original naturalist sketchbook study of a warm rust-and-indigo kingfisher perched on one diagonal budding branch. The bird is the main subject, with open unpainted warm off-white paper around it and a few loose graphite studies of feather shapes in the lower right. Scanned cotton paper with genuine fine tooth and a little uneven natural warmth, graphite and fine ink contour lines visible through rich transparent watercolor washes, subtle pooling and dry-brush details, observant rather than stylized. Landscape, roughly 4:3, calm centered composition, generous but not excessive empty paper, subject fills more than half the composition. Flat scan, directly overhead, crop to paper edges. No captions, no lettering, no hand, no physical border, no branding, no logos, no watermark.
