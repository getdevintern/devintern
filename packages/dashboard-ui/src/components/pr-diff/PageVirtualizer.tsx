import { Virtualizer } from "@pierre/diffs";
import { VirtualizerContext } from "@pierre/diffs/react";
import { useCallback, useMemo } from "react";
import type { ReactNode } from "react";

/**
 * Renders only the diff lines near the viewport, following the page's own
 * scroll. `<Virtualizer>` from `@pierre/diffs/react` would add a second scroll
 * container, so this attaches the same engine to the document instead.
 */
export function PageVirtualizer({ children }: { children: ReactNode }) {
  const virtualizer = useMemo(() => new Virtualizer(), []);
  // A ref, not an effect: it follows the diffs' own refs, as the library expects.
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      if (node) virtualizer.setup(document);
      else virtualizer.cleanUp();
    },
    [virtualizer],
  );
  return (
    <VirtualizerContext.Provider value={virtualizer}>
      <div ref={attach}>{children}</div>
    </VirtualizerContext.Provider>
  );
}
