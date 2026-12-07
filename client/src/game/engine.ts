/**
 * @file engine.ts
 * @description Game mode canvas engine: camera, input (drag, wheel, pinch,
 * keys), the render loop and hit-testing. Framework-free. It is handed a
 * GameWorldState and draws it; it never fetches or decides anything about
 * sessions itself.
 * @author Alex Krause
 */

import type { GameDistrict, GameSession, GameStateName, GameWorldState } from "./mapState";
import { needsYou } from "./mapState";
import {
  HS,
  K,
  STYLES,
  lerp,
  line,
  poly,
  shade,
  type Built,
  type Light,
  type Pen,
  type StyleId,
  type StyleKit,
} from "./styles";
import {
  GHOST_OFFSET,
  HEX_CORNERS,
  SIGN_OFFSET,
  buildWorld,
  hash,
  offsetSpot,
  sessionSpot,
  worldKey,
  type PlacedDistrict,
  type Tile,
  type World,
} from "./world";

export const STATE_COLOR: Record<GameStateName, string> = {
  wait: "#e27a4a",
  perm: "#e9b949",
  error: "#c8493f",
  done: "#7fae6e",
  work: "#6f8fb8",
  stale: "#b9ab95",
  hidden: "#b9ab95",
};
const NEED_GLOW: Partial<Record<GameStateName, string>> = {
  wait: "255,130,70",
  perm: "255,205,80",
  error: "235,80,70",
};
const NEED_SMOKE: Partial<Record<GameStateName, string>> = {
  wait: "240,140,90",
  perm: "240,200,90",
  error: "80,70,70",
};
const NEED_MARK: Partial<Record<GameStateName, string>> = { wait: "?", perm: "!", error: "×" };

/** Tile thickness in world pixels. */
const T = 10;
const MIN_ZOOM = 0.18;
const MAX_ZOOM = 2.4;
const FLY_ZOOM = 0.85;
const TERRAIN_MAX_PX = 4096;
const SPRITE_SCALE = 2;
/** Town names appear only once the camera is this close, fading in up to +0.1. */
const TOWN_LABEL_ZOOM = 0.45;
/** Zoom at which the camera counts as inside a town (music follows it). */
const TOWN_ENTER_ZOOM = 0.75;
const TOWN_EXIT_ZOOM = 0.62;
/** Main buildings grow a little wider as well as taller with their floors. */
const mainScale = (floors: number): number => 0.86 + floors * 0.06;

export type SkyMode = 0 | 1 | 2; // cycling, day, night

export interface EngineCallbacks {
  /** A building was reached or tapped (id), or the map was tapped (null). */
  onSelect(id: string | null): void;
  /** The camera closed in on a district, or (null) pulled back to the overview. */
  onDistrict(district: GameDistrict | null): void;
  /** The "+N more" signpost of a district was tapped. */
  onOverflow(districtKey: string): void;
}

interface Drawn {
  s: GameSession;
  kit: StyleKit;
  x: number;
  y: number;
  sheds: { x: number; y: number }[];
  /** World-space hit box, set when drawn. */
  wb: [number, number, number, number] | null;
  /** World-space marker anchor, set when drawn. */
  mk: [number, number] | null;
  /** World-space top-right corner for the "+N helpers" tag. */
  tag: [number, number] | null;
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  life: number;
  max: number;
  col: string;
  spark: boolean;
}

interface Sprite {
  canvas: HTMLCanvasElement;
  ox: number;
  oy: number;
  built: Built;
}

interface Signpost {
  key: string;
  count: number;
  x: number;
  y: number;
  box: [number, number, number, number];
}

const shift = (b: Built, x: number, y: number): Built => ({
  G: {
    ...b.G,
    cx: b.G.cx + x,
    by: b.G.by + y,
    L: b.G.L + x,
    Rt: b.G.Rt + x,
    top: b.G.top + y,
  },
  em: [b.em[0] + x, b.em[1] + y],
  top: b.top + y,
});

export class GameEngine {
  private g: CanvasRenderingContext2D;
  private W = 0;
  private H = 0;
  private DPR = 1;
  private t = 0;
  private last = 0;
  private raf = 0;
  private running = false;

  private world: World | null = null;
  private state: GameWorldState | null = null;
  private drawn: Drawn[] = [];
  private byId = new Map<string, Drawn>();
  private signs: Signpost[] = [];
  private ghost: { s: GameSession; kit: StyleKit; x: number; y: number } | null = null;
  private currentDistrict: string | null | undefined = undefined;
  /** How much each district matters right now: 3 needs you, 2 busy, 1 done, 0 quiet. */
  private rank = new Map<string, number>();
  private fitted = false;

  private cam = { x: 0, y: 0, s: 1, tx: null as number | null, ty: 0, ts: null as number | null };
  private pendingOpen: string | null = null;
  private keys: Record<string, boolean> = {};
  private pointers = new Map<number, { x: number; y: number }>();
  private downAt: { moved: number } | null = null;
  private pinch: { d: number; s: number } | null = null;

  private smoke: Particle[] = [];
  private lights: Light[] = [];
  private flakes = [...Array(70)].map((_, i) => ({
    x: hash(i, 3) * 460 - 230,
    y: hash(i, 5) * 260 - 130,
    s: 0.6 + hash(i, 7),
  }));
  private terrain: { canvas: HTMLCanvasElement; scale: number; x: number; y: number } | null = null;
  private sprites = new Map<string, Sprite>();
  private grain: CanvasPattern | null = null;

