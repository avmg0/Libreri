import { describe, expect, it } from "vitest";
import { barsFrom } from ".";

const screen = { x: 0, y: 0, width: 1512, height: 982 };

describe("room for the system's bars over full screen", () => {
  it("keeps macOS's menu bar, title strip and Dock", () => {
    // A notched MacBook with the Dock at the bottom.
    expect(barsFrom("mac", screen, { x: 0, y: 37, width: 1512, height: 875 })).toEqual({
      top: 37 + 28,
      bottom: 70,
      left: 0,
      right: 0,
    });
    // The Dock on the left; the menu bar hidden on the desktop too.
    expect(barsFrom("mac", screen, { x: 64, y: 0, width: 1448, height: 982 })).toEqual({
      top: 24 + 28,
      bottom: 0,
      left: 64,
      right: 0,
    });
  });

  it("keeps nothing on Windows and Linux, which hide their bars", () => {
    expect(barsFrom("other", screen, { x: 0, y: 0, width: 1512, height: 934 })).toEqual({
      top: 0,
      bottom: 0,
      left: 0,
      right: 0,
    });
  });
});
