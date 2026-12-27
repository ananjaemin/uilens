// NodeTrail: connect nodes 1..N in ascending order. Everything is drawn on one
// <canvas>, so there is no DOM for a selector-based tool to find.

const THEMES = [
  { bg: "#f4f6f8", grid: "#d5dbe3", bar: "#ffffff", line: "#dce1e8", text: "#17202c", muted: "#5c6878", node: "#ffffff", ring: "#2463c9", visited: "#168058", onVisited: "#ffffff", wrong: "#c5322a" },
  { bg: "#121a24", grid: "#2a3645", bar: "#1a2430", line: "#2f3c4d", text: "#e9eef5", muted: "#9aa8ba", node: "#223040", ring: "#62b6ea", visited: "#58c795", onVisited: "#0d2419", wrong: "#ff8379" },
  { bg: "#edf3ee", grid: "#c5d5c8", bar: "#fbfdfb", line: "#cddbd0", text: "#1a2c20", muted: "#56695b", node: "#fbfdfb", ring: "#a14a16", visited: "#2b6646", onVisited: "#ffffff", wrong: "#b3261e" },
  { bg: "#2a2550", grid: "#443d78", bar: "#332d61", line: "#4b4486", text: "#f2f0ff", muted: "#b7b1e0", node: "#403978", ring: "#f3b950", visited: "#f3b950", onVisited: "#2a2204", wrong: "#ff8d9b" },
];
const FONT = `Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif`;
const HEADER = 60;

const params = new URLSearchParams(location.search);
const intParam = (name, fallback, min, max) => {
  const value = Number.parseInt(params.get(name) ?? "", 10);
  return Number.isNaN(value) ? fallback : Math.min(max, Math.max(min, value));
};
const seed = intParam("seed", 42, 0, 2 ** 31);
const totalNodes = intParam("nodes", 8, 5, 10);
const previsited = intParam("previsited", 0, 0, totalNodes);
const theme = THEMES[intParam("theme", 0, 0, THEMES.length - 1)];

const canvas = document.getElementById("board");
const ctx = canvas.getContext("2d");
const hud = { visible: params.get("hud") === "1", frozenMs: null };
const game = { visitedCount: previsited, wrongClicks: 0, startedAt: performance.now(), finishedAt: null, flash: null };
if (previsited === totalNodes) game.finishedAt = game.startedAt;
let layout;

function mulberry32(value) {
  let a = value >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const isDone = () => game.visitedCount === totalNodes;
const elapsedMs = () => hud.frozenMs ?? Math.round((game.finishedAt ?? performance.now()) - game.startedAt);
const score = () => game.visitedCount * 100;

/** Positions depend only on seed, node count and canvas size. */
function computeLayout(width, height) {
  const rng = mulberry32(seed * 1000003 + totalNodes);
  const baseRadius = Math.max(20, Math.min(32, Math.min(width, height) * 0.045));
  let nodes = [];
  // Relax spacing until all nodes fit; radius shrinks with it, so nodes never overlap.
  for (let gap = baseRadius * 4.2; nodes.length < totalNodes; gap *= 0.92) {
    const radius = Math.min(baseRadius, gap / 2 - 3);
    const margin = radius + 14;
    nodes = [];
    for (let tries = 0; tries < 1200 && nodes.length < totalNodes; tries++) {
      const node = {
        x: margin + rng() * (width - margin * 2),
        y: HEADER + margin + rng() * (height - HEADER - margin * 2),
        radius,
      };
      if (nodes.every((other) => Math.hypot(node.x - other.x, node.y - other.y) >= gap)) nodes.push(node);
    }
  }
  return { width, height, nodes, reset: { x: width - 16 - 84, y: 13, width: 84, height: 34 } };
}

function text(value, x, y, { size = 14, weight = 500, color = theme.text, align = "left" } = {}) {
  ctx.font = `${weight} ${size}px ${FONT}`;
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  ctx.fillStyle = color;
  ctx.fillText(value, x, y);
  return ctx.measureText(value).width;
}

function pill(x, y, width, height, radius, fill, stroke) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
}

function drawHeader() {
  const { width, reset } = layout;
  ctx.fillStyle = theme.bar;
  ctx.fillRect(0, 0, width, HEADER);
  ctx.fillStyle = theme.line;
  ctx.fillRect(0, HEADER - 1, width, 1);

  const middle = HEADER / 2;
  let x = 18;
  if (width >= 520) x += text("NodeTrail", x, middle, { size: 17, weight: 680 }) + 16;

  const status = isDone() ? "COMPLETED" : `Next: ${game.visitedCount + 1}`;
  ctx.font = `650 13px ${FONT}`;
  const statusWidth = ctx.measureText(status).width + 22;
  pill(x, middle - 13, statusWidth, 26, 7, isDone() ? theme.visited : theme.bg, isDone() ? null : theme.line);
  text(status, x + 11, middle + 0.5, { size: 13, weight: 650, color: isDone() ? theme.onVisited : theme.text });
  x += statusWidth + 18;

  if (hud.visible) {
    // Fixed column widths keep the timer from jittering as digits change.
    const cells = [
      ["Time", `${(elapsedMs() / 1000).toFixed(2)}s`, 78],
      ["Step", `${game.visitedCount}/${totalNodes}`, 56],
      ["Misses", String(game.wrongClicks), 56],
      ["Score", String(score()), 56],
    ];
    for (const [label, value, cellWidth] of cells) {
      if (x + cellWidth > reset.x - 8) break;
      text(label, x, middle - 10, { size: 11, color: theme.muted });
      text(value, x, middle + 8, { size: 16, weight: 650 });
      x += cellWidth + 10;
    }
  } else if (width >= 720) {
    text(`${game.visitedCount} of ${totalNodes} connected`, x, middle + 0.5, { color: theme.muted });
  }

  pill(reset.x, reset.y, reset.width, reset.height, 8, theme.node, theme.ring);
  text("Reset", reset.x + reset.width / 2, middle + 0.5, { weight: 620, align: "center" });
}

