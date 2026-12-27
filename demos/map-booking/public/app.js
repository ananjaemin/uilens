// Wayfare: set three stops on the map, pick a ride, add a preference, turn on
// Priority Pickup, confirm. Everything is drawn on one <canvas>, so there is no
// DOM for a selector-based tool to find. Every frame is a pure function of
// (seed, step, mode): no animation, so a screenshot taken right after a tap already
// shows the next state.
//
// The default "guided" mode paints the next control amber and tags it TAP. `?mode=clean`
// looks like a production app instead: the next control looks exactly like it did before its
// turn, nothing is ever amber, and the order is always pickup, dropoff, stop, Black, Quiet Ride,
// Priority Pickup, Confirm Ride.
(() => {
  "use strict";

  const W = 390;
  const H = 844;
  const TOTAL_STEPS = 7;
  const [CARD_STEP, CHIP_STEP, PRIORITY_STEP, CONFIRM_STEP] = [3, 4, 5, 6];
  const SHEET_Y = 455;
  const PIN_H = 38;
  const PIN_DROP = 15; // from the pill's bottom edge to its dot on the street
  const PRIORITY_FEE = 2.5;

  const SANS = `-apple-system, system-ui, "Helvetica Neue", Roboto, Arial, sans-serif`;
  const C = {
    land: "#0E1117", block: "#151922", building: "#1A1F2A", park: "#121E1A", water: "#111C2E",
    major: "#232938", minor: "#1B202C", street: "#747C8E", bay: "#48618A",
    sheet: "#12141A", card: "#191B22", pin: "#1B1E27",
    edge: "#272A33", edgeDone: "#474C59", handle: "#3B3F4A",
    ink: "#F5F5F2", soft: "#A3A7B3", quiet: "#7D8290", idle: "#5A5F6C",
    amber: "#F59E0B", onAmber: "#1A1204",
  };

  // Pill widths fit each label at 13 px. A trailing number is the drive time in minutes.
  const PICKUPS = [["Pickup · 2m", 112], ["SoMa · 2m", 104], ["Home · 1m", 104], ["Hotel · 3m", 106]];
  const DROPOFFS = [["SFO · 18m", 104, 18], ["Pier 39 · 9m", 116, 9], ["Ferry Bldg", 104, 11], ["Airport", 92, 18], ["Caltrain · 8m", 116, 8]];
  const STOPS = [["Coffee", 92, "plus"], ["Fast Lane", 100, "bolt"], ["Gate B", 92, "flag"], ["Flowers", 94, "plus"]];
  const CHIP_SETS = [
    { title: "Add a preference", chips: [["Quiet Ride", "moon"], ["Curbside", "flag"], ["Extra Bag", "bag"]] },
    { title: "Add a tip", chips: [["Tip $2", null, 2], ["Tip $4", null, 4], ["Tip $6", null, 6]] },
  ];

  // Clean mode. Each control has one role of its own, and every stop has the same + glyph.
  const CLEAN_STOPS = [["Coffee", 92, "plus"], ["Bakery", 92, "plus"], ["Gate B", 92, "plus"], ["Flowers", 94, "plus"]];
  const CLEAN_TARGETS = ["Black", "Quiet Ride"];
  const CLEAN_ROLES = {
    pins: ["pin_pickup", "pin_dropoff", "pin_stop"],
    WayfareX: "tier_wayfarex", Comfort: "tier_comfort", Black: "tier_black",
    Curbside: "chip_curbside", "Quiet Ride": "chip_quiet", "Extra Bag": "chip_bag",
    priority: "toggle_priority", confirm: "btn_confirm",
  };
  const CLEAN_CAR = "#B4B8C4"; // one color for all three, or a color filter could pick out the Black card

  const canvas = document.getElementById("map-canvas");
  const ctx = canvas.getContext("2d");
  const state = { seed: 42, step: 0, mode: "guided", wrongClicks: 0, miss: null };
  let layout;
  let missTimer = 0;
  const isClean = () => state.mode === "clean";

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

  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const grow = ({ x, y, w, h }, top, side = top, bottom = top) => ({ x: x - side, y: y - top, w: w + side * 2, h: h + top + bottom });
  const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const contains = ({ x, y, w, h }, px, py) => px >= x && px < x + w && py >= y && py < y + h;

  /**
   * Downtown San Francisco, simplified: Market St splits a tight northern grid from the larger
   * SoMa blocks, and the bay is everything outside one large circle. The seed turns, shifts and
   * scales the whole city.
   */
  function computeCity(rng, int) {
    const heading = (int(-26, 26) * Math.PI) / 180;
    const axis = (angle) => ({ x: Math.cos(angle), y: Math.sin(angle) });
    const origin = { x: int(150, 240), y: int(235, 315) };
    const at = (a, i, b, j) => ({ x: origin.x + a.x * i + b.x * j, y: origin.y + a.y * i + b.y * j });
    const [east, south] = [axis(heading), axis(heading + Math.PI / 2)];
    const [market, soma] = [axis(heading - 0.66), axis(heading - 0.66 + Math.PI / 2)];
    const north = { a: east, b: south, w: int(46, 54), h: int(33, 39) };
    const southOf = { a: market, b: soma, w: int(70, 82), h: int(48, 56) };

    const shoreR = int(400, 520);
    const reach = int(150, 205); // along Market St, from the origin to the Ferry Building
    const shore = { ...at(market, reach - shoreR, soma, 0), r: shoreR };
    const onLand = (p, inset) => dist(p, shore) < shoreR - inset;

    const streets = [];
    const add = (name, from, dir, major) => streets.push({ name, from, dir, major, stops: [], width: major ? 8 : 5 });
    add("Market St", at(market, -700, soma, 0), market, true);
    ["Mission St", "Howard St", "Folsom St", "Harrison St", "Bryant St", "Brannan St"].forEach((name, i) =>
      add(name, at(market, -700, soma, (i + 1) * southOf.h), market, name === "Folsom St"));
    ["1st St", "2nd St", "3rd St", "4th St", "5th St", "6th St", "7th St"].forEach((name, i) =>
      add(name, at(market, (3 - i) * southOf.w, soma, 0), soma, name === "4th St"));
    // Northern streets start on Market St and run west or north from it.
    const slope = Math.tan(0.66);
    ["California", "Pine St", "Bush St", "Sutter St", "Post St", "Geary St", "O'Farrell", "Ellis St", "Eddy St", "Turk St", "Golden Gate", "McAllister"].forEach((name, i) => {
      const y = (i - 7) * north.h;
      add(name, at(east, -y / slope, south, y), { x: -east.x, y: -east.y }, name === "Bush St");
    });
    ["Hyde St", "Jones St", "Taylor St", "Mason St", "Powell St", "Stockton", "Grant Ave", "Kearny St", "Montgomery", "Sansome", "Battery St"].forEach((name, i) => {
      const x = (i - 5) * north.w;
      add(name, at(east, x, south, -x * slope), { x: -south.x, y: -south.y }, name === "Kearny St");
    });
    streets[0].width = 10;

    // Street graph: a node at every crossing, an edge between neighbours on one street.
    // Crossings within 4 px are one junction, so a route never makes a tiny jog.
    const nodes = [];
    streets.forEach((s, i) => {
      for (const o of streets.slice(i + 1)) {
        const cross = s.dir.x * o.dir.y - s.dir.y * o.dir.x;
        if (Math.abs(cross) < 1e-6) continue;
        const [dx, dy] = [o.from.x - s.from.x, o.from.y - s.from.y];
        const t = (dx * o.dir.y - dy * o.dir.x) / cross;
        const u = (dx * s.dir.y - dy * s.dir.x) / cross;
        if (t < -0.5 || u < -0.5) continue;
        const point = { x: s.from.x + s.dir.x * t, y: s.from.y + s.dir.y * t, next: new Set() };
        if (point.x < 10 || point.x > W - 10 || point.y < 100 || point.y > SHEET_Y - 10 || !onLand(point, 22)) continue;
        let node = nodes.find((n) => dist(n, point) < 4);
        if (!node) nodes.push((node = point));
        s.stops.push([t, node]);
        o.stops.push([u, node]);
      }
    });
    for (const { stops } of streets) {
      stops.sort((a, b) => a[0] - b[0]);
      for (let i = 1; i < stops.length; i++) {
        const [a, b] = [stops[i - 1][1], stops[i][1]];
        if (a === b) continue;
        a.next.add(b);
        b.next.add(a);
      }
    }

    // Parks and buildings fill whole or part blocks in either grid.
    const blocks = [];
    for (const [grid, side] of [[north, -1], [southOf, 1]]) {
      for (let i = -9; i < 9; i++) {
        for (let j = -9; j < 9; j++) {
          const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([di, dj]) => at(grid.a, (i + di) * grid.w, grid.b, (j + dj) * grid.h));
          const clear = corners.every((p) => side * ((p.x - origin.x) * soma.x + (p.y - origin.y) * soma.y) > -1 && onLand(p, 20));
          const seen = corners.some((p) => p.x > 0 && p.x < W && p.y > 0 && p.y < SHEET_Y);
          if (clear && seen) blocks.push({ grid, i, j });
        }
      }
    }
    const parks = Array.from({ length: Math.min(4, blocks.length) }, () => blocks.splice(int(0, blocks.length - 1), 1)[0]);
    const buildings = blocks.flatMap((block) => {
      const { w, h } = block.grid;
      const cut = 0.3 + rng() * 0.4;
      const depth = 0.42 + rng() * 0.3;
      return [
        { ...block, x: 9, y: 9, w: (w - 20) * cut, h: (h - 18) * depth },
        { ...block, x: 11 + (w - 20) * cut, y: 9, w: (w - 20) * (1 - cut), h: (h - 18) * (rng() < 0.5 ? 1 : depth) },
      ];
    });
    return { origin, market, soma, shore, onLand, streets, nodes, parks, buildings, southOf };
  }

  /** 0 for driving straight on, 1 for a right angle, 2 for a U-turn. */
  const bend = (a, p, b) => 1 - ((p.x - a.x) * (b.x - p.x) + (p.y - a.y) * (b.y - p.y)) / (dist(a, p) * dist(p, b));

  /** Shortest drive between two crossings. Turns and `avoid` cost extra, so it reads like a real route. */
  function findRoute(from, to, avoid) {
    const best = new Map([[from, { cost: 0, prev: null }]]);
    const open = new Set([from]);
    while (open.size) {
      const node = [...open].reduce((a, b) => (best.get(b).cost < best.get(a).cost ? b : a));
      if (node === to) break;
      open.delete(node);
      const { cost, prev } = best.get(node);
      for (const next of node.next) {
        const detour = next !== to && avoid?.has(next) ? 90 : 0;
        const total = cost + dist(node, next) + (prev ? 40 * bend(prev, node, next) : 0) + detour;
        if (total < (best.get(next)?.cost ?? Infinity)) {
          best.set(next, { cost: total, prev: node });
          open.add(next);
        }
      }
    }
    if (!best.has(to)) return null;
    const path = [];
    for (let node = to; node; node = best.get(node).prev) path.unshift(node);
    return path;
  }

  /** Points every 6 px, with the heading at each one. */
  function samplePath(path) {
    return path.slice(1).flatMap((b, i) => {
      const a = path[i];
      const n = Math.max(1, Math.round(dist(a, b) / 6));
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      return Array.from({ length: n }, (_, k) => ({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n, angle }));
    });
  }

  /** Three pins on street crossings, and the drive between them. `clear` covers the pill, its tag, the dot and its halo. */
  function placePins(city, int, widths) {
    const inReach = city.nodes.filter(({ x, y, next }) => next.size > 1 && x >= 40 && x <= W - 40 && y >= 164 && y <= 438);
    for (;;) {
      const pins = [];
      for (let tries = 0; pins.length < 3 && tries < 60; tries++) {
        const w = widths[pins.length];
        const aim = { x: int(40, W - 40), y: int(164, 438) };
        const node = inReach.reduce((a, b) => (dist(b, aim) < dist(a, aim) ? b : a));
        const dot = { x: Math.round(node.x), y: Math.round(node.y) };
        // The pointer can hang from any straight part of the pill.
        const [left, right] = [Math.max(24, dot.x - w + 20), Math.min(366 - w, dot.x - 20)];
        if (left > right) continue;
        const x = int(left, right);
        const rect = { x, y: dot.y - PIN_DROP - PIN_H, w, h: PIN_H };
        const clear = grow(rect, 10, 8, PIN_DROP + 16);
        if (pins.some((pin) => overlaps(pin.clear, clear) || dist(pin.dot, dot) < 90)) continue;
        pins.push({ rect, dot, node, clear });
      }
      if (pins.length < 3) continue;
      const [a, b, c] = pins.map((pin) => pin.node);
      const direct = findRoute(a, b);
      const first = findRoute(a, c);
      if (!direct || !first || first.includes(b)) continue;
      const viaStop = [...first, ...findRoute(c, b, new Set(first)).slice(1)];
      // The car takes the straight stretch of road farthest from every pin and edge.
      const room = (p) => Math.min(p.x, W - p.x, p.y - 96, SHEET_Y - p.y, ...pins.map(({ clear: { x, y, w, h } }) => Math.max(x - p.x, p.x - x - w, y - p.y, p.y - y - h)));
      const drive = samplePath(viaStop);
      const straight = drive.filter((p, i) => drive.slice(Math.max(0, i - 3), i + 4).every((q) => Math.abs(q.angle - p.angle) < 0.08));
      const car = straight.reduce((best, p) => (room(p) > room(best) ? p : best), drive[0]);
      if (room(car) >= 12) return { pins, direct, viaStop, drive, car };
    }
  }

  /** Street names go where no pin, route or other name is. */
  function placeLabels(city, int, pins, routes) {
    const taken = [];
    const labels = [];
    const tryPlace = (name, spots, { size = 9.5, water = false } = {}) => {
      const half = name.length * size * 0.29 + 5;
      for (const { x, y, angle } of spots) {
        const points = [-1, -0.6, -0.2, 0.2, 0.6, 1].map((k) => ({ x: x + Math.cos(angle) * half * k, y: y + Math.sin(angle) * half * k }));
        const free = points.every((p) =>
          p.x > 10 && p.x < W - 10 && p.y > 104 && p.y < SHEET_Y - 12 &&
          (water ? dist(p, city.shore) > city.shore.r + 26 : city.onLand(p, 8)) &&
          !pins.some((pin) => contains(grow(pin.clear, 2), p.x, p.y)) &&
          !routes.some((q) => dist(p, q) < 11) && !taken.some((q) => dist(p, q) < 17));
        if (!free) continue;
        taken.push(...points);
        labels.push({ name, x, y, size, water, angle: Math.cos(angle) < 0 ? angle + Math.PI : angle });
        return;
      }
    };
    const { shore, market, streets } = city;
    const bearing = Math.atan2(market.y, market.x);
    const along = (from, count, gap, spot) => Array.from({ length: count }, (_, i) => spot(from + ((i * 7) % count) * gap));
    tryPlace("San Francisco Bay", along(0, 40, 1, (i) => ({ x: 60 + (i % 8) * 40, y: 120 + Math.floor(i / 8) * 34, angle: 0 })), { size: 10.5, water: true });
    tryPlace("The Embarcadero", along(-0.6, 60, 0.02, (t) => ({
      x: shore.x + Math.cos(bearing + t) * (shore.r - 13), y: shore.y + Math.sin(bearing + t) * (shore.r - 13), angle: bearing + t + Math.PI / 2,
    })));
    const main = ["Market St", "Mission St", "4th St", "Howard St", "Geary St", "Powell St"];
    const order = [...streets].sort((a, b) => (main.indexOf(b.name) >= 0) - (main.indexOf(a.name) >= 0));
    for (const { name, from, dir, stops } of order) {
      if (labels.length >= 11 || stops.length < 2) continue;
      const start = stops[0][0] + int(0, 20);
      const length = stops.at(-1)[0] - start;
      if (length < 20) continue;
      tryPlace(name, along(start, 31, length / 30, (t) => ({ x: from.x + dir.x * t, y: from.y + dir.y * t, angle: Math.atan2(dir.y, dir.x) })));
    }
    return labels;
  }

  /** The seed redraws the city, moves every pin, reorders cards, chips and rows, and picks the targets. */
  function computeLayout(seed) {
    const rng = mulberry32(Math.imul(seed + 1, 1000003));
    const int = (min, max) => min + Math.floor(rng() * (max - min + 1));
    const pick = (list) => list[int(0, list.length - 1)];
    const shuffle = (list) => {
      const out = [...list];
      for (let i = out.length - 1; i > 0; i--) {
        const j = int(0, i);
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    };

    // Sheet. Gaps share the space left over, so blocks can never overlap.
    const margin = int(14, 20);
    const gap = int(7, 10);
    const inner = W - margin * 2;
    const colW = Math.floor((inner - gap * 2) / 3);
    const column = (i, y, h) => ({ x: margin + i * (colW + gap), y, w: i === 2 ? inner - 2 * (colW + gap) : colW, h });
    const confirm = { x: margin, y: int(762, 766), w: inner, h: int(50, 54) };
    const [cardY, cardH, chipH, rowH] = [int(505, 509), int(100, 108), int(36, 40), int(54, 60)];
    const space = Math.floor((confirm.y - cardY - cardH - chipH - rowH) / 3);
    const priorityFirst = rng() < 0.5;
    const second = cardY + cardH + space;
    const priority = { x: margin, y: priorityFirst ? second : second + chipH + space, w: inner, h: rowH };
    const chipY = priorityFirst ? second + rowH + space : second;

    const etas = shuffle([3, 4, 5, 6]);
    const cardTarget = int(0, 2);
    const cards = shuffle([["WayfareX", int(12, 16)], ["Comfort", int(19, 24)], ["Black", int(29, 36)]])
      .map(([name, price], i) => ({ rect: column(i, cardY, cardH), name, price, eta: etas[i], target: isClean() ? CLEAN_TARGETS.includes(name) : i === cardTarget }));

    const set = isClean() ? CHIP_SETS[0] : pick(CHIP_SETS);
    const chipTarget = int(0, 2);
    const chips = shuffle(set.chips)
      .map(([label, glyph, tip = 0], i) => ({ rect: column(i, chipY, chipH), label, glyph, tip, target: isClean() ? CLEAN_TARGETS.includes(label) : i === chipTarget }));

    // Map.
    const [pickup, dropoff, stop] = [pick(PICKUPS), pick(DROPOFFS), pick(isClean() ? CLEAN_STOPS : STOPS)];
    const city = computeCity(rng, int);
    const { pins, direct, viaStop, drive, car } = placePins(city, int, [pickup[1], dropoff[1], stop[1]]);
    [[pickup[0], "origin"], [dropoff[0], "square"], [stop[0], stop[2]]].forEach(([label, glyph], i) => Object.assign(pins[i], { label, glyph }));
    const labels = placeLabels(city, int, pins, [...drive, ...samplePath(direct)]);
    return { margin, cards, chips, chipTitle: set.title, priority, confirm, city, pins, direct, viaStop, labels, car, minutes: dropoff[2] };
  }

  // ------------------------------------------------------------ primitives

  function text(value, x, y, { size = 12, weight = 500, color = C.ink, align = "left", track = 0, max } = {}) {
    ctx.font = `${weight} ${size}px ${SANS}`;
    ctx.letterSpacing = `${track}px`;
    ctx.textAlign = align;
    ctx.textBaseline = "middle";
    ctx.fillStyle = color;
    ctx.fillText(value, x, y, max);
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

  function shadowed(blur, y, color, draw) {
    ctx.save();
    // Canvas shadows ignore the transform, so scale them to the backing store.
    const ratio = canvas.width / W;
    Object.assign(ctx, { shadowBlur: blur * ratio, shadowOffsetY: y * ratio, shadowColor: color });
    draw();
    ctx.restore();
  }

  /** White disc with a dark check: this control is set. */
  function doneMark(x, y, r = 7.5) {
    dot(x, y, r, C.ink);
    const k = r / 7.5;
    line([[x - 3.1 * k, y + 0.2 * k], [x - 0.9 * k, y + 2.4 * k], [x + 3.3 * k, y - 2.3 * k]], C.sheet, 1.7 * k);
  }

  /** The amber TAP tag sits on the top edge of the one control to press next. */
  function tapTag({ x, y, w }) {
    box(x + w - 46, y - 7, 30, 15, 4.5, C.amber);
    text("TAP", x + w - 31 + 0.3, y + 0.8, { size: 9.5, weight: 800, color: C.onAmber, align: "center", track: 0.5 });
  }

  /** Line glyphs on a 14 × 14 grid, centered on 0,0. */
  const GLYPHS = {
    origin: () => ctx.arc(0, 0, 4, 0, Math.PI * 2),
    square: () => ctx.rect(-4, -4, 8, 8),
    plus: () => { ctx.moveTo(-4.5, 0); ctx.lineTo(4.5, 0); ctx.moveTo(0, -4.5); ctx.lineTo(0, 4.5); },
    bolt: () => { ctx.moveTo(1.4, -6); ctx.lineTo(-4, 1); ctx.lineTo(0, 1); ctx.lineTo(-1.4, 6); ctx.lineTo(4, -1); ctx.lineTo(0, -1); ctx.closePath(); },
    flag: () => { ctx.moveTo(-4, 6); ctx.lineTo(-4, -5.5); ctx.lineTo(5, -5.5); ctx.lineTo(2.6, -2.2); ctx.lineTo(5, 1); ctx.lineTo(-4, 1); },
    moon: () => { ctx.arc(0, 0, 5.4, -0.25, Math.PI * 1.5 + 0.25, false); ctx.arc(3.2, -3.2, 4.4, Math.PI * 1.08, Math.PI * 0.42, true); ctx.closePath(); },
    bag: () => { ctx.roundRect(-5.5, -2.8, 11, 8.6, 1.8); ctx.moveTo(-2.4, -2.8); ctx.lineTo(-2.4, -5.6); ctx.lineTo(2.4, -5.6); ctx.lineTo(2.4, -2.8); },
  };

  function glyph(name, x, y, color, width = 1.6) {
    ctx.save();
    ctx.translate(x, y);
    ctx.beginPath();
    GLYPHS[name]();
    Object.assign(ctx, { strokeStyle: color, lineWidth: width, lineCap: "round", lineJoin: "round" });
    ctx.stroke();
    ctx.restore();
  }

  /** Icon and label, centered together. A set control swaps its icon for the check. */
  function pillLabel({ x, y, w, h }, label, icon, { target, done }, size) {
    const color = target || done || isClean() ? C.ink : C.soft;
    const lead = icon || done ? 19 : 0;
    const max = w - 16 - lead;
    ctx.font = `600 ${size}px ${SANS}`;
    ctx.letterSpacing = "0px";
    const left = x + (w - lead - Math.min(max, ctx.measureText(label).width)) / 2;
    const midY = y + h / 2;
    if (done) doneMark(left + 6.5, midY);
    else if (icon) glyph(icon, left + 6, midY, target ? C.amber : isClean() ? C.soft : C.quiet);
    text(label, left + lead, midY + 0.5, { size, weight: 600, color, max });
  }

  /** `target` turns on every amber cue, so clean mode never sets it. */
  const status = (step) => ({ target: !isClean() && state.step === step, done: state.step > step });
  /** Border color and width. In clean mode the chosen card and chip get a white one. */
  const border = ({ target, done }, choice = false) => (target ? [C.amber, 2] : done ? (choice && isClean() ? [C.ink, 2] : [C.edgeDone, 1]) : [C.edge, 1]);

  // ------------------------------------------------------------------ map

  function drawCity() {
    const { origin, soma, market, shore, streets, parks, buildings, southOf } = layout.city;
    const at = (i, j) => [origin.x + market.x * i + soma.x * j, origin.y + market.y * i + soma.y * j];
    const inGrid = ({ grid, i, j }, draw) => {
      ctx.save();
      ctx.translate(origin.x, origin.y);
      ctx.transform(grid.a.x, grid.a.y, grid.b.x, grid.b.y, 0, 0);
      ctx.translate(i * grid.w, j * grid.h);
      draw(grid);
      ctx.restore();
    };

    ctx.fillStyle = C.water;
    ctx.fillRect(0, 0, W, SHEET_Y + 30);

    // Piers along the waterfront, then the bridge.
    const bearing = Math.atan2(market.y, market.x);
    for (let i = -14; i <= 14; i++) {
      ctx.save();
      ctx.translate(shore.x, shore.y);
      ctx.rotate(bearing + (i * 27) / shore.r);
      box(shore.r - 4, -4, 19, 8, 1.5, C.block, C.land);
      ctx.restore();
    }
    const [ramp, tower] = [at(-60, southOf.h * 4), at(700, southOf.h * 2.6)];
    line([ramp, tower], C.land, 9);
    line([ramp, tower], C.major, 6);

    dot(shore.x, shore.y, shore.r, C.block, C.land, 2);
    ctx.save();
    ctx.beginPath();
    ctx.arc(shore.x, shore.y, shore.r - 9, 0, Math.PI * 2);
    ctx.clip();
    for (const b of buildings) inGrid(b, () => box(b.x, b.y, b.w, b.h, 1, C.building));
    // Alleys split the long SoMa blocks.
    for (let j = 0; j < 7; j++) line([at(-700, (j + 0.5) * southOf.h), at(700, (j + 0.5) * southOf.h)], C.minor, 1.5);
    for (const p of parks) inGrid(p, ({ w, h }) => box(2, 2, w - 4, h - 4, 3, C.park));
    const road = ({ from, dir }, color, width) => line([[from.x, from.y], [from.x + dir.x * 1400, from.y + dir.y * 1400]], color, width);
    // Curbs first, so crossings stay open. Major streets go last.
    const ordered = [...streets].sort((a, b) => a.width - b.width);
    for (const s of ordered) road(s, C.land, s.width + 3);
    for (const s of ordered) road(s, s.major ? C.major : C.minor, s.width);
    ctx.restore();
    dot(shore.x, shore.y, shore.r - 13, null, C.land, 11);
    dot(shore.x, shore.y, shore.r - 13, null, C.major, 8);

    for (const { name, x, y, angle, size, water } of layout.labels) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle);
      ctx.font = `${water ? "italic 500" : 500} ${size}px ${SANS}`;
      Object.assign(ctx, { letterSpacing: water ? "0.4px" : "0.1px", textAlign: "center", textBaseline: "middle", lineJoin: "round" });
      if (!water) {
        ctx.strokeStyle = C.block;
        ctx.lineWidth = 3;
        ctx.strokeText(name, 0, 0.5);
      }
      ctx.fillStyle = water ? C.bay : C.street;
      ctx.fillText(name, 0, 0.5);
      ctx.restore();
    }
  }

  function drawRoute() {
    if (state.step < 2) return;
    const path = state.step === 2 ? layout.direct : layout.viaStop;
    const stop = layout.pins[2].node;
    // Straight-through crossings go, so every corner has room for a smooth curve.
    const corners = path.filter((p, i) => p === stop || !path[i - 1] || !path[i + 1] || bend(path[i - 1], p, path[i + 1]) > 0.002);
    const trace = (color, width) => {
      ctx.beginPath();
      ctx.moveTo(corners[0].x, corners[0].y);
      corners.slice(1, -1).forEach((p, i) => {
        // The route has to touch the stop itself, so that corner is not cut.
        if (p === stop) return ctx.lineTo(p.x, p.y);
        const toward = (q) => {
          const k = Math.min(15, dist(p, q) / 2) / dist(p, q);
          return [p.x + (q.x - p.x) * k, p.y + (q.y - p.y) * k];
        };
        ctx.lineTo(...toward(corners[i]));
        ctx.quadraticCurveTo(p.x, p.y, ...toward(corners[i + 2]));
      });
      ctx.lineTo(corners.at(-1).x, corners.at(-1).y);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
    };
    ctx.save();
    Object.assign(ctx, { lineCap: "round", lineJoin: "round" });
    trace("rgba(245,245,242,0.07)", 18);
    trace("rgba(245,245,242,0.10)", 11);
    trace(C.land, 7);
    trace(C.ink, 4);
    ctx.restore();
  }

  /** Clean mode repeats the pin's glyph on the street, so a checked pin still shows which one it is. */
  function drawMarker(x, y, icon, color) {
    if (icon === "square") box(x - 7.5, y - 7.5, 15, 15, 3, color, C.land, 2);
    else dot(x, y, 7, color, C.land, 2);
    if (icon === "square") box(x - 2.5, y - 2.5, 5, 5, 0.5, C.land);
    else if (icon === "origin") dot(x, y, 2.6, C.land);
    else for (const [dx, dy] of [[3.5, 0], [0, 3.5]]) line([[x - dx, y - dy], [x + dx, y + dy]], C.land, 1.8);
  }

  function drawPinGround({ dot: { x, y }, glyph: icon }, { target, done }) {
    if (isClean()) return drawMarker(x, y, icon, done ? C.ink : C.soft);
    if (target) {
      const halo = ctx.createRadialGradient(x, y, 3, x, y, 15);
      halo.addColorStop(0, "rgba(245,158,11,0.42)");
      halo.addColorStop(1, "rgba(245,158,11,0.10)");
      dot(x, y, 14, halo, "rgba(245,158,11,0.65)", 1.2);
    }
    dot(x, y, 5.5, target ? C.amber : done ? C.ink : C.quiet, C.land, 2);
  }

  function drawPin({ rect, dot: at, label, glyph: icon }, now) {
    const { x, y, w, h } = rect;
    const edge = now.target ? C.amber : now.done || isClean() ? C.edgeDone : C.edge;
    line([[at.x, y + h], [at.x, at.y - 5]], now.target ? C.amber : now.done ? C.ink : C.idle, 2);
    shadowed(12, 4, "rgba(0,0,0,0.55)", () => box(x, y, w, h, h / 2, C.pin));
    // The pointer hangs from the pill's lower edge.
    ctx.beginPath();
    ctx.moveTo(at.x - 6, y + h - 1);
    ctx.lineTo(at.x, y + h + 5);
    ctx.lineTo(at.x + 6, y + h - 1);
    ctx.fillStyle = edge;
    ctx.fill();
    box(x, y, w, h, h / 2, C.pin, edge, now.target ? 2 : 1);
    pillLabel(rect, label, icon, now, 13);
    if (now.target) tapTag(rect);
  }

  /** Seen from above, driving along the route. White in clean mode. */
  function drawCar({ x, y, angle }) {
    const rgb = isClean() ? "245,245,242" : "245,158,11";
    const [body, windows, roof] = isClean() ? [C.ink, C.sheet, "#CDD0D8"] : [C.amber, C.onAmber, "#FFC04D"];
    const glow = ctx.createRadialGradient(x, y, 4, x, y, 24);
    glow.addColorStop(0, `rgba(${rgb},0.55)`);
    glow.addColorStop(0.6, `rgba(${rgb},0.18)`);
    glow.addColorStop(1, `rgba(${rgb},0)`);
    dot(x, y, 24, glow);
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    shadowed(5, 2, "rgba(0,0,0,0.6)", () => box(-12, -6.5, 24, 13, 4.5, body));
    box(1.5, -5, 4.5, 10, 1.6, windows);
    box(-8.5, -4.6, 3, 9.2, 1.2, windows);
    box(-4.8, -5, 5.6, 10, 1.4, roof);
    ctx.restore();
  }

  // --------------------------------------------------------------- chrome

  function drawStatusBar() {
    const shade = ctx.createLinearGradient(0, 0, 0, 100);
    shade.addColorStop(0, "rgba(10,12,16,0.92)");
    shade.addColorStop(0.45, "rgba(10,12,16,0.6)");
    shade.addColorStop(1, "rgba(10,12,16,0)");
    ctx.fillStyle = shade;
    ctx.fillRect(0, 0, W, 100);

    const y = 24;
    text("9:41", 32, y + 0.5, { size: 15, weight: 700 });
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
    const bar = { x: 16, y: 46, w: W - 32, h: 42 };
    const midY = bar.y + bar.h / 2;
    const done = state.step === TOTAL_STEPS;
    shadowed(16, 6, "rgba(0,0,0,0.45)", () => box(bar.x, bar.y, bar.w, bar.h, 21, C.sheet));
    // Frosted glass: the map behind the bar, blurred, under a dark tint.
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(bar.x, bar.y, bar.w, bar.h, 21);
    ctx.clip();
    ctx.filter = `blur(${(9 * canvas.width) / W}px)`;
    ctx.drawImage(canvas, 0, 0, W, H);
    ctx.restore();
    box(bar.x, bar.y, bar.w, bar.h, 21, "rgba(20,23,30,0.74)", "rgba(255,255,255,0.10)");

    // Compass mark.
    const markX = bar.x + 22;
    dot(markX, midY, 9.2, null, C.ink, 1.6);
    ctx.beginPath();
    [[4.6, -4.6], [1.5, 1.5], [-4.6, 4.6], [-1.5, -1.5]].forEach(([dx, dy], i) => (i ? ctx.lineTo(markX + dx, midY + dy) : ctx.moveTo(markX + dx, midY + dy)));
    ctx.fillStyle = C.ink;
    ctx.fill();
    const nameW = text("Wayfare", markX + 17, midY + 0.5, { size: 16, weight: 700, track: -0.3 });
    text("San Francisco", markX + 17 + nameW + 8, midY + 1, { size: 12.5, color: C.soft });

    const label = done ? "DRIVER 3 MIN" : `STEP ${state.step + 1} / ${TOTAL_STEPS}`;
    const pillW = done ? 102 : 78;
    const pillX = bar.x + bar.w - 8 - pillW;
    box(pillX, midY - 13, pillW, 26, 13, done ? C.ink : "rgba(255,255,255,0.09)");
    text(label, pillX + pillW / 2, midY + 0.5, { size: 11, weight: 700, color: done ? C.sheet : C.ink, align: "center", track: 0.4 });
  }

  // ---------------------------------------------------------------- sheet

  function drawSheet() {
    shadowed(24, -6, "rgba(0,0,0,0.5)", () => box(0, SHEET_Y, W, H - SHEET_Y + 30, 24, C.sheet));
    box(-1, SHEET_Y, W + 2, H - SHEET_Y + 30, 24, null, "rgba(255,255,255,0.07)");
    box(W / 2 - 18, SHEET_Y + 8, 36, 4, 2, C.handle);

    const title = ["Set your pickup", "Set your dropoff", "Add a stop", "Choose a ride", layout.chipTitle, "Skip the wait", "Ready to book", "Driver on the way · 3 min"][state.step];
    const y = SHEET_Y + 31;
    text(title, layout.margin + 2, y, { size: 17, weight: 700, track: -0.2 });
    const arrive = 41 + layout.minutes + (state.step > 2 ? 4 : 0);
    const note = state.miss ? "Missed tap" : state.step < 2 ? "" : `Arrive ${9 + Math.floor(arrive / 60)}:${String(arrive % 60).padStart(2, "0")}`;
    text(note, W - layout.margin - 2, y + 0.5, { size: 12.5, weight: 500, color: state.miss ? C.ink : C.quiet, align: "right" });
  }

  /** Side views on a 64 × 24 grid: hatchback, sedan, SUV. */
  const CARS = {
    WayfareX: {
      body: "M4 18.5C3.4 14 4.6 11.6 7.6 10.6L15.5 4.6C17.4 3 19.6 2.4 22.6 2.4H33.5C36.4 2.4 38.6 3.2 40.8 5L47.4 10.2L55 11.6C58.4 12.3 59.8 14 59.8 17V18.4C59.8 19.4 59.2 20 58.2 20H5.6C4.7 20 4.1 19.5 4 18.5Z",
      glass: "M13.6 10L18.4 6.2C19.6 5.2 20.9 4.8 22.6 4.8H27.2V10ZM29.6 4.8H33C35.2 4.8 36.9 5.4 38.6 6.8L42.4 10H29.6Z",
      wheels: [15.5, 48],
    },
    Comfort: {
      body: "M2.4 18.4C1.8 14.6 2.8 12.2 6 11.4L15 9.8L21.6 5.4C23.8 4 26 3.4 29 3.4H35.6C38.6 3.4 40.8 4 43.2 5.6L49.6 9.9L57.6 11.3C60.8 12 62 13.8 62 16.8V18.4C62 19.4 61.4 20 60.4 20H4.2C3.2 20 2.6 19.4 2.4 18.4Z",
      glass: "M19.4 10L24 7C25.6 6 27.2 5.6 29 5.6H30.8V10ZM33.2 5.6H35.4C37.8 5.6 39.4 6.1 41.4 7.4L45.2 10H33.2Z",
      wheels: [14.5, 50],
    },
    Black: {
      body: "M3.4 18.2V9.4L8.4 3.6C9.4 2.4 10.6 1.8 12.2 1.8H36.4C38.6 1.8 40.2 2.4 41.8 3.8L48.4 9.4L56.8 10.6C59.8 11.1 61 12.8 61 15.6V18.2C61 19.4 60.4 20 59.2 20H5.2C4 20 3.4 19.4 3.4 18.2Z",
      glass: "M8.6 9.2L11.6 5.4C12.1 4.8 12.7 4.4 13.6 4.4H19.4V9.2ZM21.8 4.4H30V9.2H21.8ZM32.4 4.4H36C37.6 4.4 38.7 4.8 39.9 5.8L43.8 9.2H32.4Z",
      wheels: [15, 49],
    },
  };
  for (const car of Object.values(CARS)) Object.assign(car, { body: new Path2D(car.body), glass: new Path2D(car.glass) });

  function drawRide({ rect, name, price, eta, target: chosen }) {
    const { x, y, w, h } = rect;
    const now = chosen ? status(CARD_STEP) : {};
    const lit = now.target || now.done || isClean();
    box(x, y, w, h, 16, C.card, ...border(now, true));

    const car = CARS[name];
    ctx.save();
    ctx.translate(x + 11, y + 17);
    ctx.fillStyle = isClean() ? CLEAN_CAR : lit ? C.ink : name === "Black" ? "#5C6170" : "#868B99";
    ctx.fill(car.body);
    ctx.fillStyle = C.card;
    ctx.fill(car.glass);
    for (const wx of car.wheels) {
      dot(wx, 20, 6, C.card);
      dot(wx, 20, 4.4, lit ? C.soft : C.idle);
      dot(wx, 20, 1.7, C.card);
    }
    ctx.restore();
    if (now.done) doneMark(x + w - 17, y + 17);

    text(name, x + 13, y + h - 38, { size: 14, weight: 600, color: lit ? C.ink : C.soft });
    const priceW = text(`$${price}`, x + 13, y + h - 18.5, { size: 14, weight: 700, color: lit ? C.ink : C.soft });
    text(`· ${eta}m`, x + 13 + priceW + 4, y + h - 18.5, { size: 13, color: C.quiet });
    if (now.target) tapTag(rect);
  }

  function drawChip({ rect, label, glyph: icon, target: chosen }) {
    const { x, y, w, h } = rect;
    const now = chosen ? status(CHIP_STEP) : {};
    box(x, y, w, h, h / 2, C.card, ...border(now, true));
    pillLabel(rect, label, icon, now, 13);
    if (now.target) tapTag(rect);
  }

  function drawPriority() {
    const rect = layout.priority;
    const { x, y, w, h } = rect;
    const { target, done } = status(PRIORITY_STEP);
    const midY = y + h / 2;
    box(x, y, w, h, 16, C.card, ...border({ target, done }));
    if (done) doneMark(x + 23, midY, 9);
    else glyph("bolt", x + 23, midY, target ? C.amber : isClean() ? C.soft : C.quiet, 1.7);
    text("Priority Pickup", x + 43, midY - 8.5, { size: 15, weight: 600, color: target || done || isClean() ? C.ink : C.soft });
    text("Faster match · +$2.50", x + 43, midY + 10, { size: 12, color: C.quiet });

    const sw = { x: x + w - 14 - 50, y: midY - 15, w: 50, h: 30 };
    box(sw.x, sw.y, sw.w, sw.h, 15, done ? C.ink : target ? "#4A4E5A" : isClean() ? C.handle : "#2A2D37");
    const knobX = done ? sw.x + sw.w - 15 : sw.x + 15;
    shadowed(4, 1.5, "rgba(0,0,0,0.45)", () => dot(knobX, midY, 12.5, done ? C.sheet : target ? C.ink : isClean() ? C.soft : "#7A7F8C"));
    if (target) tapTag(rect);
  }

  /** The fare grows as the ride, tip and priority fee are added. */
  function fare() {
    if (state.step <= CARD_STEP) return null;
    const ride = layout.cards.find((card) => card.target).price;
    const tip = state.step > CHIP_STEP ? layout.chips.find((chip) => chip.target).tip : 0;
    return `$${(ride + tip + (state.step > PRIORITY_STEP ? PRIORITY_FEE : 0)).toFixed(2)}`;
  }

  const confirmLabel = () => (state.step === TOTAL_STEPS ? "Ride Confirmed" : ["Confirm Ride", fare()].filter(Boolean).join(" · "));

  function drawConfirm() {
    const { x, y, w, h } = layout.confirm;
    const { target, done } = status(CONFIRM_STEP);
    const [midX, midY] = [x + w / 2, y + h / 2];
    const style = { size: 16.5, weight: 700, align: "center", track: -0.1 };
    // Clean mode has a white button from the start, so its color never says whose turn it is.
    const primary = isClean() && !done;
    if (target || primary) box(x, y, w, h, 16, target ? C.amber : C.ink);
    else box(x, y, w, h, 16, C.card, ...border({ target, done }));
    if (done) doneMark(midX - 69, midY, 9);
    text(confirmLabel(), midX + (done ? 8 : 0), midY + 0.5, { ...style, color: target ? C.onAmber : primary ? C.sheet : done ? C.ink : C.quiet });
  }

  function render() {
    // One backing pixel per screen pixel, whatever size CSS gives the canvas.
    const ratio = window.devicePixelRatio || 1;
    const bounds = canvas.getBoundingClientRect();
    const [width, height] = [Math.round(bounds.width * ratio) || W, Math.round(bounds.height * ratio) || H];
    // Setting the size also resets the context. Clean mode always does it: state left by the previous frame
    // shifts the pin shadows by 1/255, so a repaint would not match the first paint.
    if (isClean() || canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
    ctx.setTransform(width / W, 0, 0, height / H, 0, 0);
    ctx.fillStyle = C.land;
    ctx.fillRect(0, 0, W, H);
    drawCity();
    drawRoute();
    layout.pins.forEach((pin, i) => drawPinGround(pin, status(i)));
    layout.pins.forEach((pin, i) => drawPin(pin, status(i)));
    if (state.step === TOTAL_STEPS) drawCar(layout.car);
    drawStatusBar();
    drawHeader();
    drawSheet();
    layout.cards.forEach(drawRide);
    layout.chips.forEach(drawChip);
    drawPriority();
    drawConfirm();
    box(W / 2 - 67, H - 13, 134, 5, 2.5, C.ink); // home indicator
    if (state.miss) dot(state.miss.x, state.miss.y, 15, null, C.ink, 2);
  }

  // ---------------------------------------------------- state and contract

  /** All eleven controls. `step` is the tap order; the four alternatives have none. */
  function controls() {
    const { pins, cards, chips, priority, confirm } = layout;
    const role = (guided, clean) => (isClean() ? clean : guided);
    return [
      ...pins.map(({ rect, dot: at, label, glyph: icon }, i) => ({ rect, dot: at, role: role("badge_chip", CLEAN_ROLES.pins[i]), text: icon === "plus" ? `+ ${label}` : label, step: i })),
      ...cards.map(({ rect, name, price, eta, target }) => ({ rect, role: role("card", CLEAN_ROLES[name]), text: `${name} $${price} · ${eta}m`, step: target ? CARD_STEP : null })),
      ...chips.map(({ rect, label, target }) => ({ rect, role: role("badge_chip", CLEAN_ROLES[label]), text: label, step: target ? CHIP_STEP : null })),
      { rect: priority, role: role("checkbox_toggle", CLEAN_ROLES.priority), text: "Priority Pickup", step: PRIORITY_STEP },
      { rect: confirm, role: role("button", CLEAN_ROLES.confirm), text: confirmLabel(), step: CONFIRM_STEP },
    ];
  }

  const activeControl = () => controls().find(({ step }) => step === state.step);
  /**
   * Guided labels say which control is next. Clean labels only say what the pixels show: `active_selected`
   * is a control that is already set, and the role alone tells the rest apart.
   */
  const labelStates = (step) => {
    if (isClean()) return step !== null && state.step > step ? ["active_selected"] : [];
    return [step === state.step ? "active_selected" : "disabled"];
  };
  const elements = () => controls().map(({ rect: { x, y, w, h }, role, text, step }) => ({
    bbox: [x, y, x + w, y + h], role, states: labelStates(step), text,
  }));

  function clearMiss() {
    clearTimeout(missTimer);
    state.miss = null;
  }

  /** Without `mode` the page keeps the one it has. */
  function setState(seed, step = 0, mode = state.mode) {
    const whole = (value, max) => Math.min(max, Math.max(0, Math.trunc(Number(value)) || 0));
    clearMiss();
    Object.assign(state, { seed: whole(seed, 2 ** 31 - 1), step: whole(step, TOTAL_STEPS), mode: mode === "clean" ? "clean" : "guided", wrongClicks: 0 });
    layout = computeLayout(state.seed);
    render();
  }

  // `click` covers mouse and touch taps. Listening to `pointerdown` too would count each tap twice.
  canvas.addEventListener("click", (ev) => {
    if (state.step === TOTAL_STEPS) return;
    const bounds = canvas.getBoundingClientRect();
    const x = ((ev.clientX - bounds.left) / bounds.width) * W;
    const y = ((ev.clientY - bounds.top) / bounds.height) * H;
    clearMiss();
    const { rect, dot: at } = activeControl();
    // A pin's street dot belongs to the pin, so tapping it counts too.
    if (contains(rect, x, y) || (at && dist(at, { x, y }) <= 14)) {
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

  window.__MAP_BOOKING_GT__ = () => ({ width: W, height: H, screen_states: ["embedded_canvas"], elements: elements() });
  window.__MAP_BOOKING_STATE__ = () => ({
    seed: state.seed,
    step: state.step,
    mode: state.mode,
    totalSteps: TOTAL_STEPS,
    done: state.step === TOTAL_STEPS,
    wrongClicks: state.wrongClicks,
    activeTargetLabel: activeControl()?.text ?? null,
    targetRole: activeControl()?.role ?? null,
    taskSequence: controls().filter(({ step }) => step !== null).map(({ role }) => role),
    elements: elements(),
  });
  window.__MAP_BOOKING_SET_STATE__ = setState;

  const params = new URLSearchParams(location.search);
  setState(params.get("seed") ?? 42, params.get("step") ?? 0, params.get("mode"));
  document.documentElement.dataset.ready = "true";
})();
