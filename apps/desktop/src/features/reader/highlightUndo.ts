/**
 * Undoing changes to highlights (and comments, which are highlights with
 * a note): adding, recolouring, editing and removing. Each change can be
 * undone from the selection bar, from a short message, or with ⌘Z /
 * Ctrl+Z in the reader.
 */
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import type { Annotation } from "@/lib/ipc";

interface Step {
  /** What it did, for "Undo: …" ("highlight added"). */
  what: string;
  undo: () => void;
}

/** Only highlights: other marks (voice notes, links) carry files and
 * places of their own that saving the mark again would not bring back. */
export const undoable = (a: Annotation) => a.kind === "highlight";

const plural = (n: number, one: string) => (n === 1 ? one : `${n} ${one}s`);

export function useHighlightUndo({
  save,
  remove,
}: {
  save: (a: Annotation) => void;
  remove: (id: string) => void;
}) {
  const steps = useRef<Step[]>([]);
  // Re-renders when the last step changes (its name is on the button).
  const [last, setLast] = useState<string | null>(null);

  const undo = useCallback(() => {
    const step = steps.current.pop();
    setLast(steps.current[steps.current.length - 1]?.what ?? null);
    if (!step) return;
    step.undo();
    toast.dismiss("highlight-undo");
  }, []);

  const push = useCallback(
    (step: Step) => {
      steps.current.push(step);
      if (steps.current.length > 50) steps.current.shift();
      setLast(step.what);
      const message = step.what.charAt(0).toUpperCase() + step.what.slice(1);
      toast(message, {
        id: "highlight-undo",
        duration: 4000,
        action: { label: "Undo", onClick: undo },
      });
    },
    [undo],
  );

  return {
    /** What the next undo would undo, if anything. */
    last,
    undo,
    added: (a: Annotation) =>
      push({ what: a.note ? "comment added" : "highlight added", undo: () => remove(a.id) }),
    removed: (list: Annotation[]) => {
      const kept = list.filter(undoable);
      if (!kept.length) return;
      push({
        what: `${plural(kept.length, "highlight")} removed`,
        undo: () => kept.forEach((a) => save(a)),
      });
    },
    changed: (before: Annotation[], what = "highlight changed") => {
      const kept = before.filter(undoable);
      if (!kept.length) return;
      push({
        what: kept.length === 1 ? what : `${kept.length} highlights changed`,
        undo: () => kept.forEach((a) => save(a)),
      });
    },
  };
}
