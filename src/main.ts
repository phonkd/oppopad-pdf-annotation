import {
  Component,
  FileView,
  ItemView,
  MarkdownRenderer,
  Notice,
  Plugin,
  TFile,
  WorkspaceLeaf,
  normalizePath,
  setIcon
} from "obsidian";
import { getStroke } from "perfect-freehand";
import type { ViewStateResult } from "obsidian";
import {
  clamp,
  cloneStroke,
  makeStrokeId,
  pointToSegmentDistance,
  strokeOutlineToSvgPath,
  touchMapCenter,
  touchMapDistance
} from "./ink";
import type { DrawingTool, InkPoint, InkStroke, InkTool, ToolPreferences, ToolStyle } from "./ink";
import { PDF_VIEW_TYPE, PdfAnnotationView, readNativePdfPage } from "./pdf-view";

const VIEW_TYPE = "stylus-pdf-markdown-annotation";
const DATA_VERSION = 3;
const SYNC_FOLDER = "Stylus PDF Annotation";
const SYNC_FILE = `${SYNC_FOLDER}/annotations.json`;
/** Where OPPO Pad Markdown Annotation, which this plugin is copied from, keeps its handwriting. */
const LEGACY_SYNC_FILE = "OPPO Pad Annotations/annotations.json";
const SAVE_DELAY_MS = 350;
const LOGICAL_PAGE_WIDTH = 1180;
const MIN_LOGICAL_PAGE_HEIGHT = 1600;
const CANVAS_TILE_HEIGHT = 2048;

interface PluginData {
  annotations: Record<string, InkStroke[]>;
  preferences: ToolPreferences;
  version: number;
}

interface AnnotationViewState {
  file?: string;
}

interface CanvasTile {
  canvas: HTMLCanvasElement;
  height: number;
  top: number;
}

const DEFAULT_PREFERENCES: ToolPreferences = {
  pen: { color: "#1f2937", opacity: 1, width: 2.4 },
  highlighter: { color: "#ffd43b", opacity: 0.32, width: 18 }
};

const DEFAULT_DATA: PluginData = {
  annotations: {},
  preferences: DEFAULT_PREFERENCES,
  version: DATA_VERSION
};

export default class StylusPdfAnnotationPlugin extends Plugin {
  private data: PluginData = {
    ...DEFAULT_DATA,
    annotations: {},
    preferences: clonePreferences(DEFAULT_PREFERENCES)
  };
  private readonly pdfActionViews = new WeakSet<FileView>();
  private saveQueue: Promise<void> = Promise.resolve();

