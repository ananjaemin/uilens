#!/usr/bin/env node
/**
 * Writes assets/controls-<palette>.riv: a button pair, a checkbox, tabs and a dialog.
 *
 *   node demos/rive-demo/tools/build-controls.mjs
 *
 * These are ordinary Rive runtime files (format 7.0) with artboards, state machines and pointer
 * listeners, written object by object instead of exported from the Rive editor. Type and property
 * numbers come from the public MIT headers in rive-app/rive-runtime, include/rive/generated.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "../assets");

// ---------------------------------------------------------------- binary format

const [UINT, STRING, DOUBLE, COLOR, BOOL] = ["uint", "string", "double", "color", "bool"];
/** Field type of each kind in the header table. Bools are stored as uints. */
const FIELD_ID = { [UINT]: 0, [BOOL]: 0, [STRING]: 1, [DOUBLE]: 2, [COLOR]: 3 };

/** type name -> [type key, { property: [property key, kind] }] */
const component = { name: [4, STRING], parentId: [5, UINT] };
const node = { ...component, x: [13, DOUBLE], y: [14, DOUBLE], scaleX: [16, DOUBLE], scaleY: [17, DOUBLE], opacity: [18, DOUBLE] };
const input = { name: [138, STRING] };
const TYPES = {
  Backboard: [23, {}],
  Artboard: [1, { name: [4, STRING], width: [7, DOUBLE], height: [8, DOUBLE], defaultStateMachineId: [236, UINT] }],
  Node: [2, node],
  Shape: [3, node],
  Rectangle: [7, { ...component, width: [20, DOUBLE], height: [21, DOUBLE], cornerRadiusTL: [31, DOUBLE] }],
  Ellipse: [4, { ...component, width: [20, DOUBLE], height: [21, DOUBLE] }],
  PointsPath: [16, { ...component, isClosed: [32, BOOL] }],
  StraightVertex: [5, { ...component, x: [24, DOUBLE], y: [25, DOUBLE], radius: [26, DOUBLE] }],
  Fill: [20, component],
  Stroke: [24, { ...component, thickness: [47, DOUBLE], cap: [48, UINT], join: [49, UINT] }],
  SolidColor: [18, { ...component, colorValue: [37, COLOR] }],
  LinearAnimation: [31, { name: [55, STRING], duration: [57, UINT] }],
  KeyedObject: [25, { objectId: [51, UINT] }],
  KeyedProperty: [26, { propertyKey: [53, UINT] }],
  KeyFrameDouble: [30, { interpolationType: [68, UINT], value: [70, DOUBLE] }],
  KeyFrameColor: [37, { interpolationType: [68, UINT], value: [88, COLOR] }],
  StateMachine: [53, { name: [55, STRING] }],
  StateMachineBool: [59, input],
  StateMachineNumber: [56, input],
  StateMachineLayer: [57, input],
  AnimationState: [61, { animationId: [149, UINT] }],
  AnyState: [62, {}],
  EntryState: [63, {}],
  ExitState: [64, {}],
  StateTransition: [65, { stateToId: [151, UINT], duration: [158, UINT] }],
  TransitionBoolCondition: [71, { inputId: [155, UINT], opValue: [156, UINT] }],
  TransitionNumberCondition: [70, { inputId: [155, UINT], opValue: [156, UINT], value: [157, DOUBLE] }],
  StateMachineListenerSingle: [114, { targetId: [224, UINT], listenerTypeValue: [225, UINT] }],
  ListenerBoolChange: [117, { inputId: [227, UINT], value: [228, UINT] }],
  ListenerNumberChange: [118, { inputId: [227, UINT], value: [229, DOUBLE] }],
};
const LISTEN = { enter: 0, exit: 1, down: 2 };
const TOGGLE = 2; // ListenerBoolChange: 0 sets false, 1 sets true, 2 flips

