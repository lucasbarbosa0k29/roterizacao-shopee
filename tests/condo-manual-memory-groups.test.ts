import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getManualCondoPoint,
  groupCondosByManualMemory,
  readCondoGroupMembers,
} from "../app/lib/condo-manual-memory-groups";

const north = (meters: number) => ({ lat: (meters / 6371000) * 180 / Math.PI, lng: -49.25 });
const single = (idx: number) => ({ id: `single_${idx}`, idxs: [idx] });

test("groups saved points at the same position and up to 4 meters", () => {
  const points = [north(0), north(0), north(4), north(4.01)];
  const groups = groupCondosByManualMemory(
    points.map((_, idx) => single(idx)), (idx) => points[idx], new Set(),
  );
  assert.deepEqual(groups.map(({ idxs }) => idxs), [[0, 1, 2], [3]]);
  assert.deepEqual(readCondoGroupMembers(groups[0].id), [0, 1, 2]);
});

test("checks all members of both groups before any merge", () => {
  const points = [north(0), north(3), north(6), north(9)];
  const existing = { id: "condo_component:0:0_1", idxs: [0, 1] };
  const groups = groupCondosByManualMemory(
    [existing, single(2), single(3)], (idx) => points[idx], new Set(),
  );
  assert.deepEqual(groups, [existing, { id: "condo_memory:2:2_3", idxs: [2, 3] }]);
});

test("retains legacy groups when memory is missing or their diameter exceeds 4 meters", () => {
  const points = [north(0), north(27), north(10), null, north(10), north(10)];
  const oldGroups = [
    { id: "condo_component:0:0_1", idxs: [0, 1] },
    { id: "auto_existing", idxs: [2, 3] },
    single(4), single(5),
  ];
  const groups = groupCondosByManualMemory(oldGroups, (idx) => points[idx], new Set([4]));
  assert.deepEqual(groups, oldGroups);
});

test("uses stored manual coordinates and recognizes older confirmed memory hits", () => {
  const saved = north(0);
  const automatic = { source: "MEMORY", status: "OK", ...north(2) };
  const legacy = { source: "MEMORY", status: "CONFIRMADO", ...saved };

  assert.deepEqual(getManualCondoPoint({ ...automatic, manualMemoryCoordinates: saved }), saved);
  assert.deepEqual(getManualCondoPoint(legacy), saved);
  assert.deepEqual(getManualCondoPoint({ ...legacy, source: "NATIONAL_MANUAL_MEMORY" }), saved);
  assert.equal(getManualCondoPoint(automatic), null);
  assert.equal(getManualCondoPoint({ ...legacy, source: "MEMORY_APPROX" }), null);
  assert.equal(getManualCondoPoint(legacy, true), null);
  assert.equal(getManualCondoPoint({ ...legacy, manualMemoryCoordinates: null }), null);
  assert.equal(getManualCondoPoint({ manualMemoryCoordinates: { lat: NaN, lng: 0 } }), null);
});
