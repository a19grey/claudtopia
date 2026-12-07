/**
 * @file styles.ts
 * @description Game mode style kits. One shared art style (iso boxes, soft
 * palette) and one kit per town style: palette, tile decoration, building
 * painter, smoke type and music parameters. To add a style, add a kit to
 * STYLES and its id to STYLE_IDS; nothing else in the game needs to change.
 * Framework-free: everything here draws on a 2D canvas context.
 * @author Alex Krause
 */

export const SQ3 = Math.sqrt(3);
/** Hex size in world pixels. */
export const HS = 36;
/** Vertical squash that gives the map its tilted look. */
export const K = 0.6;

export const STYLE_IDS = ["factory", "neon", "tudor", "desert", "alpine"] as const;
export type StyleId = (typeof STYLE_IDS)[number];

export interface MusicParams {
  root: number;
  scale: number[];
  bpm: number;
  wave: OscillatorType;
  bright: number;
  dens: number;
}

export interface Light {
  x: number;
  y: number;
  w: number;
  h: number;
  c: string;
  r: number;
}

/** What a painter draws with: the context, the animation clock and the list
 *  that collects lit windows for the night glow pass (null = don't collect). */
export interface Pen {
  g: CanvasRenderingContext2D;
  t: number;
  lights: Light[] | null;
}

export interface Box {
  cx: number;
  by: number;
  w: number;
  h: number;
  L: number;
  Rt: number;
  dx: number;
  dy: number;
  top: number;
}

/** A painted building: its body box, the smoke emitter point and its top y. */
export interface Built {
  G: Box;
  em: [number, number];
  top: number;
}

export interface Tree {
  x: number;
  y: number;
  s: number;
  v: number;
}

export interface StyleKit {
  id: StyleId;
  label: string;
  grass: [string, string, string];
  forest: string;
  side: string;
  field: string;
  /** Smoke colour as "r,g,b". */
  smoke: string;
  /** Smoke rate multiplier; also makes puffs big. */
  dense?: number;
  /** Emit sparks instead of puffs. */
  spark?: boolean;
  /** Snow falls over this district. */
  snow?: boolean;
  /** Colour of the moss/frost/dust that grows on a stale building. */
  moss: string;
  treesPerForest: number;
  cart: [string, string];
  mus: MusicParams;
  /** `look` is a per-building seed that varies colours and details inside the
   *  style; 0 or omitted paints the style's plain building. */
  building(
    p: Pen,
    cx: number,
    by: number,
    sc: number,
    lit: boolean,
    ph: number,
    fl: number,
    look?: number
  ): Built;
  decor(p: Pen, x: number, y: number): void;
  tree(p: Pen, o: Tree): void;
  /** Decoration drawn on a field tile (already clipped to the hex). */
  fieldDecor(p: Pen, x: number, y: number, rnd: (salt: number) => number): void;
}

// ---------- drawing primitives ----------

export function poly(g: CanvasRenderingContext2D, pts: [number, number][], fill: string): void {
  g.beginPath();
  pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
  g.closePath();
  g.fillStyle = fill;
  g.fill();
}

export function line(
  g: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  c: string,
  w: number
): void {
  g.strokeStyle = c;
  g.lineWidth = w;
  g.beginPath();
  g.moveTo(x1, y1);
  g.lineTo(x2, y2);
  g.stroke();
}

export function shade(hex: string, n: number): string {
  const v = parseInt(hex.slice(1), 16);
  const c = (x: number) => Math.max(0, Math.min(255, x + n));
  return `rgb(${c(v >> 16)},${c((v >> 8) & 255)},${c(v & 255)})`;
}

export const lerp = (a: number, b: number, k: number): number => a + (b - a) * k;

function lit(p: Pen, x: number, y: number, w: number, h: number, c = "255,190,90", r = 28): void {
  p.lights?.push({ x, y, w, h, c, r });
}

/** Stable choice below n for a look seed. No seed (0) always picks 0. */
function pick(look: number, salt: number, n: number): number {
  if (!look) return 0;
  let h = Math.imul(look ^ Math.imul(salt + 1, 0x9e3779b1), 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) % n;
}

/** One entry of a list, chosen by look seed. The first entry is the plain look. */
function of<T>(list: readonly T[], look: number, salt: number): T {
  return list[pick(look, salt, list.length)] as T;
}

const WIDTHS = [1, 0.86, 1.14, 0.93, 1.07];
/** Door and awning colours; "" keeps the style's own door and no awning. */
const ACCENTS = [
  "",
  "#d9534f",
  "#3f88c5",
  "#f2b134",
  "#5fa86b",
  "#9b6fc4",
  "#e8804a",
  "#3fb8af",
  "#e377a8",
];

