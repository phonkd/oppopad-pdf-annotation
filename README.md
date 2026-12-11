# Stylus PDF Annotation

Write on PDFs and Markdown notes in Obsidian with a stylus, on Android tablets and on desktop.

## Copied from OPPO Pad Markdown Annotation

This plugin is copied from [OPPO Pad Markdown Annotation](https://github.com/decai335335-debug/oppopad-pdf-annotation) by Daniel Xu ([decai335335-debug](https://github.com/decai335335-debug)) for one specific feature: handwriting on PDFs. The original plugin removed its PDF annotation in version 1.7.7 because it clashed with Obsidian's swipe gestures on Android.

The Markdown handwriting view, the ink rendering, and the pen and touch handling are copied from the original plugin. The PDF handwriting view is new and built on that copied code. The original authors, Murat and Daniel Xu, are credited as contributors. See [LICENSE](LICENSE).

This is an independent community project and is not affiliated with, endorsed by, or sponsored by OPPO.

## Features

- A PDF handwriting view that renders pages with the pdf.js build that ships with Obsidian. It opens on the page you were reading and returns to Obsidian's PDF reader on the same page.
- A Markdown handwriting view on a fixed 1180-pixel logical page.
- Pen and translucent highlighter with adjustable color, width, and opacity, a stroke eraser, and undo.
- Pressure and high-frequency pointer samples when the device's WebView provides them.
- A stylus button switches between pen and eraser when the tablet reports it as a standard stylus button.
- Stylus and finger input are kept apart:
  - The stylus writes or erases.
  - One finger scrolls.
  - Two fingers pan and zoom.
  - On desktop, the mouse does not draw. Ctrl/⌘ + scroll wheel or a trackpad pinch zooms the PDF view.
- PDF strokes are stored per page in page-relative coordinates, so they stay aligned at every zoom level and screen size.
- On Android, the PDF handwriting view does not trigger Obsidian's sidebar or pull-down swipe gestures.

## Usage

### PDF

1. Open a PDF in Obsidian's PDF reader and select the pen icon in the view header. The pen ribbon icon, the **Open current PDF in handwriting view** command, and **Open in handwriting view** in the file menu work as well.
2. Write with the stylus, scroll with one finger, and pinch with two fingers. The toolbar shows the current page.
3. Undo removes the last stroke. The trash icon clears the handwriting on the current page after a second tap.
4. Select the document icon to return to Obsidian's PDF reader on the same page.

The PDF handwriting view shows pages as images and has no text layer. Use Obsidian's PDF reader to select text, search, or follow links. Password-protected PDFs cannot be opened in the handwriting view.

### Markdown

1. Open a Markdown file.
2. Select the pen ribbon icon, run **Open current Markdown in handwriting view**, or select **Open in handwriting view** from the file menu.
3. Write with the stylus, scroll with one finger, and pinch with two fingers.
4. Select the document icon to return to the normal Markdown view.

## Storage and privacy

Handwriting is stored in `Stylus PDF Annotation/annotations.json` inside the vault, with a copy in the plugin's own data, so it syncs with the vault to your other devices. Annotations are overlays and never change your Markdown or PDF files.

On the first run in a vault, the plugin imports the handwriting that OPPO Pad Markdown Annotation saved in `OPPO Pad Annotations/annotations.json`. That file is only read, never changed.

The plugin needs no account and has no telemetry, no ads, and no network requests.

## Installation

Obsidian 1.8.7 or later is required.

### Community plugins

After the plugin is published in the community directory, open **Settings → Community plugins → Browse**, search for **Stylus PDF Annotation**, then install and enable it.

### BRAT

1. Install and enable **BRAT** from the community plugins.
2. In BRAT's settings, select **Add beta plugin** and enter `phonkd/oppopad-pdf-annotation`.
3. Enable **Stylus PDF Annotation** in **Settings → Community plugins**.

### Manual installation

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest release.
2. Create `.obsidian/plugins/stylus-pdf-annotation/` inside the vault.
3. Copy the three files into that folder.
4. Restart Obsidian and enable the plugin.

If OPPO Pad Markdown Annotation is also installed, disable it. Otherwise both plugins add their own handwriting buttons.

## Development

```bash
npm install
npm run check
npm run build
```

## License

Licensed under the [MIT License](LICENSE), with the copyright notices of the original authors.

The handwriting outline renderer uses [`perfect-freehand`](https://github.com/steveruizok/perfect-freehand). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
