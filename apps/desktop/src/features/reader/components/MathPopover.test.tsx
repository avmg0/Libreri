import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MathPopover } from "./MathPopover";

// Floating places itself with ResizeObserver, which jsdom does not have.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const rect = new DOMRect(10, 10, 100, 20);
const base = { rect, onNotebook: () => {}, onClose: () => {} };

describe("MathPopover when the page's text cannot be trusted", () => {
  it("says it read from the picture, and can go back to the text", () => {
    const onText = vi.fn();
    render(
      <MathPopover {...base} latex="a\neq b" from="picture" untrusted="fonts" onText={onText} />,
    );
    expect(screen.getByText("Read from the picture")).toBeInTheDocument();
    expect(
      screen.getByText(/doesn't say what some of its maths characters are/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use the page's text instead" }));
    expect(onText).toHaveBeenCalled();
  });

  it("warns, and offers the maths reader, when it is not ready", () => {
    const onGetReader = vi.fn();
    render(
      <MathPopover
        {...base}
        latex="a 6= b"
        from="text"
        untrusted="scan"
        onGetReader={onGetReader}
        readerSizeMb={102}
      />,
    );
    expect(
      screen.getByText(/This page is a scan, so parts of this are likely wrong/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Get the maths reader (102 MB)" }));
    expect(onGetReader).toHaveBeenCalled();
  });
});