/** Iso box: front face plus right side face. */
function box(
  g: CanvasRenderingContext2D,
  cx: number,
  by: number,
  w: number,
  h: number,
  front: string,
  side: string,
  shadow = true
): Box {
  const L = cx - w / 2;
  const Rt = cx + w / 2;
  const dx = w * 0.42;
  const dy = w * 0.24;
  const top = by - h;
  if (shadow) {
    g.fillStyle = "rgba(40,50,30,.2)";
    g.beginPath();
    g.ellipse(cx + dx * 0.7, by - dy * 0.2, w * 0.78, w * 0.22, 0, 0, 7);
    g.fill();
  }
  poly(
    g,
    [
      [Rt, by],
      [Rt + dx, by - dy],
      [Rt + dx, top - dy],
      [Rt, top],
    ],
    side
  );
  poly(
    g,
    [
      [L, by],
      [Rt, by],
      [Rt, top],
      [L, top],
    ],
    front
  );
  return { cx, by, w, h, L, Rt, dx, dy, top };
}

function flatTop(g: CanvasRenderingContext2D, G: Box, c: string): void {
  poly(
    g,
    [
      [G.L, G.top],
      [G.Rt, G.top],
      [G.Rt + G.dx, G.top - G.dy],
      [G.L + G.dx, G.top - G.dy],
    ],
    c
  );
}

function gable(
  g: CanvasRenderingContext2D,
  G: Box,
  rh: number,
  roof: string,
  wall: string,
  edge: string
): void {
  const { L, Rt, top, dx, dy, cx } = G;
  poly(
    g,
    [
      [cx, top - rh],
      [cx + dx, top - rh - dy],
      [Rt + dx + 3, top - dy + 2],
      [Rt + 3, top + 2],
    ],
    roof
  );
  poly(
    g,
    [
      [L, top],
      [cx, top - rh],
      [Rt, top],
    ],
    wall
  );
  g.lineCap = "round";
  g.strokeStyle = edge;
  g.lineWidth = Math.max(1.5, G.w * 0.06);
  g.beginPath();
  g.moveTo(L - 3, top + 2);
  g.lineTo(cx, top - rh);
  g.lineTo(Rt + 3, top + 2);
  g.stroke();
}

interface WinOpts {
  ww?: number;
  wh?: number;
  gap?: number;
  pad?: number;
  on?: string;
  off?: string;
  c?: string;
  arch?: boolean;
}

function wins(p: Pen, G: Box, cols: number[], isLit: boolean, ph: number, o: WinOpts = {}): void {
  const g = p.g;
  const ww = o.ww || G.w * 0.15;
  const wh = o.wh || G.w * 0.17;
  const gap = o.gap || G.w * 0.3;
  const on0 = o.on || "#ffd36e";
  const off = o.off || "#7d8c93";
  const c = o.c || "255,190,90";
  const pad = o.pad || G.w * 0.12;
  const rows = Math.max(1, Math.floor((G.h - pad) / gap));
  for (let f = 0; f < rows; f++) {
    const wy = G.top + pad + f * gap;
    for (const k of cols) {
      const wx = G.L + G.w * k - ww / 2;
      const on = isLit && Math.sin(p.t * 1.7 + f * 2 + k * 9 + ph) > -0.85;
      g.fillStyle = on ? on0 : off;
      if (o.arch) {
        g.beginPath();
        g.roundRect(wx, wy, ww, wh, [ww / 2, ww / 2, 0, 0]);
        g.fill();
      } else g.fillRect(wx, wy, ww, wh);
      if (on) lit(p, wx, wy, ww, wh, c);
    }
    const sx = G.Rt + G.dx * 0.5;
    const sy = wy - G.dy * 0.5;
    const hw = ww * 0.45;
    poly(
      g,
      [
        [sx - hw, sy + wh * 0.2],
        [sx + hw, sy - wh * 0.15],
        [sx + hw, sy + wh * 0.85],
        [sx - hw, sy + wh * 1.2],
      ],
      isLit ? shade(on0, -20) : shade(off, -15)
    );
  }
}

function door(g: CanvasRenderingContext2D, G: Box, c: string, accent = ""): void {
  const dw = Math.max(3, G.w * 0.17);
  const dh = Math.min(G.h * 0.5, G.w * 0.26);
  g.fillStyle = accent || c;
  g.beginPath();
  g.roundRect(G.cx - dw / 2, G.by - dh, dw, dh, [dw / 2, dw / 2, 0, 0]);
  g.fill();
  if (!accent) return;
  const ay = G.by - dh - dw * 0.25;
  poly(
    g,
    [
      [G.cx - dw * 0.8, ay - dw * 0.45],
      [G.cx + dw * 0.8, ay - dw * 0.45],
      [G.cx + dw * 1.15, ay + dw * 0.2],
      [G.cx - dw * 1.15, ay + dw * 0.2],
    ],
    accent
  );
  g.fillStyle = "rgba(255,255,255,.75)";
  g.fillRect(G.cx - dw * 1.15, ay + dw * 0.2, dw * 2.3, Math.max(1, dw * 0.14));
}

