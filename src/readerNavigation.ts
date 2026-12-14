// Reading shortcuts operate on the actual text scroller, not its outer container.
export function readerNavigation(event: KeyboardEvent, target: HTMLTextAreaElement, step: number): boolean {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || target.disabled) return false;
  const direction = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1
    : event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : 0;
  if (!direction) return false;
  event.preventDefault();
  const limit = Math.max(0, target.scrollHeight - target.clientHeight);
  const atEdge = direction > 0 ? target.scrollTop >= limit - 1 : target.scrollTop <= 1;
  if (atEdge && target.dataset.paged === 'true') {
    target.dispatchEvent(new CustomEvent('inkstone:reader-boundary', { detail: { direction } }));
  } else {
    const lineScroll = event.key === 'ArrowUp' || event.key === 'ArrowDown';
    const distance = lineScroll ? step : Math.max(1, target.clientHeight * 0.9);
    const reducedMotion = target.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // Native smooth scrolling replaces its pending destination on each repeat.
    target.scrollBy({ top: direction * distance, behavior: reducedMotion || event.repeat ? 'instant' : 'smooth' });
  }
  return true;
}