  skyMode: SkyMode = 0;
  reducedMotion = false;
  /** Smoothed frames per second, for diagnostics and tests. */
  fps = 0;
  frames = 0;

  private cleanup: (() => void)[] = [];

  constructor(
    private canvas: HTMLCanvasElement,
    private cb: EngineCallbacks
  ) {
    const g = canvas.getContext("2d");
    if (!g) throw new Error("2D canvas is not available");
    this.g = g;
    this.resize();
    this.bindInput();
  }

  // ---------- public ----------

  setState(state: GameWorldState): void {
    this.state = state;
    const input = state.districts.map((d) => ({
      key: d.key,
      slot: d.slot,
      style: d.style,
      usedSlots: state.sessions
        .filter((s) => s.district === d.key && s.slot !== null)
        .map((s) => s.slot as number),
    }));
    const key = worldKey(input);
    if (!this.world || this.world.key !== key) {
      this.world = buildWorld(input);
      this.terrain = null;
      if (!this.fitted && this.world.tiles.length) this.fit();
    }
    const world = this.world;
    const previous = this.byId;
    this.byId = new Map();
    this.drawn = [];
    for (const s of state.sessions) {
      const place = world.districts.get(s.district);
      if (!place || s.slot === null) continue;
      const spot = sessionSpot(place.c, s.slot);
      const old = previous.get(s.id);
      const d: Drawn = {
        s,
        kit: STYLES[place.style],
        x: spot.x,
        y: spot.y,
        sheds: spot.sheds,
        wb: old?.wb ?? null,
        mk: old?.mk ?? null,
        tag: old?.tag ?? null,
      };
      this.drawn.push(d);
      this.byId.set(s.id, d);
    }
    this.rank = new Map();
    for (const s of state.sessions) {
      const r = needsYou(s.state) ? 3 : s.state === "work" ? 2 : s.state === "done" ? 1 : 0;
      if (r > (this.rank.get(s.district) ?? 0)) this.rank.set(s.district, r);
    }
    this.signs = [];
    for (const d of state.districts) {
      const place = world.districts.get(d.key);
      if (!place || !d.overflow.length) continue;
      const p = offsetSpot(place.c, SIGN_OFFSET);
      this.signs.push({
        key: d.key,
        count: d.overflow.length,
        x: p.x,
        y: p.y,
        box: [p.x - 20, p.y - 44, p.x + 20, p.y + 8],
      });
    }
    if (this.ghost && !state.hidden.some((s) => s.id === this.ghost?.s.id)) this.ghost = null;
  }

  /** Show a translucent building for a hidden session (or clear it with null). */
  setGhost(session: GameSession | null): boolean {
    this.ghost = null;
    if (!session || !this.world) return false;
    const place = this.world.districts.get(session.district);
    if (!place) return false;
    const p = offsetSpot(place.c, GHOST_OFFSET);
    this.ghost = { s: session, kit: STYLES[place.style], x: p.x, y: p.y };
    return true;
  }

  /** Fly to a session's building. Returns false when it has none on the map. */
  flyTo(id: string, open: boolean): boolean {
    const d = this.byId.get(id);
    const target = d ?? (this.ghost?.s.id === id ? this.ghost : null);
    if (!target) return false;
    this.glide(target.x, target.y - 20, open ? id : null);
    return true;
  }

  flyToDistrict(key: string): boolean {
    const place = this.world?.districts.get(key);
    if (!place) return false;
    this.glide(place.px, place.py, null);
    return true;
  }

  hasBuilding(id: string): boolean {
    return this.byId.has(id);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.last = 0;
    this.raf = requestAnimationFrame(this.frame);
  }

  destroy(): void {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.cleanup.forEach((fn) => fn());
    this.cleanup = [];
  }

  /** Screen position of a session's building, for tests and tooling. */
  screenPointOf(id: string): [number, number] | null {
    const d = this.byId.get(id);
    if (!d?.wb) return null;
    const [a, b] = this.toScreen((d.wb[0] + d.wb[2]) / 2, (d.wb[1] + d.wb[3]) / 2);
    return [a, b];
  }

  // ---------- camera and input ----------

  private glide(x: number, y: number, open: string | null): void {
    if (this.reducedMotion) {
      this.cam.x = x;
      this.cam.y = y;
      if (open) this.cam.s = Math.max(this.cam.s, FLY_ZOOM);
      this.cam.tx = null;
      if (open) this.cb.onSelect(open);
      return;
    }
    this.cam.tx = x;
    this.cam.ty = y;
    // Flying to a building from the overview should arrive close enough to read it.
    this.cam.ts = open ? Math.max(this.cam.s, FLY_ZOOM) : null;
    this.pendingOpen = open;
  }

  private fit(): void {
    const w = this.world;
    if (!w || !this.W) return;
    this.cam.x = (w.minX + w.maxX) / 2;
    this.cam.y = (w.minY + w.maxY) / 2;
    const fitW = this.W / (w.maxX - w.minX + 360);
    const fitH = this.H / (w.maxY - w.minY + 300);
    this.cam.s = Math.max(MIN_ZOOM, Math.min(1.25, Math.min(fitW, fitH)));
    this.fitted = true;
  }

