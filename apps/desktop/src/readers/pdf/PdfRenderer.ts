/**
 * PDFs, with PDF.js and its viewer: continuous pages, a selectable text
 * layer, links, find and zoom. Large files stream through HTTP range
 * requests on `book://`.
 *
 * Highlights are stored as rectangles in fractions of the page
 * (`{type:"pdf-highlight", page, rects}`) plus the quoted text, and drawn in
 * a layer on top of each rendered page.
 */
import { pdfSource } from "./ranges";
import { clearPageBionic, drawPageBionic } from "../pageBionic";
import type { BionicOptions } from "../focus";
import { clipFrom } from "../clip";
import { glyphsOf, type TextAbout } from "../math/layout";
import { allNumbers, texChar, texFamily, type TexFamily } from "../math/texfonts";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { commands, unwrap, type Annotation, type WordDto } from "@/lib/ipc";
import type { MarkupLayer } from "../markup/MarkupLayer";
import { findHits, matchRects, wordLayer } from "../ocrText";
import { firstPagePart, makeQuote } from "../quote";
import { runWords, WordSpeech, type Box as SpeechBox, type PageWord } from "../speech/words";
import type { SpeechSource } from "../speech/types";
import type { PageTheme } from "../themes";
import {
  highlightFill,
  type FindResult,
  type Locator,
  type PdfDarkMode,
  type Rect,
  type Renderer,
  type RendererEvents,
  type TocItem,
  type Untrusted,
  type ZoomValue,
  drawnClass,
  highlightAt,
  highlightsUnder,
  isDrawn,
} from "../types";
import { PDF_ASSETS } from "./assets";
import { loadPdfJs } from "./load";

type ViewerModule = typeof import("pdfjs-dist/legacy/web/pdf_viewer.mjs");
type PdfViewer = InstanceType<ViewerModule["PDFViewer"]>;
type EventBus = InstanceType<ViewerModule["EventBus"]>;
type FindController = InstanceType<ViewerModule["PDFFindController"]>;
type LinkService = InstanceType<ViewerModule["PDFLinkService"]>;

export class PdfRenderer implements Renderer {
  readonly paged = true;
  private root!: HTMLDivElement;
  private container!: HTMLDivElement;
  private viewer!: PdfViewer;
  private bus!: EventBus;
  private finder!: FindController;
  private links!: LinkService;
  private doc!: PDFDocumentProxy;
  private destroyed = false;
  private tocItems: TocItem[] = [];
  /** Contents entries with the page each starts on, in contents order. */
  private sections: { page: number; label: string }[] = [];
  private dests = new Map<string, unknown>();
  private labels: string[] | null = null;
  private annotations: Annotation[] = [];
  private theme: PageTheme | null = null;
  private mode: PdfDarkMode = "recolour";
  private findResolve: ((r: FindResult) => void) | null = null;
  private lastQuery = "";
  private zoomValue: ZoomValue = "auto";
  private cleanup: (() => void)[] = [];
  private markup: MarkupLayer | null = null;
  /** Pages read with OCR (scans): they get a hidden text layer. */
  private ocrPages = new Set<number>();
  /** Where each piece of a page's text sits: its baseline from the top of
   * the page and the page's height, in PDF units. */
  /** Per page, its fonts that are TeX's maths fonts. */
  private texFonts = new Map<number, Map<string, { family: TexFamily; numbers: boolean }>>();
  private baselines = new WeakMap<
    Element,
    { fromTop: number | null; height: number; font: string; page: number }
  >();
  private ocrWords = new Map<number, WordDto[]>();
  private ocrTexts: string[] | null = null;
  /** The sentence read aloud: its page and line boxes. */
  private spoken: { page: number; rects: SpeechBox[] } | null = null;
  private bionic: BionicOptions | null = null;
  private bionicFrames = new Map<number, number>();
  /** Finding in OCR text, when PDF.js finds nothing in the PDF's own text. */
  private ocrFind: { query: string; hits: { page: number; index: number }[]; at: number } | null =
    null;

  constructor(
    private readonly events: RendererEvents,
    private readonly bookId?: string,
  ) {}

