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
  checked?: boolean;
  password?: boolean;
  editable?: boolean;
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
}

export interface IosScreen extends AndroidScreen {
  controls: IosControl[];
  /** Pixels per point. */
  scale: { x: number; y: number };
}

/** Sizes in points. */
const MAX_ICON = 64;
const MIN_CARD_HEIGHT = 84;

const TOGGLE = /^(switch|checkbox|toggle|togglebutton|radiobutton)$/;
const TEXT_INPUT = /^(searchfield|textfield|securetextfield|textview|search)$/;
const BUTTON = /^(button|backbutton|popupbutton|menubutton)$/;
const ROW = /^(cell|menuitem)$/;
const SCROLLER = /^(scrollview|collectionview|collection|table|tableview|webview)$/;
/** Controls that react to a tap in the middle of the row around them. */
const ADJUSTABLE = /^(slider|stepper|segmentedcontrol|picker|pickerwheel|datepicker)$/;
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
      "find my", "trust", "transfer", "air ?drop", "(?<!i )phone\\b", "internet\\b",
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
    "결제", "구입", "구매", "주문", "구독", "기부",
  ].join("|"),
  "i",
);

/** Whether the explorer may tap a control. Only navigation is allowed: no buttons and nothing that toggles. */
export function isSafeToOpenIos(control: IosControl, level: { root: boolean }): boolean {
  const { element, title, toggles, choice, id, labels } = control;
  if (toggles || !title || element.states.length || (choice && !level.root)) return false;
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

function scaleOf({ nodes, viewport }: IosSnapshot, size: { width: number; height: number }): { x: number; y: number } {
  const app = nodes.find((node) => name(node.type) === "application" || /UIApplication$/.test(node.subrole ?? "") || /UIApplication$/.test(node.role ?? ""));
  const logical = [viewport, app?.rect].find((rect) => rect && positive(rect.width) && positive(rect.height));
  return logical ? { x: size.width / logical.width, y: size.height / logical.height } : { x: 1, y: 1 };
}

interface Item {
  node: IosNode;
  type: string;
  box: BBox;
  /** Outermost first. */
  ancestors: Item[];
  children: Item[];
}

/** Snapshot nodes as a tree, in document order, with pixel boxes clipped to the screen and to scrolling parents. */
function toItems(nodes: IosNode[], scale: { x: number; y: number }, screen: BBox): Item[] {
  const byIndex = new Map<number, Item>();
  const items: Item[] = [];
  for (const node of nodes) {
    const parent = node.parentIndex === undefined ? undefined : byIndex.get(node.parentIndex);
    const ancestors = parent ? [...parent.ancestors, parent] : [];
    const { x = 0, y = 0, width: w = 0, height: h = 0 } = node.rect ?? {};
    let box: BBox = [Math.round(x * scale.x), Math.round(y * scale.y), Math.round((x + w) * scale.x), Math.round((y + h) * scale.y)];
    if (!box.every(Number.isFinite)) box = [0, 0, 0, 0];
    box = clip(box, screen);
    for (const outer of ancestors) if (SCROLLER.test(outer.type)) box = clip(box, outer.box);
    const item: Item = { node, type: name(node.type) || name(node.kind), box, ancestors, children: [] };
    parent?.children.push(item);
    byIndex.set(node.index, item);
    items.push(item);
  }
  return items;
}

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
  const isModal = ({ node, type }: Item) =>
    MODAL.test(type) || MODAL.test(name(node.kind)) || /AlertController(?!.*(Action|Button))|SheetPresentation/.test(node.role ?? "");
  const root = visible.filter((item) => isModal(item) && !item.ancestors.some(isModal)).at(-1);
  if (root) {
    if (share(root.box) < 0.95) return { root, box: root.box };
    // The container can fill the window while its card does not.
    const inner = union(visible.filter((item) => item.ancestors.includes(root) && share(item.box) < 0.95).map(({ box }) => box));
    return inner && share(inner) < 0.95 ? { root, box: inner } : null;
  }
  if (!presented) return null;
  // A sheet at full height leaves nothing dimmed around it, so it is labelled as a normal page.
  const box = union(visible.filter((item) => item.ancestors.length > 0 && !isCovered(item) && share(item.box) < 0.95).map((item) => item.box));
  return box && share(box) < 0.85 ? { root: null, box } : null;
}

