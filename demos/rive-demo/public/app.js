// Harborlight: a radio control panel where every control is a Rive state machine on its own <canvas>.
//
//   ?seed=7       layout, theme, sizes and control states. The same seed always gives the same screen.
//   &fresh=1      same layout, but everything starts off. The benchmark plays from here.
//   &semantics=1  turns on the Rive runtime's optional accessibility overlay.
//
// The player, stars and lighthouse switch are MIT files from rive-app. The rest comes from
// tools/build-controls.mjs. See NOTICE.md.
(() => {
  "use strict";

  const { Rive, Layout, Fit, Alignment, RuntimeLoader, SemanticMode } = window.rive;
  RuntimeLoader.setWasmUrl("/rive.wasm"); // the default is a CDN

  // ---------------------------------------------------- seeded choices

  const params = new URLSearchParams(location.search);
  const seed = Math.trunc(Number(params.get("seed") ?? 7)) || 0;
  const fresh = params.get("fresh") === "1";

  let rngState = (seed ^ 0x9e3779b9) >>> 0;
  function random() { // mulberry32
    rngState = (rngState + 0x6d2b79f5) >>> 0;
    let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  const between = (min, max) => Math.round(min + random() * (max - min));
  const pick = (list) => list[Math.floor(random() * list.length)];
  const chance = (p) => random() < p;
  const shuffle = (list) => list.map((item) => [random(), item]).sort((a, b) => a[0] - b[0]).map(([, item]) => item);

  const theme = pick([
    { page: "#0c0f16", ink: "#f4f5f8", soft: "#a4abbb" },
    { page: "#131a2b", ink: "#eef2ff", soft: "#a7b2cf" },
    { page: "#1c1917", ink: "#faf7f2", soft: "#b8aea3" },
    { page: "#ffffff", ink: "#161a22", soft: "#5b6474" },
    { page: "#f3efe6", ink: "#231f18", soft: "#6a6252" },
    { page: "#dfe7ee", ink: "#131b24", soft: "#4f5d6b" },
  ]);
  const controls = `/controls-${pick(["indigo", "amber", "teal"])}.riv`;
  const wide = innerWidth >= 700;

  const start = {
    playing: chance(0.5), rating: between(0, 5), night: chance(0.5), tab: between(0, 2),
    captions: chance(0.5), autoDim: chance(0.5), saved: chance(0.2), shared: chance(0.3), dialog: chance(0.3),
    autoDimDisabled: chance(0.4), shareDisabled: chance(0.4), saveDisabled: chance(0.3),
  };
  if (start.dialog) start.saveDisabled = false;
  if (fresh) {
    Object.assign(start, {
      playing: false, rating: 0, night: false, tab: 0, captions: false, autoDim: false,
      saved: false, shared: false, dialog: false, saveDisabled: false,
    });
  }

  // ---------------------------------------------------- tiles

  // `parts` gives each control's role and box in artboard units, read from the .riv files.
  const flags = (disabled, selected) => [...(disabled ? ["disabled"] : []), ...(selected ? ["active_selected"] : [])];
  const button = (label, name) => ({
    file: controls, artboard: label, size: [200, 56],
    parts: ({ pressed, disabled }) => [["button", flags(disabled, pressed), name, [2, 2, 198, 54]]],
  });
  const checkbox = (name) => ({
    file: controls, artboard: "Checkbox", size: [48, 48], caption: name,
    parts: ({ checked, disabled }) => [["checkbox_toggle", flags(disabled, checked), name, [2, 2, 46, 46]]],
  });
  const TILES = {
    player: {
      file: "/player.riv", artboard: "New Artboard", machine: "State Machine", size: [500, 500], caption: "On air now",
      // The runtime reports a transition by the name of the animation it enters.
      parts: (_, entered) => [["icon_button", flags(false, entered.has("Open")), "Play",
        entered.has("Open") ? [58, 180, 442, 280] : [199, 180, 301, 280]]],
    },
    rating: {
      file: "/rating.riv", artboard: "New Artboard", machine: "State Machine 1", size: [500, 500], caption: "Rate this show",
      parts: ({ rating }) => [1, 2, 3, 4, 5].map((n) =>
        ["icon_button", flags(false, n <= rating), `${n} of 5 stars`, [80 + 70 * (n - 1), 216, 140 + 70 * (n - 1), 276]]),
    },
    night: {
      file: "/night.riv", artboard: "Main Artboard", machine: "Main State Machine", size: [600, 500], caption: "Night light",
      parts: (_, entered) => [["checkbox_toggle", flags(false, entered.has("Day to Night")), "Night light", [220, 319, 380, 399]]],
    },
    tabs: {
      file: controls, artboard: "Tabs", size: [360, 56],
      parts: ({ tab }) => ["Live", "Mixes", "Saved"].map((name, i) => ["tab", flags(false, i === tab), name, [4 + 118 * i, 4, 120 + 118 * i, 52]]),
    },
    captions: checkbox("Captions"),
    autoDim: checkbox("Auto-dim"),
    save: button("Save", "Save"),
    share: button("Share", "Share"),
    dialog: {
      file: controls, artboard: "Dialog", size: [360, 220], modal: true,
      parts: () => [
        ["modal_close", [], "Close", [310, 14, 346, 50]],
        ["button", [], "Cancel", [20, 148, 174, 200]],
        ["button", [], "OK", [186, 148, 340, 200]],
      ],
    },
  };

  // ---------------------------------------------------- page

  const scrim = document.getElementById("scrim");
  for (const [name, value] of Object.entries({
    page: theme.page, ink: theme.ink, soft: theme.soft,
    margin: `${between(14, wide ? 40 : 20)}px`, gap: `${between(10, wide ? 24 : 13)}px`, radius: `${between(0, 26)}px`,
    columns: wide ? 3 : 1, align: pick(["flex-start", "center", "space-between"]), stack: pick(["flex-start", "center", "space-between"]), dim: between(48, 72) / 100,
  })) document.documentElement.style.setProperty(`--${name}`, value);

  function figure(name, width, height) {
    const element = document.createElement("figure");
    const canvas = Object.assign(document.createElement("canvas"), { style: `${width ? `width:${width}px;` : ""}height:${height}px` });
    canvas.dataset.tile = name;
    element.append(canvas);
    if (TILES[name].caption) element.append(Object.assign(document.createElement("figcaption"), { textContent: TILES[name].caption }));
    return element;
  }
  function group(className, children) {
    const element = Object.assign(document.createElement("section"), { className });
    element.append(...children);
    return element;
  }
  const scaled = (name, scale) => figure(name, Math.round(TILES[name].size[0] * scale), Math.round(TILES[name].size[1] * scale));
  function build() {
    // The cover fit crops these tiles, so their shape is limited to what keeps each control in view.
    const artHeight = wide ? Math.round(innerWidth / 3 / (between(135, 165) / 100)) : null;
    const art = group("art", shuffle([
      figure("player", null, artHeight ?? between(105, 125)),
      figure("rating", null, artHeight ?? between(75, 105)),
      figure("night", null, artHeight ?? between(204, 212)),
    ]));
    const scale = between(90, 115) / 100;
    const buttonScale = wide ? scale : between(76, 84) / 100;
    const rows = [
      art,
      group("row", [scaled("tabs", wide ? scale : between(86, 96) / 100)]),
      group("row", shuffle([scaled("captions", scale), scaled("autoDim", scale)])),
      group("row", shuffle([scaled("save", buttonScale), scaled("share", buttonScale)])),
    ];
    scrim.before(...shuffle(rows));
    const dialogScale = wide ? between(95, 130) / 100 : between(84, 94) / 100;
    Object.assign(scrim.firstElementChild.style, { width: `${360 * dialogScale}px`, height: `${220 * dialogScale}px` });
  }

  // ---------------------------------------------------- Rive

  const live = {}; // tile name -> { rive, canvas, inputs, entered, ... }
  let savedWithoutDialog = start.saved && !start.dialog;

  function onStateChange(name, states) {
    const { entered } = live[name];
    for (const state of states) {
      // Each of these pairs is one toggle, so entering one side leaves the other.
      for (const pair of [["Open", "Close"], ["Day to Night", "Night to Day"]]) if (pair.includes(state)) pair.forEach((side) => entered.delete(side));
      entered.add(state);
    }
    if (name === "save" && states.includes("Pressed")) {
      if (!savedWithoutDialog) scrim.classList.add("open");
      savedWithoutDialog = false;
    }
    const choice = name === "dialog" && states.find((state) => ["Closed", "Cancelled", "Confirmed"].includes(state));
    if (choice) {
      setTimeout(() => {
        scrim.classList.remove("open");
        live.dialog.inputs.choice.value = 0;
        if (choice !== "Confirmed") live.save.inputs.pressed.value = false;
      }, 160);
    }
  }

  async function load(name, canvas, buffers) {
    const { file, artboard, machine = "Main", size, parts, modal = false } = TILES[name];
    const cover = file !== controls;
    const tile = (live[name] = { canvas, size, parts, modal, cover, entered: new Set() });
    await new Promise((resolve, reject) => {
      tile.rive = new Rive({
        canvas, artboard, stateMachine: machine, autoplay: true, buffer: buffers[file],
        layout: new Layout({ fit: cover ? Fit.Cover : Fit.Contain, alignment: Alignment.Center }),
        ...(params.get("semantics") === "1" && { semanticsMode: SemanticMode.Enabled }),
        onLoad: resolve,
        onLoadError: ({ data }) => reject(new Error(`${name}: ${data}`)),
        onStateChange: ({ data }) => onStateChange(name, [data].flat()),
      });
    });
    tile.rive.resizeDrawingSurfaceToCanvas();
    tile.inputs = Object.fromEntries(tile.rive.stateMachineInputs(machine).map((input) => [input.name, input]));
  }

  async function run() {
    build();
    const files = [...new Set(Object.values(TILES).map(({ file }) => file))];
    const buffers = Object.fromEntries(await Promise.all(files.map(async (file) => [file, await (await fetch(file)).arrayBuffer()])));
    await Promise.all([...document.querySelectorAll("canvas[data-tile]")].map((canvas) => load(canvas.dataset.tile, canvas, buffers)));

    if (start.playing) live.player.inputs.Click.fire();
    if (start.night) live.night.inputs.Click.fire();
    live.rating.inputs.rating.value = start.rating;
    live.tabs.inputs.tab.value = start.tab;
    live.captions.inputs.checked.value = start.captions;
    live.autoDim.inputs.checked.value = start.autoDim;
    live.autoDim.inputs.disabled.value = start.autoDimDisabled;
    live.share.inputs.pressed.value = start.shared;
    live.share.inputs.disabled.value = start.shareDisabled;
    live.save.inputs.pressed.value = start.saved || start.dialog;
    live.save.inputs.disabled.value = start.saveDisabled;
    document.documentElement.dataset.ready = "true";
  }

  // ---------------------------------------------------- ground truth (dev only)

  const values = ({ inputs }) => Object.fromEntries(Object.entries(inputs).map(([name, { value }]) => [name, value]));
  /** Artboard units to CSS pixels: the same cover or contain transform the Rive layout uses. */
  function toCss({ canvas, size: [w, h], cover }, [x1, y1, x2, y2]) {
    const box = canvas.getBoundingClientRect();
    const scale = Math[cover ? "max" : "min"](box.width / w, box.height / h);
    const [left, top] = [box.left + (box.width - w * scale) / 2, box.top + (box.height - h * scale) / 2];
    return [left + x1 * scale, top + y1 * scale, left + x2 * scale, top + y2 * scale].map(Math.round);
  }
  /** Share of `box` that the dialog panel hides. */
  function hidden(box, panel) {
    const side = (i) => Math.max(0, Math.min(box[i + 2], panel[i + 2]) - Math.max(box[i], panel[i]));
    return (side(0) * side(1)) / ((box[2] - box[0]) * (box[3] - box[1]));
  }

  window.__UILENS_CANVAS_GT__ = () => {
    const open = scrim.classList.contains("open");
    const panel = open ? toCss(live.dialog, [0, 0, 360, 220]) : [0, 0, 0, 0];
    const elements = Object.values(live).filter(({ modal }) => open || !modal).flatMap((tile) =>
      tile.parts(values(tile), tile.entered).map(([role, states, text, box]) => ({
        bbox: toCss(tile, box), role, text, states: open && !tile.modal ? [...states, "occluded_behind_modal"] : states, modal: tile.modal,
      })))
      .filter(({ bbox, modal }) => modal || hidden(bbox, panel) < 0.5)
      .map(({ modal, ...element }) => element);
    return { screen_states: ["embedded_canvas", ...(open ? ["modal_dimmed"] : [])], elements };
  };
  /** What the state machines say right now. The benchmark checks clicks against this. */
  window.__RIVE_DEMO_STATE__ = () => ({
    seed, dialog: scrim.classList.contains("open"),
    tiles: Object.fromEntries(Object.entries(live).map(([name, tile]) => [name, { inputs: values(tile), entered: [...tile.entered] }])),
  });

  run();
})();