  async open(host: HTMLElement, url: string, initial: Locator | null) {
    const { pdfjs, viewer: mod } = await loadPdfJs();
    this.root = document.createElement("div");
    this.root.className = "lb-pdf";
    this.container = document.createElement("div");
    this.container.className = "lb-pdf-scroller";
    const inner = document.createElement("div");
    inner.className = "pdfViewer";
    this.container.append(inner);
    this.root.append(this.container);
    host.append(this.root);

    this.bus = new mod.EventBus();
    this.links = new mod.PDFLinkService({ eventBus: this.bus, externalLinkTarget: 2 });
    this.finder = new mod.PDFFindController({ eventBus: this.bus, linkService: this.links });
    this.viewer = new mod.PDFViewer({
      container: this.container,
      viewer: inner,
      eventBus: this.bus,
      linkService: this.links,
      findController: this.finder,
      textLayerMode: 1,
      removePageBorders: false,
    });
    this.links.setViewer(this.viewer);

    const task = pdfjs.getDocument({
      ...(await pdfSource(pdfjs, url)),
      disableAutoFetch: true,
      disableStream: true,
      rangeChunkSize: 1 << 20,
      // Keeps fonts' names, to tell TeX's maths fonts (see `untrusted`).
      fontExtraProperties: true,
      ...PDF_ASSETS,
    });
    this.cleanup.push(() => void task.destroy());
    this.doc = await task.promise;
    if (this.destroyed) return;
    // Typing into a form field marks the book as changed (Save offers a new version).
    const storage = this.doc.annotationStorage as unknown as {
      onSetModified: (() => void) | null;
      onResetModified: (() => void) | null;
    };
    storage.onSetModified = () => this.events.formChanged?.(true);
    storage.onResetModified = () => this.events.formChanged?.(false);

    const pagesReady = new Promise<void>((resolve) =>
      this.bus.on("pagesinit", () => resolve(), { once: true }),
    );
    this.viewer.setDocument(this.doc);
    this.links.setDocument(this.doc);
    this.finder.setDocument(this.doc);
    this.labels = await this.doc.getPageLabels().catch(() => null);
    await this.loadOutline();
    await pagesReady;
    if (this.destroyed) return;
    this.viewer.currentScaleValue = "auto";

    this.bus.on("pagechanging", () => this.emitLocation());
    // Refit when the window or panels change size (or a hidden tab is shown).
    let lastWidth = this.container.clientWidth;
    let hidden = !lastWidth;
    const resize = new ResizeObserver(() => {
      const w = this.container.clientWidth;
      if (!w) {
        hidden = true;
        return;
      }
      if (hidden) {
        // Markup skipped pages while the tab was hidden: draw it now.
        hidden = false;
        if (this.markup) this.attachMarkup(this.markup);
      }
      if (w === lastWidth) return;
      lastWidth = w;
      if (typeof this.zoomValue === "string") {
        const page = this.viewer.currentPageNumber;
        this.viewer.currentScaleValue = this.zoomValue;
        this.viewer.currentPageNumber = page;
      }
    });
    resize.observe(this.container);
    this.cleanup.push(() => resize.disconnect());
    this.container.addEventListener("scroll", this.onScroll, { passive: true });
    this.bus.on("textlayerrendered", ({ pageNumber }: { pageNumber: number }) => {
      this.drawPage(pageNumber);
      void this.noteBaselines(pageNumber);
    });
    this.bus.on("pagerendered", ({ pageNumber }: { pageNumber: number }) =>
      this.drawPage(pageNumber),
    );
    this.bus.on("updatefindmatchescount", ({ matchesCount }: { matchesCount: FindResult }) =>
      this.findResolve?.(matchesCount),
    );
    this.bus.on(
      "updatefindcontrolstate",
      ({ matchesCount, state }: { matchesCount: FindResult; state: number }) => {
        // state 1 = not found
        if (state === 1) this.findResolve?.({ current: 0, total: 0 });
        else if (matchesCount.total) this.findResolve?.(matchesCount);
      },
    );

    const onUp = () => setTimeout(() => this.onSelection(), 0);
    this.container.addEventListener("pointerup", onUp);
    this.container.addEventListener("keyup", onUp);
    const onClick = (e: MouseEvent) => {
      const hit = highlightAt(this.container, e.clientX, e.clientY);
      if (hit && document.getSelection()?.isCollapsed) {
        this.events.annotationClick(hit.dataset.annotation!, hit.getBoundingClientRect());
      }
    };
    this.container.addEventListener("click", onClick);
    // Web links in the PDF open in the browser (a new window does nothing here).
    const onLink = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.<HTMLAnchorElement>(
        ".annotationLayer a[href]",
      );
      const href = a?.getAttribute("href") ?? "";
      if (!/^(https?:|mailto:|libreri:)/i.test(href)) return;
      e.preventDefault();
      e.stopPropagation();
      this.events.externalLink?.(href);
    };
    this.container.addEventListener("click", onLink, true);
    // Highlights sit above the text layer but must not block selecting text.
    const onMove = (e: PointerEvent) => this.hoverHighlights(e);
    this.container.addEventListener("pointermove", onMove);
    this.cleanup.push(() => {
      this.container.removeEventListener("scroll", this.onScroll);
      this.container.removeEventListener("pointerup", onUp);
      this.container.removeEventListener("keyup", onUp);
      this.container.removeEventListener("click", onClick);
      this.container.removeEventListener("click", onLink, true);
      this.container.removeEventListener("pointermove", onMove);
    });

