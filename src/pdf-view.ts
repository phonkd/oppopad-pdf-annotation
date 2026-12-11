import { ItemView, Notice, Platform, Scope, TFile, loadPdfJs, setIcon } from "obsidian";
import type { ViewStateResult, WorkspaceLeaf } from "obsidian";
import { getStroke } from "perfect-freehand";
import {
  clamp,
  makeStrokeId,
  pointToSegmentDistance,
  strokeOutlineToSvgPath,
  touchMapCenter,
  touchMapDistance
} from "./ink";
import type { AnnotationStore, DrawingTool, InkPoint, InkStroke, InkTool, ToolPreferences, ToolStyle } from "./ink";

export const PDF_VIEW_TYPE = "stylus-pdf-pdf-annotation";

/** Logical width of the widest page. Stroke widths are measured in these units. */
const STAGE_WIDTH = 1180;
const PAGE_GAP = 20;
const STAGE_PADDING = 20;
const SAVE_DELAY_MS = 450;
const RENDER_DELAY_MS = 90;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
/** Gap in CSS pixels kept on both sides when pages are fitted to the pane width. */
const FIT_MARGIN_PX = 8;
/** Pages next to the visible ones that are rendered ahead of time. */
const PRERENDER_PAGES = 1;
/** Rendered pages further away than this from the viewport give their memory back. */
const KEEP_RENDERED_PAGES = 2;
/** Pixel budget of one whole-page canvas. Zooming further uses a separate canvas for the visible area. */
const MAX_BASE_PIXELS = Platform.isMobile ? 5_000_000 : 12_000_000;
/** Pixel budget of the canvas that renders the visible area of a zoomed-in page. */
const MAX_DETAIL_PIXELS = Platform.isMobile ? 8_000_000 : 16_000_000;
const ERASER_RADIUS_CSS_PX = 12;
/** Finger touches that start this soon after the pen lifts are treated as palm contact. */
const PALM_GUARD_MS = 180;

// The subset of pdf.js that this view uses. Obsidian ships pdf.js and exposes it via loadPdfJs().
interface PdfJsLib {
  GlobalWorkerOptions?: { workerSrc?: unknown };
  getDocument(source: Record<string, unknown>): PdfLoadingTask;
}

interface PdfLoadingTask {
  promise: Promise<PdfDocumentProxy>;
  destroy(): unknown;
}

interface PdfDocumentProxy {
  numPages: number;
  destroy(): unknown;
  getPage(pageNumber: number): Promise<PdfPageProxy>;
}

interface PdfViewport {
  height: number;
  width: number;
}

interface PdfPageProxy {
  cleanup(): unknown;
  getViewport(params: { offsetX?: number; offsetY?: number; scale: number }): PdfViewport;
  render(params: Record<string, unknown>): PdfRenderTask;
}

interface PdfRenderTask {
  promise: Promise<unknown>;
  cancel(): void;
}

interface DetailRegion {
  height: number;
  resolution: number;
  wanted: number;
  width: number;
  x: number;
  y: number;
}

interface PdfPageState {
  baseCanvas: HTMLCanvasElement | null;
  baseResolution: number;
  baseTask: PdfRenderTask | null;
  detail: DetailRegion | null;
  detailCanvas: HTMLCanvasElement | null;
  detailTask: PdfRenderTask | null;
  el: HTMLElement;
  failed: boolean;
  height: number;
  highlighterLayer: SVGSVGElement;
  index: number;
  inkRendered: boolean;
  left: number;
  penLayer: SVGSVGElement;
  pointWidth: number;
  proxy: PdfPageProxy;
  strokePaths: Map<string, SVGPathElement>;
  top: number;
  width: number;
}

interface StageMetrics {
  left: number;
  scale: number;
  top: number;
}

interface VisibleRect {
  bottom: number;
  left: number;
  right: number;
  scale: number;
  top: number;
}

interface PointerSample {
  clientX: number;
  clientY: number;
  pressure: number;
}

/**
 * Handwriting view for PDFs.
 *
 * Obsidian's own PDF viewer scrolls natively and owns its gestures, which is what broke the
 * overlay approach of OPPO Pad Markdown Annotation 1.7.x on Android. This view renders the
 * pages itself with Obsidian's bundled pdf.js and reuses the input model of the Markdown
 * handwriting view: the stylus writes, one finger scrolls, two fingers pan and zoom.
 */
