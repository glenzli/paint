# Paint

[简体中文](README.md)

Paint is a Tauri desktop workspace for drawing, retouching, and remixing images. Start with a scan, a photograph, or a transparent canvas and draw, composite, grade, and export on your Mac. Ask Codex to add a few strokes, adjust a region, or develop a sketch, then compare its changes on separate layers and keep the ones you want. Infer Runtime provides local subject selection and repair. Manual editing works offline.

## Run Paint

Download the macOS preview from [GitHub Releases](https://github.com/glenzli/paint/releases). You can also run Paint from source.

```sh
npm ci
npm run desktop
```

Paint opens an editable kingfisher study on first launch. Use `npm run dev` for the browser preview or `npm run desktop:build -- --debug` for a local macOS debug bundle. Both the browser preview and the desktop app require WebGL2.

## Editing

### Layers, selections, and masks

- Place, duplicate, rename, reorder, hide, and lock pixel layers, and adjust their opacity. Pixel and adjustment layers support Normal, Multiply, Screen, Overlay, Soft Light, Darken, and Lighten. Opening an image locks the original as the bottom layer and adds an editable layer for drawing over it.
- Nest and collapse layer groups or enable pass-through compositing. Command-click to add or remove individual layers and Shift-click for a contiguous range. Press ⌘G to group selected siblings. Drag a layer name to reorder the selection. Drop in the middle of a group to put the layers inside it, or near the top or bottom to place them beside it. The list scrolls at its edges. Releasing adds one undo step.
- Masks and clipped adjustments follow their layer across groups. You can also reorder clipped adjustments under their owner. Select a pixel layer, text layer, or group and choose **New Clipped Adjustment** (新建剪贴调整) to grade that target within its own transparency bounds. Codex proposals that contain only adjustments can use clipped previews before acceptance.
- Open **Align and Distribute** (对齐与分布) in the Layers panel. Align the edges or centers of two or more layers, or set equal spacing between three or more layers. Use **Guides** (参考线) above the canvas to add horizontal or vertical guides. Enter a position or drag the handle at the edge of the viewport. The Move tool snaps edges or centers to visible guides. Hold Option to temporarily bypass snapping. A batch move previews its bounds and commits in one undo step. Guides are saved in `.paint` version 18.
- The rectangle, lasso, and selection brush support replacing, adding, subtracting, intersecting, and inverting selections. The desktop app can also select a subject with local SAM. Moving black-and-white dashes mark the selection outline, including holes. A selection constrains drawing and repair and can become an editable mask. The layer adjustment menu includes basic light and color, shadows and highlights, brightness and contrast, RGB levels and curves, exposure, white balance, adjustments by hue, vibrance, color balance, black and white, photo filters, channel mixer, selective color, 3D `.cube` LUTs, texture controls, invert, posterize, threshold, and gradient maps.
- The magic wand selects contiguous pixels within a color tolerance. Turn off **Contiguous** (仅连续区域) to include matches anywhere. Color Range samples matching colors across the canvas with adjustable tolerance and transition softness. Preview it and choose **Apply Selection** (应用选区). Both tools sample the accepted composite.
- Choose **Refine Edge** (精修边缘) with a selection active. The detail radius uses nearby colors to help preserve fine edges. Adjust smoothing, edge contrast, or shift the edge inward or outward, then apply or cancel the preview. Selection analysis samples up to four million pixels and limits edge refinement to the vicinity of the selection.
- Open **Filters** (滤镜) above the canvas for Gaussian blur, sharpening, and edge-preserving noise reduction. An active selection becomes the filter mask. To target a single layer, use **New Clipped Adjustment** (新建剪贴调整) in the layer panel. All three filters preserve input pixel alpha. Parameter changes are undoable and stay editable when you reopen the `.paint` project. Format version 14 and later support these filters and high-resolution 8-bit masks.
- Open **Transform Selection** (变换选框) from the toolbar or canvas context menu. Drag inside the box to move the selection, drag a corner to scale it proportionally, or use the arrow keys to nudge it. Hold Shift for larger nudges. The outline previews the gesture, and releasing adds a single undo step. You can reselect the last area after deselecting.
- **Copy from Current Layer to New Layer** (从当前图层复制到新层) extracts pixels from the selected layer. **Copy Visible to New Layer** (复制可见合成到新层) uses the accepted composite. Both preserve edge transparency and the working bit depth. The selection stays active for masks, local adjustments, and AI strokes. The export menu can also save the selected area of the visible composite as a transparent PNG.
- The active selection is restored from `.paint` version 17 and recovery drafts. Name additional reusable areas in **Selection Settings** (选区设置). Click a saved name to load it. Updates, renames, and deletions are undoable. Command-click a layer's mask button to load its mask as a selection.
- Pixel, adjustment, and text layers and layer groups can use selections as masks. Paint to add or subtract from a mask, or feather its edge. A text mask moves with its text. A pass-through group's mask limits how the group affects the underlying image. An isolated group's mask limits the composite inside the group. The effect appears after each stroke, which can be undone on its own. Choose **Finish Mask Editing** (完成蒙版编辑) to return to your previous tool.

### Shapes and paths

Press P to open **Shapes and Paths** (形状与路径). Drag to create a rectangle, rounded rectangle, or ellipse on its own fill layer. Use Layer Properties to change its color and opacity. For a hard-edged selection, choose **Selection to Path** (选区转路径) from the selection menu or the canvas context menu. Tracing preserves separate contours and holes.

In node editing mode, drag nodes and handles directly on the canvas. Option-click a node to switch between a corner and a curve. Double-click an edge to insert a node, or press Delete to remove the selected node. Each drag is undoable. Press Esc while dragging to cancel.

Reuse a saved path as a selection, a linked layer mask, or an AI protection area. Node edits update linked masks and the protection boundary. Paint clips protected areas out of independent AI candidates during preview and adoption. With protection active, regenerate into an independent candidate layer. Version 23 of `.paint` saves paths, mask links, and AI protection.

### Fill layers

Use **New Fill Layer** (新建填充图层) in the layer toolbar to add a solid color, linear gradient, or radial gradient. An active selection becomes an editable layer mask. Fill layers support opacity, blend modes, and clipped adjustments for backgrounds, paper tinting, and local lighting.

Use **Layer Properties** (图层属性) to change the fill type and edit up to eight gradient stops, each with its own color and opacity. Press G to move either gradient handle or draw a new line on the canvas. For a radial fill, the first handle sets the center and the second sets the radius. Release to record one undo step or press Esc while dragging to cancel.

Paint computes fills for the visible region and composites them at 16-bit precision in Display P3 documents. Version 22 of `.paint` keeps the settings and masks editable. PSD, PSB, and OpenRaster store the visible fill as a pixel layer.

### Smart objects

Right-click a layer or an isolated group and choose **Convert to Smart Object** (转换为智能对象). Double-click the object's thumbnail to edit its individual pixel, text, mask, and adjustment layers. Choose **Finish Editing** (完成编辑) to update the main canvas. Duplicates share one source and have their own placement, transform, mask, and clipped filters.

The source and its instances travel together in `.paint` format version 16. Small pixel edits recomposite the affected object tiles. PSD, PSB, and OpenRaster exports represent the object as a pixel layer. Its source layers remain editable in the native project.

### Brushes, transforms, and retouching

- Brushes include hard round, soft round, pencil, ink, airbrush, and dry brush. Pencil pressure changes line width and graphite density, with the paper grain anchored to the canvas. Ink responds to pressure and tapers as you lift. The airbrush builds up color while held in place. Dry brush leaves uneven bristle marks along the stroke and deposits less color as the stroke continues. Diameter, hardness, flow, and tip pressure are adjustable on sRGB and 16-bit Display P3 pixel layers.
- Open **Brush Settings** (笔刷设置) above the canvas and expand **Pressure Curve** (压感曲线) to add, drag, or enter control points. The response stays monotonic from light to heavy pressure. Stroke stabilization smooths slow lines, catches up on fast gestures, preserves sharp turns, and follows through to the endpoint on lift. The built-in ink preset uses 28% stabilization. Set it to 0 to turn it off. Choose **Save Brush** (保存笔刷) to store the current preset, color, pressure curve, and stabilization in your local library.
- The eraser supports pressure. The editor also includes an eyedropper, move tool, layer flipping, cropping, canvas rotation, and auto levels.
- Press Y and click the canvas to create a text layer. Edit the content, font, size, alignment, and color in the properties panel, and position it with the move tool. The native project preserves the text and its style.
- Select an editable pixel layer or smart object and press T for layer transform. The toolbar offers proportional scale, independent scale, and four-corner perspective. Drag an edge handle in independent scale mode to change width or height, or drag any corner in perspective mode. Drag the round handle to rotate or inside the frame to move. Hold Shift to snap rotation to 15° increments. The properties panel has separate horizontal and vertical scale values and a rotation field.
- Layer masks and clipped filters follow the transform. The canvas previews the drag and recomposites from the original image data on release. Each drag is one undo step. Independent scaling and perspective are saved in `.paint` version 19. After reopening, you can still move the corners, edit the original pixels, or edit the source layers inside the smart object. PSD, PSB, and OpenRaster exports retain the transformed pixel appearance.
- Choose **Mesh Warp** (网格变形) in the layer transform toolbar to bend a pixel layer or smart object with a 4 × 4 grid of control points. Mesh warp works with perspective, and layer masks and clipped filter regions follow the grid. Each drag is one undo step. Esc cancels the current drag, and **Reset Mesh** preserves scale, rotation, and perspective. `.paint` version 20 saves the control points and keeps the source layers editable.
- Choose **Puppet Warp** (操控变形) and click a pixel layer or smart object to place pins. Pin the areas you want to hold in place, then drag another pin to reshape its neighborhood. Layer masks and clipped filter regions follow the deformation. Option-click deletes a pin, and **Clear Pins** can be undone. `.paint` version 21 stores editable pins, including their current positions.
- Select the pixel layer to reshape and choose **Filters → Liquify** (滤镜 → 液化). Drag to push pixels. Hold Option or choose **Restore** (还原) to reconstruct part of the image. Adjust the brush diameter and strength. An active selection protects the area outside it. Undo individual strokes or compare against the original before applying. Applying adds a pixel layer with the source layer's mask and blend settings and hides the original layer. Liquify supports sRGB and 16-bit Display P3. Both layers stay editable when you reopen the project.
- The clone stamp and healing brush sample the accepted composite. Click to set the initial source, or Option-click to set a new one. The stamp copies texture and color. The healing brush blends the sampled texture with the tones around the destination. Each stroke is stored on its own pixel layer, with undo and layer opacity controls.

### Shortcuts

| Shortcut | Action |
| --- | --- |
| B / E / I | Brush / eraser / eyedropper |
| V / M / C / H | Move / rectangular selection / crop / hand |
| T / ⌘T | Layer transform |
| Y / ⌘G | Text / group selected layers |
| L / Q / W | Lasso / selection brush / subject selection |
| A / U | Magic wand / color range |
| S / J / R | Clone stamp / healing brush / local AI repair |
| ⇧ / ⌥ / ⇧⌥ | Add / subtract / intersect while drawing a selection |
| ⌘A / ⌘D / ⇧⌘D / ⇧⌘I | Select all / deselect / reselect / invert |
| ⌘J | Copy the selection from the current layer to a new layer, or duplicate the layer when there is no selection |
| Space-drag / scroll | Pan / zoom |
| [ / ] | Smaller / larger brush |
| ⌘Z / ⇧⌘Z | Undo / redo |
| ⌘N / ⌘O / ⌘S | New / open / save project |
| ⌘0 / ⌘1 | Fit to window / actual pixels |

## Saving projects and working on large canvases

Save as `.paint` to keep source images, layers, masks, adjustment settings, and text editable. Named selections, AI proposals, and loaded LUTs are stored in the project as well. Rename an existing `.paintdoc` file to `.paint` to open it. The underlying format is the same. PNG export retains transparency. JPEG export uses a white background.

The desktop app reads `.paint` projects in chunks as needed. On macOS file systems that support file cloning, the native process keeps an independent project snapshot, decodes the original 16-bit images from it, and copies unchanged assets from it into the first recovery draft. Later autosaves reuse original images, masks, and pixel tiles already on disk. They write new data and the draft index. You can keep drawing during a write. Strokes finished in the meantime go into the next draft. At startup Paint can restore the last completed draft and its active layer, including older full drafts. Recovery copies live in Paint's local application data directory.

When you draw or erase, Paint recomposites the affected part of the viewport, including when you work on a bottom layer. Undo history keeps the pixel regions changed in each tile. The recomposition extends to neighboring pixels when an adjustment needs them. While you zoom or pan, Paint previews the latest composite. When you stop, it fills in the viewport in tiles. You can draw immediately, with exact compositing around the brush tip taking priority over the rest of the viewport.

One macOS test used 120- and 240-layer, 16-bit Display P3 projects built from the same 8080 × 6336 Sony photograph. It replayed long pressure-sensitive strokes at 10.42% zoom while PSB export and autosave ran together. The table shows the combined memory footprint of Paint and its WebKit processes and the recorded frame gaps. Results vary with hardware, zoom, and layer content.

| Project layers | Peak process memory | Longest frame gap while drawing | Frame gaps over 100 ms |
| --- | --- | --- | --- |
| 120 | 3.57 GiB | 65 ms | 0 |
| 240 | 3.50 GiB | 72 ms | 0 |

Both projects recovered their last complete drafts after a forced quit and could be drawn on again. Reopening the exported PSBs in Paint preserved the layer structure, pixel masks, Display P3 ICC profiles, and the low bits of the 16-bit samples checked.

## Color and print delivery

Paint offers an 8-bit sRGB workspace. The macOS app also supports 16-bit Display P3. Select a workspace when creating a document, or open a 16-bit PNG or TIFF directly to work in 16-bit P3. For formats such as JPEG, choose **Open Image as 16-bit P3** (以 P3 16 位打开图片) in **Color** (色彩). When you convert an existing project to P3, Paint decodes the original using its embedded profile and preserves layers, adjustments, and strokes.

P3 projects store pixels and painted tiles at 16 bits per channel, and the GPU composites in 32-bit floating point. The `.paint` file retains the original images, workspace, adjustment settings, and modified tiles. Grading stays on layers. The eyedropper can sample at 16-bit precision, and the Color panel displays the brush color in RGB and Lab D50. The P3 canvas requires a WebGL2 device with float blending and 16-bit texture support.

On macOS, enable CMYK soft proofing in **Color** and choose the system's generic profile or an output ICC from your printer. Choose relative colorimetric or perceptual rendering and toggle paper-white simulation. ColorSync computes the P3 proofing lookup table at 16-bit precision. The `.paint` project stores the chosen profile and settings. It reopens in the working view, and you can turn proofing back on. The eyedropper samples the working color before proofing. AI snapshots, clone stamps, and the healing brush sample an 8-bit sRGB conversion of the working canvas.

P3 projects can export transparent 16-bit PNGs or RGB TIFFs with a Display P3 ICC profile. The 16-bit CMYK TIFF export separates colors with the chosen ICC and rendering intent, composites transparency over paper white, and embeds the output profile. Standard PNG, JPEG, and OpenRaster exports use 8-bit sRGB. For print delivery, use the ICC your printer provides for the paper and printing conditions. [Adobe's guide to soft proofing](https://helpx.adobe.com/photoshop/using/proofing-colors.html)

## Layered file exchange

Use **Open** (打开) to import OpenRaster (`.ora`), PSD, and PSB, and **Export** (导出) to write those formats. Groups, names, positions, visibility, opacity, and supported blend modes can travel with the file. PSD and PSB also support basic pixel and group masks. Named selections are stored in the native `.paint` project.

- **16-bit RGB.** On macOS, 16-bit RGB PSD and PSB files open in the 16-bit Display P3 workspace. Paint converts other valid embedded RGB profiles and shows a message when it assumes sRGB for a missing profile. PSD and PSB files exported from P3 projects contain a Display P3 ICC profile, 16-bit raster layers and a composite preview, and separate 16-bit pixel masks. Imported 16-bit masks stay editable after saving and reopening a `.paint` project.
- **Export.** Text becomes a separate raster layer. Clipped grades are rendered into their targets. Adjustments that affect multiple underlying layers produce a composite and keep the original layers in a hidden group. OpenRaster export renders group masks into a visible composite and keeps the source layers hidden. Editable text and adjustment parameters remain available in the `.paint` project.
- **Import.** Paint prioritizes editable raster layers and groups. Large 8-bit masks are downsampled. Smart objects, text, special blend modes, and Photoshop-specific adjustments are imported from the available raster content. The status bar reports features that were simplified during import or export. An embedded composite preview can be used as a reference when available.
- **Size limits.** A canvas can be up to 8192 px on its longest side and 64 million pixels in total. On macOS, `.paint` opening, saving, and recovery support up to 4 GiB per file, as does 16-bit RGB PSB exchange. Large PSBs are read in chunks by layer and channel. Export composites the canvas and masks in pixel bands and processes brush input between bands. Compressed channel chunks are staged on disk and assembled by the native background process. Import also checks the decoded pixel size. Other layered files are limited to 512 MiB. Large P3 canvases are sampled at preview resolution when zoomed out. Saves and full-resolution exports use the full pixel data. [Adobe's PSB format specification](https://www.adobe.com/devnet-apps/photoshop/fileformatashtml/)
- **Keep editing.** Manual `.paint` saves and PSD or PSB exports use the canvas version at the start of the operation. After choosing a destination, you can continue to draw and let later changes go into autosave or a new manual save. PSD and PSB encoding runs in a worker. The desktop app writes in chunks and replaces the output atomically.

## Local AI repair and subject selection

For the first connection, create a Consumer for Paint in Infer Runtime's **Apps & Access** panel (Apps 与访问). Grant `vision.complete_image` and `vision.segment_subject` as needed and allow local-only, offline, and no-fallback request constraints. Apply the configuration, then choose the App's credential file once in either **Local AI Repair** (本地 AI 修复) or **Subject Selection** (主体选择). Both features share the connection. Paint preview builds that use local discovery can also use the connection saved by the main app. Paint shares Shadow's Infer Runtime Rust SDK version. In development, `PAINT_INFER_CREDENTIAL_FILE` can point to the credential file and `PAINT_INFER_ENDPOINT` can specify a numeric loopback debug address.

Set these request constraints in the App record.

```toml
[apps.paint.request_overrides]
placement = ["local_only"]
offline_required = true
fallback = ["none"]
```

Select or paint over a blemish and choose **Generate Repair** (生成修复). Paint crops the selected area and its surroundings to the 512 × 512 input required by local LaMa. It places the result back inside the mask at the original scale. Choose **Review Repair Proposal** (查看修复方案) to switch or dismiss the preview in the AI tab, or accept it as a repair layer. You can keep drawing during inference. Paint checks for changes to the underlying repair area before accepting the preview.

Press W and click inside a subject to get a grayscale mask from local SAM. Paint then switches to the selection brush. Paint to add to the selection or hold Option to subtract. Choose **Selection to Layer Mask** (选区转图层蒙版) in the toolbar to apply the selection to the current layer. **Filters** and **New Local Adjustment** also use it as the mask for a new adjustment layer. Saving the project keeps the SAM mask and your hand-painted refinements together.

## AI conversations

The right sidebar has equal-width **Layers** (图层) and **AI** tabs. The layer stack fills the Layers tab. Click **Properties** (属性) to adjust the selected layer and its mask. AI holds the conversation and proposals and runs through the signed-in Codex CLI on your Mac. Open **Settings** (应用设置) with the toolbar gear or ⌘, to view or select the CLI, check its connection, and change the model and reasoning level. Paint defaults to Sol 6.2 · Medium. The composer also has a model menu. Make a selection and send a message to attach the current canvas snapshot and a crop of the selection. The selection bounds the proposed edit. You can keep using canvas tools while AI works.

Each stroke and adjustment has its own preview layer. Use **AI Proposals** (AI 方案) to switch between proposals and the accepted canvas. Check the individual layers you want and click **Accept Selected** (采纳所选) to add editable copies to the layer stack. Each acceptance can be undone as a unit. You can revisit proposals and their selections, and use links in the conversation to locate accepted layers.

Candidate layers, checked states, proposal selections, and acceptance history live in the `.paint` file and its recovery draft. On reopen, Paint shows the accepted canvas first, and you can compare again in **AI Proposals**. When you send another message, Codex sees the accepted canvas and current selection with recent local conversation context. The selected model processes messages and attached images in Codex sessions. Conversation history is stored on your machine, separately from the shareable project file.

Enable **Generate from Sketch** (草图生成) in the input area and describe the image you want. Paint sends the sketch from the selection to the signed-in Codex, or uses the whole canvas if you have no selection. The result opens as a separate candidate layer. After accepting it you can grade it, paint a mask, or continue the conversation.

Codex and manual drawing share brush presets. Ask Codex to use the active brush or reference a local custom brush by name. Paint renders candidates with the brush settings captured when you sent the request, including the pressure curve and stabilization. Each stroke previews on its own candidate layer, which you can keep drawing on after accepting it.

**Open Proposal File** (打开提案文件) can load local JSON. Stroke coordinates are relative to the current selection, or to the canvas when there is no selection. Use `preset` for a built-in brush or `brushId` for a custom brush. `active` uses the current brush. Use `holdMs` to set how long the airbrush builds up at the end of a stroke. Adjustments accept a normalized `region` and a `feather` radius in pixels. Models are discovered through the local Codex CLI. Set `PAINT_CODEX_BIN` to specify the CLI path explicitly.

    {
      "version": 1,
      "name": "Add a stroke",
      "actions": [
        {"kind": "stroke", "color": "#354758", "size": 6, "points": [[0.23, 0.53], [0.28, 0.58], [0.34, 0.59]]},
        {"kind": "adjustment", "tone": {"exposure": 0.12, "saturation": -0.05}}
      ]
    }

## Generate assets

In the desktop app, click **Generate Assets** (生成素材) next to **Place Image** (置入图片) in the layer toolbar. Describe what you want to add and choose a transparent object or a full image or texture. Paint sends the asset description to the model in app settings. You can keep drawing during generation or reopen the panel to stop it.

Click **Try Placement on Canvas** (在画布试摆), drag the asset into place, and drag a corner to resize it. Then choose **Place on New Layer** (放到新图层). The current selection determines the initial placement area when available. Paint preserves native PNG alpha and uses an editable mask to remove a detected solid magenta matte. It flags any remaining background in a requested cutout. Candidates, placement, and adopted layers are saved in the `.paint` project.

## Generate a layer

Choose **Generate Layer** (生成图层) above the canvas or from its context menu to use the visible canvas composite. Right-click a sketch layer to use that layer as the reference. Enter a direction, preview the candidate, and place it on a new layer. Context menus also provide layer properties, masks, duplication, visibility, zoom, and selection actions.

A generated layer saves its source and direction. **Regenerate** (重新生成) reads the current linked layer or the visible composite below the result. Accept the candidate to update the layer while retaining its transform and mask. Direct pixel edits to the previous result are kept in a hidden backup layer. Projects with linked generation use `.paint` format version 15.

## Transfer and fit art styles

Click **Style** (画风) in the toolbar to open a separate window. Browse 18 presets, including Van Gogh-style impasto, Cubism, freehand ink, gongbi, blue-and-green landscape, Japanese cel animation, gag comics, watercolor, and crayon. Each preset sends its own style directions and an original sample image. Set the strength, optionally preserve the subject's original colors, and add direction for this edit. **Gag Comics** (夸张搞笑漫画) defaults to reinterpreting expressions, proportions, and outlines while keeping characters recognizable and preserving the action and composition. Enable **Preserve Hand-Drawn Lines and Details** (保留手绘线条与细节) to limit changes to the original shapes.

**Generate Style Candidate** (生成画风候选) uses Codex image generation on the accepted canvas. With a selection, Paint sends the cropped selection and masks the candidate to the actual selected pixels. Click **Preview on Canvas** (回到画布预览) to compare it in **AI Proposals**. Acceptance creates an editable layer at the top of the layer stack. Adjust its opacity or mask, or undo the acceptance. If the artwork has changed since the request began, the candidate remains available for comparison. Generate again to incorporate the latest strokes.

In **Fit Style** (拟合画风), add up to three references or describe a style in words. Each sample uses the same test scene. Give feedback for the next round, enlarge two samples to compare them, or reuse the description of a promising round. **Save This Style** (保存这轮画风) keeps that round's recipe, references, and sample in the local library for other canvases. Cancelled, failed, and interrupted trials can be retried with their original settings. The style library and trial history are local. Canvas candidates travel with `.paint` projects and recovery drafts. Project format version 13 and later preserve the acceptance guard for style-transfer plans.

## Development priorities

Paint aims to support illustration, photo retouching, and image remixing in a single editable project, with AI contributions that can be revisited and revised. These workflows are the next priorities for testing on real work.

1. **Compositing and delivery.** Layer groups, clipped adjustments, editable text, and layered exchange already work together. Test large projects that combine photographs, drawing, and text, and check how common Photoshop effects travel between applications. [OpenRaster specification](https://www.openraster.org/) · [Adobe's format overview](https://helpx.adobe.com/photoshop/desktop/save-and-export/export-files-to-different-formats/photoshop-file-formats-overview.html)
2. **Color delivery and large canvases.** 16-bit Display P3 projects support grading, proofing, layered PSD and PSB, and PNG or TIFF delivery. Continue measuring peak memory, brush tracking, saving, and recovery on layered projects above 50 megapixels. [Clip Studio brush settings](https://help.clip-studio.com/en-us/manual_en/240_brushes/Customizing_brush_tools.htm) · [Krita color management](https://docs.krita.org/en/general_concepts/colors/color_managed_workflow.html)
3. **Directing AI from the canvas.** Proposals can be saved and accepted layer by layer. Extend this workflow so users can identify reference layers, sketches, and protected areas in the same conversation and reuse named selections and edit boundaries in complex composites. [Photoshop reference images](https://helpx.adobe.com/photoshop/desktop/create-open-import-images/create-images/use-reference-images-for-consistent-results.html) · [Photoshop layer comps](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/create-layer-compositions/create-and-manage-layer-comps.html)

## Source map

- The [editor UI](src/ui/App.tsx) handles tools, panels, and file operations.
- The [document model](src/editor/document.ts), [undo history](src/editor/store.ts), and [pixel tiles](src/editor/raster.ts) define the editable data and its lifecycle.
- The [WebGL2 compositor](src/editor/renderer.ts) is shared by interactive previews, levels sampling, and full-resolution export.
- The [project format](src/editor/project.ts) stores original images and changed tiles. [Native reading](src-tauri/src/read_stream.rs) and [recovery storage](src-tauri/src/recovery_store.rs) provide chunked reads, project snapshots, and incremental saves. The [desktop entry point](src-tauri/src/main.rs) connects file dialogs and native commands.
- The [AI dock](src/ui/CodexDock.tsx), [Style window](src/ui/StyleWindow.tsx), and [proposal executor](src/editor/proposal.ts) handle canvas context and previews. The [Codex bridge](src-tauri/src/codex/mod.rs) manages local sessions and image inputs in the desktop process.

## Sample asset

The [kingfisher study](public/kingfisher.png) was generated with ImageGen. Its prompt follows.

> Use case: illustration-story. Asset type: a single flat, edge-to-edge sample scan for a lightweight desktop image editor called Paint. Original naturalist sketchbook study of a warm rust-and-indigo kingfisher perched on one diagonal budding branch. The bird is the main subject, with open unpainted warm off-white paper around it and a few loose graphite studies of feather shapes in the lower right. Scanned cotton paper with genuine fine tooth and a little uneven natural warmth, graphite and fine ink contour lines visible through rich transparent watercolor washes, subtle pooling and dry-brush details, observant rather than stylized. Landscape, roughly 4:3, calm centered composition, generous but not excessive empty paper, subject fills more than half the composition. Flat scan, directly overhead, crop to paper edges. No captions, no lettering, no hand, no physical border, no branding, no logos, no watermark.
