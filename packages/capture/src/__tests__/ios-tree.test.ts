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

  it("keeps no text of a password field that is listed twice when the field itself is left out", () => {
    const plain = (y: number, height: number) => node("TextField", [16, y, 370, height], { label: "s3cr3t", value: "s3cr3t", identifier: "s3cr3t" });
    const secure = (y: number, height: number, attrs: Tree["node"] = {}) => node("SecureTextField", [16, y, 370, height], { value: "s3cr3t", ...attrs });
    for (const pair of [
      // At the bottom edge the password field is a sliver and the plain one just is not, whole or cut off.
      [plain(854, 20), secure(855, 19)],
      [secure(855, 19), plain(854, 20)],
      [plain(854, 44), secure(855, 44)],
      // Too little of it is left to cover half of the plain one.
      [plain(834, 40), secure(865, 9)],
      // Anywhere else it can be covered, or not quite the same size.
      [plain(400, 40), secure(400, 40, { interactionBlocked: "covered" })],
      [plain(400, 40), secure(408, 24)],
    ]) {
      const { controls } = parse(pair);
      const text = controls.filter(({ element }) => element.bbox[3] - element.bbox[1] >= 60);
      expect(text.length).toBeGreaterThan(0);
      for (const { element, title, labels } of controls) expect([element.role, element.text, title, labels]).toEqual(["text_input", "", "", ""]);
    }
    // Listed twice at the same place and both labelled, they become one control without any text.
    expect(parse([plain(400, 40), secure(400, 40)]).controls.map(({ element, title, labels }) => [element.text, title, labels])).toEqual([["", "", ""]]);
    // The field next to a password is not one.
    expect(brief(parse([node("TextField", [16, 340, 370, 44], { value: "alice" }), secure(384, 44)]))).toEqual([["text_input", "alice"], ["text_input", ""]]);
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

  it("does not take paragraphs without roles or text with links for a text field", () => {
    // XCTest gives no roles. It reports a text view and its paragraphs with the same type.
    const view = (y: number, height: number, attrs: Tree["node"] = {}, ...children: Tree[]) => node("TextView", [36, y, 330, height], { kind: "text-view", editable: true, password: false, ...attrs }, ...children);
    const link = (y: number) => node("Link", [36, y, 290, 32], { label: "About privacy" });
    expect(brief(parse([
      view(215, 48, { value: "Allow searches." }, view(215, 48, {}, link(231))),
      view(300, 128, { value: "First. Second." }, view(300, 64, { label: "First." }), view(380, 48, { label: "Second." })),
      view(450, 32, { label: "About privacy" }, link(450)),
    ]))).toEqual([["link", "About privacy"], ["link", "About privacy"]]);
    // A note is still a field: with several lines, or with a link while someone types in it.
    expect(brief(parse([
      view(215, 200, { value: "one\ntwo" }),
      view(450, 100, { value: "see About privacy", focused: true }, link(460)),
    ]))).toEqual([["text_input", "one two"], ["text_input", "see About privacy"], ["link", "About privacy"]]);
  });

  it("takes disabled fields in rows for titles, so the rows can be opened", () => {
    const field = (y: number, attrs: Tree["node"]) => node("TextField", [36, y + 15, 300, 22.33], { kind: "text-field", editable: true, enabled: false, ...attrs });
    const screen = parse([list(
      cell(200, "Friends", { value: "1 contact" }, field(200, { value: "Friends" })),
      cell(260, "Name", {}, field(260, { value: "Name", enabled: true })),
      cell(320, "", {}, field(320, { value: "Nickname", placeholder: "Nickname" })),
      cell(380, "Code", {}, field(380, { type: "SecureTextField", kind: "secure-text-field", value: "s3cr3t" })),
      field(600, { value: "Not in a row" }),
    )]);
    expect(brief(screen)).toEqual([
      ["menu_item", "Friends 1 contact"], ["menu_item", "Name"], ["text_input", "Name"], ["menu_item", ""], ["text_input", "Nickname", "disabled"],
      ["menu_item", "Code"], ["text_input", "", "disabled"], ["text_input", "Not in a row", "disabled"],
    ]);
    expect(JSON.stringify(screen)).not.toContain("s3cr3t");
    expect(screen.controls.filter((control) => isSafeToOpenIos(control, { root: false })).map(({ title }) => title)).toEqual(["Friends"]);
  });

  it("does not open other values of a list when the picked one is marked inside its row", () => {
    const choice = (y: number, label: string, attrs: Tree["node"] = {}) => cell(y, "", {}, node("Button", [16, y, 370, 52], { label, ...attrs }));
    const safe = (...rows: Tree[]) => parse([list(...rows)]).controls.filter((control) => isSafeToOpenIos(control, { root: false })).map(({ title }) => title);
    expect(safe(choice(200, "Add to Home"), choice(260, "Library Only"))).toEqual(["Add to Home", "Library Only"]);
    expect(safe(choice(200, "Add to Home", { selected: true }), choice(260, "Library Only"))).toEqual([]);
    expect(safe(choice(200, "Add to Home", { checked: true }), choice(260, "Library Only"))).toEqual([]);
    // An info button next to the picked value does not change that.
    expect(safe(cell(200, "", {}, node("Button", [16, 200, 320, 52], { label: "A", selected: true }), node("Button", [340, 210, 30, 30], { label: "Info" })), cell(260, "B"))).toEqual([]);

    // A switch that is on, and choices next to each other in one row, say nothing about the rows below.
    const pair = [node("Button", [16, 260, 185, 52], { label: "Light", selected: true }), node("Button", [201, 260, 185, 52], { label: "Dark" })];
    expect(safe(cell(200, "Bold", {}, node("Switch", [320, 210, 51, 31], { value: "1", checked: true })), cell(260, "Mode", {}, ...pair), cell(320, "Text Size"))).toEqual(["Text Size"]);
    expect(safe(cell(260, "Mode", {}, node("SegmentedControl", [16, 260, 370, 52], { kind: "segmented-control" }, pair[0]!)), cell(320, "Text Size"))).toEqual(["Text Size"]);
  });

  it("labels a switch row once", () => {
    const bare = (y: number, value: string, attrs: Tree["node"] = {}) => node("Switch", [305, y + 12, 63, 28], { value, checked: value === "1", ...attrs });
    const row = (y: number, label: string, value: string, ...extra: Tree[]) => node("Switch", [36, y + 12, 330, 28], { label, value, checked: value === "1" },
      node("Button", [36, y + 16, 90, 20], { label }), bare(y, value), ...extra);
    const screen = parse([list(
      cell(200, "", {}, row(200, "StandBy", "1")),
      cell(260, "Previews", {}, row(260, "Previews", "0")),
      node("Switch", [16, 320, 370, 52], { label: "Badges", value: "1" }, bare(320, "1")),
      // Another button in the row, or text next to the switch, is not a repetition.
      cell(380, "", {}, row(380, "Focus", "0", node("Button", [200, 390, 60, 30], { label: "Edit" }))),
      cell(440, "", {}, row(440, "Share", "0"), node("StaticText", [36, 470, 200, 16], { label: "With everyone" })),
      cell(500, "Plain", {}, bare(500, "0")),
      cell(560, "", {}, node("Switch", [36, 572, 330, 28], { label: "Hidden", interactionBlocked: "covered" }, bare(560, "1"))),
    )]);
    expect(brief(screen)).toEqual([
      ["checkbox_toggle", "StandBy", "active_selected"], ["checkbox_toggle", "Previews"], ["checkbox_toggle", "Badges", "active_selected"],
      ["checkbox_toggle", "Focus"], ["button", "Edit"], ["menu_item", "Share With everyone"], ["checkbox_toggle", "Share"],
      ["menu_item", "Plain"], ["checkbox_toggle", ""], ["menu_item", "Hidden"], ["checkbox_toggle", "", "active_selected"],
    ]);
    expect(screen.controls.some((control) => isSafeToOpenIos(control, { root: true }))).toBe(false);
  });

  it("leaves out section headers and footers, but not the controls in them", () => {
    const header = (y: number, role: string, ...children: Tree[]) => cell(y, "Section", { role, subrole: "UICollectionViewListCell" }, ...children);
    expect(brief(parse([list(
      header(200, "SwiftUI.ListCollectionViewHeaderFooter", node("Button", [300, 210, 80, 30], { label: "Show All" })),
      cell(260, "General", { role: "SwiftUI.ListCollectionViewCell" }),
      header(320, "UITableViewHeaderFooterView"),
    )]))).toEqual([["button", "Show All"], ["menu_item", "General"]]);
  });

  it("knows a system alert that hides the app from the snapshot", () => {
    const alert = { nodes: [
      { index: 0, type: "Alert", label: "Allow access?", rect: { x: 41, y: 299, width: 320, height: 303.33 }, hittable: false },
      { index: 1, parentIndex: 0, type: "Button", label: "Continue", rect: { x: 205, y: 539, width: 140, height: 48 } },
    ], appBundleId: BUNDLE, viewport: { width: 320, height: 303.33 }, presentedSurface: "presented" };
    expect(parseIosSnapshot(alert, SIZE)).toMatchObject({
      systemAlert: true, package: "system", scale: { x: 3, y: 3 }, dialog: [123, 897, 1083, 1807], elements: [{ bbox: [615, 1617, 1035, 1761], text: "Continue" }],
    });
    expect(parse([node("Alert", [41, 299, 320, 303])])).toMatchObject({ systemAlert: false, package: BUNDLE });
    expect(parse([], { systemSurface: { kind: "payment", bundleId: "com.example.pay" } })).toMatchObject({ systemAlert: true, package: "com.example.pay" });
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

  it("keeps one box for a row and its only button, which leaves just the padding around it free", () => {
    const row = (y: number, label: string, button: Rect, attrs: Tree["node"] = {}, ...more: Tree[]) =>
      cell(y, label, {}, node("Button", button, { label: `Theme, ${label}`, ...attrs }), ...more);
    const screen = parse([list(
      row(200, "Automatic", [36, 209, 330, 34], { enabled: false }),
      row(260, "Short", [36, 276, 330, 20], { kind: "popupbutton" }, node("Other", [36, 276, 330, 20])),
      node("Cell", [16, 320, 370, 200], { label: "Overview" }, node("Other", [16, 320, 370, 200], {}, node("Button", [36, 335, 330, 170], { label: "Overview, with an introduction" }))),
      // The screen cuts off the lower half of both, so only the space above them can be compared.
      node("Cell", [16, 840, 370, 34], { label: "Cut" }, node("Button", [36, 849, 330, 25], { label: "Cut off" })),
    )]);
    expect(brief(screen)).toEqual([["menu_item", "Automatic", "disabled"], ["menu_item", "Short"], ["card", "Overview"], ["menu_item", "Cut"]]);
    expect(screen.elements.map(({ bbox }) => bbox)).toEqual([[48, 600, 1158, 756], [48, 780, 1158, 936], [48, 960, 1158, 1560], [48, 2520, 1158, 2622]]);
    // The explorer still sees what the button says.
    expect(screen.controls[0]!.labels).toContain("Theme, Automatic");
    expect(Object.keys(screen.controls[0]!).sort()).toEqual(["choice", "element", "hittable", "id", "labels", "title", "toggles"]);
  });

  it("keeps buttons that are only a part of their row", () => {
    const button = (rect: Rect, label = "Button") => node("Button", rect, { label });
    const roles = (row: Tree) => parse([list(row)]).elements.map(({ role }) => role);
    // At the end of the row, or next to each other.
    expect(roles(cell(200, "Row", {}, button([300, 209, 66, 34])))).toEqual(["menu_item", "button"]);
    expect(roles(cell(200, "Row", {}, button([66, 209, 320, 34])))).toEqual(["menu_item", "button"]);
    expect(roles(cell(200, "Row", {}, button([36, 209, 160, 34]), button([206, 209, 160, 34])))).toEqual(["menu_item", "button", "button"]);
    // One that leaves room for more: below a text, or in the middle of a card.
    expect(roles(node("Cell", [16, 200, 370, 80], { label: "Row" }, button([36, 240, 330, 34])))).toEqual(["menu_item", "button"]);
    expect(roles(node("Cell", [16, 200, 370, 200], { label: "Row" }, button([36, 280, 330, 40])))).toEqual(["card", "button"]);
    // In a row with a second control, both stay.
    expect(roles(cell(200, "Row", {}, button([36, 209, 330, 34]), button([326, 211, 30, 30], "Info")))).toEqual(["menu_item", "button", "icon_button"]);
    expect(roles(cell(200, "Row", {}, button([36, 209, 330, 34]), node("Link", [36, 215, 90, 20], { label: "More" })))).toEqual(["menu_item", "button", "link"]);
    // Without a row around it, a button is just a button.
    expect(roles(button([36, 209, 330, 34]))).toEqual(["button"]);
  });

  /** A bar at its height while the page is scrolled. */
  const bar = (...children: Tree[]) => node("NavigationBar", [0, 62, 402, 54], { kind: "navigation-bar", identifier: "Page" }, node("Button", [16, 62, 44, 44], { label: "Back" }), ...children);
  const title = node("StaticText", [170, 74, 60, 21], { label: "Page" });

  it("leaves out rows behind the title of a navigation bar and cuts those that are halfway", () => {
    const rows = list(cell(12, "Above"), cell(64, "Behind", {}, node("Switch", [320, 75, 51, 31], { label: "Hidden", value: "1" })), cell(82, "Mostly behind"), cell(100, "Halfway"), cell(160, "Below"));
    // The order of the bar and the list does not matter.
    for (const tree of [[bar(title), rows], [rows, bar(title)]]) {
      const { elements } = parse(tree);
      expect(elements.filter(({ role }) => role === "menu_item").map(({ text, bbox }) => [text, bbox])).toEqual([["Halfway", [48, 348, 1158, 456]], ["Below", [48, 480, 1158, 636]]]);
      expect(elements.filter(({ role }) => role !== "menu_item").map(({ text }) => text)).toEqual(["Back"]);
    }
  });

  it("only hides what a navigation bar is in front of, not the lists above a lower panel", () => {
    const button = (y: number, label: string) => node("Button", [16, y, 370, 44], { label });
    const upper = node("ScrollView", [0, 0, 402, 440], {}, button(66, "Behind"), button(200, "Upper"), button(400, "Last"));
    const panel = [
      node("NavigationBar", [0, 430, 402, 54], {}, node("StaticText", [170, 442, 60, 21], { label: "Panel" })),
      node("ScrollView", [0, 430, 402, 444], {}, button(436, "Behind panel"), button(600, "Lower")),
    ];
    const shown = parse([bar(title), upper, ...panel]).elements.map(({ text, bbox }) => [text, bbox[1], bbox[3]]);
    // The last one ends where the panel starts.
    expect(shown).toEqual([["Back", 186, 318], ["Upper", 600, 732], ["Last", 1200, 1290], ["Lower", 1800, 1932]]);
  });

  it("keeps the role of a card that is partly behind a navigation bar", () => {
    const { elements } = parse([bar(title), list(node("Cell", [16, 70, 370, 110], { label: "Card" }))]);
    expect(elements.map(({ role, bbox }) => [role, bbox])).toEqual([["icon_button", [48, 186, 180, 318]], ["card", [48, 348, 1158, 540]]]);
  });

  it("keeps controls that can be seen through or beside a navigation bar", () => {
    const page = list(node("Button", [65, 75, 62, 62], { label: "Call" }));
    const texts = (...tree: Tree[]) => parse(tree).elements.map(({ text }) => text);
    // Without a title there is nothing to blur the page for. Text in a button of the bar is no title.
    expect(texts(bar(), page)).toEqual(["Back", "Call"]);
    expect(texts(bar(node("Button", [300, 66, 80, 36], { label: "Edit" }, node("StaticText", [310, 74, 60, 21], { label: "Edit" }))), page)).toEqual(["Back", "Edit", "Call"]);
    // A button that floats above the page does not scroll below the bar.
    expect(texts(bar(title), node("Button", [65, 75, 62, 62], { label: "Float" }))).toEqual(["Back", "Float"]);
    // The bar of one column in a split view, a container as large as the page, and a bar below a sheet.
    const column = node("NavigationBar", [200, 62, 202, 54], {}, node("StaticText", [250, 74, 60, 21], { label: "Detail" }));
    expect(texts(column, page)).toEqual(["Call"]);
    expect(texts(node("NavigationBar", [0, 0, 402, 874], {}, title), page)).toEqual(["Call"]);
    expect(texts(bar(title), node("Sheet", [0, 70, 402, 804], {}, page))).toContain("Call");
  });

  it("leaves out slivers of rows at the edge of the screen", () => {
    // Snapshots cut rects off at the screen, so nothing in them says that a row is taller.
    const row = (y: number, height: number, label: string) => node("Cell", [16, y, 370, height], { label });
    expect(brief(parse([list(row(200, 52, "Whole"), row(869, 5, "Sliver"))]))).toEqual([["menu_item", "Whole"]]);
    expect(brief(parse([list(row(861, 13, "Edge"))]))).toEqual([]);
    expect(brief(parse([list(row(845, 29, "Half"))]))).toEqual([["menu_item", "Half"]]);
    // The same when the rect is whole. Controls that are small by themselves stay, away from the edge.
    expect(brief(parse([list(row(856, 52, "Whole rect"), node("Link", [36, 400, 90, 16], { label: "More" }))]))).toEqual([["link", "More"]]);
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