function cyl(
  g: CanvasRenderingContext2D,
  x: number,
  by: number,
  r: number,
  h: number,
  c: string
): void {
  const ry = r * 0.45;
  g.fillStyle = "rgba(40,50,30,.2)";
  g.beginPath();
  g.ellipse(x + r * 0.4, by + 1, r * 1.3, ry, 0, 0, 7);
  g.fill();
  g.fillStyle = shade(c, -22);
  g.beginPath();
  g.ellipse(x, by, r, ry, 0, 0, Math.PI);
  g.fill();
  g.fillStyle = c;
  g.fillRect(x - r, by - h, r * 2, h);
  g.fillStyle = shade(c, -14);
  g.fillRect(x + r * 0.3, by - h, r * 0.7, h);
  g.fillStyle = shade(c, 18);
  g.beginPath();
  g.ellipse(x, by - h, r, ry, 0, 0, 7);
  g.fill();
}

function treeShadow(g: CanvasRenderingContext2D, o: Tree): void {
  g.fillStyle = "rgba(40,60,30,.2)";
  g.beginPath();
  g.ellipse(o.x + 3, o.y + 1, 7 * o.s, 3 * o.s, 0, 0, 7);
  g.fill();
}

function trunk(g: CanvasRenderingContext2D, o: Tree): void {
  g.fillStyle = "#7a5a3c";
  g.fillRect(o.x - 1.2 * o.s, o.y - 6 * o.s, 2.4 * o.s, 6 * o.s);
}

function roundTree(g: CanvasRenderingContext2D, o: Tree, c: string): void {
  const s = o.s;
  g.fillStyle = c;
  g.beginPath();
  g.arc(o.x, o.y - 13 * s, 8.5 * s, 0, 7);
  g.fill();
  g.fillStyle = shade(c, -18);
  g.beginPath();
  g.arc(o.x + 3 * s, o.y - 11 * s, 6 * s, 0, 7);
  g.fill();
  g.fillStyle = shade(c, 22);
  g.beginPath();
  g.arc(o.x - 3 * s, o.y - 16 * s, 3 * s, 0, 7);
  g.fill();
}

// ---------- the kits ----------

const FACTORY_WALLS = [
  ["#b9634b", "#904b3a"],
  ["#c9965a", "#a37642"],
  ["#8f9aa3", "#6f7a84"],
  ["#7d5a4a", "#5f4337"],
  ["#6f9a94", "#527a75"],
  ["#d9c7a6", "#b5a385"],
] as const;

const factory: StyleKit = {
  id: "factory",
  label: "factory town",
  grass: ["#a8b294", "#9da98a", "#b1b99e"],
  forest: "#9aa688",
  side: "#7a6756",
  field: "#b8b0a3",
  smoke: "150,146,140",
  dense: 1.6,
  moss: "#7fa865",
  treesPerForest: 3,
  cart: ["#9b6b45", "#c48b55"],
  mus: {
    root: 50,
    scale: [0, 2, 3, 5, 7, 9, 10],
    bpm: 78,
    wave: "triangle",
    bright: 1700,
    dens: 0.5,
  },
  building(p, cx, by, sc, isLit, ph, fl, look = 0) {
    const g = p.g;
    const [front, side] = of(FACTORY_WALLS, look, 1);
    const G = box(g, cx, by, 52 * sc * of(WIDTHS, look, 8), (22 + fl * 11) * sc, front, side);
    g.strokeStyle = "rgba(60,20,10,.13)";
    g.lineWidth = 1;
    for (let y = G.top + 4 * sc; y < by; y += 4 * sc) {
      g.beginPath();
      g.moveTo(G.L, y);
      g.lineTo(G.Rt, y);
      g.stroke();
    }
    flatTop(g, G, "#8d9298");
    const n = of([3, 2, 4], look, 2);
    const tw = G.w / n;
    const th = 10 * sc;
    for (let i = 0; i < n; i++) {
      const x0 = G.L + i * tw;
      poly(
        g,
        [
          [x0, G.top],
          [x0 + tw, G.top],
          [x0 + tw, G.top - th],
        ],
        "#a3a8ad"
      );
      const on = isLit && Math.sin(p.t + i + ph) > -0.5;
      poly(
        g,
        [
          [x0 + tw - 2.5 * sc, G.top],
          [x0 + tw, G.top],
          [x0 + tw, G.top - th],
          [x0 + tw - 2.5 * sc, G.top - th * 0.75],
        ],
        on ? "#ffd36e" : "#5d6870"
      );
      if (on) lit(p, x0 + tw - 3 * sc, G.top - th, 3 * sc, th);
    }
    wins(p, G, [0.2, 0.5, 0.8], isLit, ph, {
      ww: G.w * 0.2,
      wh: G.w * 0.13,
      gap: G.w * 0.24,
      pad: G.w * 0.18,
    });
    door(g, G, "#5b3a2c", of(ACCENTS, look, 9));
    const sx = G.Rt + G.dx * 0.62;
    const sy = by - G.dy * 0.6;
    const sh = (44 + fl * 6) * sc;
    const sw = 7 * sc;
    const band = of(["#efe6d8", "#f0c14b", "#7fb2dc", "#e9856b"], look, 3);
    const stack = (x: number, h: number) => {
      g.fillStyle = "#a5553f";
      g.fillRect(x, sy - h, sw, h);
      g.fillStyle = "#8a4434";
      g.fillRect(x + sw * 0.6, sy - h, sw * 0.4, h);
      g.fillStyle = band;
      g.fillRect(x, sy - h + 4 * sc, sw, 3 * sc);
      g.fillStyle = "#6f3a2d";
      g.fillRect(x - 1 * sc, sy - h - 2 * sc, sw + 2 * sc, 3 * sc);
    };
    if (pick(look, 4, 3) === 1) stack(sx - sw * 1.7, sh * 0.72);
    stack(sx, sh);
    return { G, em: [sx + sw / 2, sy - sh - 3 * sc], top: sy - sh };
  },
  decor(p, x, y) {
    cyl(p.g, x - 8, y, 7, 16, "#c3c7cb");
    cyl(p.g, x + 8, y + 3, 6, 12, "#b6bbc0");
  },
  tree(p, o) {
    treeShadow(p.g, o);
    trunk(p.g, o);
    roundTree(p.g, o, o.v < 0.5 ? "#6d8a5c" : "#5f7c52");
  },
  fieldDecor(p, x, y, rnd) {
    const g = p.g;
    g.fillStyle = "#8d867c";
    for (let k = 0; k < 22; k++) {
      g.fillRect(x + (rnd(50 + k) - 0.5) * HS * 1.5, y + (rnd(80 + k) - 0.5) * HS * 0.9, 2, 2);
    }
    g.fillStyle = "#4f4b47";
    g.beginPath();
    g.ellipse(x + 6, y + 2, 10, 5, 0, Math.PI, 0);
    g.fill();
  },
};

