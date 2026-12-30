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
- Nest and collapse layer groups or enable pass-through compositing. Press ⌘G to group selected layers. Move layers into or out of groups in the Layers panel. Select a pixel layer, text layer, or group and choose **New Clipped Adjustment** (新建剪贴调整) to grade that target within its own transparency bounds. Codex proposals that contain only adjustments can use clipped previews before acceptance.
- The rectangle, lasso, and selection brush support replacing, adding, subtracting, intersecting, and inverting selections. The desktop app can also select a subject with local SAM. A selection constrains drawing and repair and can become an editable mask. The layer adjustment menu includes basic light and color, shadows and highlights, brightness and contrast, RGB levels and curves, exposure, white balance, adjustments by hue, vibrance, color balance, black and white, photo filters, channel mixer, selective color, 3D `.cube` LUTs, texture controls, invert, posterize, threshold, and gradient maps.
- Name the current area in **Saved Selections** (保存的选区). Click its name to load it. Updates, renames, and deletions are undoable. Selections and hand-refined edges are kept in `.paint` projects and recovery drafts and follow canvas rotation. After cropping, a saved selection loads within the new canvas bounds.
- Copy a selection to a separate pixel layer or export it as a transparent PNG. Both actions use the accepted composite and retain edge transparency and the working bit depth.
- Pixel, adjustment, and text layers and layer groups can use selections as masks. Paint to add or subtract from a mask, or feather its edge. A text mask moves with its text. A pass-through group's mask limits how the group affects the underlying image. An isolated group's mask limits the composite inside the group. The effect appears after each stroke, which can be undone on its own. Choose **Finish Mask Editing** (完成蒙版编辑) to return to your previous tool.

### Brushes, transforms, and retouching

- Brushes include hard round, soft round, pencil, ink, airbrush, and dry brush. Pencil pressure changes line width and graphite density, with the paper grain anchored to the canvas. Ink responds to pressure and tapers as you lift. The airbrush builds up color while held in place. Dry brush leaves uneven bristle marks along the stroke and deposits less color as the stroke continues. Diameter, hardness, flow, and tip pressure are adjustable on sRGB and 16-bit Display P3 pixel layers.
- Expand **Pressure Curve** (压感曲线) in the brush properties to add, drag, or enter control points. The response stays monotonic from light to heavy pressure. Stroke stabilization smooths slow lines, catches up on fast gestures, preserves sharp turns, and follows through to the endpoint on lift. The built-in ink preset uses 28% stabilization. Set it to 0 to turn it off. Choose **Save Brush** (保存笔刷) to store the current preset, color, pressure curve, and stabilization in your local library.
- The eraser supports pressure. The editor also includes an eyedropper, move tool, layer flipping, cropping, canvas rotation, and auto levels.
- Press Y and click the canvas to create a text layer. Edit the content, font, size, alignment, and color in the properties panel, and position it with the move tool. The native project preserves the text and its style.
- Select an editable pixel layer and press T for layer transform. Drag a corner for proportional scaling, the round handle for rotation, or inside the box to move. Hold Shift to snap rotation to 15° increments. You can also enter scale and rotation in the properties panel. The layer mask follows the transform, and the whole gesture is one undo step. The project keeps the original pixels so you can change the transform after reopening it.
- The clone stamp and healing brush sample the accepted composite. Click to set the initial source, or Option-click to set a new one. The stamp copies texture and color. The healing brush blends the sampled texture with the tones around the destination. Each stroke is stored on its own pixel layer, with undo and layer opacity controls.

### Shortcuts

| Shortcut | Action |
| --- | --- |
| B / E / I | Brush / eraser / eyedropper |
| V / M / C / H | Move / rectangular selection / crop / hand |
| T / ⌘T | Layer transform |
| Y / ⌘G | Text / group selected layers |
| L / Q / W | Lasso / selection brush / subject selection |
| S / J / R | Clone stamp / healing brush / local AI repair |
| ⇧ / ⌥ / ⇧⌥ | Add / subtract / intersect while drawing a selection |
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

