import { describe, expect, it } from "vitest";
import { isSafeToOpenIos, parseIosSnapshot, type IosNode, type IosScreen } from "../ios-tree.js";

/** iPhone 17 Pro: 402x874 points at 3x. */
const SIZE = { width: 1206, height: 2622 };
const BUNDLE = "com.apple.Preferences";

type Rect = [x: number, y: number, width: number, height: number];
interface Tree {
  node: Partial<IosNode> & Record<string, unknown>;
  children: Tree[];
}

const node = (type: string, [x, y, width, height]: Rect, attrs: Tree["node"] = {}, ...children: Tree[]): Tree => ({
  node: { type, kind: type.toLowerCase(), rect: { x, y, width, height }, enabled: true, hittable: true, ...attrs },
  children,
});

/** Flatten to the shape of `agent-device snapshot -i --json`, below a root application node. */
function snapshot(children: Tree[], data: Record<string, unknown> = {}) {
  const nodes: unknown[] = [];
  const add = (tree: Tree, depth: number, parentIndex?: number) => {
    const index = nodes.length;
    nodes.push({ index, ...(parentIndex !== undefined && { parentIndex }), depth, ref: `e${index + 1}`, ...tree.node });
    for (const child of tree.children) add(child, depth + 1, index);
  };
  add(node("Other", [0, 0, 402, 874], { subrole: "UIApplication", label: "설정", hittable: false }, ...children), 0);
  return { success: true, data: { nodes, appBundleId: BUNDLE, viewport: { width: 402, height: 874 }, presentedSurface: "absent", truncated: false, ...data } };
}

const parse = (children: Tree[], data?: Record<string, unknown>) => parseIosSnapshot(snapshot(children, data), SIZE);
const brief = ({ elements }: IosScreen) => elements.map(({ role, text, states }) => [role, text, ...states]);
const list = (...rows: Tree[]) => node("CollectionView", [0, 0, 402, 874], {}, ...rows);
const cell = (y: number, label: string, attrs: Tree["node"] = {}, ...children: Tree[]) => node("Cell", [16, y, 370, 52], { label, ...attrs }, ...children);
const navigation = (identifier: string, ...children: Tree[]) => node("NavigationBar", [0, 62, 402, 106], { kind: "navigation-bar", identifier }, ...children);

