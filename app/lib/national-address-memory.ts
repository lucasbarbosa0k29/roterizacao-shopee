import { createHash } from "node:crypto";
import catalog from "../../experiments/national-address-memory/municipalities.json";
import quarantine from "../../experiments/national-address-memory/parcel-review-quarantine.json";
import { NATIONAL_MEMORY_V1_PREFIX, readNationalMemoryUf } from "./national-memory-settings";

type Municipality = Readonly<{ code: string; name: string; uf: string }>;
export type NationalAddressInput = {
  city?: unknown;
  uf?: unknown;
  cep?: unknown;
  address?: unknown;
  neighborhood?: unknown;
  complement?: unknown;
};
type PostalRecord = Municipality & { cep: string; source: string };
export type PostalReference = ReturnType<typeof createPostalReference>;
type PostalStatus = "conflicting_reference" | "matched" | "unverified" | "missing" | "invalid";
type MunicipalityFailure = "invalid_uf" | "uf_conflict" | "missing_city" | "unknown_city" |
  "city_uf_conflict" | "postal_reference_conflict" | "cep_conflict" | "homonym";
export type MunicipalityResolution =
  | { status: "inconclusive"; reason: MunicipalityFailure; postalStatus: PostalStatus }
  | { status: "resolved"; municipality: Municipality; evidence: string[]; postalStatus: PostalStatus };

export const catalogVersion = catalog.version;

export const municipalities: readonly Municipality[] = Object.freeze(catalog.municipalities.map(([code, name, uf]) =>
  Object.freeze({ code, name, uf }),
));

function normalizeName(value: string) {
  return value.normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[’‘ʼ]/gu, "'")
    .replace(/[\u2010\u2011-]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

const byName = new Map<string, Municipality[]>();
const byCode = new Map<string, Municipality>();
const knownUfs = new Set<string>();
for (const municipality of municipalities) {
  const name = normalizeName(municipality.name);
  const sameName = byName.get(name) ?? [];
  sameName.push(municipality);
  byName.set(name, sameName);
  byCode.set(municipality.code, municipality);
  knownUfs.add(municipality.uf);
}

export function normalizeCep(value: unknown): string | null {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 1 || value > 99999999) return null;
    value = String(value).padStart(8, "0");
  }
  if (typeof value !== "string") return null;
  const match = /^([0-9]{5})-?([0-9]{3})$/u.exec(value.trim());
  if (!match) return null;
  const cep = match[1] + match[2];
  return cep === "00000000" ? null : cep;
}

function isMissing(value: unknown) {
  return value == null || (typeof value === "string" && !value.trim());
}

// Only a validated exact-CEP snapshot can supply postal evidence.
// Input fields: { cep, code, name, uf, source }. Retain disagreements across sources.
export function createPostalReference(records: readonly PostalRecord[]) {
  const byCep = new Map<string, Map<Municipality, Set<string>>>();
  for (const { cep, code, name, uf, source } of records) {
    const key = normalizeCep(cep);
    const municipality = byCode.get(code);
    if (!key || !municipality || municipality.uf !== uf ||
        typeof name !== "string" || normalizeName(name) !== normalizeName(municipality.name) ||
        typeof source !== "string" || !source.trim()) {
      throw new Error("Invalid postal reference record");
    }
    const matches = byCep.get(key) ?? new Map<Municipality, Set<string>>();
    const sources = matches.get(municipality) ?? new Set<string>();
    sources.add(source);
    matches.set(municipality, sources);
    byCep.set(key, matches);
  }

  return Object.freeze({
    lookup(cep: string) {
      return Array.from(byCep.get(cep) ?? [], ([municipality, sources]) => ({
        municipality,
        sources: [...sources],
      }));
    },
  });
}

const emptyPostalReference = createPostalReference([]);