const NEON_WALLS = [
  ["#f3f6fa", "#c8d1de", "#e1e7ef"],
  ["#4a546a", "#343c4e", "#5a657c"],
  ["#e6dcf5", "#bfb2d8", "#d6cbe8"],
  ["#d5f0e8", "#a9cfc4", "#c3e2d9"],
  ["#f7e3d0", "#d6bda6", "#ead3bd"],
] as const;
const NEON_TRIMS = [
  ["#ff5fb3", "255,95,180"],
  ["#8dff6b", "141,255,107"],
  ["#ffb13d", "255,177,61"],
  ["#6aa8ff", "106,168,255"],
  ["#c77dff", "199,125,255"],
] as const;

const neon: StyleKit = {
  id: "neon",
  label: "neon future",
  grass: ["#c3d0de", "#b9c7d8", "#cbd6e3"],
  forest: "#b4c3d6",
  side: "#7d889c",
  field: "#cdd6e2",
  smoke: "110,235,240",
  spark: true,
  moss: "#7fa865",
  treesPerForest: 5,
  cart: ["#d9e2ee", "#71e6ee"],
  mus: {
    root: 53,
    scale: [0, 2, 4, 6, 7, 9, 11],
    bpm: 68,
    wave: "square",
    bright: 1400,
    dens: 0.45,
  },
  building(p, cx, by, sc, isLit, ph, fl, look = 0) {
    const g = p.g;
    const [front, side, roof] = of(NEON_WALLS, look, 1);
    const [trim, trimGlow] = of(NEON_TRIMS, look, 2);
    const panes = pick(look, 3, 3) === 1;
    const G = box(g, cx, by, 40 * sc * of(WIDTHS, look, 8), (30 + fl * 13) * sc, front, side);
    flatTop(g, G, roof);
    const rows = Math.max(1, Math.floor((G.h - 8 * sc) / (12 * sc)));
    for (let f = 0; f < rows; f++) {
      const y = G.top + 5 * sc + f * 12 * sc;
      const on = isLit && Math.sin(p.t * 1.3 + f + ph) > -0.8;
      g.fillStyle = on ? "#71e6ee" : "#7f8b9b";
      g.fillRect(G.L + 3 * sc, y, G.w - 6 * sc, 5 * sc);
      if (panes) {
        g.fillStyle = front;
        for (const k of [1 / 3, 2 / 3]) g.fillRect(G.L + G.w * k - sc, y, 2 * sc, 5 * sc);
      }
      poly(
        g,
        [
          [G.Rt + 2 * sc, y - 1],
          [G.Rt + G.dx - 2 * sc, y - G.dy + 1],
          [G.Rt + G.dx - 2 * sc, y - G.dy + 5 * sc],
          [G.Rt + 2 * sc, y + 5 * sc],
        ],
        on ? "#56c9d2" : "#6e7888"
      );
      if (on) lit(p, G.L + 3 * sc, y, G.w - 6 * sc, 5 * sc, "90,230,240", 26);
    }
    const nc = isLit ? trim : shade(trim, -70);
    g.lineCap = "round";
    const edge = (B: Box) => {
      line(g, B.L, B.top, B.Rt, B.top, nc, 2.2 * sc);
      line(g, B.Rt, B.top, B.Rt + B.dx, B.top - B.dy, nc, 2.2 * sc);
    };
    edge(G);
    if (isLit) lit(p, G.L, G.top - 1, G.w, 2, trimGlow, 18);
    // Roof: a dome with a beacon, a bare mast, or a set-back upper tier.
    const crown = pick(look, 4, 3);
    let R = G;
    if (crown === 2) {
      const w2 = G.w * 0.62;
      R = box(
        g,
        G.cx + (G.dx - w2 * 0.42) / 2,
        G.top - (G.dy - w2 * 0.24) / 2,
        w2,
        13 * sc,
        front,
        side,
        false
      );
      flatTop(g, R, roof);
      edge(R);
    }
    const dx = R.cx + R.dx * 0.5;
    const dyy = R.top - R.dy * 0.5;
    let ay = dyy;
    if (crown !== 1) {
      g.fillStyle = shade(front, -8);
      g.beginPath();
      g.ellipse(dx, dyy, R.w * 0.3, R.w * 0.22, 0, Math.PI, 0);
      g.fill();
      g.fillStyle = "rgba(255,255,255,.8)";
      g.beginPath();
      g.ellipse(dx - R.w * 0.1, dyy - R.w * 0.12, R.w * 0.07, R.w * 0.04, -0.4, 0, 7);
      g.fill();
      ay = dyy - R.w * 0.22;
    }
    const mast = (crown === 1 ? 26 : 14) * sc;
    line(g, dx, ay, dx, ay - mast, "#9aa6b6", 1.5 * sc);
    if (crown === 1) {
      line(g, dx - 4 * sc, ay - mast * 0.45, dx + 4 * sc, ay - mast * 0.45, "#9aa6b6", 1.3 * sc);
      line(g, dx - 2.5 * sc, ay - mast * 0.7, dx + 2.5 * sc, ay - mast * 0.7, "#9aa6b6", 1.3 * sc);
    }
    const bl = Math.sin(p.t * 3 + ph) > 0.3;
    g.fillStyle = bl ? "#ff4d5e" : "#9a5560";
    g.beginPath();
    g.arc(dx, ay - mast, 2 * sc, 0, 7);
    g.fill();
    if (bl) lit(p, dx - 2, ay - mast - 2 * sc, 4, 4, "255,77,94", 14);
    g.fillStyle = isLit ? "#9ff3f7" : "#8c97a6";
    g.fillRect(G.cx - G.w * 0.1, by - G.h * 0.32, G.w * 0.2, G.h * 0.32);
    return { G, em: [dx, ay - mast], top: ay - mast };
  },
  decor(p, x, y) {
    const g = p.g;
    g.fillStyle = "rgba(40,50,60,.18)";
    g.beginPath();
    g.ellipse(x + 3, y + 1, 13, 4, 0, 0, 7);
    g.fill();
    g.fillStyle = "#eef2f8";
    g.beginPath();
    g.ellipse(x, y, 11, 9, 0, Math.PI, 0);
    g.fill();
    g.fillStyle = "#7fe3ea";
    g.fillRect(x - 6, y - 3, 12, 2);
  },
  tree(p, o) {
    const g = p.g;
    const s = o.s;
    treeShadow(g, o);
    trunk(g, o);
    line(g, o.x, o.y, o.x, o.y - 10 * s, "#8a93a3", 1.6 * s);
    g.fillStyle = o.v < 0.5 ? "#7fcfc3" : "#b9a3e0";
    g.beginPath();
    g.arc(o.x, o.y - 15 * s, 6.5 * s, 0, 7);
    g.fill();
    g.fillStyle = "rgba(255,255,255,.55)";
    g.beginPath();
    g.arc(o.x - 2 * s, o.y - 17 * s, 2 * s, 0, 7);
    g.fill();
  },
  fieldDecor(p, x, y) {
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 2; j++) {
        const px = x - 20 + i * 14 + j * 4;
        const py = y - 6 + j * 9;
        poly(
          p.g,
          [
            [px, py],
            [px + 11, py],
            [px + 14, py - 5],
            [px + 3, py - 5],
          ],
          "#3d5b8c"
        );
        line(p.g, px + 5.5, py, px + 8.5, py - 5, "#87a8d8", 0.8);
      }
    }
  },
};

