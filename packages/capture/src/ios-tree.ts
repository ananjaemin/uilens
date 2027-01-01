import { MIN_SIZE, area, clean, clip, height, occludeBehind, overlap, width, type AndroidControl, type AndroidScreen } from "./android-xml.js";
import { BLOCKED_ENGLISH } from "./blocklist.js";
import type { BBox, DatasetElement, ElementState, WebappRole } from "./types.js";

/**
 * Turns an `agent-device snapshot -i --json` of an iOS app into dataset labels.
 * Pure and dependency free, so it can be tested without a simulator.
 */

export interface IosRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The snapshot fields the labels need. Rects are in points, not pixels. */
export interface IosNode {
  index: number;
  parentIndex?: number;
  type?: string;
  kind?: string;
  role?: string;
  subrole?: string;
  label?: string;
  value?: string;
  placeholder?: string;
  identifier?: string;
  rect?: IosRect;
  enabled?: boolean;
  selected?: boolean;
  focused?: boolean;
  checked?: boolean;
  password?: boolean;
  /** agent-device reports true for every text field and text view, also for those that only show text. */
  editable?: boolean;
  /** False when the control is disabled or its centre is off screen. */
  hittable?: boolean;
  interactionBlocked?: string;
}

export interface IosSnapshot {
  nodes: IosNode[];
  viewport?: { width: number; height: number };
  appBundleId?: string;
  /** `presented`, `absent` or `unknown`. */
  presentedSurface?: string;
  /** Set when a system prompt covers the app. */
  systemSurface?: unknown;
  truncated?: boolean;
}

export interface IosControl extends AndroidControl {
  /** Accessibility identifier. Unlike the label it does not depend on the device language. */
  id: string;
  /** Every label and identifier in the control, for the blocklist. The dataset text can be cut short. */
  labels: string;
  /** Row of a list that has a selected row, so tapping it may pick another value. */
  choice: boolean;
  /** A tap on its centre reaches it. */
  hittable: boolean;
}

export interface IosScreen extends AndroidScreen {
  controls: IosControl[];
  /** Pixels per point. */
  scale: { x: number; y: number };
  /** A prompt of the system, such as a permission alert, is in front of the app. */
  systemAlert: boolean;
}

/** Sizes in points. */
const MAX_ICON = 64;
const MIN_CARD_HEIGHT = 84;
/** One line of text without the padding of a field. */
const MAX_VALUE_HEIGHT = 24;
/** Largest share of its row that a value takes up. Fields fill what the title leaves free. */
const MAX_VALUE_WIDTH = 0.4;

const TOGGLE = /^(switch|checkbox|toggle|togglebutton|radiobutton)$/;
/** Toggles that are on or off by themselves. A radio button is one value of a list. */
const SWITCH = /^(switch|checkbox|toggle|togglebutton)$/;
const TEXT_INPUT = /^(searchfield|textfield|securetextfield|textview|search)$/;
const SECRET = /^securetextfield$/;
const BUTTON = /^(button|backbutton|popupbutton|menubutton)$/;
const TEXT_VIEW = /^textview$/;
const ROW = /^(cell|menuitem)$/;
/** UIKit and SwiftUI report the headers and footers of a list as cells too. */
const SECTION_TEXT = /HeaderFooter|Section(Header|Footer)/;
const SCROLLER = /^(scrollview|collectionview|collection|table|tableview|webview)$/;
/** Controls that react to a tap in the middle of the row around them. */
const ADJUSTABLE = /^(slider|stepper|segmentedcontrol|picker|pickerwheel|datepicker)$/;
/** Bars and controls whose selected item says nothing about the row or list around them. */
const OWN_SELECTION = /^(tabbar|tabgroup|segmentedcontrol|picker|pickerwheel|datepicker)$/;
const MODAL = /^(alert|sheet|actionsheet|dialog)$/;
const DECORATION = /DimmingOverlay|DimmingView|ScrollIndicator|scroll ?bar|스크롤 ?막대/i;
const CLOSE = /\b(close|dismiss|cancel)\b|닫기|취소/i;

