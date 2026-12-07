/**
 * @file world.ts
 * @description Game mode hex world: hex maths, where district and session
 * slots sit, and terrain generation. Everything is deterministic: the same
 * districts in the same slots always produce the same map, so people can learn
 * it spatially.
 * @author Alex Krause
 */

import { HS, K, SQ3, STYLES, type StyleId } from "./styles";

export type Hex = [q: number, r: number];

export const hexToPixel = (q: number, r: number): { x: number; y: number } => ({
  x: HS * SQ3 * (q + r / 2),
  y: HS * 1.5 * r * K,
});

export const hexDistance = (a: number, b: number, c: number, d: number): number =>
  (Math.abs(a - c) + Math.abs(b - d) + Math.abs(a + b - c - d)) / 2;

/** Stable pseudo-random number in [0,1) for a hex and a salt. */
export const hash = (q: number, r: number, s = 0): number => {
  const h = Math.sin(q * 127.1 + r * 311.7 + s * 74.7) * 43758.5453;
  return h - Math.floor(h);
};

/** Corner offsets of one hex, already squashed. */
export const HEX_CORNERS: [number, number][] = [...Array(6)].map((_, i): [number, number] => {
  const a = (Math.PI / 180) * (60 * i - 30);
  return [HS * Math.cos(a), HS * Math.sin(a) * K];
});

/** Building slots inside a district, as offsets from its centre, in fill order. */
export const SESSION_SLOTS: Hex[] = [
  [-2, -1],
  [2, -2],
  [2, 1],
  [-1, 2],
  [0, 0],
  [1, 3],
];
export const SLOTS_PER_DISTRICT = SESSION_SLOTS.length;
/** Outbuilding positions relative to their main building. */
export const SHED_DIRS: Hex[] = [
  [1, 0],
  [0, 1],
  [-1, 1],
];
/** Where the "+N more" signpost stands in a district. */
export const SIGN_OFFSET: Hex = [3, -1];
/** Where a ghost building (a hidden session found by search) appears. */
export const GHOST_OFFSET: Hex = [-3, 1];

// The first ring is the prototype's pentagon. Further rings hold 5 more slots
// each (10, 15, ...) so neighbouring towns stay about the same distance apart.
const RING_ONE: Hex[] = [
  [-7, 0],
  [1, -7],
  [-4, 7],
  [8, -3],
  [5, 5],
];
const RING_RADIUS = 13.5; // in hex-size units, measured on the unsquashed grid

function roundHex(x: number, y: number): Hex {
  const rf = y / 1.5;
  const qf = x / SQ3 - rf / 2;
  const sf = -qf - rf;
  let q = Math.round(qf);
  let r = Math.round(rf);
  const s = Math.round(sf);
  const dq = Math.abs(q - qf);
  const dr = Math.abs(r - rf);
  const ds = Math.abs(s - sf);
  if (dq > dr && dq > ds) q = -r - s;
  else if (dr > ds) r = -q - s;
  return [q, r];
}

/** Centre hex of district slot n (0-based). Never changes for a given n. */
export function districtSlotHex(slot: number): Hex {
  const fixed = RING_ONE[slot];
  if (fixed) return fixed;
  let ring = 2;
  let first = RING_ONE.length;
  while (slot >= first + ring * 5) {
    first += ring * 5;
    ring++;
  }
  const count = ring * 5;
  const angle = ((slot - first + 0.5 * (ring % 2)) / count) * Math.PI * 2 - Math.PI / 2;
  return roundHex(Math.cos(angle) * RING_RADIUS * ring, Math.sin(angle) * RING_RADIUS * ring);
}

export interface WorldDistrictInput {
  key: string;
  slot: number;
  style: StyleId;
  /** Indices into SESSION_SLOTS that hold a building. */
  usedSlots: number[];
}

export interface PlacedDistrict {
  key: string;
  slot: number;
  style: StyleId;
  c: Hex;
  px: number;
  py: number;
}

export type TileType = "forest" | "field" | "decor" | "grass" | "base";

export interface Tile {
  q: number;
  r: number;
  x: number;
  y: number;
  d: PlacedDistrict;
  type: TileType;
  v: number;
}

export interface WorldObject {
  kind: "tree" | "decor";
  style: StyleId;
  x: number;
  y: number;
  s: number;
  v: number;
}

export interface SessionSpot {
  x: number;
  y: number;
  sheds: { x: number; y: number }[];
}