const TUDOR_WALLS = [
  ["#f6efe0", "#d6cab4"],
  ["#f3d9c9", "#d3b5a3"],
  ["#dfe8ee", "#b9c6cf"],
  ["#f4e3a6", "#d3c083"],
  ["#e3ecd3", "#bfcaae"],
] as const;
const TUDOR_ROOFS = [
  ["#b08a57", "#8a6a40"],
  ["#6f7f8f", "#52606e"],
  ["#b5563f", "#8c3f2d"],
  ["#5d7a52", "#45603c"],
] as const;

const tudor: StyleKit = {
  id: "tudor",
  label: "Tudor village",
  grass: ["#a7cc82", "#9cc47a", "#b0d28a"],
  forest: "#8fbb70",
  side: "#9c7a52",
  field: "#e8c76a",
  smoke: "236,234,228",
  moss: "#7fa865",
  treesPerForest: 5,
  cart: ["#9b6b45", "#c48b55"],
  mus: { root: 55, scale: [0, 2, 4, 7, 9], bpm: 86, wave: "triangle", bright: 2300, dens: 0.55 },
  building(p, cx, by, sc, isLit, ph, fl, look = 0) {
    const g = p.g;
    const [front, side] = of(TUDOR_WALLS, look, 1);
    const [roof, roofEdge] = of(TUDOR_ROOFS, look, 2);
    const rh = of([22, 29, 17], look, 3) * sc;
    const brace = pick(look, 4, 3);
    const G = box(g, cx, by, 46 * sc * of(WIDTHS, look, 8), (18 + fl * 13) * sc, front, side);
    const tb = of(["#5c4232", "#3a2c24", "#7d4b2f"], look, 5);
    const lw = 2.2 * sc;
    line(g, G.L, G.top, G.Rt, G.top, tb, lw);
    line(g, G.L, by, G.Rt, by, tb, lw);
    line(g, G.L, G.top, G.L, by, tb, lw);
    line(g, G.Rt, G.top, G.Rt, by, tb, lw);
    const fh = G.h / fl;
    for (let f = 1; f < fl; f++) line(g, G.L, G.top + f * fh, G.Rt, G.top + f * fh, tb, lw);
    for (const k of [0.33, 0.67]) line(g, G.L + G.w * k, G.top, G.L + G.w * k, by, tb, lw * 0.8);
    if (brace !== 2) {
      line(g, G.L, by, G.L + G.w * 0.33, by - fh, tb, lw * 0.7);
      line(g, G.Rt, by, G.Rt - G.w * 0.33, by - fh, tb, lw * 0.7);
    }
    if (brace === 1 && fl > 1) {
      line(g, G.L + G.w * 0.33, G.top, G.L + G.w * 0.67, G.top + fh, tb, lw * 0.7);
      line(g, G.L + G.w * 0.67, G.top, G.L + G.w * 0.33, G.top + fh, tb, lw * 0.7);
    }
    line(
      g,
      G.Rt + G.dx * 0.5,
      G.top - G.dy * 0.5,
      G.Rt + G.dx * 0.5,
      by - G.dy * 0.5,
      tb,
      lw * 0.8
    );
    line(g, G.Rt + G.dx, G.top - G.dy, G.Rt + G.dx, by - G.dy, tb, lw * 0.8);
    wins(p, G, [0.165, 0.835], isLit, ph, {
      ww: G.w * 0.13,
      wh: G.w * 0.15,
      gap: fh,
      pad: fh * 0.3,
    });
    door(g, G, "#6b4a35", of(ACCENTS, look, 9));
    gable(g, G, rh, roof, front, roofEdge);
    const chx = G.cx + G.dx * 0.6 + 6 * sc;
    const chy = G.top - rh * 0.73 - G.dy * 0.5;
    g.fillStyle = "#a3978a";
    g.fillRect(chx - 3.5 * sc, chy - 6 * sc, 7 * sc, 16 * sc);
    g.fillStyle = "#857a6e";
    g.fillRect(chx - 4.5 * sc, chy - 8 * sc, 9 * sc, 3 * sc);
    return { G, em: [chx, chy - 9 * sc], top: G.top - rh };
  },
  decor(p, x, y) {
    tudor.building(p, x, y, 0.42, false, 0, 1);
  },
  tree(p, o) {
    const g = p.g;
    const s = o.s;
    treeShadow(g, o);
    trunk(g, o);
    const c = ["#6f9e5c", "#82b06a", "#5d8c4f"][Math.floor(o.v * 3)] ?? "#6f9e5c";
    if (o.v > 0.7) {
      poly(
        g,
        [
          [o.x, o.y - 26 * s],
          [o.x - 8 * s, o.y - 5 * s],
          [o.x + 8 * s, o.y - 5 * s],
        ],
        c
      );
      return;
    }
    roundTree(g, o, c);
  },
  fieldDecor(p, x, y) {
    const c = shade(tudor.field, -28);
    for (let k = -6; k <= 6; k++)
      line(p.g, x - HS + k * 7, y - HS, x + HS + k * 7, y + HS * 0.6, c, 2.2);
  },
};

