/**
 * True-circle geometry for the LAN "space" view: this device sits in the centre,
 * paired online peers prefer the inner circular orbit when clearance allows, and
 * nearby (or overflow) peers sit on the outer circular orbit. Returns `null` when
 * nodes cannot be placed without overlapping, so the caller falls back to a list.
 */

export const SPACE_MAX_NODES = 6;
export const SPACE_MAX_WIDTH = 560;
export const SPACE_MIN_WIDTH = 264;

const NODE_LABEL_H = 18;
const NODE_GAP = 6;
const SELF_LABEL_H = 42;
const MARGIN = 5;
const EDGE_PAD = 4;
const RING_PAD = 18;
const MAX_OUTER_R = 146;

/** Node and centre sizes step down on compact/narrow containers so circular orbits stay round. */
export type SpaceSizes = { nodeIcon: number; nodeWidth: number; selfIcon: number; selfWidth: number };
const REGULAR: SpaceSizes = { nodeIcon: 46, nodeWidth: 112, selfIcon: 60, selfWidth: 168 };
const COMPACT: SpaceSizes = { nodeIcon: 42, nodeWidth: 96, selfIcon: 54, selfWidth: 148 };
const NARROW: SpaceSizes = { nodeIcon: 38, nodeWidth: 84, selfIcon: 48, selfWidth: 132 };

export type SpaceRing = "inner" | "outer";

export type SpacePlacement = { key: string; ring: SpaceRing; x: number; y: number };

export type SpaceLayout = {
  width: number;
  height: number;
  cx: number;
  cy: number;
  innerR: number;
  outerR: number;
  selfCopyWidth: number;
  nodes: SpacePlacement[];
  sizes: SpaceSizes;
};

type Box = { x0: number; y0: number; x1: number; y1: number };

// Balanced circular angle sets (degrees, 0 = right, -90 = top, 90 = bottom).
const INNER_SLOTS: Record<number, number[]> = {
  1: [-90],
  2: [-140, -40],
  3: [-90, -152, -28],
  4: [-135, -45, 180, 0],
  5: [-90, -148, -32, 180, 0],
  6: [-90, -145, -35, 180, 0, 90],
};
const OUTER_SLOTS_SOLO: Record<number, number[]> = {
  1: [-90],
  2: [-140, -40],
  3: [-90, -150, -30],
  4: [-140, -40, 130, 50],
  5: [-90, -152, -28, 126, 54],
  6: [-90, -148, -32, 148, 32, 90],
};
const OUTER_SLOTS_WITH_INNER: Record<number, number[]> = {
  1: [-32],
  2: [-154, -26],
  3: [-154, -26, 90],
  4: [-154, -26, 130, 50],
  5: [-154, -26, 134, 46, 90],
  6: [-154, -26, 138, 42, -60, -120],
};

function pickSizes(width: number, maxStageHeight?: number): SpaceSizes {
  const heightBudget = typeof maxStageHeight === "number" && Number.isFinite(maxStageHeight) && maxStageHeight > 0
    ? maxStageHeight
    : Infinity;
  if (width < 360 || heightBudget < 300) return NARROW;
  if (width < 460 || heightBudget < 340) return COMPACT;
  return REGULAR;
}

/** Inverted-T footprint matching the real DOM: circular orb on top + single-line label below. */
function nodeBoxes(x: number, y: number, z: SpaceSizes): [Box, Box] {
  const halfOrb = z.nodeIcon / 2;
  const halfLabel = z.nodeWidth / 2;
  return [
    {
      x0: x - halfOrb,
      x1: x + halfOrb,
      y0: y - halfOrb,
      y1: y + halfOrb,
    },
    {
      x0: x - halfLabel,
      x1: x + halfLabel,
      y0: y + halfOrb + 2,
      y1: y + halfOrb + NODE_GAP + NODE_LABEL_H,
    },
  ];
}

function overlaps(a: Box, b: Box): boolean {
  return a.x0 < b.x1 + MARGIN && b.x0 < a.x1 + MARGIN && a.y0 < b.y1 + MARGIN && b.y0 < a.y1 + MARGIN;
}

function pointOnCircle(cx: number, cy: number, r: number, deg: number) {
  const rad = (deg * Math.PI) / 180;
  return { x: Math.round(cx + r * Math.cos(rad)), y: Math.round(cy + r * Math.sin(rad)) };
}

/** Greedy search order: preferred angle first, then alternate outward in 5° steps. */
function searchAngles(start: number): number[] {
  const list = [start];
  for (let step = 5; step <= 180; step += 5) list.push(start - step, start + step);
  return list;
}