  async onload(): Promise<void> {
    const storedData: unknown = await this.loadData();
    // loadData() returns null until this plugin has saved something in this vault.
    const firstRun = storedData === null || storedData === undefined;
    this.data = await this.loadSyncedData(normalizePluginData(storedData), firstRun);

    this.registerView(VIEW_TYPE, (leaf) => new MarkdownAnnotationView(leaf, this));
    this.registerView(PDF_VIEW_TYPE, (leaf) => new PdfAnnotationView(leaf, this));

    this.addCommand({
      id: "open-current-markdown-in-handwriting-view",
      name: "Open current Markdown in handwriting view",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!(file instanceof TFile) || file.extension !== "md") {
          return false;
        }
        if (!checking) {
          void this.openMarkdownAnnotation(file, this.app.workspace.getLeaf(false));
        }
        return true;
      }
    });

    this.addCommand({
      id: "open-current-pdf-in-handwriting-view",
      name: "Open current PDF in handwriting view",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!(file instanceof TFile) || file.extension !== "pdf") {
          return false;
        }
        if (!checking) {
          const leaf = this.app.workspace.getLeaf(false);
          void this.openPdfAnnotation(file, leaf, readNativePdfPage(leaf.view));
        }
        return true;
      }
    });

    this.addRibbonIcon("pen-line", "Open handwriting view", () => {
      const file = this.app.workspace.getActiveFile();
      if (file instanceof TFile && file.extension === "pdf") {
        const leaf = this.app.workspace.getLeaf(false);
        void this.openPdfAnnotation(file, leaf, readNativePdfPage(leaf.view));
        return;
      }
      if (!(file instanceof TFile) || file.extension !== "md") {
        new Notice("Open a Markdown or PDF file first.");
        return;
      }
      void this.openMarkdownAnnotation(file, this.app.workspace.getLeaf(false));
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file, _source, leaf) => {
        if (!(file instanceof TFile) || !["md", "pdf"].includes(file.extension)) {
          return;
        }
        menu.addItem((item) => {
          item
            .setTitle("Open in handwriting view")
            .setIcon("pen-line")
            .onClick(() => {
              const targetLeaf = leaf ?? this.app.workspace.getLeaf("tab");
              if (file.extension === "pdf") {
                void this.openPdfAnnotation(file, targetLeaf, readNativePdfPage(targetLeaf.view));
              } else {
                void this.openMarkdownAnnotation(file, targetLeaf);
              }
            });
        });
      })
    );

    // Obsidian's own PDF viewer gets a header button that switches to the handwriting view.
    this.app.workspace.onLayoutReady(() => this.attachPdfHeaderActions());
    this.registerEvent(this.app.workspace.on("layout-change", () => this.attachPdfHeaderActions()));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.attachPdfHeaderActions()));
    this.registerEvent(this.app.workspace.on("file-open", () => this.attachPdfHeaderActions()));

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (!(file instanceof TFile) || !["md", "pdf"].includes(file.extension)) {
          return;
        }
        const annotations = this.data.annotations[oldPath];
        if (!annotations) {
          return;
        }
        delete this.data.annotations[oldPath];
        this.data.annotations[file.path] = annotations;
        void this.persistData();
      })
    );
  }

  getAnnotations(filePath: string): InkStroke[] {
    return (this.data.annotations[filePath] ?? []).map(cloneStroke);
  }

  async saveAnnotations(filePath: string, strokes: InkStroke[]): Promise<void> {
    if (strokes.length === 0) {
      delete this.data.annotations[filePath];
    } else {
      this.data.annotations[filePath] = strokes.map(cloneStroke);
    }
    await this.persistData();
  }

  getPreferences(): ToolPreferences {
    return clonePreferences(this.data.preferences);
  }

  async savePreferences(preferences: ToolPreferences): Promise<void> {
    this.data.preferences = clonePreferences(preferences);
    await this.persistData();
  }

  private async loadSyncedData(fallback: PluginData, firstRun: boolean): Promise<PluginData> {
    try {
      const synced = await this.readVaultJson(SYNC_FILE);
      if (synced !== undefined) {
        return normalizePluginData(synced);
      }
    } catch (error) {
      console.error("Could not read synced handwriting data.", error);
      new Notice("Synced handwriting data could not be read; using the local backup.");
      return fallback;
    }
    const initial = (firstRun ? await this.readLegacyData() : null) ?? fallback;
    this.data = initial;
    await this.persistData();
    return initial;
  }

  /**
   * On the first run in a vault, takes over the handwriting saved by OPPO Pad Markdown Annotation,
   * so switching plugins keeps every stroke. The old file is only read, never changed.
   */
  private async readLegacyData(): Promise<PluginData | null> {
    try {
      const legacy = await this.readVaultJson(LEGACY_SYNC_FILE);
      if (legacy === undefined) {
        return null;
      }
      const data = normalizePluginData(legacy);
      new Notice(`Imported handwriting from ${LEGACY_SYNC_FILE}.`);
      return data;
    } catch (error) {
      console.error("Could not import handwriting from OPPO Pad Markdown Annotation.", error);
      return null;
    }
  }

  /**
   * Reads a JSON file in the vault straight from disk. While Obsidian starts, plugins load before
   * the vault's file index is complete, so a lookup through the index can miss files that exist.
   * Returns undefined when the file does not exist.
   */
  private async readVaultJson(path: string): Promise<unknown> {
    const adapter = this.app.vault.adapter;
    const normalized = normalizePath(path);
    if (!(await adapter.exists(normalized))) {
      return undefined;
    }
    return JSON.parse(await adapter.read(normalized)) as unknown;
  }

  private async refreshSyncedData(): Promise<void> {
    await this.saveQueue;
    try {
      const synced = await this.readVaultJson(SYNC_FILE);
      if (synced !== undefined) {
        this.data = normalizePluginData(synced);
      }
    } catch (error) {
      console.error("Could not refresh synced handwriting data.", error);
    }
  }

  private persistData(): Promise<void> {
    this.saveQueue = this.saveQueue
      .then(async () => {
        const { vault } = this.app;
        const folderPath = normalizePath(SYNC_FOLDER);
        if (!(await vault.adapter.exists(folderPath))) {
          await vault.createFolder(folderPath);
        }
        const filePath = normalizePath(SYNC_FILE);
        const content = serializePluginData(this.data);
        const file = vault.getAbstractFileByPath(filePath);
        if (file instanceof TFile) {
          await vault.modify(file, content);
        } else if (await vault.adapter.exists(filePath)) {
          // On disk but not in the vault's file index yet, which happens while Obsidian starts.
          await vault.adapter.write(filePath, content);
        } else {
          await vault.create(filePath, content);
        }
        await this.saveData(this.data);
      })
      .catch((error) => {
        console.error("Could not save synced handwriting data.", error);
        new Notice("Could not save handwriting data to the synced folder.");
      });
    return this.saveQueue;
  }

  private async openMarkdownAnnotation(file: TFile, leaf: WorkspaceLeaf): Promise<void> {
    await this.refreshSyncedData();
    for (const existingLeaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      await this.app.workspace.revealLeaf(existingLeaf);
      if (existingLeaf.view instanceof MarkdownAnnotationView) {
        const state = existingLeaf.view.getState();
        if (state.file === file.path) {
          existingLeaf.view.reloadAnnotations();
          return;
        }
      }
    }

    await leaf.setViewState({
      type: VIEW_TYPE,
      active: true,
      state: { file: file.path }
    });
    await this.app.workspace.revealLeaf(leaf);
  }

  private async openPdfAnnotation(file: TFile, leaf: WorkspaceLeaf, page: number | null = null): Promise<void> {
    await this.refreshSyncedData();
    for (const existingLeaf of this.app.workspace.getLeavesOfType(PDF_VIEW_TYPE)) {
      const view = existingLeaf.view;
      if (view instanceof PdfAnnotationView && view.getFilePath() === file.path) {
        await this.app.workspace.revealLeaf(existingLeaf);
        view.reloadAnnotations();
        if (page !== null) {
          view.scrollToPage(page);
        }
        return;
      }
    }

    const state: Record<string, unknown> = { file: file.path };
    if (page !== null) {
      state.page = page;
    }
    await leaf.setViewState({ type: PDF_VIEW_TYPE, active: true, state });
    await this.app.workspace.revealLeaf(leaf);
  }

  private attachPdfHeaderActions(): void {
    for (const leaf of this.app.workspace.getLeavesOfType("pdf")) {
      const view = leaf.view;
      if (!(view instanceof FileView) || this.pdfActionViews.has(view)) {
        continue;
      }
      this.pdfActionViews.add(view);
      const button = view.addAction("pen-line", "Open in handwriting view", () => {
        const file = view.file;
        if (file instanceof TFile && file.extension === "pdf") {
          void this.openPdfAnnotation(file, leaf, readNativePdfPage(view));
        }
      });
      this.register(() => button.remove());
    }
  }
}