export interface World {
  /** Changes exactly when the terrain would look different. */
  key: string;
  districts: Map<string, PlacedDistrict>;
  tiles: Tile[];
  objects: WorldObject[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export const worldKey = (districts: WorldDistrictInput[]): string =>
  districts
    .map((d) => `${d.key}@${d.slot}:${d.style}:${[...d.usedSlots].sort().join("")}`)
    .sort()
    .join("|");

function sessionHexes(c: Hex, slot: number): { main: Hex; sheds: Hex[] } {
  const o: Hex = SESSION_SLOTS[slot] ?? [0, 0];
  const main: Hex = [c[0] + o[0], c[1] + o[1]];
  return { main, sheds: SHED_DIRS.map(([a, b]): Hex => [main[0] + a, main[1] + b]) };
}

/** World position of a session slot and its three outbuildings. */
export function sessionSpot(c: Hex, slot: number): SessionSpot {
  const { main, sheds } = sessionHexes(c, slot);
  return { ...hexToPixel(main[0], main[1]), sheds: sheds.map(([q, r]) => hexToPixel(q, r)) };
}

export function offsetSpot(c: Hex, offset: Hex): { x: number; y: number } {
  return hexToPixel(c[0] + offset[0], c[1] + offset[1]);
}

const REACH = 6; // no district tile is further than this from its centre

export function buildWorld(input: WorldDistrictInput[]): World {
  const placed = input.map((d): PlacedDistrict => {
    const c = districtSlotHex(d.slot);
    const p = hexToPixel(c[0], c[1]);
    return { key: d.key, slot: d.slot, style: d.style, c, px: p.x, py: p.y };
  });
  const tiles = new Map<string, Tile>();
  const key = (q: number, r: number) => `${q},${r}`;

  for (const d of placed) {
    for (let dr = -REACH; dr <= REACH; dr++) {
      for (let dq = Math.max(-REACH, -dr - REACH); dq <= Math.min(REACH, -dr + REACH); dq++) {
        const q = d.c[0] + dq;
        const r = d.c[1] + dr;
        if (tiles.has(key(q, r))) continue;
        let best = d;
        let bd = 99;
        for (const other of placed) {
          const dd = hexDistance(q, r, other.c[0], other.c[1]);
          if (dd < bd) {
            bd = dd;
            best = other;
          }
        }
        if (bd > 3.9 + hash(q, r, 9) * 1.5) continue;
        const h = hash(q, r, 2);
        const p = hexToPixel(q, r);
        tiles.set(key(q, r), {
          q,
          r,
          x: p.x,
          y: p.y,
          d: best,
          type: h < 0.28 ? "forest" : h < 0.48 ? "field" : h < 0.56 ? "decor" : "grass",
          v: hash(q, r, 4),
        });
      }
    }
  }

  // Buildings, outbuildings, the signpost and the ghost plot stand on cleared ground.
  input.forEach((d, i) => {
    const pd = placed[i];
    if (!pd) return;
    const cleared: Hex[] = [
      [pd.c[0] + SIGN_OFFSET[0], pd.c[1] + SIGN_OFFSET[1]],
      [pd.c[0] + GHOST_OFFSET[0], pd.c[1] + GHOST_OFFSET[1]],
    ];
    for (const slot of d.usedSlots) {
      const { main, sheds } = sessionHexes(pd.c, slot);
      cleared.push(main, ...sheds);
    }
    for (const [q, r] of cleared) {
      const p = hexToPixel(q, r);
      tiles.set(key(q, r), { q, r, x: p.x, y: p.y, d: pd, type: "base", v: hash(q, r, 4) });
    }
  });

  const tileList = [...tiles.values()].sort((a, b) => a.y - b.y || a.x - b.x);
  let minX = 1e9;
  let maxX = -1e9;
  let minY = 1e9;
  let maxY = -1e9;
  for (const t of tileList) {
    minX = Math.min(minX, t.x);
    maxX = Math.max(maxX, t.x);
    minY = Math.min(minY, t.y);
    maxY = Math.max(maxY, t.y);
  }
  if (!tileList.length) minX = maxX = minY = maxY = 0;

  const objects: WorldObject[] = [];
  for (const t of tileList) {
    const style = t.d.style;
    if (t.type === "forest") {
      for (let k = 0; k < STYLES[style].treesPerForest; k++) {
        const a = hash(t.q, t.r, 10 + k) * 6.28;
        const rr = hash(t.q, t.r, 20 + k) * HS * 0.55;
        objects.push({
          kind: "tree",
          style,
          x: t.x + Math.cos(a) * rr,
          y: t.y + Math.sin(a) * rr * K,
          s: 0.8 + hash(t.q, t.r, 30 + k) * 0.5,
          v: hash(t.q, t.r, 40 + k),
        });
      }
    }
    if (t.type === "decor")
      objects.push({ kind: "decor", style, x: t.x, y: t.y + 4, s: 1, v: t.v });
  }

  return {
    key: worldKey(input),
    districts: new Map(placed.map((d) => [d.key, d])),
    tiles: tileList,
    objects,
    minX,
    maxX,
    minY,
    maxY,
  };
}
