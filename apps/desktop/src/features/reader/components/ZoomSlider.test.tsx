import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ZoomSlider } from "./ZoomSlider";

describe("ZoomSlider", () => {
  it("zooms to any value between 25% and 1000%, and to the presets", async () => {
    const onZoom = vi.fn();
    render(<ZoomSlider zoom={1} onZoom={onZoom} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "Zoom slider" }), { key: "Enter" });
    const slider = await screen.findByRole("slider", { name: "Zoom" });
    expect(slider).toHaveAttribute("aria-valuetext", "100%");
    for (const [pos, want] of [
      [0, 0.25],
      [1000, 10],
      [500, 1.581],
    ] as const) {
      fireEvent.change(slider, { target: { value: String(pos) } });
      await act(() => new Promise((r) => requestAnimationFrame(() => r(undefined))));
      expect(onZoom).toHaveBeenLastCalledWith(want);
    }
    // No steps: a value between whole percents is kept.
    fireEvent.change(slider, { target: { value: "377.7" } });
    await act(() => new Promise((r) => requestAnimationFrame(() => r(undefined))));
    const z = onZoom.mock.lastCall![0] as number;
    expect(z * 100).not.toBe(Math.round(z * 100));
    fireEvent.click(screen.getByRole("menuitem", { name: "Fit width" }));
    expect(onZoom).toHaveBeenLastCalledWith("page-width");
  });
});