class MarkdownAnnotationView extends ItemView {
  private canvasTiles: CanvasTile[] = [];
  private clearConfirmUntil = 0;
  private currentStroke: InkStroke | null = null;
  private liveStrokeFrame: number | null = null;
  private liveStrokePath: SVGPathElement | null = null;
  private liveStrokeSvg: SVGSVGElement | null = null;
  private colorInput: HTMLInputElement | null = null;
  private filePath = "";
  private markdownComponent: Component | null = null;
  private markdownEl: HTMLElement | null = null;
  private renderGeneration = 0;
  private redrawFrame: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private saveTimer: number | null = null;
  private scrollEl: HTMLElement | null = null;
  private sidebarCloseFrame: number | null = null;
  private stageHeight = 1;
  private stageEl: HTMLElement | null = null;
  private surfaceEl: HTMLElement | null = null;
  private lastPenActivityAt = 0;
  private lastStylusToggleAt = 0;
  private stylusButtonPressed = false;
  private strokes: InkStroke[] = [];
  private tool: InkTool = "pen";
  private toolbarEl: HTMLElement | null = null;
  private trackedTouches = new Map<number, { x: number; y: number }>();
  private touchInertiaFrame: number | null = null;
  private touchLastAt = 0;
  private touchVelocity = { x: 0, y: 0 };
  private fitZoom = 1;
  private zoom = 1;
  private opacityInput: HTMLInputElement | null = null;
  private opacityValueEl: HTMLElement | null = null;
  private preferences: ToolPreferences;
  private widthInput: HTMLInputElement | null = null;
  private widthValueEl: HTMLElement | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: StylusPdfAnnotationPlugin
  ) {
    super(leaf);
    this.preferences = plugin.getPreferences();
  }

  getViewType(): string {
    return VIEW_TYPE;
  }

  getDisplayText(): string {
    const file = this.getMarkdownFile();
    return file ? `${file.basename} — Handwriting` : "Markdown handwriting";
  }

  getIcon(): string {
    return "pen-line";
  }

  getState(): Record<string, unknown> {
    return { file: this.filePath };
  }

  reloadAnnotations(): void {
    if (!this.filePath) {
      return;
    }
    this.strokes = this.plugin.getAnnotations(this.filePath);
    this.redraw();
  }

  async setState(state: AnnotationViewState, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    this.filePath = typeof state.file === "string" ? state.file : "";
    this.strokes = this.filePath ? this.plugin.getAnnotations(this.filePath) : [];
    await this.renderMarkdown();
  }

  protected async onOpen(): Promise<void> {
    try {
      this.contentEl.empty();
      this.contentEl.addClass("stylus-pdf-markdown-annotation-view");

    this.toolbarEl = this.contentEl.createDiv({ cls: "stylus-pdf-annotation-toolbar" });
    this.createToolbarButton("pen-line", "Fountain pen", () => this.setTool("pen"), "pen");
    this.createToolbarButton("highlighter", "Highlighter", () => this.setTool("highlighter"), "highlighter");
    this.createToolbarButton("eraser", "Eraser", () => this.setTool("eraser"), "eraser");
    this.createToolControls();
    this.createToolbarButton("undo-2", "Undo last stroke", () => this.undo());
    this.createToolbarButton("trash-2", "Clear handwriting", () => this.clearHandwriting());
    this.createToolbarButton("minus", "Zoom out", () => this.setZoom(this.zoom - 0.1));
    this.createToolbarButton("plus", "Zoom in", () => this.setZoom(this.zoom + 0.1));
    this.createToolbarButton("file-text", "Return to Markdown", () => void this.returnToMarkdown());

    this.scrollEl = this.contentEl.createDiv({ cls: "stylus-pdf-annotation-scroll" });
    this.surfaceEl = this.scrollEl.createDiv({ cls: "stylus-pdf-annotation-surface" });
    this.stageEl = this.surfaceEl.createDiv({ cls: "stylus-pdf-annotation-stage" });
    this.stageEl.style.setProperty("--stylus-pdf-page-width", `${LOGICAL_PAGE_WIDTH}px`);
    this.markdownEl = this.stageEl.createDiv({ cls: "markdown-preview-view markdown-rendered stylus-pdf-markdown-content" });
    this.liveStrokeSvg = this.stageEl.createSvg("svg", {
      cls: "stylus-pdf-live-stroke",
      attr: {
        "aria-hidden": "true",
        preserveAspectRatio: "none",
        width: String(LOGICAL_PAGE_WIDTH)
      }
    });
    this.liveStrokePath = this.liveStrokeSvg.createSvg("path");

    this.registerDomEvent(this.stageEl, "pointerdown", (event) => this.onPointerDown(event), { capture: true });
    this.registerDomEvent(this.stageEl, "pointermove", (event) => this.onPointerMove(event), { capture: true });
    this.registerDomEvent(this.stageEl, "pointerup", (event) => this.onPointerUp(event), { capture: true });
    this.registerDomEvent(this.stageEl, "pointercancel", (event) => this.onPointerCancel(event), { capture: true });
    this.registerDomEvent(this.stageEl, "contextmenu", (event) => {
      if (performance.now() - this.lastPenActivityAt < 900) {
        event.preventDefault();
        event.stopImmediatePropagation();
        this.toggleFromStylusHardware();
      }
    }, { capture: true });
    this.registerDomEvent(window, "keydown", (event) => {
      if (
        performance.now() - this.lastPenActivityAt < 900 &&
        ["BrowserBack", "BrowserForward", "ContextMenu"].includes(event.key)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        this.toggleFromStylusHardware();
      }
    }, { capture: true });
    const suppressSidebarTouchGesture = (event: TouchEvent): void => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    this.registerDomEvent(this.stageEl, "touchstart", suppressSidebarTouchGesture, {
      capture: true,
      passive: false
    });
    this.registerDomEvent(this.stageEl, "touchmove", suppressSidebarTouchGesture, {
      capture: true,
      passive: false
    });
    this.registerDomEvent(this.stageEl, "touchend", suppressSidebarTouchGesture, {
      capture: true,
      passive: false
    });

      if (typeof ResizeObserver !== "undefined") {
        this.resizeObserver = new ResizeObserver(() => this.safeResizeCanvas());
        this.resizeObserver.observe(this.scrollEl);
        this.register(() => this.resizeObserver?.disconnect());
      }
      this.registerDomEvent(window, "resize", () => this.safeResizeCanvas());

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile && file.path === this.filePath) {
          void this.renderMarkdown();
        }
      })
    );

      this.updateToolbarState();
      await this.renderMarkdown();
    } catch (error) {
      console.error("Could not initialize Markdown handwriting view.", error);
      this.showViewError(error);
    }
  }

  protected async onClose(): Promise<void> {
    this.flushSave();
    this.unloadMarkdownComponent();
    if (this.redrawFrame !== null) {
      window.cancelAnimationFrame(this.redrawFrame);
      this.redrawFrame = null;
    }
    if (this.liveStrokeFrame !== null) {
      window.cancelAnimationFrame(this.liveStrokeFrame);
      this.liveStrokeFrame = null;
    }
    if (this.sidebarCloseFrame !== null) {
      window.cancelAnimationFrame(this.sidebarCloseFrame);
      this.sidebarCloseFrame = null;
    }
    this.stopTouchInertia();
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  private async renderMarkdown(): Promise<void> {
    if (!this.markdownEl) {
      return;
    }

    const generation = ++this.renderGeneration;
    const file = this.getMarkdownFile();
    this.unloadMarkdownComponent();
    this.markdownEl.empty();

    if (!file) {
      this.markdownEl.createEl("p", { text: "Markdown file not found." });
      this.safeResizeCanvas();
      return;
    }

    const loading = this.markdownEl.createEl("p", {
      cls: "stylus-pdf-loading",
      text: "Loading Markdown…"
    });

    try {
      const markdown = await this.app.vault.cachedRead(file);
      if (generation !== this.renderGeneration || !this.markdownEl) {
        return;
      }
      loading.remove();
      const component = new Component();
      this.addChild(component);
      this.markdownComponent = component;
      await MarkdownRenderer.render(this.app, markdown, this.markdownEl, file.path, component);
      if (generation !== this.renderGeneration) {
        return;
      }
      window.requestAnimationFrame(() => this.safeResizeCanvas());
    } catch (error) {
      console.error("Could not render Markdown handwriting view.", error);
      loading.remove();
      this.markdownEl.createEl("p", {
        cls: "stylus-pdf-render-error",
        text: "Could not load this Markdown file. Return to the normal Markdown view and try again."
      });
    }
  }

  private unloadMarkdownComponent(): void {
    if (!this.markdownComponent) {
      return;
    }
    this.removeChild(this.markdownComponent);
    this.markdownComponent = null;
  }

  private getMarkdownFile(): TFile | null {
    const file = this.app.vault.getAbstractFileByPath(this.filePath);
    return file instanceof TFile && file.extension === "md" ? file : null;
  }

  private createToolbarButton(
    icon: string,
    label: string,
    action: () => void,
    tool?: InkTool
  ): void {
    if (!this.toolbarEl) {
      return;
    }
    const button = this.toolbarEl.createEl("button", {
      cls: "clickable-icon stylus-pdf-toolbar-button",
      attr: {
        "aria-label": label,
        title: label,
        type: "button"
      }
    });
    if (tool) {
      button.dataset.tool = tool;
    }
    setIcon(button, icon);
    button.addEventListener("click", action);
  }

  private createToolControls(): void {
    if (!this.toolbarEl) {
      return;
    }
    const controls = this.toolbarEl.createDiv({ cls: "stylus-pdf-tool-controls" });
    const colors = ["#1f2937", "#e03131", "#1971c2", "#2f9e44", "#ffd43b", "#ae3ec9"];
    const palette = controls.createDiv({ cls: "stylus-pdf-color-palette" });
    for (const color of colors) {
      const swatch = palette.createEl("button", {
        cls: "stylus-pdf-color-swatch",
        attr: {
          "aria-label": `Select ${color}`,
          title: color,
          type: "button"
        }
      });
      swatch.style.setProperty("--stylus-pdf-swatch-color", color);
      swatch.addEventListener("click", () => this.updateActiveStyle({ color }));
    }

    this.colorInput = controls.createEl("input", {
      cls: "stylus-pdf-color-input",
      attr: {
        "aria-label": "Custom ink color",
        title: "Custom color",
        type: "color"
      }
    });
    this.colorInput.addEventListener("input", () => {
      if (this.colorInput) {
        this.updateActiveStyle({ color: this.colorInput.value }, false);
      }
    });
    this.colorInput.addEventListener("change", () => this.saveToolPreferences());

    const widthControl = controls.createDiv({ cls: "stylus-pdf-slider-control" });
    widthControl.createSpan({ text: "Width" });
    this.widthInput = widthControl.createEl("input", {
      attr: {
        "aria-label": "Stroke width",
        max: "40",
        min: "1",
        step: "0.5",
        type: "range"
      }
    });
    this.widthValueEl = widthControl.createSpan({ cls: "stylus-pdf-slider-value" });
    this.widthInput.addEventListener("input", () => {
      if (this.widthInput) {
        this.updateActiveStyle({ width: Number(this.widthInput.value) }, false);
      }
    });
    this.widthInput.addEventListener("change", () => this.saveToolPreferences());

    const opacityControl = controls.createDiv({ cls: "stylus-pdf-slider-control" });
    opacityControl.createSpan({ text: "Opacity" });
    this.opacityInput = opacityControl.createEl("input", {
      attr: {
        "aria-label": "Stroke opacity",
        max: "100",
        min: "5",
        step: "1",
        type: "range"
      }
    });
    this.opacityValueEl = opacityControl.createSpan({ cls: "stylus-pdf-slider-value" });
    this.opacityInput.addEventListener("input", () => {
      if (this.opacityInput) {
        this.updateActiveStyle({ opacity: Number(this.opacityInput.value) / 100 }, false);
      }
    });
    this.opacityInput.addEventListener("change", () => this.saveToolPreferences());
  }

  private setTool(tool: InkTool): void {
    this.tool = tool;
    this.currentStroke = null;
    this.clearLiveStroke();
    this.updateToolbarState();
  }

  private getDrawingTool(): DrawingTool {
    return this.tool === "highlighter" ? "highlighter" : "pen";
  }

  private updateActiveStyle(update: Partial<ToolStyle>, save = true): void {
    const drawingTool = this.getDrawingTool();
    this.preferences[drawingTool] = {
      ...this.preferences[drawingTool],
      ...update
    };
    this.updateToolbarState();
    if (save) {
      this.saveToolPreferences();
    }
  }

  private saveToolPreferences(): void {
    void this.plugin.savePreferences(this.preferences);
  }

  private updateToolbarState(): void {
    if (!this.toolbarEl) {
      return;
    }
    for (const button of Array.from(this.toolbarEl.querySelectorAll<HTMLElement>("[data-tool]"))) {
      button.classList.toggle("is-active", button.dataset.tool === this.tool);
    }
    const style = this.preferences[this.getDrawingTool()];
    if (this.colorInput) {
      this.colorInput.value = style.color;
      this.colorInput.disabled = this.tool === "eraser";
    }
    if (this.widthInput) {
      this.widthInput.value = String(style.width);
      this.widthInput.disabled = this.tool === "eraser";
    }
    if (this.opacityInput) {
      this.opacityInput.value = String(Math.round(style.opacity * 100));
      this.opacityInput.disabled = this.tool === "eraser";
    }
    if (this.widthValueEl) {
      this.widthValueEl.setText(style.width.toFixed(1));
    }
    if (this.opacityValueEl) {
      this.opacityValueEl.setText(`${Math.round(style.opacity * 100)}%`);
    }
  }

  private onPointerDown(event: PointerEvent): void {
    if (event.pointerType === "touch") {
      this.keepSidebarsClosed();
      this.stopTouchInertia();
      event.preventDefault();
      event.stopImmediatePropagation();
      this.trackedTouches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      this.touchLastAt = performance.now();
      this.touchVelocity = { x: 0, y: 0 };
      for (const pointerId of this.trackedTouches.keys()) {
        this.stageEl?.setPointerCapture(pointerId);
      }
      return;
    }

    if (event.pointerType !== "pen") {
      return;
    }

    this.lastPenActivityAt = performance.now();
    this.keepSidebarsClosed();
    event.preventDefault();
    event.stopImmediatePropagation();

    if (this.handleStylusButton(event)) {
      return;
    }

    this.stageEl?.setPointerCapture(event.pointerId);
    const point = this.getInkPoint(event);
    if (this.tool === "eraser") {
      this.eraseAt(point);
      return;
    }

    const drawingTool = this.getDrawingTool();
    const style = this.preferences[drawingTool];
    this.currentStroke = {
      color: style.color,
      id: makeStrokeId(),
      opacity: style.opacity,
      points: [point],
      tool: drawingTool,
      width: style.width
    };
    this.scheduleLiveStroke();
  }

  private onPointerMove(event: PointerEvent): void {
    if (event.pointerType === "touch") {
      if (!this.trackedTouches.has(event.pointerId)) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      const before = new Map(this.trackedTouches);
      this.trackedTouches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (this.trackedTouches.size === 1) {
        const previous = before.get(event.pointerId);
        if (previous && this.scrollEl) {
          const now = performance.now();
          const elapsed = Math.max(4, now - this.touchLastAt);
          const dx = event.clientX - previous.x;
          const dy = event.clientY - previous.y;
          this.scrollEl.scrollLeft -= dx;
          this.scrollEl.scrollTop -= dy;
          this.touchVelocity.x = this.touchVelocity.x * 0.68 + (dx / elapsed) * 0.32;
          this.touchVelocity.y = this.touchVelocity.y * 0.68 + (dy / elapsed) * 0.32;
          this.touchLastAt = now;
        }
      } else if (this.trackedTouches.size >= 2 && this.scrollEl) {
        this.touchVelocity = { x: 0, y: 0 };
        const beforeDistance = touchMapDistance(before);
        const afterDistance = touchMapDistance(this.trackedTouches);
        const beforeCenter = touchMapCenter(before);
        const afterCenter = touchMapCenter(this.trackedTouches);
        this.scrollEl.scrollLeft -= afterCenter.x - beforeCenter.x;
        this.scrollEl.scrollTop -= afterCenter.y - beforeCenter.y;
        if (beforeDistance > 0 && afterDistance > 0) {
          this.setZoomAround(this.zoom * (afterDistance / beforeDistance), afterCenter);
        }
      }
      return;
    }

    if (event.pointerType !== "pen") {
      return;
    }

    this.lastPenActivityAt = performance.now();
    event.preventDefault();
    event.stopImmediatePropagation();
    if (this.handleStylusButton(event)) {
      return;
    }
    if (this.tool === "eraser") {
      if ((event.buttons & 1) !== 0 || event.pressure > 0) {
        this.eraseAt(this.getInkPoint(event));
      }
      return;
    }

    if (!this.currentStroke) {
      return;
    }

    const coalesced = typeof event.getCoalescedEvents === "function" ? event.getCoalescedEvents() : [];
    const samples = coalesced.length > 0 ? [...coalesced, event] : [event];
    for (const sample of samples) {
      this.appendInkPoint(this.getInkPoint(sample));
    }
    this.scheduleLiveStroke();
  }

  private onPointerUp(event: PointerEvent): void {
    if (event.pointerType === "touch") {
      event.preventDefault();
      event.stopImmediatePropagation();
      const wasSingleTouch = this.trackedTouches.size === 1;
      this.trackedTouches.delete(event.pointerId);
      if (this.stageEl?.hasPointerCapture(event.pointerId)) {
        this.stageEl.releasePointerCapture(event.pointerId);
      }
      if (wasSingleTouch && this.trackedTouches.size === 0) {
        this.startTouchInertia();
      } else if (this.trackedTouches.size === 1) {
        this.touchLastAt = performance.now();
        this.touchVelocity = { x: 0, y: 0 };
      }
      return;
    }

    if (event.pointerType !== "pen") {
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();
    if (this.stageEl?.hasPointerCapture(event.pointerId)) {
      this.stageEl.releasePointerCapture(event.pointerId);
    }

    const stroke = this.currentStroke;
    this.stylusButtonPressed = false;
    if (!stroke) {
      return;
    }
    this.appendFinalPoint(stroke, this.getInkPoint(event));
    if (stroke.points.length === 1) {
      const point = stroke.points[0];
      stroke.points.push({ ...point, x: Math.min(1, point.x + 0.001) });
    }
    this.currentStroke = null;
    this.clearLiveStroke();
    this.strokes.push(stroke);
    this.scheduleSave();
    this.redraw();
  }

  private onPointerCancel(event: PointerEvent): void {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (this.stageEl?.hasPointerCapture(event.pointerId)) {
      this.stageEl.releasePointerCapture(event.pointerId);
    }
    if (event.pointerType === "touch") {
      this.trackedTouches.delete(event.pointerId);
      this.touchVelocity = { x: 0, y: 0 };
      return;
    }
    if (event.pointerType === "pen") {
      this.currentStroke = null;
      this.stylusButtonPressed = false;
      this.clearLiveStroke();
    }
  }

  private togglePenEraser(): void {
    this.setTool(this.tool === "eraser" ? "pen" : "eraser");
    new Notice(this.tool === "eraser" ? "Eraser" : "Pen", 700);
  }

  private handleStylusButton(event: PointerEvent): boolean {
    const isPressed =
      event.button === 2 ||
      event.button === 5 ||
      event.button === 6 ||
      (event.buttons & 2) !== 0 ||
      (event.buttons & 32) !== 0 ||
      (event.buttons & 64) !== 0;
    if (!isPressed) {
      this.stylusButtonPressed = false;
      return false;
    }
    if (!this.stylusButtonPressed) {
      this.stylusButtonPressed = true;
      this.toggleFromStylusHardware();
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  }

  private toggleFromStylusHardware(): void {
    const now = performance.now();
    if (this.lastStylusToggleAt !== 0 && now - this.lastStylusToggleAt < 500) {
      return;
    }
    this.lastStylusToggleAt = now;
    this.togglePenEraser();
  }

  private keepSidebarsClosed(): void {
    this.app.workspace.leftSplit.collapse();
    this.app.workspace.rightSplit.collapse();
    if (this.sidebarCloseFrame !== null) {
      return;
    }
    this.sidebarCloseFrame = window.requestAnimationFrame(() => {
      this.sidebarCloseFrame = null;
      this.app.workspace.leftSplit.collapse();
      this.app.workspace.rightSplit.collapse();
    });
  }

  private stopTouchInertia(): void {
    if (this.touchInertiaFrame !== null) {
      window.cancelAnimationFrame(this.touchInertiaFrame);
      this.touchInertiaFrame = null;
    }
  }

  private startTouchInertia(): void {
    this.stopTouchInertia();
    let previousTime = performance.now();
    const step = (time: number): void => {
      const scroll = this.scrollEl;
      if (!scroll) {
        this.touchInertiaFrame = null;
        return;
      }
      const elapsed = Math.min(32, Math.max(1, time - previousTime));
      previousTime = time;
      scroll.scrollLeft -= this.touchVelocity.x * elapsed;
      scroll.scrollTop -= this.touchVelocity.y * elapsed;
      const decay = Math.pow(0.94, elapsed / 16.67);
      this.touchVelocity.x *= decay;
      this.touchVelocity.y *= decay;
      if (Math.hypot(this.touchVelocity.x, this.touchVelocity.y) < 0.015) {
        this.touchInertiaFrame = null;
        return;
      }
      this.touchInertiaFrame = window.requestAnimationFrame(step);
    };
    if (Math.hypot(this.touchVelocity.x, this.touchVelocity.y) >= 0.015) {
      this.touchInertiaFrame = window.requestAnimationFrame(step);
    }
  }

  private getInkPoint(event: PointerEvent): InkPoint {
    const stage = this.stageEl;
    if (!stage) {
      return { x: 0, y: 0 };
    }
    const rect = stage.getBoundingClientRect();
    const pressure =
      event.pressure > 0.01
        ? clamp(event.pressure * 1.15, 0.12, 1)
        : undefined;
    return {
      pressure,
      tiltX: clamp(event.tiltX, -90, 90),
      tiltY: clamp(event.tiltY, -90, 90),
      x: clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1),
      y: Math.max(0, (event.clientY - rect.top) / this.getEffectiveZoom())
    };
  }

  private appendInkPoint(point: InkPoint): void {
    const stroke = this.currentStroke;
    if (!stroke) {
      return;
    }
    const previous = stroke.points[stroke.points.length - 1];
    const width = LOGICAL_PAGE_WIDTH;
    const distance = Math.hypot((point.x - previous.x) * width, point.y - previous.y);
    const mergeDistance = 0.45 / Math.max(0.1, this.getEffectiveZoom());
    if (distance < mergeDistance) {
      if ((point.pressure ?? 0) > (previous.pressure ?? 0)) {
        previous.pressure = point.pressure;
      }
      return;
    }
    const rawPressure = point.pressure ?? previous.pressure ?? 0.5;
    const smoothedPressure =
      (previous.pressure ?? rawPressure) + (rawPressure - (previous.pressure ?? rawPressure)) * 0.38;
    const maximumPressureChange = Math.max(0.025, (distance / Math.max(stroke.width, 0.5)) * 0.28);
    stroke.points.push({
      pressure: clamp(
        smoothedPressure,
        (previous.pressure ?? smoothedPressure) - maximumPressureChange,
        (previous.pressure ?? smoothedPressure) + maximumPressureChange
      ),
      tiltX: previous.tiltX === undefined
        ? point.tiltX
        : previous.tiltX + ((point.tiltX ?? previous.tiltX) - previous.tiltX) * 0.34,
      tiltY: previous.tiltY === undefined
        ? point.tiltY
        : previous.tiltY + ((point.tiltY ?? previous.tiltY) - previous.tiltY) * 0.34,
      x: point.x,
      y: point.y
    });
  }

  private scheduleLiveStroke(): void {
    if (this.liveStrokeFrame !== null) {
      return;
    }
    this.liveStrokeFrame = window.requestAnimationFrame(() => {
      this.liveStrokeFrame = null;
      const stroke = this.currentStroke;
      const path = this.liveStrokePath;
      if (!stroke || !path) {
        return;
      }
      path.setAttribute("d", strokeOutlineToSvgPath(getStrokeOutline(stroke, LOGICAL_PAGE_WIDTH)));
      path.setAttribute("fill", stroke.color);
      path.setAttribute("fill-opacity", String(stroke.opacity));
    });
  }

  private clearLiveStroke(): void {
    if (this.liveStrokeFrame !== null) {
      window.cancelAnimationFrame(this.liveStrokeFrame);
      this.liveStrokeFrame = null;
    }
    this.liveStrokePath?.removeAttribute("d");
  }

  private appendFinalPoint(stroke: InkStroke, point: InkPoint): void {
    const previous = stroke.points.at(-1);
    if (!previous) {
      stroke.points.push(point);
      return;
    }
    const width = LOGICAL_PAGE_WIDTH;
    if (Math.hypot((point.x - previous.x) * width, point.y - previous.y) >= 0.2) {
      stroke.points.push({
        ...point,
        pressure: point.pressure ?? previous.pressure
      });
    }
  }

  private eraseAt(point: InkPoint): void {
    const width = LOGICAL_PAGE_WIDTH;
    const x = point.x * width;
    const before = this.strokes.length;
    this.strokes = this.strokes.filter((stroke) => !strokeHitTest(stroke, x, point.y, width, 14));
    if (this.strokes.length !== before) {
      this.scheduleSave();
      this.redraw();
    }
  }

  private undo(): void {
    if (this.strokes.pop()) {
      this.scheduleSave();
      this.redraw();
    }
  }

  private clearHandwriting(): void {
    if (this.strokes.length === 0) {
      return;
    }
    const now = Date.now();
    if (now > this.clearConfirmUntil) {
      this.clearConfirmUntil = now + 2200;
      new Notice("Tap clear again to remove all handwriting.", 2000);
      return;
    }
    this.clearConfirmUntil = 0;
    this.strokes = [];
    this.currentStroke = null;
    this.scheduleSave();
    this.redraw();
  }

  private setZoom(value: number): void {
    this.zoom = clamp(value, 0.5, 3);
    this.applyZoom();
  }

  private setZoomAround(value: number, focalPoint: { x: number; y: number }): void {
    const stage = this.stageEl;
    const scroll = this.scrollEl;
    if (!stage || !scroll) {
      this.setZoom(value);
      return;
    }
    const oldScale = this.getEffectiveZoom();
    const oldRect = stage.getBoundingClientRect();
    const logicalX = (focalPoint.x - oldRect.left) / Math.max(0.1, oldScale);
    const logicalY = (focalPoint.y - oldRect.top) / Math.max(0.1, oldScale);
    this.setZoom(value);
    const newScale = this.getEffectiveZoom();
    const newRect = stage.getBoundingClientRect();
    scroll.scrollLeft += newRect.left + logicalX * newScale - focalPoint.x;
    scroll.scrollTop += newRect.top + logicalY * newScale - focalPoint.y;
  }

  private getEffectiveZoom(): number {
    return this.fitZoom * this.zoom;
  }

  private applyZoom(): void {
    const scale = this.getEffectiveZoom();
    if (this.stageEl) {
      this.stageEl.style.setProperty("--stylus-pdf-scale", String(scale));
    }
    if (this.surfaceEl) {
      this.surfaceEl.style.setProperty("--stylus-pdf-surface-width", `${LOGICAL_PAGE_WIDTH * scale}px`);
      this.surfaceEl.style.setProperty("--stylus-pdf-surface-height", `${this.stageHeight * scale}px`);
    }
  }

  private async returnToMarkdown(): Promise<void> {
    const file = this.getMarkdownFile();
    if (!file) {
      return;
    }
    this.flushSave();
    await this.leaf.openFile(file);
  }

  private safeResizeCanvas(): void {
    try {
      this.resizeCanvas();
    } catch (error) {
      console.error("Could not resize Markdown handwriting canvas.", error);
    }
  }

  private resizeCanvas(): void {
    const stage = this.stageEl;
    const scroll = this.scrollEl;
    if (!stage || !scroll) {
      return;
    }
    this.fitZoom = Math.min(1, Math.max(0.1, scroll.clientWidth / LOGICAL_PAGE_WIDTH));
    this.applyZoom();
    const annotationHeight = this.strokes.reduce(
      (maximum, stroke) =>
        stroke.points.reduce(
          (strokeMaximum, point) => Math.max(strokeMaximum, point.y + stroke.width + 96),
          maximum
        ),
      0
    );
    const height = Math.max(MIN_LOGICAL_PAGE_HEIGHT, this.markdownEl?.scrollHeight ?? 0, annotationHeight);
    this.stageHeight = height;
    stage.style.setProperty("--stylus-pdf-stage-height", `${height}px`);
    this.applyZoom();
    if (this.liveStrokeSvg) {
      this.liveStrokeSvg.setAttribute("height", String(height));
      this.liveStrokeSvg.setAttribute("viewBox", `0 0 ${LOGICAL_PAGE_WIDTH} ${height}`);
    }
    const tileCount = Math.max(1, Math.ceil(height / CANVAS_TILE_HEIGHT));
    const lastTileHeight = height - (tileCount - 1) * CANVAS_TILE_HEIGHT;
    const requiresRebuild =
      this.canvasTiles.length !== tileCount ||
      Math.abs((this.canvasTiles.at(-1)?.height ?? 0) - lastTileHeight) > 1;
    if (requiresRebuild) {
      for (const tile of this.canvasTiles) {
        tile.canvas.remove();
      }
      this.canvasTiles = [];
      const scale = Math.min(window.devicePixelRatio || 1, 2);
      for (let index = 0; index < tileCount; index += 1) {
        const top = index * CANVAS_TILE_HEIGHT;
        const tileHeight = index === tileCount - 1 ? lastTileHeight : CANVAS_TILE_HEIGHT;
        const canvas = stage.createEl("canvas", {
          cls: "stylus-pdf-ink-canvas",
          attr: { "aria-hidden": "true" }
        });
        canvas.style.setProperty("--stylus-pdf-canvas-width", `${LOGICAL_PAGE_WIDTH}px`);
        canvas.style.setProperty("--stylus-pdf-canvas-height", `${tileHeight}px`);
        canvas.style.setProperty("--stylus-pdf-canvas-top", `${top}px`);
        canvas.width = Math.max(1, Math.round(LOGICAL_PAGE_WIDTH * scale));
        canvas.height = Math.max(1, Math.round(tileHeight * scale));
        this.canvasTiles.push({ canvas, height: tileHeight, top });
      }
    }
    this.redraw();
  }

  private redraw(): void {
    if (this.redrawFrame !== null) {
      return;
    }
    this.redrawFrame = window.requestAnimationFrame(() => {
      this.redrawFrame = null;
      const scale = Math.min(window.devicePixelRatio || 1, 2);
      for (const tile of this.canvasTiles) {
        const context = tile.canvas.getContext("2d");
        if (!context) {
          continue;
        }
        context.setTransform(scale, 0, 0, scale, 0, -tile.top * scale);
        context.clearRect(0, tile.top, LOGICAL_PAGE_WIDTH, tile.height);
        context.save();
        context.beginPath();
        context.rect(0, tile.top, LOGICAL_PAGE_WIDTH, tile.height);
        context.clip();
        for (const stroke of this.strokes) {
          if (strokeIntersectsRange(stroke, tile.top, tile.top + tile.height)) {
            drawStroke(context, stroke, LOGICAL_PAGE_WIDTH);
          }
        }
        context.restore();
      }
    });
  }

  private scheduleSave(): void {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
    }
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.plugin.saveAnnotations(this.filePath, this.strokes);
    }, SAVE_DELAY_MS);
  }

  private flushSave(): void {
    if (!this.filePath) {
      return;
    }
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    void this.plugin.saveAnnotations(this.filePath, this.strokes);
  }

  private showViewError(error: unknown): void {
    this.contentEl.empty();
    this.contentEl.addClass("stylus-pdf-markdown-annotation-view");
    const panel = this.contentEl.createDiv({ cls: "stylus-pdf-view-error" });
    panel.createEl("h3", { text: "Handwriting view could not start" });
    panel.createEl("p", {
      text: "Disable and enable the plugin once. If this message remains, report the diagnostic text below."
    });
    panel.createEl("pre", {
      text: error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    });
  }
}

