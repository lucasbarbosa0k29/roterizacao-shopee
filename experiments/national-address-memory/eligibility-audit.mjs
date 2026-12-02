import { createHash } from "node:crypto";
import { buildNationalMemoryKey } from "./memory-key.mjs";
import { normalizeCep } from "./municipality.mjs";

const blockedCharacters = /[\p{Cf}\u0000-\u0008\u000e-\u001f\u007f]/u;
const streetPattern = /^(?:rua|r\.?|avenida|av\.?|alameda|travessa|trv?\.?|pra[çc]a|estrada|rodovia|via|viela)\s+([\p{L}\p{N}][^,]*)/u;
const noNumber = /(?<![\p{L}\p{N}])(?:s\s*\/\s*n|sem\s+n[úu]mero)(?=$|[\s,.;])/gu;
const quadraMarker = /(?<![\p{L}\p{N}])(?:quadra|qd\.?|q\.?)(?=\s|:|[0-9]|,|$)/gu;
const lotMarker = /(?<![\p{L}\p{N}])(?:lote|lt\.?|l\.?)(?=\s|:|[0-9]|,|$)/gu;
const parcelId = /^[\s:]*[\p{L}]{0,2}[0-9]{1,5}[\p{L}]?(?=$|[\s,;])/u;
const explicitNumber = /(?<![\p{L}\p{N}])n(?:[º°.]|[úu]mero|ro\.?)\s*:?\s*([1-9][0-9]{0,5}[\p{L}]?)(?![\p{L}\p{N}/-])/gu;
const zeroField = /^(?:n(?:[º°.]|[úu]mero)\s*)?0+(?=$|[;\s])/u;
const zeroStreet = /\s+n(?:[º°.]|[úu]mero)\s*0+(?=$|[;\s])/u;
const conventionalField = /^(?:n(?:[º°.]|[úu]mero)\s*)?[1-9][0-9]{0,5}[\p{L}]?(?=$|[;\s])/u;

const clean = (value) => typeof value === "string" ? value.normalize("NFC").trim().toLowerCase()
  .replace(/\s+/gu, " ").replace(/\s*,\s*/gu, ",") : "";
const getMarkers = (text, pattern) => [...text.matchAll(pattern)].map((match) => ({
  index: match.index, marker: match[0], id: parcelId.exec(text.slice(match.index + match[0].length))?.[0].trim(),
}));
const missing = (value) => value == null || (typeof value === "string" && !value.trim());
const increment = (object, field) => { object[field] = (object[field] ?? 0) + 1; };

function inspectAddress(row) {
  const address = clean(row.address);
  const complement = clean(row.complement);
  const neighborhood = clean(row.neighborhood);
  const [head, second = ""] = address.split(",", 2);
  const street = streetPattern.exec(address);
  const startOfStreetName = street ? street[0].length - street[1].length : -1;
  const parcelMarker = (token) => token.index !== startOfStreetName || !/^[ql]\.?$/u.test(token.marker);
  const quadras = getMarkers(address, quadraMarker).filter(parcelMarker);
  const lots = getMarkers(address, lotMarker).filter(parcelMarker);
  const explicitlyNumbered = [...address.matchAll(explicitNumber)];
  const noConventionalNumber = !explicitlyNumbered.length && !conventionalField.test(second);
  const withParcelMarkers = quadras.length + lots.length > 0;
  const missingQuadraOrLot = withParcelMarkers && (!quadras.some(({ id }) => id) || !lots.some(({ id }) => id));
  const noNumberMarkers = [...address.matchAll(noNumber)];
  const completeParcel = quadras.length === 1 && lots.length === 1 && !!quadras[0].id && !!lots[0].id;
  const hasNeighborhood = /\p{L}/u.test(neighborhood) &&
    !/^(?:n[\/.]?a|n[aã]o informado|sem bairro|indefinido|null)$/iu.test(neighborhood);
  const normalizationBlocked = [row.address, row.neighborhood, row.complement].some(
    (part) => typeof part === "string" && blockedCharacters.test(part),
  );
  const trailing = street && /^(.*\p{L})\s+([1-9][0-9]{0,4}[\p{L}]?)$/u.exec(street[1]);
  const plausibleTrailing = trailing && !/\b(?:km|quadra|lote|casa|bloco|ap(?:to)?|torre|unidade|n[úu]mero)$/u.test(trailing[1]) ? trailing : null;
  const text = address + "," + complement;
  const firstZero = zeroStreet.exec(head);
  const secondZero = zeroField.exec(second);
  const flags = {
    noConventionalNumber, missingQuadraOrLot, incompleteAddress: !street || !address,
    missingCep: missing(row.cep), missingNeighborhood: missing(row.neighborhood),
    invalidNeighborhood: !hasNeighborhood && !missing(row.neighborhood), normalizationBlocked,
    withParcelMarkers, completeParcel, explicitNoNumber: noNumberMarkers.length > 0,
    possibleTrailingNumber: Boolean(plausibleTrailing), explicitNumberInText: explicitlyNumbered.length > 0,
    condominium: /\b(?:condom[íi]nio|cond\.|residencial)\b/u.test(text),
    house: /\b(?:casa|sobrado)\b/u.test(text),
    block: /\b(?:bloco|torre)\b/u.test(text),
    apartment: /\b(?:apartamento|apto|apt|ap\.)\b/u.test(text),
    conventionalZeroPlaceholder: Boolean(firstZero || secondZero),
    completeParcelWithoutConventional: completeParcel && noConventionalNumber,
    explicitNoNumberWithCompleteParcel: completeParcel && noNumberMarkers.length > 0,
    possibleTrailingWithoutConventional: Boolean(plausibleTrailing) && noConventionalNumber,
  };
  return { address, head, street, quadras, lots, explicitlyNumbered, completeParcel, normalizationBlocked,
    noNumberMarkers, plausibleTrailing, flags, secondZero };
}