export function resolveMunicipality(
  { city, uf, cep }: NationalAddressInput = {},
  postalReference: PostalReference = emptyPostalReference,
): MunicipalityResolution {
  const normalizedCep = normalizeCep(cep);
  const postalMatches = normalizedCep ? postalReference.lookup(normalizedCep) : [];
  const postalStatus: PostalStatus = postalMatches.length > 1 ? "conflicting_reference"
    : postalMatches.length === 1 ? "matched"
    : normalizedCep ? "unverified"
    : isMissing(cep) ? "missing" : "invalid";
  const inconclusive = (reason: MunicipalityFailure): MunicipalityResolution => ({ status: "inconclusive", reason, postalStatus });

  if (Array.isArray(uf) && uf.length > 1) return inconclusive("uf_conflict");
  const explicitUf = typeof uf === "string" ? uf.trim().toUpperCase() : "";
  if (!isMissing(uf) && !knownUfs.has(explicitUf)) return inconclusive("invalid_uf");
  const rawCity = typeof city === "string" ? city.trim() : "";
  const suffix = /^(.*?)\s*(?:[\/,\u2013\u2014-]\s*([a-z]{2})|\(([a-z]{2})\))$/iu.exec(rawCity);
  // Consult the full official name first so a suffix never steals a known name.
  const cityName = byName.has(normalizeName(rawCity)) || !suffix ? rawCity : suffix[1];
  const embeddedUf = suffix && cityName !== rawCity ? (suffix[2] ?? suffix[3]).toUpperCase() : "";
  if (embeddedUf && !knownUfs.has(embeddedUf)) return inconclusive("invalid_uf");
  if (explicitUf && embeddedUf && explicitUf !== embeddedUf) return inconclusive("uf_conflict");
  if (!cityName.trim()) return inconclusive("missing_city");

  const candidates = byName.get(normalizeName(cityName));
  if (!candidates) return inconclusive("unknown_city");
  const evidenceUf = explicitUf || embeddedUf;
  const withinUf = evidenceUf ? candidates.filter((item) => item.uf === evidenceUf) : candidates;
  if (withinUf.length === 0) return inconclusive("city_uf_conflict");
  if (postalMatches.length > 1) return inconclusive("postal_reference_conflict");
  const postalMatch = postalMatches[0];
  if (postalMatch && !withinUf.includes(postalMatch.municipality)) return inconclusive("cep_conflict");

  const municipality = postalMatch?.municipality ?? (withinUf.length === 1 ? withinUf[0] : null);
  if (!municipality) return inconclusive("homonym");
  return {
    status: "resolved",
    municipality,
    evidence: postalMatch ? ["city", ...(evidenceUf ? ["uf"] : []), "cep"]
      : evidenceUf ? ["city", "uf"] : ["city"],
    postalStatus,
  };
}

function normalizeAddressPart(value: unknown) {
  if (typeof value !== "string" || /[\p{Cf}\u0000-\u0008\u000e-\u001f\u007f]/u.test(value)) return "";
  return value.normalize("NFC").toLowerCase().trim().replace(/\s+/gu, " ").replace(/\s*,\s*/gu, ",");
}

const streetPattern = /^(?:rua|r\.?|avenida|av\.?|alameda|travessa|trv?\.?|pra[çc]a|estrada|rodovia|via|viela)\s+([\p{L}\p{N}][^,]*)/u;
const noNumber = /(?<![\p{L}\p{N}])(?:s\s*\/\s*n|sem\s+n[úu]mero)(?=$|[\s,.;])/gu;
const parcelMarker = /(?<![\p{L}\p{N}])(quadra|qd\.?|q\.?)(?=\s|:|[0-9]|,|$)|(?<![\p{L}\p{N}])(lote|lt\.?|l\.?)(?=\s|:|[0-9]|,|$)/gu;
const parcelValue = /^[\s:]*([\p{L}]{0,2}\s*[0-9]{1,6}(?:-?[\p{L}]| [\p{L}](?=$|[,;]))?)(?=$|[\s,;]|\.(?=$|\s))/u;
const addressNumber = /^(?:n(?:\.?[º°]|\.|[úu]mero|ro\.?)\s*:?\s*)?([0-9]{1,6}\p{L}?)(?=$|[;\s])/u;
const numberMarker = /(?<![\p{L}\p{N}])n(?:\.?[º°]|\.|[úu]mero|ro\.?)\s*:?\s*([0-9]{1,6}\p{L}?)(?=$|[\s,;])/gu;
const quarantinedKeys = new Set(quarantine.keys);

function hasPreciseParcel(text: string, markers: RegExpMatchArray[]) {
  if (markers.length !== 2 || Boolean(markers[0][1]) === Boolean(markers[1][1])) return false;
  return markers.every((marker) => {
    const rest = text.slice((marker.index ?? 0) + marker[0].length);
    const value = parcelValue.exec(rest);
    if (!value?.[1] || /^0+$/u.test(value[1])) return false;
    // A list, interval or compound parcel is a different identity from a single lot.
    return !/^\s*(?:[0-9+\/\-–—]|\.\s*[0-9]|(?:e|a|at[eé])\s+[0-9])/u.test(rest.slice(value[0].length));
  });
}