/** When two boxes describe the same control, the more specific role stays. */
const PRIORITY: Partial<Record<WebappRole, number>> = { checkbox_toggle: 4, text_input: 3, tab: 2, menu_item: 1, card: 1 };

const BLOCKED = new RegExp(
  [
    BLOCKED_ENGLISH,
    "\\b(?:" + [
      "cellular", "apple (?:id|account)", "i ?cloud", "touch id", "sign[\\s-]?(?:in|out|up)", "app store", "game cent", "wallet", "family",
      "find my", "trust", "transfer", "air ?drop", "(?<!i )phone\\b", "internet\\b", "favorites?", "my info",
    ].join("|") + ")",
    // Data loss and power
    "재설정", "초기화", "지우기", "지움", "삭제", "제거", "포맷", "전원", "종료", "재시동", "재시작", "업데이트", "설치", "개발자", "활성화", "끄기", "켜기", "중단",
    // Connectivity
    "에어플레인", "비행기", "와이파이", "무선 ?랜", "블루투스", "셀룰러", "모바일 ?(?:네트워크|데이터)", "인터넷", "핫스팟", "테더링", "연결 ?해제", "페어링",
    // Locks and credentials
    "잠금", "암호", "비밀번호", "생체", "지문", "얼굴", "인증", "패스키", "신뢰",
    // Language, region and clock
    "언어", "지역", "날짜", "시간대",
    // Accounts, money and anything that reaches another person
    "계정", "로그인", "로그아웃", "가입", "탈퇴", "가족", "지갑", "나의 ?찾기", "긴급", "구조 ?요청", "전화", "통화", "보내기", "전송", "공유", "게시", "제출",
    "결제", "구입", "구매", "주문", "구독", "기부", "즐겨찾기", "사용자 ?정보",
  ].join("|"),
  "i",
);

/** Whether the explorer may tap a control. Only navigation is allowed: no buttons and nothing that toggles. */
export function isSafeToOpenIos(control: IosControl, level: { root: boolean }): boolean {
  const { element, title, toggles, choice, hittable, id, labels } = control;
  if (toggles || !hittable || !title || element.states.length || (choice && !level.root)) return false;
  // Going back does not return from a tab, so tabs only start a branch.
  const opens = element.role === "menu_item" || element.role === "card" || (element.role === "tab" && level.root);
  // Korean text can arrive with its letters decomposed.
  return opens && !BLOCKED.test([title, element.text, labels, splitWords(id)].join("\n").normalize("NFC"));
}

/** "primaryAppleAccount" as "primary Apple Account", so words in identifiers match the blocklist. */
const splitWords = (id: string) => id.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/_/g, " ");

const name = (value: unknown) => (typeof value === "string" ? value : "").replace(/^XCUIElementType/, "").replace(/[\s_-]+/g, "").toLowerCase();
const str = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** Accepts the whole command output or only its `data`. */
export function readIosSnapshot(json: unknown): IosSnapshot {
  const outer = json as { data?: unknown } | null;
  const data = (outer?.data ?? outer) as Partial<IosSnapshot> | null;
  if (!data || !Array.isArray(data.nodes)) throw new Error("Not an agent-device snapshot: no nodes");
  return data as IosSnapshot;
}

/** With a permission alert in front, the snapshot holds only that alert, and `viewport` is the size of the alert. */
function loneAlert({ nodes }: IosSnapshot): IosNode | undefined {
  const root = nodes[0];
  return root && [root.type, root.kind].some((value) => name(value) === "alert") && nodes.every((node) => node === root || node.parentIndex !== undefined) ? root : undefined;
}

function scaleOf(snapshot: IosSnapshot, size: { width: number; height: number }): { x: number; y: number } {
  const { nodes, viewport } = snapshot;
  const alert = loneAlert(snapshot)?.rect;
  if (alert) {
    // Alerts are centred, so the space on the left is also there on the right.
    const scale = size.width / (2 * alert.x + alert.width);
    return positive(scale) ? { x: scale, y: scale } : { x: 1, y: 1 };
  }
  const app = nodes.find((node) => name(node.type) === "application" || /UIApplication$/.test(node.subrole ?? "") || /UIApplication$/.test(node.role ?? ""));
  const logical = [viewport, app?.rect].find((rect) => rect && positive(rect.width) && positive(rect.height));
  return logical ? { x: size.width / logical.width, y: size.height / logical.height } : { x: 1, y: 1 };
}