function exclusiveReason(baseline, facts) {
  if (baseline.resolution.status !== "resolved" || baseline.reason === "invalid_cep") return baseline.reason;
  const { flags } = facts;
  if (flags.normalizationBlocked) return "normalizacao_bloqueada";
  if (flags.missingNeighborhood) return "bairro_ausente";
  if (flags.invalidNeighborhood) return "bairro_invalido";
  if (flags.incompleteAddress) return "logradouro_incompleto_ou_formato_sem_prefixo";
  if (flags.missingQuadraOrLot) return "quadra_ou_lote_ausente_ou_sem_identificador";
  if (flags.completeParcel && flags.explicitNoNumber) return "sem_numero_com_parcela_completa";
  if (flags.withParcelMarkers) return "notacao_de_parcela_rejeitada";
  if (flags.possibleTrailingNumber) return "numero_final_sem_delimitador";
  if (flags.noConventionalNumber) return "sem_numero_identificavel";
  return "outra_regra_de_endereco";
}

function structuralProposal(facts) {
  if (!facts.street || facts.normalizationBlocked) return null;
  const { address, quadras, lots, explicitlyNumbered, noNumberMarkers } = facts;
  if (facts.completeParcel && !explicitlyNumbered.length && !conventionalField.test(address.split(",")[1] ?? "")) {
    // Only a named street followed by one explicit quadra and one explicit lote.
    // Reformat the markers, preserving every identifier and other text.
    const tokens = [quadras[0], lots[0]];
    const streetName = address.slice(0, Math.min(...tokens.map((token) => token.index)))
      .replace(noNumber, "").replace(/[\s,;.-]+$/u, "");
    if (!streetPattern.test(streetName) || !/\p{L}{2}/u.test(streetPattern.exec(streetName)[1])) return null;
    let next = address;
    for (const token of tokens.sort((a, b) => b.index - a.index)) {
      next = next.slice(0, token.index) + (token === quadras[0] ? "quadra " : "lote ")
        + next.slice(token.index + token.marker.length).replace(/^[\s:]*/u, "");
    }
    return next.replace(/,\s*(?:s\s*\/\s*n|sem\s+n[úu]mero)\s*(?=,|$)/gu, "").replace(noNumber, "");
  }
  // A single explicit número marker is evidence, inferring a bare numeral is not.
  if (explicitlyNumbered.length === 1 && noNumberMarkers.length === 0 &&
      !quadras.length && !lots.length && facts.flags.noConventionalNumber === false) {
    const match = explicitlyNumbered[0];
    const before = address.slice(0, match.index).replace(/[\s,;]+$/u, "");
    if (!streetPattern.test(before) || before.includes(",")) return null;
    return before + ", nº " + match[1] + address.slice(match.index + match[0].length);
  }
  return null;
}