function varuint(value) {
  const bytes = [];
  do {
    bytes.push((value & 0x7f) | (value > 0x7f ? 0x80 : 0));
    value >>>= 7;
  } while (value);
  return Buffer.from(bytes);
}
function encode(kind, value) {
  const four = Buffer.alloc(4);
  if (kind === UINT) return varuint(value);
  if (kind === BOOL) return Buffer.from([value ? 1 : 0]);
  if (kind === DOUBLE) return four.writeFloatLE(value), four;
  if (kind === COLOR) return four.writeUInt32LE(value), four;
  const text = Buffer.from(value, "utf8");
  return Buffer.concat([varuint(text.length), text]);
}

/** `objects` is a list of [type name, properties]. */
function encodeFile(objects) {
  const used = new Map(); // property key -> kind
  const body = objects.flatMap(([type, props]) => {
    const [typeKey, schema] = TYPES[type];
    const fields = Object.entries(props).flatMap(([name, value]) => {
      if (!schema[name]) throw new Error(`${type} has no ${name}`);
      const [key, kind] = schema[name];
      used.set(key, kind);
      return [varuint(key), encode(kind, value)];
    });
    return [varuint(typeKey), ...fields, varuint(0)];
  });
  // Header: magic, version, file id, then the property table with four 2-bit field types per word.
  const keys = [...used.keys()];
  const words = [];
  for (let i = 0; i < keys.length; i += 4) {
    const word = Buffer.alloc(4);
    word.writeUInt32LE(keys.slice(i, i + 4).reduce((bits, key, j) => bits | (FIELD_ID[used.get(key)] << (2 * j)), 0));
    words.push(word);
  }
  return Buffer.concat([Buffer.from("RIVE"), varuint(7), varuint(0), varuint(0), ...keys.map(varuint), varuint(0), ...words, ...body]);
}

// ---------------------------------------------------------------- artboards

/** Single-stroke capitals on a 10 x 14 grid, drawn for this demo so no font has to be embedded. `true` keeps a corner sharp. */
const GLYPHS = {
  A: [[[0, 14], [5, 0], [10, 14]], [[2, 9], [8, 9]]],
  C: [[[10, 2], [8, 0], [0, 0], [0, 14], [8, 14], [10, 12]]],
  D: [[[0, 7], [0, 0, true], [10, 0], [10, 14], [0, 14, true], [0, 7]]],
  E: [[[9, 0], [0, 0], [0, 14], [9, 14]], [[0, 7], [7, 7]]],
  H: [[[0, 0], [0, 14]], [[10, 0], [10, 14]], [[0, 7], [10, 7]]],
  I: [[[5, 0], [5, 14]]],
  K: [[[0, 0], [0, 14]], [[9, 0], [0, 8]], [[3, 6], [10, 14]]],
  L: [[[0, 0], [0, 14], [9, 14]]],
  M: [[[0, 14], [0, 0], [5, 8], [10, 0], [10, 14]]],
  N: [[[0, 14], [0, 0], [10, 14], [10, 0]]],
  O: [[[5, 0], [10, 0], [10, 14], [0, 14], [0, 0], [5, 0]]],
  R: [[[0, 14], [0, 0], [10, 0], [10, 8], [0, 8]], [[5, 8], [10, 14]]],
  S: [[[10, 1], [9, 0], [0, 0], [0, 7], [10, 7], [10, 14], [1, 14], [0, 13]]],
  V: [[[0, 0], [5, 14], [10, 0]]],
  W: [[[0, 0], [2.5, 14], [5, 4], [7.5, 14], [10, 0]]],
  X: [[[0, 0], [10, 14]], [[10, 0], [0, 14]]],
  "?": [[[0, 2], [1, 0], [10, 0], [10, 7], [5, 7], [5, 10]], [[5, 14], [5, 14.1]]],
};
const ROUND_CORNERS = new Set("CDORS?");
const ADVANCE = 14.5;

/** Collects one artboard. Objects added first are drawn on top. */
class Artboard {
  constructor(name, width, height) {
    this.objects = [["Artboard", { name, width, height, defaultStateMachineId: 0 }]];
    this.animations = [];
    this.inputs = [];
    this.layers = [];
    this.listeners = [];
  }

  add(type, props) {
    return this.objects.push([type, props]) - 1;
  }

  /** Paints `shape`. Returns the color object, which is what animations change. */
  paint(shape, color, stroke) {
    const paint = stroke ? this.add("Stroke", { parentId: shape, thickness: stroke, cap: 1, join: 1 }) : this.add("Fill", { parentId: shape });
    return this.add("SolidColor", { parentId: paint, colorValue: color });
  }