interface Item {
  node: IosNode;
  type: string;
  kind: string;
  box: BBox;
  order: number;
  parent?: Item;
  visible: BBox;
  inSystem: boolean;
  inTabBar: boolean;
  inButton: boolean;
  /** Its text may show a password: this is the field itself or anything inside it. */
  inSecret: boolean;
  /** Outermost modal ancestor, excluding this node. */
  inModal?: Item;
  /** Outermost switch or checkbox around this node. */
  inToggle?: Item;
  /** It is the picked value of a list, or holds the mark that says so. */
  picked: boolean;
  /** Holds choices of its own, such as two buttons side by side. Tapping its centre may pick one. */
  picksInside: boolean;
  children: Item[];
}

const isModal = ({ node, type, kind }: Item) =>
  MODAL.test(type) || MODAL.test(kind) || /AlertController(?!.*(Action|Button))|SheetPresentation/.test(node.role ?? "");

/** Snapshot nodes as a tree, in document order, with pixel boxes clipped to the screen and to scrolling parents. */
function toItems(nodes: IosNode[], scale: { x: number; y: number }, screen: BBox): Item[] {
  const byIndex = new Map<number, Item>();
  const items: Item[] = [];
  for (const node of nodes) {
    const parent = node.parentIndex === undefined ? undefined : byIndex.get(node.parentIndex);
    const kind = name(node.kind);
    const type = name(node.type) || kind;
    const { x = 0, y = 0, width: w = 0, height: h = 0 } = node.rect ?? {};
    let box: BBox = [Math.round(x * scale.x), Math.round(y * scale.y), Math.round((x + w) * scale.x), Math.round((y + h) * scale.y)];
    if (!box.every(Number.isFinite)) box = [0, 0, 0, 0];
    const visible = parent?.visible ?? screen;
    box = clip(box, visible);
    const item: Item = {
      node, type, kind, box, parent, order: items.length, children: [],
      visible: SCROLLER.test(type) ? box : visible,
      inSystem: !!parent?.inSystem || type === "statusbar" || type === "keyboard" || type === "key",
      inTabBar: !!parent?.inTabBar || parent?.type === "tabbar",
      inButton: !!parent && (parent.inButton || BUTTON.test(parent.type)),
      inSecret: !!parent?.inSecret || isSecret({ node, type, kind }),
      inModal: parent?.inModal ?? (parent && isModal(parent) ? parent : undefined),
      inToggle: parent?.inToggle ?? (parent && isA(parent, TOGGLE) ? parent : undefined),
      picked: /^checkmark$/i.test(node.identifier ?? "") || ((node.selected === true || node.checked === true) && !isA({ type, kind }, SWITCH)),
      picksInside: false,
    };
    parent?.children.push(item);
    byIndex.set(node.index, item);
    items.push(item);
  }
  // Parents always precede their linked children, even if siblings are interleaved.
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    const picked = item.children.find((child) => child.picked);
    if (picked && !isA(item, OWN_SELECTION) && !item.children.some((child) => isAlternative(child, picked))) item.picked = true;
    else item.picksInside = picked !== undefined;
    item.picksInside ||= item.children.some((child) => child.picksInside);
  }
  return items;
}

/** Whether two buttons are choices next to each other, unlike a row and the info button at its end. */
function isAlternative(button: Item, picked: Item): boolean {
  if (button.picked || !isA(button, BUTTON) || !isA(picked, BUTTON) || picked.node.selected !== true) return false;
  const [a, b] = [button.box, picked.box];
  const x = (a[0] + a[2]) / 2;
  const y = (a[1] + a[3]) / 2;
  const ratio = width(a) / width(b);
  return y >= b[1] && y <= b[3] && (x < b[0] || x > b[2]) && ratio > 0.6 && ratio < 1.6;
}

