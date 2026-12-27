// PulseFlow Mobile: patch six pipeline steps in order, turn on Auto-Check, deploy.
// Everything is drawn on one <canvas>, so there is no DOM for a selector-based
// tool to find. Every frame is a pure function of (seed, step): no animation,
// so a screenshot taken right after a tap already shows the next state.
(() => {
  "use strict";

  const W = 390;
  const H = 844;
  const TOTAL_STEPS = 8;
  const CHECK_STEP = 6;
  const DEPLOY_STEP = 7;

  const SANS = `"Helvetica Neue", "Avenir Next", Arial, sans-serif`;
  const MONO = `"JetBrainsMono Nerd Font", "JetBrainsMono NF", "SF Mono", Menlo, monospace`;
  const C = {
    canvas: "#09090A", card: "#141417", well: "#0D0D0F",
    edge: "rgba(255,255,255,0.11)", edgeLinked: "rgba(255,255,255,0.24)", cable: "rgba(255,255,255,0.13)",
    ink: "#F4F4F0", soft: "#A1A1AA", quiet: "#787880", idle: "#52525B",
    amber: "#F59E0B", onAmber: "#1A1204",
  };

  const STEPS = [
    { name: "CAPTURE", caption: "48 kHz stereo" },
    { name: "NORMALIZE", caption: "-14 LUFS" },
    { name: "ENCODE", caption: "Opus 128k" },
    { name: "VERIFY", caption: "SHA-256" },
    { name: "SIGN", caption: "Release key" },
    { name: "SHIP", caption: "Production" },
  ];

  const canvas = document.getElementById("mobile-canvas");
  const ctx = canvas.getContext("2d");
  const state = { seed: 42, step: 0, wrongClicks: 0, miss: null };
  let layout;
  let missTimer = 0;

  // --------------------------------------------------------------- layout

  function mulberry32(value) {
    let a = value >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * The seed shuffles the six cards over a 2 × 3 grid, moves Auto-Check above or
   * below that grid, and varies every margin, gap and height. Card height is
   * derived from the space left over, so blocks can never overlap.
   */
  function computeLayout(seed) {
    const rng = mulberry32(Math.imul(seed + 1, 1000003));
    const int = (min, max) => min + Math.floor(rng() * (max - min + 1));

    const margin = int(16, 22);
    const cardW = Math.floor((W - margin * 2 - int(28, 36)) / 2);
    const gutter = { x: margin + cardW, w: W - margin * 2 - cardW * 2 };
    const inner = W - margin * 2;

    const wave = { x: margin, y: 120, w: inner, h: int(34, 46) };
    const deployH = int(52, 58);
    const deploy = { x: margin, y: H - int(34, 42) - deployH, w: inner, h: deployH };

    const autoCheckH = int(58, 66);
    const blockGap = int(14, 20);
    const top = wave.y + wave.h + 18;
    const bottom = deploy.y - blockGap;
    const checkFirst = rng() < 0.35;
    const autoCheck = { x: margin, y: checkFirst ? top : bottom - autoCheckH, w: inner, h: autoCheckH };

    const gridTop = top + (checkFirst ? autoCheckH + blockGap : 0);
    const gridH = bottom - top - autoCheckH - blockGap;
    const rowGap = int(12, 20);
    const cardH = Math.floor((gridH - rowGap * 2) / 3) - int(0, 6);
    const offsetY = Math.floor(rng() * (gridH - cardH * 3 - rowGap * 2 + 1));

    const slots = [0, 1, 2, 3, 4, 5];
    for (let i = slots.length - 1; i > 0; i--) {
      const j = int(0, i);
      [slots[i], slots[j]] = [slots[j], slots[i]];
    }
    const cards = slots.map((slot) => ({
      x: slot % 2 ? gutter.x + gutter.w : margin,
      y: gridTop + offsetY + Math.floor(slot / 2) * (cardH + rowGap),
      w: cardW,
      h: cardH,
      right: slot % 2 === 1,
    }));

    const bars = Array.from({ length: Math.floor((inner + 2) / 5) }, (_, i) =>
      0.16 + 0.84 * rng() * (0.4 + 0.6 * Math.abs(Math.sin(i * 0.17 + seed))));
    return { margin, gutter, wave, bars, cards, autoCheck, deploy };
  }

  /** Card i-1's output port to card i's input port, on its own lane in the center gutter. */
  function cablePath(i) {
    const { cards, gutter } = layout;
    const from = cards[i - 1];
    const to = cards[i];
    const lane = gutter.x + 7 + ((i - 1) * (gutter.w - 14)) / 4;
    // Left and right cards use different port heights, so cables in one row never overlap.
    const port = (card, out) => [
      card.right ? card.x : card.x + card.w,
      card.y + Math.round(card.h / 2) + (card.right ? 6 : -18) + (out ? 12 : 0),
    ];
    const [start, end] = [port(from, true), port(to, false)];
    return [start, [lane, start[1]], [lane, end[1]], end];
  }

  // ------------------------------------------------------------ primitives

  function text(value, x, y, { size = 12, weight = 500, color = C.ink, align = "left", font = SANS, track = 0 } = {}) {
    ctx.font = `${weight} ${size}px ${font}`;
    ctx.letterSpacing = `${track}px`;
    ctx.textAlign = align;
    ctx.textBaseline = "middle";
    ctx.fillStyle = color;
    ctx.fillText(value, x, y);
    return ctx.measureText(value).width;
  }

  function box(x, y, w, h, r, fill, stroke, line = 1) {
    ctx.beginPath();
    // Strokes sit inside the box, so ground-truth edges match painted edges.
    const inset = stroke ? line / 2 : 0;
    ctx.roundRect(x + inset, y + inset, w - inset * 2, h - inset * 2, Math.max(0, r - inset));
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = line;
      ctx.stroke();
    }
  }

  function line(points, color, width = 1) {
    ctx.beginPath();
    points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  }

  function dot(x, y, r, fill, stroke, width = 1) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = width;
      ctx.stroke();
    }
  }

  const check = (x, y, color, size = 1, width = 1.8) =>
    line([[x - 3.6 * size, y + 0.2 * size], [x - 1 * size, y + 2.8 * size], [x + 3.8 * size, y - 2.8 * size]], color, width);

  /** Surface shared by cards and the Auto-Check row. The 2 px amber ring marks the next target. */
  function surface({ x, y, w, h }, r, target, linked) {
    box(x, y, w, h, r, C.card, target ? C.amber : linked ? C.edgeLinked : C.edge, target ? 2 : 1);
  }

  /** Line icons on a 32 × 32 grid, drawn at 0,0 with the current stroke. */
  const ICONS = [
    // CAPTURE: microphone.
    () => {
      ctx.roundRect(11, 3, 10, 16, 5);
      ctx.moveTo(6, 15);
      ctx.arc(16, 15, 10, Math.PI, 0, true);
      ctx.moveTo(16, 25);
      ctx.lineTo(16, 29);
      ctx.moveTo(11, 29);
      ctx.lineTo(21, 29);
    },
    // NORMALIZE: three faders.
    () => {
      [[6, 20], [16, 10], [26, 16]].forEach(([x, y]) => {
        ctx.moveTo(x, 4);
        ctx.lineTo(x, y - 3);
        ctx.moveTo(x, y + 3);
        ctx.lineTo(x, 28);
        ctx.roundRect(x - 4, y - 3, 8, 6, 1.5);
      });
    },
    // ENCODE: samples packed into a block.
    () => {
      [[3, 12, 20], [8, 7, 25], [13, 11, 21]].forEach(([x, y1, y2]) => {
        ctx.moveTo(x, y1);
        ctx.lineTo(x, y2);
      });
      ctx.roundRect(19, 8, 10, 16, 2);
      ctx.moveTo(19, 13.3);
      ctx.lineTo(29, 13.3);
      ctx.moveTo(19, 18.6);
      ctx.lineTo(29, 18.6);
    },
    // VERIFY: scan frame.
    () => {
      for (const [x, y, dx, dy] of [[4, 4, 1, 1], [28, 4, -1, 1], [4, 28, 1, -1], [28, 28, -1, -1]]) {
        ctx.moveTo(x, y + dy * 7);
        ctx.lineTo(x, y);
        ctx.lineTo(x + dx * 7, y);
      }
      ctx.moveTo(8, 16);
      ctx.lineTo(12, 16);
      ctx.lineTo(14.5, 11);
      ctx.lineTo(18, 21);
      ctx.lineTo(20, 16);
      ctx.lineTo(24, 16);
    },
    // SIGN: key.
    () => {
      ctx.moveTo(17, 20.5);
      ctx.arc(10.5, 20.5, 6.5, 0, Math.PI * 2);
      ctx.moveTo(15.2, 15.8);
      ctx.lineTo(27, 4);
      ctx.moveTo(24.5, 6.5);
      ctx.lineTo(28.5, 10.5);
      ctx.moveTo(20, 11);
      ctx.lineTo(23.5, 14.5);
    },
    // SHIP: arrow out of a tray.
    () => {
      ctx.moveTo(16, 21);
      ctx.lineTo(16, 4);
      ctx.moveTo(9.5, 10.5);
      ctx.lineTo(16, 4);
      ctx.lineTo(22.5, 10.5);
      ctx.moveTo(4, 19);
      ctx.lineTo(4, 28);
      ctx.lineTo(28, 28);
      ctx.lineTo(28, 19);
    },
  ];

  function icon(index, x, y, color) {
    ctx.save();
    ctx.translate(x, y);
    ctx.beginPath();
    ICONS[index]();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.7;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.stroke();
    ctx.restore();
  }

  // ---------------------------------------------------------------- scene

  function drawStatusBar() {
    const y = 24;
    text("9:41", 32, y + 0.5, { size: 15, weight: 700 });
    // Signal, Wi-Fi, battery.
    for (let i = 0; i < 4; i++) box(294 + i * 5, y + 5 - (4 + i * 2.4), 3, 4 + i * 2.4, 0.8, C.ink);
    ctx.lineCap = "round";
    [8.5, 5].forEach((r) => {
      ctx.beginPath();
      ctx.arc(326, y + 4.5, r, -Math.PI * 0.75, -Math.PI * 0.25);
      ctx.strokeStyle = C.ink;
      ctx.lineWidth = 1.8;
      ctx.stroke();
    });
    ctx.lineCap = "butt";
    dot(326, y + 3.6, 1.5, C.ink);
    box(339, y - 6, 23, 12, 3.5, null, C.soft);
    box(341, y - 4, 16, 8, 2, C.ink);
    box(363, y - 2, 1.5, 4, 0.7, C.soft);
  }

  function drawHeader() {
    const { margin, wave, bars } = layout;
    const done = state.step === TOTAL_STEPS;
    const right = W - margin;
    const y = 72;

    // Pulse mark.
    dot(margin + 11, y, 10.2, null, C.ink, 1.5);
    ctx.lineJoin = "round";
    line([[margin + 4, y], [margin + 8, y], [margin + 10, y - 4.5], [margin + 13, y + 4.5], [margin + 14.5, y], [margin + 18, y]], C.ink, 1.5);
    ctx.lineJoin = "miter";
    const nameW = text("PulseFlow", margin + 30, y + 0.5, { size: 18, weight: 700, track: -0.4 });
    text("· Mobile", margin + 30 + nameW + 5, y + 0.5, { size: 15, color: C.quiet });

    if (done) {
      box(right - 128, y - 13, 128, 26, 6, null, C.amber);
      dot(right - 114, y, 5.5, C.amber);
      check(right - 114, y, C.onAmber, 0.75, 1.5);
      text("DEPLOYED · 8/8", right - 103, y + 0.5, { size: 11, weight: 700, font: MONO, color: C.amber });
    } else {
      text(`STEP ${state.step + 1} / ${TOTAL_STEPS}`, right, y + 0.5, { size: 12, weight: 600, font: MONO, color: C.soft, align: "right" });
    }

    const status = state.miss ? "Missed tap" : `${Math.min(state.step, STEPS.length)} of 6 linked`;
    text(`Build ${state.seed}`, margin, 106, { size: 11, font: MONO, color: C.quiet });
    text(status, right, 106, { size: 11, font: MONO, color: state.miss ? C.ink : C.quiet, align: "right" });

    // The take plays up to the current step.
    const head = Math.round((state.step / TOTAL_STEPS) * bars.length);
    bars.forEach((value, i) => {
      const h = Math.max(3, Math.round(value * wave.h));
      ctx.fillStyle = i < head ? C.soft : "#2C2C31";
      ctx.fillRect(wave.x + i * 5, wave.y + Math.round((wave.h - h) / 2), 3, h);
    });
    const playX = Math.min(wave.x + head * 5, wave.x + wave.w) - 1;
    box(playX - 0.5, wave.y - 2, 2, wave.h + 4, 1, C.amber);
  }

  function drawCable(i) {
    const points = cablePath(i);
    const lit = i < state.step;
    const stroke = (color, width) => {
      ctx.beginPath();
      ctx.moveTo(...points[0]);
      const [, a, b, end] = points;
      const radius = Math.min(4, Math.abs(b[1] - a[1]) / 2, Math.abs(a[0] - points[0][0]), Math.abs(end[0] - b[0]));
      ctx.arcTo(...a, ...b, radius);
      ctx.arcTo(...b, ...end, radius);
      ctx.lineTo(...end);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
    };
    if (lit) stroke(C.canvas, 5); // keeps crossings readable
    stroke(lit ? C.amber : C.cable, lit ? 2 : 1);
  }

  function drawPorts() {
    for (let i = 1; i < STEPS.length; i++) {
      const points = cablePath(i);
      const lit = i < state.step;
      for (const [x, y] of [points[0], points[3]]) dot(x, y, 3, lit ? C.amber : C.canvas, lit ? C.canvas : C.idle);
    }
  }

  function drawCard(i) {
    const card = layout.cards[i];
    const { x, y, w, h } = card;
    const linked = i < state.step;
    const target = i === state.step;
    surface(card, 14, target, linked);

    icon(i, x + 15, y + 16, target || linked ? C.ink : C.soft);

    const right = x + w - 13;
    if (target) {
      box(right - 42, y + 14, 42, 20, 5, C.amber);
      text("NEXT", right - 21, y + 24.5, { size: 11, weight: 700, font: MONO, color: C.onAmber, align: "center" });
    } else if (linked) {
      dot(right - 10, y + 24, 10, C.amber);
      check(right - 10, y + 24, C.onAmber, 1.15, 2);
    } else {
      dot(right - 10, y + 24, 9.5, null, C.idle);
    }

    const titleY = y + h - 37;
    box(x + 14, titleY - 10, 24, 20, 5, C.well, target ? C.amber : linked ? C.edgeLinked : C.edge);
    text(String(i + 1).padStart(2, "0"), x + 26, titleY + 0.5, { size: 11, weight: 700, font: MONO, align: "center", color: target ? C.amber : linked ? C.ink : C.soft });
    text(STEPS[i].name, x + 46, titleY + 0.5, { size: 14, weight: 700, color: target || linked ? C.ink : C.soft, track: 0.1 });
    text(STEPS[i].caption, x + 14, y + h - 16, { size: 11, font: MONO, color: C.quiet });
  }

  function drawAutoCheck() {
    const rect = layout.autoCheck;
    const on = state.step > CHECK_STEP;
    const target = state.step === CHECK_STEP;
    surface(rect, 14, target, on);
    const midY = rect.y + rect.h / 2;
    text("Auto-Check", rect.x + 16, midY - 9, { size: 15, weight: 700, color: target || on ? C.ink : C.soft });
    text(on ? "On for this release" : "Check links before deploy", rect.x + 16, midY + 11, { size: 11, font: MONO, color: C.quiet });
    const sw = { x: rect.x + rect.w - 16 - 48, y: midY - 14, w: 48, h: 28 };
    box(sw.x, sw.y, sw.w, sw.h, 14, on ? C.amber : C.well, on ? null : target ? C.soft : C.idle);
    dot(on ? sw.x + 34 : sw.x + 14, midY, 10, on ? C.onAmber : target ? C.ink : C.idle);
  }

  function drawDeploy() {
    const { x, y, w, h } = layout.deploy;
    const target = state.step === DEPLOY_STEP;
    const done = state.step === TOTAL_STEPS;
    const midX = x + w / 2;
    const midY = y + h / 2;
    const style = { size: 16, weight: 700, align: "center" };
    if (target) {
      box(x, y, w, h, 14, C.amber);
      text("Deploy Release", midX, midY + 0.5, { ...style, color: C.onAmber });
      return;
    }
    box(x, y, w, h, 14, C.card, done ? C.edgeLinked : C.edge);
    if (done) {
      check(midX - 47, midY, C.amber, 1.5, 2.2);
      text("Deployed", midX + 9, midY + 0.5, style);
    } else {
      text("Deploy Release", midX, midY + 0.5, { ...style, color: C.quiet });
    }
  }

  function render() {
    const ratio = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(W * ratio) || canvas.height !== Math.round(H * ratio)) {
      canvas.width = Math.round(W * ratio);
      canvas.height = Math.round(H * ratio);
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = C.canvas;
    ctx.fillRect(0, 0, W, H);
    drawStatusBar();
    drawHeader();
    // Open links first, so a lit cable is never crossed by a gray one.
    for (let i = STEPS.length - 1; i > 0; i--) if (i >= state.step) drawCable(i);
    for (let i = 1; i < Math.min(state.step, STEPS.length); i++) drawCable(i);
    STEPS.forEach((_, i) => drawCard(i));
    drawPorts();
    drawAutoCheck();
    drawDeploy();
    box(W / 2 - 67, H - 13, 134, 5, 2.5, C.ink); // home indicator
    if (state.miss) dot(state.miss.x, state.miss.y, 15, null, C.ink, 2);
  }

  // ---------------------------------------------------- state and contract

  /** The eight controls in tap order. Exactly one is live until the release is deployed. */
  function controls() {
    const { cards, autoCheck, deploy } = layout;
    return [
      ...cards.map((rect, i) => ({ rect, role: "card", text: `${String(i + 1).padStart(2, "0")} ${STEPS[i].name}` })),
      { rect: autoCheck, role: "checkbox_toggle", text: "Auto-Check" },
      { rect: deploy, role: "button", text: state.step === TOTAL_STEPS ? "Deployed" : "Deploy Release" },
    ].map((control, i) => ({ ...control, states: [i === state.step ? "active_selected" : "disabled"] }));
  }

  const contains = ({ x, y, w, h }, px, py) => px >= x && px < x + w && py >= y && py < y + h;

  function clearMiss() {
    clearTimeout(missTimer);
    state.miss = null;
  }

  function setState(seed, step = 0) {
    const whole = (value, max) => Math.min(max, Math.max(0, Math.trunc(Number(value)) || 0));
    clearMiss();
    Object.assign(state, { seed: whole(seed, 2 ** 31 - 1), step: whole(step, TOTAL_STEPS), wrongClicks: 0 });
    layout = computeLayout(state.seed);
    render();
  }

  // `click` covers mouse and touch taps. Listening to `pointerdown` too would count each tap twice.
  canvas.addEventListener("click", (ev) => {
    if (state.step === TOTAL_STEPS) return;
    const rect = canvas.getBoundingClientRect();
    const x = ((ev.clientX - rect.left) / rect.width) * W;
    const y = ((ev.clientY - rect.top) / rect.height) * H;
    clearMiss();
    if (contains(controls()[state.step].rect, x, y)) {
      state.step += 1;
    } else {
      state.wrongClicks += 1;
      state.miss = { x, y };
      missTimer = setTimeout(() => {
        state.miss = null;
        render();
      }, 320);
    }
    render();
  });
  window.addEventListener("resize", render);

  window.__UILENS_CANVAS_GT__ = () => ({
    width: W,
    height: H,
    screen_states: ["embedded_canvas"],
    elements: controls().map(({ rect: { x, y, w, h }, role, states, text }) => ({ bbox: [x, y, x + w, y + h], role, states, text })),
  });
  window.__MOBILE_CANVAS_STATE__ = () => {
    const next = controls()[state.step];
    return {
      seed: state.seed,
      step: state.step,
      totalSteps: TOTAL_STEPS,
      completed: state.step === TOTAL_STEPS,
      wrongClicks: state.wrongClicks,
      nextTargetLabel: next?.text ?? null,
      nextTargetRole: next?.role ?? null,
    };
  };
  window.__MOBILE_CANVAS_SET_STATE__ = setState;

  const params = new URLSearchParams(location.search);
  setState(params.get("seed") ?? 42, params.get("step") ?? 0);
  document.documentElement.dataset.ready = "true";
})();
