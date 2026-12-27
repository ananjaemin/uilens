import type { BBox, DatasetElement, ElementState, PageGroundTruth, WebappRole } from "./types.js";

/**
 * Turns a `uiautomator dump` into dataset labels. Pure and dependency free, so
 * it can be tested without a device.
 */

export interface AndroidNode {
  /** Class name without its package, for example `Switch`. */
  cls: string;
  /** Resource id without its package, for example `alertTitle`. */
  id: string;
  pkg: string;
  text: string;
  desc: string;
  /** Raw bounds. They can be empty or reach past the screen. */
  bounds: BBox;
  clickable: boolean;
  checkable: boolean;
  checked: boolean;
  selected: boolean;
  enabled: boolean;
  scrollable: boolean;
  password: boolean;
  children: AndroidNode[];
}

/** A labelled element plus what an explorer needs to decide whether to tap it. */
export interface AndroidControl {
  element: DatasetElement;
  /** First line of the label, such as the title of a settings row. */
  title: string;
  /** Tapping it may flip a setting, because it is a toggle or holds one. */
  toggles: boolean;
}

export interface AndroidScreen extends PageGroundTruth {
  elements: (DatasetElement & { role: WebappRole })[];
  controls: AndroidControl[];
  /** Package that owns the topmost app window. */
  package: string;
  /** Toolbar title, or "" when the app does not expose one. */
  title: string;
  /** Bounds of the open dialog or bottom sheet. */
  dialog: BBox | null;
  /** Largest vertically scrolling container. */
  scrollArea: BBox | null;
}

export const MIN_SIZE = 8;
const MAX_TEXT = 80;
/** An element with less than this share left in view behind a dialog is not labelled. */
const MIN_VISIBLE = 0.4;

const LIST = /(RecyclerView|ListView|GridView)$/;
const SYSTEM_UI = "com.android.systemui";