function hasSpecificAddress(address: string, complement: string) {
  const street = streetPattern.exec(address);
  if (!street) return false;

  const text = complement ? address + "," + complement : address;
  const streetStart = street[0].length - street[1].length;
  const markers = [...text.matchAll(parcelMarker)].filter((marker) =>
    marker.index !== streetStart || !/^[ql]\.?$/u.test(marker[0]),
  );
  const [streetField, numberField = ""] = address.split(",", 2);
  const numberFieldMatch = addressNumber.exec(numberField);
  const number = numberFieldMatch?.[1];
  if (numberFieldMatch && /^\s*(?:[0-9]|(?:e|a|at[eé])\s+[0-9]|de\s+(?:janeiro|fevereiro|março|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b)/u
    .test(numberField.slice(numberFieldMatch[0].length))) return false;
  const explicit = [...address.matchAll(numberMarker)];
  const firstParcel = markers[0]?.index ?? text.length;
  const hasPositiveNumber = (value: string | undefined) => Boolean(value && !/^0+$/u.test(value));
  const streetEnd = Math.min(streetField.length, firstParcel, explicit[0]?.index ?? text.length);
  if (!/[\p{L}\p{N}]/u.test(address.slice(streetStart, streetEnd).replace(noNumber, ""))) return false;

  if (explicit.length > 1 || (number && explicit[0] && explicit[0].index < streetField.length && explicit[0][1] !== number)) {
    return false;
  }
  const withoutNumber = [...text.matchAll(noNumber)].length > 0;
  const conventionalNumber = hasPositiveNumber(number) || hasPositiveNumber(explicit[0]?.[1]);
  if (markers.length) {
    if (withoutNumber && conventionalNumber) return false;
    return hasPreciseParcel(text, markers);
  }
  if (withoutNumber) return false;
  // An unmarked trailing numeral belongs to the street text.
  return hasPositiveNumber(number) ||
    (explicit.length === 1 && (explicit[0].index ?? text.length) < streetField.length && hasPositiveNumber(explicit[0][1]));
}

type KeyFailure = MunicipalityFailure | "invalid_cep" | "insufficient_address" | "parcel_quarantined";
type NationalKeyResult =
  | { key: null; reason: KeyFailure; resolution: MunicipalityResolution }
  | { key: string; identity: string; resolution: Extract<MunicipalityResolution, { status: "resolved" }> };

export function prepareNationalMemoryKey(row: NationalAddressInput, postalReference?: PostalReference): NationalKeyResult {
  const resolution = resolveMunicipality(row, postalReference);
  if (resolution.status !== "resolved") return { key: null, reason: resolution.reason, resolution };

  if (resolution.postalStatus === "invalid") return { key: null, reason: "invalid_cep", resolution };

  const address = normalizeAddressPart(row.address);
  const neighborhood = normalizeAddressPart(row.neighborhood);
  const usableNeighborhood = /\p{L}/u.test(neighborhood) &&
    !/^(?:-|n[\/.]?a|não informado|nao informado|sem bairro|indefinido|null)$/iu.test(neighborhood);
  if (!usableNeighborhood) {
    return { key: null, reason: "insufficient_address", resolution };
  }

  const rawComplement = typeof row.complement === "number" && Number.isFinite(row.complement)
    ? String(row.complement) : row.complement;
  const complement = normalizeAddressPart(rawComplement);
  if ((!complement && !isMissing(rawComplement)) || !hasSpecificAddress(address, complement)) {
    return { key: null, reason: "insufficient_address", resolution };
  }
  const parts = [address, neighborhood, normalizeCep(row.cep)];
  if (complement) parts.push(complement);
  const identity = JSON.stringify(parts);
  const hash = createHash("sha256").update(identity).digest("hex");
  const key = NATIONAL_MEMORY_V1_PREFIX + resolution.municipality.code + ":" + hash;
  if (quarantinedKeys.has(key)) return { key: null, reason: "parcel_quarantined", resolution };
  return { key, identity, resolution };
}

export function buildNationalMemoryKey(row: NationalAddressInput, postalReference?: PostalReference) {
  const prepared = prepareNationalMemoryKey(row, postalReference);
  return prepared.key === null ? prepared : { key: prepared.key, resolution: prepared.resolution };
}

// Only computes the future policy. Shadow processing never calls a write adapter.
export function planNationalMemory(row: NationalAddressInput, {
  postalReference, legacyManualKey, confirmedManually = false,
}: { postalReference?: PostalReference; legacyManualKey?: string; confirmedManually?: boolean } = {}) {
  const result = buildNationalMemoryKey(row, postalReference);
  const readKeys = [...new Set([legacyManualKey, result.key].filter((key): key is string => Boolean(key)))];
  return { ...result, readKeys, writeKey: confirmedManually ? result.key : null };
}

export function readShopeeRow(row: Record<string, unknown>): NationalAddressInput {
  const columns = new Map(Object.entries(row).map(([name, value]) =>
    [name.trim().normalize("NFC").toLowerCase(), value],
  ));
  const pick = (...names: string[]) => names.map((name) => columns.get(name))
    .find((value) => value != null && String(value).trim() !== "");
  return {
    city: pick("city", "cidade"),
    uf: readNationalMemoryUf(row),
    cep: pick("zipcode/postal code", "cep", "postal code"),
    neighborhood: pick("bairro"),
    complement: pick("complemento", "complement"),
    address: pick("destination address", "endereço", "endereco", "destination"),
  };
}
