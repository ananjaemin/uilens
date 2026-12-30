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
  /** Parent in the rendered tree, stepping out of shadow roots. */
  const parentOf = (el: Element): Element | null => {
    if (el.assignedSlot) return el.assignedSlot;
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode();
    return root instanceof ShadowRoot ? root.host : null;
  };
  const contains = (outer: Element, inner: Element | null): boolean => {
    for (let el = inner; el; el = parentOf(el)) if (el === outer) return true;
    return false;
  };

  const isModal = (el: Element) => el instanceof HTMLDialogElement && el.matches(":modal");
  /** Drawn above the page, so its ancestors neither clip nor fade it. */
  const inTopLayer = (el: Element) => isModal(el) || (el.hasAttribute("popover") && el.matches(":popover-open"));
  const isInert = (el: Element): boolean => {
    for (let node: Element | null = el; node; node = parentOf(node)) {
      if (node.hasAttribute("inert")) return true;
      // A modal dialog stays usable inside an inert parent. A popover does not.
      if (isModal(node)) return false;
    }
    return false;
  };

  /** Walk every element, including open shadow roots, in document order. */
  const all: Element[] = [];
  const walk = (root: Document | ShadowRoot) => {
    for (const el of root.querySelectorAll("*")) {
      all.push(el);
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  walk(document);

  const attr = (el: Element, name: string) => el.getAttribute(name)?.trim().toLowerCase() ?? "";
  const className = (el: Element) => (el.getAttribute("class") ?? "").toLowerCase();
  const hasClass = (el: Element, pattern: RegExp) => className(el).split(/\s+/).some((name) => pattern.test(name));

  function isOpaque(el: Element): boolean {
    if (el instanceof HTMLImageElement || el instanceof HTMLVideoElement) return true;
    const style = getComputedStyle(el);
    if (Number(style.opacity) < 0.9) return false;
    if (style.backgroundImage.includes("url(")) return true;
    const color = style.backgroundColor;
    if (color === "transparent") return false;
    const alpha = /^rgba\(.*,\s*([\d.]+)\)$/.exec(color) ?? /\/\s*([\d.]+)\)$/.exec(color);
    return alpha === null || Number(alpha[1]) > 0.9;
  }

  /** Is `el` what a person sees at this point? A translucent backdrop on top does not hide it. */
  function showsAt(el: Element, x: number, y: number): boolean {
    let stack = document.elementsFromPoint(x, y);
    // elementsFromPoint stops at shadow hosts, so open each host on the way to `el`.
    for (let i = 0; i < stack.length; i++) {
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

  function visibleRect(el: Element, ignoreOpacity = false): Rect | null {
    const style = getComputedStyle(el);
    if (style.visibility !== "visible" || style.display === "none") return null;
    const full = rectOf(el);
    let rect = clip(full, viewport);
    let opacity = ignoreOpacity ? 1 : Number(style.opacity);
    let position = style.position;
    for (let node = el, parent = parentOf(el); parent && !inTopLayer(node); node = parent, parent = parentOf(parent)) {
      const parentStyle = getComputedStyle(parent);
      opacity *= Number(parentStyle.opacity);
      // The page itself scrolls through <html> and <body>, but can still be faded out with them.
      if (parent === document.body || parent === document.documentElement) continue;
      // Fixed elements escape the scroll containers around them.
      if (position !== "fixed" && !/^(visible|contents)$/.test(parentStyle.overflow)) rect = clip(rect, rectOf(parent));
      if (position !== "fixed" && parentStyle.position === "fixed") position = "fixed";
    }
    if (opacity < 0.1 || rect.x2 - rect.x1 < MIN_SIZE || rect.y2 - rect.y1 < MIN_SIZE) return null;
    if (area(rect) < area(full) * MIN_VISIBLE) return null;

    const steps = [0.1, 0.3, 0.5, 0.7, 0.9];
    let hits = 0;
    for (const fx of steps) {
      for (const fy of steps) {
        if (showsAt(el, rect.x1 + (rect.x2 - rect.x1) * fx, rect.y1 + (rect.y2 - rect.y1) * fy)) hits++;
      }
    }
    return hits / (steps.length * steps.length) >= MIN_VISIBLE ? rect : null;
  }

  function labelText(el: Element): string {
    const labelledBy = (el.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    const isInput = el instanceof HTMLInputElement;
    // Typed values can be private, so only button captions are read from `value`.
    const caption = isInput && /^(submit|button|reset)$/.test(el.type) ? el.value : "";
    const label = isInput || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? el.labels?.[0]?.innerText : "";
    const inner = el instanceof HTMLElement && !(el instanceof HTMLSelectElement) && !isInput ? el.innerText : "";
    const text = el.getAttribute("aria-label") || labelledBy || caption || label || el.getAttribute("placeholder") || inner || el.getAttribute("title") || el.getAttribute("alt") || "";
    return text.replace(/\s+/g, " ").trim().slice(0, 80);
  }

  const isDialog = (el: Element) =>
    attr(el, "aria-modal") === "true" || isModal(el);
  const isFloating = (el: Element) => {
    for (let node: Element | null = el; node && node !== document.body; node = parentOf(node)) {
      if (getComputedStyle(node).position === "fixed") return true;
    }
    return false;
  };
  const isSpinner = (el: Element) =>
    (attr(el, "role") === "progressbar" && !el.hasAttribute("aria-valuenow")) ||
    (hasClass(el, /^(.*[-_])?(spinner|loader)([-_].*)?$/) && el.textContent!.trim().length < 20);
  const isAlert = (el: Element) => /^(alert|status)$/.test(attr(el, "role")) || hasClass(el, /^(.*[-_])?toast$/);
  const isIconOnly = (el: Element) => {
    const letters = ((el as HTMLElement).innerText ?? "").replace(/[^\p{L}\p{N}]/gu, "").length;
    // One character next to a drawn icon is a shortcut hint, not a caption.
    if (letters > (el.querySelector("svg, img") ? 1 : 0)) return false;
    const { width, height } = el.getBoundingClientRect();
    return width <= 64 && height <= 64 && width / height < 1.8;
  };
  const buttonRole = (el: Element): WebappRole => {
    if (el instanceof HTMLInputElement && el.type !== "image") return "button";
    const closes = /^(close|dismiss|cancel dialog|×|✕|✖|x$)/i.test(labelText(el));
    if (closes && openDialogs.some((dialog) => contains(dialog, el)) && isIconOnly(el)) return "modal_close";
    return isIconOnly(el) ? "icon_button" : "button";
  };

  function roleOf(el: Element): WebappRole | null {
    // An explicit ARIA role says more than the tag it sits on.
    switch (attr(el, "role").split(/\s+/)[0]) {
      case "button": return buttonRole(el);
      case "link": return "link";
      case "tab": return "tab";
      case "menuitem": case "menuitemcheckbox": case "menuitemradio": case "option": case "treeitem": return "menu_item";
      case "checkbox": case "switch": case "radio": return "checkbox_toggle";
      case "textbox": case "searchbox": case "combobox": case "spinbutton": return "text_input";
      case "article": return "card";
      case "presentation": case "none": return null;
    }
    if (isSpinner(el)) return "spinner";
    if (isAlert(el)) return isFloating(el) && labelText(el) ? "toast" : null;
    if (el instanceof HTMLInputElement) {
      if (/^(checkbox|radio)$/.test(el.type)) return "checkbox_toggle";
      if (/^(submit|button|reset|image)$/.test(el.type)) return buttonRole(el);
      return /^(hidden|range|color|file)$/.test(el.type) ? null : "text_input";
    }
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return "text_input";
    if (el instanceof HTMLElement && el.isContentEditable && !el.parentElement?.isContentEditable) return "text_input";
    if (el instanceof HTMLButtonElement || el.tagName === "SUMMARY") return buttonRole(el);
    if (el instanceof HTMLAnchorElement) return el.hasAttribute("href") ? "link" : null;
    if (el.tagName === "ARTICLE" || hasClass(el, /^card$/)) return "card";
    if (hasClass(el, /^(badge|chip|tag|pill)$/)) return "badge_chip";
    return null;
  }

  function statesOf(el: Element, role: WebappRole): ElementState[] {
    const states: ElementState[] = [];
    const behindModal = openDialogs.length > 0 && !openDialogs.some((dialog) => contains(dialog, el));
    // Pages often make everything behind a modal inert. That is occluded, not disabled.
    if (el.matches(":disabled") || attr(el, "aria-disabled") === "true" || (!behindModal && isInert(el))) states.push("disabled");
    const current = attr(el, "aria-current");
    const on = ["aria-selected", "aria-checked", "aria-pressed"].some((name) => attr(el, name) === "true");
    if (on || (current && current !== "false") || (el instanceof HTMLInputElement && role === "checkbox_toggle" && el.checked)) {
      states.push("active_selected");
    }
    if (/button/.test(role) && (attr(el, "aria-busy") === "true" || [...el.querySelectorAll("*")].some(isSpinner))) states.push("loading_inline");
    if (behindModal) states.push("occluded_behind_modal");
    return states;
  }

  const openDialogs = all.filter((el) => isDialog(el) && visibleRect(el) !== null);
  const found: { rect: Rect; element: DatasetElement }[] = [];
  for (const el of all) {
    const role = roleOf(el);
    if (!role) continue;
    let rect: Rect | null;
    if (el instanceof HTMLInputElement && role === "checkbox_toggle") {
      // Styled checkboxes are often an invisible input over, or beside, a drawn label.
      rect = visibleRect(el, true) ?? (el.labels?.[0] ? visibleRect(el.labels[0]) : null);
    } else {
      rect = visibleRect(el);
    }
    if (!rect) continue;
    // Wrappers such as <li role="tab"><a> describe one control; keep the outer one.
    const duplicate = found.some((other) => {
      const shared = area(clip(other.rect, rect));
      return shared / (area(other.rect) + area(rect) - shared) > 0.85;
    });
    if (duplicate) continue;
    found.push({
      rect,
      element: {
        bbox: [
          Math.max(0, Math.round(rect.x1)), Math.max(0, Math.round(rect.y1)),
          Math.min(innerWidth, Math.round(rect.x2)), Math.min(innerHeight, Math.round(rect.y2)),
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
    return rect !== null && area(rect) >= area(viewport) * share;
  };
  const checks: [ScreenState, () => boolean][] = [
    ["modal_dimmed", () => openDialogs.length > 0],
    ["toast_visible", () => elements.some(({ role }) => role === "toast")],
    ["loading_global", () => all.some((el) => (attr(el, "aria-busy") === "true" || (isFloating(el) && [...el.children].some(isSpinner))) && covers(el, 0.6))],
    ["error_banner", () => all.some((el) => attr(el, "role") === "alert" && !isFloating(el) && labelText(el) !== "" && covers(el, 0.01))],
    ["embedded_canvas", () => all.some((el) => el instanceof HTMLCanvasElement && covers(el, 0.1))],
    ["empty_state", () => all.some((el) => hasClass(el, /^(.*[-_])?empty[-_]?state$/) && covers(el, 0.02))],
  ];
  return { screen_states: checks.filter(([, test]) => test()).map(([name]) => name), elements };
}