  rect(parentId, x, y, width, height, radius, color, { stroke, opacity = 1 } = {}) {
    const shape = this.add("Shape", { parentId, x: x + width / 2, y: y + height / 2, opacity });
    this.add("Rectangle", { parentId: shape, width, height, cornerRadiusTL: radius });
    return { shape, color: this.paint(shape, color, stroke) };
  }

  /** Transparent area that receives the pointer. */
  hit(parentId, x, y, width, height) {
    return this.rect(parentId, x, y, width, height, 0, 0xffffffff, { opacity: 0 }).shape;
  }

  lines(parentId, x, y, paths, color, thickness, { opacity = 1 } = {}) {
    const shape = this.add("Shape", { parentId, x, y, opacity });
    for (const points of paths) {
      const path = this.add("PointsPath", { parentId: shape });
      for (const [px, py] of points) this.add("StraightVertex", { parentId: path, x: px, y: py });
    }
    return { shape, color: this.paint(shape, color, thickness) };
  }

  /** Text centered on (cx, cy). */
  text(parentId, cx, cy, value, color, { size = 1, thickness = 2.4 } = {}) {
    const width = (value.length * ADVANCE - (ADVANCE - 10)) * size;
    const paths = [...value].flatMap((char, i) =>
      char === " " ? [] : GLYPHS[char].map((path) => ({ char, path: path.map(([x, y, sharp]) => [(x + i * ADVANCE) * size - width / 2, (y - 7) * size, sharp]) })));
    const shape = this.add("Shape", { parentId, x: cx, y: cy });
    for (const { char, path } of paths) {
      const id = this.add("PointsPath", { parentId: shape });
      path.forEach(([x, y, sharp], i) => {
        const isEnd = i === 0 || i === path.length - 1; // rounding an open end would eat the stroke
        this.add("StraightVertex", { parentId: id, x, y, radius: ROUND_CORNERS.has(char) && !isEnd && !sharp ? 4 * size : 0 });
      });
    }
    return { shape, color: this.paint(shape, color, thickness) };
  }

  input(type, name) {
    return this.inputs.push([type, { name }]) - 1;
  }

  /** `states` is a list of { name, set: [[object, property, value]], when: [[input, wanted value]] }. */
  layer(name, states, duration = 140) {
    const rows = [["StateMachineLayer", { name }]];
    for (const { name: animation, set } of states) {
      rows.push(["AnimationState", { animationId: this.animations.length }]);
      this.animations.push([["LinearAnimation", { name: animation, duration: 1 }], ...set.flatMap(([object, property, value]) => {
        const isColor = property === "colorValue";
        return [
          ["KeyedObject", { objectId: object }],
          ["KeyedProperty", { propertyKey: TYPES[isColor ? "SolidColor" : "Shape"][1][property][0] }],
          [isColor ? "KeyFrameColor" : "KeyFrameDouble", { interpolationType: 1, value }],
        ];
      })]);
    }
    rows.push(["AnyState", {}]);
    states.forEach(({ when }, i) => {
      rows.push(["StateTransition", { stateToId: i, duration }]);
      for (const [inputId, wanted] of when) {
        rows.push(typeof wanted === "boolean"
          ? ["TransitionBoolCondition", { inputId, opValue: wanted ? 0 : 1 }]
          : ["TransitionNumberCondition", { inputId, opValue: 0, value: wanted }]);
      }
    });
    rows.push(["EntryState", {}], ["StateTransition", { stateToId: 0 }], ["ExitState", {}]);
    this.layers.push(rows);
  }

  listen(targetId, event, ...action) {
    this.listeners.push(["StateMachineListenerSingle", { targetId, listenerTypeValue: LISTEN[event] }], action);
  }