function descendants(item: Item): Item[] {
  if (!item.children.length) return item.children;
  const inside: Item[] = [];
  const stack = item.children.slice().reverse();
  let ordered = true;
  while (stack.length) {
    const next = stack.pop()!;
    if (inside.length && inside[inside.length - 1]!.order > next.order) ordered = false;
    inside.push(next);
    for (let i = next.children.length - 1; i >= 0; i--) stack.push(next.children[i]!);
  }
  return ordered ? inside : inside.sort((a, b) => a.order - b.order);
}

/** Agent-device can name the control in either field, for example `type: "Other"` with `kind: "SecureTextField"`. */
const isA = ({ type, kind }: Pick<Item, "type" | "kind">, pattern: RegExp) => pattern.test(type) || pattern.test(kind);
const isSecret = (item: Pick<Item, "node" | "type" | "kind">) => item.node.password === true || isA(item, SECRET);

const isRow = (item: Item) => isA(item, ROW) && ![item.node.role, item.node.subrole].some((value) => SECTION_TEXT.test(value ?? ""));
const isOn = ({ node }: Item) => node.checked === true || /^(on|true|1)$/i.test(str(node.value));

const isCovered = ({ node }: Item) => node.interactionBlocked === "covered";
const isDecoration = ({ node, type }: Item) =>
  type === "scrollbar" || [node.role, node.identifier, node.label].some((value) => DECORATION.test(value ?? ""));

const union = (boxes: BBox[]): BBox | null =>
  boxes.length
    ? [Math.min(...boxes.map((b) => b[0])), Math.min(...boxes.map((b) => b[1])), Math.max(...boxes.map((b) => b[2])), Math.max(...boxes.map((b) => b[3]))]
    : null;

/** The open alert or sheet. `root` is null when the snapshot holds only its content and not its container. */
function findModal(items: Item[], screen: BBox, presented: boolean): { root: Item | null; box: BBox } | null {
  const share = (box: BBox) => area(box) / area(screen);
  const visible = items.filter((item) => area(item.box) > 0 && !isDecoration(item));
  const root = visible.filter((item) => isModal(item) && !item.inModal).at(-1);
  if (root) {
    if (share(root.box) < 0.95) return { root, box: root.box };
    // The container can fill the window while its card does not.
    const inner = union(visible.filter((item) => item.inModal === root && share(item.box) < 0.95).map(({ box }) => box));
    return inner && share(inner) < 0.95 ? { root, box: inner } : null;
  }
  if (!presented) return null;
  // A sheet at full height leaves nothing dimmed around it, so it is labelled as a normal page.
  const box = union(visible.filter((item) => item.parent && !isCovered(item) && share(item.box) < 0.95).map((item) => item.box));
  return box && share(box) < 0.85 ? { root: null, box } : null;
}

function findTitle(items: Item[], modal: Item | null): string {
  const bars = items.filter(({ type, kind }) => type === "navigationbar" || kind === "navigationbar");
  const bar = bars.filter((item) => modal && item.inModal === modal).at(-1) ?? bars.at(-1);
  if (!bar) return "";
  const heading = descendants(bar).find(
    ({ type, node, inButton, inSecret }) => /^(statictext|heading|text)$/.test(type) && str(node.label) && !inButton && !inSecret,
  );
  // Without a title UIKit falls back to a class name such as "Module.DetailView".
  const id = str(bar.node.identifier);
  return clean(str(heading?.node.label) || str(bar.node.label) || (/^[\w.]*(View|Controller|_)\w*$|^\w+(\.\w+)+$/.test(id) ? "" : id));
}

interface Found extends IosControl {
  element: DatasetElement & { role: WebappRole };
  inModal: boolean;
  secret: boolean;
}