  private resize = (): void => {
    this.DPR = Math.min(2, window.devicePixelRatio || 1);
    this.W = this.canvas.clientWidth || window.innerWidth;
    this.H = this.canvas.clientHeight || window.innerHeight;
    this.canvas.width = Math.round(this.W * this.DPR);
    this.canvas.height = Math.round(this.H * this.DPR);
    if (!this.fitted && this.world?.tiles.length) this.fit();
  };

  private toScreen(x: number, y: number): [number, number] {
    return [(x - this.cam.x) * this.cam.s + this.W / 2, (y - this.cam.y) * this.cam.s + this.H / 2];
  }

  private zoom(next: number): void {
    this.cam.ts = null;
    this.cam.s = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next));
  }

  private bindInput(): void {
    const cv = this.canvas;
    const on = <E extends Event>(
      target: EventTarget,
      type: string,
      handler: (e: E) => void,
      options?: AddEventListenerOptions
    ) => {
      target.addEventListener(type, handler as EventListener, options);
      this.cleanup.push(() => target.removeEventListener(type, handler as EventListener, options));
    };
    on(window, "resize", this.resize);
    on<KeyboardEvent>(window, "keydown", (e) => {
      const target = e.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      this.keys[e.key.toLowerCase()] = true;
    });
    on<KeyboardEvent>(window, "keyup", (e) => {
      this.keys[e.key.toLowerCase()] = false;
    });
    on(window, "blur", () => {
      this.keys = {};
    });
    on<PointerEvent>(cv, "pointerdown", (e) => {
      cv.setPointerCapture?.(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.pointers.size === 1) this.downAt = { moved: 0 };
      else {
        const [a, b] = [...this.pointers.values()];
        if (a && b) this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), s: this.cam.s };
        this.downAt = null;
      }
    });
    on<PointerEvent>(cv, "pointermove", (e) => {
      const p = this.pointers.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      p.x = e.clientX;
      p.y = e.clientY;
      if (this.pointers.size === 2 && this.pinch) {
        const [a, b] = [...this.pointers.values()];
        if (a && b) this.zoom((this.pinch.s * Math.hypot(a.x - b.x, a.y - b.y)) / this.pinch.d);
      } else if (this.pointers.size === 1) {
        this.cam.x -= dx / this.cam.s;
        this.cam.y -= dy / this.cam.s;
        this.cam.tx = null;
        if (this.downAt) this.downAt.moved += Math.abs(dx) + Math.abs(dy);
      }
    });
    const up = (e: PointerEvent) => {
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.pinch = null;
      if (this.downAt && this.downAt.moved < 10 && e.type === "pointerup") {
        const rect = cv.getBoundingClientRect();
        this.tap(e.clientX - rect.left, e.clientY - rect.top);
      }
      this.downAt = null;
    };
    on<PointerEvent>(cv, "pointerup", up);
    on<PointerEvent>(cv, "pointercancel", up);
    on<WheelEvent>(
      cv,
      "wheel",
      (e) => {
        e.preventDefault();
        this.zoom(this.cam.s * Math.exp(-e.deltaY * 0.0015));
      },
      { passive: false }
    );
  }

  private inBox(sx: number, sy: number, box: [number, number, number, number]): boolean {
    const [a, b] = this.toScreen(box[0], box[1]);
    const [c, d] = this.toScreen(box[2], box[3]);
    return sx > a && sx < c && sy > b && sy < d;
  }

  private tap(sx: number, sy: number): void {
    // Later-drawn buildings sit in front, so test them first.
    const hit = [...this.drawn]
      .sort((a, b) => b.y - a.y)
      .find((d) => d.wb && this.inBox(sx, sy, d.wb));
    if (hit) {
      this.flyTo(hit.s.id, true);
      return;
    }
    const sign = this.signs.find((s) => this.inBox(sx, sy, s.box));
    if (sign) {
      this.cb.onOverflow(sign.key);
      return;
    }
    this.cb.onSelect(null);
  }

  // ---------- drawing helpers ----------

  private tile(pen: Pen, tl: Tile): void {
    const g = pen.g;
    const kit = STYLES[tl.d.style];
    const { x, y } = tl;
    const path = (yy: number, sc = 1) => {
      g.beginPath();
      HEX_CORNERS.forEach(([a, b], i) =>
        i ? g.lineTo(x + a * sc, yy + b * sc) : g.moveTo(x + a * sc, yy + b * sc)
      );
      g.closePath();
    };
    path(y + T);
    g.fillStyle = kit.side;
    g.fill();
    path(y);
    const base =
      tl.type === "field"
        ? kit.field
        : tl.type === "forest"
          ? kit.forest
          : tl.type === "base"
            ? shade(kit.grass[0], -12)
            : (kit.grass[Math.floor(tl.v * 3)] ?? kit.grass[0]);
    g.fillStyle = base.startsWith("#") ? shade(base, Math.round((tl.v - 0.5) * 12)) : base;
    g.fill();
    if (tl.type === "field") {
      g.save();
      path(y, 0.88);
      g.clip();
      kit.fieldDecor(pen, x, y, (salt) => hash(tl.q, tl.r, salt));
      g.restore();
    }
    if (tl.type === "base") {
      g.fillStyle = "rgba(110,90,60,.14)";
      path(y, 0.6);
      g.fill();
    }
    g.strokeStyle = "rgba(255,255,255,.2)";
    g.lineWidth = 1;
    path(y);
    g.stroke();
  }

  private rails(g: CanvasRenderingContext2D, d: Drawn): void {
    for (const p of d.sheds) {
      for (const o of [-2.5, 2.5]) line(g, d.x, d.y + o, p.x, p.y + o, "#8a6c4d", 1.6);
      for (let j = 1; j < 8; j++) {
        const mx = lerp(d.x, p.x, j / 8);
        const my = lerp(d.y, p.y, j / 8);
        line(g, mx - 1.5, my - 3.5, mx + 1.5, my + 3.5, "#b89a72", 1);
      }
    }
  }

  /** Everything that only changes with the layout: foam, tiles and rails. */
  private drawTerrain(pen: Pen, view: [number, number, number, number] | null): void {
    const world = this.world;
    if (!world) return;
    const g = pen.g;
    const seen = (x: number, y: number, m: number) =>
      !view || (x > view[0] - m && x < view[2] + m && y > view[1] - m && y < view[3] + m);
    g.lineCap = "round";
    g.fillStyle = "rgba(190,230,226,.55)";
    for (const tl of world.tiles) {
      if (!seen(tl.x, tl.y, 80)) continue;
      g.beginPath();
      HEX_CORNERS.forEach(([a, b], i) =>
        i
          ? g.lineTo(tl.x + a * 1.22, tl.y + T + 4 + b * 1.22)
          : g.moveTo(tl.x + a * 1.22, tl.y + T + 4 + b * 1.22)
      );
      g.closePath();
      g.fill();
    }
    for (const tl of world.tiles) if (seen(tl.x, tl.y, 80)) this.tile(pen, tl);
    for (const d of this.drawn) if (seen(d.x, d.y, 160)) this.rails(g, d);
  }

  private terrainCache(): typeof this.terrain {
    const world = this.world;
    if (!world) return null;
    if (this.terrain) return this.terrain;
    const pad = 70;
    const w = world.maxX - world.minX + pad * 2;
    const h = world.maxY - world.minY + pad * 2;
    const scale = Math.min(this.DPR * 1.3, TERRAIN_MAX_PX / w, TERRAIN_MAX_PX / h);
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(w * scale);
    canvas.height = Math.ceil(h * scale);
    const g = canvas.getContext("2d");
    if (!g) return null;
    g.setTransform(scale, 0, 0, scale, (pad - world.minX) * scale, (pad - world.minY) * scale);
    this.drawTerrain({ g, t: 0, lights: null }, null);
    this.terrain = { canvas, scale, x: world.minX - pad, y: world.minY - pad };
    return this.terrain;
  }

  /** A static, greyed copy of an unlit building, cached so stale towns are cheap. */
  private sprite(style: StyleId, sc: number, floors: number, look: number): Sprite | null {
    const key = `${style}|${sc}|${floors}|${look}`;
    const cached = this.sprites.get(key);
    if (cached) return cached;
    const ox = 60 * sc + 4;
    const oy = 175 * sc + 4;
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil((ox + 90 * sc + 8) * SPRITE_SCALE);
    canvas.height = Math.ceil((oy + 22 * sc + 6) * SPRITE_SCALE);
    const g = canvas.getContext("2d", { willReadFrequently: true });
    if (!g) return null;
    g.setTransform(SPRITE_SCALE, 0, 0, SPRITE_SCALE, ox * SPRITE_SCALE, oy * SPRITE_SCALE);
    const built = STYLES[style].building(
      { g, t: 0, lights: null },
      0,
      0,
      sc,
      false,
      0,
      floors,
      look
    );
    // saturate(.4) brightness(1.04), done by hand because canvas filters are
    // slow in Chrome and missing in Safari.
    const img = g.getImageData(0, 0, canvas.width, canvas.height);
    const px = img.data;
    for (let i = 0; i < px.length; i += 4) {
      if (!px[i + 3]) continue;
      const lum = 0.2126 * (px[i] ?? 0) + 0.7152 * (px[i + 1] ?? 0) + 0.0722 * (px[i + 2] ?? 0);
      for (let c = 0; c < 3; c++)
        px[i + c] = Math.min(255, (lum + ((px[i + c] ?? 0) - lum) * 0.4) * 1.04);
    }
    g.putImageData(img, 0, 0);
    const sprite = { canvas, ox, oy, built };
    this.sprites.set(key, sprite);
    return sprite;
  }

  private building(
    pen: Pen,
    kit: StyleKit,
    x: number,
    y: number,
    sc: number,
    isLit: boolean,
    ph: number,
    floors: number,
    look: number,
    stale: boolean
  ): Built {
    if (stale) {
      const sp = this.sprite(kit.id, sc, floors, look);
      if (sp) {
        pen.g.drawImage(
          sp.canvas,
          x - sp.ox,
          y - sp.oy,
          sp.canvas.width / SPRITE_SCALE,
          sp.canvas.height / SPRITE_SCALE
        );
        return shift(sp.built, x, y);
      }
    }
    return kit.building(pen, x, y, sc, isLit, ph, floors, look);
  }

  private puff(x: number, y: number, col: string, big: boolean, spark = false): void {
    if (this.smoke.length > 900) return;
    this.smoke.push({
      x,
      y,
      vx: 0.15 + Math.random() * 0.2,
      vy: spark ? -1.1 : -0.5 - Math.random() * 0.2,
      r: spark ? 1.6 : big ? 4 : 3,
      life: 0,
      max: spark ? 1.4 : big ? 3.2 : 2.4,
      col,
      spark,
    });
  }

  private drawMain(pen: Pen, d: Drawn, dt: number): void {
    const g = pen.g;
    const { s, kit } = d;
    const t = pen.t;
    const need = needsYou(s.state);
    const stale = s.state === "stale";
    const isLit = s.state === "work" || need;
    const r = this.building(
      pen,
      kit,
      d.x,
      d.y + 6,
      mainScale(s.floors),
      isLit,
      s.phase,
      s.floors,
      s.look,
      stale
    );
    const G = r.G;
    const [ex, ey] = r.em;
    d.wb = [G.L - 12, r.top - 14, G.Rt + G.dx + 8, G.by + 10];
    d.mk = [d.x, r.top - 30];
    d.tag = [G.Rt + G.dx, r.top];
    const calm = this.reducedMotion ? 0.4 : 1;
    if (s.state === "work" && Math.random() < dt * (1.2 + s.burn * 4) * (kit.dense || 1) * calm) {
      this.puff(ex, ey, kit.smoke, s.burn > 0.7 || !!kit.dense, kit.spark);
    }
    if (need && Math.random() < dt * 6 * calm)
      this.puff(ex, ey, NEED_SMOKE[s.state] as string, true);
    if (stale) {
      g.fillStyle = kit.moss;
      for (let k = 0; k < 6; k++) {
        g.beginPath();
        g.arc(G.L + 3 + k * 2, d.y + 4 - k * 7, 4, 0, 7);
        g.fill();
      }
    }
    if (need) {
      const px = G.L - 10;
      const py = d.y + 8;
      const c = STATE_COLOR[s.state];
      g.fillStyle = "#6b5340";
      g.fillRect(px - 1.5, py - 34, 3, 34);
      g.fillStyle = c;
      g.beginPath();
      g.arc(px, py - 38, 5 + Math.sin(t * 6), 0, 7);
      g.fill();
      const ph = this.reducedMotion ? 0.35 : (t * 0.8) % 1;
      g.strokeStyle = c;
      g.globalAlpha = 0.6 * (1 - ph);
      g.lineWidth = 2;
      g.beginPath();
      g.ellipse(d.x, d.y + 8, 30 + 60 * ph, (30 + 60 * ph) * K, 0, 0, 7);
      g.stroke();
      g.globalAlpha = 1;
    }
    if (s.state === "done") {
      const fx = G.L - 8;
      const fy = d.y + 6;
      g.fillStyle = "#6b5340";
      g.fillRect(fx, fy - 30, 2, 30);
      poly(
        g,
        [
          [fx + 2, fy - 30],
          [fx + 15, fy - 26 + Math.sin(t * 5) * 1.5],
          [fx + 2, fy - 21],
        ],
        "#7fae6e"
      );
    }
  }

  private drawSign(g: CanvasRenderingContext2D, sign: Signpost): void {
    const { x, y } = sign;
    g.fillStyle = "rgba(40,50,30,.2)";
    g.beginPath();
    g.ellipse(x + 4, y + 1, 12, 4, 0, 0, 7);
    g.fill();
    g.fillStyle = "#6b5340";
    g.fillRect(x - 1.5, y - 30, 3, 30);
    g.fillStyle = "#fffaf0";
    g.strokeStyle = "#6b5340";
    g.lineWidth = 2;
    g.beginPath();
    g.roundRect(x - 17, y - 42, 34, 20, 5);
    g.fill();
    g.stroke();
    g.fillStyle = "#3b3226";
    g.font = "600 13px Fredoka, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(`+${sign.count}`, x, y - 31);
    g.textBaseline = "alphabetic";
  }

  private pill(text: string, x: number, y: number, font: string, h: number, ink = "#3b3226"): void {
    const g = this.g;
    g.font = font;
    const w = g.measureText(text).width + 14;
    g.fillStyle = "rgba(255,250,240,.88)";
    g.beginPath();
    g.roundRect(x - w / 2, y - h / 2, w, h, h / 2);
    g.fill();
    g.fillStyle = ink;
    g.fillText(text, x, y + 4);
  }

  // ---------- frame ----------

  private frame = (now: number): void => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.frame);
    const dt = Math.min(0.05, (now - (this.last || now)) / 1000);
    if (this.last) {
      const inst = 1000 / Math.max(1, now - this.last);
      this.fps = this.fps ? this.fps * 0.95 + inst * 0.05 : inst;
    }
    this.last = now;
    this.frames++;
    this.t += dt;
    const { g, cam, W, H, DPR } = this;
    const world = this.world;
    const state = this.state;
    const t = this.t;
    const rm = this.reducedMotion;
    const keys = this.keys;

    const pan = (320 / cam.s) * dt;
    if (keys.arrowleft || keys.a) {
      cam.x -= pan;
      cam.tx = null;
    }
    if (keys.arrowright || keys.d) {
      cam.x += pan;
      cam.tx = null;
    }
    if (keys.arrowup || keys.w) {
      cam.y -= pan;
      cam.tx = null;
    }
    if (keys.arrowdown || keys.s) {
      cam.y += pan;
      cam.tx = null;
    }
    if (cam.tx !== null) {
      cam.x += (cam.tx - cam.x) * Math.min(1, dt * 3.5);
      cam.y += (cam.ty - cam.y) * Math.min(1, dt * 3.5);
      if (cam.ts !== null) cam.s += (cam.ts - cam.s) * Math.min(1, dt * 3.5);
      if (Math.hypot(cam.tx - cam.x, cam.ty - cam.y) < 4) {
        cam.tx = null;
        if (this.pendingOpen !== null) {
          const id = this.pendingOpen;
          this.pendingOpen = null;
          this.cb.onSelect(id);
        }
      }
    }
    if (world) {
      cam.x = Math.max(world.minX - 100, Math.min(world.maxX + 100, cam.x));
      cam.y = Math.max(world.minY - 100, Math.min(world.maxY + 100, cam.y));
    }

    if (world && state?.districts.length) {
      let nearest: PlacedDistrict | null = null;
      let best = 1e9;
      for (const d of world.districts.values()) {
        const dd = Math.hypot(d.px - cam.x, d.py - cam.y);
        if (dd < best) {
          best = dd;
          nearest = d;
        }
      }
      // "In" a town once it fills a good part of the screen; a little slack on
      // the way out so the tune does not flip while hovering at the threshold.
      const inside = this.currentDistrict != null;
      const close = cam.s >= (inside ? TOWN_EXIT_ZOOM : TOWN_ENTER_ZOOM) && best < HS * 9;
      const key = close && nearest ? nearest.key : null;
      if (key !== this.currentDistrict) {
        this.currentDistrict = key;
        this.cb.onDistrict(state.districts.find((d) => d.key === key) ?? null);
      }
    }

    const S = cam.s;
    const dark =
      this.skyMode === 1
        ? 0.08
        : this.skyMode === 2
          ? 0.92
          : 0.5 - 0.5 * Math.cos(2 * Math.PI * ((t / 240 + 0.12) % 1));
    const toWorld = () =>
      g.setTransform(DPR * S, 0, 0, DPR * S, DPR * (W / 2 - cam.x * S), DPR * (H / 2 - cam.y * S));
    const view: [number, number, number, number] = [
      cam.x - W / 2 / S,
      cam.y - H / 2 / S,
      cam.x + W / 2 / S,
      cam.y + H / 2 / S,
    ];
    const seen = (x: number, y: number, m: number) =>
      x > view[0] - m && x < view[2] + m && y > view[1] - m && y < view[3] + m;

    g.setTransform(DPR, 0, 0, DPR, 0, 0);
    g.globalAlpha = 1;
    g.globalCompositeOperation = "source-over";
    const sea = g.createLinearGradient(0, 0, 0, H);
    sea.addColorStop(0, "#8cc6cf");
    sea.addColorStop(1, "#6eaab9");
    g.fillStyle = sea;
    g.fillRect(0, 0, W, H);

    this.lights = [];
    const pen: Pen = { g, t: rm ? 0 : t, lights: this.lights };

    if (world) {
      toWorld();
      g.lineCap = "round";
      const spanX = world.maxX - world.minX + 400;
      const spanY = world.maxY - world.minY + 300;
      for (let i = 0; i < 120; i++) {
        const x = world.minX - 200 + ((i * 397) % spanX);
        const y = world.minY - 150 + ((i * 263) % spanY);
        const o = rm ? 0 : Math.sin(t * 0.8 + i) * 6;
        line(g, x + o, y, x + o + 12, y, "rgba(255,255,255,.35)", 2);
      }

      const cache = this.terrainCache();
      if (cache && S * DPR <= cache.scale * 1.15) {
        g.drawImage(
          cache.canvas,
          cache.x,
          cache.y,
          cache.canvas.width / cache.scale,
          cache.canvas.height / cache.scale
        );
      } else this.drawTerrain(pen, view);

      const items: { y: number; f: () => void }[] = [];
      for (const o of world.objects) {
        if (!seen(o.x, o.y, 60)) continue;
        const kit = STYLES[o.style];
        items.push({
          y: o.y,
          f: o.kind === "tree" ? () => kit.tree(pen, o) : () => kit.decor(pen, o.x, o.y),
        });
      }
      for (const d of this.drawn) {
        if (!seen(d.x, d.y, 220)) {
          // Keep the marker anchor fresh enough for the off-screen arrow.
          if (!d.mk) d.mk = [d.x, d.y - 90];
          continue;
        }
        const { s, kit } = d;
        const active = s.state === "work";
        const stale = s.state === "stale";
        d.sheds.forEach((p, k) => {
          const on = active && k < s.subs;
          items.push({
            y: p.y,
            f: () => {
              const r = this.building(
                pen,
                kit,
                p.x,
                p.y + 4,
                0.5,
                on,
                k + s.phase,
                1,
                s.look,
                stale
              );
              if (on && Math.random() < dt * 1.1 * Math.max(0.3, s.burn)) {
                this.puff(r.em[0], r.em[1], kit.smoke, false, kit.spark);
              }
            },
          });
          if (on) {
            const u = (Math.sin(pen.t * (0.9 + k * 0.2) + k * 2 + s.phase) + 1) / 2;
            const cx = lerp(d.x, p.x, 0.15 + u * 0.7);
            const cy = lerp(d.y, p.y, 0.15 + u * 0.7);
            items.push({
              y: cy,
              f: () => {
                g.fillStyle = "rgba(40,50,30,.25)";
                g.fillRect(cx - 4, cy - 1, 9, 3);
                g.fillStyle = kit.cart[0];
                g.fillRect(cx - 4, cy - 7, 8, 6);
                g.fillStyle = kit.cart[1];
                g.fillRect(cx - 4, cy - 9, 8, 2.5);
              },
            });
          }
        });
        items.push({ y: d.y, f: () => this.drawMain(pen, d, dt) });
      }
      for (const sign of this.signs) {
        if (seen(sign.x, sign.y, 60)) items.push({ y: sign.y, f: () => this.drawSign(g, sign) });
      }
      const ghost = this.ghost;
      if (ghost) {
        items.push({
          y: ghost.y,
          f: () => {
            g.globalAlpha = 0.45;
            this.building(
              pen,
              ghost.kit,
              ghost.x,
              ghost.y + 6,
              mainScale(ghost.s.floors),
              false,
              0,
              ghost.s.floors,
              ghost.s.look,
              true
            );
            g.globalAlpha = 1;
          },
        });
      }
      items.sort((a, b) => a.y - b.y).forEach((i) => i.f());

      for (let i = this.smoke.length - 1; i >= 0; i--) {
        const p = this.smoke[i];
        if (!p) continue;
        p.life += dt;
        if (p.life > p.max) {
          this.smoke.splice(i, 1);
          continue;
        }
        p.x += p.vx * dt * 30;
        p.y += p.vy * dt * 30;
        const a = Math.sin((Math.PI * p.life) / p.max) * (p.spark ? 0.9 : 0.55);
        g.fillStyle = `rgba(${p.col},${a})`;
        if (p.spark) g.fillRect(p.x - 1.2, p.y - 1.2, 2.4, 2.4);
        else {
          p.r += dt * 4.5;
          g.beginPath();
          g.arc(p.x, p.y, p.r, 0, 7);
          g.fill();
        }
      }

      if (!rm) {
        g.fillStyle = "rgba(255,255,255,.85)";
        for (const f of this.flakes) {
          f.y += dt * 14 * f.s;
          f.x += Math.sin(t + f.s * 9) * dt * 6;
          if (f.y > 130) f.y = -130;
        }
        for (const d of world.districts.values()) {
          if (!STYLES[d.style].snow || !seen(d.px, d.py, 300)) continue;
          for (const f of this.flakes) {
            g.beginPath();
            g.arc(d.px + f.x, d.py + f.y - 20, 1.3 * f.s, 0, 7);
            g.fill();
          }
        }
      }
    }

    // night
    const DAY = [255, 247, 232];
    const DUSK = [236, 178, 150];
    const NIGHT = [72, 86, 150];
    const [from, to, k] = dark < 0.5 ? [DAY, DUSK, dark * 2] : [DUSK, NIGHT, (dark - 0.5) * 2];
    g.setTransform(DPR, 0, 0, DPR, 0, 0);
    g.globalCompositeOperation = "multiply";
    g.fillStyle = `rgb(${from.map((v, i) => Math.round(lerp(v, to[i] ?? v, k))).join(",")})`;
    g.fillRect(0, 0, W, H);
    g.globalCompositeOperation = "lighter";
    const glowA = 0.12 + dark * 0.75;
    toWorld();
    for (const L of this.lights) {
      const cx = L.x + L.w / 2;
      const cy = L.y + L.h / 2;
      const gr = g.createRadialGradient(cx, cy, 1, cx, cy, L.r);
      gr.addColorStop(0, `rgba(${L.c},${glowA})`);
      gr.addColorStop(1, `rgba(${L.c},0)`);
      g.fillStyle = gr;
      g.fillRect(cx - L.r, cy - L.r, L.r * 2, L.r * 2);
    }
    for (const p of this.smoke) {
      if (!p.spark) continue;
      g.fillStyle = `rgba(${p.col},${0.3 + dark * 0.5})`;
      g.fillRect(p.x - 2, p.y - 2, 4, 4);
    }
    for (const d of this.drawn) {
      const c = NEED_GLOW[d.s.state];
      if (!c || !seen(d.x, d.y, 100)) continue;
      const pulse = rm ? 0.8 : 0.6 + 0.4 * Math.sin(t * 4);
      const gr = g.createRadialGradient(d.x, d.y - 10, 2, d.x, d.y - 10, 70);
      gr.addColorStop(0, `rgba(${c},${(0.35 + dark * 0.45) * pulse})`);
      gr.addColorStop(1, `rgba(${c},0)`);
      g.fillStyle = gr;
      g.fillRect(d.x - 70, d.y - 80, 140, 140);
    }
    g.globalCompositeOperation = "source-over";
    g.globalAlpha = dark * 0.85;
    for (const L of this.lights) {
      g.fillStyle = `rgb(${L.c
        .split(",")
        .map((v) => Math.min(255, +v + 40))
        .join(",")})`;
      g.fillRect(L.x, L.y, L.w, L.h);
    }
    g.globalAlpha = 1;

    // screen overlays
    g.setTransform(DPR, 0, 0, DPR, 0, 0);
    g.textAlign = "center";
    g.textBaseline = "alphabetic";
    if (world && state) {
      // Town labels: small, at the bottom edge of the island, and only once the camera is close enough for a
      // name to be useful. Where two would collide, the town that needs you
      // (then the busier one) keeps its label.
      const labelAlpha = Math.min(1, (S - TOWN_LABEL_ZOOM) / 0.1);
      if (labelAlpha > 0) {
        const placedLabels: [number, number, number, number][] = [];
        const ordered = [...state.districts].sort(
          (p, q) => (this.rank.get(q.key) ?? 0) - (this.rank.get(p.key) ?? 0) || p.slot - q.slot
        );
        g.font = "600 12px Fredoka, sans-serif";
        g.globalAlpha = labelAlpha;
        for (const d of ordered) {
          const place = world.districts.get(d.key);
          if (!place) continue;
          const [x, y] = this.toScreen(place.px, place.py + HS * 4.7 * K * 1.5);
          if (x < -150 || x > W + 150 || y < -30 || y > H + 30) continue;
          const name = short(d.name, 22);
          const w = g.measureText(name).width + 14;
          const rect: [number, number, number, number] = [x - w / 2, y - 13, x + w / 2, y + 5];
          if (
            placedLabels.some(
              (r) =>
                rect[0] < r[2] + 4 && rect[2] > r[0] - 4 && rect[1] < r[3] + 4 && rect[3] > r[1] - 4
            )
          ) {
            continue;
          }
          placedLabels.push(rect);
          g.fillStyle = "rgba(59,50,38,.72)";
          g.beginPath();
          g.roundRect(rect[0], rect[1], w, 18, 9);
          g.fill();
          g.fillStyle = "#fffaf0";
          g.fillText(name, x, y);
        }
        g.globalAlpha = 1;
      }
      if (this.ghost && S > 0.4) {
        const [x, y] = this.toScreen(this.ghost.x, this.ghost.y + HS * 0.55 * K + 12);
        this.pill(
          `${short(this.ghost.s.name)} · archived`,
          x,
          y,
          "800 12px Nunito, sans-serif",
          18,
          "#7a6c5a"
        );
      }
      for (const d of this.drawn) {
        const s = d.s;
        if (S > 0.6 && seen(d.x, d.y, 100)) {
          const [x, y] = this.toScreen(d.x, d.y + HS * 0.55 * K + 12);
          this.pill(short(s.name), x, y, "800 12px Nunito, sans-serif", 18);
          if (s.extraSubs > 0 && d.tag) {
            const [tx, ty] = this.toScreen(d.tag[0] + 6, d.tag[1]);
            this.pill(`+${s.extraSubs}`, tx, ty, "800 11px Nunito, sans-serif", 16);
          }
        }
        const mark = NEED_MARK[s.state];
        if (!mark || !d.mk) continue;
        const [mx, my] = this.toScreen(d.mk[0], d.mk[1]);
        const b = rm ? 0 : Math.sin(t * 4) * 4;
        const col = STATE_COLOR[s.state];
        g.fillStyle = "#fff";
        g.beginPath();
        g.arc(mx, my + b, 15, 0, 7);
        g.fill();
        g.fillStyle = col;
        g.beginPath();
        g.arc(mx, my + b, 12, 0, 7);
        g.fill();
        g.beginPath();
        g.moveTo(mx - 5, my + b + 12);
        g.lineTo(mx, my + b + 20);
        g.lineTo(mx + 5, my + b + 12);
        g.fill();
        g.fillStyle = "#fff";
        g.font = "600 17px Fredoka, sans-serif";
        g.textBaseline = "middle";
        g.fillText(mark, mx, my + b + 1);
        g.textBaseline = "alphabetic";
        if (mx < 0 || mx > W || my < 0 || my > H) {
          const a = Math.atan2(my - H / 2, mx - W / 2);
          const ex = Math.max(30, Math.min(W - 30, W / 2 + Math.cos(a) * W));
          const ey = Math.max(100, Math.min(H - 50, H / 2 + Math.sin(a) * H));
          g.save();
          g.translate(ex, ey);
          g.rotate(a);
          g.fillStyle = col;
          g.strokeStyle = "#fff";
          g.lineWidth = 3;
          g.beginPath();
          g.moveTo(16, 0);
          g.lineTo(-8, -11);
          g.lineTo(-8, 11);
          g.closePath();
          g.stroke();
          g.fill();
          g.restore();
        }
      }
    }
    const vg = g.createRadialGradient(
      W / 2,
      H / 2,
      Math.min(W, H) * 0.35,
      W / 2,
      H / 2,
      Math.max(W, H) * 0.75
    );
    vg.addColorStop(0, "rgba(40,30,20,0)");
    vg.addColorStop(1, "rgba(40,30,20,.22)");
    g.fillStyle = vg;
    g.fillRect(0, 0, W, H);
    this.grain = this.grain || this.makeGrain();
    if (this.grain) {
      g.fillStyle = this.grain;
      g.fillRect(0, 0, W, H);
    }
  };

  private makeGrain(): CanvasPattern | null {
    const c = document.createElement("canvas");
    c.width = c.height = 140;
    const x = c.getContext("2d");
    if (!x) return null;
    const d = x.createImageData(140, 140);
    for (let i = 0; i < d.data.length; i += 4) {
      const v = Math.random() * 255;
      d.data[i] = d.data[i + 1] = d.data[i + 2] = v;
      d.data[i + 3] = 14;
    }
    x.putImageData(d, 0, 0);
    return this.g.createPattern(c, "repeat");
  }
}

function short(name: string, max = 26): string {
  return name.length > max ? `${name.slice(0, max - 1)}…` : name;
}