function draw() {
  const ratio = devicePixelRatio || 1;
  const { width, height, nodes } = layout;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = theme.grid;
  for (let x = 16; x < width; x += 28) for (let y = HEADER + 16; y < height; y += 28) ctx.fillRect(x, y, 1.5, 1.5);

  ctx.lineWidth = 5;
  ctx.lineCap = ctx.lineJoin = "round";
  ctx.strokeStyle = theme.visited;
  ctx.beginPath();
  nodes.slice(0, game.visitedCount).forEach((node, i) => (i ? ctx.lineTo(node.x, node.y) : ctx.moveTo(node.x, node.y)));
  ctx.stroke();

  nodes.forEach((node, i) => {
    const visited = i < game.visitedCount;
    const wrong = game.flash === i;
    ctx.beginPath();
    ctx.arc(node.x, node.y, node.radius - 1.5, 0, Math.PI * 2);
    ctx.fillStyle = visited ? theme.visited : theme.node;
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = wrong ? theme.wrong : visited ? theme.visited : theme.ring;
    ctx.stroke();
    text(String(i + 1), node.x, node.y + 1, {
      size: Math.round(node.radius * 0.78), weight: 680, align: "center",
      color: visited ? theme.onVisited : theme.text,
    });
  });
  drawHeader();
}

function resize() {
  const { width, height } = canvas.getBoundingClientRect();
  const ratio = devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  layout = computeLayout(width, height);
  draw();
}

let frame = 0;
function tick() {
  cancelAnimationFrame(frame);
  if (!hud.visible || hud.frozenMs !== null) return;
  draw();
  if (!isDone()) frame = requestAnimationFrame(tick);
}

const inReset = (x, y) => {
  const { reset } = layout;
  return x >= reset.x && x <= reset.x + reset.width && y >= reset.y && y <= reset.y + reset.height;
};
const nodeAt = (x, y) => layout.nodes.findIndex((node) => Math.hypot(x - node.x, y - node.y) <= node.radius);

canvas.addEventListener("click", ({ offsetX: x, offsetY: y }) => {
  if (inReset(x, y)) {
    const wasDone = isDone();
    Object.assign(game, { visitedCount: 0, wrongClicks: 0, startedAt: performance.now(), finishedAt: null, flash: null });
    if (wasDone) tick();
  } else if (!isDone()) {
    const hit = nodeAt(x, y);
    if (hit === game.visitedCount) {
      game.visitedCount += 1;
      if (isDone()) game.finishedAt = performance.now();
    } else if (hit !== -1) {
      game.wrongClicks += 1;
      game.flash = hit;
      setTimeout(() => {
        game.flash = null;
        draw();
      }, 260);
    }
  }
  draw();
});
canvas.addEventListener("pointermove", ({ offsetX: x, offsetY: y }) => {
  canvas.style.cursor = inReset(x, y) || nodeAt(x, y) !== -1 ? "pointer" : "default";
});
addEventListener("resize", resize);

window.__UILENS_CANVAS_GT__ = () => {
  const origin = canvas.getBoundingClientRect();
  const box = (x1, y1, x2, y2) => [
    Math.max(0, Math.round(origin.left + x1)),
    Math.max(0, Math.round(origin.top + y1)),
    Math.min(innerWidth, Math.round(origin.left + x2)),
    Math.min(innerHeight, Math.round(origin.top + y2)),
  ];
  const elements = layout.nodes.map((node, i) => ({
    bbox: box(node.x - node.radius, node.y - node.radius, node.x + node.radius, node.y + node.radius),
    role: i < game.visitedCount ? "node_visited" : `node_${i + 1}`,
    states: [],
    text: String(i + 1),
  }));
  const { reset } = layout;
  elements.push({
    bbox: box(reset.x, reset.y, reset.x + reset.width, reset.y + reset.height),
    role: "action_button",
    states: [],
    text: "Reset",
  });
  return {
    screen_states: ["embedded_canvas"],
    elements,
    completed: isDone(),
    nextExpected: isDone() ? null : game.visitedCount + 1,
    visitedCount: game.visitedCount,
    totalNodes,
    wrongClicks: game.wrongClicks,
    score: score(),
    elapsedMs: elapsedMs(),
  };
};

/** Show or hide the HUD. Pass frozenMs to pin the timer for reproducible screenshots. */
window.__UILENS_CANVAS_HUD__ = (visible = true, frozenMs = null) => {
  hud.visible = visible;
  hud.frozenMs = frozenMs;
  draw();
  tick();
};

resize();
tick();
document.documentElement.dataset.ready = "true";