function drawStroke(context: CanvasRenderingContext2D, stroke: InkStroke, width: number): void {
  const outline = getStrokeOutline(stroke, width);
  if (outline.length < 3) {
    return;
  }
  context.save();
  context.fillStyle = stroke.color;
  context.globalAlpha = stroke.opacity;
  context.beginPath();
  context.moveTo(outline[0][0], outline[0][1]);
  for (let index = 1; index < outline.length - 1; index += 1) {
    const point = outline[index];
    const next = outline[index + 1];
    context.quadraticCurveTo(
      point[0],
      point[1],
      (point[0] + next[0]) / 2,
      (point[1] + next[1]) / 2
    );
  }
  context.closePath();
  context.fill();
  context.restore();
}

function getStrokeOutline(stroke: InkStroke, width: number): number[][] {
  if (stroke.points.length === 0) {
    return [];
  }
  return getStroke(
    stroke.points.map((point) => ({
      pressure: point.pressure ?? 0.5,
      x: point.x * width,
      y: point.y
    })),
    {
      end: { cap: true, taper: 0 },
      last: true,
      simulatePressure: false,
      size: stroke.width,
      smoothing: stroke.tool === "highlighter" ? 0.62 : 0.58,
      start: { cap: true, taper: 0 },
      streamline: stroke.tool === "highlighter" ? 0.28 : 0.18,
      thinning: stroke.tool === "highlighter" ? 0 : 0.58
    }
  );
}

