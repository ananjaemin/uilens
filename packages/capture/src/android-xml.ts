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
  /** Tapping it may change a setting, because it is a toggle or slider or holds one. */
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
/** Controls that change a value when tapped, also when a dump does not mark them as checkable. */
const ADJUSTABLE = /(SeekBar|Slider|RatingBar|NumberPicker|DatePicker|TimePicker|Switch|SwitchCompat|SwitchMaterial|CheckBox|RadioButton|ToggleButton|CheckedTextView)$/;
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

/** The ancestor stack is shared. Callers may inspect it only during the callback. */
function walk(
  roots: AndroidNode[],
  enter: (node: AndroidNode, ancestors: readonly AndroidNode[]) => void,
  leave?: (node: AndroidNode) => void,
) {
  const ancestors: AndroidNode[] = [];
  const next = [0];
  while (next.length) {
    const siblings = ancestors.at(-1)?.children ?? roots;
    const node = siblings[next[ancestors.length]++];
    if (node) {
      enter(node, ancestors);
      ancestors.push(node);
      next.push(0);
    } else {
      next.pop();
      const done = ancestors.pop();
      if (done) leave?.(done);
    }
  }
}

function findDialog(roots: AndroidNode[], screen: BBox): AndroidNode | null {
  const share = (node: AndroidNode) => area(clip(node.bounds, screen)) / area(screen);
  let found: AndroidNode | null = null;
  walk(roots, (node, ancestors) => {
    if (share(node) === 0) return;
    if (/^(parentPanel|design_bottom_sheet)$/.test(node.id)) {
      // A sheet pulled up to full screen has nothing dimmed around it.
      if (share(node) < 0.95) found = node;
    } else if (/^(alertTitle|customPanel)$/.test(node.id) && !(found && ancestors.includes(found))) {
      found = ancestors.find((outer) => share(outer) < 0.85) ?? found;
    }
  });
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

export function clean(text: string): string {
  // Cut by code point, so an emoji at the limit is not split in half.
  return [...text.replace(/\s+/g, " ").trim()].slice(0, MAX_TEXT).join("").trim();
}

interface Found extends AndroidControl {
  element: DatasetElement & { role: WebappRole };
  inDialog: boolean;
}

interface Frame {
  box: BBox;
  /** Clip and roles inherited by children. */
  visible: BBox;
  inList: boolean;
  inTabs: boolean;
  inToolbar: boolean;
  inDialog: boolean;
  /** Buffer offsets and counts at entry isolate this subtree from earlier siblings. */
  order: number;
  textStart: number;
  descStart: number;
  controlStart: number;
  spinners: number;
  toggles: number;
  adjustables: number;
}

export function parseAndroidHierarchy(xml: string, size: { width: number; height: number }): AndroidScreen {
  const roots = parseAndroidXml(xml);
  const screen: BBox = [0, 0, size.width, size.height];
  const dialog = findDialog(roots, screen);

  const isSystemBar = ({ pkg, bounds }: AndroidNode) =>
    pkg === SYSTEM_UI &&
    // Bars are taller on screens with a cutout or three-button navigation.
    (bounds[3] <= Math.max(90, size.height * 0.065) || bounds[1] >= size.height - Math.max(64, size.height * 0.055));

  const stack: Frame[] = [];
  const texts: string[] = [];
  const descs: string[] = [];
  const controls: BBox[] = [];
  const ordered: (Found | undefined)[] = [];
  let spinners = 0;
  /** Labelled controls that hold something adjustable. */
  let toggles = 0;
  /** Nodes that change a value when tapped. Most of these get no element of their own. */
  let adjustables = 0;
  let scrollArea: BBox | null = null;
  let title = "";
  let collapsingTitle: string | undefined;

  function roleOf(node: AndroidNode, context: Frame): WebappRole | null {
    const { cls } = node;
    const { box } = context;
    const w = width(box);
    const h = height(box);
    const hasText = node.text.trim() !== "" || texts.length > context.textStart;
    const label = node.desc || node.text;
    const isIconSized = w <= size.width * 0.25 && h <= size.height * 0.15 && w / h < 1.8 && h / w < 1.8;
    const iconRole = (): WebappRole => {
      const text = label || descs.slice(context.descStart).join(" ");
      return /\b(close|dismiss|cancel)\b/i.test(text) ? "modal_close" : "icon_button";
    };

    if (/Chip$/.test(cls)) return "badge_chip";
    if (/(Switch|SwitchCompat|SwitchMaterial|CheckBox|RadioButton|ToggleButton|CheckedTextView)$/.test(cls)) return "checkbox_toggle";
    if (/(EditText|AutoCompleteTextView)$/.test(cls)) return "text_input";
    // The dataset contract has no dropdown role. The web labeller also maps <select> to text_input.
    if (/Spinner$/.test(cls)) return "text_input";
    if (/(^|\$)Tab(View)?$/.test(cls)) return "tab";
    if (node.clickable && (context.inTabs || node.children.some(({ id }) => id.startsWith("navigation_bar_item_")))) return "tab";
    if (/(ImageButton|FloatingActionButton)$/.test(cls)) return iconRole();
    if (/Button$/.test(cls)) return !hasText && isIconSized ? iconRole() : "button";
    // Horizontal progress bars show progress; only the round kind is a spinner.
    if (cls === "ProgressBar") return isIconSized ? "spinner" : null;
    // Compose and React Native switches are plain views that can be checked.
    if (node.checkable && toggles === context.toggles) return "checkbox_toggle";

    // Full-screen touch targets are scrims and gesture layers, not controls.
    if (!node.clickable || area(box) > area(screen) * 0.6) return null;
    if (cls === "ImageView" || cls === "Image") return isIconSized ? iconRole() : "card";
    if (!hasText) {
      if (isIconSized) return iconRole();
      return label || descs.length > context.descStart ? (h <= size.height * 0.12 ? "button" : "card") : null;
    }
    if (h > size.height * 0.25 || (/CardView$/.test(cls) && h > size.height * 0.08)) return "card";
    if (context.inList) return "menu_item";
    if (cls === "TextView") return /button|btn/i.test(node.id) ? "button" : "link";
    if (w >= size.width * 0.8) return h <= size.height * 0.12 ? "menu_item" : "card";
    return h <= size.height * 0.08 ? "button" : "card";
  }

  function enter(node: AndroidNode) {
    const parent = stack.at(-1);
    const visible = parent?.visible ?? screen;
    const box = clip(node.bounds, visible);
    const isList = LIST.test(node.cls) || (node.cls === "View" && node.scrollable);
    if (node.scrollable && !/Horizontal|ViewPager/.test(node.cls)) {
      const bounds = clip(node.bounds, screen);
      if (height(bounds) >= size.height * 0.2 && (!scrollArea || area(bounds) > area(scrollArea))) scrollArea = bounds;
    }
    if (collapsingTitle === undefined && /^collapsing_toolbar/.test(node.id) && node.desc) collapsingTitle = clean(node.desc);
    if (!title && node.text && !node.clickable && node.cls === "TextView" && (parent?.inToolbar || /^(action_bar_title|toolbar_title)$/.test(node.id))) {
      title = clean(node.text);
    }

    // Reserve document order now. A control claims its unlabelled text only on exit.
    stack.push({
      box, order: ordered.length, spinners, toggles, adjustables,
      textStart: texts.length, descStart: descs.length, controlStart: controls.length,
      visible: node.scrollable || isList ? box : visible,
      inList: !!parent?.inList || isList,
      inTabs: !!parent?.inTabs || /(TabLayout|TabWidget)$/.test(node.cls),
      inDialog: !!parent?.inDialog || node === dialog,
      inToolbar: !!parent?.inToolbar || /^(action_bar|toolbar)$/i.test(node.id) || /Toolbar$/.test(node.cls),
    });
    ordered.push(undefined);
    if (node.checkable || ADJUSTABLE.test(node.cls)) adjustables++;
    if (!node.password && node.text.trim()) texts.push(node.text);
    if (!node.password && node.desc.trim()) descs.push(node.desc);
  }

  function leave(node: AndroidNode) {
    const context = stack.pop()!;
    const { box, textStart, descStart, controlStart } = context;
    if (node === dialog || isSystemBar(node) || width(box) < MIN_SIZE || height(box) < MIN_SIZE) return;
    const role = roleOf(node, context);
    if (!role) return;

    // A wrapper that adds no label of its own, or matches the control in it, describes the same thing twice.
    if (controls.length > controlStart && texts.length === textStart && descs.length === descStart) return;
    for (let i = controlStart; i < controls.length; i++) {
      if (overlap(controls[i]!, box) > 0.85) return;
    }

    const states: ElementState[] = [];
    if (!node.enabled) states.push("disabled");
    if (node.checked || node.selected) states.push("active_selected");
    if (spinners > context.spinners && (role === "button" || role === "icon_button")) states.push("loading_inline");
    const lines = node.password ? [] : texts.length > textStart ? texts.slice(textStart) : descs.slice(descStart);
    const adjusts = adjustables > context.adjustables;
    ordered[context.order] = {
      element: { bbox: box, role, states, text: clean(lines.join(" ")) },
      title: clean(lines[0] ?? ""),
      toggles: adjusts,
      inDialog: context.inDialog,
    };
    texts.length = textStart;
    descs.length = descStart;
    if (adjusts) toggles++;
    if (role === "spinner") spinners++;
    else controls.push(box);
  }

  walk(roots, enter, leave);
  let found = ordered.filter((item): item is Found => item !== undefined);
  const dialogBox = dialog && clip(dialog.bounds, screen);
  if (dialogBox) {
    found = found.flatMap((item) =>
      item.inDialog ? [item] : occludeBehind([item.element], dialogBox).map((element) => ({ ...item, element })),
    );
  }

  return {
    screen_states: dialogBox ? ["modal_dimmed"] : [],
    elements: found.map(({ element }) => element),
    controls: found.map(({ element, title, toggles }) => ({ element, title, toggles })),
    package: roots.filter(({ pkg }) => pkg !== SYSTEM_UI).at(-1)?.pkg ?? roots.at(-1)?.pkg ?? "",
    title: collapsingTitle ?? title,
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
