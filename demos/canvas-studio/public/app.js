// OpticFlow: wire six pipeline nodes in order, turn on Auto-Verify, deploy.
// Everything is drawn on one <canvas>, so there is no DOM for a selector-based
// tool to find. Every frame is a pure function of (seed, step): no animation,
// so a screenshot taken right after a click already shows the next state.
(() => {
  "use strict";

  const W = 960;
  const H = 640;
  const BAR = 44;
  const RAIL = 48;
  const PANEL = 752;
  const TOTAL_STEPS = 8;
  const VERIFY_STEP = 6;
  const DEPLOY_STEP = 7;

  const SANS = `"Helvetica Neue", "Avenir Next", Arial, sans-serif`;
  const MONO = `"JetBrainsMono Nerd Font", "JetBrainsMono NF", "SF Mono", Menlo, monospace`;
  const C = {
    canvas: "#0C0D10", chrome: "#111217", card: "#16171D", well: "#0F1014",
    line: "rgba(255,255,255,0.09)", edge: "rgba(255,255,255,0.13)", edgeLinked: "rgba(255,255,255,0.26)",
    ink: "#F4F4F0", soft: "#A1A1AA", quiet: "#82828C", idle: "#52525B",
    amber: "#F59E0B", amberHi: "#FBBF24", onAmber: "#1A1204", warn: "#F87171",
  };
  const amber = (alpha) => `rgba(245,158,11,${alpha})`;

  const NODES = [
    { name: "INGEST", caption: "1080p frame", type: "source", input: "screen", output: "1920×1080×3" },
    { name: "PREPROC", caption: "resize 640", type: "transform", input: "1920×1080×3", output: "640×384×3" },
    { name: "BACKBONE", caption: "mobilenet", type: "encoder", input: "640×384×3", output: "160×96×64" },
    { name: "HEATMAP", caption: "centernet", type: "head", input: "160×96×64", output: "160×96×12" },
    { name: "FILTER", caption: "modal mask", type: "postproc", input: "160×96×12", output: "boxes" },
    { name: "OUTPUT", caption: "compact json", type: "sink", input: "boxes", output: "json" },
  ];
  const TOOLS = ["Select", "Pan", "Zoom"];

  const canvas = document.getElementById("studio");
  const ctx = canvas.getContext("2d");
  const state = { seed: 42, step: 0, wrongClicks: 0, events: [], miss: null };
  let layout;
  let missTimer = 0;

  // ---------------------------------------------------------------- layout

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
   * Rows of nodes read left to right, then wrap to the next row. Each row owns a
   * vertical band and each gap has a minimum width, so nodes can never overlap
   * and a wrapping cable always has a free lane between rows.
   */
  function placeNodes(rng) {
    const columns = rng() < 0.68 ? 3 : 2;
    const rows = NODES.length / columns;
    const w = 160 + Math.floor(rng() * 11);
    const h = 118 + Math.floor(rng() * 7);
    const left = RAIL + 36;
    const right = PANEL - 36;
    const top = BAR + 24;
    const bottom = H - 42;
    const minGap = 46;
    const lane = 54;
    const slackX = right - left - columns * w - (columns - 1) * minGap;
    const slackY = (bottom - top - rows * h - (rows - 1) * lane) / rows;

    return NODES.map((_, i) => i).reduce((nodes, i) => {
      const column = i % columns;
      const row = Math.floor(i / columns);
      // Sorted offsets share the row's free width without changing the order.
      if (column === 0) nodes.offsets = Array.from({ length: columns }, () => rng() * slackX).sort((a, b) => a - b);
      const x = Math.round(left + column * (w + minGap) + nodes.offsets[column]);
      const y = Math.round(top + row * (h + lane + slackY) + rng() * slackY);
      nodes.list.push({ x, y, w, h, row });
      return nodes;
    }, { list: [], offsets: [] }).list;
  }

  function computeLayout(seed) {
    const rng = mulberry32(Math.imul(seed + 1, 1000003));
    const nodes = placeNodes(rng);

    const deployW = 112 + Math.floor(rng() * 13);
    const deployX = W - 12 - Math.floor(rng() * 9) - deployW;
    const deploy = { x: deployX, y: 8, w: deployW, h: 28 };

    // Inspector blocks below the node details: order and spacing vary by seed.
    const detailsEnd = 326;
    const verifyFirst = rng() < 0.5;
    const gapA = Math.round(rng() * 44);
    const gapB = Math.round(rng() * 44);
    const start = detailsEnd + gapA;
    const verifyY = verifyFirst ? start : start + 116 + gapB;
    const metricsY = verifyFirst ? start + 72 + gapB : start;
    const verify = { x: PANEL + 14, y: verifyY, w: W - PANEL - 28, h: 48 };

    const tools = TOOLS.map((_, i) => ({ x: 8, y: BAR + 12 + i * 40, w: 32, h: 32 }));
    return { nodes, deploy, verify, metricsY, tools };
  }

  /** Cubic segments from node i-1's output socket to node i's input socket. */
  function cablePath(i) {
    const from = layout.nodes[i - 1];
    const to = layout.nodes[i];
    const x1 = from.x + from.w;
    const y1 = from.y + from.h / 2;
    const x2 = to.x;
    const y2 = to.y + to.h / 2;
    if (from.row === to.row) {
      const bend = (x2 - x1) * 0.55;
      return { start: [x1, y1], curves: [[x1 + bend, y1, x2 - bend, y2, x2, y2]], mid: [(x1 + x2) / 2, (y1 + y2) / 2] };
    }
    const inRow = (row) => layout.nodes.filter((node) => node.row === row);
    const above = Math.max(...inRow(from.row).map((node) => node.y + node.h));
    const below = Math.min(...inRow(to.row).map((node) => node.y));
    const laneY = (above + below) / 2;
    const bend = 36;
    return {
      start: [x1, y1],
      curves: [
        [x1 + bend, y1, x1 + bend, laneY, x1 - 26, laneY],
        [x1 - 60, laneY, x2 + 60, laneY, x2 + 26, laneY],
        [x2 - bend, laneY, x2 - bend, y2, x2, y2],
      ],
      mid: [(x1 + x2) / 2, laneY],
    };
  }

  // ------------------------------------------------------------ primitives

  function text(value, x, y, { size = 11, weight = 500, color = C.ink, align = "left", font = SANS, track = 0 } = {}) {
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
    ctx.roundRect(x + inset, y + inset, w - inset * 2, h - inset * 2, r);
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

  function glow(color, blur, paint) {
    ctx.save();
    ctx.shadowColor = color;
    ctx.shadowBlur = blur * (window.devicePixelRatio || 1);
    paint();
    ctx.restore();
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

  const check = (x, y, color, size = 1, width = 1.6) =>
    line([[x - 3.2 * size, y + 0.2 * size], [x - 0.9 * size, y + 2.6 * size], [x + 3.4 * size, y - 2.6 * size]], color, width);

  /** The one highlight that marks the control to click next. */
  function targetRing({ x, y, w, h }, r) {
    glow(amber(0.75), 20, () => box(x, y, w, h, r, C.card, C.amber, 2));
    box(x, y, w, h, r, null, C.amber, 2);
  }

  // --------------------------------------------------------- node previews

  /** A small grayscale picture of what each node does, in a w × h box at 0,0. */
  const PREVIEWS = [
    // INGEST: a captured app window.
    (w, h, g) => {
      const x = w * 0.2, y = h * 0.12, pw = w * 0.6, ph = h * 0.76;
      box(x, y, pw, ph, 3, g(0.08), g(0.5));
      line([[x, y + 9], [x + pw, y + 9]], g(0.35));
      for (let i = 0; i < 3; i++) dot(x + 6 + i * 5, y + 5, 1.2, g(0.6));
      box(x + 6, y + 14, pw * 0.2, ph - 20, 1.5, g(0.22));
      box(x + pw * 0.2 + 12, y + 14, pw * 0.8 - 18, (ph - 24) * 0.5, 1.5, g(0.34));
      box(x + pw * 0.2 + 12, y + 18 + (ph - 24) * 0.5, pw * 0.42, (ph - 24) * 0.5, 1.5, g(0.18));
    },
    // PREPROC: a large frame scaled into a small one.
    (w, h, g) => {
      const cy = h / 2;
      ctx.setLineDash([3, 3]);
      box(w * 0.12, h * 0.14, w * 0.4, h * 0.72, 2, g(0.05), g(0.5));
      ctx.setLineDash([]);
      line([[w * 0.57, cy], [w * 0.68, cy]], g(0.7), 1.2);
      line([[w * 0.65, cy - 3], [w * 0.68, cy], [w * 0.65, cy + 3]], g(0.7), 1.2);
      box(w * 0.73, cy - h * 0.2, w * 0.16, h * 0.4, 2, g(0.36), g(0.75));
    },
    // BACKBONE: feature maps that shrink as they deepen.
    (w, h, g) => {
      [[0.1, 0.8, 3], [0.29, 0.62, 5], [0.48, 0.44, 7], [0.7, 0.28, 10]].forEach(([fx, fh, depth], i) => {
        const x = w * fx, ph = h * fh, y = (h - ph) / 2 + 2, skew = 6;
        ctx.beginPath();
        ctx.moveTo(x + depth, y);
        ctx.lineTo(x + depth + skew, y - 4);
        ctx.lineTo(x + depth + skew, y + ph - 4);
        ctx.lineTo(x + depth, y + ph);
        ctx.closePath();
        ctx.fillStyle = g(0.14 + i * 0.06);
        ctx.fill();
        ctx.strokeStyle = g(0.5);
        ctx.lineWidth = 1;
        ctx.stroke();
        box(x, y, depth, ph, 0.5, g(0.28 + i * 0.12), g(0.6));
      });
    },
    // HEATMAP: Gaussian peaks on the output grid.
    (w, h, g) => {
      const cell = 6, columns = Math.floor((w - 16) / cell), rows = Math.floor((h - 8) / cell);
      const ox = (w - columns * cell) / 2, oy = (h - rows * cell) / 2;
      const peaks = [[0.24, 0.42, 5], [0.57, 0.66, 4], [0.82, 0.3, 6]];
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < columns; c++) {
          const heat = Math.max(...peaks.map(([px, py, s]) =>
            Math.exp(-((c - px * columns) ** 2 + (r - py * rows) ** 2) / s)));
          ctx.fillStyle = g(0.05 + heat * 0.85);
          ctx.fillRect(ox + c * cell, oy + r * cell, cell - 1, cell - 1);
        }
      }
    },
    // FILTER: controls behind a modal are dropped, the modal stays.
    (w, h, g) => {
      ctx.setLineDash([2, 3]);
      for (const [fx, fy] of [[0.12, 0.12], [0.12, 0.58], [0.68, 0.12], [0.68, 0.58]]) box(w * fx, h * fy, w * 0.2, h * 0.3, 2, null, g(0.36));
      ctx.setLineDash([]);
      box(w * 0.28, h * 0.2, w * 0.44, h * 0.6, 3, "#1D1E25", g(0.8));
      box(w * 0.33, h * 0.32, w * 0.24, 3, 1, g(0.6));
      box(w * 0.33, h * 0.45, w * 0.32, 2, 1, g(0.3));
      box(w * 0.53, h * 0.6, w * 0.14, h * 0.12, 1.5, g(0.7));
    },
    // OUTPUT: compact JSON lines.
    (w, h, g) => {
      const x = w * 0.2, row = h / 6;
      [[0, [8]], [1, [22, 34]], [2, [16, 48]], [3, [26, 22]], [4, [8]]].forEach(([i, bars]) => {
        let bx = x + (i % 4 ? 10 : 0);
        dot(w * 0.12, row * (i + 1), 1, g(0.35));
        bars.forEach((bw, j) => {
          box(bx, row * (i + 1) - 1.5, bw * (w / 150), 3, 1.5, g(j ? 0.72 : 0.36));
          bx += bw * (w / 150) + 5;
        });
      });
    },
  ];

  function preview(index, x, y, w, h, strength) {
    ctx.save();
    box(x, y, w, h, 4, C.well);
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 4);
    ctx.clip();
    ctx.translate(x, y);
    PREVIEWS[index](w, h, (alpha) => `rgba(232,232,226,${alpha * strength})`);
    ctx.restore();
  }

  // ---------------------------------------------------------------- scene

  function drawGrid() {
    ctx.fillStyle = C.canvas;
    ctx.fillRect(0, 0, W, H);
    for (let x = RAIL + 12; x < PANEL; x += 24) {
      for (let y = BAR + 12; y < H; y += 24) {
        const major = (x - RAIL - 12) % 96 === 0 && (y - BAR - 12) % 96 === 0;
        dot(x, y, major ? 1.1 : 0.8, `rgba(255,255,255,${major ? 0.2 : 0.1})`);
      }
    }
  }

  function drawCable(i) {
    const { start, curves } = cablePath(i);
    const stroke = (color, width) => {
      ctx.beginPath();
      ctx.moveTo(...start);
      for (const curve of curves) ctx.bezierCurveTo(...curve);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
    };
    ctx.lineCap = "round";
    if (i < state.step) {
      stroke(amber(0.07), 14);
      stroke(amber(0.16), 7);
      glow(amber(0.7), 8, () => stroke(C.amber, 2.6));
      stroke("#FFDD9A", 0.9);
    } else {
      stroke("rgba(255,255,255,0.10)", 1.2);
    }
    ctx.lineCap = "butt";
  }

  function drawNode(i) {
    const node = layout.nodes[i];
    const { x, y, w, h } = node;
    const linked = i < state.step;
    const ready = i === state.step;
    const done = state.step === TOTAL_STEPS;

    if (ready) {
      targetRing(node, 9);
    } else {
      glow("rgba(0,0,0,0.6)", 14, () => box(x, y, w, h, 9, C.card));
      if (done) glow(amber(0.4), 12, () => box(x, y, w, h, 9, C.card, amber(0.5)));
      box(x, y, w, h, 9, C.card, done ? amber(0.5) : linked ? C.edgeLinked : C.edge);
    }

    const headY = y + 17;
    text(String(i + 1).padStart(2, "0"), x + 11, headY + 0.5, { size: 10, font: MONO, color: ready ? C.amber : C.quiet });
    text(NODES[i].name, x + 29, headY + 0.5, { size: 12, weight: 700, color: ready || linked ? C.ink : C.soft, track: 0.2 });
    const right = x + w - 11;
    if (ready) {
      box(right - 36, headY - 8, 36, 16, 4, C.amber);
      text("NEXT", right - 18, headY + 0.5, { size: 10, weight: 700, font: MONO, color: C.onAmber, align: "center" });
    } else if (linked) {
      const width = text(done ? "LIVE" : "LINKED", right, headY + 0.5, { size: 9, font: MONO, color: C.soft, align: "right" });
      dot(right - width - 6, headY, 2.2, C.amber);
    } else {
      text("QUEUED", right, headY + 0.5, { size: 9, font: MONO, color: C.quiet, align: "right" });
    }

    preview(i, x + 10, y + 32, w - 20, h - 60, ready ? 1 : linked ? 0.8 : 0.45);
    text(NODES[i].caption, x + 11, y + h - 14, { size: 10, font: MONO, color: ready || linked ? C.soft : C.quiet });

    const socket = (sx, lit) => {
      const sy = y + h / 2;
      if (lit) glow(amber(0.9), 9, () => dot(sx, sy, 4.5, C.amber));
      dot(sx, sy, 4.5, lit ? C.amberHi : "#1D1E25", lit ? "#0C0D10" : C.idle, 1.4);
      if (lit) dot(sx, sy, 1.6, "#FFF3D6");
    };
    if (i > 0) socket(x, linked);
    if (i < NODES.length - 1) socket(x + w, ready || linked);
  }

  function drawVerifiedMarks() {
    if (state.step <= VERIFY_STEP) return;
    for (let i = 1; i < NODES.length; i++) {
      const [x, y] = cablePath(i).mid;
      dot(x, y, 8, "#17130A", C.amber, 1.3);
      check(x, y, C.amberHi);
    }
  }

  function drawTopBar() {
    ctx.fillStyle = C.chrome;
    ctx.fillRect(0, 0, W, BAR);
    ctx.fillStyle = C.line;
    ctx.fillRect(0, BAR - 1, W, 1);

    // Six-blade aperture mark.
    const cx = RAIL / 2, cy = BAR / 2;
    dot(cx, cy, 9, null, C.ink, 1.3);
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3, b = a + 1.9;
      line([[cx + Math.cos(a) * 9, cy + Math.sin(a) * 9], [cx + Math.cos(b) * 4.6, cy + Math.sin(b) * 4.6]], C.ink, 1);
    }
    dot(cx, cy, 1.8, C.amber);

    const nameW = text("OpticFlow", RAIL + 6, cy + 0.5, { size: 14, weight: 700, track: -0.2 });
    text("·  Pipeline Canvas", RAIL + 6 + nameW + 7, cy + 0.5, { size: 12.5, color: C.soft });

    const done = state.step === TOTAL_STEPS;
    const label = done ? "PIPELINE DEPLOYED · 8/8" : `STEP ${state.step + 1} / ${TOTAL_STEPS}`;
    const bx = 316;
    if (done) {
      box(bx, 10, 192, 24, 5, amber(0.1), amber(0.55));
      dot(bx + 15, cy, 5.5, C.amber);
      check(bx + 15, cy, C.onAmber, 0.8, 1.5);
      text(label, bx + 28, cy + 0.5, { size: 11, weight: 600, font: MONO, color: C.amberHi });
    } else {
      const width = text(label, bx, cy + 0.5, { size: 11, font: MONO, color: C.soft });
      for (let i = 0; i < TOTAL_STEPS; i++) {
        box(bx + width + 14 + i * 13, cy - 1.5, 10, 3, 1, i < state.step ? C.soft : "rgba(255,255,255,0.14)");
      }
    }
    if (state.miss) text("MISSED TARGET", 560, cy + 0.5, { size: 10, font: MONO, color: C.warn });

    const { deploy } = layout;
    const mid = deploy.x + deploy.w / 2;
    const style = { size: 12, weight: 700, align: "center" };
    if (state.step === DEPLOY_STEP) {
      glow(amber(0.85), 18, () => box(deploy.x, deploy.y, deploy.w, deploy.h, 6, C.amber));
      box(deploy.x, deploy.y, deploy.w, deploy.h, 6, C.amber, "#FFD27A");
      text("Deploy Build", mid, cy + 0.5, { ...style, color: C.onAmber });
    } else if (done) {
      box(deploy.x, deploy.y, deploy.w, deploy.h, 6, C.card, C.edgeLinked);
      check(mid - 34, cy, C.amber, 1.1);
      text("Deployed", mid + 7, cy + 0.5, { ...style, color: C.soft });
    } else {
      box(deploy.x, deploy.y, deploy.w, deploy.h, 6, "#1B1C22", C.edge);
      text("Deploy Build", mid, cy + 0.5, { ...style, color: C.soft });
    }
  }

  const TOOL_ICONS = [
    (x, y) => {
      ctx.beginPath();
      [[-4.5, -6.5], [6, -1], [1.2, 0.8], [-1, 5.8]].forEach(([dx, dy], i) => (i ? ctx.lineTo(x + dx, y + dy) : ctx.moveTo(x + dx, y + dy)));
      ctx.closePath();
      ctx.stroke();
    },
    (x, y) => {
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        line([[x, y], [x + dx * 7, y + dy * 7]], C.soft, 1.3);
        line([[x + dx * 4.6 - dy * 2.4, y + dy * 4.6 - dx * 2.4], [x + dx * 7, y + dy * 7], [x + dx * 4.6 + dy * 2.4, y + dy * 4.6 + dx * 2.4]], C.soft, 1.3);
      }
    },
    (x, y) => {
      dot(x - 1.2, y - 1.2, 5, null, C.soft, 1.3);
      line([[x + 2.5, y + 2.5], [x + 6.8, y + 6.8]], C.soft, 1.5);
      line([[x - 3.4, y - 1.2], [x + 1, y - 1.2]], C.soft, 1.2);
      line([[x - 1.2, y - 3.4], [x - 1.2, y + 1]], C.soft, 1.2);
    },
  ];

  function drawRail() {
    ctx.fillStyle = C.chrome;
    ctx.fillRect(0, BAR, RAIL, H - BAR);
    ctx.fillStyle = C.line;
    ctx.fillRect(RAIL - 1, BAR, 1, H - BAR);
    layout.tools.forEach(({ x, y, w, h }, i) => {
      box(x, y, w, h, 6, C.card, C.line);
      ctx.strokeStyle = C.soft;
      ctx.lineWidth = 1.3;
      ctx.lineJoin = "round";
      TOOL_ICONS[i](x + w / 2, y + h / 2);
    });
  }

  function drawInspector() {
    ctx.fillStyle = C.chrome;
    ctx.fillRect(PANEL, BAR, W - PANEL, H - BAR);
    ctx.fillStyle = C.line;
    ctx.fillRect(PANEL, BAR, 1, H - BAR);

    const left = PANEL + 14;
    const right = W - 14;
    const width = right - left;
    const heading = (label, y) => text(label, left, y, { size: 10, font: MONO, color: C.quiet, track: 0.8 });
    const row = (label, value, y, color = C.soft) => {
      text(label, left, y, { size: 11, color: C.quiet });
      text(value, right, y, { size: 10.5, font: MONO, color, align: "right" });
    };
    const rule = (y) => {
      ctx.fillStyle = C.line;
      ctx.fillRect(left, y, width, 1);
    };

    const index = Math.min(state.step, NODES.length - 1);
    const node = NODES[index];
    heading("INSPECTOR", 64);
    preview(index, left, 80, width, 92, 0.85);
    text(node.name, left, 193, { size: 16, weight: 700 });
    text(`${String(index + 1).padStart(2, "0")} / 06`, right, 193.5, { size: 10.5, font: MONO, color: C.quiet, align: "right" });
    rule(209);
    row("Type", node.type, 225);
    row("Input", node.input, 247);
    row("Output", node.output, 269);
    row("Links", `${Math.max(0, Math.min(state.step, NODES.length) - 1)} / 5`, 291);

    // Auto-Verify
    const { verify } = layout;
    const on = state.step > VERIFY_STEP;
    const target = state.step === VERIFY_STEP;
    if (target) targetRing(verify, 8);
    else box(verify.x, verify.y, verify.w, verify.h, 8, C.card, on ? C.edgeLinked : C.edge);
    const midY = verify.y + verify.h / 2;
    text("Auto-Verify", verify.x + 12, midY - 7, { size: 12, weight: 600, color: target || on ? C.ink : C.soft });
    text(on ? "5 links passed" : "check every link", verify.x + 12, midY + 9, { size: 9.5, font: MONO, color: C.quiet });
    const sx = verify.x + verify.w - 12 - 34;
    box(sx, midY - 9, 34, 18, 9, on ? amber(0.24) : C.well, on ? amber(0.7) : C.idle);
    dot(on ? sx + 25 : sx + 9, midY, 6, on ? C.amber : target ? C.ink : C.quiet);

    // Reference figures for the shipped lens (README benchmarks), not live readings.
    const top = layout.metricsY;
    rule(top);
    heading("LENS REFERENCE", top + 18);
    row("ONNX", "6.46 MB", top + 42);
    row("LATENCY", "~25 ms", top + 64);
    row("FPS", "~40", top + 86);
  }

  function render() {
    const ratio = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(W * ratio)) {
      canvas.width = Math.round(W * ratio);
      canvas.height = Math.round(H * ratio);
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    drawGrid();
    // Queued links first, so a lit cable is never crossed by a gray one.
    for (let i = NODES.length - 1; i > 0; i--) drawCable(i);
    NODES.forEach((_, i) => drawNode(i));
    drawVerifiedMarks();
    text(`seed ${state.seed}`, RAIL + 14, H - 15, { size: 10, font: MONO, color: C.quiet });
    text("6 nodes  ·  100%", PANEL - 14, H - 15, { size: 10, font: MONO, color: C.quiet, align: "right" });
    drawRail();
    drawInspector();
    drawTopBar();
    if (state.miss) dot(state.miss.x, state.miss.y, 11, null, C.warn, 1.6);
  }

  // ---------------------------------------------------- state and contract

  /** All interactive controls, in click order for the first eight. */
  function controls() {
    const { nodes, verify, deploy, tools } = layout;
    const steps = [
      ...nodes.map((rect, i) => ({ rect, role: "card", text: `${String(i + 1).padStart(2, "0")} ${NODES[i].name}` })),
      { rect: verify, role: "checkbox_toggle", text: "Auto-Verify" },
      { rect: deploy, role: "button", text: state.step === TOTAL_STEPS ? "Deployed" : "Deploy Build" },
    ].map((control, i) => ({
      ...control,
      states: i === state.step ? ["active_selected"] : i < state.step ? ["disabled"] : [],
    }));
    return [...steps, ...tools.map((rect, i) => ({ rect, role: "icon_button", text: TOOLS[i], states: [] }))];
  }

  const contains = ({ x, y, w, h }, px, py) => px >= x && px < x + w && py >= y && py < y + h;

  function clearMiss() {
    clearTimeout(missTimer);
    state.miss = null;
  }

  function setState(seed, step = 0) {
    const whole = (value, max) => Math.min(max, Math.max(0, Math.trunc(Number(value)) || 0));
    clearMiss();
    Object.assign(state, { seed: whole(seed, 2 ** 31 - 1), step: whole(step, TOTAL_STEPS), wrongClicks: 0, events: [] });
    layout = computeLayout(state.seed);
    render();
  }

  canvas.addEventListener("click", ({ offsetX: x, offsetY: y }) => {
    if (state.step === TOTAL_STEPS) return;
    clearMiss();
    const hit = controls().find(({ rect }) => contains(rect, x, y));
    const correct = hit?.states.includes("active_selected") ?? false;
    state.events.push({
      type: correct ? "advance" : "miss", step: state.step, target: hit?.text ?? null,
      x: Math.round(x), y: Math.round(y), t: Math.round(performance.now()),
    });
    if (correct) {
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
    requestAnimationFrame(render);
  });
  window.addEventListener("resize", render);

  window.__UILENS_CANVAS_GT__ = () => ({
    width: W,
    height: H,
    screen_states: ["embedded_canvas"],
    elements: controls().map(({ rect: { x, y, w, h }, role, states, text }) => ({ bbox: [x, y, x + w, y + h], role, states, text })),
  });
  window.__STUDIO_STATE__ = () => ({
    seed: state.seed,
    step: state.step,
    totalSteps: TOTAL_STEPS,
    done: state.step === TOTAL_STEPS,
    wrongClicks: state.wrongClicks,
    events: state.events.map((event) => ({ ...event })),
  });
  window.__STUDIO_SET_STATE__ = setState;

  const params = new URLSearchParams(location.search);
  setState(params.get("seed") ?? 42, params.get("step") ?? 0);
  document.documentElement.dataset.ready = "true";
})();