function strokeHitTest(
  stroke: InkStroke,
  x: number,
  y: number,
  width: number,
  radius: number
): boolean {
  for (let index = 1; index < stroke.points.length; index += 1) {
    const start = stroke.points[index - 1];
    const end = stroke.points[index];
    if (pointToSegmentDistance(x, y, start.x * width, start.y, end.x * width, end.y) <= radius) {
      return true;
    }
  }
  return false;
}

function strokeIntersectsRange(stroke: InkStroke, top: number, bottom: number): boolean {
  for (const point of stroke.points) {
    if (point.y >= top - stroke.width && point.y <= bottom + stroke.width) {
      return true;
    }
  }
  return false;
}

function normalizePluginData(value: unknown): PluginData {
  if (!value || typeof value !== "object") {
    return {
      ...DEFAULT_DATA,
      annotations: {},
      preferences: clonePreferences(DEFAULT_PREFERENCES)
    };
  }
  const record = value as Partial<PluginData>;
  const annotations: Record<string, InkStroke[]> = {};
  if (record.annotations && typeof record.annotations === "object") {
    for (const [path, strokes] of Object.entries(record.annotations)) {
      if (!Array.isArray(strokes)) {
        continue;
      }
      annotations[path] = strokes.filter(isInkStroke).map(normalizeStroke);
    }
  }
  return {
    annotations,
    preferences: normalizePreferences(record.preferences),
    version: DATA_VERSION
  };
}

