/** Focus when a dialog closes, for one whose opening button may be gone by then. */

import { useRef } from "react";

/**
 * Handlers for a dialog's content: focus goes back to what opened it, or to
 * the element with `fallbackId` when that is no longer there.
 */
export function useReturnFocus(fallbackId: string) {
  const opener = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus: () => {
      opener.current = document.activeElement as HTMLElement | null;
    },
    onCloseAutoFocus: (event: Event) => {
      event.preventDefault();
      // Some browsers do not focus a clicked button: the opener is the body then.
      const usable = opener.current?.isConnected && opener.current !== document.body;
      (usable ? opener.current : document.getElementById(fallbackId))?.focus();
    },
  };
}