const DESERT_WALLS = [
  ["#dca677", "#b9865b"],
  ["#eadcc6", "#c9b79b"],
  ["#c9785a", "#a55e44"],
  ["#e3b7a0", "#c29480"],
  ["#d9bf6f", "#b89e53"],
] as const;

const desert: StyleKit = {
  id: "desert",
  label: "desert oasis",
  grass: ["#e7cf9b", "#dfc48c", "#ebd6a8"],
  forest: "#dcc48e",
  side: "#b88a58",
  field: "#eed6a3",
  smoke: "220,190,150",
  moss: "#d9c08a",
  treesPerForest: 3,
  cart: ["#9b6b45", "#c48b55"],
  mus: {
    root: 52,
    scale: [0, 1, 4, 5, 7, 8, 10],
    bpm: 70,
    wave: "triangle",
    bright: 2000,
    dens: 0.45,
  },
  building(p, cx, by, sc, isLit, ph, fl, look = 0) {
    const g = p.g;
    const [front, side] = of(DESERT_WALLS, look, 1);
    const G = box(g, cx, by, 46 * sc * of(WIDTHS, look, 8), (16 + fl * 11) * sc, front, side);
    flatTop(g, G, shade(front, 12));
    g.fillStyle = front;
    for (let i = 0; i < 4; i++) {
      g.beginPath();
      g.arc(G.L + G.w * (0.12 + i * 0.25), G.top, 3.2 * sc, Math.PI, 0);
      g.fill();
    }
    g.fillStyle = "#7a5233";
    for (let i = 0; i < 4; i++) {
      g.fillRect(G.L + G.w * (0.12 + i * 0.25) - 1.2 * sc, G.top + 3 * sc, 2.4 * sc, 3.5 * sc);
    }
    wins(p, G, [0.25, 0.75], isLit, ph, {
      ww: G.w * 0.13,
      wh: G.w * 0.17,
      gap: G.w * 0.24,
      pad: G.w * 0.22,
      arch: true,
      off: "#7a5a44",
    });
    door(g, G, "#7a5233", of(ACCENTS, look, 9));
    const tx = G.cx + G.dx * 0.45 + of([-6, -15, 9], look, 2) * sc * (G.w / (46 * sc));
    const tby = G.top - G.dy * 0.45;
    const th = of([20, 28, 14], look, 3) * sc;
    const T2 = box(g, tx, tby, 11 * sc, th, shade(front, 5), shade(side, 5), false);
    flatTop(g, T2, shade(front, 18));
    g.fillStyle = "#6d4a30";
    for (let i = 0; i < 3; i++) {
      g.fillRect(T2.L + 2 * sc, T2.top + 3 * sc + i * 4 * sc, T2.w - 4 * sc, 1.6 * sc);
    }
    const dome = of(["", "#3fb8af", "#3f88c5", "#f4efe6"], look, 4);
    let top = T2.top;
    if (dome) {
      const r = T2.w * 0.62;
      g.fillStyle = dome;
      g.beginPath();
      g.ellipse(T2.cx + T2.dx * 0.5, T2.top - T2.dy * 0.5 + sc, r, r * 1.05, 0, Math.PI, 0);
      g.fill();
      top -= r;
    }
    return { G, em: [tx + 3 * sc, top - T2.dy * 0.5], top };
  },
  decor(p, x, y) {
    desert.building(p, x, y, 0.42, false, 0, 1);
  },
  tree(p, o) {
    const g = p.g;
    const s = o.s;
    treeShadow(g, o);
    if (o.v < 0.5) {
      g.fillStyle = "#6fa35a";
      g.beginPath();
      g.roundRect(o.x - 2.5 * s, o.y - 20 * s, 5 * s, 20 * s, 2.5 * s);
      g.fill();
      g.beginPath();
      g.roundRect(o.x - 8 * s, o.y - 14 * s, 4 * s, 8 * s, 2 * s);
      g.fill();
      g.fillRect(o.x - 6 * s, o.y - 8 * s, 4 * s, 2.5 * s);
      g.beginPath();
      g.roundRect(o.x + 4 * s, o.y - 17 * s, 4 * s, 8 * s, 2 * s);
      g.fill();
      g.fillRect(o.x + 2 * s, o.y - 11 * s, 4 * s, 2.5 * s);
      return;
    }
    g.strokeStyle = "#9a7650";
    g.lineWidth = 2.5 * s;
    g.beginPath();
    g.moveTo(o.x, o.y);
    g.quadraticCurveTo(o.x + 4 * s, o.y - 14 * s, o.x + 2 * s, o.y - 26 * s);
    g.stroke();
    g.strokeStyle = "#5e9a4e";
    g.lineWidth = 2.4 * s;
    for (let k = 0; k < 5; k++) {
      const a = -Math.PI / 2 + (k - 2) * 0.75;
      g.beginPath();
      g.moveTo(o.x + 2 * s, o.y - 26 * s);
      g.quadraticCurveTo(
        o.x + 2 * s + Math.cos(a) * 8 * s,
        o.y - 30 * s + Math.sin(a) * 4 * s,
        o.x + 2 * s + Math.cos(a) * 13 * s,
        o.y - 24 * s + Math.sin(a) * 2 * s
      );
      g.stroke();
    }
  },
  fieldDecor(p, x, y) {
    const g = p.g;
    g.strokeStyle = "#f6e6c2";
    g.lineWidth = 2;
    for (let k = -2; k <= 2; k++) {
      g.beginPath();
      g.moveTo(x - HS, y + k * 7);
      g.bezierCurveTo(x - 10, y + k * 7 - 6, x + 10, y + k * 7 + 6, x + HS, y + k * 7);
      g.stroke();
    }
  },
};