function isInkStroke(value: unknown): value is InkStroke {
  if (!value || typeof value !== "object") {
    return false;
  }
  const stroke = value as Partial<InkStroke>;
  return (
    typeof stroke.id === "string" &&
    typeof stroke.color === "string" &&
    typeof stroke.width === "number" &&
    Array.isArray(stroke.points) &&
    stroke.points.every(
      (point) =>
        point &&
        typeof point === "object" &&
        typeof (point as Partial<InkPoint>).x === "number" &&
        typeof (point as Partial<InkPoint>).y === "number"
    )
  );
}

function normalizeStroke(stroke: InkStroke): InkStroke {
  const normalized: InkStroke = {
    ...cloneStroke(stroke),
    opacity: typeof stroke.opacity === "number" ? clamp(stroke.opacity, 0.05, 1) : 1,
    tool: stroke.tool === "highlighter" ? "highlighter" : "pen"
  };
  if (normalized.page !== undefined && !(Number.isInteger(normalized.page) && normalized.page >= 0)) {
    delete normalized.page;
  }
  if (
    normalized.pageWidth !== undefined &&
    !(typeof normalized.pageWidth === "number" && Number.isFinite(normalized.pageWidth) && normalized.pageWidth > 0)
  ) {
    delete normalized.pageWidth;
  }
  return normalized;
}

