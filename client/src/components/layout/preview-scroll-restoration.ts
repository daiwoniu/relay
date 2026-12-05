export interface PreviewScrollPosition { top: number; left: number }

interface PreviewScrollRestorationOptions {
  isContentComplete: () => boolean;
  onRestored?: () => void;
}

/** Restore after lazy content arrives, but stop as soon as the reader takes control. */
export function attachPreviewScrollRestoration(
  element: HTMLElement,
  position: PreviewScrollPosition | (() => PreviewScrollPosition | undefined) | undefined,
  savePosition: (position: PreviewScrollPosition) => void,
  options?: PreviewScrollRestorationOptions,
): () => void {
  let restoring = true;
  const observer = new MutationObserver(() => restore());
  const save = () => { if (!restoring) savePosition({ top: element.scrollTop, left: element.scrollLeft }); };
  const stopRestoring = () => {
    restoring = false;
    observer.disconnect();
  };
  const restore = () => {
    if (!restoring) return;
    const target = typeof position === 'function' ? position() : position;
    if (typeof position === 'function' && !target) return;
    element.scrollTop = target?.top ?? 0;
    element.scrollLeft = target?.left ?? 0;
    if ((element.scrollHeight - element.clientHeight >= (target?.top ?? 0)
      && element.scrollWidth - element.clientWidth >= (target?.left ?? 0)) || options?.isContentComplete()) {
      stopRestoring();
      if (options) save();
      options?.onRestored?.();
    }
  };
  const takeControl = () => {
    const remember = restoring && options !== undefined;
    stopRestoring();
    if (remember) save();
  };
  observer.observe(element, { childList: true, subtree: true, attributes: true, characterData: true });
  restore();
  element.addEventListener('scroll', save, { passive: true });
  const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
  for (const event of inputs) element.addEventListener(event, takeControl, { passive: true });
  return () => {
    stopRestoring();
    element.removeEventListener('scroll', save);
    for (const event of inputs) element.removeEventListener(event, takeControl);
  };
}