export function parseIosSnapshot(json: unknown, size: { width: number; height: number }): IosScreen {
  const snapshot = readIosSnapshot(json);
  const screen: BBox = [0, 0, size.width, size.height];
  const scale = scaleOf(snapshot, size);
  const items = toItems(snapshot.nodes, scale, screen);
  const modal = findModal(items, screen, snapshot.presentedSurface === "presented");

  // A navigation bar starts right below the status bar. Without one, go by whether the phone has a notch.
  const barTops = items.filter(({ type, box }) => type === "navigationbar" && box[1] > 0 && area(box) > 0).map(({ box }) => box[1]);
  const statusBar = barTops.length ? Math.min(...barTops, 62 * scale.y) : (size.height / size.width > 2 ? 44 : 20) * scale.y;
  const inModal = (item: Item) => modal !== null && (!modal.root || item.inModal === modal.root);

  const isLabelled = (item: Item) =>
    width(item.box) >= MIN_SIZE && height(item.box) >= MIN_SIZE && !isCovered(item) && !isDecoration(item) && !item.inSystem && item.box[3] > statusBar;

  /**
   * Text views and fields that only show text: explanations below a list, and titles and values of
   * rows that become fields after a tap on Edit. `editable` cannot tell them apart.
   */
  function isReadOnly(item: Item): boolean {
    const { node, box } = item;
    if (node.editable === false) return true;
    if (isA(item, TEXT_VIEW)) {
      // UIKit splits a text view into paragraphs only when it cannot be edited.
      if (node.editable !== true || item.children.some((child) => /TextViewParagraph/.test(child.node.role ?? ""))) return true;
    } else if (!isA(item, /^textfield$/)) return false;
    if (node.focused === true || isSecret(item)) return false;
    // XCTest gives no roles and reports paragraphs as text views too. Links only open in text that cannot be edited.
    if (isA(item, TEXT_VIEW) && ((item.parent && isA(item.parent, TEXT_VIEW)) || item.children.some((child) => isA(child, /^(textview|link)$/)))) return true;
    return rowTitles.has(item) || (rowValues.has(item) && height(box) <= MAX_VALUE_HEIGHT * scale.y);
  }

  /**
   * iOS lists a switch up to four times: its cell, the switch with the title, the title as a button
   * and the bare switch. The switch with the title stays. `inside` are the descendants of `item`.
   */
  function repeatsSwitch(item: Item, role: WebappRole, inside: Item[]): boolean {
    const label = str(item.node.label);
    if (item.inToggle) {
      const same = role === "checkbox_toggle" || role === "button" || role === "icon_button";
      return same && isLabelled(item.inToggle) && (!label || label === str(item.inToggle.node.label));
    }
    if (role !== "menu_item" && role !== "card") return false;
    const toggles = inside.filter((child) => isA(child, TOGGLE) && !child.inToggle);
    const title = str(toggles[0]?.node.label);
    if (toggles.length !== 1 || !title || !isLabelled(toggles[0]!)) return false;
    return [item, ...inside].every((part) => part.inToggle || isDecoration(part) || ["", title].includes(str(part.node.label)));
  }

  function roleOf(item: Item): WebappRole | null {
    const { node, type, box } = item;
    const is = (pattern: RegExp) => isA(item, pattern);
    const w = width(box) / scale.x;
    const h = height(box) / scale.y;
    const squarish = w / h < 1.8 && h / w < 1.8;

    if (is(TOGGLE)) return "checkbox_toggle";
    if (is(TEXT_INPUT)) return isReadOnly(item) ? null : "text_input";
    if (type === "tab" || type === "tabbaritem" || (is(BUTTON) && (/TabBarButton/.test(node.role ?? "") || item.inTabBar))) return "tab";
    if (is(/^link$/)) return "link";
    if (is(/^activityindicator$/)) return "spinner";
    // Horizontal progress bars show progress; only the round kind is a spinner.
    if (is(/^progressindicator$/)) return squarish ? "spinner" : null;
    // Full-screen touch targets are scrims and gesture layers, not controls.
    if (area(box) > area(screen) * 0.6) return null;
    if (is(BUTTON)) {
      if (inModal(item) && CLOSE.test(node.label || node.identifier || "")) return "modal_close";
      const showsText = item.children.some((child) => child.type === "statictext" && str(child.node.label));
      return squarish && Math.max(w, h) <= MAX_ICON && !showsText ? "icon_button" : "button";
    }
    if (isRow(item)) return h >= MIN_CARD_HEIGHT && width(box) >= size.width * 0.45 ? "card" : "menu_item";
    return null;
  }

  const inputs = new CenterIndex(size.height);
  const choiceLists = new Set<Item | undefined>();
  for (const item of items) {
    if (area(item.box) > 0 && isA(item, TEXT_INPUT)) inputs.add(item.box, item.order);
    if (item.picked && isRow(item)) choiceLists.add(item.parent);
  }

  /** Text inputs small enough, and far enough to the right in a row, to be its value. */
  const rowValues = new Set<Item>();
  /** Disabled text inputs in a row. Without a border their text looks like any other, unless it is a placeholder. */
  const rowTitles = new Set<Item>();
  for (const row of items) {
    if (!isRow(row)) continue;
    const [x1, y1, x2, y2] = row.box;
    for (const index of inputs.within(row.box)) {
      const item = items[index]!;
      const { box, node } = item;
      if (box[0] < x1 || box[1] < y1 || box[2] > x2 || box[3] > y2) continue;
      if (width(box) < width(row.box) * MAX_VALUE_WIDTH && box[0] > (x1 + x2) / 2) rowValues.add(item);
      const placeholder = str(node.placeholder);
      const shown = str(node.value) || placeholder || str(node.label);
      if (node.enabled === false && shown && shown !== placeholder) rowTitles.add(item);
    }
  }

  const touchy = new CenterIndex(size.height);
  for (const item of items) {
    if (area(item.box) === 0) continue;
    if (isA(item, TOGGLE) || isA(item, ADJUSTABLE) || (isA(item, TEXT_INPUT) && (item.inSecret || !isReadOnly(item)))) touchy.add(item.box, item.order);
  }

  let found: Found[] = [];
  for (const item of items) {
    const { node, box } = item;
    if (!isLabelled(item)) continue;
    const role = roleOf(item);
    if (!role) continue;

    const inside = descendants(item);
    if (repeatsSwitch(item, role, inside)) continue;
    // Also true below a password field: whatever is inside one can repeat what was typed.
    const secret = item.inSecret;
    const readable = inside.filter((child) => !child.inSecret);
    const opens = role === "menu_item" || role === "card";
    const on = role === "checkbox_toggle" && isOn(item);
    const states: ElementState[] = [];
    if (node.enabled === false) states.push("disabled");
    if (node.selected === true || on) states.push("active_selected");
    if ((role === "button" || role === "icon_button") && inside.some(({ type }) => type === "activityindicator")) states.push("loading_inline");

    let lines: string[];
    if (secret) lines = [];
    else if (role === "text_input") lines = [str(node.value) || str(node.placeholder) || str(node.label)];
    else if (str(node.label)) {
      // Rows show their value next to the title. For other controls it is only a state.
      const value = opens && readable.length === inside.length ? str(node.value) : "";
      lines = [str(node.label), str(node.label).includes(value) ? "" : value];
    } else lines = [...new Set(readable.map((child) => str(child.node.label)))];
    lines = lines.filter(Boolean);

    found.push({
      element: { bbox: box, role, states, text: clean(lines.join(" ")) },
      title: clean(lines[0] ?? ""),
      toggles: role === "checkbox_toggle" || (opens && (item.picksInside || touchy.first(box) !== undefined)),
      id: str(node.identifier),
      labels: secret ? "" : [node, ...readable.map((child) => child.node)].flatMap((part) => [str(part.label), splitWords(str(part.identifier))]).filter(Boolean).join("\n"),
      choice: opens && choiceLists.has(item.parent),
      hittable: node.hittable !== false,
      secret,
      inModal: inModal(item),
    });
  }

  if (modal) {
    found = found.flatMap((item) => (item.inModal ? [item] : occludeBehind([item.element], modal.box).map((element) => ({ ...item, element }))));
  }
  const controls = dedupe(found, size.height);

  const scrollArea = items
    .filter(({ type, box }) => SCROLLER.test(type) && height(box) >= size.height * 0.2)
    .reduce<BBox | null>((best, { box }) => (!best || area(box) > area(best) ? box : best), null);

  const system = snapshot.systemSurface as { bundleId?: string } | string | undefined;
  // `appBundleId` still names the app behind a lone alert.
  const systemAlert = !!system || loneAlert(snapshot) !== undefined;
  return {
    screen_states: modal ? ["modal_dimmed"] : [],
    elements: controls.map(({ element }) => element),
    controls: controls.map(({ inModal: _, secret: __, ...control }) => control),
    package: (typeof system === "string" ? system : system && (system.bundleId ?? "system")) || (systemAlert ? "system" : snapshot.appBundleId) || "",
    title: findTitle(items, modal?.root ?? null),
    dialog: modal?.box ?? null,
    scrollArea,
    scale,
    systemAlert,
  };
}

