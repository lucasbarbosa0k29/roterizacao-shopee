import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { resolveMunicipality } from "./national-address-memory";
import { isShopeeGpsCity } from "./shopee-gps-scope";
import type { ShopeeMainPosition } from "./shopee-sheet-gps";

type Point = { lat: number; lng: number };
type Block = [offset: number, length: number, west: number, south: number, east: number, north: number];
type Manifest = { version: number; scale: number; municipalities: Record<string, Block> };
const directory = path.join(process.cwd(), "data", "localfirst", "shopee-gps-municipalities");
const maxShapeBytes = 8 * 1024 * 1024;
// Small shifts in the cartographic boundary or the sheet GPS should not decide the municipality.
const boundaryMarginM = 125;
let index: Manifest | null | undefined;
const shapes = new Map<string, Buffer>();
let cachedBytes = 0;

export function resolveNationalShopeeGpsMunicipality(city: string, uf: unknown) {
  const resolution = resolveMunicipality({ city, uf });
  if (resolution.status !== "resolved") return null;
  const municipality = resolution.municipality;
  if (municipality.uf === "GO" && isShopeeGpsCity(municipality.name)) return null;
  const withoutUf = resolveMunicipality({ city: municipality.name });
  const cityLabel = withoutUf.status === "inconclusive" ? municipality.name + "/" + municipality.uf : municipality.name;
  return { ...municipality, cityLabel };
}

function loadIndex() {
  if (index === undefined) {
    try {
      const parsed: Manifest = JSON.parse(fs.readFileSync(path.join(directory, "municipalities.json"), "utf8"));
      index = parsed.version === 1 && parsed.scale === 100_000 && parsed.municipalities ? parsed : null;
    } catch {
      index = null;
    }
  }
  return index;
}

function readShape(code: string, offset: number, length: number) {
  const cached = shapes.get(code);
  if (cached) {
    shapes.delete(code);
    shapes.set(code, cached);
    return cached;
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) ||
      length < 1 || length > maxShapeBytes) throw new Error("Invalid municipality block");

  const fd = fs.openSync(path.join(directory, "municipalities.pack"), "r");
  const buffer = Buffer.alloc(length);
  try {
    if (fs.readSync(fd, buffer, 0, length, offset) !== length) throw new Error("Incomplete municipality block");
  } finally {
    fs.closeSync(fd);
  }
  const shape = gunzipSync(buffer, { maxOutputLength: maxShapeBytes });
  while (cachedBytes + shape.length > maxShapeBytes) {
    const [oldest, buffer] = shapes.entries().next().value!;
    shapes.delete(oldest);
    cachedBytes -= buffer.length;
  }
  shapes.set(code, shape);
  cachedBytes += shape.length;
  return shape;
}

function safelyInside(shape: Buffer, point: Point, scale: number, marginM: number) {
  let offset = 0;
  const read = () => {
    const value = shape.readInt32LE(offset);
    offset += 4;
    return value;
  };
  const rings = read();
  if (rings < 1 || rings > shape.length / 36) return false;
  const x = point.lng * scale;
  const y = point.lat * scale;
  const xMeters = 111_195 * Math.cos(point.lat * Math.PI / 180) / scale;
  const yMeters = 111_195 / scale;
  const xMargin = marginM / xMeters;
  const yMargin = marginM / yMeters;
  let inside = false;

  for (let ring = 0; ring < rings; ring++) {
    const points = read();
    if (points < 4 || points > (shape.length - offset) / 8) return false;
    const startX = read(), startY = read();
    let ax = startX, ay = startY;
    for (let i = 1; i < points; i++) {
      const bx = ax + read(), by = ay + read();
      // Even-odd across every Shapefile ring handles islands and interior holes.
      if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) inside = !inside;
      if (x >= Math.min(ax, bx) - xMargin && x <= Math.max(ax, bx) + xMargin &&
          y >= Math.min(ay, by) - yMargin && y <= Math.max(ay, by) + yMargin) {
        const left = (ax - x) * xMeters;
        const bottom = (ay - y) * yMeters;
        const dx = (bx - ax) * xMeters;
        const dy = (by - ay) * yMeters;
        const lengthSquared = dx * dx + dy * dy;
        const t = lengthSquared ? Math.max(0, Math.min(1, -(left * dx + bottom * dy) / lengthSquared)) : 0;
        if (Math.hypot(left + t * dx, bottom + t * dy) <= marginM) return false;
      }
      ax = bx;
      ay = by;
    }
    if (ax !== startX || ay !== startY) return false;
  }
  return inside && offset === shape.length;
}

function assessMunicipalPosition(code: string, lat: unknown, lng: unknown, marginM: number):
  { position: ShopeeMainPosition; reason?: never } | { position?: never; reason: "INVALID_COORDINATES" | "CITY_UNVERIFIED" | "CITY_CONFLICT" } {
  if (typeof lat !== "number" || typeof lng !== "number" || !Number.isFinite(lat) || !Number.isFinite(lng) ||
      Math.abs(lat) > 90 || Math.abs(lng) > 180 || lng === 0) return { reason: "INVALID_COORDINATES" };

  const manifest = loadIndex();
  const block = manifest?.municipalities[code];
  if (!manifest || !block) return { reason: "CITY_UNVERIFIED" };
  const [offset, length, west, south, east, north] = block;
  if (lng < west || lng > east || lat < south || lat > north) return { reason: "CITY_CONFLICT" };

  try {
    if (safelyInside(readShape(code, offset, length), { lat, lng }, manifest.scale, marginM)) {
      return { position: { lat, lng, quality: "CITY_ONLY", distanceM: null } };
    }
    return { reason: "CITY_CONFLICT" };
  } catch {
    return { reason: "CITY_UNVERIFIED" };
  }
}

export function assessNationalShopeeGps(code: string, lat: unknown, lng: unknown) {
  return assessMunicipalPosition(code, lat, lng, boundaryMarginM);
}

export function isInsideNationalMunicipality(code: string, lat: number, lng: number) {
  // A manually placed pin may legitimately be close to a municipal boundary.
  return !!assessMunicipalPosition(code, lat, lng, 0).position;
}
