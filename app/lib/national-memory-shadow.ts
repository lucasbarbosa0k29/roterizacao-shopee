import type { PrismaClient } from "@prisma/client";
import { catalogVersion, prepareNationalMemoryKey, type NationalAddressInput, type PostalReference } from "./national-address-memory";
import { NATIONAL_MEMORY_V1_PREFIX, readNationalMemoryUf } from "./national-memory-settings";

type ReadExact = (keys: string[]) => Promise<ReadonlyArray<{ key: string; createdBy: string | null }>>;
type ShadowOptions = { postalReference?: PostalReference; readExact?: ReadExact };

export function nationalInputFromProcessRow(row: Record<string, unknown> | null): NationalAddressInput {
  const supplied = row?.nationalMemoryEvidence;
  const evidence = supplied && typeof supplied === "object" ? supplied as Record<string, unknown> : undefined;
  return {
    city: evidence?.city ?? row?.city,
    uf: evidence?.uf ?? (row ? readNationalMemoryUf(row) : undefined),
    cep: evidence?.cep ?? row?.cep,
    address: row?.original,
    neighborhood: row?.bairro,
    complement: evidence?.complement ?? row?.complemento ?? row?.compl ?? row?.comp ?? row?.complement,
  };
}

export function readNationalMemoryExact(delegate: Pick<PrismaClient["addressMemory"], "findMany">, keys: string[]) {
  return delegate.findMany({
    where: { key: { in: keys, startsWith: NATIONAL_MEMORY_V1_PREFIX } },
    select: { key: true, createdBy: true },
  });
}

const conflictReasons = new Set(["uf_conflict", "city_uf_conflict", "cep_conflict", "postal_reference_conflict"]);

function rawForm(row: NationalAddressInput) {
  return JSON.stringify([row.address, row.neighborhood, row.cep, row.complement].map((part) =>
    typeof part === "string" || typeof part === "number" ? part : null,
  ));
}

export async function collectNationalMemoryShadow(rows: readonly NationalAddressInput[], options: ShadowOptions = {}) {
  const started = performance.now();
  const before = process.memoryUsage();
  const metrics = {
    catalogVersion, rows: rows.length, identified: 0, ambiguous: 0, conflicts: 0,
    inconclusive: 0, generatedKeys: 0, ineligible: 0, uniqueKeys: 0, possibleCollisions: 0,
    conflictingIdentities: 0, potentialHitRows: 0, potentialManualHitRows: 0, databaseQueries: 0,
    lookupStatus: "not_configured" as "not_configured" | "no_keys" | "ok" | "failed",
    reasons: {} as Record<string, number>, elapsedMs: 0, heapUsedDeltaBytes: 0, rssDeltaBytes: 0,
  };
  const municipalityCodes = new Set<string>();
  const entries = new Map<string, { identity: string; raw: string; rows: number }>();
  const variants = new Set<string>();
  const collisions = new Set<string>();

  for (const row of rows) {
    const result = prepareNationalMemoryKey(row, options.postalReference);
    if (result.resolution.status === "resolved") {
      ++metrics.identified;
      municipalityCodes.add(result.resolution.municipality.code);
    } else {
      ++metrics.inconclusive;
      if (result.resolution.reason === "homonym") ++metrics.ambiguous;
      if (conflictReasons.has(result.resolution.reason)) ++metrics.conflicts;
    }

    if (result.key === null) {
      ++metrics.ineligible;
      metrics.reasons[result.reason] = (metrics.reasons[result.reason] ?? 0) + 1;
      continue;
    }

    ++metrics.generatedKeys;
    const raw = rawForm(row);
    const first = entries.get(result.key);
    if (!first) entries.set(result.key, { identity: result.identity, raw, rows: 1 });
    else {
      ++first.rows;
      if (first.raw !== raw) variants.add(result.key);
      if (first.identity !== result.identity) collisions.add(result.key);
    }
  }

  const keys = Array.from(entries.keys()).filter((key) => !collisions.has(key));
  metrics.uniqueKeys = entries.size;
  metrics.conflictingIdentities = collisions.size;
  metrics.possibleCollisions = new Set([...variants, ...collisions]).size;

  if (options.readExact) {
    metrics.lookupStatus = "no_keys";
    if (keys.length) {
      ++metrics.databaseQueries;
      try {
        const hits = await options.readExact(keys);
        const counted = new Set<string>();
        for (const hit of hits) {
          const entry = entries.get(hit.key);
          if (!entry || collisions.has(hit.key) || counted.has(hit.key)) continue;
          counted.add(hit.key);
          metrics.potentialHitRows += entry.rows;
          if (hit.createdBy) metrics.potentialManualHitRows += entry.rows;
        }
        metrics.lookupStatus = "ok";
      } catch {
        metrics.lookupStatus = "failed";
      }
    }
  }

  const after = process.memoryUsage();
  return {
    ...metrics,
    distinctMunicipalities: municipalityCodes.size,
    elapsedMs: performance.now() - started,
    heapUsedDeltaBytes: after.heapUsed - before.heapUsed,
    rssDeltaBytes: after.rss - before.rss,
  };
}