/** Screen strips narrow both row hit tests and duplicate searches to nearby centres. */
class CenterIndex {
  private readonly strips = new Map<number, Map<number, BBox>>();
  private readonly step: number;

  constructor(screenHeight: number) {
    // Bound the number of strips even for unusually tall virtual screens.
    this.step = Math.max(64, screenHeight / 8192);
  }

  private strip(box: BBox) {
    return Math.floor((box[1] + box[3]) / 2 / this.step);
  }

  add(box: BBox, index: number, previous?: BBox) {
    if (previous) this.strips.get(this.strip(previous))!.delete(index);
    const key = this.strip(box);
    let strip = this.strips.get(key);
    if (!strip) {
      strip = new Map();
      this.strips.set(key, strip);
    }
    strip.set(index, box);
  }

  /** Every index whose centre lies in `box`, in no particular order. */
  *within(box: BBox): Generator<number> {
    for (let key = Math.floor(box[1] / this.step); key <= Math.floor(box[3] / this.step); key++) {
      const strip = this.strips.get(key);
      if (!strip) continue;
      for (const [index, other] of strip) {
        const x = (other[0] + other[2]) / 2;
        const y = (other[1] + other[3]) / 2;
        if (x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3]) yield index;
      }
    }
  }

  first(box: BBox, matches?: (index: number) => boolean): number | undefined {
    let first: number | undefined;
    for (const index of this.within(box)) {
      if (!matches) return index;
      if ((first === undefined || index < first) && matches(index)) first = index;
    }
    return first;
  }
}

