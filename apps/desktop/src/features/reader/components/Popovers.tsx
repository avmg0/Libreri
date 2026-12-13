import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  BookA,
  Copy,
  ExternalLink,
  FileText,
  Link2,
  MessageSquarePlus,
  Mic,
  NotebookPen,
  Play,
  Eraser,
  Sigma,
  Trash2,
  Undo2,
} from "lucide-react";
import { MathText } from "@/components/MathText";
import { Button } from "@/components/ui/button";
import { CardOptionsSection } from "@/features/review";
import { DictateButton, VoicePlayer, voiceOf } from "@/features/speech";
import { SpellTextarea } from "@/features/spell";
import type { Annotation, HighlightColor } from "@/lib/ipc";
import { hasMath } from "@/lib/math";
import { platform } from "@/lib/shortcuts";
import { HIGHLIGHT_COLORS, highlightFill } from "@/readers";
import { cn } from "@/lib/utils";
import { LinkCard, formatTime, linkOf, playable } from "../weblinks";

const COLOR_NAME: Record<HighlightColor, string> = {
  yellow: "Yellow",
  green: "Green",
  blue: "Blue",
  pink: "Pink",
};

/** A small card next to a rectangle on screen, kept inside the window. */
export function Floating({
  rect,
  children,
  onClose,
}: {
  rect: DOMRect;
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Placed again whenever the card changes size (a comment box opening)
  // or the window does, so it stays inside the window.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      let left = rect.left + rect.width / 2 - w / 2;
      left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
      let top = rect.bottom + 8;
      if (top + h > window.innerHeight - 8) top = rect.top - h - 8;
      top = Math.max(8, Math.min(top, window.innerHeight - h - 8));
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
    };
    place();
    const resize = new ResizeObserver(place);
    resize.observe(el);
    window.addEventListener("resize", place);
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [rect]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener("keydown", onKey);
    // Wait a tick so the click that opened us does not close us.
    const t = setTimeout(() => window.addEventListener("pointerdown", onDown), 0);
    return () => {
      clearTimeout(t);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [onClose]);
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label="Highlight"
      className="fixed z-50 flex max-h-[calc(100vh-16px)] flex-col gap-2 overflow-y-auto rounded-lg border bg-popover p-1.5 text-popover-foreground shadow-lg"
    >
      {children}
    </div>
  );
}

function Swatches({
  value,
  onPick,
}: {
  value?: HighlightColor | null;
  onPick: (c: HighlightColor) => void;
}) {
  return (
    <div className="flex items-center gap-1" role="radiogroup" aria-label="Highlight colour">
      {HIGHLIGHT_COLORS.map((c, i) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={value === c}
          aria-label={`${COLOR_NAME[c]} (${i + 1})`}
          title={`${COLOR_NAME[c]} (${i + 1})`}
          onClick={() => onPick(c)}
          className={cn(
            "size-7 rounded-md border border-black/10 hover:scale-105",
            value === c && "ring-2 ring-ring ring-offset-1 ring-offset-popover",
          )}
          style={{ background: highlightFill(c, false).replace(/[\d.]+\)$/, "0.75)") }}
        />
      ))}
    </div>
  );
}

/** Shown after selecting text: highlight in a colour, comment, notebook, copy;
 * over highlights, remove them; undo the last change to highlights. */