describe("parseIosSnapshot", () => {
  it("scales points to pixels and clips to the screen", () => {
    const rows = [list(
      node("Cell", [16, 293.3333333333333, 370, 52.333333333333314], { label: "일반" }),
      node("Cell", [16, 834.3333333333334, 500, 90], { label: "Bottom" }),
    )];
    const expected = [[48, 880, 1158, 1037], [48, 2503, 1206, 2622]];
    const screen = parse(rows);
    expect(screen.scale).toEqual({ x: 3, y: 3 });
    expect(screen.elements.map(({ bbox }) => bbox)).toEqual(expected);
    expect(screen.package).toBe(BUNDLE);
    expect(screen.scrollArea).toEqual([0, 0, 1206, 2622]);
    // Without a viewport the application node gives the same scale.
    expect(parse(rows, { viewport: undefined }).elements.map(({ bbox }) => bbox)).toEqual(expected);
    const bare = { nodes: [{ index: 0, type: "Button", label: "Go", rect: { x: 10, y: 100, width: 100, height: 40 } }] };
    expect(parseIosSnapshot(bare, SIZE).elements[0]!.bbox).toEqual([10, 100, 110, 140]);
  });

  it("maps native controls to dataset roles", () => {
    const screen = parse([
      navigation("Example", node("Button", [16, 66, 44, 44], { label: "Back", identifier: "BackButton" }), node("Button", [300, 66, 90, 44], { label: "Edit list" })),
      node("Other", [0, 170, 402, 600], {},
        node("Cell", [16, 180, 370, 52], { label: "General" }),
        node("Cell", [16, 240, 370, 91], { label: "Profile" }),
        node("Switch", [320, 340, 51, 31], { label: "Alerts", value: "1" }),
        node("Link", [16, 390, 120, 24], { label: "Learn more" }),
        node("ActivityIndicator", [190, 430, 20, 20]),
        node("ProgressIndicator", [16, 460, 370, 10]),
        node("Button", [16, 480, 370, 50], { label: "Continue" }),
        node("SecureTextField", [16, 540, 370, 40], { label: "Code", value: "hunter2" }),
        node("TextView", [16, 590, 370, 40], { label: "Read only", editable: false })),
      node("Toolbar", [0, 700, 402, 86], {}, node("SearchField", [33, 720, 336, 38], { kind: "search", label: "검색", value: "검색" },
        node("Button", [335, 728, 18, 22], { label: "받아쓰기" }), node("Button", [335, 728, 18, 22], { label: "받아쓰기" }))),
      node("TabBar", [0, 790, 402, 84], {}, node("Button", [0, 790, 200, 50], { label: "Home", selected: true }), node("Tab", [200, 790, 200, 50], { label: "Browse" })),
    ]);
    expect(brief(screen)).toEqual([
      ["icon_button", "Back"], ["button", "Edit list"], ["menu_item", "General"], ["card", "Profile"], ["checkbox_toggle", "Alerts", "active_selected"],
      ["link", "Learn more"], ["spinner", ""], ["button", "Continue"], ["text_input", ""], ["text_input", "검색"], ["icon_button", "받아쓰기"],
      ["tab", "Home", "active_selected"], ["tab", "Browse"],
    ]);
    expect(screen.title).toBe("Example");
    expect(JSON.stringify(screen)).not.toContain("hunter2");
  });

  it("never keeps text from a password field, however the snapshot names it", () => {
    const secret = (y: number, attrs: Tree["node"] = {}, ...children: Tree[]) =>
      node("Other", [120, y, 250, 40], { kind: "SecureTextField", label: "s3cr3t", value: "s3cr3t", ...attrs }, ...children);
    const screen = parse([
      secret(200),
      node("Other", [16, 260, 370, 40], { kind: "text-field", password: true, value: "s3cr3t" }),
      // A row without a label takes its text from what is inside it.
      node("Cell", [16, 320, 370, 52], { value: "s3cr3t" }, node("StaticText", [20, 330, 80, 20], { label: "PIN" }), secret(326, {}, node("StaticText", [130, 330, 90, 20], { label: "s3cr3t" }))),
      // The same box twice, once without any sign that it is a password.
      node("TextField", [120, 400, 250, 40], { value: "s3cr3t" }), secret(400),
    ]);
    expect(brief(screen)).toEqual([["text_input", ""], ["text_input", ""], ["menu_item", "PIN"], ["text_input", ""], ["text_input", ""]]);
    expect(JSON.stringify(screen.elements)).not.toContain("s3cr3t");
  });

  it("keeps no text from a control inside a password field", () => {
    const screen = parse([
      navigation("Sign in", node("SecureTextField", [16, 70, 370, 40], {}, node("StaticText", [20, 75, 90, 20], { label: "s3cr3t" }))),
      node("SecureTextField", [16, 200, 370, 60], {},
        // Neither of these says that it is a password. The second one is two levels down.
        node("TextField", [20, 205, 200, 20], { value: "s3cr3t" }),
        node("Other", [20, 230, 300, 28], {}, node("TextField", [20, 232, 200, 20], { value: "s3cr3t", label: "s3cr3t" }))),
      node("TextField", [16, 300, 370, 40], { value: "alice" }),
    ]);
    expect(brief(screen)).toEqual([["text_input", ""], ["text_input", ""], ["text_input", ""], ["text_input", ""], ["text_input", "alice"]]);
    expect(screen.title).toBe("Sign in");
    expect(JSON.stringify(screen)).not.toContain("s3cr3t");
  });

  it("does not take text that is only shown for a text field", () => {
    // Attributes as agent-device 0.22 reports them on iOS 27. `editable` is true for all of these.
    const text = { editable: true, password: false };
    const paragraph = (y: number) => node("StaticText", [36, y, 310, 48], { role: "_AXUITextViewParagraphElement", value: "Allow Apple to store your searches." });
    const footer = node("TextView", [36, 215, 330, 48], { ...text, kind: "text-view", role: "UITextView", value: "Allow Apple to store your searches." }, paragraph(215));
    const note = node("TextView", [36, 535, 330, 22], { ...text, kind: "text-view", role: "UITextView", label: "Notes", value: "hello there" }, node("Other", [36, 535, 330, 22], { role: "_UIScrollViewScrollIndicator" }));
    expect(brief(parse([footer, note]))).toEqual([["text_input", "hello there"]]);

    const { editable: _, ...unknown } = text;
    expect(brief(parse([node("TextView", [36, 215, 330, 48], { ...unknown, value: "Read only" }), node("TextField", [36, 300, 330, 40], { ...unknown, value: "Name" })]))).toEqual([["text_input", "Name"]]);

    // Health Details: the value at the end of a row is no field until someone taps Edit.
    const value = (y: number, attrs: Tree["node"] = {}) => node("TextField", [283, y + 16, 67.67, 22], { ...text, value: "Not Set", ...attrs });
    expect(brief(parse([list(cell(420, "Blood Type", {}, value(420)), cell(480, "Sex", {}, value(480, { type: "TextView" })))]))).toEqual([["menu_item", "Blood Type"], ["menu_item", "Sex"]]);
    // Fields in a form fill the row or what the title leaves of it, and one with focus is a field at any size.
    expect(brief(parse([list(
      cell(420, "", {}, node("TextField", [36, 435, 330, 22], { ...text, value: "First name" })),
      cell(480, "Name", {}, node("TextField", [140, 495, 230, 22], { ...text, value: "iPhone" })),
      cell(540, "Weight", {}, value(540, { focused: true })),
      cell(600, "Code", {}, node("SecureTextField", [283, 616, 67, 22], text)),
    )])).filter(([role]) => role === "text_input")).toEqual([["text_input", "First name"], ["text_input", "iPhone"], ["text_input", "Not Set"], ["text_input", ""]]);
  });

  it("marks toggles and disabled controls", () => {
    const toggle = (y: number, attrs: Tree["node"]) => node("Switch", [320, y, 51, 31], attrs);
    expect(brief(parse([
      toggle(200, { value: "0" }), toggle(240, { value: "On" }), toggle(280, { checked: true }), toggle(320, { selected: true }), toggle(360, { value: "1", enabled: false }),
      node("Button", [16, 400, 370, 50], { label: "Next", enabled: false }),
      node("Button", [16, 460, 370, 50], { label: "Saving" }, node("ActivityIndicator", [30, 475, 20, 20])),
    ])).map(([, , ...states]) => states)).toEqual([
      [], ["active_selected"], ["active_selected"], ["active_selected"], ["disabled", "active_selected"], ["disabled"], ["loading_inline"], [],
    ]);
  });

  it("knows which rows change something when tapped", () => {
    const screen = parse([list(
      cell(200, "Bold Text", {}, node("Switch", [320, 210, 51, 31], { value: "0" })),
      // SwiftUI reports the switch with the size of its row.
      cell(260, "Reduce Motion", {}, node("Switch", [16, 260, 370, 52], { label: "Reduce Motion", value: "0" })),
      cell(320, "Brightness", {}, node("Slider", [30, 330, 340, 30])),
      cell(380, "Spacing"),
    )]);
    expect(brief(screen).map(([role]) => role)).toEqual(["menu_item", "checkbox_toggle", "checkbox_toggle", "menu_item", "menu_item"]);
    expect(screen.controls.map(({ toggles }) => toggles)).toEqual([true, true, true, true, false]);
    expect(screen.controls.map((control) => isSafeToOpenIos(control, { root: true }))).toEqual([false, false, false, false, true]);

    const picker = parse([list(cell(200, "Large", { selected: true }), cell(260, "Small"))]);
    expect(isSafeToOpenIos(picker.controls[1]!, { root: false })).toBe(false);
  });

  it("keeps one box for a row and the button that fills it", () => {
    const screen = parse([list(cell(200, "Apple 계정", {}, node("Button", [16, 200, 370, 52], { label: "로그인하십시오.", identifier: "primaryAppleAccount" })))]);
    expect(brief(screen)).toEqual([["menu_item", "Apple 계정"]]);
    expect(screen.controls[0]!.labels).toContain("Apple Account");
  });

  it("drops covered nodes, overlays, scroll bars, the status bar and tiny or off-screen boxes", () => {
    const covered = { interactionBlocked: "covered", hittable: false };
    expect(brief(parse([
      node("StatusBar", [0, 0, 402, 62], {}, node("Button", [300, 20, 60, 60], { label: "Battery" })),
      node("Button", [20, 10, 60, 30], { label: "Clock" }),
      list(
        node("Button", [0, 738, 402, 136], { identifier: "AdditionalDimmingOverlay" }),
        cell(200, "Visible"), cell(820, "암호", covered),
        node("Button", [369, 116, 30, 600], { role: "_UIScrollViewScrollIndicator" }),
        node("Button", [369, 116, 30, 600], { label: "수직 스크롤 막대, 2페이지" }),
        node("Button", [369, 116, 30, 600], { label: "Vertical scroll bar, 2 pages" }),
        node("Button", [100, 300, 2, 40], { label: "Thin" }), node("Button", [500, 300, 50, 40], { label: "Off screen" }),
      ),
    ]))).toEqual([["menu_item", "Visible"]]);
  });

  it("tags what is behind an alert and leaves out what it covers", () => {
    const page = list(cell(200, "Behind"), cell(400, "Covered"));
    const buttons = [node("Button", [76, 480, 120, 44], { label: "취소" }), node("Button", [206, 480, 120, 44], { label: "OK" })];
    const screen = parse([page, node("Alert", [66, 340, 270, 200], { label: "Rename?" }, ...buttons)]);
    expect(screen.screen_states).toEqual(["modal_dimmed"]);
    expect(screen.dialog).toEqual([198, 1020, 1008, 1620]);
    expect(brief(screen)).toEqual([["menu_item", "Behind", "occluded_behind_modal"], ["modal_close", "취소"], ["button", "OK"]]);

    // The same button outside an alert is a normal one.
    expect(brief(parse(buttons))).toEqual([["button", "취소"], ["button", "OK"]]);
  });

  it("finds a presented sheet without a container, unless it fills the screen", () => {
    const close = node("Button", [340, 520, 44, 44], { label: "Close" });
    const half = parse([node("Other", [0, 500, 402, 374], {}, close)], { presentedSurface: "presented" });
    expect(half.dialog).toEqual([0, 1500, 1206, 2622]);
    expect(brief(half)).toEqual([["modal_close", "Close"]]);
    expect(parse([node("Other", [0, 62, 402, 812], {}, close)], { presentedSurface: "presented" }).screen_states).toEqual([]);
  });

  it("reads the title from the navigation bar", () => {
    expect(parse([navigation("설정")]).title).toBe("설정");
    expect(parse([navigation("MyApp.DetailView", node("Button", [16, 66, 90, 44], { label: "Back" }, node("StaticText", [20, 70, 60, 20], { label: "Back" })),
      node("StaticText", [150, 70, 100, 20], { label: "Details" }))]).title).toBe("Details");
    expect(parse([navigation("MyApp.DetailView")]).title).toBe("");
  });

  it.each([874, 260_000])("labels a 5,000-node list with a %i-point viewport", (height) => {
    const size = { width: 402, height };
    const nodes: IosNode[] = [{ index: 0, type: "Table", rect: { x: 0, y: 0, ...size } }];
    for (let index = 1; index < 5_000; index++) {
      const y = 60 + (index - 1) * 52;
      nodes.push({ index, parentIndex: 0, type: "Cell", label: `Row ${index}`, rect: { x: 16, y, width: 370, height: 50 } });
    }
    const { controls } = parseIosSnapshot({ nodes }, size);
    const count = height === 874 ? 16 : 4_999;
    expect(controls).toHaveLength(count);
    expect(controls[0]!.title).toBe("Row 1");
    expect(controls.at(-1)!.title).toBe(`Row ${count}`);
  });

  it("keeps document order across interleaved subtrees and ignores forward parent references", () => {
    const rect = { x: 10, y: 120, width: 340, height: 60 };
    const nodes: IosNode[] = [
      { index: 90, parentIndex: 20, type: "StaticText", label: "Unlinked" },
      { index: 20, type: "Cell", rect },
      { index: 12, parentIndex: 20, type: "Other", label: "A" },
      { index: 4, parentIndex: 20, type: "StaticText", label: "B" },
      { index: 7, type: "Cell", rect: { ...rect, y: 210 }, label: "Other row" },
      { index: 1, parentIndex: 12, type: "StaticText", label: "C", identifier: "checkmark" },
    ];
    const { controls } = parseIosSnapshot({ nodes }, SIZE);
    expect(controls.map(({ element, labels, choice }) => [element.text, labels, choice])).toEqual([
      ["A B C", "A\nB\nC\ncheckmark", true],
      ["Other row", "Other row", true],
    ]);
  });

  it("merges into the earliest matching slot across strips and keeps the winning box and state order", () => {
    const { controls } = parseIosSnapshot({ nodes: [
      { index: 0, type: "Button", label: "First", enabled: false, rect: { x: 10, y: 146, width: 100, height: 100 } },
      { index: 1, type: "Button", label: "Second", rect: { x: 10, y: 134, width: 100, height: 100 } },
      { index: 2, type: "Cell", label: "Row", selected: true, rect: { x: 10, y: 140, width: 100, height: 100 } },
      { index: 3, type: "Cell", label: "Tie", rect: { x: 10, y: 140, width: 100, height: 100 } },
      { index: 4, type: "Slider", rect: { x: 100, y: 230, width: 20, height: 20 } },
    ] }, SIZE);
    expect(controls).toHaveLength(2);
    expect(controls[0]).toMatchObject({
      element: { bbox: [10, 140, 110, 240], text: "Row", states: ["active_selected", "disabled"] },
      labels: "Row\nFirst\nTie", toggles: true,
    });
    expect(controls[1]!.title).toBe("Second");
  });

  it("rejects output that is not a snapshot", () => {
    expect(() => parseIosSnapshot({ success: false, error: { message: "no session" } }, SIZE)).toThrow(/no nodes/);
  });
});

