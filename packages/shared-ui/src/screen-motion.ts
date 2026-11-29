/** Capture the visible layout before a screen change. Call the result after the synchronous commit. */
export function captureScreen(container: HTMLElement) {
  const window = container.ownerDocument.defaultView;
  const panel = container.firstElementChild;
  if (!panel?.animate || !window?.matchMedia?.("(prefers-reduced-motion: no-preference)").matches)
    return;

  const height = panel.getBoundingClientRect().height;
  const positions = readPositions(container, window.innerHeight);
  for (const animation of container.getAnimations({ subtree: true })) {
    if (animation.id === "dz-layout") animation.cancel();
  }

  return () => {
    const next = container.firstElementChild;
    if (!next || !height) return;
    const nextHeight = next.getBoundingClientRect().height;
    const timing = {
      id: "dz-layout",
      duration: 220,
      easing:
        window.getComputedStyle(container).getPropertyValue("--dz-motion-ease").trim() ||
        "ease-out",
    };
    if (nextHeight && Math.abs(height - nextHeight) >= 1) {
      next.animate(
        [
          { blockSize: `${height}px`, overflow: "clip" },
          { blockSize: `${nextHeight}px`, overflow: "clip" },
        ],
        timing,
      );
    }
    // Measure after sizing the panel so flex alignment and document centering are accounted for.
    for (const [name, { element, rect }] of readPositions(container, window.innerHeight)) {
      const previous = positions.get(name);
      if (!previous) continue;
      const dx = previous.rect.left - rect.left;
      const dy = previous.rect.top - rect.top;
      if (Math.abs(dx) + Math.abs(dy) >= 1)
        element.animate([{ translate: `${dx}px ${dy}px` }, { translate: "none" }], timing);
    }
  };
}

function readPositions(container: HTMLElement, viewportHeight: number) {
  const positions = new Map<string, { element: HTMLElement; rect: DOMRect }>();
  for (const element of container.querySelectorAll<HTMLElement>("[data-dz-anchor]")) {
    const rect = element.getBoundingClientRect();
    const name = element.dataset.dzAnchor;
    if (name && rect.width && rect.bottom > 0 && rect.top < viewportHeight && !positions.has(name))
      positions.set(name, { element, rect });
  }
  return positions;
}

export function setDialogOrigin(host: HTMLElement, trigger: HTMLElement | null) {
  if (!trigger || trigger === host.ownerDocument.body) return;
  const rect = trigger.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  host.style.setProperty("--dz-origin-x", `${rect.left + rect.width / 2}px`);
  host.style.setProperty("--dz-origin-y", `${rect.top + rect.height / 2}px`);
  host.style.setProperty("--dz-origin-width", `${rect.width}px`);
  host.style.setProperty("--dz-origin-height", `${rect.height}px`);
}
