/**
 * Scroll `container` sideways so `child` sits in its horizontal centre.
 *
 * Unlike `Element.scrollIntoView`, this never scrolls the page or any other
 * ancestor. That matters on phones: the URL bar showing or hiding while the
 * user scrolls fires `resize`, and a `scrollIntoView` from a resize handler
 * would yank the page back to the top where the tab row lives.
 */
export function centerHorizontally(container: HTMLElement, child: Element): void {
  const box = container.getBoundingClientRect();
  const item = child.getBoundingClientRect();
  const delta = item.left + item.width / 2 - (box.left + box.width / 2);
  if (Math.abs(delta) < 1) return;
  const max = Math.max(0, container.scrollWidth - container.clientWidth);
  container.scrollLeft = Math.min(max, Math.max(0, container.scrollLeft + delta));
}
