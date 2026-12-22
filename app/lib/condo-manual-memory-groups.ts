import { distanceMeters } from "./google-manual-search";

export type CondoMemoryPoint = { lat: number; lng: number };
type Group = { id: string; idxs: number[] };
type PositionedGroup = { group: Group; points: CondoMemoryPoint[] };
const MAX_DISTANCE_METERS = 4;

export function getManualCondoPoint(
  row: {
    manualMemoryCoordinates?: CondoMemoryPoint | null;
    source?: string;
    status?: string;
    lat?: number | null;
    lng?: number | null;
  } | null | undefined,
  hasLocalConfirmation = false,
): CondoMemoryPoint | null {
  if (!row) return null;
  const point = row.manualMemoryCoordinates !== undefined
    ? row.manualMemoryCoordinates
    // Older processing results used CONFIRMADO for exact manual memory hits.
    : !hasLocalConfirmation && row.status === "CONFIRMADO" &&
        (row.source === "MEMORY" || row.source === "NATIONAL_MANUAL_MEMORY")
      ? row
      : null;
  const { lat, lng } = point ?? {};
  if (typeof lat !== "number" || typeof lng !== "number" ||
      !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return null;
  }
  return { lat, lng };
}

export function readCondoGroupMembers(id: string): number[] {
  const match = /^condo_(?:component|memory):\d+:(\d+(?:_\d+)*)$/.exec(id);
  return match ? match[1].split("_").map(Number) : [];
}

export function groupCondosByManualMemory(
  groups: Group[],
  getPoint: (idx: number) => CondoMemoryPoint | null,
  protectedIdxs: ReadonlySet<number>,
): Group[] {
  const result: { group: Group }[] = [];
  const clusters: PositionedGroup[] = [];
  const isWithinLimit = (a: CondoMemoryPoint, b: CondoMemoryPoint) =>
    distanceMeters(a, b) <= MAX_DISTANCE_METERS;

  // Existing groups are kept intact. A spatial merge requires saved points
  // for every member, all within the limit before and after the merge.
  for (const group of groups) {
    const points: CondoMemoryPoint[] = [];
    for (const idx of group.idxs) {
      const point = protectedIdxs.has(idx) ? null : getPoint(idx);
      if (!point || !points.every((other) => isWithinLimit(point, other))) break;
      points.push(point);
    }
    if (points.length !== group.idxs.length) {
      result.push({ group });
      continue;
    }

    const cluster = clusters.find((candidate) =>
      points.every((point) => candidate.points.every((other) => isWithinLimit(point, other)))
    );
    if (!cluster) {
      const candidate = { group, points };
      clusters.push(candidate);
      result.push(candidate);
      continue;
    }
    const idxs = [...cluster.group.idxs, ...group.idxs].sort((a, b) => a - b);
    cluster.group = { id: `condo_memory:${idxs[0]}:${idxs.join("_")}`, idxs };
    cluster.points.push(...points);
  }

  return result.map(({ group }) => group);
}
