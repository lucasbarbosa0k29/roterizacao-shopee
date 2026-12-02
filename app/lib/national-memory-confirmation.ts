import { createHmac, timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { NationalAddressInput } from "./national-address-memory";
import { prepareNationalManualMemory, type NationalMemoryCandidate } from "./national-memory-pilot";
import { NATIONAL_MEMORY_V1_PREFIX } from "./national-memory-settings";

type Row = { original?: unknown; city?: unknown; bairro?: unknown; cep?: unknown; nationalMemoryImport?: unknown };
type Owner = { jobId: string; userId: string };
type Confirmation = { key: string; index: number; signature: string };

function sign(parts: unknown[]) {
  const secret = process.env.NEXTAUTH_SECRET;
  return secret ? createHmac("sha256", secret).update(JSON.stringify(parts)).digest("hex") : null;
}

function matches(signature: unknown, parts: unknown[]) {
  const expected = sign(parts);
  return expected !== null && typeof signature === "string" && /^[a-f0-9]{64}$/u.test(signature) &&
    timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"));
}

function importParts(owner: Owner, index: number, row: Row, candidate: NationalMemoryCandidate) {
  return ["national-memory/import/v1", owner.userId, owner.jobId, index, row.original, row.city, row.bairro, row.cep,
    candidate.key, candidate.identity, candidate.municipalityCode];
}

export function attestNationalMemoryImport<T extends Row>(row: T, input: NationalAddressInput, owner: Owner, index: number): T {
  if (!process.env.NEXTAUTH_SECRET) return row;
  const candidate = prepareNationalManualMemory(input);
  if ("status" in candidate) return row;
  const signature = sign(importParts(owner, index, row, candidate));
  return { ...row, nationalMemoryImport: { ...candidate, signature } };
}

export function verifiedNationalMemoryImport(row: Row | null, owner: Owner, index: number): NationalMemoryCandidate | null {
  const proof = row?.nationalMemoryImport as (NationalMemoryCandidate & { signature?: unknown }) | undefined;
  if (!row || !proof || typeof proof.key !== "string" || typeof proof.identity !== "string" ||
      typeof proof.municipalityCode !== "string" || !matches(proof.signature, importParts(owner, index, row, proof))) {
    return null;
  }
  return proof;
}

function confirmationParts(owner: Owner, index: number, key: string, address: string, city: string) {
  return ["national-memory/manual-confirmation/v1", owner.userId, owner.jobId, index, key, address.trim(), city.trim()];
}

// Issued only for a processed row with a verified import proof. The browser can't
// change the key/address or move this reference to another user's job in history.
export function issueNationalMemoryConfirmation(owner: Owner, index: number, candidate: NationalMemoryCandidate, row: Row) {
  if (typeof row.original !== "string" || typeof row.city !== "string") return null;
  const signature = sign(confirmationParts(owner, index, candidate.key, row.original, row.city));
  return signature && { key: candidate.key, index, signature } satisfies Confirmation;
}

export function verifiedNationalMemoryConfirmation(proof: unknown, owner: Owner, address: string, city: string) {
  if (!proof || typeof proof !== "object" || !owner.jobId) return null;
  const { key, index, signature } = proof as Partial<Confirmation>;
  if (typeof key !== "string" || !key.startsWith(NATIONAL_MEMORY_V1_PREFIX) ||
      typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 ||
      !matches(signature, confirmationParts(owner, index, key, address, city))) return null;
  return key;
}

export async function getNationalMemoryTerritoryCheck() {
  const { isInsideNationalMunicipality } = await import("./shopee-gps-national-territory");
  return (key: string, { lat, lng }: { lat: number; lng: number }) => {
    if (!key.startsWith(NATIONAL_MEMORY_V1_PREFIX)) return false;
    const code = key.slice(NATIONAL_MEMORY_V1_PREFIX.length).split(":", 1)[0];
    return /^\d{7}$/u.test(code) && isInsideNationalMunicipality(code, lat, lng);
  };
}

export async function saveNationalManualMemory(
  memory: Pick<PrismaClient["addressMemory"], "createMany" | "updateMany">,
  data: { key: string; lat: number; lng: number; createdBy: string },
) {
  // AddressMemory.key is unique. Concurrent confirmations cannot insert duplicates.
  if ((await memory.createMany({ data, skipDuplicates: true })).count) return "created";
  const { key, lat, lng } = data;
  // Only an exact repeat is idempotent. A conflicting coordinate quarantines the
  // key permanently until reviewed, by clearing the manual-read eligibility marker.
  const conflict = await memory.updateMany({
    where: { key, createdBy: { not: null }, OR: [{ lat: { not: lat } }, { lng: { not: lng } }] },
    data: { createdBy: null },
  });
  return conflict.count ? "conflict" : "unchanged";
}
