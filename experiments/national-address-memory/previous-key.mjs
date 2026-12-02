// Frozen 1B.1 address eligibility, used only to reproduce the historical audit.
import { createHash } from "node:crypto";
import { normalizeCep, resolveMunicipality } from "./municipality.mjs";
import { NATIONAL_MEMORY_V1_PREFIX } from "../../app/lib/national-memory-settings.ts";

const isMissing = (value) => value == null || (typeof value === "string" && !value.trim());

function normalizeAddressPart(value) {
  if (typeof value !== "string" || /[\p{Cf}\u0000-\u0008\u000e-\u001f\u007f]/u.test(value)) return "";
  return value.normalize("NFC").toLowerCase().trim().replace(/\s+/gu, " ").replace(/\s*,\s*/gu, ",");
}

function hasSpecificAddress(address, rejectZero) {
  const street = /^(?:rua|r\.?|avenida|av\.?|alameda|travessa|trv?\.?|praça|praca|estrada|rodovia|via|viela)\s+([\p{L}\p{N}][^,]*)/u.exec(address);
  if (!street || /(?:^|[\s,])(?:s\s*\/\s*n|sem\s+n[úu]mero)(?=$|[\s,.])/u.test(address)) return false;

  const quadras = [...address.matchAll(/(?<![\p{L}\p{N}])(?:quadra|qd\.?|q\.)(?=\s|:|,|$)/gu)];
  const lotes = [...address.matchAll(/(?<![\p{L}\p{N}])(?:lote|lt\.?|l\.)(?=\s|:|,|$)/gu)];
  if (quadras.length || lotes.length) {
    const identifier = /^[\s:]*[\p{L}]*[0-9]+[\p{L}]?(?=$|[\s,;/.-])/u;
    return quadras.length === 1 && lotes.length === 1 &&
      [quadras[0], lotes[0]].every((match) => identifier.test(address.slice((match.index ?? 0) + match[0].length)));
  }

  // Explicit street number or a numbered first field after the street.
  // A bare trailing number is ambiguous with an identifier such as "Rua 7".
  const [streetField, numberField = ""] = address.split(",", 2);
  const explicitNumber = /\s+n(?:[º°.]|úmero|umero)\s*[0-9]{1,6}[\p{L}]?(?=$|[;\s])/u;
  const standaloneNumber = /^(?:n(?:[º°.]|úmero|umero)\s*)?[0-9]{1,6}[\p{L}]?(?=$|[;\s])/u;
  const isUsable = (token) => token && (!rejectZero || !/^0+$/u.test(token.match(/[0-9]+\p{L}?$/u)?.[0] ?? ""));
  return Boolean(isUsable(explicitNumber.exec(streetField)?.[0]) || isUsable(standaloneNumber.exec(numberField)?.[0]));
}

export function buildPreviousKey(row, postalReference, rejectZero = false) {
  const resolution = resolveMunicipality(row, postalReference);
  if (resolution.status !== "resolved") return { key: null, reason: resolution.reason, resolution };

  if (resolution.postalStatus === "invalid") return { key: null, reason: "invalid_cep", resolution };

  const address = normalizeAddressPart(row.address);
  const neighborhood = normalizeAddressPart(row.neighborhood);
  const usableNeighborhood = /\p{L}/u.test(neighborhood) &&
    !/^(?:-|n[\/.]?a|não informado|nao informado|sem bairro|indefinido|null)$/iu.test(neighborhood);
  if (!usableNeighborhood || !hasSpecificAddress(address, rejectZero)) {
    return { key: null, reason: "insufficient_address", resolution };
  }

  const rawComplement = typeof row.complement === "number" && Number.isFinite(row.complement)
    ? String(row.complement) : row.complement;
  const complement = normalizeAddressPart(rawComplement);
  if (!complement && !isMissing(rawComplement)) return { key: null, reason: "insufficient_address", resolution };
  const parts = [address, neighborhood, normalizeCep(row.cep)];
  if (complement) parts.push(complement);
  const identity = JSON.stringify(parts);
  const hash = createHash("sha256").update(identity).digest("hex");
  return { key: NATIONAL_MEMORY_V1_PREFIX + resolution.municipality.code + ":" + hash, identity, resolution };
}