function reliesOnZero(row, facts, postalReference, builder) {
  if (!facts.flags.conventionalZeroPlaceholder) return false;
  const maskedHead = facts.head.replace(zeroStreet, "");
  const rest = facts.address.slice(facts.head.length);
  const maskedRest = facts.secondZero ? "," + rest.slice(1).replace(zeroField, "").trimStart() : rest;
  return !builder({ ...row, address: maskedHead + maskedRest }, postalReference).key;
}

function originalKey(row, candidateKey) {
  const parts = [clean(row.address), clean(row.neighborhood), normalizeCep(row.cep)];
  const complement = clean(typeof row.complement === "number" ? String(row.complement) : row.complement);
  if (complement) parts.push(complement);
  const digest = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return candidateKey.slice(0, -64) + digest;
}

function rawIdentity(row) {
  return JSON.stringify([row.address, row.neighborhood, row.cep, row.complement]);
}

export function createEligibilityAudit({ referenceBuilder = buildNationalMemoryKey, compareCurrent = false } = {}) {
  let total = 0;
  let eligible = 0;
  let eligibleZeroPlaceholders = 0;
  let eligibleRelyingOnZero = 0;
  let previouslyEligibleBlockedByPostal = 0;
  const originalZeroCohort = { stillEligible: 0, stillEligibleWithPostal: 0, eligibleWithParcelAsOnlyNumberEvidence: 0 };
  const zeroComparator = { rejectedByStrictNumber: 0, rejectedByBothTests: 0,
    recognizedByMaskButOldParserStillPassed: 0, zeroNotRecognizedByMask: 0,
    alsoHasCompleteParcelInText: 0, followedByCommaInOriginalMask: 0 };
  const exclusive = {};
  const overlapping = {};
  const combinations = {};
  const baselineKeys = new Set();
  const scenarios = {
    postalOnly: new Map(), structuralWithPostal: new Map(), trailingForReviewWithPostal: new Map(),
  };

  function add(scenario, result, row, zeroOnly = false, postalReference) {
    if (!result.key) return;
    const group = scenario.get(result.key) ?? { rows: 0, identities: new Set(), zeroOnly: 0, reviewKeys: new Set(), nowWithPostal: 0, nowWithoutPostal: 0 };
    ++group.rows;
    if (zeroOnly) ++group.zeroOnly;
    group.identities.add(rawIdentity(row));
    group.reviewKeys.add(originalKey(row, result.key));
    if (compareCurrent) {
      if (buildNationalMemoryKey(row).key) ++group.nowWithoutPostal;
      if (buildNationalMemoryKey(row, postalReference).key) ++group.nowWithPostal;
    }
    scenario.set(result.key, group);
  }

  return {
    observe(row, postalReference) {
      ++total;
      const baseline = referenceBuilder(row);
      const facts = inspectAddress(row);
      if (baseline.key) {
        ++eligible;
        baselineKeys.add(baseline.key);
        if (!referenceBuilder(row, postalReference).key) ++previouslyEligibleBlockedByPostal;
        const rejectedByMask = reliesOnZero(row, facts, undefined, referenceBuilder);
        if (compareCurrent && !referenceBuilder(row, undefined, true).key) {
          ++zeroComparator.rejectedByStrictNumber;
          if (rejectedByMask) ++zeroComparator.rejectedByBothTests;
          else if (facts.flags.conventionalZeroPlaceholder) {
            ++zeroComparator.recognizedByMaskButOldParserStillPassed;
            if (facts.secondZero && facts.address[facts.head.length + 1 + facts.secondZero[0].length] === ",") {
              ++zeroComparator.followedByCommaInOriginalMask;
            }
          }
          else ++zeroComparator.zeroNotRecognizedByMask;
          if (facts.completeParcel) ++zeroComparator.alsoHasCompleteParcelInText;
        }
        if (facts.flags.conventionalZeroPlaceholder) {
          ++eligibleZeroPlaceholders;
          if (rejectedByMask) {
            ++eligibleRelyingOnZero;
            if (compareCurrent) {
              if (buildNationalMemoryKey(row).key) {
                ++originalZeroCohort.stillEligible;
                if (buildNationalMemoryKey({ ...row, address: facts.address + ", S/N" }).key) {
                  ++originalZeroCohort.eligibleWithParcelAsOnlyNumberEvidence;
                }
              }
              if (buildNationalMemoryKey(row, postalReference).key) ++originalZeroCohort.stillEligibleWithPostal;
            }
          }
        }
        return;
      }
      increment(exclusive, exclusiveReason(baseline, facts));
      const active = {
        ambiguousMunicipality: baseline.reason === "homonym",
        invalidCep: baseline.resolution.postalStatus === "invalid",
        ...facts.flags,
      };
      for (const [name, present] of Object.entries(active)) if (present) increment(overlapping, name);
      const stacked = ["ambiguousMunicipality", "noConventionalNumber", "missingQuadraOrLot",
        "incompleteAddress", "missingCep", "missingNeighborhood", "invalidNeighborhood", "normalizationBlocked"]
        .filter((reason) => active[reason]);
      increment(combinations, stacked.join("+") || "none_of_main_diagnostics");

      const postal = referenceBuilder(row, postalReference);
      if (postal.key) {
        add(scenarios.postalOnly, postal, row, reliesOnZero(row, facts, postalReference, referenceBuilder), postalReference);
        return;
      }
      const structural = structuralProposal(facts);
      if (structural) {
        const candidate = referenceBuilder({ ...row, address: structural }, postalReference);
        if (candidate.key) {
          add(scenarios.structuralWithPostal, candidate, row, reliesOnZero({ ...row, address: structural }, inspectAddress({ ...row, address: structural }), postalReference, referenceBuilder), postalReference);
          return;
        }
      }
      if (facts.plausibleTrailing && !facts.completeParcel && !facts.flags.withParcelMarkers &&
          !facts.noNumberMarkers.length && !facts.explicitlyNumbered.length) {
        const [, name, number] = facts.plausibleTrailing;
        const address = facts.head.slice(0, facts.head.lastIndexOf(facts.street[1])) +
          name + ", " + number + facts.address.slice(facts.head.length);
        add(scenarios.trailingForReviewWithPostal, referenceBuilder({ ...row, address }, postalReference), row, false, postalReference);
      }
    },
    summary(reviewManifest = false) {
      const denominator = total - eligible;
      const stats = (counts) => Object.fromEntries(Object.entries(counts)
        .sort((a, b) => b[1] - a[1])
        .map(([key, count]) => [key, { count, percent: Number((100 * count / denominator).toFixed(2)) }]));
      const keyScenarios = new Map();
      for (const scenario of Object.values(scenarios)) for (const key of scenario.keys()) {
        keyScenarios.set(key, (keyScenarios.get(key) ?? 0) + 1);
      }
      const quarantineKeys = new Set();
      const trailingKeys = new Set();
      const estimated = Object.fromEntries(Object.entries(scenarios).map(([name, scenario]) => {
        let candidateRows = 0;
        let quarantined = 0;
        let repeatedRows = 0;
        let zeroOnlyOutsideQuarantine = 0;
        let nowWithPostal = 0;
        let nowWithoutPostal = 0;
        let nowQuarantinedWithKey = 0;
        for (const [key, group] of scenario) {
          candidateRows += group.rows;
          repeatedRows += group.rows - group.identities.size;
          const conflicts = baselineKeys.has(key) || group.identities.size > 1 || keyScenarios.get(key) > 1;
          if (name === "trailingForReviewWithPostal") for (const value of group.reviewKeys) trailingKeys.add(value);
          if (conflicts) {
            quarantined += group.rows;
            nowQuarantinedWithKey += group.nowWithPostal;
            if (name === "structuralWithPostal") for (const value of group.reviewKeys) quarantineKeys.add(value);
          } else {
            zeroOnlyOutsideQuarantine += group.zeroOnly;
            nowWithPostal += group.nowWithPostal;
            nowWithoutPostal += group.nowWithoutPostal;
          }
        }
        return [name, { candidateRows, quarantined, repeatedRows, zeroOnlyOutsideQuarantine,
          withoutObservedKeyConflict: candidateRows - quarantined,
          ...(compareCurrent ? { nowWithPostal, nowWithoutPostal, nowQuarantinedWithKey } : {}) }];
      }));
      return { total, eligible, ineligible: denominator, eligibleZeroPlaceholders, eligibleRelyingOnZero,
        previouslyEligibleBlockedByPostal, exclusive: stats(exclusive),
        overlapping: stats(overlapping), intersections: stats(combinations), estimated,
        ...(compareCurrent ? { originalZeroCohort, zeroComparator } : {}),
        ...(reviewManifest ? { quarantineKeys: [...quarantineKeys].sort(), trailingKeys: [...trailingKeys].sort() } : {}) };
    },
  };
}