export const width = (b: BBox) => Math.max(0, b[2] - b[0]);
export const height = (b: BBox) => Math.max(0, b[3] - b[1]);
export const area = (b: BBox) => width(b) * height(b);
export const clip = (a: BBox, b: BBox): BBox => [
  Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3]),
];
export const overlap = (a: BBox, b: BBox) => {
  const shared = area(clip(a, b));
  return shared / (area(a) + area(b) - shared || 1);
};

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(value: string): string {
  return value.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (whole, hex?: string, dec?: string, name?: string) => {
    if (name) return NAMED_ENTITIES[name] ?? whole;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function toNode(attributes: string): AndroidNode {
  const attrs = new Map<string, string>();
  for (const [, name, double, single] of attributes.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs.set(name!, decodeEntities(double ?? single ?? ""));
  }
  const get = (name: string) => attrs.get(name) ?? "";
  const is = (name: string) => get(name) === "true";
  const bounds = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(get("bounds"));
  return {
    cls: get("class").split(".").at(-1)!,
    id: get("resource-id").split("/").at(-1)!,
    pkg: get("package"),
    text: get("text"),
    desc: get("content-desc"),
    bounds: bounds ? (bounds.slice(1, 5).map(Number) as BBox) : [0, 0, 0, 0],
    clickable: is("clickable"),
    checkable: is("checkable"),
    checked: is("checked"),
    selected: is("selected"),
    enabled: get("enabled") !== "false",
    scrollable: is("scrollable"),
    password: is("password"),
    children: [],
  };
}

/** Returns the window roots inside `<hierarchy>`. Throws when the dump is missing or cut short. */
export function parseAndroidXml(xml: string): AndroidNode[] {
  const start = xml.search(/<hierarchy[\s>/]/);
  if (start < 0) throw new Error("Not a uiautomator dump: no <hierarchy> element");

  const roots: AndroidNode[] = [];
  const open: AndroidNode[] = [];
  const tag = /<(\/?)(hierarchy|node)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  tag.lastIndex = start;
  for (let match = tag.exec(xml); match; match = tag.exec(xml)) {
    const [, closing, name, attributes, selfClosing] = match;
    if (name === "hierarchy") {
      if (!closing && !selfClosing) continue;
      if (open.length) break;
      return roots;
    }
    if (closing) {
      if (!open.pop()) break;
      continue;
    }
    const node = toNode(attributes!);
    (open.at(-1)?.children ?? roots).push(node);
    if (!selfClosing) open.push(node);
  }
  throw new Error("Malformed uiautomator dump: tags do not match, or the file is cut short");
}

/** Every node with its ancestors, outermost first, in document order. */
function* walk(nodes: AndroidNode[], ancestors: AndroidNode[] = []): Generator<[AndroidNode, AndroidNode[]]> {
  for (const node of nodes) {
    yield [node, ancestors];
    yield* walk(node.children, [...ancestors, node]);
  }
}

function findDialog(roots: AndroidNode[], screen: BBox): AndroidNode | null {
  const share = (node: AndroidNode) => area(clip(node.bounds, screen)) / area(screen);
  let found: AndroidNode | null = null;
  for (const [node, ancestors] of walk(roots)) {
    if (share(node) === 0) continue;
    if (/^(parentPanel|design_bottom_sheet)$/.test(node.id)) {
      // A sheet pulled up to full screen has nothing dimmed around it.
      if (share(node) < 0.95) found = node;
    } else if (/^(alertTitle|customPanel)$/.test(node.id) && !(found && ancestors.includes(found))) {
      found = ancestors.find((outer) => share(outer) < 0.85) ?? found;
    }
  }
  if (found) return found;

  // Compose and custom dialogs have no known ids, but their window is smaller than the screen.
  const top = roots.filter((node) => node.pkg !== SYSTEM_UI).at(-1);
  if (!top || share(top) === 0 || share(top) >= 0.85) return null;
  const [x1, y1, x2, y2] = clip(top.bounds, screen);
  const [, , w, h] = screen;
  // Popup menus are small windows too, but they hang off their button and dim nothing.
  const centred = x1 > 0 && x2 - x1 >= w * 0.45 && Math.abs(x1 + x2 - w) <= w * 0.08 && Math.abs(y1 + y2 - h) <= h * 0.3;
  const bottomSheet = x1 === 0 && x2 === w && y1 > h * 0.15 && y2 >= h * 0.94;
  return centred || bottomSheet ? top : null;
}

function findTitle(roots: AndroidNode[]): string {
  let title = "";
  for (const [node, ancestors] of walk(roots)) {
    if (/^collapsing_toolbar/.test(node.id) && node.desc) return clean(node.desc);
    const inToolbar = ancestors.some(({ id, cls }) => /^(action_bar|toolbar)$/i.test(id) || /Toolbar$/.test(cls));
    if (!title && node.text && !node.clickable && node.cls === "TextView" && (inToolbar || /^(action_bar_title|toolbar_title)$/.test(node.id))) {
      title = clean(node.text);
    }
  }
  return title;
}

export function clean(text: string): string {
  // Cut by code point, so an emoji at the limit is not split in half.
  return [...text.replace(/\s+/g, " ").trim()].slice(0, MAX_TEXT).join("").trim();
}

interface Context {
  /** Screen area the ancestors leave visible. */
  visible: BBox;
  inList: boolean;
  inTabs: boolean;
  inDialog: boolean;
}

interface Found extends AndroidControl {
  element: DatasetElement & { role: WebappRole };
  inDialog: boolean;
}

/** What a subtree contributes: finished elements, and text that no element has claimed yet. */
interface Subtree {
  found: Found[];
  texts: string[];
  descs: string[];
}

export function parseAndroidHierarchy(xml: string, size: { width: number; height: number }): AndroidScreen {
  const roots = parseAndroidXml(xml);
  const screen: BBox = [0, 0, size.width, size.height];
  const dialog = findDialog(roots, screen);

  const isSystemBar = ({ pkg, bounds }: AndroidNode) =>
    pkg === SYSTEM_UI &&
    // Bars are taller on screens with a cutout or three-button navigation.
    (bounds[3] <= Math.max(90, size.height * 0.065) || bounds[1] >= size.height - Math.max(64, size.height * 0.055));

  function roleOf(node: AndroidNode, box: BBox, context: Context, inside: Subtree): WebappRole | null {
    const { cls } = node;
    const w = width(box);
    const h = height(box);
    const hasText = node.text.trim() !== "" || inside.texts.length > 0;
    const label = node.desc || node.text || inside.descs.join(" ");
    const isIconSized = w <= size.width * 0.25 && h <= size.height * 0.15 && w / h < 1.8 && h / w < 1.8;
    const iconRole: WebappRole = /\b(close|dismiss|cancel)\b/i.test(label) ? "modal_close" : "icon_button";

    if (/Chip$/.test(cls)) return "badge_chip";
    if (/(Switch|SwitchCompat|SwitchMaterial|CheckBox|RadioButton|ToggleButton|CheckedTextView)$/.test(cls)) return "checkbox_toggle";
    if (/(EditText|AutoCompleteTextView)$/.test(cls)) return "text_input";
    // The dataset contract has no dropdown role. The web labeller also maps <select> to text_input.
    if (/Spinner$/.test(cls)) return "text_input";
    if (/(^|\$)Tab(View)?$/.test(cls)) return "tab";
    if (node.clickable && (context.inTabs || node.children.some(({ id }) => id.startsWith("navigation_bar_item_")))) return "tab";
    if (/(ImageButton|FloatingActionButton)$/.test(cls)) return iconRole;
    if (/Button$/.test(cls)) return !hasText && isIconSized ? iconRole : "button";
    // Horizontal progress bars show progress; only the round kind is a spinner.
    if (cls === "ProgressBar") return isIconSized ? "spinner" : null;
    // Compose and React Native switches are plain views that can be checked.
    if (node.checkable && !inside.found.some(({ toggles }) => toggles)) return "checkbox_toggle";

    // Full-screen touch targets are scrims and gesture layers, not controls.
    if (!node.clickable || area(box) > area(screen) * 0.6) return null;
    if (cls === "ImageView" || cls === "Image") return isIconSized ? iconRole : "card";
    if (!hasText) {
      if (isIconSized) return iconRole;
      return label ? (h <= size.height * 0.12 ? "button" : "card") : null;
    }
    if (h > size.height * 0.25 || (/CardView$/.test(cls) && h > size.height * 0.08)) return "card";
    if (context.inList) return "menu_item";
    if (cls === "TextView") return /button|btn/i.test(node.id) ? "button" : "link";
    if (w >= size.width * 0.8) return h <= size.height * 0.12 ? "menu_item" : "card";
    return h <= size.height * 0.08 ? "button" : "card";
  }

  function visit(node: AndroidNode, parent: Context): Subtree {
    const box = clip(node.bounds, parent.visible);
    const isList = LIST.test(node.cls) || (node.cls === "View" && node.scrollable);
    const context: Context = {
      visible: node.scrollable || isList ? box : parent.visible,
      inList: parent.inList || isList,
      inTabs: parent.inTabs || /(TabLayout|TabWidget)$/.test(node.cls),
      inDialog: parent.inDialog || node === dialog,
    };
    const inside: Subtree = { found: [], texts: [], descs: [] };
    for (const child of node.children) {
      const part = visit(child, context);
      inside.found.push(...part.found);
      inside.texts.push(...part.texts);
      inside.descs.push(...part.descs);
    }

    const texts = [node.password ? "" : node.text, ...inside.texts].filter((text) => text.trim());
    const descs = [node.password ? "" : node.desc, ...inside.descs].filter((text) => text.trim());
    const unlabelled: Subtree = { found: inside.found, texts, descs };
    if (node === dialog || isSystemBar(node) || width(box) < MIN_SIZE || height(box) < MIN_SIZE) return unlabelled;

    const role = roleOf(node, box, context, inside);
    if (!role) return unlabelled;
    // A wrapper that adds no label of its own, or matches the control in it, describes the same thing twice.
    const spinner = inside.found.some(({ element }) => element.role === "spinner");
    const controls = inside.found.filter(({ element }) => element.role !== "spinner");
    if (controls.length && (texts.length + descs.length === 0 || controls.some(({ element }) => overlap(element.bbox, box) > 0.85))) {
      return unlabelled;
    }

    const states: ElementState[] = [];
    if (!node.enabled) states.push("disabled");
    if (node.checked || node.selected) states.push("active_selected");
    if (spinner && (role === "button" || role === "icon_button")) states.push("loading_inline");
    const lines = node.password ? [] : texts.length ? texts : descs;
    const self: Found = {
      element: { bbox: box, role, states, text: clean(lines.join(" ")) },
      title: clean(lines[0] ?? ""),
      toggles: role === "checkbox_toggle" || node.checkable || inside.found.some(({ toggles }) => toggles),
      inDialog: context.inDialog,
    };
    return { found: [self, ...inside.found], texts: [], descs: [] };
  }

  const top: Context = { visible: screen, inList: false, inTabs: false, inDialog: false };
  let found = roots.flatMap((root) => visit(root, top).found);
  const dialogBox = dialog && clip(dialog.bounds, screen);
  if (dialogBox) {
    found = found.flatMap((item) =>
      item.inDialog ? [item] : occludeBehind([item.element], dialogBox).map((element) => ({ ...item, element })),
    );
  }

  let scrollArea: BBox | null = null;
  for (const [node] of walk(roots)) {
    const box = clip(node.bounds, screen);
    if (!node.scrollable || /Horizontal|ViewPager/.test(node.cls) || height(box) < size.height * 0.2) continue;
    if (!scrollArea || area(box) > area(scrollArea)) scrollArea = box;
  }

  return {
    screen_states: dialogBox ? ["modal_dimmed"] : [],
    elements: found.map(({ element }) => element),
    controls: found.map(({ element, title, toggles }) => ({ element, title, toggles })),
    package: roots.filter(({ pkg }) => pkg !== SYSTEM_UI).at(-1)?.pkg ?? roots.at(-1)?.pkg ?? "",
    title: findTitle(roots),
    dialog: dialogBox,
    scrollArea,
  };
}

/**
 * Mark elements as behind `dialog`, leaving out those it mostly covers.
 * A dump often holds only the dialog window, so the capture loop also uses this
 * to add the screen that was open before the dialog.
 */
export function occludeBehind<T extends DatasetElement>(elements: readonly T[], dialog: BBox): T[] {
  return elements
    .filter(({ bbox }) => 1 - area(clip(bbox, dialog)) / area(bbox) >= MIN_VISIBLE)
    .map((element) => ({ ...element, states: [...new Set([...element.states, "occluded_behind_modal" as const])] }));
}