/**
 * Same JSON as before, but one stroke per line instead of one property per line.
 * PDF annotation easily produces tens of thousands of points, and the fully indented
 * form made the synced file several times larger than necessary.
 */
function serializePluginData(data: PluginData): string {
  const files = Object.entries(data.annotations).map(([path, strokes]) => {
    if (strokes.length === 0) {
      return `    ${JSON.stringify(path)}: []`;
    }
    const lines = strokes.map((stroke) => `      ${JSON.stringify(stroke)}`);
    return `    ${JSON.stringify(path)}: [\n${lines.join(",\n")}\n    ]`;
  });
  const annotations = files.length === 0 ? "{}" : `{\n${files.join(",\n")}\n  }`;
  return [
    "{",
    `  "annotations": ${annotations},`,
    `  "preferences": ${JSON.stringify(data.preferences)},`,
    `  "version": ${JSON.stringify(data.version)}`,
    "}",
    ""
  ].join("\n");
}

function clonePreferences(preferences: ToolPreferences): ToolPreferences {
  return {
    pen: { ...preferences.pen },
    highlighter: { ...preferences.highlighter }
  };
}

function normalizePreferences(value: unknown): ToolPreferences {
  if (!value || typeof value !== "object") {
    return clonePreferences(DEFAULT_PREFERENCES);
  }
  const record = value as Partial<ToolPreferences>;
  return {
    pen: normalizeToolStyle(record.pen, DEFAULT_PREFERENCES.pen),
    highlighter: normalizeToolStyle(record.highlighter, DEFAULT_PREFERENCES.highlighter)
  };
}

function normalizeToolStyle(value: unknown, fallback: ToolStyle): ToolStyle {
  if (!value || typeof value !== "object") {
    return { ...fallback };
  }
  const style = value as Partial<ToolStyle>;
  return {
    color: typeof style.color === "string" ? style.color : fallback.color,
    opacity: typeof style.opacity === "number" ? clamp(style.opacity, 0.05, 1) : fallback.opacity,
    width: typeof style.width === "number" ? clamp(style.width, 1, 40) : fallback.width
  };
}


