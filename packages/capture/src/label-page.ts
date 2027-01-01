import type { DatasetElement, ElementState, PageGroundTruth, ScreenState, WebappRole } from "./types.js";

/**
 * Label whatever page is loaded from its HTML tags and ARIA roles.
 *
 * Runs inside the browser through `page.evaluate`, so it must not use anything
 * from module scope.
 */
export function labelPage(): PageGroundTruth {
  type Rect = { x1: number; y1: number; x2: number; y2: number };
  const MIN_SIZE = 6;
  const MIN_VISIBLE = 0.4;

  const area = (r: Rect) => Math.max(0, r.x2 - r.x1) * Math.max(0, r.y2 - r.y1);
  const clip = (a: Rect, b: Rect): Rect => ({
    x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1), x2: Math.min(a.x2, b.x2), y2: Math.min(a.y2, b.y2),
  });
  const rectOf = (el: Element): Rect => {
    const r = el.getBoundingClientRect();
    return { x1: r.left, y1: r.top, x2: r.right, y2: r.bottom };
  };
  const viewport: Rect = { x1: 0, y1: 0, x2: innerWidth, y2: innerHeight };
  const viewportArea = area(viewport);
  const { body, documentElement } = document;

  /**
   * Remember the answer per element. Nothing on the page changes while this function runs, so every
   * style, box and ancestor walk has to be read only once.
   */
  const memo = <T>(read: (el: Element) => T) => {
    const known = new Map<Element, T>();
    return (el: Element): T => {
      let value = known.get(el);
      if (value === undefined && !known.has(el)) known.set(el, (value = read(el)));
      return value as T;
    };
  };
  const styleOf = memo((el) => getComputedStyle(el));

  /** Walk every element, including open shadow roots, in document order. */
  const all: Element[] = [];
  let hasShadow = false;
  const walk = (root: Document | ShadowRoot) => {
    for (const el of root.querySelectorAll("*")) {
      all.push(el);
      if (el.shadowRoot) {
        hasShadow = true;
        walk(el.shadowRoot);
      }
    }
  };
  walk(document);

  /** Parent in the rendered tree, stepping out of shadow roots. */
  const parentOf = memo((el): Element | null => {
    if (!hasShadow) return el.parentElement;
    if (el.assignedSlot) return el.assignedSlot;
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode();
    return root instanceof ShadowRoot ? root.host : null;
  });
  const contains = (outer: Element, inner: Element): boolean => {
    // A light DOM ancestor is one in the rendered tree too. Only shadow roots add others.
    if (outer.contains(inner)) return true;
    if (hasShadow) for (let el: Element | null = inner; el; el = parentOf(el)) if (el === outer) return true;
    return false;
  };

  const isModal = (el: Element) => el instanceof HTMLDialogElement && el.matches(":modal");
  /** Drawn above the page, so its ancestors neither clip nor fade it. */
  const inTopLayer = (el: Element) => isModal(el) || (el.hasAttribute("popover") && el.matches(":popover-open"));
  /**
   * Like `memo`, for answers an element shares with its parent: `own` returns undefined to pass the
   * parent's on, or `root` without a parent. A loop, because pages can nest deeper than the call stack.
   */
  const inherited = <T>(root: T, own: (el: Element) => T | undefined) => {
    const known = new Map<Element, T>();
    return (el: Element): T => {
      const path: Element[] = [];
      let value: T | undefined;
      for (let node: Element | null = el; node; node = parentOf(node)) {
        value = known.get(node);
        if (value !== undefined) break;
        path.push(node);
        value = own(node);
        if (value !== undefined) break;
      }
      const answer = value === undefined ? root : value;
      for (const node of path) known.set(node, answer);
      return answer;
    };
  };
  // A modal dialog stays usable inside an inert parent. A popover does not.
  const isInert = inherited(false, (el) => (el.hasAttribute("inert") ? true : isModal(el) ? false : undefined));
  const isFloating = inherited(false, (el) => (el === body ? false : styleOf(el).position === "fixed" ? true : undefined));
  const isAriaHidden = inherited(false, (el) => (attr(el, "aria-hidden") === "true" ? true : undefined));

  const attr = (el: Element, name: string) => el.getAttribute(name)?.trim().toLowerCase() ?? "";
  const hasClass = (classes: string[], pattern: RegExp) => classes.some((name) => pattern.test(name));

  const isOpaque = memo((el): boolean => {
    if (el instanceof HTMLImageElement || el instanceof HTMLVideoElement) return true;
    const style = styleOf(el);
    if (Number(style.opacity) < 0.9) return false;
    if (style.backgroundImage.includes("url(")) return true;
    const color = style.backgroundColor;
    if (color === "transparent") return false;
    const alpha = /^rgba\(.*,\s*([\d.]+)\)$/.exec(color) ?? /\/\s*([\d.]+)\)$/.exec(color);
    return alpha === null || Number(alpha[1]) > 0.9;
  });

  /** Whether `el` is drawn upright and at its own size, so its client rects are its real outline. */
  const isUpright = inherited(true, (el) => {
    const style = styleOf(el);
    const moved = style.transform === "none" || /^matrix\(1, 0, 0, 1, /.test(style.transform);
    const plain = moved && style.rotate === "none" && style.scale === "none" && style.offsetPath === "none" &&
      style.transformStyle !== "preserve-3d" && Number(style.zoom || 1) === 1;
    return plain ? undefined : false;
  });
  /**
   * Boxes in which a hit on `el` by `elementFromPoint` is sure to be in `elementsFromPoint` too, with
   * only descendants of `el` above it. Null when there is no such promise.
   *
   * The two differ: only the first counts text that sticks out of its box, or that floats and
   * neighbours are drawn over, and they disagree on image maps, `display: contents` and 3D scenes.
   */
  const solidBoxes = memo((el): { boxes: Rect[]; radius: number } | null => {
    // A hit on the backdrop counts as one on its dialog, and it lies directly below that dialog.
    if (inTopLayer(el)) {
      const { display, visibility, pointerEvents, position, left, top, width, height, transform, rotate, scale, translate, borderRadius, clipPath } =
        getComputedStyle(el, "::backdrop");
      const plain = display === "block" && visibility === "visible" && pointerEvents === "auto" && position === "fixed" && borderRadius === "0px" &&
        [transform, rotate, scale, translate, clipPath].every((value) => value === "none");
      if (plain && left === "0px" && top === "0px" && parseFloat(width) >= viewport.x2 && parseFloat(height) >= viewport.y2) {
        return { boxes: [{ x1: -1, y1: -1, x2: viewport.x2 + 1, y2: viewport.y2 + 1 }], radius: 0 };
      }
    }
    if (el.shadowRoot || el instanceof HTMLAreaElement || !isUpright(el)) return null;
    const style = styleOf(el);
    // Nothing from outside is drawn between the text and the background of these.
    const parent = parentOf(el);
    const atomic = /^inline(-block|-flex|-grid)?$/.test(style.display) || /^(absolute|fixed)$/.test(style.position) ||
      (style.display !== "contents" && parent !== null && /^(inline-)?(flex|grid)$/.test(styleOf(parent).display));
    if (!atomic) return null;
    const boxes = [...el.getClientRects()].map((r) => ({ x1: r.left, y1: r.top, x2: r.right, y2: r.bottom }));
    const radii = style.borderRadius;
    if (radii.includes("%")) return null;
    let radius = Math.max(...radii.split(/[\s/]+/).map(parseFloat));
    // One radius for all corners never reaches past the middle, whatever its size.
    if (/^\S+$/.test(radii)) radius = Math.min(radius, ...boxes.map((r) => Math.min(r.x2 - r.x1, r.y2 - r.y1) / 2));
    return { boxes, radius };
  });
  const isSolidAt = (el: Element, x: number, y: number): boolean => {
    const solid = solidBoxes(el);
    return solid !== null && solid.boxes.some(({ x1, y1, x2, y2 }) => {
      // Boxes are snapped to whole pixels before they are hit, so stay a pixel away from the outline.
      if (x < x1 + 1 || x > x2 - 1 || y < y1 + 1 || y > y2 - 1) return false;
      // Distance into the square around a corner, where the outline curves.
      const dx = Math.max(solid.radius - (x - x1), solid.radius - (x2 - x));
      const dy = Math.max(solid.radius - (y - y1), solid.radius - (y2 - y));
      return dx <= 0 || dy <= 0 || Math.hypot(dx, dy) <= solid.radius - 1;
    });
  };

  /**
   * The answer of `showsAt` when the top element alone settles it, which is much cheaper to find than
   * the whole stack. Otherwise "covered" below something translucent, or "unsure".
   */
  function topShows(el: Element, x: number, y: number): boolean | "covered" | "unsure" {
    const top = document.elementFromPoint(x, y);
    if (!top) return "unsure";
    const shown = contains(el, top);
    if (!shown) {
      if (contains(top, el)) return "unsure";
      if (!isOpaque(top)) return "covered";
    }
    return isSolidAt(top, x, y) ? shown : "unsure";
  }

  /** Is `el` what a person sees at this point? A translucent backdrop on top does not hide it. */
  function showsAt(el: Element, x: number, y: number): boolean {
    let stack = document.elementsFromPoint(x, y);
    // elementsFromPoint stops at shadow hosts, so open each host on the way to `el`.
    for (let i = 0; hasShadow && i < stack.length; i++) {
      const layer = stack[i]!;
      if (layer.shadowRoot && layer !== el && contains(layer, el)) {
        const inner = layer.shadowRoot.elementsFromPoint(x, y).filter((node) => node.getRootNode() === layer.shadowRoot);
        if (inner.length) stack = [...stack.slice(0, i), ...inner, ...stack.slice(i + 1)];
      }
    }
    for (const layer of stack) {
      // Reaching an ancestor counts too: disabled or inert elements never appear in the stack.
      if (contains(el, layer) || contains(layer, el)) return true;
      if (isOpaque(layer)) return false;
    }
    return false;
  }

  interface Surroundings {
    /** What the scroll containers around it leave visible. Null when nothing clips it. */
    clip: Rect | null;
    /** Opacity of every translucent ancestor, nearest first. */
    fades: number[];
  }
  const open: Surroundings = { clip: null, fades: [] };
  const known = new Map<Element, Surroundings>();
  /** How the ancestors of `el` clip and fade it. */
  function surroundings(el: Element): Surroundings {
    const path: Element[] = [];
    let node: Element | null = el;
    let around: Surroundings | undefined;
    for (; node && !(around = known.get(node)); node = parentOf(node)) path.push(node);
    around ??= open;
    // `around` belongs to the parent of `child`, which is all that has to be combined with the parent itself.
    for (let i = path.length - 1; i >= 0; i--) {
      const child = path[i]!;
      const parent = parentOf(child);
      if (!parent || inTopLayer(child)) {
        around = open;
      } else {
        const style = styleOf(parent);
        const opacity = Number(style.opacity);
        const fades: number[] = opacity === 1 ? around.fades : [opacity, ...around.fades];
        let clipped: Rect | null = around.clip;
        // The page itself scrolls through <html> and <body>, but can still be faded out with them.
        if (parent !== body && parent !== documentElement) {
          // Fixed elements escape the scroll containers around them.
          if (style.position === "fixed") clipped = null;
          if (!/^(visible|contents)$/.test(style.overflow)) clipped = clipped ? clip(rectOf(parent), clipped) : rectOf(parent);
        }
        around = fades === around.fades && clipped === around.clip ? around : { clip: clipped, fades };
      }
      known.set(child, around);
    }
    return around;
  }

  /**
   * The box of a spinner as if it were not turned. The client rect of a square at 45 degrees has twice
   * its area, although the ring in it looks the same at any angle. Turning keeps the centre in place.
   * Only its own rotation is left out: what is around it scales the ring along the axes of the page.
   */
  function unrotatedRect(el: Element): Rect {
    const rect = rectOf(el);
    // Without a box there are no pixels to resolve a transform in percent with.
    if (!area(rect) || isUpright(el)) return rect;
    let matrix = new DOMMatrix();
    /** The same without the rotation of `el` itself. */
    let upright = new DOMMatrix();
    for (let node: Element | null = el; node; node = inTopLayer(node) ? null : parentOf(node)) {
      const { display, transform, rotate, scale } = styleOf(node);
      // Inline boxes are not transformed, whatever their style says. Shapes in an SVG are.
      if (display === "contents" || (display === "inline" && node instanceof HTMLElement)) continue;
      const turn = rotate.split(" ");
      const axis = turn.length === 1 ? "rotate(" : turn.length === 2 ? `rotate${turn[0]!.toUpperCase()}(` : `rotate3d(${turn.slice(0, 3)},`;
      const turned = new DOMMatrix(rotate === "none" ? "" : `${axis}${turn.at(-1)})`);
      const scaled = new DOMMatrix(scale === "none" ? "" : `scale(${scale.split(" ").slice(0, 2)})`);
      const transformed = new DOMMatrix(transform === "none" ? "" : transform);
      matrix = turned.multiply(scaled).multiply(transformed).multiply(matrix);
      if (node === el) upright = scaled.scale(Math.hypot(transformed.a, transformed.b), Math.hypot(transformed.c, transformed.d));
      else upright = turned.multiply(scaled).multiply(transformed).multiply(upright);
    }
    const { a, b, c, d } = matrix;
    if (Math.abs(b) < 1e-3 && Math.abs(c) < 1e-3) return rect;

    let width: number;
    let height: number;
    if (el instanceof HTMLElement) [width, height] = [el.offsetWidth, el.offsetHeight];
    else {
      const style = styleOf(el);
      [width, height] = [parseFloat(style.width), parseFloat(style.height)];
      // Shapes have no CSS size.
      if (!(width > 0 && height > 0) && el instanceof SVGGraphicsElement) ({ width, height } = el.getBBox());
    }
    if (!(width > 0 && height > 0)) return rect;
    // How large the turned box should be, against how large it is, adds what the matrix lacks: zoom and the viewBox of an SVG.
    const turned = Math.abs(a) * width + Math.abs(c) * height + Math.abs(b) * width + Math.abs(d) * height;
    const unit = (rect.x2 - rect.x1 + rect.y2 - rect.y1) / turned / 2;
    // The ring is an ellipse, and this is how far one reaches along each axis of the page.
    const dx = Math.hypot(upright.a * width, upright.c * height) * unit;
    const dy = Math.hypot(upright.b * width, upright.d * height) * unit;
    const [x, y] = [(rect.x1 + rect.x2) / 2, (rect.y1 + rect.y2) / 2];
    return { x1: x - dx, y1: y - dy, x2: x + dx, y2: y + dy };
  }

  /** The part of `el` that is on the screen, whatever is drawn over it. Null when that is too little. */
  function drawnRect(el: Element, ignoreOpacity = false, full = rectOf(el)): Rect | null {
    let rect = clip(full, viewport);
    const tooSmall = () =>
      rect.x2 - rect.x1 < MIN_SIZE || rect.y2 - rect.y1 < MIN_SIZE || area(rect) < area(full) * MIN_VISIBLE;
    // Clipping only shrinks it, so most elements outside the viewport can stop before any style is read.
    if (tooSmall()) return null;
    const style = styleOf(el);
    if (style.visibility !== "visible" || style.display === "none") return null;
    const around = surroundings(el);
    let opacity = ignoreOpacity ? 1 : Number(style.opacity);
    for (const fade of around.fades) opacity *= fade;
    if (opacity < 0.1) return null;
    if (around.clip && style.position !== "fixed") {
      rect = clip(rect, around.clip);
      if (tooSmall()) return null;
    }
    return rect;
  }

  const STEPS = [0.1, 0.3, 0.5, 0.7, 0.9];
  const POINTS = STEPS.length * STEPS.length;
  function visibleRect(el: Element, ignoreOpacity = false, full = rectOf(el)): Rect | null {
    const rect = drawnRect(el, ignoreOpacity, full);
    if (!rect) return null;
    let hits = 0;
    let left = POINTS;
    /** Returns true when the points that are left cannot change the answer. */
    const count = (shown: boolean) => {
      left--;
      if (shown) hits++;
      return hits / POINTS >= MIN_VISIBLE || (hits + left) / POINTS < MIN_VISIBLE;
    };
    const unsure: [number, number][] = [];
    let covered = false;
    for (const fx of STEPS) {
      for (const fy of STEPS) {
        const x = rect.x1 + (rect.x2 - rect.x1) * fx;
        const y = rect.y1 + (rect.y2 - rect.y1) * fy;
        // An overlay usually covers the other points too, so go straight to the whole stack there.
        const shown: boolean | "covered" | "unsure" = covered ? "covered" : topShows(el, x, y);
        covered = shown === "covered";
        if (shown === "unsure") unsure.push([x, y]);
        else if (count(shown === "covered" ? showsAt(el, x, y) : shown)) return hits / POINTS >= MIN_VISIBLE ? rect : null;
      }
    }
    for (const [x, y] of unsure) if (count(showsAt(el, x, y))) break;
    return hits / POINTS >= MIN_VISIBLE ? rect : null;
  }

  const labelText = memo((el): string => {
    const labelledBy = () =>
      (el.getAttribute("aria-labelledby") ?? "")
        .split(/\s+/)
        .filter(Boolean)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");
    const isInput = el instanceof HTMLInputElement;
    // Typed values can be private, so only button captions are read from `value`.
    const caption = () => (isInput && /^(submit|button|reset)$/.test(el.type) ? el.value : "");
    const captionOf = (label?: HTMLLabelElement) =>
      label ? label.innerText.trim() || label.getAttribute("aria-label") || label.getAttribute("title") : "";
    const label = () =>
      isInput || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? captionOf(el.labels?.[0]) : "";
    // What a button says itself is what people see on it, so its label comes second.
    const buttonLabel = () => (el instanceof HTMLButtonElement ? captionOf(el.labels[0]) : "");
    const inner = () => (el instanceof HTMLElement && !(el instanceof HTMLSelectElement) && !isInput ? el.innerText : "");
    const text = el.getAttribute("aria-label") || labelledBy() || caption() || label() || el.getAttribute("placeholder") || inner() || buttonLabel() || el.getAttribute("title") || el.getAttribute("alt") || "";
    return text.replace(/\s+/g, " ").trim().slice(0, 80);
  });

  const classesOf = (el: Element): string[] => {
    const value = el.getAttribute("class");
    return value ? value.toLowerCase().split(/\s+/) : [];
  };
  /** Whether `el` has hardly any text. The <title> of a drawing is not shown, so it does not count. */
  const isWordless = (el: Element) => {
    let length = el.textContent!.trim().length;
    if (length >= 20) for (const title of el.querySelectorAll("svg title")) length -= title.textContent!.length;
    return length < 20;
  };
  /**
   * A class such as `cds--loading`. Unlike "spinner", the word is also used for the state of a control
   * (`ant-btn ant-btn-loading`, `is-loading`) and for the area around an indicator, which are not spinners.
   */
  const isLoadingMark = (el: Element, classes: string[]): boolean => {
    const names = classes.filter((name) => name.endsWith("loading") && /^(?!(is|has|not?|lazy)[-_]).*[^-_][-_]+loading$/.test(name));
    if (!names.some((name) => !classes.includes(name.replace(/[-_]+loading$/, "")))) return false;
    if (el.matches("a, button, input, select, textarea, img, body, html")) return false;
    const { width, height } = el.getBoundingClientRect();
    return width <= height * 1.5 && height <= width * 1.5 && !hasSpinner(el);
  };
  const isSpinner = (el: Element, role = attr(el, "role"), classes = classesOf(el)): boolean =>
    (role === "progressbar" && !el.hasAttribute("aria-valuenow")) ||
    ((hasClass(classes, /^(.*[-_])?(spinner|loader)([-_].*)?$/) || isLoadingMark(el, classes)) && isWordless(el));
  const PREFIXED_BADGE = /^(?!(has|with|no)[-_]).*[-_](badge|chip|tag|pill)$/;
  /** `badge`, or a class such as `cds--tag`. Inside another badge, the latter is a part of that one. */
  const isBadge = (el: Element, classes: string[]) => {
    if (hasClass(classes, /^(badge|chip|tag|pill)$/)) return true;
    if (!hasClass(classes, PREFIXED_BADGE) || !labelText(el)) return false;
    for (let outer = parentOf(el); outer; outer = parentOf(outer)) if (hasClass(classesOf(outer), PREFIXED_BADGE)) return false;
    return true;
  };
  const isIconOnly = (el: Element) => {
    const { width, height } = el.getBoundingClientRect();
    if (!(width <= 64 && height <= 64 && width / height < 1.8)) return false;
    const letters = ((el as HTMLElement).innerText ?? "").replace(/[^\p{L}\p{N}]/gu, "").length;
    // One character next to a drawn icon is a shortcut hint, not a caption.
    return letters <= (el.querySelector("svg, img") ? 1 : 0);
  };
  const buttonRole = (el: Element): WebappRole => {
    if (el instanceof HTMLInputElement && el.type !== "image") return "button";
    if (!isIconOnly(el)) return "button";
    const closes = /^(close|dismiss|cancel dialog|×|✕|✖|x$)/i.test(labelText(el));
    return closes && inOpenDialog(el) ? "modal_close" : "icon_button";
  };

  /**
   * The role of `el`, before the checks that read layout or text: "button" can still turn out to be an
   * icon or close button, and "toast" to be part of the page or empty.
   */
  function roleOf(el: Element, role: string, classes: string[], spins: boolean): WebappRole | null {
    // An explicit ARIA role says more than the tag it sits on.
    switch (role.split(/\s+/)[0]) {
      case "button": return "button";
      case "link": return "link";
      case "tab": return "tab";
      case "menuitem": case "menuitemcheckbox": case "menuitemradio": case "option": case "treeitem": return "menu_item";
      case "checkbox": case "switch": case "radio": return "checkbox_toggle";
      case "textbox": case "searchbox": case "combobox": case "spinbutton": return "text_input";
      case "article": return "card";
      case "presentation": case "none": return null;
    }
    if (spins) return "spinner";
    if (/^(alert|status)$/.test(role) || hasClass(classes, /^(.*[-_])?toast$/)) return "toast";
    if (el instanceof HTMLInputElement) {
      if (/^(checkbox|radio)$/.test(el.type)) return "checkbox_toggle";
      if (/^(submit|button|reset|image)$/.test(el.type)) return "button";
      return /^(hidden|range|color|file)$/.test(el.type) ? null : "text_input";
    }
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return "text_input";
    if (el instanceof HTMLElement && el.isContentEditable && !el.parentElement?.isContentEditable) return "text_input";
    if (el instanceof HTMLButtonElement || el.tagName === "SUMMARY") return "button";
    if (el instanceof HTMLAnchorElement) return el.hasAttribute("href") ? "link" : null;
    if (el.tagName === "ARTICLE" || hasClass(classes, /^card$/)) return "card";
    if (isBadge(el, classes)) return "badge_chip";
    return null;
  }

  function statesOf(el: Element, role: WebappRole): ElementState[] {
    const states: ElementState[] = [];
    const behindModal = openDialogs.length > 0 && !inOpenDialog(el);
    // Pages often make everything behind a modal inert. That is occluded, not disabled.
    if (el.matches(":disabled") || attr(el, "aria-disabled") === "true" || (!behindModal && isInert(el))) states.push("disabled");
    const current = attr(el, "aria-current");
    const on = ["aria-selected", "aria-checked", "aria-pressed"].some((name) => attr(el, name) === "true");
    if (on || (current && current !== "false") || (el instanceof HTMLInputElement && role === "checkbox_toggle" && el.checked)) {
      states.push("active_selected");
    }
    if (/button/.test(role) && (attr(el, "aria-busy") === "true" || hasSpinner(el))) states.push("loading_inline");
    if (behindModal) states.push("occluded_behind_modal");
    return states;
  }
  const hasSpinner = (el: Element) => {
    for (const inner of el.querySelectorAll("*")) if (isSpinner(inner)) return true;
    return false;
  };

  /** The top element at a point, also inside shadow roots. */
  const hitAt = (x: number, y: number): Element | null => {
    let top = document.elementFromPoint(x, y);
    while (top?.shadowRoot) {
      const inner: Element | null = top.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner.getRootNode() !== top.shadowRoot) break;
      top = inner;
    }
    return top;
  };
  /** Whether something keeps people from using this control. Null when that cannot be told. */
  const isBlocked = (el: Element, { x1, y1, x2, y2 }: Rect): boolean | null => {
    if (isInert(el) || isAriaHidden(el)) return true;
    const top = hitAt((x1 + x2) / 2, (y1 + y2) / 2);
    if (!top) return null;
    if (contains(el, top)) return false;
    // Libraries also block a page with `pointer-events: none` on <body>. On the control alone it says nothing.
    if (contains(top, el)) return styleOf(body).pointerEvents === "none" && styleOf(el).pointerEvents === "none" ? true : null;
    // A styled checkbox can lie below its own label.
    return !("labels" in el && [...((el.labels as NodeListOf<HTMLLabelElement> | null) ?? [])].some((label) => contains(label, top)));
  };

  /**
   * The modals that are open. `aria-modal` alone does not make one: some apps put it on small widgets
   * that are always there, next to controls that keep working.
   */
  function findOpenDialogs(): Element[] {
    const native: Element[] = [];
    const claimed: { el: Element; rect: Rect }[] = [];
    for (const el of all) {
      const modal = isModal(el);
      if (!modal && attr(el, "aria-modal") !== "true") continue;
      const rect = visibleRect(el);
      if (!rect) continue;
      if (modal) native.push(el);
      else claimed.push({ el, rect });
    }
    if (!claimed.length) return native;

    const CONTROLS = "a[href], button, input, select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=switch], [role=radio], [role=combobox], [role=textbox]";
    let blocked = 0;
    let usable = 0;
    for (const el of all) {
      if (!el.matches(CONTROLS) || native.some((dialog) => contains(dialog, el)) || claimed.some((dialog) => contains(dialog.el, el))) continue;
      const rect = drawnRect(el);
      const answer = rect && isBlocked(el, rect);
      if (answer === true) blocked++;
      if (answer === false) usable++;
    }
    const blocking = claimed.filter(({ el, rect }) => {
      const share = area(rect) / viewportArea;
      // Too large for a widget, even when the page around it has no backdrop.
      if (share >= 0.25 && isFloating(el)) return true;
      if (blocked + usable > 0) return blocked > usable;
      // Nothing around it to tell from, as in a Storybook. A single row of controls is a widget.
      if (share >= 0.02 && rect.y2 - rect.y1 >= 60) return true;
      for (let node: Element | null = el; node && node !== body; node = parentOf(node)) {
        if (styleOf(node).position === "fixed" && area(clip(rectOf(node), viewport)) >= viewportArea * 0.9) return true;
      }
      return false;
    });
    // Under another modal everything is blocked, which says nothing about a widget or a modal below it.
    const onTop = blocking.filter(({ el, rect }) => STEPS.some((fx) => STEPS.some((fy) => {
      const top = hitAt(rect.x1 + (rect.x2 - rect.x1) * fx, rect.y1 + (rect.y2 - rect.y1) * fy);
      return top !== null && contains(el, top);
    })));
    const open = new Set([...native, ...(native.length || onTop.length ? onTop : blocking).map(({ el }) => el)]);
    return all.filter((el) => open.has(el));
  }
  const openDialogs = findOpenDialogs();
  const inOpenDialog = (el: Element) => openDialogs.some((dialog) => contains(dialog, el));

  /**
   * Where the label of a hidden switch is drawn. Labels often stretch over the whole row, so this is
   * the box around what they show, unless the label itself has a look of its own.
   */
  function switchLabelRect(label: HTMLLabelElement): Rect | null {
    const whole = visibleRect(label);
    if (!whole) return null;
    const { backgroundColor, backgroundImage, borderStyle, boxShadow } = styleOf(label);
    const plain = backgroundColor === "rgba(0, 0, 0, 0)" && backgroundImage === "none" && borderStyle === "none" && boxShadow === "none" &&
      ["::before", "::after"].every((pseudo) => /^(none|normal)$/.test(getComputedStyle(label, pseudo).content));
    if (!plain) return whole;
    const parts: Rect[] = [];
    for (const el of [label, ...label.querySelectorAll("*")]) {
      const box = drawnRect(el);
      if (!box) continue;
      if (el !== label && !el.childNodes.length) parts.push(box);
      for (const node of el.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.nodeValue!.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) parts.push(clip({ x1: r.left, y1: r.top, x2: r.right, y2: r.bottom }, box));
      }
    }
    const shown = parts.filter((part) => area(part) > 0);
    const tight: Rect = {
      x1: Math.min(...shown.map(({ x1 }) => x1)), y1: Math.min(...shown.map(({ y1 }) => y1)),
      x2: Math.max(...shown.map(({ x2 }) => x2)), y2: Math.max(...shown.map(({ y2 }) => y2)),
    };
    return tight.x2 - tight.x1 >= MIN_SIZE && tight.y2 - tight.y1 >= MIN_SIZE ? tight : whole;
  }

  // The few elements each screen state has to look at, picked out while the roles are read.
  const busy: Element[] = [];
  const spinnerParents = new Set<Element>();
  const alerts: Element[] = [];
  const canvases: Element[] = [];
  const emptyStates: Element[] = [];

  const found: { rect: Rect; size: number; element: DatasetElement }[] = [];
  for (const el of all) {
    const ariaRole = attr(el, "role");
    const classes = classesOf(el);
    const spins = isSpinner(el, ariaRole, classes);
    if (spins && el.parentElement) spinnerParents.add(el.parentElement);
    if (attr(el, "aria-busy") === "true") busy.push(el);
    if (ariaRole === "alert") alerts.push(el);
    if (el instanceof HTMLCanvasElement) canvases.push(el);
    if (hasClass(classes, /^(.*[-_])?empty[-_]?state$/)) emptyStates.push(el);

    let role = roleOf(el, ariaRole, classes, spins);
    if (!role) continue;
    let rect = role === "spinner" ? visibleRect(el, false, unrotatedRect(el)) : visibleRect(el);
    if (!rect && role === "checkbox_toggle" && (el instanceof HTMLInputElement || el instanceof HTMLButtonElement)) {
      // Styled checkboxes are often an invisible control over, or beside, a drawn label.
      const label = el.labels?.[0];
      if (label) rect = el instanceof HTMLButtonElement ? switchLabelRect(label) : visibleRect(label);
      rect ??= visibleRect(el, true);
    }
    if (!rect) continue;
    if (role === "toast" && !(isFloating(el) && labelText(el))) continue;
    // Wrappers such as <li role="tab"><a> describe one control; keep the outer one.
    const { x1, y1, x2, y2 } = rect;
    const size = area(rect);
    const duplicate = found.some(({ rect: other, size: otherSize }) => {
      if (other.x2 <= x1 || other.x1 >= x2 || other.y2 <= y1 || other.y1 >= y2) return false;
      const shared = area(clip(other, rect));
      return shared / (otherSize + size - shared) > 0.85;
    });
    if (duplicate) continue;
    if (role === "button") role = buttonRole(el);
    found.push({
      rect,
      size,
      element: {
        bbox: [
          Math.max(0, Math.round(x1)), Math.max(0, Math.round(y1)),
          Math.min(viewport.x2, Math.round(x2)), Math.min(viewport.y2, Math.round(y2)),
        ],
        role,
        states: statesOf(el, role),
        text: labelText(el),
      },
    });
  }
  const elements = found.map(({ element }) => element);

  const covers = (el: Element, share: number) => {
    const rect = visibleRect(el);
    return rect !== null && area(rect) >= viewportArea * share;
  };
  const checks: [ScreenState, () => boolean][] = [
    ["modal_dimmed", () => openDialogs.length > 0],
    ["toast_visible", () => elements.some(({ role }) => role === "toast")],
    ["loading_global", () => [...busy, ...[...spinnerParents].filter(isFloating)].some((el) => covers(el, 0.6))],
    ["error_banner", () => alerts.some((el) => !isFloating(el) && covers(el, 0.01) && labelText(el) !== "")],
    ["embedded_canvas", () => canvases.some((el) => covers(el, 0.1))],
    ["empty_state", () => emptyStates.some((el) => covers(el, 0.02))],
  ];
  return { screen_states: checks.filter(([, test]) => test()).map(([name]) => name), elements };
}