export class PdfAnnotationView extends ItemView {
  private clearConfirmPage = -1;
  private clearConfirmUntil = 0;
  private closed = false;
  private colorInput: HTMLInputElement | null = null;
  private currentPage: PdfPageState | null = null;
  private currentStroke: InkStroke | null = null;
  private filePath = "";
  private fitZoom = 1;
  private indicatorFrame: number | null = null;
  private lastEraserPoint: { page: PdfPageState; point: InkPoint } | null = null;
  private lastKnownPage: number | null = null;
  private lastPenActivityAt = 0;
  private lastPenUpAt = 0;
  private lastStylusToggleAt = 0;
  private liveFrame: number | null = null;
  private livePath: SVGPathElement | null = null;
  private loadGeneration = 0;
  private loadingTask: PdfLoadingTask | null = null;
  private messageEl: HTMLElement | null = null;
  private opacityInput: HTMLInputElement | null = null;
  private opacityValueEl: HTMLElement | null = null;
  private pageIndicatorEl: HTMLElement | null = null;
  private pages: PdfPageState[] = [];
  private pdfDocument: PdfDocumentProxy | null = null;
  private penDown = false;
  private pendingPage: number | null = null;
  private predictedPoints: InkPoint[] = [];
  private preferences: ToolPreferences;
  private renderAgain = false;
  private renderBusy = false;
  private renderDeferred = false;
  private renderTimer: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private saveTimer: number | null = null;
  private scrollEl: HTMLElement | null = null;
  private sidebarCloseFrame: number | null = null;
  private stageEl: HTMLElement | null = null;
  private stageHeight = 1;
  private strokes: InkStroke[] = [];
  private stylusButtonPressed = false;
  private surfaceEl: HTMLElement | null = null;
  private tool: InkTool = "pen";
  private toolbarEl: HTMLElement | null = null;
  private touchInertiaFrame: number | null = null;
  private touchLastAt = 0;
  private touchVelocity = { x: 0, y: 0 };
  private trackedTouches = new Map<number, { x: number; y: number }>();
  private unitsPerPoint = 1;
  private widthInput: HTMLInputElement | null = null;
  private widthValueEl: HTMLElement | null = null;
  private zoom = 1;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly store: AnnotationStore
  ) {
    super(leaf);
    // Behave like Obsidian's own file views: opening another file from the file explorer reuses this tab.
    this.navigation = true;
    this.preferences = store.getPreferences();
    this.scope = new Scope(this.app.scope);
    this.scope.register(["Mod"], "z", () => {
      this.undo();
      return false;
    });
  }

  getViewType(): string {
    return PDF_VIEW_TYPE;
  }

  getDisplayText(): string {
    const file = this.getPdfFile();
    return file ? `${file.basename} — Handwriting` : "PDF handwriting";
  }

  getIcon(): string {
    return "pen-line";
  }

  getFilePath(): string {
    return this.filePath;
  }

  getState(): Record<string, unknown> {
    const state: Record<string, unknown> = { file: this.filePath };
    const page = this.getCurrentPageNumber() ?? this.lastKnownPage;
    if (page !== null) {
      state.page = page;
    }
    return state;
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    const record = state && typeof state === "object" ? (state as Record<string, unknown>) : {};
    const filePath = typeof record.file === "string" ? record.file : "";
    const page =
      typeof record.page === "number" && Number.isFinite(record.page) && record.page >= 1
        ? Math.round(record.page)
        : null;

    if (filePath === this.filePath && (this.pages.length > 0 || this.loadingTask !== null)) {
      if (page !== null) {
        this.scrollToPage(page);
      }
      return;
    }

    this.flushSave();
    this.filePath = filePath;
    this.strokes = filePath ? this.store.getAnnotations(filePath) : [];
    this.pendingPage = page;
    this.lastKnownPage = page;
    refreshViewTitle(this);
    await this.loadDocument();
  }

  /** Reloads strokes from the plugin store unless this view holds unsaved edits. */
  reloadAnnotations(): void {
    if (!this.filePath) {
      return;
    }
    if (this.saveTimer !== null) {
      this.flushSave();
      return;
    }
    this.strokes = this.store.getAnnotations(this.filePath);
    this.rebuildInk();
  }

  scrollToPage(pageNumber: number): void {
    const scroll = this.scrollEl;
    const metrics = this.getStageMetrics();
    if (this.pages.length === 0 || !scroll || !metrics || scroll.clientHeight <= 0) {
      this.pendingPage = pageNumber;
      return;
    }
    const page = this.pages[clamp(Math.round(pageNumber), 1, this.pages.length) - 1];
    const scrollRect = scroll.getBoundingClientRect();
    scroll.scrollTop += metrics.top + (page.top - PAGE_GAP / 2) * metrics.scale - scrollRect.top;
    this.lastKnownPage = page.index + 1;
    this.scheduleRender(0);
    this.scheduleIndicatorUpdate();
  }

  protected async onOpen(): Promise<void> {
    this.closed = false;
    try {
      const content = this.contentEl;
      content.empty();
      content.addClass("stylus-pdf-pdf-annotation-view");
      // Obsidian mobile skips its sidebar / pull-down swipe detection for marked elements.
      content.dataset.ignoreSwipe = "true";

      this.toolbarEl = content.createDiv({ cls: "stylus-pdf-annotation-toolbar" });
      this.createToolbarButton("pen-line", "Pen", () => this.setTool("pen"), "pen");
      this.createToolbarButton("highlighter", "Highlighter", () => this.setTool("highlighter"), "highlighter");
      this.createToolbarButton("eraser", "Eraser", () => this.setTool("eraser"), "eraser");
      this.createToolControls();
      this.createToolbarButton("undo-2", "Undo last stroke", () => this.undo());
      this.createToolbarButton("trash-2", "Clear handwriting on this page", () => this.clearCurrentPage());
      this.createToolbarButton("minus", "Zoom out", () => this.zoomAroundViewportCenter(this.zoom / 1.25));
      this.createToolbarButton("plus", "Zoom in", () => this.zoomAroundViewportCenter(this.zoom * 1.25));
      this.pageIndicatorEl = this.toolbarEl.createSpan({ cls: "stylus-pdf-pdf-page-indicator" });
      this.createToolbarButton("file-text", "Return to PDF", () => void this.returnToPdf());

      // touch-action comes from the stylesheet; data-ignore-swipe above keeps Obsidian's swipes out.
      this.scrollEl = content.createDiv({ cls: "stylus-pdf-annotation-scroll stylus-pdf-pdf-scroll" });
      this.surfaceEl = this.scrollEl.createDiv({ cls: "stylus-pdf-annotation-surface" });
      this.stageEl = this.surfaceEl.createDiv({ cls: "stylus-pdf-annotation-stage stylus-pdf-pdf-stage" });
      this.stageEl.style.setProperty("--stylus-pdf-page-width", `${STAGE_WIDTH}px`);
      this.messageEl = content.createDiv({ cls: "stylus-pdf-pdf-message" });
      this.messageEl.hide();

      const input = this.scrollEl;
      this.registerDomEvent(input, "pointerdown", (event) => this.onPointerDown(event), { capture: true });
      this.registerDomEvent(input, "pointermove", (event) => this.onPointerMove(event), { capture: true });
      this.registerDomEvent(input, "pointerup", (event) => this.onPointerUp(event), { capture: true });
      this.registerDomEvent(input, "pointercancel", (event) => this.onPointerCancel(event), { capture: true });
      this.registerDomEvent(input, "contextmenu", (event) => {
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
      const suppressWorkspaceTouchGesture = (event: TouchEvent): void => {
        event.preventDefault();
        event.stopImmediatePropagation();
      };
      for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"] as const) {
        this.registerDomEvent(input, type, suppressWorkspaceTouchGesture, { capture: true, passive: false });
      }
      this.registerDomEvent(input, "scroll", () => {
        this.scheduleRender();
        this.scheduleIndicatorUpdate();
      }, { passive: true });
      this.registerDomEvent(input, "wheel", (event) => this.onWheel(event), { passive: false });

      if (typeof ResizeObserver !== "undefined") {
        this.resizeObserver = new ResizeObserver(() => this.handleResize());
        this.resizeObserver.observe(this.scrollEl);
        this.register(() => this.resizeObserver?.disconnect());
      }
      this.registerDomEvent(window, "resize", () => this.handleResize());

      this.registerEvent(
        this.app.vault.on("modify", (file) => {
          if (file instanceof TFile && file.path === this.filePath) {
            this.pendingPage = this.getCurrentPageNumber() ?? this.lastKnownPage;
            void this.loadDocument();
          }
        })
      );
      this.registerEvent(
        this.app.vault.on("rename", (file, oldPath) => {
          if (file instanceof TFile && oldPath === this.filePath) {
            this.filePath = file.path;
            refreshViewTitle(this);
          }
        })
      );
      this.registerEvent(
        this.app.vault.on("delete", (file) => {
          if (file.path === this.filePath) {
            this.flushSave();
            this.destroyDocument();
            this.showMessage("This PDF was deleted.");
          }
        })
      );

      this.updateToolbarState();
      if (this.filePath && this.pages.length === 0 && this.loadingTask === null) {
        await this.loadDocument();
      }
    } catch (error) {
      console.error("Could not initialize PDF handwriting view.", error);
      this.showViewError(error);
    }
  }

  protected async onClose(): Promise<void> {
    this.closed = true;
    this.flushSave();
    for (const frame of [this.indicatorFrame, this.liveFrame, this.sidebarCloseFrame]) {
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
      }
    }
    this.indicatorFrame = null;
    this.liveFrame = null;
    this.sidebarCloseFrame = null;
    if (this.renderTimer !== null) {
      window.clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    this.stopTouchInertia();
    this.destroyDocument();
  }

  // ---------------------------------------------------------------------------
  // Document loading and layout

  private getPdfFile(): TFile | null {
    const file = this.app.vault.getAbstractFileByPath(this.filePath);
    return file instanceof TFile && file.extension === "pdf" ? file : null;
  }

  private async loadDocument(): Promise<void> {
    const generation = ++this.loadGeneration;
    this.destroyDocument();
    if (!this.stageEl) {
      return;
    }
    const file = this.getPdfFile();
    if (!file) {
      this.showMessage(this.filePath ? "PDF file not found." : "No PDF selected.");
      return;
    }
    this.showMessage("Loading PDF…");

    let task: PdfLoadingTask | null = null;
    try {
      const pdfjs = (await loadPdfJs()) as PdfJsLib;
      const data = await this.app.vault.readBinary(file);
      if (generation !== this.loadGeneration || this.closed) {
        return;
      }
      const assets = getPdfAssetBase(pdfjs);
      task = pdfjs.getDocument({
        cMapPacked: true,
        cMapUrl: `${assets}cmaps/`,
        data: new Uint8Array(data),
        iccUrl: `${assets}iccs/`,
        isEvalSupported: false,
        standardFontDataUrl: `${assets}standard_fonts/`,
        wasmUrl: `${assets}wasm/`
      });
      this.loadingTask = task;
      const pdf = await task.promise;
      if (generation !== this.loadGeneration || this.closed) {
        destroyQuietly(pdf);
        return;
      }
      this.pdfDocument = pdf;

      const proxies: PdfPageProxy[] = [];
      for (let first = 1; first <= pdf.numPages; first += 16) {
        const batch: Promise<PdfPageProxy>[] = [];
        for (let pageNumber = first; pageNumber <= Math.min(pdf.numPages, first + 15); pageNumber += 1) {
          batch.push(pdf.getPage(pageNumber));
        }
        proxies.push(...(await Promise.all(batch)));
        if (generation !== this.loadGeneration || this.closed) {
          return;
        }
        if (pdf.numPages > 48) {
          this.showMessage(`Loading pages… ${proxies.length}/${pdf.numPages}`);
        }
      }

      this.buildPages(proxies);
      this.hideMessage();
      this.handleResize();
      this.scheduleRender(0);
      this.scheduleIndicatorUpdate();
    } catch (error) {
      if (generation !== this.loadGeneration || this.closed) {
        return;
      }
      console.error("Could not open PDF in handwriting view.", error);
      this.showMessage(
        error instanceof Error && error.name === "PasswordException"
          ? "Password-protected PDFs cannot be opened in the handwriting view."
          : `Could not open this PDF. ${describeError(error)}`
      );
    } finally {
      if (this.loadingTask === task) {
        this.loadingTask = null;
      }
    }
  }

  private destroyDocument(): void {
    this.cancelLivePath();
    this.currentStroke = null;
    this.currentPage = null;
    this.penDown = false;
    this.renderDeferred = false;
    this.lastEraserPoint = null;
    for (const page of this.pages) {
      this.releasePage(page);
    }
    this.pages = [];
    this.stageEl?.empty();
    if (this.loadingTask) {
      destroyQuietly(this.loadingTask);
      this.loadingTask = null;
    }
    if (this.pdfDocument) {
      destroyQuietly(this.pdfDocument);
      this.pdfDocument = null;
    }
  }

  private buildPages(proxies: PdfPageProxy[]): void {
    const stage = this.stageEl;
    if (!stage) {
      return;
    }
    stage.empty();
    const sizes = proxies.map((proxy) => proxy.getViewport({ scale: 1 }));
    const widestPage = Math.max(1, ...sizes.map((size) => size.width));
    this.unitsPerPoint = STAGE_WIDTH / widestPage;

    let top = STAGE_PADDING;
    this.pages = proxies.map((proxy, index) => {
      const width = sizes[index].width * this.unitsPerPoint;
      const height = sizes[index].height * this.unitsPerPoint;
      const left = (STAGE_WIDTH - width) / 2;
      const el = stage.createDiv({ cls: "stylus-pdf-pdf-page" });
      el.style.setProperty("--stylus-pdf-pdf-page-left", `${left}px`);
      el.style.setProperty("--stylus-pdf-pdf-page-top", `${top}px`);
      el.style.setProperty("--stylus-pdf-pdf-page-width", `${width}px`);
      el.style.setProperty("--stylus-pdf-pdf-page-height", `${height}px`);
      el.createSpan({ cls: "stylus-pdf-pdf-page-label", text: String(index + 1) });
      const highlighterLayer = createInkLayer(el, width, height, "stylus-pdf-pdf-ink-highlighter");
      const penLayer = createInkLayer(el, width, height, "stylus-pdf-pdf-ink-pen");
      const page: PdfPageState = {
        baseCanvas: null,
        baseResolution: 0,
        baseTask: null,
        detail: null,
        detailCanvas: null,
        detailTask: null,
        el,
        failed: false,
        height,
        highlighterLayer,
        index,
        inkRendered: false,
        left,
        penLayer,
        pointWidth: sizes[index].width,
        proxy,
        strokePaths: new Map(),
        top,
        width
      };
      top += height + PAGE_GAP;
      return page;
    });
    this.stageHeight = Math.max(1, top - PAGE_GAP + STAGE_PADDING);
    stage.style.setProperty("--stylus-pdf-stage-height", `${this.stageHeight}px`);
    this.applyZoom();
  }

  private handleResize(): void {
    const scroll = this.scrollEl;
    if (!scroll || this.pages.length === 0 || scroll.clientWidth <= 0 || scroll.clientHeight <= 0) {
      return;
    }
    const anchor = this.getVisibleRect();
    const fitZoom = Math.max(0.1, (scroll.clientWidth - 2 * FIT_MARGIN_PX) / STAGE_WIDTH);
    if (Math.abs(fitZoom - this.fitZoom) > 0.0001) {
      this.fitZoom = fitZoom;
      this.applyZoom();
      if (anchor) {
        this.scrollLogicalPointTo({ x: Math.max(0, anchor.left), y: anchor.top }, scroll.getBoundingClientRect());
      }
    }
    if (this.pendingPage !== null) {
      const page = this.pendingPage;
      this.pendingPage = null;
      this.scrollToPage(page);
    }
    this.scheduleRender(0);
    this.scheduleIndicatorUpdate();
  }

  private getEffectiveZoom(): number {
    return this.fitZoom * this.zoom;
  }

  private applyZoom(): void {
    const scale = this.getEffectiveZoom();
    this.stageEl?.style.setProperty("--stylus-pdf-scale", String(scale));
    this.surfaceEl?.style.setProperty("--stylus-pdf-surface-width", `${STAGE_WIDTH * scale}px`);
    this.surfaceEl?.style.setProperty("--stylus-pdf-surface-height", `${this.stageHeight * scale}px`);
    this.scheduleRender();
    this.scheduleIndicatorUpdate();
  }

  private setZoomAround(value: number, focalPoint: { x: number; y: number }): void {
    const before = this.getStageMetrics();
    const scroll = this.scrollEl;
    this.zoom = clamp(value, MIN_ZOOM, MAX_ZOOM);
    if (!before || !scroll) {
      this.applyZoom();
      return;
    }
    const logical = {
      x: (focalPoint.x - before.left) / before.scale,
      y: (focalPoint.y - before.top) / before.scale
    };
    this.applyZoom();
    const after = this.getStageMetrics();
    if (!after) {
      return;
    }
    scroll.scrollLeft += after.left + logical.x * after.scale - focalPoint.x;
    scroll.scrollTop += after.top + logical.y * after.scale - focalPoint.y;
  }

  private zoomAroundViewportCenter(value: number): void {
    const rect = this.scrollEl?.getBoundingClientRect();
    if (!rect) {
      return;
    }
    this.setZoomAround(value, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  }

  /** Scrolls so that a logical stage point ends up at the top-left of the given viewport rect. */
  private scrollLogicalPointTo(point: { x: number; y: number }, viewport: DOMRect): void {
    const scroll = this.scrollEl;
    const metrics = this.getStageMetrics();
    if (!scroll || !metrics) {
      return;
    }
    scroll.scrollLeft += metrics.left + point.x * metrics.scale - viewport.left;
    scroll.scrollTop += metrics.top + point.y * metrics.scale - viewport.top;
  }

  private onWheel(event: WheelEvent): void {
    if (!event.ctrlKey && !event.metaKey) {
      return;
    }
    // Ctrl + wheel and trackpad pinch on desktop.
    event.preventDefault();
    const pixels = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    this.setZoomAround(this.zoom * Math.exp(-pixels * 0.0025), { x: event.clientX, y: event.clientY });
  }

  private getStageMetrics(): StageMetrics | null {
    const stage = this.stageEl;
    if (!stage) {
      return null;
    }
    const rect = stage.getBoundingClientRect();
    const scale = rect.width / STAGE_WIDTH;
    if (!(scale > 0)) {
      return null;
    }
    return { left: rect.left, scale, top: rect.top };
  }

  /** Visible part of the stage in logical coordinates, or null while the view is hidden. */
  private getVisibleRect(): VisibleRect | null {
    const scroll = this.scrollEl;
    const metrics = this.getStageMetrics();
    if (!scroll || !metrics) {
      return null;
    }
    const rect = scroll.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return null;
    }
    return {
      bottom: (rect.bottom - metrics.top) / metrics.scale,
      left: (rect.left - metrics.left) / metrics.scale,
      right: (rect.right - metrics.left) / metrics.scale,
      scale: metrics.scale,
      top: (rect.top - metrics.top) / metrics.scale
    };
  }

  /** Index of the page at a logical y coordinate; gaps belong to the page above. */
  private pageIndexAtY(y: number): number {
    let low = 0;
    let high = this.pages.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (this.pages[middle].top <= y) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    return low;
  }

  private findPageAt(metrics: StageMetrics, sample: PointerSample): PdfPageState | null {
    if (this.pages.length === 0) {
      return null;
    }
    const x = (sample.clientX - metrics.left) / metrics.scale;
    const y = (sample.clientY - metrics.top) / metrics.scale;
    const tolerance = 4 / metrics.scale;
    const index = this.pageIndexAtY(y + tolerance);
    for (const candidate of [this.pages[index], this.pages[index + 1]]) {
      if (
        candidate &&
        y >= candidate.top - tolerance &&
        y <= candidate.top + candidate.height + tolerance &&
        x >= candidate.left - tolerance &&
        x <= candidate.left + candidate.width + tolerance
      ) {
        return candidate;
      }
    }
    return null;
  }

  private getCurrentPageNumber(): number | null {
    const visible = this.getVisibleRect();
    if (!visible || this.pages.length === 0) {
      return null;
    }
    return this.pageIndexAtY(visible.top + (visible.bottom - visible.top) * 0.35) + 1;
  }

  private scheduleIndicatorUpdate(): void {
    if (this.indicatorFrame !== null) {
      return;
    }
    this.indicatorFrame = window.requestAnimationFrame(() => {
      this.indicatorFrame = null;
      const page = this.getCurrentPageNumber();
      if (page !== null) {
        this.lastKnownPage = page;
      }
      this.pageIndicatorEl?.setText(this.pages.length > 0 ? `${page ?? this.lastKnownPage ?? 1} / ${this.pages.length}` : "");
    });
  }

  // ---------------------------------------------------------------------------
  // Page rendering

  private scheduleRender(delay = RENDER_DELAY_MS): void {
    if (this.closed) {
      return;
    }
    if (this.renderTimer !== null) {
      window.clearTimeout(this.renderTimer);
    }
    this.renderTimer = window.setTimeout(() => {
      this.renderTimer = null;
      void this.updateRendering();
    }, delay);
  }

  /**
   * pdf.js draws on the main thread. While the pen is down, page rendering waits so that it
   * never competes with live ink for frames; it resumes when the pen lifts.
   */
  private shouldPauseRendering(): boolean {
    if (this.penDown) {
      this.renderDeferred = true;
      return true;
    }
    return this.renderAgain || this.closed;
  }

  private resumeDeferredRendering(): void {
    if (this.renderDeferred) {
      this.renderDeferred = false;
      this.scheduleRender();
    }
  }

  private async updateRendering(): Promise<void> {
    if (this.penDown) {
      this.renderDeferred = true;
      return;
    }
    if (this.renderBusy) {
      this.renderAgain = true;
      return;
    }
    this.renderBusy = true;
    try {
      do {
        this.renderAgain = false;
        await this.renderPass();
      } while (this.renderAgain && !this.closed && !this.penDown);
    } catch (error) {
      console.error("Could not render PDF pages.", error);
    } finally {
      this.renderBusy = false;
    }
  }

  private async renderPass(): Promise<void> {
    const visible = this.getVisibleRect();
    if (!visible || this.pages.length === 0) {
      return;
    }
    const first = this.pageIndexAtY(visible.top);
    const last = this.pageIndexAtY(visible.bottom);
    for (const page of this.pages) {
      if (page.index < first - KEEP_RENDERED_PAGES || page.index > last + KEEP_RENDERED_PAGES) {
        this.releasePage(page);
      } else if (page.index < first || page.index > last) {
        // Sharp zoom canvases are only worth their memory while the page is on screen.
        this.removeDetail(page);
      }
    }

    const visiblePages = this.pages.slice(first, last + 1);
    const overlap = (page: PdfPageState): number =>
      Math.min(visible.bottom, page.top + page.height) - Math.max(visible.top, page.top);
    const order = [...visiblePages].sort((a, b) => overlap(b) - overlap(a));
    for (let distance = 1; distance <= PRERENDER_PAGES; distance += 1) {
      const after = this.pages[last + distance];
      const before = this.pages[first - distance];
      if (after) {
        order.push(after);
      }
      if (before) {
        order.push(before);
      }
    }

    for (const page of order) {
      this.ensureInk(page);
    }
    for (const page of order) {
      if (this.shouldPauseRendering()) {
        return;
      }
      await this.renderBase(page, visible.scale);
    }
    for (const page of visiblePages) {
      if (this.shouldPauseRendering()) {
        return;
      }
      await this.renderDetail(page, visible);
    }
  }

  private async renderBase(page: PdfPageState, scale: number): Promise<void> {
    if (page.failed) {
      return;
    }
    const wanted = scale * (window.devicePixelRatio || 1);
    const cap = Math.sqrt(MAX_BASE_PIXELS / Math.max(1, page.width * page.height));
    const resolution = Math.max(0.05, Math.min(wanted, cap));
    if (page.baseCanvas && page.baseResolution >= resolution * 0.9 && page.baseResolution <= resolution * 2.5) {
      return;
    }

    const canvas = createEl("canvas", { cls: "stylus-pdf-pdf-base" });
    canvas.width = Math.max(1, Math.round(page.width * resolution));
    canvas.height = Math.max(1, Math.round(page.height * resolution));
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) {
      return;
    }
    const viewport = page.proxy.getViewport({ scale: canvas.width / page.pointWidth });
    const rendered = await this.runRenderTask(page, "base", canvas, context, viewport);
    if (!rendered) {
      return;
    }
    const previous = page.baseCanvas;
    if (previous) {
      previous.replaceWith(canvas);
      releaseCanvas(previous);
    } else {
      page.el.prepend(canvas);
    }
    page.baseCanvas = canvas;
    page.baseResolution = canvas.width / page.width;
    page.el.addClass("is-rendered");
  }

  /** Renders the visible part of a zoomed-in page at full sharpness on top of the base canvas. */
  private async renderDetail(page: PdfPageState, visible: VisibleRect): Promise<void> {
    if (page.failed || !page.baseCanvas) {
      this.removeDetail(page);
      return;
    }
    const wanted = visible.scale * (window.devicePixelRatio || 1);
    if (wanted <= page.baseResolution * 1.2) {
      this.removeDetail(page);
      return;
    }
    const visibleX0 = clamp(visible.left - page.left, 0, page.width);
    const visibleX1 = clamp(visible.right - page.left, 0, page.width);
    const visibleY0 = clamp(visible.top - page.top, 0, page.height);
    const visibleY1 = clamp(visible.bottom - page.top, 0, page.height);
    if (visibleX1 - visibleX0 < 1 || visibleY1 - visibleY0 < 1) {
      this.removeDetail(page);
      return;
    }
    const current = page.detail;
    if (
      current &&
      Math.abs(current.wanted - wanted) <= wanted * 0.08 &&
      current.x <= visibleX0 + 0.5 &&
      current.y <= visibleY0 + 0.5 &&
      current.x + current.width >= visibleX1 - 0.5 &&
      current.y + current.height >= visibleY1 - 0.5
    ) {
      return;
    }

    // Full sharpness for the visible area comes first. Whatever pixel budget is left becomes a
    // margin around it (up to 30 % per side) so that small pans do not need a new render.
    const visibleArea = Math.max(1, (visibleX1 - visibleX0) * (visibleY1 - visibleY0));
    const resolution = Math.min(wanted, Math.sqrt(MAX_DETAIL_PIXELS / visibleArea));
    if (resolution <= page.baseResolution * 1.1) {
      this.removeDetail(page);
      return;
    }
    const spare = Math.sqrt(MAX_DETAIL_PIXELS / (visibleArea * resolution * resolution));
    const marginRatio = clamp((spare - 1) / 2, 0, 0.3);
    const marginX = (visible.right - visible.left) * marginRatio;
    const marginY = (visible.bottom - visible.top) * marginRatio;
    const x0 = clamp(visibleX0 - marginX, 0, page.width);
    const x1 = clamp(visibleX1 + marginX, 0, page.width);
    const y0 = clamp(visibleY0 - marginY, 0, page.height);
    const y1 = clamp(visibleY1 + marginY, 0, page.height);

    const pixelX0 = Math.floor(x0 * resolution);
    const pixelY0 = Math.floor(y0 * resolution);
    const canvas = createEl("canvas", { cls: "stylus-pdf-pdf-detail" });
    canvas.width = Math.max(1, Math.ceil(x1 * resolution) - pixelX0);
    canvas.height = Math.max(1, Math.ceil(y1 * resolution) - pixelY0);
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) {
      return;
    }
    const viewport = page.proxy.getViewport({
      offsetX: -pixelX0,
      offsetY: -pixelY0,
      scale: (page.width * resolution) / page.pointWidth
    });
    const rendered = await this.runRenderTask(page, "detail", canvas, context, viewport);
    if (!rendered) {
      return;
    }
    const region: DetailRegion = {
      height: canvas.height / resolution,
      resolution,
      wanted,
      width: canvas.width / resolution,
      x: pixelX0 / resolution,
      y: pixelY0 / resolution
    };
    canvas.style.setProperty("--stylus-pdf-pdf-detail-left", `${region.x}px`);
    canvas.style.setProperty("--stylus-pdf-pdf-detail-top", `${region.y}px`);
    canvas.style.setProperty("--stylus-pdf-pdf-detail-width", `${region.width}px`);
    canvas.style.setProperty("--stylus-pdf-pdf-detail-height", `${region.height}px`);
    const previous = page.detailCanvas;
    if (previous) {
      previous.replaceWith(canvas);
      releaseCanvas(previous);
    } else if (page.baseCanvas) {
      page.baseCanvas.after(canvas);
    } else {
      page.el.prepend(canvas);
    }
    page.detailCanvas = canvas;
    page.detail = region;
  }

  private async runRenderTask(
    page: PdfPageState,
    kind: "base" | "detail",
    canvas: HTMLCanvasElement,
    context: CanvasRenderingContext2D,
    viewport: PdfViewport
  ): Promise<boolean> {
    let task: PdfRenderTask;
    try {
      task = page.proxy.render({ background: "#ffffff", canvas, canvasContext: context, viewport });
    } catch (error) {
      this.markPageFailed(page, error);
      releaseCanvas(canvas);
      return false;
    }
    if (kind === "base") {
      page.baseTask = task;
    } else {
      page.detailTask = task;
    }
    try {
      await task.promise;
    } catch (error) {
      releaseCanvas(canvas);
      if (!isRenderingCancelled(error)) {
        this.markPageFailed(page, error);
      }
      return false;
    } finally {
      if (kind === "base" && page.baseTask === task) {
        page.baseTask = null;
      } else if (kind === "detail" && page.detailTask === task) {
        page.detailTask = null;
      }
    }
    if (this.closed || !page.el.isConnected) {
      releaseCanvas(canvas);
      return false;
    }
    return true;
  }

  private markPageFailed(page: PdfPageState, error: unknown): void {
    console.error(`Could not render PDF page ${page.index + 1}.`, error);
    page.failed = true;
    page.el.addClass("is-failed");
  }

  private removeDetail(page: PdfPageState): void {
    page.detailTask?.cancel();
    page.detailTask = null;
    if (page.detailCanvas) {
      page.detailCanvas.remove();
      releaseCanvas(page.detailCanvas);
      page.detailCanvas = null;
    }
    page.detail = null;
  }

  private releasePage(page: PdfPageState): void {
    page.baseTask?.cancel();
    page.baseTask = null;
    this.removeDetail(page);
    if (page.baseCanvas) {
      page.baseCanvas.remove();
      releaseCanvas(page.baseCanvas);
      page.baseCanvas = null;
      page.baseResolution = 0;
      page.el.removeClass("is-rendered");
      try {
        page.proxy.cleanup();
      } catch (error) {
        console.debug("Could not release PDF page resources.", error);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Ink rendering

  private ensureInk(page: PdfPageState): void {
    if (page.inkRendered) {
      return;
    }
    page.inkRendered = true;
    for (const stroke of this.strokes) {
      if (strokePageIndex(stroke) === page.index) {
        this.addStrokePath(page, stroke);
      }
    }
  }

  private rebuildInk(): void {
    this.cancelLivePath();
    this.currentStroke = null;
    this.currentPage = null;
    for (const page of this.pages) {
      for (const path of page.strokePaths.values()) {
        path.remove();
      }
      page.strokePaths.clear();
      page.inkRendered = false;
    }
    this.scheduleRender(0);
  }

  private addStrokePath(page: PdfPageState, stroke: InkStroke): void {
    const layer = stroke.tool === "highlighter" ? page.highlighterLayer : page.penLayer;
    const path = layer.createSvg("path");
    path.setAttribute("fill", stroke.color);
    path.setAttribute("fill-opacity", String(stroke.opacity));
    path.setAttribute("d", strokeOutlineToSvgPath(getPageStrokeOutline(stroke, page.width, page.height)));
    page.strokePaths.set(stroke.id, path);
  }

  private removeStrokePath(page: PdfPageState, strokeId: string): void {
    const path = page.strokePaths.get(strokeId);
    if (path) {
      path.remove();
      page.strokePaths.delete(strokeId);
    }
  }

  private startLivePath(page: PdfPageState, stroke: InkStroke): void {
    this.cancelLivePath();
    const layer = stroke.tool === "highlighter" ? page.highlighterLayer : page.penLayer;
    const path = layer.createSvg("path");
    path.setAttribute("fill", stroke.color);
    path.setAttribute("fill-opacity", String(stroke.opacity));
    this.livePath = path;
  }

  private scheduleLiveStroke(): void {
    if (this.liveFrame !== null) {
      return;
    }
    this.liveFrame = window.requestAnimationFrame(() => {
      this.liveFrame = null;
      const stroke = this.currentStroke;
      const page = this.currentPage;
      if (!stroke || !page || !this.livePath) {
        return;
      }
      this.livePath.setAttribute(
        "d",
        strokeOutlineToSvgPath(getPageStrokeOutline(stroke, page.width, page.height, this.predictedPoints))
      );
    });
  }

  private commitLivePath(page: PdfPageState, stroke: InkStroke): void {
    if (this.liveFrame !== null) {
      window.cancelAnimationFrame(this.liveFrame);
      this.liveFrame = null;
    }
    const path = this.livePath;
    this.livePath = null;
    if (!path || !path.isConnected) {
      this.addStrokePath(page, stroke);
      return;
    }
    path.setAttribute("d", strokeOutlineToSvgPath(getPageStrokeOutline(stroke, page.width, page.height)));
    page.strokePaths.set(stroke.id, path);
  }

  private cancelLivePath(): void {
    if (this.liveFrame !== null) {
      window.cancelAnimationFrame(this.liveFrame);
      this.liveFrame = null;
    }
    this.livePath?.remove();
    this.livePath = null;
    this.predictedPoints = [];
  }

  // ---------------------------------------------------------------------------
  // Toolbar

  private createToolbarButton(icon: string, label: string, action: () => void, tool?: InkTool): void {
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
    this.currentPage = null;
    this.cancelLivePath();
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
    void this.store.savePreferences(this.preferences);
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
    this.widthValueEl?.setText(style.width.toFixed(1));
    this.opacityValueEl?.setText(`${Math.round(style.opacity * 100)}%`);
  }

  private async returnToPdf(): Promise<void> {
    const file = this.getPdfFile();
    if (!file) {
      return;
    }
    this.flushSave();
    const page = this.getCurrentPageNumber() ?? this.lastKnownPage;
    await this.leaf.openFile(file, page ? { eState: { subpath: `#page=${page}` } } : undefined);
  }

  // ---------------------------------------------------------------------------
  // Input

  private onPointerDown(event: PointerEvent): void {
    if (event.pointerType === "touch") {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.keepSidebarsClosed();
      if (this.penDown || performance.now() - this.lastPenUpAt < PALM_GUARD_MS) {
        // Palm or hand resting on the screen while writing.
        return;
      }
      this.stopTouchInertia();
      this.trackedTouches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      this.touchLastAt = performance.now();
      this.touchVelocity = { x: 0, y: 0 };
      for (const pointerId of this.trackedTouches.keys()) {
        this.capturePointer(pointerId);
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

    // The pen wins over any finger gesture that is still running.
    this.trackedTouches.clear();
    this.stopTouchInertia();

    const metrics = this.getStageMetrics();
    const page = metrics ? this.findPageAt(metrics, event) : null;
    if (!metrics || !page) {
      return;
    }
    this.penDown = true;
    this.capturePointer(event.pointerId);
    const point = this.getPagePoint(metrics, page, event);
    if (this.tool === "eraser") {
      this.lastEraserPoint = { page, point };
      this.eraseAt(page, point, metrics.scale);
      return;
    }

    this.ensureInk(page);
    const drawingTool = this.getDrawingTool();
    const style = this.preferences[drawingTool];
    this.currentPage = page;
    this.currentStroke = {
      color: style.color,
      id: makeStrokeId(),
      opacity: style.opacity,
      page: page.index,
      pageWidth: roundTo(page.width, 3),
      points: [point],
      tool: drawingTool,
      width: style.width
    };
    this.predictedPoints = [];
    this.startLivePath(page, this.currentStroke);
    this.scheduleLiveStroke();
  }

  private onPointerMove(event: PointerEvent): void {
    if (event.pointerType === "touch") {
      if (!this.trackedTouches.has(event.pointerId)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      const before = new Map(this.trackedTouches);
      this.trackedTouches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const scroll = this.scrollEl;
      if (!scroll) {
        return;
      }
      if (this.trackedTouches.size === 1) {
        const previous = before.get(event.pointerId);
        if (previous) {
          const now = performance.now();
          const elapsed = Math.max(4, now - this.touchLastAt);
          const dx = event.clientX - previous.x;
          const dy = event.clientY - previous.y;
          scroll.scrollLeft -= dx;
          scroll.scrollTop -= dy;
          this.touchVelocity.x = this.touchVelocity.x * 0.68 + (dx / elapsed) * 0.32;
          this.touchVelocity.y = this.touchVelocity.y * 0.68 + (dy / elapsed) * 0.32;
          this.touchLastAt = now;
        }
      } else if (this.trackedTouches.size >= 2) {
        this.touchVelocity = { x: 0, y: 0 };
        const beforeDistance = touchMapDistance(before);
        const afterDistance = touchMapDistance(this.trackedTouches);
        const beforeCenter = touchMapCenter(before);
        const afterCenter = touchMapCenter(this.trackedTouches);
        scroll.scrollLeft -= afterCenter.x - beforeCenter.x;
        scroll.scrollTop -= afterCenter.y - beforeCenter.y;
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

    const metrics = this.getStageMetrics();
    if (!metrics) {
      return;
    }

    if (this.tool === "eraser") {
      if (this.penDown && ((event.buttons & 1) !== 0 || event.pressure > 0)) {
        this.eraseAlong(metrics, event);
      }
      return;
    }

    const stroke = this.currentStroke;
    const page = this.currentPage;
    if (!stroke || !page) {
      return;
    }
    const coalesced = typeof event.getCoalescedEvents === "function" ? event.getCoalescedEvents() : [];
    const samples: PointerSample[] = coalesced.length > 0 ? coalesced : [event];
    for (const sample of samples) {
      this.appendInkPoint(stroke, page, this.getPagePoint(metrics, page, sample), metrics.scale);
    }
    const predicted = typeof event.getPredictedEvents === "function" ? event.getPredictedEvents() : [];
    this.predictedPoints = predicted.slice(0, 3).map((sample) => this.getPagePoint(metrics, page, sample));
    this.scheduleLiveStroke();
  }

  private onPointerUp(event: PointerEvent): void {
    if (event.pointerType === "touch") {
      event.preventDefault();
      event.stopImmediatePropagation();
      const wasSingleTouch = this.trackedTouches.size === 1;
      const wasTracked = this.trackedTouches.delete(event.pointerId);
      this.releasePointer(event.pointerId);
      if (!wasTracked) {
        return;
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
    this.releasePointer(event.pointerId);
    this.stylusButtonPressed = false;
    if (this.penDown) {
      this.lastPenUpAt = performance.now();
    }
    this.penDown = false;
    this.lastEraserPoint = null;
    this.resumeDeferredRendering();

    const stroke = this.currentStroke;
    const page = this.currentPage;
    this.currentStroke = null;
    this.currentPage = null;
    this.predictedPoints = [];
    if (!stroke || !page) {
      this.cancelLivePath();
      return;
    }
    const metrics = this.getStageMetrics();
    if (metrics) {
      this.appendFinalPoint(stroke, page, this.getPagePoint(metrics, page, event));
    }
    if (stroke.points.length === 1) {
      const point = stroke.points[0];
      stroke.points.push({ ...point, x: roundTo(point.x + 0.0005, 5) });
    }
    this.strokes.push(stroke);
    this.commitLivePath(page, stroke);
    this.scheduleSave();
  }

  private onPointerCancel(event: PointerEvent): void {
    event.preventDefault();
    event.stopImmediatePropagation();
    this.releasePointer(event.pointerId);
    if (event.pointerType === "touch") {
      this.trackedTouches.delete(event.pointerId);
      this.touchVelocity = { x: 0, y: 0 };
      return;
    }
    if (event.pointerType === "pen") {
      this.currentStroke = null;
      this.currentPage = null;
      this.stylusButtonPressed = false;
      this.penDown = false;
      this.lastEraserPoint = null;
      this.lastPenUpAt = performance.now();
      this.cancelLivePath();
      this.resumeDeferredRendering();
    }
  }

  private capturePointer(pointerId: number): void {
    try {
      this.scrollEl?.setPointerCapture(pointerId);
    } catch {
      // The pointer is already gone.
    }
  }

  private releasePointer(pointerId: number): void {
    const scroll = this.scrollEl;
    if (scroll?.hasPointerCapture(pointerId)) {
      scroll.releasePointerCapture(pointerId);
    }
  }

  private getPagePoint(metrics: StageMetrics, page: PdfPageState, sample: PointerSample): InkPoint {
    const x = ((sample.clientX - metrics.left) / metrics.scale - page.left) / page.width;
    const y = ((sample.clientY - metrics.top) / metrics.scale - page.top) / page.height;
    const point: InkPoint = {
      x: roundTo(clamp(x, -0.05, 1.05), 5),
      y: roundTo(clamp(y, -0.05, 1.05), 5)
    };
    if (sample.pressure > 0.01) {
      point.pressure = roundTo(clamp(sample.pressure * 1.15, 0.12, 1), 3);
    }
    return point;
  }

  private appendInkPoint(stroke: InkStroke, page: PdfPageState, point: InkPoint, scale: number): void {
    const previous = stroke.points[stroke.points.length - 1];
    const distance = Math.hypot((point.x - previous.x) * page.width, (point.y - previous.y) * page.height);
    const mergeDistance = 0.45 / Math.max(0.1, scale);
    if (distance < mergeDistance) {
      if ((point.pressure ?? 0) > (previous.pressure ?? 0)) {
        previous.pressure = point.pressure;
      }
      return;
    }
    const rawPressure = point.pressure ?? previous.pressure ?? 0.5;
    const previousPressure = previous.pressure ?? rawPressure;
    const smoothedPressure = previousPressure + (rawPressure - previousPressure) * 0.38;
    const maximumPressureChange = Math.max(0.025, (distance / Math.max(stroke.width, 0.5)) * 0.28);
    stroke.points.push({
      pressure: roundTo(
        clamp(smoothedPressure, previousPressure - maximumPressureChange, previousPressure + maximumPressureChange),
        3
      ),
      x: point.x,
      y: point.y
    });
  }

  private appendFinalPoint(stroke: InkStroke, page: PdfPageState, point: InkPoint): void {
    const previous = stroke.points[stroke.points.length - 1];
    if (!previous) {
      stroke.points.push(point);
      return;
    }
    if (Math.hypot((point.x - previous.x) * page.width, (point.y - previous.y) * page.height) >= 0.2) {
      stroke.points.push({ ...point, pressure: point.pressure ?? previous.pressure });
    }
  }

  private eraseAlong(metrics: StageMetrics, event: PointerEvent): void {
    const page = this.findPageAt(metrics, event);
    if (!page) {
      this.lastEraserPoint = null;
      return;
    }
    const point = this.getPagePoint(metrics, page, event);
    const previous = this.lastEraserPoint;
    this.lastEraserPoint = { page, point };
    if (!previous || previous.page !== page) {
      this.eraseAt(page, point, metrics.scale);
      return;
    }
    // Fast strokes skip over thin lines, so test points along the path in between.
    const radius = ERASER_RADIUS_CSS_PX / metrics.scale;
    const distance = Math.hypot((point.x - previous.point.x) * page.width, (point.y - previous.point.y) * page.height);
    const steps = Math.min(24, Math.max(1, Math.ceil(distance / radius)));
    for (let step = 1; step <= steps; step += 1) {
      const ratio = step / steps;
      this.eraseAt(
        page,
        {
          x: previous.point.x + (point.x - previous.point.x) * ratio,
          y: previous.point.y + (point.y - previous.point.y) * ratio
        },
        metrics.scale
      );
    }
  }

  private eraseAt(page: PdfPageState, point: InkPoint, scale: number): void {
    const radius = ERASER_RADIUS_CSS_PX / Math.max(0.05, scale);
    const x = point.x * page.width;
    const y = point.y * page.height;
    const removed: InkStroke[] = [];
    this.strokes = this.strokes.filter((stroke) => {
      if (strokePageIndex(stroke) !== page.index) {
        return true;
      }
      const hitRadius = radius + strokeSize(stroke, page.width) / 2;
      if (pageStrokeHitTest(stroke, x, y, page.width, page.height, hitRadius)) {
        removed.push(stroke);
        return false;
      }
      return true;
    });
    if (removed.length === 0) {
      return;
    }
    for (const stroke of removed) {
      this.removeStrokePath(page, stroke.id);
    }
    this.scheduleSave();
  }

  private undo(): void {
    const stroke = this.strokes.pop();
    if (!stroke) {
      return;
    }
    const page = this.pages[strokePageIndex(stroke)];
    if (page) {
      this.removeStrokePath(page, stroke.id);
    }
    this.scheduleSave();
  }

  private clearCurrentPage(): void {
    const pageNumber = this.getCurrentPageNumber() ?? this.lastKnownPage;
    if (pageNumber === null) {
      return;
    }
    const index = pageNumber - 1;
    if (!this.strokes.some((stroke) => strokePageIndex(stroke) === index)) {
      new Notice(`No handwriting on page ${pageNumber}.`, 1500);
      return;
    }
    const now = Date.now();
    if (now > this.clearConfirmUntil || this.clearConfirmPage !== index) {
      this.clearConfirmUntil = now + 2200;
      this.clearConfirmPage = index;
      new Notice(`Tap clear again to remove the handwriting on page ${pageNumber}.`, 2000);
      return;
    }
    this.clearConfirmUntil = 0;
    this.clearConfirmPage = -1;
    this.strokes = this.strokes.filter((stroke) => strokePageIndex(stroke) !== index);
    const page = this.pages[index];
    if (page) {
      for (const path of page.strokePaths.values()) {
        path.remove();
      }
      page.strokePaths.clear();
    }
    this.currentStroke = null;
    this.currentPage = null;
    this.cancelLivePath();
    this.scheduleSave();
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
    if (!Platform.isMobile) {
      return;
    }
    const collapse = (): void => {
      const { leftSplit, rightSplit } = this.app.workspace;
      if (!leftSplit.collapsed) {
        leftSplit.collapse();
      }
      if (!rightSplit.collapsed) {
        rightSplit.collapse();
      }
    };
    collapse();
    if (this.sidebarCloseFrame !== null) {
      return;
    }
    this.sidebarCloseFrame = window.requestAnimationFrame(() => {
      this.sidebarCloseFrame = null;
      collapse();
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
      if (!scroll || this.closed) {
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

  // ---------------------------------------------------------------------------
  // Persistence and messages

  private scheduleSave(): void {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
    }
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      if (this.filePath) {
        void this.store.saveAnnotations(this.filePath, this.strokes);
      }
    }, SAVE_DELAY_MS);
  }

  /** Writes pending edits immediately. Does nothing when there are no unsaved edits. */
  private flushSave(): void {
    if (this.saveTimer === null) {
      return;
    }
    window.clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.filePath) {
      void this.store.saveAnnotations(this.filePath, this.strokes);
    }
  }

  private showMessage(text: string): void {
    if (!this.messageEl) {
      return;
    }
    this.messageEl.setText(text);
    this.messageEl.show();
  }

  private hideMessage(): void {
    this.messageEl?.hide();
  }

  private showViewError(error: unknown): void {
    this.contentEl.empty();
    this.contentEl.addClass("stylus-pdf-pdf-annotation-view");
    const panel = this.contentEl.createDiv({ cls: "stylus-pdf-view-error" });
    panel.createEl("h3", { text: "PDF handwriting view could not start" });
    panel.createEl("p", {
      text: "Disable and enable the plugin once. If this message remains, report the diagnostic text below."
    });
    panel.createEl("pre", { text: describeError(error) });
  }
}

/** Page number shown by Obsidian's own PDF viewer, if it can be read. */
export function readNativePdfPage(view: unknown): number | null {
  const value = readPath(view, ["viewer", "child", "pdfViewer", "pdfViewer", "currentPageNumber"]);
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function readPath(value: unknown, path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (!current || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** Updates the tab title and the view header title, which Obsidian only sets when a view opens. */
function refreshViewTitle(view: ItemView): void {
  const titleEl = readPath(view, ["titleEl"]);
  if (titleEl instanceof HTMLElement) {
    titleEl.setText(view.getDisplayText());
  }
  const updateHeader = readPath(view.leaf, ["updateHeader"]);
  if (typeof updateHeader === "function") {
    updateHeader.call(view.leaf);
  }
}

function getPdfAssetBase(pdfjs: PdfJsLib): string {
  const workerSrc = pdfjs.GlobalWorkerOptions?.workerSrc;
  if (typeof workerSrc === "string") {
    const slash = workerSrc.lastIndexOf("/");
    if (slash >= 0) {
      return workerSrc.slice(0, slash + 1);
    }
  }
  return "/lib/pdfjs/";
}

function createInkLayer(parent: HTMLElement, width: number, height: number, cls: string): SVGSVGElement {
  return parent.createSvg("svg", {
    // createSvg() uses classList.add(), so classes must be passed separately.
    cls: ["stylus-pdf-pdf-ink", cls],
    attr: {
      "aria-hidden": "true",
      preserveAspectRatio: "none",
      viewBox: `0 0 ${width} ${height}`
    }
  });
}

function strokePageIndex(stroke: InkStroke): number {
  return typeof stroke.page === "number" && Number.isInteger(stroke.page) && stroke.page >= 0 ? stroke.page : 0;
}

function strokeSize(stroke: InkStroke, pageWidth: number): number {
  const reference = typeof stroke.pageWidth === "number" && stroke.pageWidth > 0 ? stroke.pageWidth : pageWidth;
  return Math.max(0.1, stroke.width * (pageWidth / reference));
}

function getPageStrokeOutline(
  stroke: InkStroke,
  width: number,
  height: number,
  extraPoints: InkPoint[] = []
): number[][] {
  const points = extraPoints.length > 0 ? stroke.points.concat(extraPoints) : stroke.points;
  if (points.length === 0) {
    return [];
  }
  return getStroke(
    points.map((point) => ({
      pressure: point.pressure ?? 0.5,
      x: point.x * width,
      y: point.y * height
    })),
    {
      end: { cap: true, taper: 0 },
      last: true,
      simulatePressure: false,
      size: strokeSize(stroke, width),
      smoothing: stroke.tool === "highlighter" ? 0.62 : 0.58,
      start: { cap: true, taper: 0 },
      streamline: stroke.tool === "highlighter" ? 0.28 : 0.18,
      thinning: stroke.tool === "highlighter" ? 0 : 0.58
    }
  );
}

function pageStrokeHitTest(
  stroke: InkStroke,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
): boolean {
  const points = stroke.points;
  if (points.length === 1) {
    return Math.hypot(points[0].x * width - x, points[0].y * height - y) <= radius;
  }
  for (let index = 1; index < points.length; index += 1) {
    const start = points[index - 1];
    const end = points[index];
    if (pointToSegmentDistance(x, y, start.x * width, start.y * height, end.x * width, end.y * height) <= radius) {
      return true;
    }
  }
  return false;
}

function releaseCanvas(canvas: HTMLCanvasElement): void {
  // Shrinking the backing store frees the memory right away instead of at the next GC.
  canvas.width = 0;
  canvas.height = 0;
}

function isRenderingCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === "RenderingCancelledException";
}

function destroyQuietly(target: { destroy(): unknown }): void {
  try {
    const result = target.destroy();
    if (result instanceof Promise) {
      result.catch(() => undefined);
    }
  } catch {
    // Already destroyed.
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
