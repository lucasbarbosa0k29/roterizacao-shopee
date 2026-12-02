import type { PrismaClient } from "@prisma/client";
import pilotPostalFixtures from "../../experiments/national-address-memory/postal-fixtures.json";
import { createPostalReference, municipalities, prepareNationalMemoryKey, type NationalAddressInput, type PostalReference } from "./national-address-memory";
import { NATIONAL_MEMORY_V1_PREFIX, nationalMemoryUsesLocalDatabase } from "./national-memory-settings";

const protectedMunicipalities = new Set(["5208707", "5201405", "5221403", "5209705"]);
const knownMunicipalities = new Set(municipalities.map(({ code }) => code));
const pilotPostalReference = createPostalReference(pilotPostalFixtures);

export function getNationalMemoryReadPilotCodes() {
  if (process.env.ROTTA_NATIONAL_MEMORY_READ_PILOT !== "1" || !nationalMemoryUsesLocalDatabase()) return null;
  const configured = (process.env.ROTTA_NATIONAL_MEMORY_PILOT_IBGE ?? "").split(",").map((code) => code.trim());
  if (!configured.every((code) => knownMunicipalities.has(code))) return null;
  const allowed = new Set(configured.filter((code) => !protectedMunicipalities.has(code)));
  return allowed.size ? allowed : null;
}

type StoredMemory = { key: string; createdBy: string | null; lat: number; lng: number };
type ReadExact = (keys: string[]) => Promise<ReadonlyArray<StoredMemory>>;
type Point = { lat: number; lng: number };
type Outcome =
  | { status: "manual_match"; municipalityCode: string; source: "NATIONAL_MANUAL_MEMORY"; coordinates: Point }
  | { status: "ineligible"; reason: string }
  | { status: "miss" | "conflict" | "invalid_record" | "unavailable"; municipalityCode: string };

export function readPilotNationalManualRecords(
  delegate: Pick<PrismaClient["addressMemory"], "findMany">,
  keys: string[],
) {
  return delegate.findMany({
    where: { key: { in: keys, startsWith: NATIONAL_MEMORY_V1_PREFIX }, createdBy: { not: null } },
    select: { key: true, createdBy: true, lat: true, lng: true },
  });
}

const apartmentMarker = /(?<![\p{L}\p{N}])(?:apartamento|apto\.?|apt\.?|ap\.)(?=\s|:|[0-9]|,|$)/gu;
const houseMarker = /(?<![\p{L}\p{N}])casa(?=\s|:|[0-9]|,|$)/gu;
const unitValue = /^[\s:]*([0-9]{1,6}\p{L}?|\p{L}[0-9]{1,6}|\p{L})(?=$|[\s,;])/u;

function completeUnit(row: NationalAddressInput, strict = false) {
  const full = [row.address, row.complement].filter((part) => typeof part === "string").join(",").normalize("NFC").toLowerCase();
  const hasUnitNumber = (markers: RegExpMatchArray[]) => {
    if (markers.length !== 1) return false;
    const rest = full.slice((markers[0].index ?? 0) + markers[0][0].length);
    const value = unitValue.exec(rest);
    return !!value && !/^0+$/u.test(value[1]) &&
      !/^\s*(?:[0-9/+\-]|(?:e|a|at[eé])\s+[0-9])/u.test(rest.slice(value[0].length));
  };
  const apartments = [...full.matchAll(strict ? /(?<![\p{L}\p{N}])(?:apartamento|apto\.?|apt\.?|ap\.?)(?=\s|:|[0-9]|,|$)/gu : apartmentMarker)];
  if (strict) {
    const blocks = [...full.matchAll(/(?<![\p{L}\p{N}])(?:bloco|torre|bl\.)(?=\s|:|[0-9]|,|$)/gu)];
    const houses = [...full.matchAll(houseMarker)];
    if (blocks.length && (!hasUnitNumber(blocks) || !(apartments.length || houses.length))) return false;
    if (houses.length && !hasUnitNumber(houses)) return false;
  }
  if (apartments.length) return hasUnitNumber(apartments);
  if (/\b(?:bloco|torre)(?=\s|:|[0-9]|,|$)/u.test(full)) return hasUnitNumber([...full.matchAll(houseMarker)]);
  return true;
}