/** Rows often hold a button of the same size, and some controls are listed twice. Keep one box for each. */
function dedupe(found: Found[], screenHeight: number): Found[] {
  const kept: Found[] = [];
  const centers = new CenterIndex(screenHeight);
  const rank = ({ element }: Found) => PRIORITY[element.role] ?? 0;
  for (const item of found) {
    // IoU > 0.85 implies each box contains the other's centre. Several can match:
    // use the earliest kept slot, even when a higher-ranked winner moved strips.
    const at = centers.first(item.element.bbox, (index) => {
      const { element, inModal } = kept[index]!;
      return inModal === item.inModal && (element.role === "spinner") === (item.element.role === "spinner") && overlap(element.bbox, item.element.bbox) > 0.85;
    });
    if (at === undefined) {
      centers.add(item.element.bbox, kept.length);
      kept.push(item);
      continue;
    }
    const other = kept[at]!;
    const [winner, loser] = rank(item) > rank(other) ? [item, other] : [other, item];
    if (winner === item) centers.add(item.element.bbox, at, other.element.bbox);
    kept[at] = {
      ...winner,
      element: {
        ...winner.element,
        // The other box can repeat what was typed into a password field.
        text: winner.secret || loser.secret ? "" : winner.element.text || loser.element.text,
        states: [...new Set([...winner.element.states, ...loser.element.states])],
      },
      title: winner.title || loser.title,
      toggles: winner.toggles || loser.toggles,
      choice: winner.choice || loser.choice,
      hittable: winner.hittable && loser.hittable,
      secret: winner.secret || loser.secret,
      labels: `${winner.labels}\n${loser.labels}`,
    };
  }
  return kept;
}