describe("isSafeToOpenIos", () => {
  const row = (label: string, attrs: Tree["node"] = {}) => parse([list(cell(200, label, attrs))]).controls[0]!;

  it("opens navigation rows", () => {
    for (const title of ["General", "Accessibility", "Camera", "Clock", "Information", "iPhone Storage", "일반", "손쉬운 사용", "카메라", "스탠바이", "홈 화면 및 앱 보관함", "스크린 타임"]) {
      expect(isSafeToOpenIos(row(title), { root: true }), title).toBe(true);
    }
  });

  it("never opens account, connectivity, reset, sign-in, language or password rows", () => {
    for (const title of [
      "Apple Account", "Apple ID", "iCloud", "Sign in to your iPhone", "Sign-In & Security", "Transfer or Reset iPhone", "Erase All Content and Settings", "Delete App",
      "Airplane Mode", "Wi-Fi", "Wi\u2011Fi", "Bluetooth", "Cellular", "Personal Hotspot", "VPN & Device Management", "Face ID & Passcode", "Touch ID & Passcode",
      "Passwords", "Language & Region", "Date & Time", "Software Update", "Shut Down", "Emergency SOS", "Wallet & Apple Pay",
      "Apple 계정", "로그인", "로그아웃", "전송 또는 iPhone 재설정", "모든 콘텐츠 및 설정 지우기", "앱 삭제", "에어플레인 모드", "블루투스", "셀룰러", "개인용 핫스팟",
      "Face ID 및 암호", "암호", "비밀번호", "언어 및 지역", "날짜 및 시간", "소프트웨어 업데이트", "시스템 종료", "긴급 구조 요청", "자동 잠금",
    ]) {
      expect(isSafeToOpenIos(row(title), { root: true }), title).toBe(false);
      expect(isSafeToOpenIos(row(title.normalize("NFD")), { root: false }), title).toBe(false);
    }
    expect(isSafeToOpenIos(row("???", { identifier: "com.apple.settings.passcodeAndBiometrics" }), { root: true })).toBe(false);
    expect(isSafeToOpenIos(row("???", { identifier: "primaryAppleAccount" }), { root: true })).toBe(false);
  });

  it("never presses buttons, unnamed or disabled rows, and only starts from tabs", () => {
    const button = parse([node("Button", [16, 200, 370, 50], { label: "Continue" })]).controls[0]!;
    const tab = parse([node("Tab", [0, 790, 200, 50], { label: "Browse" })]).controls[0]!;
    expect(isSafeToOpenIos(button, { root: true })).toBe(false);
    expect(isSafeToOpenIos(row(""), { root: true })).toBe(false);
    expect(isSafeToOpenIos(row("General", { enabled: false }), { root: true })).toBe(false);
    // A tap on the centre of these would land on something else.
    expect([true, false, undefined].map((hittable) => isSafeToOpenIos(row("General", { hittable }), { root: true }))).toEqual([true, false, true]);
    expect([true, false].map((root) => isSafeToOpenIos(tab, { root }))).toEqual([true, false]);
  });
});