  /** Hover highlight and a disabled look that also stops the pointer. */
  hoverAndDisable({ hit, glow, group }) {
    const hover = this.input("StateMachineBool", "hover");
    const disabled = this.input("StateMachineBool", "disabled");
    this.listen(hit, "enter", "ListenerBoolChange", { inputId: hover, value: 1 });
    this.listen(hit, "exit", "ListenerBoolChange", { inputId: hover, value: 0 });
    this.layer("Hover", [
      { name: "Rest", set: [[glow, "opacity", 0]], when: [[hover, false]] },
      { name: "Hovered", set: [[glow, "opacity", 0.16]], when: [[hover, true]] },
    ]);
    this.layer("Availability", [
      { name: "Enabled", set: [[group, "opacity", 1], [hit, "scaleX", 1]], when: [[disabled, false]] },
      { name: "Disabled", set: [[group, "opacity", 0.3], [hit, "scaleX", 0]], when: [[disabled, true]] },
    ]);
  }

  rows() {
    return [...this.objects, ...this.animations.flat(), ["StateMachine", { name: "Main" }], ...this.inputs, ...this.layers.flat(), ...this.listeners];
  }
}

const CHECK = [[[-8, 0], [-2.5, 6], [8, -6]]];

function button(name, label, { body, ink, outline, done, onDone }) {
  const art = new Artboard(name, 200, 56);
  const pressed = art.input("StateMachineBool", "pressed");
  const group = art.add("Node", { parentId: 0 });
  const hit = art.hit(group, 2, 2, 196, 52);
  const check = art.lines(group, 34, 28, CHECK, onDone, 3.4, { opacity: 0 });
  const text = art.text(group, 100, 28, label, ink);
  const glow = art.rect(group, 2, 2, 196, 52, 16, 0xffffffff, { opacity: 0 });
  const edge = art.rect(group, 3, 3, 194, 50, 15, outline, { stroke: 2 });
  const plate = art.rect(group, 2, 2, 196, 52, 16, body);
  art.layer("Press", [
    { name: "Idle", when: [[pressed, false]], set: [[plate.color, "colorValue", body], [text.color, "colorValue", ink], [edge.color, "colorValue", outline], [check.shape, "opacity", 0]] },
    { name: "Pressed", when: [[pressed, true]], set: [[plate.color, "colorValue", done], [text.color, "colorValue", onDone], [edge.color, "colorValue", done], [check.shape, "opacity", 1]] },
  ]);
  art.listen(hit, "down", "ListenerBoolChange", { inputId: pressed, value: TOGGLE });
  art.hoverAndDisable({ hit, glow: glow.shape, group });
  return art;
}

function checkbox({ accent, onAccent, surface, line }) {
  const art = new Artboard("Checkbox", 48, 48);
  const checked = art.input("StateMachineBool", "checked");
  const group = art.add("Node", { parentId: 0 });
  const hit = art.hit(group, 2, 2, 44, 44);
  const mark = art.lines(group, 24, 24, [CHECK[0].map(([x, y]) => [x * 1.25, y * 1.25])], onAccent, 5, { opacity: 0 });
  const glow = art.rect(group, 2, 2, 44, 44, 12, 0xffffffff, { opacity: 0 });
  const edge = art.rect(group, 3.5, 3.5, 41, 41, 10.5, line, { stroke: 3 });
  const plate = art.rect(group, 2, 2, 44, 44, 12, surface);
  art.layer("Check", [
    { name: "Unchecked", when: [[checked, false]], set: [[plate.color, "colorValue", surface], [edge.color, "colorValue", line], [mark.shape, "opacity", 0]] },
    { name: "Checked", when: [[checked, true]], set: [[plate.color, "colorValue", accent], [edge.color, "colorValue", accent], [mark.shape, "opacity", 1]] },
  ]);
  art.listen(hit, "down", "ListenerBoolChange", { inputId: checked, value: TOGGLE });
  art.hoverAndDisable({ hit, glow: glow.shape, group });
  return art;
}