export function validNationalMemoryCoordinates(record: Point) {
  return Number.isFinite(record.lat) && Number.isFinite(record.lng) &&
    Math.abs(record.lat) <= 90 && Math.abs(record.lng) <= 180 && record.lat !== 0 && record.lng !== 0;
}

export type NationalMemoryCandidate = { key: string; identity: string; municipalityCode: string };
type Candidate = NationalMemoryCandidate | { status: "ineligible"; reason: string };

export function prepareNationalManualMemory(
  row: NationalAddressInput,
  postalReference = pilotPostalReference,
  allowedCodes?: ReadonlySet<string>,
): Candidate {
  const result = prepareNationalMemoryKey(row, postalReference);
  if (result.key === null) return { status: "ineligible", reason: result.reason };

  const { municipality, postalStatus } = result.resolution;
  if (protectedMunicipalities.has(municipality.code) || (allowedCodes && !allowedCodes.has(municipality.code))) {
    return { status: "ineligible", reason: "municipality_outside_pilot" };
  }
  if (allowedCodes && postalStatus === "unverified") return { status: "ineligible", reason: "unverified_cep" };
  if (!completeUnit(row, !allowedCodes)) return { status: "ineligible", reason: "incomplete_unit" };

  return { key: result.key, identity: result.identity, municipalityCode: municipality.code };
}

export function readNationalMemoryPilotBatch(
  rows: readonly NationalAddressInput[],
  { allowedCodes, readExact, postalReference = pilotPostalReference }: {
    allowedCodes: ReadonlySet<string>; readExact: ReadExact; postalReference?: PostalReference;
  },
) {
  return readPreparedNationalMemoryBatch(rows.map((row) => prepareNationalManualMemory(row, postalReference, allowedCodes)), readExact);
}

export async function readPreparedNationalMemoryBatch(rows: readonly Candidate[], readExact: ReadExact) {
  const outcomes: Outcome[] = new Array(rows.length);
  const groups = new Map<string, { identity: string; municipalityCode: string; indexes: number[]; ambiguous: boolean }>();
  for (const [index, candidate] of rows.entries()) {
    if ("status" in candidate) {
      outcomes[index] = candidate;
      continue;
    }
    const { key, identity, municipalityCode } = candidate;
    const current = groups.get(key);
    if (current) {
      current.indexes.push(index);
      if (current.identity !== identity) current.ambiguous = true;
    } else {
      groups.set(key, { identity, municipalityCode, indexes: [index], ambiguous: false });
    }
  }

  const keys = [...groups].filter(([, group]) => !group.ambiguous).map(([key]) => key);
  const records = new Map<string, Point | "conflict" | "invalid_record">();
  let unavailable = false;
  if (keys.length) {
    try {
      for (const row of await readExact(keys)) {
        const group = groups.get(row.key);
        if (!group || group.ambiguous || !row.createdBy?.trim()) continue;
        const existing = records.get(row.key);
        if (!validNationalMemoryCoordinates(row)) {
          if (existing !== "conflict") records.set(row.key, existing ? "conflict" : "invalid_record");
        } else if (!existing) {
          records.set(row.key, { lat: row.lat, lng: row.lng });
        } else if (typeof existing === "string" || existing.lat !== row.lat || existing.lng !== row.lng) {
          records.set(row.key, "conflict");
        }
      }
    } catch {
      unavailable = true;
    }
  }

  for (const [key, { ambiguous, municipalityCode, indexes }] of groups) {
    const record = records.get(key);
    const outcome: Outcome = ambiguous ? { status: "conflict", municipalityCode }
      : unavailable ? { status: "unavailable", municipalityCode }
      : typeof record === "string" ? { status: record, municipalityCode }
      : record ? { status: "manual_match", municipalityCode, source: "NATIONAL_MANUAL_MEMORY", coordinates: record }
      : { status: "miss", municipalityCode };
    for (const index of indexes) outcomes[index] = outcome;
  }

  return {
    rows: outcomes,
    metrics: {
      queriedKeys: keys.length,
      databaseQueries: keys.length ? 1 : 0,
      manualHits: outcomes.filter(({ status }) => status === "manual_match").length,
    },
  };
}
