# Paint

[English](README.en.md)

Paint 是一个基于 Tauri 的桌面绘图、修图与二创工作台。从扫描稿、照片或透明画布开始，可以在本机完成绘制、合成、调色和导出。想让 Codex 补几笔、做局部调色或沿草图继续画时，可以先在独立图层上对照，挑选想保留的改动。Infer Runtime 提供本地主体选择和修复，手工编辑流程可以离线使用。

## 运行

macOS 预览版下载见 [GitHub Releases](https://github.com/glenzli/paint/releases)。也可以从源码启动。

```sh
npm ci
npm run desktop
```

首次打开会载入一份可编辑的翠鸟习作。运行 `npm run dev` 可以启动浏览器预览。运行 `npm run desktop:build -- --debug` 可以生成本地 macOS 调试包。Web 预览和桌面端都需要 WebGL2。

## 编辑

### 图层、选区与蒙版

- 像素图层可以置入、复制、重命名、排序、隐藏和锁定，并调整不透明度。像素层和调整层都支持正常、正片叠底、滤色、叠加、柔光、变暗和变亮。打开图片时，应用将原图锁为底层，提供一层可编辑的补笔图层。
- 图层组可以嵌套、折叠或穿透合成。按 ⌘G 将所选图层编组，图层面板可以移入或移出组。选中像素层、文字层或图层组，点击「新建剪贴调整」，调色会先作用于目标自己的像素与透明范围。纯调整的 Codex 提案也可以先剪贴预览，再采纳。
- 矩形、套索和选区画笔支持新增、相加、减去、相交和反选。桌面版也能用本地 SAM 点选主体。选区限制落笔与修复范围，也可以转成可编辑蒙版。图层面板的调整菜单包含基础光色、阴影与高光、亮度与对比度、RGB 色阶和曲线、曝光、白平衡、分色相调节、自然饱和度、色彩平衡、黑白、照片滤镜、通道混合、可选颜色、三维 .cube LUT、质感、反相、色调分离、阈值和渐变映射。
- 在属性面板的「保存的选区」给当前范围命名。点名称可载入，更新、改名和删除都可以撤销。选区和手工修边随 `.paint` 保存，也随草稿恢复和画布旋转。裁切后会载入它与当前画布的交集。
- 选区可以复制到独立像素层，也可以从导出菜单保存为透明 PNG。两条路径都使用已采纳的合成画面，保留选区边缘的透明度和当前工作空间的位深。
- 像素层、调整层、文字层和图层组都可使用选区作为蒙版，也可用画笔加减和羽化。文字蒙版随文字移动。穿透组的蒙版约束整组对底图的影响，隔离组的蒙版约束组内合成结果。画完每一笔即可看到效果，也能单独撤销。点「完成蒙版编辑」回到原工具。

### 画笔、变换与修饰

- 画笔提供硬圆、柔圆、铅笔、墨线、喷枪和干刷。铅笔用压感改变粗细与石墨密度，纸纹固定在画布上。墨线随压力改变线宽，抬笔时收锋。喷枪按住停留会积色。干刷顺着笔势留下不均匀的刷毛痕，单笔越长，着色逐渐变淡。各预设可调直径、硬度、流量和笔尖压感，适用于 sRGB 和 16 位 Display P3 像素层。
- 在画笔属性里展开「压感曲线」，可添加、拖动或输入控制点。曲线由轻压到重压单调不减。笔画防抖平滑慢速轨迹，连续快划时加快跟随，转角时保留折点，抬笔时跟到终点再收锋。内置墨线启用 28% 防抖，调至 0 可关闭。点「保存笔刷」可把当前预设、颜色、压感曲线和防抖等参数保存到本机笔刷库。
- 橡皮擦支持笔尖压感。另有吸管、移动、图层翻转、裁切、画布旋转和自动色阶。
- 按 Y 后点击画布建立文字层。在属性面板修改文字、字体、字号、对齐与颜色，可以用移动工具定位。文字内容和样式保留在原生工程中。
- 选中可编辑的像素层，按 T 进入图层变换。拖动角点等比缩放，拖动圆形手柄旋转，按住 Shift 可按 15° 吸附，拖动框内可移动。属性面板也可输入缩放百分比和旋转角度。图层蒙版跟随变换，松手后可单次撤销。项目保留原始像素，重开后仍可改这些参数。
- 仿制图章和修复画笔从已采纳的合成画面取样。第一次单击设置取样点，之后按住 Option 单击可换点。图章直接复制纹理和颜色，修复画笔把取样纹理与目标区域的周边色调结合。每笔以独立像素层保存，支持撤销和图层不透明度。

### 快捷键

| 快捷键 | 操作 |
| --- | --- |
| B / E / I | 画笔 / 橡皮擦 / 吸管 |
| V / M / C / H | 移动 / 矩形选区 / 裁切 / 抓手 |
| T / ⌘T | 图层变换 |
| Y / ⌘G | 文字 / 将所选图层编组 |
| L / Q / W | 套索 / 选区画笔 / 主体选择 |
| S / J / R | 仿制图章 / 修复画笔 / 本地 AI 修复 |
| ⇧ / ⌥ / ⇧⌥ | 绘制选区时添加 / 减去 / 相交 |
| 空格拖动 / 滚轮 | 平移 / 缩放 |
| [ / ] | 减小 / 增大笔刷 |
| ⌘Z / ⇧⌘Z | 撤销 / 重做 |
| ⌘N / ⌘O / ⌘S | 新建 / 打开 / 保存项目 |
| ⌘0 / ⌘1 | 适应窗口 / 实际像素 |

## 项目保存与大图工作流

保存为 `.paint` 可继续编辑原图、图层、蒙版、调整参数和文字。命名选区、AI 方案和已载入的 LUT 也会写入工程。已有 `.paintdoc` 工程将后缀改为 `.paint` 即可打开，文件内容沿用原格式。PNG 导出保留透明度，JPEG 导出使用白色底。

桌面版按需分块打开 `.paint`。在支持文件克隆的 macOS 文件系统上，原生层保留独立的项目快照，直接从中解码 16 位原图，并把未修改的资源复制到首份恢复副本。后续自动保存复用已写入的原图、蒙版和像素区块，只写入新数据和草稿索引。写入期间可以继续绘制，后续完成的笔画会进入下一版草稿。重新启动时会恢复最近写完的草稿和活动图层，也可以读取早期的完整草稿。恢复副本存放在 Paint 的本机应用数据目录。

多图层工作时，局部落笔和擦除只重新合成受影响的视口区域，即使正在编辑底层。撤销历史保留各区块受笔画影响的像素范围。重算范围会包含调色效果需要的邻近像素。连续缩放和平移时沿用最近合成的画面预览，停稳后分块补齐当前视野。此时可以直接落笔，笔尖附近会优先精确合成，其余区域在随后的帧里补齐。

一次 macOS 实测使用同一张 8080 × 6336 的 Sony 照片构建 120 层和 240 层的 16 位 Display P3 工程。在 10.42% 缩放下回放带压感的长笔画，同时执行 PSB 导出和自动保存。下表记录 Paint 与 WebKit 进程的合计内存峰值和记录到的帧间隔，结果随设备、缩放和图层内容变化。

| 工程图层 | 进程内存峰值 | 持笔最长帧间隔 | 超过 100 ms 的帧间隔 |
| --- | --- | --- | --- |
| 120 | 3.57 GiB | 65 ms | 0 |
| 240 | 3.50 GiB | 72 ms | 0 |

两套工程均在强制退出后恢复了上一份完整草稿，并能继续绘制。导出的 PSB 在 Paint 重开后保留了分层结构、像素蒙版、Display P3 ICC 和抽查像素的 16 位低位精度。

## 色彩与印刷交付

Paint 提供 sRGB 8 位工作空间。macOS 桌面版还支持 Display P3 16 位。新建时可以选择工作空间，直接打开 16 位 PNG 或 TIFF 会进入 P3 16 位。对 JPEG 等其他图像，可从「色彩」选择「以 P3 16 位打开图片」。已有工程可以转换到 P3 16 位，Paint 会带着原图的嵌入配置档重新解码，并保留图层、调整和画过的内容。

P3 工程以每通道 16 位保存像素和手绘区块，GPU 以 32 位浮点合成。原图文件、工作空间、调整参数与改动区块随 `.paint` 保存。调色保留在图层上，吸管可按 16 位精度取色后续画，「色彩」面板显示笔刷的 RGB 与 Lab D50 色值。P3 画布需要支持浮点混合和 16 位纹理的 WebGL2 设备。

macOS 桌面版可在「色彩」里开启 CMYK 软打样，从系统通用配置档或来自印刷方的 CMYK 输出 ICC 中选择，设置相对比色或感知转换，并切换模拟纸白。P3 打样的查找表由 ColorSync 以 16 位计算。自选配置档和设置随 `.paint` 保存。重开默认显示工作画布，可重新开启打样。吸管读取打样前的工作色彩。AI 快照、仿制图章与修复画笔的采样使用由工作画布转换的 8 位 sRGB 图像。

P3 工程可导出带 Display P3 ICC 的 16 位 PNG 或 RGB TIFF，保留透明度。16 位 CMYK TIFF 会按所选 ICC 和呈色意图分色，将透明区域合成到纸白底上，并嵌入所用配置档。普通 PNG、JPEG 和 OpenRaster 使用 8 位 sRGB。印刷交付应使用印刷方为纸张与印刷条件提供的 ICC。 [Adobe 屏幕校样](https://helpx.adobe.com/photoshop/using/proofing-colors.html)

## 分层文件交换

从「打开」导入 OpenRaster（`.ora`）、PSD 或 PSB，从「导出」写出三种分层格式。图层组、名称、位置、可见性、不透明度和支持的混合模式可以随文件交换。PSD／PSB 也支持基本像素蒙版和组蒙版。保存的命名选区随原生 `.paint` 工程保存。

- **16 位 RGB** 的 PSD／PSB 在 macOS 导入到 Display P3 16 位工作空间。文件带有其他有效 RGB ICC 时会做色彩转换，缺失时按 sRGB 解读并提示。P3 工程导出的 PSD／PSB 包含 Display P3 ICC、16 位像素层和合成预览，以及独立的 16 位像素蒙版。导入的 16 位蒙版可在 `.paint` 保存重开后继续编辑。
- **导出**时，文字成为独立像素层。剪贴调色随目标图层落成像素，影响下方多层的调整会生成合成结果，并在隐藏组里保留调色前的素材层。OpenRaster 中的组蒙版会落成可见合成，附带隐藏的源图层。可编辑文字和调整参数保存在 `.paint` 工程里。
- **导入**以保留可编辑像素层和组为主。大尺寸 8 位蒙版会缩小采样。遇到智能对象、文字、特殊混合或 Photoshop 专有调整时，按文件能提供的像素导入。导入与导出的降级都会在状态栏提示。文件有合成预览时，也可作为对照。
- **大小范围**为最长边 8192 px、单画布最多 6400 万像素。macOS 桌面版 `.paint` 打开、保存、恢复以及 16 位 RGB PSB 的导入导出支持单文件至 4 GiB。大 PSB 按图层通道分块读取。导出按像素带合成画布和蒙版，在合成间隔处理画笔输入。压缩通道分块暂存到磁盘，由原生后台拼装最终文件。导入还会检查解码后的像素大小。其他分层文件仍限 512 MiB。缩小查看大型 P3 画布时按预览比例采样，保存和原尺寸导出使用完整像素。[Adobe PSB 格式规范](https://www.adobe.com/devnet-apps/photoshop/fileformatashtml/)
- **继续编辑**。手动保存 `.paint` 和导出 PSD／PSB 读取开始操作时的画布版本。选好位置后可以继续绘制，保存期间的改动仍会进入自动保存，也可以再手动保存一次。PSD／PSB 编码在线程中进行，桌面版以分块写入和原子替换保存文件。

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

每条笔画和每项调整各有一个预览层。「AI 方案」可以在多套方案和已采纳画布之间切换。逐层勾选后点「采纳所选」，可编辑的副本会进入图层栈，同次采纳可以整体撤销。方案及其选区仍可回看，会话中的图层链接可以定位已采纳的图层。

候选图层、勾选状态、方案选区和采纳记录都随 `.paint` 保存，也会进入崩溃恢复副本。重开时先显示已采纳画布，可在「AI 方案」里重新对照。再次发送时，Codex 会看到已采纳的画布和当前选区，并结合本机的近期对话。启用 Codex 时，消息和附带的画面由所选模型处理。对话记录保存在本机，与可单独分享的项目文件分开。

点亮对话框里的「草图生成」后，输入想要的效果。Paint 会把圈选区域内的草图发送给已登录的 Codex；没有选区时使用整幅画布。生成的图片作为独立候选层预览，可以采纳后继续调色、画蒙版或与 Codex 对话。

Codex 与手绘共用笔刷预设。可以要求 Codex 使用当前笔刷，也可以按名称引用本机的自定义笔刷。Paint 使用发送时的笔刷设置渲染候选，保留所选压感曲线和防抖。每条笔画在独立候选层上预览，采纳后可直接在该像素层续画。

「打开提案文件」也可以读取本地 JSON。笔画坐标以当前选区为基准，未选择时以画布为基准。笔画可用 `preset` 指定内置笔刷或用 `brushId` 引用自定义笔刷，`active` 表示当前笔刷。喷枪可用 `holdMs` 指定终点积色时间。调整操作可通过归一化 region 和像素 feather 指定区域及羽化。模型发现使用本机 Codex CLI，环境变量 PAINT_CODEX_BIN 可显式指定 CLI 路径。

    {
      "version": 1,
      "name": "补一笔",
      "actions": [
        {"kind": "stroke", "color": "#354758", "size": 6, "points": [[0.23, 0.53], [0.28, 0.58], [0.34, 0.59]]},
        {"kind": "adjustment", "tone": {"exposure": 0.12, "saturation": -0.05}}
      ]
    }

## 转画风与拟合

在右侧切到「画风」。选择透明水彩、赛璐珞动画、墨线淡彩、几何抽象、手工版画或自己保存的画风。可调画风强度，保留主体原色，并补充这一次的要求。默认请 Codex 保留原图的构图、主体身份、动作、手绘线条与细节。构图和细节的保留程度以候选实际效果为准。

「生成画风候选」把当前已采纳的画面交给 Codex 图片生成。若已有选区，只发送选区裁图，应用也会用实际选区蒙版限制候选像素。可以在「AI 方案」中比较并采纳独立图层，采纳后仍可调整不透明度、修改蒙版或撤销。如果原画在生成前后有新编辑，候选保留供对照。重新生成可避免把旧画面叠到新笔画上。

在「拟合画风」中加入最多三张参考图或填写画风描述，再生成同一场景的样张。可以添加反馈试画下一轮，放大比较，或载入满意轮次的描述继续迭代。「保存这轮画风」把该轮的描述、参考图和样张一起存入本机画风库，之后可在其他画布复用。取消、失败和上次中断的试画可以按原参数重试。画风库和试画记录保存在本机，已生成的画布候选随 `.paint` 和自动保存保留。含转画风方案的工程使用第 13 版项目格式来记录采纳保护。

## 后续开发目标

Paint 的目标是让插画、照片修饰和图像二创都可以在一个项目中独立完成，并让 AI 参与可以回看和修改的创作过程。后续优先用实际作品验证以下流程。

1. **多素材组稿与交付。** 图层组、剪贴调整、可编辑文字和分层交换已能组合使用。后续用混合照片、手绘和文字的真实项目检验大图编辑，以及常用 Photoshop 效果的交换保真度。 [OpenRaster 规范](https://www.openraster.org/) · [Adobe 格式说明](https://helpx.adobe.com/photoshop/desktop/save-and-export/export-files-to-different-formats/photoshop-file-formats-overview.html)
2. **色彩交付与大图工作流。** Display P3 16 位工程支持调色、打样、分层 PSD／PSB 和 PNG／TIFF 交付。用 5000 万像素以上的多层工程检验大图交互，继续测峰值内存、笔尖跟随和保存恢复。 [Clip Studio 笔刷设置](https://help.clip-studio.com/en-us/manual_en/240_brushes/Customizing_brush_tools.htm) · [Krita 色彩管理](https://docs.krita.org/en/general_concepts/colors/color_managed_workflow.html)
3. **用画布表达意图。** 已有可保存、逐层采纳的 AI 方案。接下来让用户为同一次会话指定参考层、草图和保护区域，在更复杂的合成项目中复用命名选区和修改范围。 [Photoshop 参考图](https://helpx.adobe.com/photoshop/desktop/create-open-import-images/create-images/use-reference-images-for-consistent-results.html) · [Photoshop 图层复合](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/create-layer-compositions/create-and-manage-layer-comps.html)

## 源码入口

- [编辑界面](src/ui/App.tsx)负责工具、面板和文件操作。
- [文档模型](src/editor/document.ts)、[撤销历史](src/editor/store.ts)和[像素区块](src/editor/raster.ts)定义可编辑数据及其生命周期。
- [WebGL2 合成器](src/editor/renderer.ts)由交互预览、色阶采样和原分辨率导出共用。
- [项目格式](src/editor/project.ts)保存原始图片和改动区块。[原生读取](src-tauri/src/read_stream.rs)和[恢复存储](src-tauri/src/recovery_store.rs)负责分块读取、项目快照与增量保存。[桌面入口](src-tauri/src/main.rs)连接文件对话框与原生命令。
- [协作面板](src/ui/CodexDock.tsx)和[提案执行](src/editor/proposal.ts)处理画布上下文与预览。[Codex 桥接](src-tauri/src/codex/mod.rs)在桌面进程中管理本机会话和图片输入。

## 示例素材

[翠鸟习作](public/kingfisher.png)由内置 ImageGen 生成。生成提示如下。

> Use case: illustration-story. Asset type: a single flat, edge-to-edge sample scan for a lightweight desktop image editor called Paint. Original naturalist sketchbook study of a warm rust-and-indigo kingfisher perched on one diagonal budding branch. The bird is the main subject, with open unpainted warm off-white paper around it and a few loose graphite studies of feather shapes in the lower right. Scanned cotton paper with genuine fine tooth and a little uneven natural warmth, graphite and fine ink contour lines visible through rich transparent watercolor washes, subtle pooling and dry-brush details, observant rather than stylized. Landscape, roughly 4:3, calm centered composition, generous but not excessive empty paper, subject fills more than half the composition. Flat scan, directly overhead, crop to paper edges. No captions, no lettering, no hand, no physical border, no branding, no logos, no watermark.