function tabs(labels, { accent, onAccent, surface, quiet }) {
  const art = new Artboard("Tabs", 360, 56);
  const tab = art.input("StateMachineNumber", "tab");
  const left = (i) => 4 + i * 118;
  const hits = labels.map((_, i) => art.hit(0, left(i), 4, 116, 48));
  const texts = labels.map((label, i) => art.text(0, left(i) + 58, 28, label, quiet, { size: 0.86, thickness: 2.2 }));
  const pill = art.rect(0, left(0), 4, 116, 48, 14, accent);
  art.rect(0, 0, 0, 360, 56, 18, surface);
  art.layer("Tab", labels.map((label, i) => ({
    name: `Tab ${i}`,
    when: [[tab, i]],
    set: [[pill.shape, "x", left(i) + 58], ...texts.map(({ color }, j) => [color, "colorValue", i === j ? onAccent : quiet])],
  })), 200);
  hits.forEach((hit, i) => art.listen(hit, "down", "ListenerNumberChange", { inputId: tab, value: i }));
  return art;
}

function dialog({ accent, onAccent, panel, surface, onPanel, quiet, line }) {
  const art = new Artboard("Dialog", 360, 220);
  const choice = art.input("StateMachineNumber", "choice");
  const hits = [art.hit(0, 310, 14, 36, 36), art.hit(0, 20, 148, 154, 52), art.hit(0, 186, 148, 154, 52)];
  art.lines(0, 328, 32, [[[-6, -6], [6, 6]], [[6, -6], [-6, 6]]], onPanel, 3);
  const close = art.rect(0, 310, 14, 36, 36, 18, surface);
  art.text(0, 97, 174, "CANCEL", onPanel, { size: 0.86, thickness: 2.2 });
  const cancel = art.rect(0, 20, 148, 154, 52, 16, surface);
  art.text(0, 263, 174, "OK", onAccent);
  const ok = art.rect(0, 186, 148, 154, 52, 16, accent);
  art.text(0, 116, 62, "SAVE SHOW?", onPanel, { size: 1.12, thickness: 2.8 });
  art.lines(0, 24, 98, [[[0, 0], [286, 0]], [[0, 18], [204, 18]]], line, 6);
  art.rect(0, 0, 0, 360, 220, 24, panel);
  const plain = [[close.color, "colorValue", surface], [cancel.color, "colorValue", surface], [ok.color, "colorValue", accent]];
  const press = (i) => plain.map((row, j) => (i === j ? [row[0], row[1], quiet] : row));
  art.layer("Choice", [
    { name: "Open", when: [[choice, 0]], set: plain },
    { name: "Closed", when: [[choice, 1]], set: press(0) },
    { name: "Cancelled", when: [[choice, 2]], set: press(1) },
    { name: "Confirmed", when: [[choice, 3]], set: press(2) },
  ], 60);
  hits.forEach((hit, i) => art.listen(hit, "down", "ListenerNumberChange", { inputId: choice, value: i + 1 }));
  return art;
}

const dark = { surface: 0xff2a2f3d, line: 0xff5b6378, panel: 0xff1d212c, onPanel: 0xfff3f4f8, quiet: 0xff9aa2b5 };
const light = { surface: 0xffe6e9f0, line: 0xff9aa3b5, panel: 0xffffffff, onPanel: 0xff1b2130, quiet: 0xff626b7e };
const PALETTES = {
  indigo: { ...dark, accent: 0xff7c83ff, onAccent: 0xff0f1230, done: 0xff34d399, onDone: 0xff062a1d },
  amber: { ...dark, accent: 0xfff5a524, onAccent: 0xff2a1a02, done: 0xff38bdf8, onDone: 0xff04263a },
  teal: { ...light, accent: 0xff0f8f86, onAccent: 0xffffffff, done: 0xff2f6fed, onDone: 0xffffffff },
};

mkdirSync(OUT, { recursive: true });
for (const [name, p] of Object.entries(PALETTES)) {
  const artboards = [
    button("Save", "SAVE", { body: p.accent, ink: p.onAccent, outline: p.accent, done: p.done, onDone: p.onDone }),
    button("Share", "SHARE", { body: p.surface, ink: p.onPanel, outline: p.line, done: p.done, onDone: p.onDone }),
    checkbox(p),
    tabs(["LIVE", "MIXES", "SAVED"], p),
    dialog(p),
  ];
  const bytes = encodeFile([["Backboard", {}], ...artboards.flatMap((art) => art.rows())]);
  writeFileSync(join(OUT, `controls-${name}.riv`), bytes);
  console.log(`controls-${name}.riv ${bytes.length} bytes`);
}
