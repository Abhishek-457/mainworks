import {
  districtCenter,
  districtOf,
  DISTRICT_SPACING,
  MIN_DISTRICT_SLOTS,
  SLOT_SPACING,
  slotPosition,
  type ArchitectureLayout,
  type ComponentAnchor,
  type DecorativePath,
  type DistrictAnchor,
  type LayoutDocument,
  type LotAnchor,
} from './layout.js';

/** Seeded placement for the architecture layout (GY-5340): the force layout and slot assignment that place new components, and the seed-only decorative landmarks. */

function hashSeed(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Decorative roads, rail and river generated purely from the repository seed, never from edges. */
export function generateDecorations(seed: string): ArchitectureLayout['decorations'] {
  const next = mulberry32(hashSeed(`decorations:${seed}`));
  const span = 2400;
  const round = (n: number) => Math.round(n * 10) / 10;

  // River: gently curving waterway across the campus.
  const riverAngle = (next() - 0.5) * Math.PI * 0.7;
  const riverOffset = (next() - 0.5) * 900;
  const riverAmp = 140 + next() * 160;
  const riverPhase = next() * Math.PI * 2;
  const cosR = Math.cos(riverAngle), sinR = Math.sin(riverAngle);
  const riverPoints = Array.from({ length: 13 }, (_, i) => {
    const t = -span + (2 * span * i) / 12;
    const bend = Math.sin((t / span) * Math.PI * 2 + riverPhase) * riverAmp + riverOffset;
    return { x: round(t * cosR - bend * sinR), y: round(t * sinR + bend * cosR) };
  });

  // Rail: clean corridor line across the campus at an independent seeded angle.
  const railAngle = riverAngle + Math.PI * (0.28 + next() * 0.44);
  const railOffset = (next() - 0.5) * 1100;
  const cosL = Math.cos(railAngle), sinL = Math.sin(railAngle);
  const railPoints = [-span, 0, span].map(t => ({
    x: round(t * cosL - railOffset * sinL),
    y: round(t * sinL + railOffset * cosL),
  }));

  // Roads: two orthogonal-ish arterial avenues with seeded offsets.
  const roadOffsetA = Math.round((next() - 0.5) * 4) * DISTRICT_SPACING + DISTRICT_SPACING / 2;
  const roadOffsetB = Math.round((next() - 0.5) * 4) * DISTRICT_SPACING - DISTRICT_SPACING / 2;
  const roads: DecorativePath[] = [
    { kind: 'road', decorative: true, points: [{ x: -span, y: roadOffsetA }, { x: span, y: roadOffsetA }] },
    { kind: 'road', decorative: true, points: [{ x: roadOffsetB, y: -span }, { x: roadOffsetB, y: span }] },
  ];

  return {
    roads,
    rail: { kind: 'rail', decorative: true, points: railPoints },
    river: { kind: 'river', decorative: true, points: riverPoints },
  };
}

/** Places every component not already anchored: a seeded force layout with anchored neighbours fixed, then the free district slot nearest its strongest neighbour. Returns all anchors and each district's used slots. */
export function placeNewComponents(
  document: LayoutDocument,
  fixed: Map<string, ComponentAnchor>,
  nextLots: Record<string, LotAnchor>,
  districtMap: Map<string, DistrictAnchor>,
  seed: string,
  tidy: boolean,
  step: number,
): { anchorsMap: Map<string, ComponentAnchor>; occupiedSlots: Map<string, Set<number>> } {
  const byId = new Map(document.components.map(c => [c.id, c]));

  // 3. Build symmetric edge weights between components.
  const weights = new Map<string, Map<string, number>>();
  const addWeight = (a: string, b: string, w: number) => {
    let inner = weights.get(a);
    if (!inner) weights.set(a, inner = new Map());
    inner.set(b, (inner.get(b) ?? 0) + w);
  };
  for (const edge of document.edges) {
    if (edge.from === edge.to || !byId.has(edge.from) || !byId.has(edge.to)) continue;
    const w = Math.max(1, edge.evidence.length);
    addWeight(edge.from, edge.to, w);
    addWeight(edge.to, edge.from, w);
  }

  // 4. Seeded force layout for new components with existing neighbours fixed.
  const newComponents = document.components.filter(c => !fixed.has(c.id)).sort((a, b) => a.id.localeCompare(b.id));
  const simPos = new Map<string, { x: number; y: number }>();
  for (const [id, anchor] of fixed) simPos.set(id, { x: anchor.x, y: anchor.y });

  for (const comp of newComponents) {
    const center = districtCenter(districtMap.get(districtOf(comp))!.index);
    const r = mulberry32(hashSeed(`${seed}:${comp.id}`));
    simPos.set(comp.id, {
      x: center.x + (r() - 0.5) * SLOT_SPACING,
      y: center.y + (r() - 0.5) * SLOT_SPACING,
    });
  }

  if (newComponents.length > 0) {
    const allIds = [...simPos.keys()];
    for (let iter = 0; iter < 40; iter++) {
      const cool = 1 - iter / 40;
      const forces = new Map<string, { fx: number; fy: number }>();
      for (const comp of newComponents) forces.set(comp.id, { fx: 0, fy: 0 });

      for (const comp of newComponents) {
        const p = simPos.get(comp.id)!;
        const f = forces.get(comp.id)!;
        const center = districtCenter(districtMap.get(districtOf(comp))!.index);
        // Gentle attraction toward own district center.
        f.fx += (center.x - p.x) * 0.08;
        f.fy += (center.y - p.y) * 0.08;

        // Attraction to connected neighbours.
        const neighbours = weights.get(comp.id);
        if (neighbours) {
          for (const [nId, w] of neighbours) {
            const np = simPos.get(nId);
            if (!np) continue;
            const k = 0.06 * Math.log2(1 + w);
            f.fx += (np.x - p.x) * k;
            f.fy += (np.y - p.y) * k;
          }
        }

        // Short-range repulsion from nearby components.
        for (const otherId of allIds) {
          if (otherId === comp.id) continue;
          const op = simPos.get(otherId)!;
          const dx = p.x - op.x;
          const dy = p.y - op.y;
          const distSq = dx * dx + dy * dy;
          const maxDist = SLOT_SPACING * 2.5;
          if (distSq < maxDist * maxDist) {
            const dist = Math.max(1, Math.sqrt(distSq));
            const push = ((maxDist - dist) / maxDist) * SLOT_SPACING * 0.35;
            f.fx += (dx / dist) * push;
            f.fy += (dy / dist) * push;
          }
        }
      }

      for (const comp of newComponents) {
        const p = simPos.get(comp.id)!;
        const f = forces.get(comp.id)!;
        const mag = Math.hypot(f.fx, f.fy);
        const maxStep = SLOT_SPACING * 0.5 * cool;
        if (mag > 0) {
          const scale = Math.min(mag, maxStep) / mag;
          p.x += f.fx * scale;
          p.y += f.fy * scale;
        }
      }
    }
  }

  // 5. Assign each new component to a free slot in its district, nearest its strongest neighbour.
  const occupiedSlots = new Map<string, Set<number>>();
  const occupy = (districtId: string, slot: number) => {
    let set = occupiedSlots.get(districtId);
    if (!set) occupiedSlots.set(districtId, set = new Set());
    set.add(slot);
  };
  for (const anchor of fixed.values()) occupy(anchor.district, anchor.slot);
  for (const lot of Object.values(nextLots)) occupy(lot.district, lot.slot);

  const strongestNeighbour = (id: string, pool: Map<string, ComponentAnchor>) => {
    const neighbours = weights.get(id);
    if (!neighbours) return null;
    let best: { anchor: ComponentAnchor; weight: number } | null = null;
    for (const [nId, weight] of neighbours) {
      const anchor = pool.get(nId);
      if (!anchor) continue;
      if (!best || weight > best.weight || (weight === best.weight && nId < best.anchor.id)) {
        best = { anchor, weight };
      }
    }
    return best;
  };

  // Place components with strongest fixed neighbours first so they claim their nearest free slot.
  const orderedNew = [...newComponents].sort((a, b) => {
    const wa = strongestNeighbour(a.id, fixed)?.weight ?? 0;
    const wb = strongestNeighbour(b.id, fixed)?.weight ?? 0;
    return wb - wa || a.id.localeCompare(b.id);
  });

  const activeCountByDistrict = new Map<string, number>();
  for (const comp of document.components) {
    const d = districtOf(comp);
    activeCountByDistrict.set(d, (activeCountByDistrict.get(d) ?? 0) + 1);
  }

  const anchorsMap = new Map<string, ComponentAnchor>(fixed);
  for (const comp of orderedNew) {
    const districtId = districtOf(comp);
    const district = districtMap.get(districtId)!;
    const center = districtCenter(district.index);
    const used = occupiedSlots.get(districtId) ?? new Set<number>();
    const maxUsed = used.size ? Math.max(...used) : -1;
    const capacity = tidy
      ? (activeCountByDistrict.get(districtId) ?? 1)
      : Math.max(MIN_DISTRICT_SLOTS, (used.size + 1) * 2, maxUsed + 2);
    const forceTarget = simPos.get(comp.id)!;
    const neighbour = strongestNeighbour(comp.id, fixed) ?? strongestNeighbour(comp.id, anchorsMap);

    let bestSlot = 0;
    let bestPrimary = Infinity;
    let bestSecondary = Infinity;
    for (let s = 0; s < capacity; s++) {
      if (used.has(s)) continue;
      const pos = slotPosition(center.x, center.y, s);
      const primary = neighbour
        ? Math.hypot(pos.x - neighbour.anchor.x, pos.y - neighbour.anchor.y)
        : Math.hypot(pos.x - forceTarget.x, pos.y - forceTarget.y);
      const secondary = Math.hypot(pos.x - forceTarget.x, pos.y - forceTarget.y);
      if (
        primary < bestPrimary - 1e-6 ||
        (Math.abs(primary - bestPrimary) <= 1e-6 && secondary < bestSecondary - 1e-6)
      ) {
        bestSlot = s;
        bestPrimary = primary;
        bestSecondary = secondary;
      }
    }
    const pos = slotPosition(center.x, center.y, bestSlot);
    occupy(districtId, bestSlot);
    anchorsMap.set(comp.id, {
      id: comp.id,
      name: comp.name,
      district: districtId,
      slot: bestSlot,
      x: pos.x,
      y: pos.y,
      first_seen_step: step,
    });
  }

  return { anchorsMap, occupiedSlots };
}
