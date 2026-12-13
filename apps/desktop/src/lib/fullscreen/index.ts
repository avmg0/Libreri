/**
 * Full-screen reading: the window fills the screen and only the
 * page shows. The reader brings its toolbar and page bar back at the top
 * and bottom edges; Esc, F11 or the button on the page leave.
 *
 * The window's own full screen (F11, Ctrl+Cmd+F or the green button on
 * macOS) and this mode go together while a book is open: whichever changes
 * first, the other follows.
 */
import { useEffect } from "react";
import { currentMonitor, getCurrentWindow } from "@tauri-apps/api/window";
import { create } from "zustand";
import { commands, type MacBars } from "@/lib/ipc";
import { platform } from "@/lib/shortcuts";

interface State {
  /** Reading full screen (only the page shows). */
  reading: boolean;
  set: (reading: boolean) => void;
}

export const useFullscreen = create<State>((set) => ({
  reading: false,
  set: (reading) => set({ reading }),
}));

/** Room the system's own bars can take over a full-screen window, by edge,
 * in CSS pixels: the reader's toolbar and page bar come in beside it. */
export interface ScreenBars {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

const NONE: ScreenBars = { top: 0, bottom: 0, left: 0, right: 0 };

export const useScreenBars = create<{ bars: ScreenBars }>(() => ({ bars: NONE }));

/** The height of a window's title strip, which macOS slides down with the
 * menu bar over a full-screen window. */
const MAC_TITLE = 28;
/** The menu bar when macOS does not say at all. */
const MAC_MENU = 24;

/**
 * Works out `ScreenBars` from the screen's work area (the part the
 * system's bars leave), read while the window is not full screen, and
 * what macOS says of its bars (`mac`) where the work area does not show
 * them: a menu bar hidden on the desktop too, a Dock that hides.
 *
 * Only macOS slides its bars over a full-screen window: the menu bar with
 * the window's title strip at the top, and the Dock where it sits. Windows
 * and Linux hide the taskbar and panels there, so nothing is kept.
 */
export function barsFrom(
  os: string,
  screen: { x: number; y: number; width: number; height: number },
  work: { x: number; y: number; width: number; height: number },
  mac?: MacBars | null,
): ScreenBars {
  if (os !== "mac") return NONE;
  const menu = Math.max(0, work.y - screen.y);
  const bars = {
    top: (menu || mac?.menu || MAC_MENU) + MAC_TITLE,
    bottom: Math.max(0, screen.y + screen.height - (work.y + work.height)),
    left: Math.max(0, work.x - screen.x),
    right: Math.max(0, screen.x + screen.width - (work.x + work.width)),
  };
  // A Dock that hides takes no room on the desktop but comes out over
  // full screen at its edge.
  if (mac?.dockHides) {
    const edge = mac.dockEdge === "left" || mac.dockEdge === "right" ? mac.dockEdge : "bottom";
    bars[edge] = Math.max(bars[edge], mac.dock ?? 0);
  }
  return bars;
}

/** What macOS says of its bars, asked once. */
let macBars: Promise<MacBars | null> | null = null;

async function measureBars(): Promise<void> {
  if (!inTauri()) return;
  try {
    const m = await currentMonitor();
    if (!m) return;
    if (platform === "mac") macBars ??= commands.macBars().catch(() => null);
    const mac = macBars ? await macBars : null;
    const s = m.scaleFactor || 1;
    const px = (v: number) => v / s;
    useScreenBars.setState({
      bars: barsFrom(
        platform,
        {
          x: px(m.position.x),
          y: px(m.position.y),
          width: px(m.size.width),
          height: px(m.size.height),
        },
        {
          x: px(m.workArea.position.x),
          y: px(m.workArea.position.y),
          width: px(m.workArea.size.width),
          height: px(m.workArea.size.height),
        },
        mac,
      ),
    });
  } catch {
    /* kept as before */
  }
}

const inTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Sets the window's full screen, ignoring places without a window (tests). */
async function windowFullscreen(on: boolean): Promise<void> {
  if (!inTauri()) return;
  try {
    const w = getCurrentWindow();
    if ((await w.isFullscreen()) !== on) await w.setFullscreen(on);
  } catch {
    /* the reading view still changes */
  }
}

/** Starts or ends full-screen reading. */
export function setReadingFullscreen(on: boolean): void {
  useFullscreen.getState().set(on);
  // Measured first: once full screen, the system's bars are out of the
  // work area on some systems.
  void (on ? measureBars() : Promise.resolve()).then(() => windowFullscreen(on));
}

export function toggleReadingFullscreen(): void {
  setReadingFullscreen(!useFullscreen.getState().reading);
}

/** Whether a book is the tab shown (read by the window listener). */
const shown = { current: false };

/**
 * Keeps full-screen reading in step with the window: leaving the window's
 * full screen (the green button, Ctrl+Cmd+F) ends it, and entering it while
 * a book is shown starts it. Mount once per window.
 */
export function useFullscreenSync(bookShown: boolean): void {
  useEffect(() => {
    if (!inTauri()) return;
    const w = getCurrentWindow();
    let last: boolean | null = null;
    const check = () =>
      void w
        .isFullscreen()
        .then((full) => {
          // The screen's bars, while they are part of its work area.
          if (!full) void measureBars();
          if (full === last) return;
          last = full;
          const { reading, set } = useFullscreen.getState();
          if (!full && reading) set(false);
          else if (full && !reading && shown.current) set(true);
        })
        .catch(() => {});
    const off = w.onResized(check);
    check();
    return () => void off.then((f) => f());
  }, []);
  // Leaving the book (to the library) ends full-screen reading.
  useEffect(() => {
    shown.current = bookShown;
    if (!bookShown && useFullscreen.getState().reading) setReadingFullscreen(false);
  }, [bookShown]);
}