    if (initial) await this.goTo(initial);
    this.emitLocation();
    void this.loadOcr();
  }

  destroy() {
    this.destroyed = true;
    cancelAnimationFrame(this.frame);
    for (const f of this.cleanup) f();
    this.viewer?.cleanup();
    this.root?.remove();
  }

  private frame = 0;
  private onScroll = () => {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.emitLocation());
  };

  private async loadOutline() {
    const outline = await this.doc.getOutline().catch(() => null);
    let n = 0;
    const convert = (items: NonNullable<typeof outline>): TocItem[] =>
      items.map((item) => {
        const key = `dest:${n++}`;
        this.dests.set(key, item.dest);
        return { label: item.title, target: key, children: convert(item.items ?? []) };
      });
    this.tocItems = outline ? convert(outline) : [];
    void this.loadSections();
  }

  /** Finds the page of each contents entry, so the chapter read can be named. */
  private async loadSections() {
    const out: { page: number; label: string }[] = [];
    const walk = async (items: TocItem[]) => {
      for (const item of items) {
        const page = await this.pageOfDest(this.dests.get(item.target));
        if (this.destroyed) return;
        if (page) out.push({ page, label: item.label });
        await walk(item.children);
      }
    };
    await walk(this.tocItems);
    if (this.destroyed || !out.length) return;
    this.sections = out;
    this.emitLocation();
  }

  private async pageOfDest(dest: unknown): Promise<number | null> {
    try {
      const explicit = typeof dest === "string" ? await this.doc.getDestination(dest) : dest;
      if (!Array.isArray(explicit)) return null;
      const ref = explicit[0] as unknown;
      if (typeof ref === "number") return ref + 1;
      if (ref && typeof ref === "object") {
        return (await this.doc.getPageIndex(ref as { num: number; gen: number })) + 1;
      }
    } catch {
      /* a broken link in the contents */
    }
    return null;
  }

  /** The contents entry being read on `page`: the last one starting on or before it. */
  private sectionOf(page: number): string | undefined {
    let found: { page: number; label: string } | undefined;
    for (const s of this.sections) {
      if (s.page <= page && (!found || s.page >= found.page)) found = s;
    }
    return found?.label;
  }

  toc() {
    return this.tocItems;
  }

  private pageLabel(page: number): string {
    const l = this.labels?.[page - 1];
    return l && l !== String(page) ? l : String(page);
  }

  private emitLocation() {
    // Nothing is on screen in a hidden tab: its place is kept as it was.
    if (this.destroyed || !this.viewer?.pagesCount || !this.container.clientHeight) return;
    const page = this.viewer.currentPageNumber;
    const pages = this.viewer.pagesCount;
    const view = this.viewer.getPageView(page - 1);
    const div = view?.div as HTMLElement | undefined;
    let top = 0;
    if (div) {
      const r = div.getBoundingClientRect();
      const c = this.container.getBoundingClientRect();
      top = Math.min(1, Math.max(0, (c.top - r.top) / r.height));
    }
    const label = this.pageLabel(page);
    this.events.relocate({
      locator: { type: "pdf", page, top },
      progress: pages > 1 ? (page - 1 + top) / pages : top,
      label: `Page ${label} of ${pages}`,
      shortLabel: `p. ${label}`,
      page,
      pages,
      section: this.sectionOf(page),
    });
  }

  async goTo(target: string | Locator) {
    if (typeof target === "string") {
      const dest = this.dests.get(target);
      if (dest) await this.links.goToDestination(dest as string);
      else if (/^\d+$/.test(target)) this.viewer.currentPageNumber = Number(target);
      else {
        // A page label such as "xii".
        const i = this.labels?.indexOf(target) ?? -1;
        if (i >= 0) this.viewer.currentPageNumber = i + 1;
      }
      return;
    }
    if (target.type === "pdf" || target.type === "pdf-highlight") {
      const page = Math.min(Math.max(1, target.page), this.viewer.pagesCount);
      const topFraction =
        target.type === "pdf" ? (target.top ?? 0) : Math.max(0, (target.rects[0]?.[1] ?? 0) - 0.1);
      this.viewer.scrollPageIntoView({ pageNumber: page });
      const div = this.viewer.getPageView(page - 1)?.div as HTMLElement | undefined;
      if (div && topFraction > 0) this.container.scrollTop += div.clientHeight * topFraction;
    }
  }

  next() {
    this.container.scrollBy({ top: this.container.clientHeight * 0.9, behavior: "smooth" });
  }

  prev() {
    this.container.scrollBy({ top: -this.container.clientHeight * 0.9, behavior: "smooth" });
  }

  scrollBy(direction: 1 | -1) {
    this.container.scrollBy({ top: direction * 60, behavior: "smooth" });
  }

  async start() {
    this.viewer.currentPageNumber = 1;
    this.container.scrollTop = 0;
  }

  async end() {
    this.viewer.currentPageNumber = this.viewer.pagesCount;
    this.container.scrollTop = this.container.scrollHeight;
  }

  setLineHeight() {
    /* PDF pages have their own layout. */
  }

  /** Turns the current text selection into a highlight candidate. */
  private onSelection() {
    if (this.destroyed) return;
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return this.events.selection(null);
    const range = sel.getRangeAt(0);
    if (!this.container.contains(range.commonAncestorContainer)) return;
    const pageDiv = (range.startContainer.parentElement ?? null)?.closest<HTMLElement>(".page");
    // Scanned pages: the OCR words stand in for the PDF's text layer.
    const layer =
      pageDiv?.querySelector<HTMLElement>(".lb-ocr-text") ??
      pageDiv?.querySelector<HTMLElement>(".textLayer");
    if (!pageDiv || !layer) return;
    const page = Number(pageDiv.dataset.pageNumber);
    const box = pageDiv.getBoundingClientRect();
    // Only this page: a selection can run into the next one.
    const part = firstPagePart(range, pageDiv, layer);
    const rects: Rect[] = mergeRects(
      Array.from(part.getClientRects())
        .filter((r) => r.width > 1 && r.height > 1)
        // Only this page (a selection can run into the next one).
        .filter((r) => r.top >= box.top - 2 && r.bottom <= box.bottom + 2)
        .map((r) => [
          (r.left - box.left) / box.width,
          (r.top - box.top) / box.height,
          r.width / box.width,
          r.height / box.height,
        ]),
    );
    const exact = part.toString().replace(/\s+/g, " ").trim();
    const copy = part.cloneRange();
    if (!exact || !rects.length) return this.events.selection(null);
    const pageText = (layer.textContent ?? "").replace(/\s+/g, " ");
    const at = pageText.indexOf(exact);
    const quote =
      at >= 0 ? makeQuote(pageText, at, at + exact.length) : { exact, prefix: "", suffix: "" };
    const pages = this.viewer.pagesCount;
    this.events.selection({
      quote,
      locator: { type: "pdf-highlight", page, rects },
      label: `p. ${this.pageLabel(page)}`,
      position: (page - 1 + (rects[0]?.[1] ?? 0)) / pages,
      rect: range.getBoundingClientRect(),
      glyphs: () => glyphsOf(copy, undefined, (node) => this.aboutText(node)),
      untrusted: () => this.untrusted(copy, page),
      touches: () => highlightsUnder(this.container, copy.getClientRects()),
    });
  }

  /**
   * Notes the baseline of each piece of text on a page, from the PDF
   * itself. The text layer places text by its top, worked out from the
   * font's height, which differs between fonts and browsers; a small
   * subscript can end up looking raised. The baseline does not.
   */
  private async noteBaselines(pageNumber: number) {
    const view = this.viewer.getPageView(pageNumber - 1);
    const layer = view?.textLayer?.div as HTMLElement | undefined;
    if (!view || !layer) return;
    const page = view.pdfPage as PDFPageProxy;
    const content = await page.getTextContent({
      includeMarkedContent: true,
      disableNormalization: true,
    });
    const items = content.items.filter((i): i is TextItem => "str" in i && i.str !== "");
    // The layer has a span for each piece of text with something in it.
    const spans = layer.querySelectorAll(':scope span[role="presentation"]');
    this.texFonts.delete(pageNumber);
    if (spans.length !== items.length) return;
    const [, bottom, , top] = page.view as [number, number, number, number];
    const height = top - bottom;
    spans.forEach((span, i) =>
      this.baselines.set(span, {
        // Text set across the page has a baseline; text at an angle has
        // none that helps.
        fromTop:
          items[i]!.transform[1] === 0 && items[i]!.transform[2] === 0
            ? top - (items[i]!.transform[5] as number)
            : null,
        height,
        font: items[i]!.fontName,
        page: pageNumber,
      }),
    );
  }

  /**
   * Whether the selected characters can be trusted for maths: not on a
   * page read with OCR, and none from TeX's maths fonts that cannot be
   * told (see `texfonts`).
   */
  private untrusted(range: Range, page: number): Untrusted | null {
    if (this.ocrPages.has(page)) return "scan";
    const root = range.commonAncestorContainer;
    const walker = document.createTreeWalker(
      root.nodeType === Node.TEXT_NODE ? (root.parentNode ?? root) : root,
      NodeFilter.SHOW_TEXT,
    );
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!range.intersectsNode(node)) continue;
      const char = this.aboutText(node)?.char;
      if (char && [...(node.textContent ?? "")].some((ch) => char(ch) === null)) return "fonts";
    }
    return null;
  }

  /** Which of a page's fonts are TeX's maths fonts, and how to read them
   * (see `texfonts`). Worked out when first needed: by then the page is
   * drawn and its fonts' names are known. */
  private texFontsOf(page: number): Map<string, { family: TexFamily; numbers: boolean }> {
    const known = this.texFonts.get(page);
    if (known) return known;
    const fonts = new Map<string, { family: TexFamily; numbers: boolean }>();
    const view = this.viewer.getPageView(page - 1);
    const layer = view?.textLayer?.div as HTMLElement | undefined;
    const objs = view?.pdfPage?.commonObjs as
      { has(id: string): boolean; get(id: string): { name?: string } } | undefined;
    if (!layer || !objs) return fonts;
    const texts = new Map<string, string>();
    for (const span of layer.querySelectorAll(':scope span[role="presentation"]')) {
      const at = this.baselines.get(span);
      if (at) texts.set(at.font, (texts.get(at.font) ?? "") + (span.textContent ?? ""));
    }
    let named = true;
    for (const [font, text] of texts) {
      if (!objs.has(font)) {
        named = false;
        continue;
      }
      const family = texFamily(objs.get(font).name ?? "");
      if (family) fonts.set(font, { family, numbers: allNumbers(family, text) });
    }
    // Keep it only once every font is known.
    if (named) this.texFonts.set(page, fonts);
    return fonts;
  }

  /** What is known of a text node: its baseline on the screen and, in
   * TeX's maths fonts, what its characters are. */
  private aboutText(node: Node): TextAbout | null {
    const span = node.parentElement?.closest('.textLayer span[role="presentation"]');
    const at = span && this.baselines.get(span);
    const layer = span?.closest(".textLayer");
    if (!at || !layer) return null;
    const box = layer.getBoundingClientRect();
    const tex = this.texFontsOf(at.page).get(at.font);
    // A page turned on the screen: boxes are taken back to the page
    // upright, from the corner the page's top left is now at.
    const turn =
      (((this.viewer.getPageView(at.page - 1)?.viewport.rotation ?? 0) % 360) + 360) % 360;
    const across = turn === 90 || turn === 270;
    const width = across ? box.height : box.width;
    const height = across ? box.width : box.height;
    const upright = (sx: number, sy: number): [number, number] => {
      const u = (sx - box.left) / box.width;
      const v = (sy - box.top) / box.height;
      const [p, q] =
        turn === 90
          ? [v, 1 - u]
          : turn === 180
            ? [1 - u, 1 - v]
            : turn === 270
              ? [1 - v, u]
              : [u, v];
      return [p * width, q * height];
    };
    return {
      baseline: at.fromTop === null ? null : (at.fromTop / at.height) * height,
      place: (r) => {
        const [x0, y0] = upright(r.left, r.top);
        const [x1, y1] = upright(r.right, r.bottom);
        return {
          x: Math.min(x0, x1),
          y: Math.min(y0, y1),
          w: Math.abs(x1 - x0),
          h: Math.abs(y1 - y0),
        };
      },
      char: tex ? (ch) => texChar(tex.family, ch, tex.numbers) : undefined,
    };
  }

  private hoverHighlights(e: PointerEvent) {
    // Highlights are pointer-events:none so text stays selectable; show a
    // pointer when hovering one so it is clearly clickable.
    const under = highlightAt(this.container, e.clientX, e.clientY) !== null;
    this.container.classList.toggle("lb-over-hl", under);
  }

  /** Loads which pages have OCR text (after the book opens). */
  private async loadOcr() {
    if (!this.bookId) return;
    const pages = await unwrap(commands.ocrPages(this.bookId)).catch(() => [] as number[]);
    if (this.destroyed || !pages.length) return;
    this.ocrPages = new Set(pages);
    for (const p of pages) this.drawOcr(p);
  }

  private async wordsOf(page: number): Promise<WordDto[]> {
    const cached = this.ocrWords.get(page);
    if (cached) return cached;
    const list = await unwrap(commands.pageWords(this.bookId!, page)).catch(() => []);
    this.ocrWords.set(page, list);
    return list;
  }

  /** A hidden layer of OCR words over a scanned page, so it can be selected. */
  private async drawOcr(pageNumber: number) {
    if (!this.ocrPages.has(pageNumber)) return;
    const div = this.viewer.getPageView(pageNumber - 1)?.div as HTMLElement | undefined;
    if (!div || !div.querySelector("canvas")) return;
    const words = await this.wordsOf(pageNumber);
    if (this.destroyed || !words.length) return;
    // PDF.js may have drawn its own text layer since; use it if it has words.
    const own = div.querySelector(".textLayer")?.textContent?.trim() ?? "";
    if (own.length > 20) return;
    div.querySelector(".lb-ocr-text")?.remove();
    wordLayer(div, words, "lb-page-text lb-ocr-text");
  }

  private drawPage(pageNumber: number) {
    const view = this.viewer.getPageView(pageNumber - 1);
    const div = view?.div as HTMLElement | undefined;
    if (!div) return;
    void this.drawOcr(pageNumber);
    // A hidden tab has no page size; markup is mounted when it is shown.
    if (div.clientWidth > 0) this.markup?.mount(pageNumber, div);
    this.drawSpoken(pageNumber);
    this.scheduleBionic(pageNumber);
    let layer = div.querySelector<HTMLElement>(".lb-pdf-hl-layer");
    if (!layer) {
      layer = document.createElement("div");
      layer.className = "lb-pdf-hl-layer";
      div.append(layer);
    }
    layer.replaceChildren();
    const dark = this.theme?.dark && this.mode !== "off";
    for (const a of this.annotations) {
      if (!isDrawn(a)) continue;
      let loc: Locator;
      try {
        loc = JSON.parse(a.locator) as Locator;
      } catch {
        continue;
      }
      if (loc.type !== "pdf-highlight" || loc.page !== pageNumber) continue;
      for (const [x, y, w, h] of loc.rects) {
        const r = document.createElement("div");
        r.className = drawnClass("lb-pdf-hl", a);
        r.dataset.annotation = a.id;
        r.style.cssText = `left:${x * 100}%;top:${y * 100}%;width:${w * 100}%;height:${h * 100}%;background:${highlightFill(a.color, !!dark)}`;
        layer.append(r);
      }
    }
    const f = this.ocrFind;
    const hit = f?.hits[f.at];
    if (f && hit?.page === pageNumber) {
      for (const [x, y, w, h] of matchRects(
        this.ocrWords.get(pageNumber) ?? [],
        f.query,
        hit.index,
      )) {
        const r = document.createElement("div");
        r.className = "lb-page-find";
        r.style.cssText = `left:${x * 100}%;top:${y * 100}%;width:${w * 100}%;height:${h * 100}%`;
        layer.append(r);
      }
    }
  }

  /** Bionic reading: thickened word starts drawn over the page, once the
   * page's picture and text layer (or OCR words) are in place. */
  setBionic(options: BionicOptions | null) {
    this.bionic = options;
    for (let i = 0; i < this.viewer.pagesCount; i++) {
      const div = this.viewer.getPageView(i)?.div as HTMLElement | undefined;
      if (!div) continue;
      if (options) this.scheduleBionic(i + 1);
      else clearPageBionic(div);
    }
  }

  private scheduleBionic(pageNumber: number) {
    if (!this.bionic) return;
    cancelAnimationFrame(this.bionicFrames.get(pageNumber) ?? 0);
    // Two frames: OCR words are fitted to the page in the next one.
    const id = requestAnimationFrame(() =>
      this.bionicFrames.set(
        pageNumber,
        requestAnimationFrame(() => {
          this.bionicFrames.delete(pageNumber);
          const div = this.viewer.getPageView(pageNumber - 1)?.div as HTMLElement | undefined;
          if (div && this.bionic && div.clientWidth > 0) drawPageBionic(div, this.bionic.fixation);
        }),
      ),
    );
    this.bionicFrames.set(pageNumber, id);
  }

  /** Draws the sentence being read aloud on its page. */
  private drawSpoken(pageNumber: number) {
    const div = this.viewer.getPageView(pageNumber - 1)?.div as HTMLElement | undefined;
    if (!div) return;
    div.querySelector(".lb-tts-layer")?.remove();
    if (this.spoken?.page !== pageNumber) return;
    const layer = document.createElement("div");
    layer.className = "lb-tts-layer";
    for (const [x, y, w, h] of this.spoken.rects) {
      const r = document.createElement("div");
      r.className = "lb-tts-mark";
      r.style.cssText = `left:${x * 100}%;top:${y * 100}%;width:${w * 100}%;height:${h * 100}%`;
      layer.append(r);
    }
    div.append(layer);
  }

  /** The words of a page: the PDF's text, or OCR words for scans. */
  private async speechWords(page: number): Promise<PageWord[]> {
    const p = await this.doc.getPage(page);
    const vp = p.getViewport({ scale: 1 });
    // Old WebKit could not stream a page's text (see lib/polyfills); the
    // drawn text layer is the fallback.
    const content = await p.getTextContent().catch((e: unknown) => {
      if (this.layerWords(page).length) return null;
      throw e;
    });
    if (!content) return this.layerWords(page);
    const words: PageWord[] = [];
    for (const it of content.items) {
      if (!("str" in it) || !it.str.trim()) continue;
      const [a, b, , , e, f] = it.transform as number[];
      const h = Math.hypot(a!, b!) || it.height;
      const [x1, y1] = vp.convertToViewportPoint(e!, f! - h * 0.22) as number[];
      const [x2, y2] = vp.convertToViewportPoint(e! + it.width, f! + h * 0.9) as number[];
      const box: SpeechBox = [
        Math.min(x1!, x2!) / vp.width,
        Math.min(y1!, y2!) / vp.height,
        Math.abs(x2! - x1!) / vp.width,
        Math.abs(y2! - y1!) / vp.height,
      ];
      words.push(...runWords(it.str, box));
    }
    if (!words.length) words.push(...this.layerWords(page));
    if (words.length || !this.ocrPages.has(page)) return words;
    return (await this.wordsOf(page)).map((w) => ({ text: w.text, rect: w.rect as SpeechBox }));
  }

  /** Words of a page's text layer as shown (when the page is drawn). */
  private layerWords(page: number): PageWord[] {
    const div = this.viewer.getPageView(page - 1)?.div as HTMLElement | undefined;
    const spans = div?.querySelectorAll<HTMLElement>(".textLayer span");
    if (!div || !spans?.length) return [];
    const r = div.getBoundingClientRect();
    const out: PageWord[] = [];
    for (const sp of spans) {
      const t = sp.textContent ?? "";
      if (!t.trim() || sp.children.length) continue;
      const b = sp.getBoundingClientRect();
      const box: SpeechBox = [
        (b.left - r.left) / r.width,
        (b.top - r.top) / r.height,
        b.width / r.width,
        b.height / r.height,
      ];
      out.push(...runWords(t, box));
    }
    return out;
  }

  async readAloud(): Promise<SpeechSource | null> {
    const loc = this.viewer.currentPageNumber;
    const div = this.viewer.getPageView(loc - 1)?.div as HTMLElement | undefined;
    let top = 0;
    if (div) {
      const r = div.getBoundingClientRect();
      const c = this.container.getBoundingClientRect();
      top = Math.min(1, Math.max(0, (c.top - r.top) / r.height));
    }
    return new WordSpeech(
      loc,
      top,
      this.viewer.pagesCount,
      (page) => this.speechWords(page),
      (page, rects) => {
        const before = this.spoken?.page;
        this.spoken = page ? { page, rects } : null;
        if (before && before !== page) this.drawSpoken(before);
        if (page) this.drawSpoken(page);
      },
      (page, y) => {
        const div = this.viewer.getPageView(page - 1)?.div as HTMLElement | undefined;
        const c = this.container.getBoundingClientRect();
        if (div) {
          const r = div.getBoundingClientRect();
          const at = r.top + r.height * y;
          if (at > c.top + 40 && at < c.bottom - 80) return;
        }
        void this.goTo({ type: "pdf", page, top: Math.max(0, y - 0.15) });
      },
    );
  }

  clipPicture(rect: DOMRect) {
    const sources = [];
    for (let i = 0; i < (this.viewer?.pagesCount ?? 0); i++) {
      const div = this.viewer.getPageView(i)?.div as HTMLElement | undefined;
      const canvas = div?.querySelector<HTMLCanvasElement>(".canvasWrapper canvas");
      if (!div || !canvas) continue;
      sources.push({
        page: i + 1,
        div,
        image: () =>
          Promise.resolve({ source: canvas, width: canvas.width, height: canvas.height }),
      });
    }
    return clipFrom(rect, sources);
  }

  async goToFraction(fraction: number) {
    const pages = this.viewer.pagesCount;
    const f = Math.max(0, Math.min(1, fraction)) * pages;
    const page = Math.min(pages, Math.floor(f) + 1);
    await this.goTo({ type: "pdf", page, top: f - (page - 1) });
  }

  attachMarkup(layer: MarkupLayer | null) {
    this.markup = layer;
    this.root?.classList.toggle("lb-has-markup", !!layer);
    for (let p = 1; p <= (this.viewer?.pagesCount ?? 0); p++) {
      const div = this.viewer.getPageView(p - 1)?.div as HTMLElement | undefined;
      if (div?.querySelector("canvas")) layer?.mount(p, div);
    }
  }

  pageSize(page: number): { size: [number, number]; points: boolean } | null {
    const vp = this.viewer?.getPageView(page - 1)?.viewport as
      { width: number; height: number; scale: number } | undefined;
    if (!vp?.scale) return null;
    // PDF.js scales CSS pixels by 96/72; the viewport scale includes it.
    const k = vp.scale / (96 / 72);
    return { size: [vp.width / (96 / 72) / k, vp.height / (96 / 72) / k], points: true };
  }

  setAnnotations(list: Annotation[]) {
    this.annotations = list;
    for (let p = 1; p <= (this.viewer?.pagesCount ?? 0); p++) this.drawPage(p);
  }

  async showAnnotation(a: Annotation) {
    try {
      await this.goTo(JSON.parse(a.locator) as Locator);
    } catch {
      /* ignore */
    }
  }

  async find(query: string, backwards = false): Promise<FindResult> {
    if (this.ocrFind?.query === query) return this.findInOcr(query, backwards);
    const found = await this.findInPdf(query, backwards);
    if (found.total || !this.ocrPages.size) return found;
    return this.findInOcr(query, backwards);
  }

  /** Finds in the OCR text of scanned pages, from the page shown. */
  private async findInOcr(query: string, backwards: boolean): Promise<FindResult> {
    const prevPage = this.ocrFind?.hits[this.ocrFind.at]?.page;
    let f = this.ocrFind;
    if (!f || f.query !== query) {
      this.ocrTexts ??= await unwrap(commands.pageTexts(this.bookId!)).catch(() => []);
      const hits = findHits(this.ocrTexts, query);
      const here = this.viewer.currentPageNumber;
      let at = hits.findIndex((h) => h.page >= here);
      if (at < 0) at = 0;
      if (backwards) at = Math.max(0, at - 1);
      f = this.ocrFind = { query, hits, at };
    } else if (f.hits.length) {
      f.at = (f.at + (backwards ? -1 : 1) + f.hits.length) % f.hits.length;
    }
    const hit = f.hits[f.at];
    if (!hit) return { current: 0, total: 0 };
    await this.wordsOf(hit.page);
    const rects = matchRects(this.ocrWords.get(hit.page) ?? [], query, hit.index);
    await this.goTo({ type: "pdf", page: hit.page, top: Math.max(0, (rects[0]?.[1] ?? 0) - 0.15) });
    if (prevPage && prevPage !== hit.page) this.drawPage(prevPage);
    this.drawPage(hit.page);
    return { current: f.at + 1, total: f.hits.length };
  }

  private findInPdf(query: string, backwards = false): Promise<FindResult> {
    const again = query === this.lastQuery;
    this.lastQuery = query;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ current: 0, total: 0 }), 4000);
      this.findResolve = (r) => {
        clearTimeout(timer);
        this.findResolve = null;
        resolve(r);
      };
      this.bus.dispatch("find", {
        source: this,
        type: again ? "again" : "",
        query,
        caseSensitive: false,
        entireWord: false,
        highlightAll: true,
        findPrevious: backwards,
        matchDiacritics: false,
      });
    });
  }

  async prepareFind(hint: { page?: number | null; section?: number | null }) {
    if (hint.page) await this.goTo({ type: "pdf", page: hint.page, top: 0 });
  }

  clearFind() {
    const page = this.ocrFind?.hits[this.ocrFind.at]?.page;
    this.ocrFind = null;
    if (page) this.drawPage(page);
    this.lastQuery = "";
    this.bus?.dispatch("findbarclose", { source: this });
  }

  /**
   * Recolours pages to the theme with an SVG filter on the page canvases:
   * white paper becomes the theme's background and black ink its text colour
   * (PDF.js's own recolouring needs canvas filters, which WebKit lacks).
   */
  private recolourFilter(theme: PageTheme): string {
    const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
    const fg = hex(theme.fg);
    const bg = hex(theme.bg);
    const rows = [0, 1, 2]
      .map((c) => {
        const k = bg[c]! - fg[c]!;
        return `${(k * 0.2126).toFixed(4)} ${(k * 0.7152).toFixed(4)} ${(k * 0.0722).toFixed(4)} 0 ${fg[c]!.toFixed(4)}`;
      })
      .join(" ");
    let svg = this.root.querySelector("svg.lb-pdf-filters");
    if (!svg) {
      svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("class", "lb-pdf-filters");
      svg.setAttribute("width", "0");
      svg.setAttribute("height", "0");
      svg.setAttribute("aria-hidden", "true");
      this.root.prepend(svg);
    }
    const id = `lb-recolour-${Math.random().toString(36).slice(2, 8)}`;
    svg.innerHTML = `<filter id="${id}" color-interpolation-filters="sRGB"><feColorMatrix type="matrix" values="${rows} 0 0 0 1 0"/></filter>`;
    return `url(#${id})`;
  }

  setTheme(theme: PageTheme, mode: PdfDarkMode) {
    this.theme = theme;
    this.mode = mode;
    this.root.style.setProperty("--page-surround", theme.surround);
    const filter =
      theme.id === "original" || mode === "off"
        ? ""
        : mode === "recolour" || !theme.dark
          ? this.recolourFilter(theme)
          : mode === "invert"
            ? "invert(0.9) hue-rotate(180deg)"
            : "brightness(0.72)";
    this.root.style.setProperty("--pdf-filter", filter || "none");
    this.root.classList.toggle("lb-pdf-dark", theme.dark && mode !== "off");
    this.setAnnotations(this.annotations);
  }

  /** The largest zoom, 1000% (also PDF.js's own limit). Pages stay sharp:
   * past a size, PDF.js draws only the part on screen in full detail. */
  static readonly MAX_ZOOM = 10;

  setZoom(zoom: ZoomValue) {
    this.zoomValue = zoom;
    this.viewer.currentScaleValue =
      typeof zoom === "number"
        ? String(Math.min(PdfRenderer.MAX_ZOOM, Math.max(0.25, zoom)))
        : zoom;
  }

  zoomBy(factor: number, clientX: number, clientY: number) {
    const cur = this.viewer.currentScale || 1;
    const next = Math.min(PdfRenderer.MAX_ZOOM, Math.max(0.25, cur * factor));
    if (Math.abs(next - cur) < 0.001) return;
    this.viewer.updateScale({ scaleFactor: next / cur, origin: [clientX, clientY] });
    this.zoomValue = this.viewer.currentScale;
  }

  zoom(): ZoomValue {
    const v = this.viewer?.currentScale;
    return typeof this.zoomValue === "number" ? this.zoomValue : (v ?? 1);
  }

  clearSelection() {
    document.getSelection()?.removeAllRanges();
  }

  async saveForm(): Promise<Uint8Array> {
    return this.doc.saveDocument();
  }
}

/** Joins the many small rectangles of a text selection into one per line. */
function mergeRects(rects: Rect[]): Rect[] {
  const sorted = [...rects].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const out: Rect[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && Math.abs(last[1] - r[1]) < last[3] * 0.5 && r[0] <= last[0] + last[2] + 0.01) {
      const right = Math.max(last[0] + last[2], r[0] + r[2]);
      const bottom = Math.max(last[1] + last[3], r[1] + r[3]);
      last[0] = Math.min(last[0], r[0]);
      last[1] = Math.min(last[1], r[1]);
      last[2] = right - last[0];
      last[3] = bottom - last[1];
    } else {
      out.push([...r] as Rect);
    }
  }
  return out;
}
