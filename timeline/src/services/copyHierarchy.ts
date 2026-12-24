/** The arcs an event's metadata places it in: `arcId`, and the older `arc_ids`. */
export function arcsOfEvent(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== 'object') return [];
  const { arcId, arc_ids: arcIds } = metadata as { arcId?: unknown; arc_ids?: unknown };
  return [arcId, ...(Array.isArray(arcIds) ? arcIds : [])].filter(
    (id): id is string => typeof id === 'string' && id !== ''
  );
}

/**
 * The arcs a selection of events needs: those the events are in, and those above them. `parents` holds
 * every arc of the graph and its parent. An event taken without its arc would name an arc its new
 * graph or document does not hold.
 */
export function arcsNeededBy(
  eventMetadata: Iterable<unknown>,
  parents: ReadonlyMap<string, string | null>
): Set<string> {
  const needed = new Set<string>();
  for (const metadata of eventMetadata) {
    for (const arcId of arcsOfEvent(metadata)) {
      let id: string | null = arcId;
      while (id !== null && parents.has(id) && !needed.has(id)) {
        needed.add(id);
        id = parents.get(id) ?? null;
      }
    }
  }
  return needed;
}

/** What a link that records no confidence is read as, here as everywhere. */
export const UNSTATED_LINK_CONFIDENCE = 0.7;

/** Whether a link is at least as sure as a copy asks for. */
export function isSureEnough(confidence: unknown, minConfidence = 0): boolean {
  return (typeof confidence === 'number' ? confidence : UNSTATED_LINK_CONFIDENCE) >= minConfidence;
}

/** Where an arc stands in the hierarchy of a copy that did not take every arc. */
export interface ArcPlacement {
  parent: string | null;
  level: number;
}

/**
 * The arcs of a partial copy whose place changes (#35).
 *
 * An arc whose parent was not copied would name an arc the copy does not hold, and the copy's own
 * export would be refused on import (`ORPHAN_REFERENCE`). Such an arc becomes a top-level arc (no
 * parent, level 0), and the arcs copied beneath it follow it down: each takes its parent's new level
 * plus one. Arcs whose chain to the top is whole are left exactly as they are, so they are not in the
 * result.
 *
 * `arcs`: every arc that was copied, with the parent and level it had in the source.
 */
export function arcPlacementsOfCopy(
  arcs: ReadonlyArray<{ id: string; parent: string | null; level: number }>
): Map<string, ArcPlacement> {
  const copied = new Map(arcs.map((arc) => [arc.id, arc]));
  const changed = new Map<string, ArcPlacement>();

  // The arc at the top of an arc's copied chain, and how many steps down from it the arc is. A chain
  // that loops is cut where it returns, so a corrupt source cannot make this run for ever.
  const topOf = (id: string): { top: string; depth: number } => {
    const seen = new Set<string>([id]);
    let current = id;
    let depth = 0;
    for (;;) {
      const parent = copied.get(current)?.parent ?? null;
      if (parent === null || !copied.has(parent) || seen.has(parent)) return { top: current, depth };
      seen.add(parent);
      current = parent;
      depth += 1;
    }
  };

  for (const arc of arcs) {
    const { top, depth } = topOf(arc.id);
    const top_ = copied.get(top);
    const lost = top_ !== undefined && top_.parent !== null && !copied.has(top_.parent);
    if (!lost) continue;
    changed.set(arc.id, { parent: depth === 0 ? null : arc.parent, level: depth });
  }
  return changed;
}

/**
 * An arc's data with its new place: the level, the parent (null: none), and `metadata.parentArcId`
 * removed when there is no parent and set when there is one. The one function both the head path and
 * the live-node path of `CopyVersioning` use, so they cannot drift apart, and the same rule the live
 * copy applies to its nodes.
 */
export function placedArcData<T extends { level?: unknown; metadata?: unknown; parent_arc_id?: unknown }>(
  data: T,
  placement: ArcPlacement
): T {
  const metadata: Record<string, unknown> = { ...((data.metadata as Record<string, unknown> | undefined) ?? {}) };
  if (placement.parent === null) delete metadata.parentArcId;
  else metadata.parentArcId = placement.parent;
  return { ...data, level: placement.level, parent_arc_id: placement.parent, metadata };
}
