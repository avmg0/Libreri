import { useMemo, useState } from "react";
import katex from "katex";
import { Copy, Image, NotebookPen, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import type { Untrusted } from "@/readers";
import { Floating } from "./Popovers";

const WHY: Record<Untrusted, string> = {
  scan: "This page is a scan",
  fonts: "This PDF doesn't say what some of its maths characters are",
};

/**
 * A formula as LaTeX: shown with a live preview so it can be
 * checked and corrected, then copied or added to the notebook.
 */
export function MathPopover({
  latex: initial,
  rect,
  from,
  untrusted,
  onPicture,
  onText,
  onGetReader,
  readerDownloaded,
  readerSizeMb,
  onNotebook,
  onClose,
}: {
  latex: string;
  rect: DOMRect;
  /** The book's own maths (exact), rebuilt from a page's text, or read
   * from a picture by the maths model (both best attempts). */
  from: "book" | "text" | "picture";
  /** Why the page's text could not be trusted for this formula. */
  untrusted?: Untrusted | null;
  /** Reads the same place with the maths model instead (when it is on). */
  onPicture?: () => void;
  /** Read from the picture because the text could not be trusted: goes
   * back to what the text gave. */
  onText?: () => void;
  /** The text could not be trusted and the maths model is not ready:
   * opens Settings › Writing, where it is. */
  onGetReader?: () => void;
  /** The maths model is downloaded (only turned off). */
  readerDownloaded?: boolean;
  readerSizeMb?: number;
  onNotebook: (block: string) => void;
  onClose: () => void;
}) {
  const [latex, setLatex] = useState(initial);
  const preview = useMemo(() => {
    try {
      return katex.renderToString(latex, {
        displayMode: true,
        throwOnError: true,
        strict: "ignore",
      });
    } catch (e) {
      return `<span class="text-destructive text-[12px]">${String((e as Error).message ?? e)
        .replace(/</g, "&lt;")
        .slice(0, 160)}</span>`;
    }
  }, [latex]);
  const copy = (text: string, what: string) =>
    void navigator.clipboard.writeText(text).then(
      () => toast.success(`${what} copied`),
      () => toast.error("Could not copy"),
    );

  return (
    <Floating rect={rect} onClose={onClose}>
      <div className="flex w-[26rem] max-w-[90vw] flex-col gap-2 p-1">
        {from === "picture" && untrusted && (
          <span className="flex w-max items-center gap-1.5 rounded-full border px-2 py-px text-[11px]">
            <Image className="size-3" aria-hidden /> Read from the picture
          </span>
        )}
        <div
          className="max-h-40 overflow-auto rounded-md border bg-background px-2 py-1"
          // KaTeX output of the person's own LaTeX (trust: false, no HTML).
          dangerouslySetInnerHTML={{ __html: preview }}
        />
        <Textarea
          aria-label="LaTeX"
          rows={3}
          spellCheck={false}
          value={latex}
          onChange={(e) => setLatex(e.target.value)}
          className="min-h-16 font-mono text-[12.5px]"
        />
        {from === "text" && untrusted && (
          <p className="flex gap-2 rounded-md border border-amber-600/40 bg-amber-500/10 px-2.5 py-1.5 text-[12px] text-amber-800 dark:text-amber-200">
            <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
            <span>
              {WHY[untrusted]}, so parts of this are likely wrong. The maths reader reads them from
              the picture instead.
              {onGetReader && (
                <>
                  {" "}
                  <button type="button" className="underline" onClick={onGetReader}>
                    {readerDownloaded
                      ? "Turn on the maths reader"
                      : `Get the maths reader${readerSizeMb ? ` (${readerSizeMb} MB)` : ""}`}
                  </button>
                </>
              )}
            </span>
          </p>
        )}
        {from === "text" && !untrusted && (
          <p className="text-[12px] text-muted-foreground">
            Rebuilt from the characters on the page and where they sit. Roots, bars and other drawn
            lines are not text, so check it against the preview.
            {onPicture && (
              <>
                {" "}
                <button
                  type="button"
                  className="underline hover:text-foreground"
                  onClick={onPicture}
                >
                  Read it from the picture instead
                </button>
              </>
            )}
          </p>
        )}
        {from === "picture" && (
          <p className="text-[12px] text-muted-foreground">
            {untrusted
              ? `${WHY[untrusted]}, so the formula was read from the picture of the page. Check it against the preview.`
              : "Read from the picture by the maths model: check it against the page and the preview."}
            {onText && (
              <>
                {" "}
                <button type="button" className="underline hover:text-foreground" onClick={onText}>
                  Use the page's text instead
                </button>
              </>
            )}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-1.5">
          <Button variant="ghost" size="sm" onClick={() => onNotebook(`$$\n${latex}\n$$`)}>
            <NotebookPen /> Add to notebook
          </Button>
          <Button variant="outline" size="sm" onClick={() => copy(`$${latex}$`, "LaTeX with $…$")}>
            Copy as $…$
          </Button>
          <Button size="sm" onClick={() => copy(latex, "LaTeX")}>
            <Copy /> Copy LaTeX
          </Button>
        </div>
      </div>
    </Floating>
  );
}
