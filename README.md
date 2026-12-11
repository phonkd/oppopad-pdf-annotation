# OPPO Pad Document Annotation

A stylus-first Markdown and PDF annotation plugin for Obsidian on Android tablets and desktop.

This is an independent community project and is not affiliated with, endorsed by, or sponsored by OPPO.

This fork brings PDF annotation back. Upstream 1.7.0 drew on top of Obsidian's own PDF reader, which clashed with Obsidian's mobile swipe gestures on Android and was reverted in 1.7.7. Version 1.8.0 adds a dedicated PDF handwriting view instead, built on the same input handling as the Markdown handwriting view.

## Features

- Handwriting views for Markdown notes and PDFs.
- Fountain pen and translucent highlighter with adjustable color, width, and opacity, a stroke eraser, and undo.
- Pressure and high-frequency coalesced pointer samples when Android WebView exposes them.
- Stylus body-button or eraser-end switching between pen and eraser when the tablet reports it as a standard stylus event.
- Finger and stylus inputs are separated:
  - Stylus writes or erases.
  - One-finger movement scrolls.
  - Two fingers pan and zoom.
  - On desktop, the mouse does not draw; Ctrl/⌘ + wheel or a trackpad pinch zooms the PDF view.
- Markdown uses a fixed 1180-pixel logical page; camera zoom never rewrites annotation coordinates.
- PDFs are rendered with the pdf.js build that ships with Obsidian. Pages fit the pane width, and zoomed-in pages are re-rendered sharply for the visible area.
- PDF strokes are stored by file, page number, and normalized page coordinates, so they stay aligned at every zoom level and screen size.
- Annotations are stored in `OPPO Pad Annotations/annotations.json` inside the vault and follow Markdown or PDF file renames.
- The same annotations load on desktop when the vault is synchronized.
- No account, telemetry, advertising, or automatic network requests.

Hardware capabilities vary by tablet, stylus, Android version, and Android WebView. The plugin cannot guarantee a specific sampling rate, native-app latency, or access to proprietary stylus Bluetooth events.

## Usage

### Markdown

1. Open a Markdown file.
2. Select the pen ribbon icon, run **Open current Markdown in handwriting view**, or select **Open in handwriting view** from the file menu.
3. Write with the stylus, move with one finger, or pinch with two fingers.
4. Select the document icon to return to the normal Markdown view.

### PDF

1. Open a PDF in Obsidian's PDF reader and select the pen icon in the view header. The pen ribbon icon, the **Open current PDF in handwriting view** command, and **Open in handwriting view** in the file menu work as well.
2. The handwriting view opens on the page you were reading.
3. Write with the stylus, move with one finger, or pinch with two fingers. The toolbar shows the current page.
4. Undo removes the last stroke. The trash icon clears the handwriting on the current page after a second tap.
5. Select the document icon to return to Obsidian's PDF reader on the same page.

The handwriting view shows the pages as images and has no text layer. Use Obsidian's PDF reader to select text, search, or follow links. Password-protected PDFs cannot be opened in the handwriting view.

On Android, the handwriting view opts out of Obsidian's sidebar and pull-down swipe gestures, so horizontal pen strokes and finger scrolling no longer open the side drawers or the command palette.

## Installation

### BRAT

1. Install and enable **BRAT** from the community plugins.
2. In BRAT's settings, select **Add beta plugin** and enter `phonkd/oppopad-pdf-annotation`.
3. Enable **OPPO Pad Document Annotation** in **Settings → Community plugins**.

### Manual installation

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest release.
2. Create `.obsidian/plugins/oppopad-pdf-annotation/` inside the vault.
3. Copy the three files into that folder.
4. Restart Obsidian and enable the plugin.

Obsidian 1.8.7 or later is required.

## Privacy and storage

Handwriting data is stored in `OPPO Pad Annotations/annotations.json` inside the vault, with a plugin-local backup. Markdown, PDF content, and annotations are not sent to an external service. Annotations are overlays and do not modify the source Markdown or PDF file.

## Development

```bash
npm install
npm run check
npm run build
```

## License and attribution

Licensed under the [MIT License](LICENSE).

The handwriting outline renderer uses [`perfect-freehand`](https://github.com/steveruizok/perfect-freehand). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

---

## 中文说明

这是一个面向 OPPO Pad、Android 平板和电脑端 Obsidian 的 Markdown／PDF 手写标注插件。

- Markdown 与 PDF 都支持钢笔、荧光笔和橡皮。
- 手写笔只负责书写和擦除，不会触发文字长按选择。
- 一根手指移动时滚动页面，两根手指缩放和平移。
- 电脑端鼠标不会画线；按住 Ctrl/⌘ 滚动滚轮或在触控板上双指捏合可缩放 PDF。
- PDF 在独立的手写视图中打开：在 Obsidian 的 PDF 阅读器标题栏点笔形图标，会从当前页打开。
- 手写视图没有文字层；需要选择文字、搜索或点链接时，点文档图标回到 PDF 阅读器的同一页。
- 在 Android 上，手写视图不会触发 Obsidian 的侧边栏滑动和下拉手势。
- PDF 笔迹按文件、页码和页内归一化坐标保存，不同设备显示尺寸不同也不会偏移。
- 所有笔迹保存在仓库内的 `OPPO Pad Annotations/annotations.json`，可随仓库同步到电脑和平板。