function findTitle(items: Item[], modal: Item | null): string {
  const bars = items.filter(({ type, node }) => type === "navigationbar" || name(node.kind) === "navigationbar");
  const bar = bars.filter((item) => modal && item.ancestors.includes(modal)).at(-1) ?? bars.at(-1);
  if (!bar) return "";
  const heading = items.find(
    ({ type, node, ancestors }) =>
      /^(statictext|heading|text)$/.test(type) && str(node.label) && ancestors.includes(bar) && !ancestors.some((outer) => BUTTON.test(outer.type)),
  );
  // Without a title UIKit falls back to a class name such as "Module.DetailView".
  const id = str(bar.node.identifier);
  return clean(str(heading?.node.label) || str(bar.node.label) || (/^[\w.]*(View|Controller|_)\w*$|^\w+(\.\w+)+$/.test(id) ? "" : id));
}

interface Found extends IosControl {
  element: DatasetElement & { role: WebappRole };
  inModal: boolean;
}

export function parseIosSnapshot(json: unknown, size: { width: number; height: number }): IosScreen {
  const snapshot = readIosSnapshot(json);
  const screen: BBox = [0, 0, size.width, size.height];
  const scale = scaleOf(snapshot, size);
  const items = toItems(snapshot.nodes, scale, screen);
  const modal = findModal(items, screen, snapshot.presentedSurface === "presented");

  const within = (item: Item, test: (outer: Item) => boolean) => item.ancestors.some(test);
  // A navigation bar starts right below the status bar. Without one, go by whether the phone has a notch.
  const barTops = items.filter(({ type, box }) => type === "navigationbar" && box[1] > 0 && area(box) > 0).map(({ box }) => box[1]);
  const statusBar = barTops.length ? Math.min(...barTops, 62 * scale.y) : (size.height / size.width > 2 ? 44 : 20) * scale.y;
  const isSystem = (item: Item) =>
    [item, ...item.ancestors].some(({ type }) => type === "statusbar" || type === "keyboard" || type === "key") || item.box[3] <= statusBar;

  function roleOf(item: Item): WebappRole | null {
    const { node, type, box } = item;
    const kind = name(node.kind);
    const is = (pattern: RegExp) => pattern.test(type) || pattern.test(kind);
    const w = width(box) / scale.x;
    const h = height(box) / scale.y;
    const squarish = w / h < 1.8 && h / w < 1.8;

    if (is(TOGGLE)) return "checkbox_toggle";
    // A text view that cannot be edited is only text.
    if (is(TEXT_INPUT)) return node.editable === false ? null : "text_input";
    if (type === "tab" || type === "tabbaritem" || (is(BUTTON) && (/TabBarButton/.test(node.role ?? "") || within(item, (outer) => outer.type === "tabbar")))) return "tab";
    if (is(/^link$/)) return "link";
    if (is(/^activityindicator$/)) return "spinner";
    // Horizontal progress bars show progress; only the round kind is a spinner.
    if (is(/^progressindicator$/)) return squarish ? "spinner" : null;
    // Full-screen touch targets are scrims and gesture layers, not controls.
    if (area(box) > area(screen) * 0.6) return null;
    if (is(BUTTON)) {
      const inModal = modal !== null && (!modal.root || item.ancestors.includes(modal.root));
      if (inModal && CLOSE.test(node.label || node.identifier || "")) return "modal_close";
      const showsText = item.children.some((child) => child.type === "statictext" && str(child.node.label));
      return squarish && Math.max(w, h) <= MAX_ICON && !showsText ? "icon_button" : "button";
    }
    if (is(ROW)) return h >= MIN_CARD_HEIGHT && width(box) >= size.width * 0.45 ? "card" : "menu_item";
    return null;
  }

  const centreIn = ([x1, y1, x2, y2]: BBox, box: BBox) => {
    const [x, y] = [(x1 + x2) / 2, (y1 + y2) / 2];
    return x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3];
  };
  const touchy = items.filter(({ type, node, box }) => area(box) > 0 && [type, name(node.kind)].some((value) => TOGGLE.test(value) || ADJUSTABLE.test(value) || TEXT_INPUT.test(value)));
  const isPicked = (item: Item) =>
    item.node.selected === true || item.node.checked === true || items.some(({ node, ancestors }) => /^checkmark$/i.test(node.identifier ?? "") && ancestors.includes(item));
  const choiceLists = new Set(items.filter((item) => ROW.test(item.type) && isPicked(item)).map((item) => item.ancestors.at(-1)));

  let found: Found[] = [];
  for (const item of items) {
    const { node, box } = item;
    if (width(box) < MIN_SIZE || height(box) < MIN_SIZE || isCovered(item) || isDecoration(item) || isSystem(item)) continue;
    const role = roleOf(item);
    if (!role) continue;

    const inside = items.filter(({ ancestors }) => ancestors.includes(item));
    const secret = node.password === true || item.type === "securetextfield";
    const isRow = role === "menu_item" || role === "card";
    const on = role === "checkbox_toggle" && (node.checked === true || /^(on|true|1)$/i.test(str(node.value)));
    const states: ElementState[] = [];
    if (node.enabled === false) states.push("disabled");
    if (node.selected === true || on) states.push("active_selected");
    if ((role === "button" || role === "icon_button") && inside.some(({ type }) => type === "activityindicator")) states.push("loading_inline");

    let lines: string[];
    if (secret) lines = [];
    else if (role === "text_input") lines = [str(node.value) || str(node.placeholder) || str(node.label)];
    else if (str(node.label)) {
      // Rows show their value next to the title. For other controls it is only a state.
      const value = isRow ? str(node.value) : "";
      lines = [str(node.label), str(node.label).includes(value) ? "" : value];
    } else lines = [...new Set(inside.filter((child) => !child.node.password && child.type !== "securetextfield").map((child) => str(child.node.label)))];
    lines = lines.filter(Boolean);

    found.push({
      element: { bbox: box, role, states, text: clean(lines.join(" ")) },
      title: clean(lines[0] ?? ""),
      toggles: role === "checkbox_toggle" || (isRow && touchy.some((other) => centreIn(other.box, box))),
      id: str(node.identifier),
      labels: secret ? "" : [node, ...inside.filter((child) => !child.node.password).map((child) => child.node)].flatMap((part) => [str(part.label), splitWords(str(part.identifier))]).filter(Boolean).join("\n"),
      choice: isRow && choiceLists.has(item.ancestors.at(-1)),
      inModal: modal !== null && (!modal.root || item.ancestors.includes(modal.root)),
    });
  }

  if (modal) {
    found = found.flatMap((item) => (item.inModal ? [item] : occludeBehind([item.element], modal.box).map((element) => ({ ...item, element }))));
  }
  const controls = dedupe(found);

  const scrollArea = items
    .filter(({ type, box }) => SCROLLER.test(type) && height(box) >= size.height * 0.2)
    .reduce<BBox | null>((best, { box }) => (!best || area(box) > area(best) ? box : best), null);

  const system = snapshot.systemSurface as { bundleId?: string } | string | undefined;
  return {
    screen_states: modal ? ["modal_dimmed"] : [],
    elements: controls.map(({ element }) => element),
    controls: controls.map(({ inModal: _, ...control }) => control),
    package: (typeof system === "string" ? system : system && (system.bundleId ?? "system")) || snapshot.appBundleId || "",
    title: findTitle(items, modal?.root ?? null),
    dialog: modal?.box ?? null,
    scrollArea,
    scale,
  };
}

/** Rows often hold a button of the same size, and some controls are listed twice. Keep one box for each. */
function dedupe(found: Found[]): Found[] {
  const kept: Found[] = [];
  const rank = ({ element }: Found) => PRIORITY[element.role] ?? 0;
  for (const item of found) {
    const at = kept.findIndex(
      ({ element, inModal }) =>
        inModal === item.inModal && (element.role === "spinner") === (item.element.role === "spinner") && overlap(element.bbox, item.element.bbox) > 0.85,
    );
    const other = kept[at];
    if (!other) {
      kept.push(item);
      continue;
    }
    const [winner, loser] = rank(item) > rank(other) ? [item, other] : [other, item];
    kept[at] = {
      ...winner,
      element: {
        ...winner.element,
        text: winner.element.text || loser.element.text,
        states: [...new Set([...winner.element.states, ...loser.element.states])],
      },
      title: winner.title || loser.title,
      toggles: winner.toggles || loser.toggles,
      choice: winner.choice || loser.choice,
      labels: `${winner.labels}\n${loser.labels}`,
    };
  }
  return kept;
}
