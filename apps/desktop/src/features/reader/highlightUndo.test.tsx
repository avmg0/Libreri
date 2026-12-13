import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Annotation } from "@/lib/ipc";
import { useHighlightUndo } from "./highlightUndo";

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { dismiss: vi.fn() }) }));

const mark = (id: string, extra: Partial<Annotation> = {}): Annotation =>
  ({ id, bookId: "b", kind: "highlight", color: "yellow", note: null, ...extra }) as Annotation;

describe("undoing changes to highlights", () => {
  it("undoes the last change first, and says what it was", () => {
    const save = vi.fn();
    const remove = vi.fn();
    const { result } = renderHook(() => useHighlightUndo({ save, remove }));
    expect(result.current.last).toBeNull();
    act(() => result.current.added(mark("a")));
    act(() => result.current.removed([mark("b"), mark("c")]));
    expect(result.current.last).toBe("2 highlights removed");
    act(() => result.current.undo());
    expect(save).toHaveBeenCalledTimes(2);
    expect(result.current.last).toBe("highlight added");
    act(() => result.current.undo());
    expect(remove).toHaveBeenCalledWith("a");
    expect(result.current.last).toBeNull();
  });

  it("brings back what a highlight was before a change", () => {
    const save = vi.fn();
    const { result } = renderHook(() => useHighlightUndo({ save, remove: vi.fn() }));
    const before = mark("a", { color: "green" });
    act(() => result.current.changed([before], "highlight recoloured"));
    expect(result.current.last).toBe("highlight recoloured");
    act(() => result.current.undo());
    expect(save).toHaveBeenCalledWith(before);
  });

  it("leaves out marks it cannot bring back", () => {
    const { result } = renderHook(() => useHighlightUndo({ save: vi.fn(), remove: vi.fn() }));
    act(() => result.current.removed([mark("v", { kind: "voice" })]));
    expect(result.current.last).toBeNull();
  });
});