export function SelectionMenu({
  rect,
  onHighlight,
  removeCount = 0,
  onRemove,
  undoWhat,
  onUndo,
  onComment,
  onNotebook,
  onVoice,
  onLink,
  onLatex,
  onCopy,
  onLookUp,
  onClose,
  notes = true,
}: {
  /** Look up the selected word or name (dictionary, Wikipedia). */
  onLookUp?: () => void;
  rect: DOMRect;
  /** How many highlights the selection touches, and removing them. */
  removeCount?: number;
  onRemove?: () => void;
  /** What undo would undo ("highlight added"), or nothing to undo. */
  undoWhat?: string | null;
  onUndo?: () => void;
  /** Highlights, comments and notes (not for downloads outside the library). */
  notes?: boolean;
  onHighlight: (c: HighlightColor) => void;
  onComment: () => void;
  onNotebook: () => void;
  onVoice: () => void;
  onLink: () => void;
  onLatex: () => void;
  onCopy: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Digits typed into a box (find, go to page, a note) are not colours.
      const t = e.target as HTMLElement | null;
      if (
        t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.tagName === "SELECT" ||
          t.isContentEditable)
      )
        return;
      if ((e.key === "Backspace" || e.key === "Delete") && removeCount && onRemove) {
        e.preventDefault();
        onRemove();
        return;
      }
      const n = Number(e.key);
      if (notes && n >= 1 && n <= 4 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        onHighlight(HIGHLIGHT_COLORS[n - 1]!);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onHighlight, notes, removeCount, onRemove]);
  return (
    <Floating rect={rect} onClose={onClose}>
      <div className="flex items-center gap-1">
        {notes && (
          <>
            <Swatches onPick={onHighlight} />
            {removeCount > 0 && onRemove && (
              <Button
                variant="ghost"
                size="icon"
                className="text-red-500 hover:text-red-600 dark:text-red-400"
                aria-label={
                  removeCount === 1 ? "Remove highlight" : `Remove ${removeCount} highlights`
                }
                title={`${removeCount === 1 ? "Remove highlight" : `Remove ${removeCount} highlights`} (⌫)`}
                onClick={onRemove}
              >
                <Eraser />
              </Button>
            )}
            <div className="mx-0.5 h-6 w-px bg-border" />
            <Button
              variant="ghost"
              size="icon"
              aria-label="Highlight and comment"
              title="Comment"
              onClick={onComment}
            >
              <MessageSquarePlus />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Add to notebook"
              title="Add to notebook"
              onClick={onNotebook}
            >
              <NotebookPen />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Record a voice note about this"
              title="Voice note"
              onClick={onVoice}
            >
              <Mic />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Link a web page or video to this"
              title="Link a web page, video or recording"
              onClick={onLink}
            >
              <Link2 />
            </Button>
          </>
        )}
        {onLookUp && (
          <Button
            variant="ghost"
            size="icon"
            aria-label="Look up"
            title="Look up in a dictionary and Wikipedia"
            onClick={onLookUp}
          >
            <BookA />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          aria-label="Copy as LaTeX"
          title="Copy maths as LaTeX"
          onClick={onLatex}
        >
          <Sigma />
        </Button>
        <Button variant="ghost" size="icon" aria-label="Copy" title="Copy" onClick={onCopy}>
          <Copy />
        </Button>
        {notes && onUndo && (
          <>
            <div className="mx-0.5 h-6 w-px bg-border" />
            <UndoButton what={undoWhat ?? null} onUndo={onUndo} />
          </>
        )}
      </div>
    </Floating>
  );
}

const UNDO_KEYS = platform === "mac" ? "⌘Z" : "Ctrl+Z";

/** Undo the last change to highlights, saying what it was. */
function UndoButton({ what, onUndo }: { what: string | null; onUndo: () => void }) {
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={what ? `Undo: ${what}` : "Nothing to undo"}
      title={what ? `Undo: ${what} (${UNDO_KEYS})` : "Nothing to undo"}
      disabled={!what}
      onClick={onUndo}
    >
      <Undo2 />
    </Button>
  );
}