In Infer Runtime's **Apps & Access** panel (Apps 与访问), create a Consumer for Paint. Grant `vision.complete_image` and `vision.segment_subject` as needed and allow local-only, offline, and no-fallback request constraints. In Paint, choose the App's credential file in either **Local AI Repair** (本地 AI 修复) or **Subject Selection** (主体选择). Both features share this connection. Paint uses the same Infer Runtime Rust SDK version as Shadow and discovers the service on the local machine. In development, `PAINT_INFER_CREDENTIAL_FILE` can point to the credential file and `PAINT_INFER_ENDPOINT` can specify a numeric loopback debug address.

Set these request constraints in the App record.

```toml
[apps.paint.request_overrides]
placement = ["local_only"]
offline_required = true
fallback = ["none"]
```

Select or paint over a blemish and choose **Generate Repair** (生成修复). Paint crops the selected area and its surroundings to the 512 × 512 input required by local LaMa. It places the result back inside the mask at the original scale. Toggle or discard the preview, or accept it as a repair layer. You can keep drawing during inference. Paint checks for changes to the underlying repair area before accepting the preview.

Press W and click inside a subject to get a grayscale mask from local SAM. Paint then switches to the selection brush. Paint to add to the selection or hold Option to subtract. Choose **New Local Adjustment** (新建局部调整) to use the current mask on the chosen adjustment layer. Saving the project keeps the SAM mask and your hand-painted refinements together.

## Working with Codex

The **Codex** dock on the right connects to the signed-in Codex on your machine. The model menu at the lower right of the input box offers the reasoning levels available for the selected model. Make a selection and send a message to attach the current canvas snapshot and a crop of the selection. The selection bounds the edit for that proposal. You can keep using canvas tools while Codex works.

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

## Transfer and fit art styles

Open **Style** (画风) in the right-hand panel. Choose transparent watercolor, cel animation, ink with light washes, geometric abstraction, relief print, or a saved style. Set the strength, optionally preserve the subject's original colors, and add direction for this edit. The default asks Codex to preserve the composition, subject identity, action, and hand-drawn lines and details. Inspect the candidate to judge how closely it follows that direction.

**Generate Style Candidate** (生成画风候选) uses Codex image generation on the accepted canvas. With a selection, Paint sends the cropped selection and masks the candidate to the actual selected pixels. Compare and accept the result as a separate layer in **AI Proposals**. Adjust the layer's opacity or mask, or undo its acceptance. If the artwork has changed since the request began, the candidate remains available for comparison. Generate again to incorporate the latest strokes.

In **Fit Style** (拟合画风), add up to three references or describe a style in words. Each sample uses the same test scene. Give feedback for the next round, enlarge two samples to compare them, or reuse the description of a promising round. **Save This Style** (保存这轮画风) keeps that round's recipe, references, and sample in the local library for other canvases. Cancelled, failed, and interrupted trials can be retried with their original settings. The style library and trial history are local. Canvas candidates travel with `.paint` projects and recovery drafts. Projects containing style-transfer plans use format version 13 to preserve the acceptance guard.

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
- The [Codex dock](src/ui/CodexDock.tsx) and [proposal executor](src/editor/proposal.ts) handle canvas context and previews. The [Codex bridge](src-tauri/src/codex/mod.rs) manages local sessions and image inputs in the desktop process.

## Sample asset

The [kingfisher study](public/kingfisher.png) was generated with ImageGen. Its prompt follows.

> Use case: illustration-story. Asset type: a single flat, edge-to-edge sample scan for a lightweight desktop image editor called Paint. Original naturalist sketchbook study of a warm rust-and-indigo kingfisher perched on one diagonal budding branch. The bird is the main subject, with open unpainted warm off-white paper around it and a few loose graphite studies of feather shapes in the lower right. Scanned cotton paper with genuine fine tooth and a little uneven natural warmth, graphite and fine ink contour lines visible through rich transparent watercolor washes, subtle pooling and dry-brush details, observant rather than stylized. Landscape, roughly 4:3, calm centered composition, generous but not excessive empty paper, subject fills more than half the composition. Flat scan, directly overhead, crop to paper edges. No captions, no lettering, no hand, no physical border, no branding, no logos, no watermark.
