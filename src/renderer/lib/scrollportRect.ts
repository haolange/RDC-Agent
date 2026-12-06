/** The area of an element's containers that is actually on screen. */
export interface VisibleArea {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const CLIPPING = /(auto|scroll|hidden|clip)/;

/** Every ancestor that clips its content, nearest first: what a window capture of the element is bounded by. */
export function clippingAncestors(element: Element): HTMLElement[] {
  const found: HTMLElement[] = [];
  for (let node = element.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (CLIPPING.test(`${style.overflowX} ${style.overflowY}`)) found.push(node);
  }
  return found;
}

/**
 * The part of the window where the element can be seen: the viewport cut down by each clipping ancestor's client box.
 * A block shown inside a scrolling panel is bounded by that panel, not by the whole window.
 */
export function scrollportRect(element: Element): VisibleArea {
  const area: VisibleArea = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  for (const ancestor of clippingAncestors(element)) {
    const box = ancestor.getBoundingClientRect();
    const left = box.left + ancestor.clientLeft;
    const top = box.top + ancestor.clientTop;
    area.left = Math.max(area.left, left);
    area.top = Math.max(area.top, top);
    area.right = Math.min(area.right, left + ancestor.clientWidth);
    area.bottom = Math.min(area.bottom, top + ancestor.clientHeight);
  }
  return area;
}