export function layoutSpace(
  measuredWidth: number,
  innerKeys: string[],
  outerKeys: string[],
  maxStageHeight?: number,
): SpaceLayout | null {
  const totalCount = innerKeys.length + outerKeys.length;
  if (totalCount > SPACE_MAX_NODES) return null;
  const width = Math.round(Math.min(Math.max(measuredWidth, 0), SPACE_MAX_WIDTH));
  if (width < SPACE_MIN_WIDTH) return null;

  const z = pickSizes(width, maxStageHeight);
  const nodeBelow = z.nodeIcon / 2 + NODE_GAP + NODE_LABEL_H;
  const topPad = totalCount === 0
    ? RING_PAD
    : Math.max(RING_PAD, Math.ceil(z.nodeIcon / 2 + 8));
  const bottomPad = totalCount === 0 ? RING_PAD : Math.ceil(nodeBelow) + 10;
  const maxRByWidth = Math.floor(width / 2 - z.nodeWidth / 2 - EDGE_PAD);
  const maxRByHeight = typeof maxStageHeight === "number" && Number.isFinite(maxStageHeight) && maxStageHeight > 0
    ? Math.floor((maxStageHeight - topPad - bottomPad) / 2)
    : MAX_OUTER_R;
  const outerR = Math.min(MAX_OUTER_R, maxRByWidth, maxRByHeight);
  if (outerR < 90) return null;
  const innerR = Math.round(outerR * 0.64);

  const cx = Math.round(width / 2);
  const cy = outerR + topPad;
  const selfBottom = cy + Math.ceil(z.selfIcon / 2 + 8 + SELF_LABEL_H);
  const minCircleHeight = Math.max(cy + outerR + RING_PAD, selfBottom + 12);
  const stageHeightBound = cy + outerR + Math.ceil(nodeBelow) + 10;

  const selfCopyWidth = Math.min(z.selfWidth, Math.round(width * 0.48));
  const occupied: Box[] = [
    {
      x0: cx - z.selfIcon / 2 - 4,
      x1: cx + z.selfIcon / 2 + 4,
      y0: cy - z.selfIcon / 2 - 4,
      y1: cy + z.selfIcon / 2 + 2,
    },
    {
      x0: cx - selfCopyWidth / 2,
      x1: cx + selfCopyWidth / 2,
      y0: cy + z.selfIcon / 2 + 4,
      y1: cy + z.selfIcon / 2 + 8 + SELF_LABEL_H,
    },
  ];

  const fitsBoxes = (boxes: [Box, Box]) =>
    boxes.every(
      (box) =>
        box.x0 >= 2 &&
        box.x1 <= width - 2 &&
        box.y0 >= 2 &&
        box.y1 <= stageHeightBound - 2 &&
        occupied.every((other) => !overlaps(box, other)),
    );

  const minInnerClearance = z.selfIcon / 2 + z.nodeIcon / 2 + NODE_GAP + NODE_LABEL_H + 8;
  const useInnerOrbit = innerR >= minInnerClearance && innerKeys.length > 0;

  const nodes: SpacePlacement[] = [];
  const spilledToOuter: string[] = [];

  if (useInnerOrbit) {
    const slots = INNER_SLOTS[innerKeys.length] ?? [];
    for (let i = 0; i < innerKeys.length; i++) {
      let placed = false;
      for (const deg of searchAngles(slots[i] ?? -90)) {
        const p = pointOnCircle(cx, cy, innerR, deg);
        const boxes = nodeBoxes(p.x, p.y, z);
        if (!fitsBoxes(boxes)) continue;
        occupied.push(...boxes);
        nodes.push({ key: innerKeys[i], ring: "inner", x: p.x, y: p.y });
        placed = true;
        break;
      }
      if (!placed) spilledToOuter.push(innerKeys[i]);
    }
  } else {
    spilledToOuter.push(...innerKeys);
  }

  const outerQueue = [...spilledToOuter, ...outerKeys];
  if (outerQueue.length > 0) {
    const table = nodes.length > 0 ? OUTER_SLOTS_WITH_INNER : OUTER_SLOTS_SOLO;
    const slots = table[outerQueue.length] ?? OUTER_SLOTS_SOLO[6];
    for (let i = 0; i < outerQueue.length; i++) {
      let placed = false;
      for (const deg of searchAngles(slots[i] ?? -90)) {
        const p = pointOnCircle(cx, cy, outerR, deg);
        const boxes = nodeBoxes(p.x, p.y, z);
        if (!fitsBoxes(boxes)) continue;
        occupied.push(...boxes);
        nodes.push({ key: outerQueue[i], ring: "outer", x: p.x, y: p.y });
        placed = true;
        break;
      }
      if (!placed) return null;
    }
  }

  const lowestNode = nodes.reduce((max, n) => Math.max(max, Math.ceil(n.y + nodeBelow + 8)), 0);
  const height = totalCount === 0
    ? minCircleHeight
    : Math.min(stageHeightBound, Math.max(minCircleHeight, lowestNode));

  return {
    width,
    height,
    cx,
    cy,
    innerR,
    outerR,
    selfCopyWidth,
    nodes,
    sizes: z,
  };
}
