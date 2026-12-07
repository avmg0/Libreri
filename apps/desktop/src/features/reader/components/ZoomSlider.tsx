import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { DropdownMenu, menuContent } from "@/components/ui/menu";
import { cn } from "@/lib/utils";
import type { ZoomValue } from "@/readers";

const MIN = 0.25;
const MAX = 10;
/** Slider positions (0 to RANGE) are spread on a log scale, so 25–100%
 * gets as much room as it needs instead of a sliver at the left. */
const RANGE = 1000;
const toZoom = (pos: number) => MIN * (MAX / MIN) ** (pos / RANGE);
const toPos = (zoom: number) =>
  (Math.log(Math.min(MAX, Math.max(MIN, zoom)) / MIN) / Math.log(MAX / MIN)) * RANGE;
const percent = (zoom: number) => `${Math.round(zoom * 100)}%`;
const TICKS = [0.25, 1, 4, 10];

/**
 * A ▾ beside the zoom buttons that opens a slider for any zoom from 25% to
 * 1000%, with no steps; the page follows while it is dragged.
 */
export function ZoomSlider({
  zoom,
  onZoom,
}: {
  zoom: ZoomValue;
  onZoom: (zoom: ZoomValue) => void;
}) {
  const current = typeof zoom === "number" ? zoom : 1;
  const [value, setValue] = useState(current);
  const dragging = useRef(false);
  const frame = useRef(0);
  // Follow zoom made elsewhere (buttons, pinch) unless being dragged.
  useEffect(() => {
    if (!dragging.current) setValue(current);
  }, [current]);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const set = (z: number) => {
    setValue(z);
    // At most one redraw a frame while dragging.
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => onZoom(Math.round(z * 1000) / 1000));
  };

  const pos = toPos(value);
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label="Zoom slider"
          title="Zoom slider"
          className="flex h-7 w-[18px] items-center justify-center border-l text-muted-foreground hover:text-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground"
        >
          <ChevronDown className="size-3.5" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="center"
          sideOffset={8}
          className={cn(menuContent, "w-72 px-4 pt-3 pb-2")}
        >
          <div className="mb-5 flex items-center justify-between">
            <span className="font-semibold tabular-nums">{percent(value)}</span>
            <div className="flex gap-1">
              {(
                [
                  ["page-width", "Fit width"],
                  [1, "100%"],
                ] as const
              ).map(([z, label]) => (
                <DropdownMenu.Item
                  key={label}
                  onSelect={(e) => {
                    e.preventDefault();
                    onZoom(z);
                  }}
                  className="h-6 cursor-default rounded border px-2 text-[11.5px] leading-[22px] outline-none data-[highlighted]:bg-muted"
                >
                  {label}
                </DropdownMenu.Item>
              ))}
            </div>
          </div>
          <input
            type="range"
            min={0}
            max={RANGE}
            step="any"
            value={pos}
            aria-label="Zoom"
            aria-valuetext={percent(value)}
            onPointerDown={() => (dragging.current = true)}
            onPointerUp={() => (dragging.current = false)}
            onChange={(e) => set(toZoom(Number(e.target.value)))}
            // The menu would take the arrow keys to move between items.
            onKeyDown={(e) => e.stopPropagation()}
            className="w-full accent-foreground"
          />
          <div className="relative mx-2 mt-0.5 h-4 text-[10.5px] text-muted-foreground">
            {TICKS.map((t) => (
              <span
                key={t}
                className="absolute -translate-x-1/2 tabular-nums"
                style={{ left: `${(toPos(t) / RANGE) * 100}%` }}
              >
                {percent(t)}
              </span>
            ))}
          </div>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