/** Shown when clicking a highlight: colour, comment, notebook, delete. */
export function AnnotationMenu({
  annotation,
  rect,
  startEditing,
  onChange,
  onNotebook,
  onDelete,
  onClose,
  lang,
  onLink,
  undoWhat,
  onUndo,
}: {
  /** What undo would undo, and undoing it (see SelectionMenu). */
  undoWhat?: string | null;
  onUndo?: () => void;
  annotation: Annotation;
  rect: DOMRect;
  startEditing: boolean;
  lang?: string | null;
  onChange: (a: Annotation) => void;
  onNotebook: (a: Annotation) => void;
  onDelete: (a: Annotation) => void;
  onClose: () => void;
  /** Links: play, open, or read the offline copy. */
  onLink?: (a: Annotation, what: "play" | "open" | "copy") => void;
}) {
  const [note, setNote] = useState(annotation.note ?? "");
  const link = annotation.kind === "link" ? linkOf(annotation.locator) : null;
  const voice = annotation.kind === "voice" ? voiceOf(annotation.locator) : null;
  // A saved comment is shown with its maths drawn; clicking it edits it.
  const [editing, setEditing] = useState(startEditing || annotation.kind === "voice");
  const box = useRef<HTMLTextAreaElement>(null);
  const commit = () => {
    if ((annotation.note ?? "") !== note.trim())
      onChange({ ...annotation, note: note.trim() || null });
  };
  return (
    <Floating
      rect={rect}
      onClose={() => {
        commit();
        onClose();
      }}
    >
      {link && (
        <div className="flex w-72 flex-col gap-1.5 p-1">
          <LinkCard link={link} />
          <div className="flex flex-wrap gap-1.5">
            {playable(link) ? (
              <Button size="sm" onClick={() => onLink?.(annotation, "play")}>
                <Play /> Play{link.start ? ` from ${formatTime(link.start)}` : ""}
              </Button>
            ) : (
              <Button size="sm" onClick={() => onLink?.(annotation, "open")}>
                <ExternalLink /> {link.kind === "book" ? "Open the book" : "Open in browser"}
              </Button>
            )}
            {link.copy && (
              <Button variant="outline" size="sm" onClick={() => onLink?.(annotation, "copy")}>
                <FileText /> Offline copy
              </Button>
            )}
          </div>
        </div>
      )}
      <div className="flex items-center gap-1">
        {!link && (
          <>
            <Swatches
              value={annotation.color}
              onPick={(color) => onChange({ ...annotation, color })}
            />
            <div className="mx-0.5 h-6 w-px bg-border" />
          </>
        )}
        <Button
          variant="ghost"
          size="icon"
          aria-label="Comment"
          aria-pressed={editing}
          onClick={() => setEditing(true)}
        >
          <MessageSquarePlus />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Add to notebook"
          onClick={() => onNotebook(annotation)}
        >
          <NotebookPen />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label={voice ? "Delete voice note" : link ? "Delete link" : "Delete highlight"}
          className="text-destructive"
          onClick={() => onDelete(annotation)}
        >
          <Trash2 />
        </Button>
        {onUndo && (
          <>
            <div className="mx-0.5 h-6 w-px bg-border" />
            <UndoButton what={undoWhat ?? null} onUndo={onUndo} />
          </>
        )}
      </div>
      {voice && <VoicePlayer path={voice} className="mt-1 w-64" />}
      {!editing && note.trim() && (
        <button
          type="button"
          title="Edit the comment"
          onClick={() => setEditing(true)}
          className="mt-1 w-64 rounded-md bg-muted px-2 py-1.5 text-left text-[13px] leading-relaxed hover:bg-muted/70"
        >
          <MathText text={note} />
        </button>
      )}
      {editing && (
        <div className="flex w-64 flex-col gap-1.5 px-0.5 pb-0.5">
          <SpellTextarea
            ref={box}
            bookId={annotation.bookId}
            autoFocus={!voice}
            rows={3}
            aria-label={voice ? "What was said" : "Comment"}
            placeholder={voice ? "What was said (not written down)" : "Write a comment…"}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                commit();
                onClose();
              }
            }}
            className="min-h-16 text-[13px]"
          />
          {!voice && hasMath(note) && (
            <div
              aria-label="Preview"
              className="max-h-40 overflow-auto rounded-md border bg-background px-2 py-1.5 text-[13px] leading-relaxed"
            >
              <MathText text={note} />
            </div>
          )}
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-0.5">
              <DictateButton target={box} lang={lang} className="size-7" />
              {!voice && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7"
                  aria-label="Insert a formula"
                  title="Insert a formula: $x^2$ in a line, $$x^2$$ on its own"
                  onClick={() => {
                    const el = box.current;
                    const at = el?.selectionStart ?? note.length;
                    const end = el?.selectionEnd ?? at;
                    const picked = note.slice(at, end);
                    setNote(note.slice(0, at) + `$${picked}$` + note.slice(end));
                    requestAnimationFrame(() => {
                      el?.focus();
                      el?.setSelectionRange(at + 1, at + 1 + picked.length);
                    });
                  }}
                >
                  <Sigma />
                </Button>
              )}
            </span>
            <Button
              size="sm"
              onClick={() => {
                commit();
                onClose();
              }}
            >
              Save
            </Button>
          </div>
        </div>
      )}
      <CardOptionsSection annotation={annotation} />
    </Floating>
  );
}