const ALPINE_WALLS = [
  ["#9b6541", "#7a4c30"],
  ["#6e4a34", "#553826"],
  ["#b8824f", "#93653a"],
  ["#8c3f33", "#6c2f26"],
  ["#5f6f7a", "#48555e"],
] as const;

const alpine: StyleKit = {
  id: "alpine",
  label: "alpine lodge",
  grass: ["#eef3f5", "#e4ebef", "#f4f7f8"],
  forest: "#e2e9ed",
  side: "#8f9ba3",
  field: "#c4dde8",
  smoke: "240,242,245",
  snow: true,
  moss: "#f4f7f9",
  treesPerForest: 5,
  cart: ["#9b6b45", "#c48b55"],
  mus: { root: 60, scale: [0, 2, 4, 7, 9], bpm: 56, wave: "sine", bright: 3200, dens: 0.3 },
  building(p, cx, by, sc, isLit, ph, fl, look = 0) {
    const g = p.g;
    const [front, side] = of(ALPINE_WALLS, look, 1);
    const rh = of([28, 35, 22], look, 2) * sc;
    const accent = of(ACCENTS, look, 9);
    const G = box(g, cx, by, 42 * sc * of(WIDTHS, look, 8), (14 + fl * 12) * sc, front, side);
    g.strokeStyle = "rgba(50,25,10,.3)";
    g.lineWidth = 1;
    for (let y = G.top + 3.5 * sc; y < by; y += 3.5 * sc) {
      g.beginPath();
      g.moveTo(G.L, y);
      g.lineTo(G.Rt, y);
      g.stroke();
      g.beginPath();
      g.moveTo(G.Rt, y);
      g.lineTo(G.Rt + G.dx, y - G.dy);
      g.stroke();
    }
    wins(p, G, [0.25, 0.75], isLit, ph, {
      ww: G.w * 0.17,
      wh: G.w * 0.17,
      gap: G.w * 0.3,
      pad: G.w * 0.14,
    });
    door(g, G, "#4e2f1d", accent);
    if (pick(look, 3, 2) === 1 && fl > 1) {
      // Balcony with flower boxes.
      const y = by - G.h * 0.46;
      g.fillStyle = shade(side, -18);
      g.fillRect(G.L - 2 * sc, y, G.w + 4 * sc, 2.6 * sc);
      g.fillStyle = accent || "#d9534f";
      for (let i = 0; i < 5; i++) {
        g.beginPath();
        g.arc(G.L + G.w * (0.1 + i * 0.2), y - 0.6 * sc, 1.9 * sc, 0, 7);
        g.fill();
      }
    }
    gable(g, G, rh, "#f4f7f9", front, "#cfd8de");
    line(g, G.L - 1, G.top + 1, G.cx, G.top - rh + 2, shade(side, -12), 1.2 * sc);
    const chx = G.cx + G.dx * 0.55 + 5 * sc;
    const chy = G.top - rh * 0.71 - G.dy * 0.5;
    g.fillStyle = "#8c8680";
    g.fillRect(chx - 3.5 * sc, chy - 6 * sc, 7 * sc, 14 * sc);
    g.fillStyle = "#f4f7f9";
    g.fillRect(chx - 4.5 * sc, chy - 8 * sc, 9 * sc, 3 * sc);
    return { G, em: [chx, chy - 9 * sc], top: G.top - rh };
  },
  decor(p, x, y) {
    alpine.building(p, x, y, 0.42, false, 0, 1);
  },
  tree(p, o) {
    const g = p.g;
    const s = o.s;
    treeShadow(g, o);
    trunk(g, o);
    poly(
      g,
      [
        [o.x, o.y - 28 * s],
        [o.x - 9 * s, o.y - 5 * s],
        [o.x + 9 * s, o.y - 5 * s],
      ],
      "#3f6e57"
    );
    poly(
      g,
      [
        [o.x, o.y - 28 * s],
        [o.x + 9 * s, o.y - 5 * s],
        [o.x + 2 * s, o.y - 5 * s],
      ],
      "#335c48"
    );
    poly(
      g,
      [
        [o.x, o.y - 28 * s],
        [o.x - 4 * s, o.y - 18 * s],
        [o.x + 4 * s, o.y - 18 * s],
      ],
      "#f6f9fa"
    );
    poly(
      g,
      [
        [o.x - 6 * s, o.y - 11 * s],
        [o.x + 6 * s, o.y - 11 * s],
        [o.x + 7.5 * s, o.y - 8 * s],
        [o.x - 7.5 * s, o.y - 8 * s],
      ],
      "rgba(246,249,250,.85)"
    );
  },
  fieldDecor(p, x, y) {
    for (let k = -1; k <= 1; k++) {
      line(
        p.g,
        x - 14 + k * 9,
        y + 4 + k * 3,
        x + 4 + k * 9,
        y - 2 + k * 3,
        "rgba(255,255,255,.8)",
        1.5
      );
    }
  },
};

export const STYLES: Record<StyleId, StyleKit> = { factory, neon, tudor, desert, alpine };

export function isStyleId(value: unknown): value is StyleId {
  return typeof value === "string" && (STYLE_IDS as readonly string[]).includes(value);
}

/** Stable style for a repo with no explicit override: same name, same style, every time. */
export function styleForRepo(repoName: string): StyleId {
  let h = 2166136261;
  for (let i = 0; i < repoName.length; i++) {
    h ^= repoName.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return STYLE_IDS[(h >>> 0) % STYLE_IDS.length] ?? "factory";
}
