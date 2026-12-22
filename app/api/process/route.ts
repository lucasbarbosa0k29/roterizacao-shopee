import { buildAutoStopGroups } from "@/app/lib/auto-stop-groups";
import { isNationalShopeeGpsEnabled, isShopeeGpsCity } from "@/app/lib/shopee-gps-scope";
import { assessShopeeSheetGps, readShopeeAddressParcel, recoverShopeeSheetGps } from "@/app/lib/shopee-sheet-gps";
import { selectAparecidaStreetCoordinate } from "@/app/lib/aparecida-here-reuse";
﻿// app/api/process/route.ts
import { NextResponse } from "next/server";
import { normalizeQLValue, normalizeQLIdentity, sameQLValue } from "@/app/lib/quadra-lote-normalization";
import {
  getDiscoverBudgetDecision,
  reserveDiscoverUsage,
  shouldAttemptDiscoverFromQuality,
} from "@/app/lib/here-discover-budget";
import {
  auditApproximateMemoryOperationalRisk,
  buildApproximateMemoryShadowHint,
  type ApproxOperationalRisk,
  tryApproximateMemoryMatch,
  tryApproximateMemoryTextHint,
  type ApproxMemorySearchHint,
  type ApproxMemoryStrength,
} from "@/app/lib/address-memory-approx";
import {
  applyUrbanPatternToRealQueries,
  buildUrbanPatternQueries,
  normalizeUrbanStreet,
  type UrbanPatternType,
} from "@/app/lib/urban-normalization";
import {
  computeGeocodeConfidence,
  type GeocodeConfidenceLevel,
  type GeocodeConfidenceResult,
} from "@/app/lib/geocode-confidence";
import {
  incrementHereMetric,
  incrementDailyMetric,
  METRIC_MEMORY_BATCH_SAVE_ERROR,
  METRIC_MEMORY_BATCH_SAVE_OK,
  METRIC_MEMORY_HIT_TOTAL,
  METRIC_MEMORY_LOOKUP_TOTAL,
} from "@/app/lib/admin-observability";
import { saveJobResult } from "@/app/lib/job-storage";
import { prisma } from "@/app/lib/prisma";
import { isNationalMemoryReadEnabled, isNationalMemoryShadowEnabled, isNationalMemoryWriteEnabled } from "@/app/lib/national-memory-settings";
import { getServerSession } from "next-auth";
import { authOptions } from "@/app/lib/auth";
import { AccessControlError, consumeRouteAllowance } from "@/app/lib/access-control";
import { Prisma } from "@prisma/client";
import {
  findAparecidaLocalLotCandidate,
  findAparecidaLocalStreetCandidate,
  compareAparecidaStreetForValidation,
} from "@/app/lib/aparecida-local-lots";
import { buildCondoMemoryKeyPlan, type CondoMemoryKeyKind } from "@/app/lib/condo-memory-keys";
import {
  lookupGoianiaLocalFirstShadow,
  type GoianiaLocalFirstShadow,
} from "@/app/lib/goiania-local-first";
import {
  resolveGoianiaJardimCerradoRegional,
  type JardimCerradoRegionalDebug,
} from "@/app/lib/goiania-jardim-cerrado-regional-resolver";
import {
  compareGoianiaStreet,
  normalizeGoianiaStreetName,
  type GoianiaStreetComparison,
} from "@/app/lib/goiania-street-normalization";
import {
  detectAddressContext,
  type AddressContextConfidence,
  type AddressContextSource,
  type AddressContextType,
} from "@/app/lib/address-context-resolver";
import { logMemoryDiagnostics } from "@/app/lib/memory-diagnostics";
import { getAparecidaLocalLotsCacheSnapshot, lookupAparecidaLotByCoordinates } from "@/app/lib/aparecida-local-lots";
import { getGynLotCacheSnapshot } from "@/app/lib/gyn-lot-cache";
import { getGoianiaLocalFirstCacheSnapshot } from "@/app/lib/goiania-local-first";
import { getTrindadeLocalFirstCacheSnapshot } from "@/app/lib/trindade-localfirst-shadow";
import { lookupGoianiaPoiShadow } from "@/app/lib/goiania-poi-shadow";
import {
  buildGeminiNormalizeRequestKey,
  getOrCreateJobSingleFlight,
} from "@/app/lib/gemini-normalize-single-flight";


export const runtime = "nodejs";
const PROGRESS_BATCH_SIZE = 25;
const MAX_ROUTE_STOPS = 200;

type HereJobEndpoint = "geocode" | "discover" | "getAtByCep";

type HereJobRequestMeta = {
  endpoint: HereJobEndpoint;
  reason: string;
  origin: string;
};

type HereJobCacheStatus = "pending" | "fulfilled";

type HereJobCacheEntry<T = unknown> = {
  endpoint: HereJobEndpoint;
  status: HereJobCacheStatus;
  promise: Promise<T>;
};

type HereJobEndpointMetrics = {
  httpRequests: number;
  cacheHits: number;
  pendingPromiseHits: number;
  fulfilledPromiseHits: number;
  uniqueQueries: Set<string>;
  httpReasons: Record<string, number>;
  httpOrigins: Record<string, number>;
  cacheReasons: Record<string, number>;
  cacheOrigins: Record<string, number>;
};

type HereJobMetrics = Record<HereJobEndpoint, HereJobEndpointMetrics>;

type GoianiaPoiShadowAuditRow = {
  id: string;
  occurredAt: Date;
  jobId: string | null;
  userId: string | null;
  userEmail: string | null;
  spreadsheetName: string | null;
  stopSequence: string | null;
  originalAddress: string;
  normalizedAddress: string | null;
  bairro: string | null;
  poiId: string | null;
  poiName: string;
  poiCategory: string;
  poiConfidence: "HIGH" | "MEDIUM";
  poiLat: number | null;
  poiLng: number | null;
  poiSources: string[];
  poiReason: string | null;
  finalSource: string | null;
  finalMatchType: string | null;
  finalStatus: string | null;
  finalLat: number | null;
  finalLng: number | null;
  poiShadowWouldHelpCurrentResult: boolean;
  metadata: Record<string, unknown>;
};

type ProcessRunState = {
  jobId: string;
  geminiNormalizeCache: Map<string, Promise<GeminiNormalizeResult>>;
  userId: string | null;
  userEmail: string | null;
  spreadsheetName: string | null;
  goianiaPoiShadowAudits: GoianiaPoiShadowAuditRow[];
  hereJobCache: Map<string, HereJobCacheEntry>;
  hereJobMetrics: HereJobMetrics;
};

type GeminiNormalizeParams = {
  address: string;
  bairro?: string;
  city?: string;
  cep?: string;
  sequence?: string | number;
  skipExternalCall?: boolean;
};

type GeminiNormalizeResult = Awaited<ReturnType<typeof geminiNormalize>>;

function createHereEndpointMetrics(): HereJobEndpointMetrics {
  return {
    httpRequests: 0,
    cacheHits: 0,
    pendingPromiseHits: 0,
    fulfilledPromiseHits: 0,
    uniqueQueries: new Set<string>(),
    httpReasons: {},
    httpOrigins: {},
    cacheReasons: {},
    cacheOrigins: {},
  };
}

function createHereJobMetrics(): HereJobMetrics {
  return {
    geocode: createHereEndpointMetrics(),
    discover: createHereEndpointMetrics(),
    getAtByCep: createHereEndpointMetrics(),
  };
}

function incrementMetricBucket(bucket: Record<string, number>, key: string) {
  const safeKey = String(key || "UNKNOWN").trim() || "UNKNOWN";
  bucket[safeKey] = (bucket[safeKey] || 0) + 1;
}

function recordHereHttpRequest(runState: ProcessRunState | undefined, meta: HereJobRequestMeta) {
  if (!runState) return;
  const endpointMetrics = runState.hereJobMetrics[meta.endpoint];
  endpointMetrics.httpRequests += 1;
  incrementMetricBucket(endpointMetrics.httpReasons, meta.reason);
  incrementMetricBucket(endpointMetrics.httpOrigins, meta.origin);
}

function recordHereCacheHit(
  runState: ProcessRunState,
  meta: HereJobRequestMeta,
  status: HereJobCacheStatus,
) {
  const endpointMetrics = runState.hereJobMetrics[meta.endpoint];
  endpointMetrics.cacheHits += 1;
  if (status === "pending") {
    endpointMetrics.pendingPromiseHits += 1;
  } else {
    endpointMetrics.fulfilledPromiseHits += 1;
  }
  incrementMetricBucket(endpointMetrics.cacheReasons, meta.reason);
  incrementMetricBucket(endpointMetrics.cacheOrigins, meta.origin);
}

function recordHereUniqueQuery(runState: ProcessRunState | undefined, meta: HereJobRequestMeta, key: string) {
  if (!runState) return;
  runState.hereJobMetrics[meta.endpoint].uniqueQueries.add(key);
}

function summarizeHereEndpointMetrics(metrics: HereJobEndpointMetrics) {
  return {
    httpRequests: metrics.httpRequests,
    cacheHits: metrics.cacheHits,
    pendingPromiseHits: metrics.pendingPromiseHits,
    fulfilledPromiseHits: metrics.fulfilledPromiseHits,
    uniqueQueries: metrics.uniqueQueries.size,
    avoidedCalls: metrics.cacheHits,
    dedupeHits: metrics.cacheHits,
    httpReasons: metrics.httpReasons,
    httpOrigins: metrics.httpOrigins,
    cacheReasons: metrics.cacheReasons,
    cacheOrigins: metrics.cacheOrigins,
  };
}

function getHereJobMetricsSnapshot(runState?: ProcessRunState) {
  const empty = createHereJobMetrics();
  const metrics = runState?.hereJobMetrics || empty;
  const geocode = summarizeHereEndpointMetrics(metrics.geocode);
  const discover = summarizeHereEndpointMetrics(metrics.discover);
  const getAtByCep = summarizeHereEndpointMetrics(metrics.getAtByCep);

  return {
    geocode,
    discover,
    getAtByCep,
    total: {
      httpRequests: geocode.httpRequests + discover.httpRequests + getAtByCep.httpRequests,
      cacheHits: geocode.cacheHits + discover.cacheHits + getAtByCep.cacheHits,
      pendingPromiseHits:
        geocode.pendingPromiseHits + discover.pendingPromiseHits + getAtByCep.pendingPromiseHits,
      fulfilledPromiseHits:
        geocode.fulfilledPromiseHits + discover.fulfilledPromiseHits + getAtByCep.fulfilledPromiseHits,
      uniqueQueries: geocode.uniqueQueries + discover.uniqueQueries + getAtByCep.uniqueQueries,
      avoidedCalls: geocode.avoidedCalls + discover.avoidedCalls + getAtByCep.avoidedCalls,
      dedupeHits: geocode.dedupeHits + discover.dedupeHits + getAtByCep.dedupeHits,
    },
  };
}

function shouldIncludeHereJobMetricsInResponse(debugMemory: boolean) {
  const flag = String(process.env.ROTTA_HERE_JOB_METRICS_DEBUG || "").trim().toLowerCase();
  return debugMemory || flag === "1" || flag === "true" || flag === "yes";
}

function getProcessCacheSnapshot(runState?: ProcessRunState) {
  return {
    aparecida: getAparecidaLocalLotsCacheSnapshot(),
    gynLot: getGynLotCacheSnapshot(),
    goianiaLocalFirst: getGoianiaLocalFirstCacheSnapshot(),
    trindade: getTrindadeLocalFirstCacheSnapshot(),
    here: runState ? getHereJobMetricsSnapshot(runState) : null,
  };
}

async function saveGoianiaPoiShadowAudits(rows: GoianiaPoiShadowAuditRow[]) {
  if (!rows.length) return;

  try {
    const values = rows.map((row) => Prisma.sql`(
      ${row.id},
      ${row.occurredAt},
      ${row.jobId},
      ${row.userId},
      ${row.userEmail},
      ${row.spreadsheetName},
      ${row.stopSequence},
      ${row.originalAddress},
      ${row.normalizedAddress},
      ${row.bairro},
      ${row.poiId},
      ${row.poiName},
      ${row.poiCategory},
      ${row.poiConfidence},
      ${row.poiLat},
      ${row.poiLng},
      ${JSON.stringify(row.poiSources)}::jsonb,
      ${row.poiReason},
      ${row.finalSource},
      ${row.finalMatchType},
      ${row.finalStatus},
      ${row.finalLat},
      ${row.finalLng},
      ${row.poiShadowWouldHelpCurrentResult},
      ${JSON.stringify(row.metadata)}::jsonb
    )`);

    await prisma.$executeRaw`
      INSERT INTO "GoianiaPoiShadowAudit" (
        "id",
        "occurredAt",
        "jobId",
        "userId",
        "userEmail",
        "spreadsheetName",
        "stopSequence",
        "originalAddress",
        "normalizedAddress",
        "bairro",
        "poiId",
        "poiName",
        "poiCategory",
        "poiConfidence",
        "poiLat",
        "poiLng",
        "poiSources",
        "poiReason",
        "finalSource",
        "finalMatchType",
        "finalStatus",
        "finalLat",
        "finalLng",
        "poiShadowWouldHelpCurrentResult",
        "metadata"
      )
      VALUES ${Prisma.join(values)}
      ON CONFLICT ("id") DO NOTHING
    `;
  } catch (error) {
    console.warn("[GOIANIA_POI_SHADOW_AUDIT_SAVE_ERROR]", {
      count: rows.length,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

type Normalized = {
  rua: string;
  numero: string;
  quadra: string;
  lote: string;
  bairro: string; // setor
  cidade: string;
  estado: string;
  cep?: string;
  observacao: string;
  inferredQdLt?: boolean;
  inferredPattern?: string | null;
  parserRule?: string | null;
  parserSource?: string | null;
  parserConfidence?: "HIGH" | "LOW" | null;
  campoOrigem?: ParserCampoOrigem | null;
  parserInputOriginal?: string | null;
  bairroParserCleaned?: boolean;
  bairroParserExtractedQdLt?: boolean;
  bairroBeforeParser?: string | null;
  bairroAfterParser?: string | null;
  addressContextDetected?: boolean;
  addressContextType?: AddressContextType;
  addressContextConfidence?: AddressContextConfidence;
  addressContextSource?: AddressContextSource | null;
  addressContextText?: string | null;
  addressContextName?: string | null;
  addressContextNormalizedName?: string | null;
  addressContextTokens?: string[];
  addressContextBlock?: string | null;
  addressContextTower?: string | null;
  addressContextApartment?: string | null;
  addressContextHouse?: string | null;
  addressContextQuadra?: string | null;
  addressContextLot?: string | null;
  addressContextHasQdLt?: boolean;
  addressContextQdLtSource?: AddressContextSource | null;
  addressContextCandidate?: {
    detected: boolean;
    type: AddressContextType;
    confidence: AddressContextConfidence;
    normalizedName: string | null;
    hasQdLt: boolean;
    source: AddressContextSource | null;
    qdLtSource: AddressContextSource | null;
  };
  eligibleForCondominiumResolver?: boolean;
  eligibleReason?:
    | "READY_FOR_CONDOMINIUM_RESOLVER"
    | "NO_CONTEXT"
    | "LOW_CONFIDENCE"
    | "NO_NORMALIZED_NAME";
  addressContextResolverVersion?: number;
};

type InputRow = {
  sequence?: any;
  latFromSheet?: unknown;
  lngFromSheet?: unknown;
  sourceType?: any;
  cliente?: any;
  original: string; // <-- TEM QUE SER O "Destination Address" cru
  bairro?: string;
  city?: string;
  cep?: string;
  complemento?: any;
  compl?: any;
  comp?: any;
  complement?: any;
  observacao?: any;
  observação?: any;
  obs?: any;
  observacoes?: any;
  observações?: any;
  referencia?: any;
  referência?: any;
  reference?: any;
  ponto_referencia?: any;
  pontoReferencia?: any;
  [key: string]: any;
};

type AparecidaShadowDebug = {
  flags: string[];
  expectedRua: string;
  actualRua: string;
  actualRuaSource: "input" | "candidate" | "arcgis" | "unknown";
  expectedBairro: string;
  actualBairro: string;
  expectedQuadra: string;
  actualQuadra: string;
  expectedLote: string;
  actualLote: string;
  source: string | null;
  localCandidate?: {
    quadra: string;
    lote: string;
    bairro: string;
    hasRua: boolean;
    localAliasAccepted: boolean;
    bairroDivergenteLocalForte: boolean;
  } | null;
};

type AparecidaLocalStreetShadowStatus =
  | "STREET_MATCH"
  | "STREET_MISMATCH"
  | "STREET_MISSING"
  | "STREET_UNSAFE_NEAR_DIST"
  | "STREET_NOT_CHECKED";

type AparecidaLocalStreetShadow = {
  expectedRua: string;
  localStreetFullName: string;
  nearDist: number | null;
  streetStatus: AparecidaLocalStreetShadowStatus;
  streetMatch: boolean | null;
};

type AparecidaBlockedLocalFirstPair = {
  expectedBairro: string;
  localBairro: string;
  quadra: string;
  lote: string;
  motivo: string;
  blockedPairKey: string;
};

type MemoryDebugRow = {
  memoryKey: string;
  memoryBaseKey: string | null;
  memoryHit: boolean;
  memoryHitKind: "exact" | "base" | CondoMemoryKeyKind | null;
  matchedKey: string | null;
  hereSkippedBecauseMemory: boolean;
  decisionReason: string;
  usedApproxMemory?: boolean;
  geocodeConfidence?: number;
  geocodeConfidenceLevel?: GeocodeConfidenceLevel;
  geocodeConfidenceHardMismatch?: boolean;
  geocodeConfidenceFlags?: string[];
  aparecidaShadowFlags?: string[];
  aparecidaShadowDebug?: AparecidaShadowDebug | null;
  aparecidaLocalStreetShadow?: AparecidaLocalStreetShadow | null;
  aparecidaBlockedLocalFirstPair?: AparecidaBlockedLocalFirstPair | null;
  approxMemoryStrength?: ApproxMemoryStrength | null;
  approxMemoryScore?: number | null;
  approxMemoryReasons?: string[];
  approxMemoryUsedAsFinal?: boolean;
  approxMemoryUsedAsHint?: boolean;
  approxOperationalRisk?: ApproxOperationalRisk | null;
  approxOperationalRiskReasons?: string[];
  approxOperationalWouldStillSkipHere?: boolean;
  approxOperationalSafeForAutoSave?: boolean;
  approxOperationalRecommendedAction?: string | null;
  approxHintApplied?: boolean;
  approxHintReason?: string | null;
  approxHintFieldsUsed?: string[];
  approxHintSource?: "TEXT_HINT" | "SHADOW_MEDIUM" | null;
  approxHintBecameBestGeocodeQuery?: boolean;
  autoSaveWouldAllow?: boolean;
  autoSaveWouldBlockReason?: string | null;
  autoSaveWouldBlockReasons?: string[];
  autoSaveCurrentBehaviorWouldSave?: boolean;
  autoSaveHardeningApplied?: boolean;
  autoSaveHardeningBlockedReason?: string | null;
  autoSaveDisabled?: boolean;
  autoSaveDisabledReason?: string | null;
  manualMemoryProtected?: boolean;
  manualMemoryProtectionReason?: string | null;
  localLotCandidateFound?: boolean;
  localLotStrongMatch?: boolean;
  localLotQuadra?: string | null;
  localLotLote?: string | null;
  localLotBairro?: string | null;
  localLotBoostApplied?: boolean;
  localLotUsedAsFinal?: boolean;
  localLotBlockedByBairro?: boolean;
  addressContextCandidate?: {
    detected: boolean;
    type: AddressContextType;
    confidence: AddressContextConfidence;
    normalizedName: string | null;
    hasQdLt: boolean;
    source: AddressContextSource | null;
    qdLtSource: AddressContextSource | null;
  };
  eligibleForCondominiumResolver?: boolean;
  eligibleReason?:
    | "READY_FOR_CONDOMINIUM_RESOLVER"
    | "NO_CONTEXT"
    | "LOW_CONFIDENCE"
    | "NO_NORMALIZED_NAME";
  addressContextResolverVersion?: number;
  localFirstGoianiaAttempted?: boolean;
  localFirstGoianiaFound?: boolean;
  localFirstGoianiaMatchType?: GoianiaLocalFirstShadow["matchType"];
  localFirstGoianiaConfidence?: "HIGH" | "MEDIUM" | null;
  localFirstGoianiaDistanceM?: number | null;
  localFirstGoianiaCandidatesCount?: number;
  localFirstGoianiaReason?: string;
  localFirstGoianiaKey?: string | null;
  localFirstGoianiaCandidateEligible?: boolean;
  localFirstGoianiaCandidateScore?: number | null;
  localFirstGoianiaWouldBeatFinal?: boolean;
  localFirstGoianiaDistanceToFinalM?: number | null;
  localFirstGoianiaCandidateLat?: number | null;
  localFirstGoianiaCandidateLng?: number | null;
  localFirstGoianiaCandidateStreet?: string | null;
  localFirstStreetCompatibility?: GoianiaStreetComparison | null;
  localFirstStreetScoreAdjustment?: number;
  localFirstScoreBeforeStreet?: number | null;
  localFirstScoreAfterStreet?: number | null;
  localFirstStreetLabel?: string | null;
  localFirstStreetAdjustedCandidatesCount?: number;
  localFirstWinnerChangedByStreet?: boolean;
  localFirstWinnerBeforeStreetLabel?: string | null;
  localFirstWinnerAfterStreetLabel?: string | null;
  goianiaLocalFirstStreetCompatibility?: GoianiaStreetComparison | null;
  goianiaLocalFirstInputStreetNormalized?: string | null;
  goianiaLocalFirstCandidateStreetNormalized?: string | null;
  localFirstGoianiaWouldBypass?: boolean;
  localFirstGoianiaBypassReason?: string | null;
  localFirstGoianiaUsedAsFinal?: boolean;
  parqueAtheneuStreetLotAttempted?: boolean;
  parqueAtheneuStreetLotFound?: boolean;
  parqueAtheneuStreetLotUsedAsFinal?: boolean;
  parqueAtheneuStreetLotKey?: string | null;
  parqueAtheneuStreetLotCandidatesCount?: number;
  parqueAtheneuStreetLotStreetCompatibility?: GoianiaStreetComparison | null;
  parqueAtheneuStreetLotConfidence?: "HIGH" | null;
  parqueAtheneuStreetLotBlockedReason?: string | null;
  parqueAtheneuStreetLotDistanceToStreetM?: number | null;
  goianiaJardimCerradoRegional?: JardimCerradoRegionalDebug;
  goianiaJardimCerradoRegionalApplied?: boolean;
  goianiaJardimCerradoRegionalUsedAsFinal?: boolean;
  goianiaJardimCerradoRegionalAnchorOnly?: boolean;
  goianiaJardimCerradoRegionalReason?: string | null;
  poiShadowFound?: boolean;
  poiShadowConfidence?: "POI_HIGH" | "POI_MEDIUM" | "POI_LOW" | "NO_POI";
  poiShadowCategory?: string | null;
  poiShadowName?: string | null;
  poiShadowLat?: number | null;
  poiShadowLng?: number | null;
  poiShadowSources?: string[];
  poiShadowReason?: string | null;
  poiShadowWouldHelpCurrentResult?: boolean;
  goianiaHereStreetCompatibility?: GoianiaStreetComparison | null;
  goianiaHereInputStreetNormalized?: string | null;
  goianiaHereCandidateStreetNormalized?: string | null;
  urbanPatternDetected?: boolean;
  urbanPatternType?: string | null;
  urbanPatternQuery?: string | null;
  urbanPatternImprovedRanking?: boolean;
  urbanPatternBestCandidateKind?: string | null;
  urbanPatternSpreadReduction?: number | null;
  urbanPatternWouldReplaceWeakQuery?: boolean;
  urbanPatternAppliedToRealQueries?: boolean;
  urbanPatternAppliedReason?: string | null;
  urbanPatternReplacedQuery?: string | null;
  urbanPatternRealQueryIndex?: number | null;
  urbanPatternBecameBestGeocodeQuery?: boolean;
  bairroParserCleaned?: boolean;
  bairroParserExtractedQdLt?: boolean;
  bairroBeforeParser?: string | null;
  bairroAfterParser?: string | null;
};

type RankedHereEntry = {
  it: any;
  score: number;
  from: string;
  kind: "geocode" | "discover";
  streetCompatibility?: GoianiaStreetComparison | null;
  streetScoreAdjustment?: number;
  finalScoreBeforeStreet?: number;
  finalScoreAfterStreet?: number;
};

type RankedHereEntryWithArcgis = RankedHereEntry & {
  arc?: any;
  arcScore?: number;
  total?: number;
};

type DiscoverGateDebugRow = {
  preliminaryGeocodeConfidence: number | null;
  preliminaryGeocodeHardMismatch: boolean;
  preliminaryGeocodeFlags: string[];
  discoverQualityAllowed: boolean;
  discoverQualityReason: string;
  acceptedEarly: boolean;
  shouldBypassAcceptedEarly: boolean;
  acceptedEarlyBypassReason: string | null;
  budgetAllowed: boolean | null;
  budgetReason: string | null;
  discoverAttempted: boolean;
  discoverReserved: boolean;
  discoverSeenInTop5: boolean;
  discoverWonFinalRanking: boolean;
};

function onlyDigits(s: string) {
  return (s || "").replace(/\D+/g, "");
}

function normalizeCep(s: string) {
  const d = onlyDigits(s);
  if (d.length === 8) return d;
  return (s || "").trim();
}

function cleanAddressForHere(s: string) {
  let t = String(s || "").trim();
  t = t.replace(/\bQD\.?\s*/gi, "Quadra ");
  t = t.replace(/\bLT\.?\s*/gi, "Lote ");
  t = t.replace(/\s+,/g, ",").replace(/,+/g, ",").replace(/\s{2,}/g, " ").trim();
  return t;
}

type HereQueryPlan = {
  queries: string[];
  reasonsByQuery: Record<string, string>;
  strategy: string;
  effectiveStreet: string;
  effectiveNumber: string;
};

function separateCompactQuadraLoteTokens(value: string) {
  return String(value || "")
    .replace(/\b(QDRA|QDA|QUADRA|QUAD|QDR|QD|Q)\s*(\d)/gi, "$1 $2")
    .replace(/\b(LTS|LTT|LTE|LOTE|LOT|LT|L)(?![A-Z])[\s._,:-]*(\d)/gi, "$1 $2")
    .replace(/(^|[^A-Z])(\d)(QUADRA|QUAD|QDR|QD|Q)(?![A-Z])/gi, "$1$2 $3")
    .replace(/(^|[^A-Z])(\d)(LTS|LTT|LTE|LT|LOTE|LOT|L)(?![A-Z])/gi, "$1$2 $3");
}

function stripQuadraLoteFromStreet(q: string) {
  let t = separateCompactQuadraLoteTokens(q);
  t = t.replace(/\b(?:QDRA|QDA|QDR|QUAD)\.?\s*[-:]?\s*\d+[A-Z]?\b/gi, " ");
  t = t.replace(/\bQ\.?\s*[-:]?\s*\d+[A-Z]?\b/gi, " ");
  t = t.replace(/\bL\.?\s*[-:]?\s*\d+[A-Z]?\b/gi, " ");
  t = t.replace(
    /\b(QUADRA|QUAD|QDRA|QDA|QDR|QD|Q\.)\s*[-:]?\s*[A-Z0-9\-]+(?:\s+(?:LOTE|LOT|LTS|LTT|LTE|LT|L(?![A-Z]))\.?\s*[-:]?\s*[A-Z0-9\-]+(?:\s+[A-Z])?)?/gi,
    " ",
  );
  t = t.replace(/\b(LOTE|LOT|LTS|LTT|LTE|LT|L(?![A-Z]))\.?\s*[-:]?\s*[A-Z0-9\-]+(?:\s+[A-Z])?\b/gi, " ");
  t = t.replace(/\s+,/g, ",").replace(/,+/g, ",").replace(/\s{2,}/g, " ").trim();
  return t;
}

function normalizeKey(text: string) {
  return String(text || "")
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractConservativeHereHouseNumber(bestRankedAddress: any, bestItem: any) {
  const structuredCandidates = [
    bestRankedAddress?.houseNumber,
    bestRankedAddress?.address?.houseNumber,
    bestRankedAddress?.address?.house_number,
    bestRankedAddress?.address?.number,
  ]
    .map((value) => normalizeKey(String(value || "")))
    .filter((value) => /^[0-9]+[A-Z]?$/.test(value));

  if (structuredCandidates[0]) {
    return { number: structuredCandidates[0], confirmed: true, source: "structured" as const };
  }

  const label = normalizeKey(
    String(bestRankedAddress?.label || bestItem?.title || bestItem?.address?.label || ""),
  );
  if (!label) return { number: "", confirmed: false, source: null };

  if (/\b(APTO|APT|APARTAMENTO|APART|BLOCO|TORRE|SALA)\b/.test(label)) {
    return { number: "", confirmed: false, source: null };
  }

  const simpleMatch = label.match(
    /^(RUA|AVENIDA|AV|ALAMEDA)\s+[^,]+,\s*([0-9]+[A-Z]?)\b(?:\s*,.*)?$/,
  );
  if (simpleMatch?.[2]) {
    return {
      number: normalizeKey(simpleMatch[2]),
      confirmed: true,
      source: "label_simple" as const,
    };
  }

  return { number: "", confirmed: false, source: null };
}

function normalizedIncludesEitherStrict(expected: string, actual: string) {
  const left = normalizeKey(expected);
  const right = normalizeKey(actual);
  return !!left && !!right && (left === right || left.includes(right) || right.includes(left));
}

function isStrictHereHouseNumberAddressMatch(params: {
  bestItem: any;
  normalized: any;
  bairroIn: string;
  cityForDecision: string;
  cepIn: string;
  lat: number | null;
  lng: number | null;
}) {
  if (params.lat == null || params.lng == null) return false;

  const hereAddress = params.bestItem?.address || {};
  const hereHouseNumber = extractConservativeHereHouseNumber(hereAddress, params.bestItem);
  const hereNumber = normalizeKey(String(hereHouseNumber.number || ""));
  const wantNumber = normalizeKey(String(params.normalized?.numero || ""));
  const hereResultType = normalizeKey(String(params.bestItem?.resultType || ""));

  if (hereResultType !== "HOUSENUMBER" || !hereHouseNumber.confirmed || !hereNumber) return false;
  if (!wantNumber || hereNumber !== wantNumber) return false;

  const wantCep = onlyDigits(params.normalized?.cep || params.cepIn || "");
  const hereCep = onlyDigits(hereAddress?.postalCode || hereAddress?.address?.postalCode || "");
  if (!wantCep || !hereCep || wantCep !== hereCep) return false;

  const wantBairro = String(params.normalized?.bairro || params.bairroIn || "");
  const hereBairro = String(
    hereAddress?.district ||
      hereAddress?.subdistrict ||
      hereAddress?.address?.district ||
      hereAddress?.address?.subdistrict ||
      "",
  );
  if (!normalizedIncludesEitherStrict(wantBairro, hereBairro)) return false;

  const hereCity = String(
    hereAddress?.city ||
      hereAddress?.county ||
      hereAddress?.address?.city ||
      hereAddress?.address?.county ||
      "",
  );
  if (!normalizedIncludesEitherStrict(params.cityForDecision, hereCity)) return false;

  const wantStreet = String(params.normalized?.rua || "");
  const hereStreet = String(hereAddress?.street || hereAddress?.address?.street || "");
  if (!wantStreet || !hereStreet) return false;

  const cityKey = normalizeKey(params.cityForDecision);
  const isGoianiaStreetDecision = cityKey.includes("GOIANIA") && !cityKey.includes("APARECIDA");

  if (isGoianiaStreetDecision) {
    return compareGoianiaStreet(wantStreet, hereStreet) === "STREET_MATCH";
  }

  return normalizedIncludesEitherStrict(wantStreet, hereStreet);
}

function isHereHouseNumberGenericDistrictValid(params: {
  bestItem: any;
  normalized: any;
  cityForDecision: string;
  cepIn: string;
  geocodeConfidenceFlags: string[];
  lat: number | null;
  lng: number | null;
}) {
  if (params.lat == null || params.lng == null) return false;
  if (!normalizeKey(params.cityForDecision || "").includes("TRINDADE")) return false;
  const flags = new Set(params.geocodeConfidenceFlags || []);

  const hereAddress = params.bestItem?.address || {};
  const hereHouseNumber = extractConservativeHereHouseNumber(hereAddress, params.bestItem);
  const hereNumber = normalizeKey(String(hereHouseNumber.number || ""));
  const wantNumber = normalizeKey(String(params.normalized?.numero || ""));
  const hereResultType = normalizeKey(String(params.bestItem?.resultType || ""));
  if (hereResultType !== "HOUSENUMBER" || !hereHouseNumber.confirmed || !hereNumber || hereNumber !== wantNumber) {
    return false;
  }

  const hereCity = String(
    hereAddress?.city ||
      hereAddress?.county ||
      hereAddress?.address?.city ||
      hereAddress?.address?.county ||
      "",
  );
  if (!normalizedIncludesEitherStrict(params.cityForDecision, hereCity)) return false;

  const wantStreet = String(params.normalized?.rua || "");
  const hereStreet = String(hereAddress?.street || hereAddress?.address?.street || "");
  if (!wantStreet || !hereStreet || (!normalizedIncludesEitherStrict(wantStreet, hereStreet) && !flags.has("RUA_EXACT"))) {
    return false;
  }

  const wantCep = onlyDigits(params.normalized?.cep || params.cepIn || "");
  const hereCep = onlyDigits(hereAddress?.postalCode || hereAddress?.address?.postalCode || "");
  if (!wantCep || !hereCep || wantCep !== hereCep) return false;

  const hereBairro = String(
    hereAddress?.district ||
      hereAddress?.subdistrict ||
      hereAddress?.address?.district ||
      hereAddress?.address?.subdistrict ||
      "",
  );
  const cityAsDistrict = normalizedIncludesEitherStrict(params.cityForDecision, hereBairro);
  if (!cityAsDistrict) return false;

  const allowedFlags = new Set([
    "SOURCE_HERE_GEOCODE",
    "HAS_COORDS",
    "RUA_EXACT",
    "RUA_PARTIAL",
    "CIDADE_MATCH",
    "BAIRRO_MISMATCH",
    "CEP_MATCH",
    "NO_QUADRA",
    "NO_LOTE",
    "HAS_QUADRA",
    "HAS_LOTE",
    "RESULT_HOUSENUMBER",
  ]);
  for (const flag of flags) {
    if (!allowedFlags.has(flag)) return false;
  }

  return (
    flags.has("RUA_EXACT") &&
    flags.has("CIDADE_MATCH") &&
    flags.has("BAIRRO_MISMATCH") &&
    flags.has("CEP_MATCH") &&
    !flags.has("RUA_MISMATCH") &&
    !flags.has("CIDADE_MISMATCH") &&
    !flags.has("CEP_MISMATCH") &&
    !flags.has("HERE_SPREAD_HIGH") &&
    !flags.has("HERE_UNCERTAIN")
  );
}

function isSafeTrindadeLocalFirstFinal(params: {
  audit: Record<string, any> | null;
  finalSource: string;
  lat: number | null;
  lng: number | null;
}) {
  if (params.finalSource !== "LOCALFIRST_TRINDADE") return false;
  if (!Number.isFinite(Number(params.lat)) || !Number.isFinite(Number(params.lng))) return false;

  const audit = params.audit || null;
  const streetBairro = audit?.streetBairroResolution || null;
  const matchedLayer = String(audit?.matchedLayer || "");
  const matchedLayerSafe = matchedLayer === "lotes" || matchedLayer === "logradouros";
  const bairroResolved =
    streetBairro?.exactBairroMatch === true ||
    streetBairro?.bairroAliasUsed === true ||
    streetBairro?.bairroStructuralAliasUsed === true;
  const streetResolved =
    streetBairro?.exactStreetMatch === true ||
    streetBairro?.streetAliasUsed === true;
  const bairroCollision = streetBairro?.bairroStructuralCollision === true;
  const uniqueCandidate =
    streetBairro?.uniqueCandidate === true &&
    Number(streetBairro?.candidatesCount || 0) === 1;
  const relationshipConfirmed = String(streetBairro?.level || "") === "STRONG_STREET_BAIRRO";
  const promotionEligible = audit?.promotionSimulation?.eligible === true;
  const fallbackUnsafe =
    String(audit?.matchType || "") === "MATCH_FALLBACK" &&
    (!promotionEligible || !relationshipConfirmed || !uniqueCandidate);

  return (
    audit?.localFirstAppliedAsFinal === true &&
    audit?.cityDetected === true &&
    audit?.localFirstFound === true &&
    audit?.safetyGate?.pass === true &&
    matchedLayerSafe &&
    bairroResolved &&
    streetResolved &&
    relationshipConfirmed &&
    uniqueCandidate &&
    !bairroCollision &&
    !fallbackUnsafe
  );
}

function buildTrindadeLocalFirstValidatedConfidence(): GeocodeConfidenceResult {
  return {
    confidence: 96,
    level: "HIGH",
    hardMismatch: false,
    flags: [
      "SOURCE_LOCALFIRST_TRINDADE",
      "HAS_COORDS",
      "TRINDADE_LOCALFIRST_FINAL",
      "TRINDADE_RUA_BAIRRO_CONFIRMED",
      "TRINDADE_UNIQUE_CANDIDATE",
    ],
    reasons: [
      "LocalFirst Trindade aplicado como resultado final.",
      "Rua e bairro confirmados por relacionamento local.",
      "Candidato unico e safety gate aprovado.",
    ],
  };
}

function isSafeHidrolandiaLocalFirstFinal(params: {
  audit: (Record<string, unknown> & {
    candidateSummary?: { safetyStatus?: string | null } | null;
    setorResolution?: { relation?: string | null } | null;
    streetResolution?: { relation?: string | null; inputRua?: string | null } | null;
    safetyGate?: { pass?: boolean | null } | null;
    decisionSimulation?: { simulatedWinner?: string | null; wouldReplaceCurrent?: boolean | null } | null;
    localFirstAppliedAsFinal?: boolean | null;
    cityDetected?: boolean | null;
    localFirstFound?: boolean | null;
    candidateCount?: number | null;
  }) | null;
  finalSource: string;
  lat: number | null;
  lng: number | null;
}) {
  if (params.finalSource !== "LOCALFIRST_HIDROLANDIA") return false;
  if (!Number.isFinite(Number(params.lat)) || !Number.isFinite(Number(params.lng))) return false;
  const audit = params.audit || null;
  const candidate = audit?.candidateSummary || null;
  const setorRelation = String(audit?.setorResolution?.relation || "");
  const streetRelation = String(audit?.streetResolution?.relation || "");
  const streetStrong =
    !String(audit?.streetResolution?.inputRua || "").trim() ||
    streetRelation === "RUA_EXACT" ||
    streetRelation === "RUA_ALIAS_APROVADO" ||
    streetRelation === "RUA_COMPATIVEL_FORTE";
  const setorStrong =
    setorRelation === "SETOR_EXACT" ||
    setorRelation === "SETOR_ALIAS_APROVADO" ||
    setorRelation === "SETOR_COMPATIVEL_FORTE";

  return (
    audit?.localFirstAppliedAsFinal === true &&
    audit?.cityDetected === true &&
    audit?.localFirstFound === true &&
    audit?.candidateCount === 1 &&
    audit?.safetyGate?.pass === true &&
    audit?.decisionSimulation?.simulatedWinner === "HIDROLANDIA_LOCALFIRST" &&
    audit?.decisionSimulation?.wouldReplaceCurrent === true &&
    candidate?.safetyStatus === "SAFE_UNIQUE" &&
    setorStrong &&
    streetStrong
  );
}

function buildHidrolandiaLocalFirstValidatedConfidence(): GeocodeConfidenceResult {
  return {
    confidence: 96,
    level: "HIGH",
    hardMismatch: false,
    flags: [
      "SOURCE_LOCALFIRST_HIDROLANDIA",
      "HAS_COORDS",
      "HIDROLANDIA_LOCALFIRST_FINAL",
      "HIDROLANDIA_SETOR_QUADRA_LOTE_CONFIRMED",
      "HIDROLANDIA_SAFE_UNIQUE_CANDIDATE",
    ],
    reasons: [
      "LocalFirst Hidrolandia aplicado como resultado final.",
      "Setor, quadra e lote confirmados por indice local seguro.",
      "Candidato unico SAFE_UNIQUE e safety gate aprovado.",
    ],
  };
}

function isSafeHidrolandiaLocalFirstPartial(params: {
  audit: (Record<string, unknown> & {
    candidateSummary?: { safetyStatus?: string | null } | null;
    setorResolution?: { relation?: string | null } | null;
    streetResolution?: { relation?: string | null; inputRua?: string | null } | null;
    safetyGate?: { pass?: boolean | null } | null;
    decisionSimulation?: { simulatedWinner?: string | null; wouldReplaceCurrent?: boolean | null } | null;
    localFirstAppliedAsFinal?: boolean | null;
    localFirstPartialApplied?: boolean | null;
    cityDetected?: boolean | null;
    localFirstFound?: boolean | null;
    candidateCount?: number | null;
  }) | null;
  finalSource: string;
  lat: number | null;
  lng: number | null;
}) {
  if (
    params.finalSource !== "LOCALFIRST_HIDROLANDIA_SETOR_RUA_QUADRA" &&
    params.finalSource !== "LOCALFIRST_HIDROLANDIA_SETOR_RUA" &&
    params.finalSource !== "LOCALFIRST_HIDROLANDIA_RUA_FALLBACK"
  ) {
    return false;
  }
  if (!Number.isFinite(Number(params.lat)) || !Number.isFinite(Number(params.lng))) return false;
  const audit = params.audit || null;
  const setorRelation = String(audit?.setorResolution?.relation || "");
  const streetRelation = String(audit?.streetResolution?.relation || "");
  const candidateSafety = String(audit?.candidateSummary?.safetyStatus || "");
  const streetStrong =
    streetRelation === "RUA_EXACT" ||
    streetRelation === "RUA_ALIAS_APROVADO" ||
    streetRelation === "RUA_COMPATIVEL_FORTE";
  const setorStrong =
    setorRelation === "SETOR_EXACT" ||
    setorRelation === "SETOR_ALIAS_APROVADO" ||
    setorRelation === "SETOR_COMPATIVEL_FORTE";

  return (
    audit?.localFirstAppliedAsFinal === true &&
    audit?.localFirstPartialApplied === true &&
    audit?.cityDetected === true &&
    audit?.localFirstFound === true &&
    audit?.candidateCount === 1 &&
    audit?.safetyGate?.pass === true &&
    audit?.decisionSimulation?.simulatedWinner === "HIDROLANDIA_LOCALFIRST" &&
    audit?.decisionSimulation?.wouldReplaceCurrent === true &&
    candidateSafety.startsWith("PARTIAL_") &&
    setorStrong &&
    streetStrong
  );
}

function buildHidrolandiaLocalFirstPartialConfidence(finalSource: string): GeocodeConfidenceResult {
  const isQuadra = finalSource === "LOCALFIRST_HIDROLANDIA_SETOR_RUA_QUADRA";
  const isAfterHere = finalSource === "LOCALFIRST_HIDROLANDIA_RUA_FALLBACK";
  return {
    confidence: isQuadra ? 78 : isAfterHere ? 64 : 68,
    level: "MEDIUM",
    hardMismatch: false,
    flags: [
      isQuadra
        ? "SOURCE_LOCALFIRST_HIDROLANDIA_SETOR_RUA_QUADRA"
        : isAfterHere
          ? "SOURCE_LOCALFIRST_HIDROLANDIA_RUA_FALLBACK"
          : "SOURCE_LOCALFIRST_HIDROLANDIA_SETOR_RUA",
      "HAS_COORDS",
      "HIDROLANDIA_LOCALFIRST_PARTIAL",
      isQuadra
        ? "HIDROLANDIA_SETOR_RUA_QUADRA_CONFIRMED"
        : isAfterHere
          ? "HIDROLANDIA_SETOR_RUA_AFTER_HERE_CONFIRMED"
          : "HIDROLANDIA_SETOR_RUA_CONFIRMED",
    ],
    reasons: [
      "LocalFirst Hidrolandia aplicado como resultado parcial.",
      isQuadra
        ? "Setor, rua e quadra confirmados por indice local; lote nao foi tratado como exato."
        : isAfterHere
          ? "Setor e rua confirmados por indice local apos falha ou rejeicao do HERE."
          : "Setor e rua confirmados por indice local; lote nao foi tratado como exato.",
      "Ancora parcial dentro da cobertura cadastral.",
    ],
  };
}

function buildHereHouseNumberValidatedConfidence(): GeocodeConfidenceResult {
  return {
    confidence: 92,
    level: "HIGH",
    hardMismatch: false,
    flags: [
      "SOURCE_HERE_GEOCODE",
      "HAS_COORDS",
      "RUA_EXACT",
      "CIDADE_MATCH",
      "CEP_MATCH",
      "RESULT_HOUSENUMBER",
      "HERE_GENERIC_DISTRICT_IGNORED",
    ],
    reasons: [
      "HERE retornou houseNumber com rua, numero, cidade e CEP compativeis.",
      "District generico igual a cidade foi ignorado como divergencia de bairro.",
    ],
  };
}

type MemoryKeyCandidate = {
  key: string;
  kind: "exact" | "base" | CondoMemoryKeyKind;
};

function buildMemoryKeyCandidates(args: {
  addressRaw: string;
  cityForKey: string;
}) {
  const exactKey = normalizeKey(`${args.addressRaw} ${args.cityForKey}`);
  const baseAddressRaw = makeBaseAddress(args.addressRaw);
  const memoryBaseKey =
    baseAddressRaw && normalizeKey(baseAddressRaw) !== normalizeKey(args.addressRaw)
      ? normalizeKey(`${baseAddressRaw} ${args.cityForKey}`)
      : null;
  const condoPlan = buildCondoMemoryKeyPlan(args.addressRaw, args.cityForKey);

  const candidates: MemoryKeyCandidate[] = [];
  const seen = new Set<string>();
  const push = (candidate: MemoryKeyCandidate) => {
    if (!candidate.key || seen.has(candidate.key)) return;
    seen.add(candidate.key);
    candidates.push(candidate);
  };

  push({ key: exactKey, kind: "exact" });
  for (const alias of condoPlan.keys) {
    push({ key: alias.key, kind: alias.kind });
  }
  if (memoryBaseKey) {
    push({ key: memoryBaseKey, kind: "base" });
  }

  return {
    exactKey,
    baseAddressRaw,
    memoryBaseKey,
    condoPlan,
    candidates,
  };
}
function buildAparecidaBlockedLocalFirstPair(args: {
  expectedBairro: string;
  localBairro: string;
  quadra: string;
  lote: string;
}): AparecidaBlockedLocalFirstPair | null {
  const expectedBairroKey = normalizeKey(args.expectedBairro || "");
  const localBairroKey = normalizeKey(args.localBairro || "");
  if (!expectedBairroKey || !localBairroKey) return null;

  return {
    expectedBairro: args.expectedBairro,
    localBairro: args.localBairro,
    quadra: args.quadra,
    lote: args.lote,
    motivo: "APARECIDA_BAIRRO_MISMATCH",
    blockedPairKey: `${expectedBairroKey}->${localBairroKey}`,
  };
}

function normalizeAparecidaLocalStreetKey(value: string) {
  let t = normalizeKey(value)
    .replace(/\bRUA\b/g, "R")
    .replace(/\bR\b/g, "R")
    .replace(/\bAVENIDA\b/g, "AV")
    .replace(/\bAV\b/g, "AV")
    .replace(/\bALAMEDA\b/g, "AL")
    .replace(/\bAL\b/g, "AL")
    .replace(/\bTRAVESSA\b/g, "TV")
    .replace(/\bTV\b/g, "TV")
    .replace(/\bPRACA\b/g, "PRC")
    .replace(/\bPCA\b/g, "PRC")
    .replace(/\bPC\b/g, "PRC")
    .replace(/\s*-\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  t = t.replace(/\b(\d+)\s+([A-Z])\b/g, "$1 $2");
  return t;
}

function stripAparecidaStreetType(value: string) {
  return value.replace(/^(?:R|AV|AL|TV|PRC)\s+/, "").trim();
}

function isShortAparecidaStreetKey(value: string) {
  const key = stripAparecidaStreetType(value);
  return key.length < 4 || /^[A-Z]$/.test(key);
}

function isCodeLikeAparecidaStreetKey(value: string) {
  return /^(?:R|AV|AL|TV|PRC)?\s*\d+\s*[A-Z]?$/.test(value.trim());
}

function compareAparecidaLocalStreet(expected: string, actual: string) {
  const left = normalizeAparecidaLocalStreetKey(expected);
  const right = normalizeAparecidaLocalStreetKey(actual);
  if (!left || !right || isShortAparecidaStreetKey(left) || isShortAparecidaStreetKey(right)) {
    return null;
  }

  if (left === right) return true;

  const leftWithoutType = stripAparecidaStreetType(left);
  const rightWithoutType = stripAparecidaStreetType(right);
  const leftCode = isCodeLikeAparecidaStreetKey(left);
  const rightCode = isCodeLikeAparecidaStreetKey(right);
  if (!leftCode && !rightCode && leftWithoutType.length >= 8 && leftWithoutType === rightWithoutType) {
    return true;
  }

  return false;
}

function buildAparecidaLocalStreetShadow(args: {
  debugMemory: boolean;
  isAparecida: boolean;
  finalRankedKind: string | null;
  expectedRua: string;
  bairro: string;
  quadra: string;
  lote: string;
}): AparecidaLocalStreetShadow | null {
  if (!args.debugMemory || !args.isAparecida || args.finalRankedKind !== "local") {
    return null;
  }

  const hasLocalCandidateKey =
    !!String(args.bairro || "").trim() &&
    !!String(args.quadra || "").trim() &&
    !!String(args.lote || "").trim();
  const record = hasLocalCandidateKey
    ? findAparecidaLocalStreetCandidate({
        bairro: args.bairro,
        quadra: args.quadra,
        lote: args.lote,
      })
    : null;

  if (!record) {
    return {
      expectedRua: args.expectedRua,
      localStreetFullName: "",
      nearDist: null,
      streetStatus: "STREET_NOT_CHECKED",
      streetMatch: null,
    };
  }

  const localStreetFullName = String(record.streetFullName || "").trim();
  const nearDist = Number.isFinite(record.nearDist) ? Number(record.nearDist) : null;

  if (!localStreetFullName) {
    return {
      expectedRua: args.expectedRua,
      localStreetFullName,
      nearDist,
      streetStatus: "STREET_MISSING",
      streetMatch: null,
    };
  }

  if (nearDist == null || nearDist > 20) {
    return {
      expectedRua: args.expectedRua,
      localStreetFullName,
      nearDist,
      streetStatus: "STREET_UNSAFE_NEAR_DIST",
      streetMatch: null,
    };
  }

  const streetMatch = compareAparecidaLocalStreet(args.expectedRua, localStreetFullName);
  if (streetMatch == null) {
    return {
      expectedRua: args.expectedRua,
      localStreetFullName,
      nearDist,
      streetStatus: "STREET_NOT_CHECKED",
      streetMatch: null,
    };
  }

  return {
    expectedRua: args.expectedRua,
    localStreetFullName,
    nearDist,
    streetStatus: streetMatch ? "STREET_MATCH" : "STREET_MISMATCH",
    streetMatch,
  };
}

function normalizedIncludesEither(expected: string, actual: string) {
  const left = normalizeKey(expected);
  const right = normalizeKey(actual);
  return !!left && !!right && (left.includes(right) || right.includes(left));
}

function buildAparecidaContextShadow(args: {
  isAparecida: boolean;
  expectedRua: string;
  actualRua: string;
  actualRuaSource: "input" | "candidate" | "arcgis" | "unknown";
  expectedBairro: string;
  actualBairro: string;
  expectedQuadra: string;
  actualQuadra: string;
  expectedLote: string;
  actualLote: string;
  source: string | null;
  localCandidate?: AparecidaShadowDebug["localCandidate"];
}): AparecidaShadowDebug | null {
  if (!args.isAparecida) return null;

  const flags: string[] = [];
  const expectedQuadra = String(args.expectedQuadra || "").trim();
  const actualQuadra = String(args.actualQuadra || "").trim();
  const expectedLote = String(args.expectedLote || "").trim();
  const actualLote = String(args.actualLote || "").trim();

  const bairroMismatch =
    !!String(args.expectedBairro || "").trim() &&
    !!String(args.actualBairro || "").trim() &&
    !normalizedIncludesEither(args.expectedBairro, args.actualBairro);

  const ruaVerified = args.actualRuaSource === "candidate" || args.actualRuaSource === "arcgis";
  const ruaMismatch =
    ruaVerified &&
    !!String(args.expectedRua || "").trim() &&
    !!String(args.actualRua || "").trim() &&
    !normalizedIncludesEither(args.expectedRua, args.actualRua);

  const qlMatch =
    !!expectedQuadra &&
    !!actualQuadra &&
    !!expectedLote &&
    !!actualLote &&
    sameQLValue(expectedQuadra, actualQuadra) &&
    sameQLValue(expectedLote, actualLote);
  const localRuaNotVerified = args.source === "local" && !ruaVerified;

  if (bairroMismatch) flags.push("APARECIDA_BAIRRO_MISMATCH_SHADOW");
  if (ruaMismatch) flags.push("APARECIDA_RUA_MISMATCH_SHADOW");
  if (qlMatch && (bairroMismatch || ruaMismatch)) {
    flags.push("APARECIDA_QL_MATCH_BUT_CONTEXT_MISMATCH_SHADOW");
  }
  if (localRuaNotVerified) flags.push("APARECIDA_LOCAL_RUA_NOT_VERIFIED_SHADOW");
  if (qlMatch && localRuaNotVerified) flags.push("APARECIDA_LOCAL_QL_ONLY_MATCH_SHADOW");
  if (qlMatch && bairroMismatch && localRuaNotVerified) {
    flags.push("APARECIDA_LOCAL_BAIRRO_MISMATCH_WITH_UNVERIFIED_RUA_SHADOW");
  }

  if (!flags.length) return null;

  return {
    flags,
    expectedRua: args.expectedRua,
    actualRua: args.actualRua,
    actualRuaSource: args.actualRuaSource,
    expectedBairro: args.expectedBairro,
    actualBairro: args.actualBairro,
    expectedQuadra,
    actualQuadra,
    expectedLote,
    actualLote,
    source: args.source,
    localCandidate: args.localCandidate || null,
  };
}

function isWeakStreetForMemoryHint(value: string) {
  const rua = normalizeKey(value);

  return (
    !rua ||
    rua.length < 8 ||
    /^(RUA|R|AVENIDA|AV|ALAMEDA|TRAVESSA|TV|VIELA|VIA)\s+\d+(?:\s+[A-Z])?$/i.test(rua)
  );
}
function stripQuadraLoteFromQuery(q: string) {
  let t = separateCompactQuadraLoteTokens(q);
  t = t.replace(/\b(?:QDR|QUAD)\.?\s*[-:]?\s*\d+[A-Z]?\b/gi, " ");
  t = t.replace(
    /\b(QUADRA|QD|Q(?![A-Z]))\.?\s*[-:]?\s*[A-Z0-9\-]+(?:\s+(?:LOTE|LOT|LT|L(?![A-Z]))\.?\s*[-:]?\s*[A-Z0-9\-]+(?:\s+[A-Z])?)?/gi,
    " ",
  );
  t = t.replace(/\b(LOTE|LOT|LT|L(?![A-Z]))\.?\s*[-:]?\s*[A-Z0-9\-]+(?:\s+[A-Z])?\b/gi, " ");
  t = t.replace(/\s+,/g, ",").replace(/,+/g, ",").replace(/\s{2,}/g, " ").trim();
  return t;
}

// ======= detectar "apartamento" (pra NÃO buscar) =======
function hasQuadraLoteText(s: string) {
  const up = String(s || "").toUpperCase();
  return /\b(QD|QUADRA|Q\.)\b/.test(up) || /\b(LT|LOTE|L\.)\b/.test(up);
}

function makeBaseAddress(address: string) {
  return String(address || "")
    .replace(/\b(APTO|APT|APART|APARTAMENTO)\b\s*[-:]?\s*[\w\/\-.]+/gi, " ")
    .replace(/\b(BLOCO|BL)\b\s*[-:]?\s*[\w\/\-.]+/gi, " ")
    .replace(/\b(TORRE)\b\s*[-:]?\s*[\w\/\-.]+/gi, " ")
    .replace(/\b(SALA)\b\s*[-:]?\s*[\w\/\-.]+/gi, " ")
    .replace(/\b(ED|EDIF|EDIFICIO|PREDIO)\b\s*[-:]?\s*[^,]+/gi, " ")
    .replace(/\b(EDIFICIO|EDIF[IÍ]CIO|EDIF\.?)\b\s*[-:]?\s*[^,]+/gi, " ")
    .replace(/\b(CONDOMINIO|CONDOM[IÍ]NIO|COND\.?)\b\s*[-:]?\s*[^,]+/gi, " ")
    .replace(/\b(RESIDENCIAL|RES\.)\b\s*[-:]?\s*[^,]+/gi, " ")
    .replace(/\s+,/g, ",")
    .replace(/,+/g, ",")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function isApartmentLike(s: string) {
  const up = normalizeKey(String(s || ""));
  return /\b(APT|APTO|APART|APARTAMENTO|AP|BLOCO|TORRE|ED|EDIF|PREDIO|CONDOMINIO|RESIDENCIAL|ANDAR|SALA)\b/.test(
    up,
  );
}

// Fallback regex (quando Gemini falha)
function extractByRegex(raw: string) {
  const up = String(raw || "").toUpperCase();

  let rua = "";
  const ruaMatch = up.match(
    /\b(RUA|AVENIDA|AV\.|AV|ALAMEDA|TRAVESSA|TV\.|TV|VIELA|VIA|R\.|R)\s+([A-Z0-9\-\s\.]+?)(?=\s*(?:,|$|\b(?:QDRA\.?\s*\d|QDA\.?\s*\d|QDR\.?\s*\d|QUAD\.?\s*\d|QD|QUADRA|Q\.|LTS|LTT|LTE|LT|LOTE|L\.)\b))/,
  );
  if (ruaMatch) {
    rua = `${ruaMatch[1]} ${ruaMatch[2]}`.replace(/\s{2,}/g, " ").trim();
    rua = rua
      .replace(/^AVENIDA\b/, "Avenida")
      .replace(/^AV\.?\b/, "Av.")
      .replace(/^AV\b/, "Av.")
      .replace(/^RUA\b/, "Rua")
      .replace(/^R\.?\b/, "R")
      .replace(/^ALAMEDA\b/, "Alameda")
      .replace(/^TRAVESSA\b/, "Travessa")
      .replace(/^TV\.?\b/, "Tv.")
      .replace(/^VIELA\b/, "Viela")
      .replace(/^VIA\b/, "Via");
  }

  let quadra = "";
  const qd = up.match(
    new RegExp(
      String.raw`\b(QDRA|QDA|QDR|QD|QUADRA|QUAD|Q\.)\.?\s*(${QUADRA_LOTE_TOKEN})(?:\s+([A-Z]))?${QUADRA_LOTE_VALUE_END}`,
    ),
  );
  if (qd) quadra = String(qd[2] || "").trim();

  let lote = "";
  const lt = up.match(
    new RegExp(
      String.raw`\b(LTS|LTT|LTE|LT|LOTE|LOT|L\.)\s*(${QUADRA_LOTE_TOKEN})(?:\s+([A-Z]))?${QUADRA_LOTE_VALUE_END}`,
    ),
  );
  if (lt) {
    const base = String(lt[2] || "").trim();
    const suffix = String(lt[3] || "").trim();
    lote = `${base}${suffix}`.trim();
  }

  return { rua, quadra, lote };
}
// ✅ Regex SMART: pega Q/L em vários formatos (Q40 L27, QD40LT27, QUADRA 40 LOTE 27, etc)

const QUADRA_LOTE_CONTEXT_NOISE =
  /\b(BLOCO|BL|APTO|APT|APARTAMENTO|CASA|EMPORIO|BARBEARIA|SHOPPING|LOJA|SALA|TORRE|CONDOMINIO|EDIFICIO|COMERCIAL)\b/;

function hasBlockedQuadraLoteContext(text: string, start: number, end: number) {
  const left = Math.max(0, start - 32);
  const right = Math.min(text.length, end + 32);
  return QUADRA_LOTE_CONTEXT_NOISE.test(text.slice(left, right));
}

function findFirstSafeMatch(text: string, pattern: RegExp) {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const globalPattern = new RegExp(pattern.source, flags);

  for (const match of text.matchAll(globalPattern)) {
    const index = match.index ?? 0;
    if (!hasBlockedQuadraLoteContext(text, index, index + match[0].length)) {
      return match;
    }
  }

  return null;
}

const QUADRA_LOTE_VALUE_END =
  String.raw`(?=\s*(?:,|\.|$|\b(?:LTS|LTT|LTE|LOTE|LOT|LT|L(?![A-Z])|QDRA|QDA|QUADRA|QUAD|QDR|QD|Q)\b|\b(?:CASA|CS|BLOCO|BL|APTO|APT|APARTAMENTO|EMPORIO|BARBEARIA|SHOPPING|LOJA|SALA|TORRE|CONDOMINIO|CONDOMÍNIO|EDIFICIO|COMERCIAL|PORTAO|PORTÃO|ESQUINA|FUNDO|FUNDOS|SOBRADO)\b))`;

const QUADRA_LOTE_TOKEN =
  String.raw`(?:[A-Z](?:\s*[-:]?\s*\d+[A-Z0-9\-]*)?|[A-Z]|\d+[A-Z0-9]{0,5}(?:-[A-Z0-9]{1,3})?)`;

const QUADRA_LOTE_NUMERIC_TOKEN =
  String.raw`(?:\d+[A-Z0-9]{0,5}(?:-[A-Z0-9]{1,3})?)`;

const GOIANIA_QD_LT_COMPLEMENT_MARKER =
  String.raw`(?:CASA|CS|AP|APTO|APARTAMENTO|BLOCO|BL|PORTAO|PORTÃO|FUNDOS|FUNDO|ESQUINA|SOBRADO|SALA|TORRE|CONDOMINIO|CONDOMÍNIO)`;

type QuadraLoteSmartOptions = {
  allowGoianiaSafeVariants?: boolean;
};

type ParserCampoOrigem =
  | "address"
  | "complemento"
  | "observacao"
  | "bairro"
  | "referencia";

type QuadraLoteSmartResult = {
  quadra: string;
  lote: string;
  inferredQdLt?: boolean;
  inferredPattern?: string | null;
  parserRule?: string | null;
  parserSource?: string | null;
  parserConfidence?: "HIGH" | "LOW" | null;
  campoOrigem?: ParserCampoOrigem | null;
  parserInputOriginal?: string | null;
};

type TrindadeCompactDdQuadraLoteResult = QuadraLoteSmartResult & {
  rua: string;
};

function emptyQuadraLoteSmartResult(): QuadraLoteSmartResult {
  return {
    quadra: "",
    lote: "",
    inferredQdLt: false,
    inferredPattern: null,
    parserRule: null,
    parserSource: null,
    parserConfidence: null,
    campoOrigem: null,
    parserInputOriginal: null,
  };
}

function extractTrindadeCompactDdQuadraLote(raw: string): TrindadeCompactDdQuadraLoteResult | null {
  const text = String(raw || "").trim();
  if (!text) return null;

  const match = text.match(
    /\b((?:RUA|R\.?|AVENIDA|AV\.?|AV|ALAMEDA|TRAVESSA|TV\.?|TV|VIELA|VIA)\s+.*?\d[A-Z]?)\s*DD\s*([0-9]{1,4}[A-Z]?)\s*LT\.?\s*([0-9]{1,4}[A-Z]?)\b/i,
  );
  if (!match) return null;

  const rua = String(match[1] || "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^RUA\b/i, "Rua")
    .replace(/^R\.?\b/i, "R")
    .replace(/^AVENIDA\b/i, "Avenida")
    .replace(/^AV\.?\b/i, "Av.")
    .replace(/^ALAMEDA\b/i, "Alameda")
    .replace(/^TRAVESSA\b/i, "Travessa")
    .replace(/^TV\.?\b/i, "Tv.")
    .replace(/^VIELA\b/i, "Viela")
    .replace(/^VIA\b/i, "Via");

  if (!rua) return null;

  return {
    rua,
    quadra: String(match[2] || "").toUpperCase().replace(/[^A-Z0-9\-]/g, ""),
    lote: String(match[3] || "").toUpperCase().replace(/[^A-Z0-9\-]/g, ""),
    inferredQdLt: false,
    inferredPattern: null,
    parserRule: "trindade_compact_dd_qd_lt",
    parserSource: "address",
    parserConfidence: "HIGH",
    campoOrigem: "address",
    parserInputOriginal: text,
  };
}

function normalizeContextFieldName(value: string) {
  return normalizeKey(value).replace(/\s+/g, "");
}

function pickContextText(row: InputRow, names: string[]) {
  const targets = new Set(names.map(normalizeContextFieldName));

  for (const [key, value] of Object.entries(row || {})) {
    if (!targets.has(normalizeContextFieldName(key))) continue;
    const text = String(value ?? "").trim();
    if (text) return text;
  }

  return "";
}

function withParserCandidateMetadata(
  result: QuadraLoteSmartResult,
  campoOrigem: ParserCampoOrigem,
  parserInputOriginal: string,
): QuadraLoteSmartResult {
  if (!result.quadra || !result.lote) return result;

  return {
    ...result,
    parserSource: campoOrigem,
    campoOrigem,
    parserInputOriginal,
  };
}

function sameParserCandidate(left: QuadraLoteSmartResult, right: QuadraLoteSmartResult) {
  return (
    normalizeKey(left.quadra) === normalizeKey(right.quadra) &&
    normalizeKey(left.lote) === normalizeKey(right.lote)
  );
}

function resolveParserCandidatesByConfidence(
  candidates: QuadraLoteSmartResult[],
  confidence: "HIGH" | "LOW",
): QuadraLoteSmartResult {
  const scoped = candidates.filter(
    (candidate) =>
      candidate.quadra &&
      candidate.lote &&
      candidate.parserConfidence === confidence,
  );

  if (!scoped.length) return emptyQuadraLoteSmartResult();

  const first = scoped[0];
  const allSame = scoped.every((candidate) => sameParserCandidate(first, candidate));

  if (allSame) {
    return {
      ...first,
      parserRule:
        scoped.length > 1
          ? `${first.parserRule || "context_qd_lt"}_same_${confidence.toLowerCase()}`
          : first.parserRule,
    };
  }

  return {
    ...emptyQuadraLoteSmartResult(),
    inferredQdLt: confidence === "LOW",
    inferredPattern: `conflicting_${confidence.toLowerCase()}_context_qd_lt`,
    parserRule: `context_qd_lt_conflict_${confidence.toLowerCase()}`,
    parserSource: scoped.map((candidate) => candidate.campoOrigem).filter(Boolean).join("|"),
    parserConfidence: confidence,
  };
}

function resolveQuadraLoteContext(args: {
  row: InputRow;
  addressRaw: string;
  complemento: string;
  observacaoPlanilha: string;
  observacaoNormalizada: string;
  bairroIn: string;
  referencia: string;
  allowGoianiaSafeVariants: boolean;
}): QuadraLoteSmartResult {
  const sources: Array<{ campoOrigem: ParserCampoOrigem; text: string }> = [
    { campoOrigem: "address", text: args.addressRaw },
    { campoOrigem: "complemento", text: args.complemento },
    { campoOrigem: "observacao", text: args.observacaoPlanilha },
    { campoOrigem: "observacao", text: args.observacaoNormalizada },
    { campoOrigem: "bairro", text: args.bairroIn },
    { campoOrigem: "referencia", text: args.referencia },
  ];
  const seen = new Set<string>();
  const candidates: QuadraLoteSmartResult[] = [];

  for (const source of sources) {
    const parserInputOriginal = String(source.text || "").trim();
    if (!parserInputOriginal) continue;

    const dedupeKey = `${source.campoOrigem}|${parserInputOriginal}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const candidate = withParserCandidateMetadata(
      extractQuadraLoteSmart(parserInputOriginal, {
        allowGoianiaSafeVariants: args.allowGoianiaSafeVariants,
      }),
      source.campoOrigem,
      parserInputOriginal,
    );

    if (candidate.quadra && candidate.lote) candidates.push(candidate);
  }

  const high = resolveParserCandidatesByConfidence(candidates, "HIGH");
  if (high.quadra && high.lote) return high;
  if (high.parserRule === "context_qd_lt_conflict_high") return high;

  return resolveParserCandidatesByConfidence(candidates, "LOW");
}

function mergeParserCandidateValue(...values: string[]) {
  return values.find((value) => String(value || "").trim()) || "";
}

function cleanGoianiaBairroText(value: string) {
  return String(value || "")
    .normalize("NFC")
    .replace(/[;,]+/g, " ")
    .replace(/\s*[-–—]\s*$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function stripGoianiaQdLtAndComplementFromBairro(value: string) {
  let text = separateCompactQuadraLoteTokens(value);
  text = text.replace(
    new RegExp(
      String.raw`\b(?:QUADRA|QUAD|QDRA|QDR|QDA|QD|QR|GD|GDR|Q)\.?\s*[-:]?\s*[A-Z0-9\-]+(?:\s+(?:LOTE|LTS|LTT|LTE|LOT|LT|L(?![A-Z]))\.?\s*[-:]?\s*[A-Z0-9\-]+)?\b.*$`,
      "i",
    ),
    " ",
  );
  text = text.replace(
    new RegExp(String.raw`\b${GOIANIA_QD_LT_COMPLEMENT_MARKER}\b\s*[-:]?\s*[\w\/\-.]*.*$`, "i"),
    " ",
  );
  return cleanGoianiaBairroText(text);
}

function normalizeGoianiaBairroParser(raw: string, extracted: QuadraLoteSmartResult) {
  const before = String(raw || "").trim();
  const after = stripGoianiaQdLtAndComplementFromBairro(before);

  return {
    bairro: after,
    bairroParserCleaned: !!before && normalizeKey(before) !== normalizeKey(after),
    bairroParserExtractedQdLt: !!extracted.quadra && !!extracted.lote,
    bairroBeforeParser: before || null,
    bairroAfterParser: after || null,
  };
}

function normalizeCompoundLoteValue(value: string, suffix = "") {
  const raw = String(value || "").trim();
  if (!/[\/]/.test(raw)) return normalizeQLValue(raw, suffix);

  const parts = raw
    .split("/")
    .map((part) => normalizeQLValue(part))
    .filter(Boolean);

  return parts.length >= 2 ? parts.join("/") : normalizeQLValue(raw, suffix);
}

function extractGoianiaSafeQuadraLotePair(up: string): QuadraLoteSmartResult {
  const separator = String.raw`[\s._,\-:]*`;
  const quadraMarker = String.raw`(?:QUADRA|QUAD|QDRA|QDR|QDA|QD|QR|GD|GDR|Q)`;
  const loteMarker = String.raw`(?:LOTE|LTS|LTT|LTE|LOT|LT|L(?![A-Z]))`;
  const quadraValue = String.raw`(?:[A-Z]{2,3}\d+[A-Z0-9\-]*|\d+[A-Z0-9\-]*)`;
  const loteValue = String.raw`(?:\d+[A-Z]?(?:\s*/\s*\d+[A-Z]?)?|[A-Z]\d+[A-Z]?)`;
  const valueEnd = String.raw`(?=\s*(?:,|\.|$|\b(?:CASA|CS|SOBRADO|FUNDO|FUNDOS|PORTAO|PORTÃO|ESQUINA|COND|CONDOMINIO|COMERCIAL|OFICINA)\b))`;
  const pair = up.match(
    new RegExp(
      String.raw`\b(${quadraMarker})\.?${separator}0*(${quadraValue})${separator}(${loteMarker})\.?${separator}0*(${loteValue})(?:\s+([A-Z]))?${valueEnd}`,
    ),
  );

  if (!pair) return { quadra: "", lote: "" };

  const [, marker, quadraRaw, loteMarkerRaw, loteRaw, suffix] = pair;
  const hasApprovedVariant =
    /^[A-Z]{2,3}\d/.test(quadraRaw) ||
    /^(QDA|QDRA)$/.test(marker) ||
    /^(QR|GD|GDR)$/.test(marker) ||
    /^(LTS|LTT|LTE)$/.test(loteMarkerRaw) ||
    /[._,]/.test(pair[0]);

  if (!hasApprovedVariant) return { quadra: "", lote: "" };

  return {
    quadra: normalizeQLValue(quadraRaw),
    lote: normalizeCompoundLoteValue(loteRaw, suffix),
    inferredQdLt: false,
    inferredPattern: null,
    parserRule: "goiania_safe_explicit_pair",
    parserSource: "address",
    parserConfidence: "HIGH",
  };
}

function hasUnsafeInferredQdLtContext(up: string) {
  if (
    /\b(AP|APT|APTO|APARTAMENTO|BLOCO|BL|SALA|PORTAO|PORTÃO|CASA|CS|SN|S\/N|SEM NUMERO|COMERCIAL|LOJA|OFICINA|ACADEMIA)\b/.test(
      up,
    )
  ) {
    return true;
  }

  if (/\b(?:RUA|R)\s+\d+[A-Z]?\s*,?\s+\d+\b/.test(up)) return true;
  if (/\b(?:RUA|R)\s+[A-Z0-9\s]+,\s*\d+\b/.test(up) && !/\b(QD|QDA|QDRA|QUADRA|QDR|Q|LT|LTE|LOTE|L)\b/.test(up)) {
    return true;
  }
  return false;
}

function extractInferredGoianiaQuadraLote(up: string): QuadraLoteSmartResult {
  if (hasUnsafeInferredQdLtContext(up)) return emptyQuadraLoteSmartResult();

  const patterns: Array<{ pattern: RegExp; label: string }> = [
    {
      label: "qd_marker_number_space_number",
      pattern: /\b(?:QDRA|QDA|QUADRA|QUAD|QDR|QD|QR|GD|GDR|Q)\s*0*(\d{1,4}[A-Z]?)\s+0*(\d{1,4}[A-Z]?)\b/,
    },
    {
      label: "number_lote_marker_number",
      pattern: /\b0*(\d{1,4}[A-Z]?)\s+(?:LTS|LTT|LTE|LOTE|LOT|LT|L(?![A-Z]))\.?\s*0*(\d{1,4}[A-Z]?)\b/,
    },
    {
      label: "number_slash_number",
      pattern: /\b0*(\d{1,4}[A-Z]?)\s*\/\s*0*(\d{1,4}[A-Z]?)\b/,
    },
    {
      label: "number_dash_number",
      pattern: /\b0*(\d{1,4}[A-Z]?)\s*-\s*0*(\d{1,4}[A-Z]?)\b/,
    },
  ];

  for (const item of patterns) {
    const match = up.match(item.pattern);
    if (!match) continue;

    return {
      quadra: normalizeQLValue(match[1]),
      lote: normalizeQLValue(match[2]),
      inferredQdLt: true,
      inferredPattern: item.label,
      parserRule: "goiania_inferred_qd_lt",
      parserSource: "address",
      parserConfidence: "LOW",
    };
  }

  return emptyQuadraLoteSmartResult();
}

function extractQuadraLoteSmart(
  raw: string,
  options: QuadraLoteSmartOptions = {},
): QuadraLoteSmartResult {
  const up = separateCompactQuadraLoteTokens(raw).toUpperCase();
  const hasApartmentNoise = /\b(BLOCO|BL|APTO|APT|APARTAMENTO)\b/.test(up);

  let quadra = "";
  let lote = "";

  if (options.allowGoianiaSafeVariants) {
    const safePair = extractGoianiaSafeQuadraLotePair(up);
    if (safePair.quadra && safePair.lote) {
      return safePair;
    }
  }

  const explicitApQuadraPair = findFirstSafeMatch(
    up,
    new RegExp(
      String.raw`\b(?:QUADRA|QUAD|QDRA|QDR|QDA|QD)\.?\s*[:\-]?\s*(AP)\s+0*([0-9][A-Z0-9\-]*)\s+(?:LTS|LTT|LTE|LOTE|LOT|LT)\.?\s*[:\-]?\s*0*([0-9][A-Z0-9\-]*)(?:\s+([A-Z])(?=\s*(?:,|\.|$|\b(?:CASA|CS|BLOCO|BL|APTO|APT|APARTAMENTO|EMPORIO|BARBEARIA|SHOPPING|LOJA|SALA|TORRE|CONDOMINIO|CONDOMÍNIO|EDIFICIO|COMERCIAL|PORTAO|PORTÃO|ESQUINA|FUNDO|FUNDOS|SOBRADO)\b)))?\b`,
    ),
  );
  if (explicitApQuadraPair) {
    return {
      quadra: `${explicitApQuadraPair[1]} ${normalizeQLValue(explicitApQuadraPair[2])}`.trim(),
      lote: normalizeQLValue(explicitApQuadraPair[3], explicitApQuadraPair[4]),
      inferredQdLt: false,
      inferredPattern: null,
      parserRule: "explicit_qd_ap_lt",
      parserSource: "address",
      parserConfidence: "HIGH",
    };
  }

  const qiMatch = up.match(
    new RegExp(
      String.raw`\b(?:QUADRA|QUAD|QDR|QD|Q)\.?\s*QI\s*0*([0-9][A-Z0-9\-]*)\b`,
    ),
  );
  if (qiMatch) quadra = `QI${normalizeQLValue(qiMatch[1])}`.trim();

  // 1) formatos explícitos: QUADRA/QD/Q + valor
  // pega: "QUADRA 40", "QD40", "Q. 40", "Q40", "Q-40"
  const qMatch =
    findFirstSafeMatch(
      up,
      new RegExp(
        String.raw`\b(?:QUADRA|QUAD|QDRA|QDR|QDA|QD)\.?\s*[:\-]?\s*(${QUADRA_LOTE_TOKEN})(?:\s+([A-Z]))?${QUADRA_LOTE_VALUE_END}`,
      ),
    ) ||
    findFirstSafeMatch(
      up,
      new RegExp(String.raw`\bQ\.?\s*[:\-]?\s*(${QUADRA_LOTE_NUMERIC_TOKEN})(?:\s+([A-Z]))?${QUADRA_LOTE_VALUE_END}`),
    );
  if (qMatch) {
    const normalizedQuadra = normalizeQLValue(qMatch[1], qMatch[2]);
    if (!(hasApartmentNoise && normalizedQuadra.length === 1) && (!quadra || normalizedQuadra.length > quadra.length)) {
      quadra = normalizedQuadra;
    }
  }

  // 2) formatos explícitos: LOTE/LT/L + valor
  // pega: "LOTE 27", "LT27", "L. 27", "L27", "L-27"
  const lHyphenMatch = up.match(
    new RegExp(
      String.raw`\b(?:LTS|LTT|LTE|LOTE|LOT|LT)\.?\s*[:\-]?\s*0*(\d+)\s*-\s*([A-Z0-9]{1,3})${QUADRA_LOTE_VALUE_END}`,
    ),
  );
  const lMatch =
    lHyphenMatch ||
    findFirstSafeMatch(
      up,
      new RegExp(
        String.raw`\b(?:LTS|LTT|LTE|LOTE|LOT|LT)\.?\s*[:\-]?\s*(${QUADRA_LOTE_TOKEN})(?:\s+([A-Z]))?${QUADRA_LOTE_VALUE_END}`,
      ),
    ) ||
    findFirstSafeMatch(
      up,
      new RegExp(String.raw`\bL(?![A-Z])\.?\s*[:\-]?\s*(${QUADRA_LOTE_NUMERIC_TOKEN})(?:\s+([A-Z]))?${QUADRA_LOTE_VALUE_END}`),
    );
  if (lMatch) {
    const normalizedLote = lHyphenMatch
      ? normalizeQLValue(`${lMatch[1]}-${lMatch[2]}`)
      : normalizeQLValue(lMatch[1], lMatch[2]);
    if (!(hasApartmentNoise && normalizedLote.length === 1) && (!lote || normalizedLote.length > lote.length)) {
      lote = normalizedLote;
    }
  }

  // 3) grudado tipo "QD40LT27" ou "Q40L27"
  if (!quadra || !lote) {
    const glued = up.match(/\b(?:QUADRA|QUAD|QDRA|QDR|QDA|QD|QR|GD|GDR|Q)\.?\s*0*([0-9][A-Z0-9]{0,5})\s*(?:LOTE|LTS|LTT|LTE|LOT|LT|L(?![A-Z]))\.?\s*0*([0-9][A-Z0-9]{0,5})(?:\s+([A-Z]))?\b/);
    if (glued) {
      if (!quadra) quadra = normalizeQLValue(glued[1]);
      if (!lote) lote = normalizeQLValue(glued[2], glued[3]);
    }
  }

  // 4) ordem invertida: "L27 Q40"
  if (!quadra || !lote) {
    const inv = up.match(/\b(?:LOTE|LTS|LTT|LTE|LOT|LT|L(?![A-Z]))\.?\s*0*([0-9][A-Z0-9]{0,5})(?:\s+([A-Z]))?\s*(?:QUADRA|QUAD|QDRA|QDR|QDA|QD|QR|GD|GDR|Q)\.?\s*0*([0-9][A-Z0-9]{0,5})\b/);
    if (inv) {
      if (!lote) lote = normalizeQLValue(inv[1], inv[2]);
      if (!quadra) quadra = normalizeQLValue(inv[3]);
    }
  }

  // 5) fallback bem conservador para "40/27" ou "40-27"
  // Só aceita se existir alguma palavra de contexto QD/QUADRA/LT/LOTE no texto
  if ((!quadra || !lote) && /\b(QDR|QD|QUADRA|QUAD|LT|LOTE)\b/.test(up)) {
    const pair = up.match(/\b(\d{1,3})\s*[\/\-]\s*(\d{1,3})\b/);
    if (pair) {
      if (!quadra) quadra = normalizeQLValue(pair[1]);
      if (!lote) lote = normalizeQLValue(pair[2]);
    }
  }

  if (quadra && lote) {
    return {
      quadra,
      lote,
      inferredQdLt: false,
      inferredPattern: null,
      parserRule: "explicit_qd_lt",
      parserSource: "address",
      parserConfidence: "HIGH",
    };
  }

  if (options.allowGoianiaSafeVariants) {
    const inferred = extractInferredGoianiaQuadraLote(up);
    if (inferred.quadra && inferred.lote) return inferred;
  }

  return emptyQuadraLoteSmartResult();
}

function isAparecidaBairroNoise(value: string) {
  const up = normalizeKey(value);
  if (!up) return true;
  return /\b(APT|APTO|APART|APARTAMENTO|BLOCO|TORRE|EDIF|EDIFICIO|EDIFICIO|CONDOMINIO|RESIDENCIAL|SALA|CASA|LOJA|SOBRADO|FUNDO|IGREJA)\b/.test(up);
}

function normalizeAparecidaBairroCandidate(value: string) {
  const cleaned = String(value || "")
    .trim()
    .replace(/\s*\(([^)]*)\)\s*$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (!cleaned) return "";
  if (isAparecidaBairroNoise(cleaned)) return "";
  return cleaned;
}

function chooseAparecidaBairro(primary: string, fallback: string) {
  const fallbackClean = normalizeAparecidaBairroCandidate(fallback);
  if (fallbackClean) return fallbackClean;

  const primaryClean = normalizeAparecidaBairroCandidate(primary);
  if (primaryClean) return primaryClean;

  return "";
}

function mergeAparecidaLotValue(primary: string, fallback: string, tertiary: string, canonicalize = false) {
  const normalizeGoianiaQLValue = (value: string) => {
    let t = String(value || "")
      .trim()
      .toUpperCase()
      .replace(/[\s\-:]+/g, "");

    if (!t) return "";
    if (/^(BL|LT|L|Q|QD|QDR|QUADRA|QUAD|LOT|LOTE|SN|SN\/|S\/N)$/.test(t)) return "";

    t = t.replace(/^(?:QDR|QUADRA|QUAD|QD)(?=[A-Z0-9])/, "");
    if (/^Q\d/.test(t)) t = t.slice(1);

    if (/^(BL|LT|L|Q|QD|QDR|QUADRA|QUAD|LOT|LOTE|SN|SN\/|S\/N)$/.test(t)) return "";

    return t;
  };

  const scoreGoianiaQLValue = (value: string) => {
    const compact = String(value || "").trim().toUpperCase();
    const bareDigits = /^\d+$/.test(compact);
    const hasLetters = /[A-Z]/.test(compact);
    const startsWithLetters = /^[A-Z]/.test(compact);

    return (
      (hasLetters ? 2 : 0) +
      (startsWithLetters ? 1 : 0) +
      (!bareDigits ? 1 : 0) +
      compact.length / 100
    );
  };

  const values = [primary, fallback, tertiary]
    .map((v) => canonicalize ? normalizeQLIdentity(v) : normalizeGoianiaQLValue(v))
    .filter(Boolean);
  if (!values.length) return "";

  const digitKey = (v: string) => v.replace(/[^0-9]/g, "");
  let best = values[0];

  for (const value of values.slice(1)) {
    if (digitKey(value) !== digitKey(best)) continue;
    if (scoreGoianiaQLValue(value) > scoreGoianiaQLValue(best)) {
      best = value;
    }
  }

  return best;
}

function pickAparecidaLocalFirstCandidate(args: {
  quadra: string;
  lote: string;
  normalizedBairro: string;
  originalBairro: string;
  rua: string;
  cidade: string;
  cep: string;
}) {
  const targets = [
    { label: "normalized" as const, bairro: normalizeAparecidaBairroCandidate(args.normalizedBairro) },
    { label: "original" as const, bairro: normalizeAparecidaBairroCandidate(args.originalBairro) },
  ].filter((entry) => !!entry.bairro);

  for (const target of targets) {
    const candidate = findAparecidaLocalLotCandidate({
      quadra: args.quadra,
      lote: args.lote,
      bairro: target.bairro,
      planilhaBairro: args.originalBairro || target.bairro || "",
      rua: args.rua,
      cidade: args.cidade,
      cep: args.cep,
      allowStrongBairroAlias: true,
    });

    if (!candidate) continue;
    if (candidate.canFinalizeLocalFirst === false && !candidate.stopPaidSearch && !(candidate.territoryVerified && candidate.validationReason === "LOCAL_STREET_CONFLICT")) continue;

    return { candidate, matchedBy: target.label };
  }

  return null;
}

function pickAparecidaPartialStreetCandidate(args: {
  scored: RankedHereEntry[];
  rua: string;
  bairro: string;
  cidade: string;
  cep: string;
}) {
  const targetStreet = normalizeUrbanStreet(args.rua || "") || normalizeKey(args.rua || "");
  const targetCity = normalizeKey(args.cidade || "");
  const targetBairro = normalizeAparecidaBairroCandidate(args.bairro || "");
  if (!targetStreet || !targetCity) return null;

  let best:
    | {
        item: any;
        score: number;
        reason: "PARTIAL_STREET_LEVEL_MATCH" | "PARTIAL_SECTOR_MATCH";
      }
    | null = null;

  for (const entry of args.scored) {
    const pos = entry.it?.position;
    if (typeof pos?.lat !== "number" || typeof pos?.lng !== "number") continue;

    const address = entry.it?.address || {};
    const actualStreet = normalizeUrbanStreet(String(address.street || "")) || normalizeKey(String(address.street || ""));
    const actualCity = normalizeKey(String(address.city || address.county || ""));
    const actualBairro = normalizeAparecidaBairroCandidate(String(address.district || address.subdistrict || ""));

    const ruaOk =
      actualStreet === targetStreet ||
      actualStreet.includes(targetStreet) ||
      targetStreet.includes(actualStreet);
    if (!ruaOk) continue;

    const cidadeOk =
      actualCity === targetCity ||
      actualCity.includes(targetCity) ||
      targetCity.includes(actualCity);
    if (!cidadeOk) continue;

    const bairroOk =
      !targetBairro ||
      !actualBairro ||
      actualBairro === targetBairro ||
      actualBairro.includes(targetBairro) ||
      targetBairro.includes(actualBairro);
    if (!bairroOk) continue;

    const diag = computeGeocodeConfidence({
      source: "HERE_GEOCODE",
      expected: {
        rua: args.rua,
        bairro: args.bairro,
        cidade: args.cidade,
        cep: args.cep,
      },
      actual: {
        rua: String(address.street || ""),
        bairro: String(address.district || address.subdistrict || ""),
        cidade: String(address.city || address.county || ""),
        cep: String(address.postalCode || ""),
        resultType: String(entry.it?.resultType || ""),
      },
      hasCoords: true,
      hasQuadra: false,
      hasLote: false,
      hereSpreadMeters: 0,
      memoryStrength: "NONE",
      hardSignals: [],
    });

    if (diag.hardMismatch) continue;
    if (diag.flags.includes("CIDADE_MISMATCH")) continue;
    if (diag.flags.includes("BAIRRO_MISMATCH")) continue;
    if (diag.flags.includes("RUA_MISMATCH")) continue;

    const reason =
      diag.flags.includes("BAIRRO_MATCH") && diag.flags.includes("RUA_EXACT")
        ? "PARTIAL_STREET_LEVEL_MATCH"
        : "PARTIAL_SECTOR_MATCH";

    if (!best || entry.score > best.score) {
      best = {
        item: entry.it,
        score: entry.score,
        reason,
      };
    }
  }

  return best;
}

// ✅ SUA REGRA DE STATUS
function calcStatusLucas(n: { rua?: string; quadra?: string; lote?: string; bairro?: string }) {
  const rua = (n.rua || "").trim();
  const quadra = (n.quadra || "").trim();
  const lote = (n.lote || "").trim();
  const bairro = (n.bairro || "").trim(); // setor

  const hasRua = !!rua;
  const hasQ = !!quadra;
  const hasL = !!lote;
  const hasSetor = !!bairro;

  if (hasRua && hasQ && hasL) return "OK";

  const usefulCount = Number(hasRua) + Number(hasQ) + Number(hasL) + Number(hasSetor);
  if (usefulCount >= 2) return "PARCIAL";
  if (usefulCount === 0) return "NAO_ENCONTRADO";
  return "PARCIAL";
}

function auditAutoSaveMemory(params: {
  currentBehaviorWouldSave: boolean;
  status: string;
  lat: number | null;
  lng: number | null;
  geocodeConfidenceLevel: GeocodeConfidenceLevel;
  geocodeConfidenceHardMismatch: boolean;
  geocodeConfidenceFlags: string[];
  approxOperationalRisk: ApproxOperationalRisk | null;
  approxMemoryStrength: ApproxMemoryStrength | null;
  usedApproxMemory: boolean;
  approxMemoryUsedAsFinal: boolean;
  city: string;
}) {
  const blockedReasons: string[] = [];
  const pushReason = (reason: string) => {
    if (!blockedReasons.includes(reason)) blockedReasons.push(reason);
  };

  const structuralReasons: string[] = [];
  const pushStructural = (reason: string) => {
    if (!structuralReasons.includes(reason)) structuralReasons.push(reason);
  };

  if (params.status !== "OK") {
    pushReason("STATUS_NOT_OK");
    pushStructural("STATUS_NOT_OK");
  }
  if (params.lat == null || params.lng == null) {
    pushReason("MISSING_COORDS");
    pushStructural("MISSING_COORDS");
  }
  if (params.geocodeConfidenceHardMismatch) {
    pushReason("HARD_MISMATCH");
    pushStructural("HARD_MISMATCH");
  }
  if (params.geocodeConfidenceFlags.includes("HERE_SPREAD_HIGH")) {
    pushReason("HERE_SPREAD_HIGH");
    pushStructural("HERE_SPREAD_HIGH");
  }
  if (params.geocodeConfidenceFlags.includes("HERE_UNCERTAIN")) {
    pushReason("HERE_UNCERTAIN");
    pushStructural("HERE_UNCERTAIN");
  }
  if (params.geocodeConfidenceFlags.includes("RUA_MISMATCH")) {
    pushReason("RUA_MISMATCH");
    pushStructural("RUA_MISMATCH");
  }
  if (params.geocodeConfidenceFlags.includes("CIDADE_MISMATCH")) {
    pushReason("CIDADE_MISMATCH");
    pushStructural("CIDADE_MISMATCH");
  }
  if (params.geocodeConfidenceFlags.includes("BAIRRO_MISMATCH")) {
    pushReason("BAIRRO_MISMATCH");
    pushStructural("BAIRRO_MISMATCH");
  }
  if (params.geocodeConfidenceFlags.includes("QL_CONFLICT")) {
    pushReason("QL_CONFLICT");
    pushStructural("QL_CONFLICT");
  }
  if (params.approxOperationalRisk === "BAD") {
    pushReason("APPROX_RISK_BAD");
    pushStructural("APPROX_RISK_BAD");
  }
  if (params.approxOperationalRisk === "RISKY") {
    pushReason("APPROX_RISK_RISKY");
    pushStructural("APPROX_RISK_RISKY");
  }
  if (params.usedApproxMemory || params.approxMemoryUsedAsFinal) {
    pushReason("MEMORY_APPROX_AUTO_SAVE_BLOCKED");
    pushStructural("MEMORY_APPROX_AUTO_SAVE_BLOCKED");
  }

  if (params.geocodeConfidenceLevel !== "HIGH") {
    pushStructural("CONFIDENCE_NOT_HIGH");
  }
  if (params.geocodeConfidenceLevel === "LOW") {
    pushReason("CONFIDENCE_LOW");
  } else if (params.geocodeConfidenceLevel === "MEDIUM") {
    if (isAparecidaCity(params.city)) {
      pushReason("CONFIDENCE_MEDIUM_APARECIDA_BLOCKED");
    }
    if (params.approxMemoryStrength === "WEAK") {
      pushReason("CONFIDENCE_MEDIUM_MEMORY_WEAK");
    }
  }

  const hasRiskFlags =
    params.geocodeConfidenceHardMismatch ||
    params.geocodeConfidenceFlags.includes("HERE_SPREAD_HIGH") ||
    params.geocodeConfidenceFlags.includes("HERE_UNCERTAIN") ||
    params.geocodeConfidenceFlags.includes("RUA_MISMATCH") ||
    params.geocodeConfidenceFlags.includes("CIDADE_MISMATCH") ||
    params.geocodeConfidenceFlags.includes("BAIRRO_MISMATCH") ||
    params.geocodeConfidenceFlags.includes("QL_CONFLICT") ||
    params.approxOperationalRisk === "BAD" ||
    params.approxOperationalRisk === "RISKY" ||
    params.usedApproxMemory ||
    params.approxMemoryUsedAsFinal;

  const futureWouldAllow =
    params.currentBehaviorWouldSave &&
    params.status === "OK" &&
    params.lat != null &&
    params.lng != null &&
    params.geocodeConfidenceLevel === "HIGH" &&
    !hasRiskFlags &&
    true;

  const hardeningApplied = futureWouldAllow ? false : structuralReasons.length > 0;

  return {
    autoSaveWouldAllow: futureWouldAllow,
    autoSaveWouldBlockReason: futureWouldAllow
      ? null
      : (blockedReasons[0] || "AUTO_SAVE_SHADOW_BLOCKED"),
    autoSaveWouldBlockReasons: futureWouldAllow ? [] : blockedReasons,
    autoSaveCurrentBehaviorWouldSave: params.currentBehaviorWouldSave,
    autoSaveHardeningApplied: hardeningApplied,
    autoSaveHardeningBlockedReason: hardeningApplied
      ? (structuralReasons[0] || null)
      : null,
  };
}

function buildNormalizedLine(n: Normalized, fallback: string) {
  const rua = (n.rua || "").trim();
  const numero = (n.numero || "").trim();
  const quadra = (n.quadra || "").trim();
  const lote = (n.lote || "").trim();
  const cep = normalizeCep(n.cep || "");

  const parts: string[] = [];

  const ruaNumero = [rua, numero].filter(Boolean).join(", ");
  if (ruaNumero) parts.push(ruaNumero);

  const qdlt = [quadra ? `Quadra ${quadra}` : "", lote ? `Lote ${lote}` : ""]
    .filter(Boolean)
    .join(" ");
  if (qdlt) parts.push(qdlt);

  const bairro = (n.bairro || "").trim();
  const cidade = (n.cidade || "").trim();
  const estado = ((n.estado || "GO").trim() || "GO");

  if (bairro) parts.push(bairro);
  if (cidade) parts.push(cidade);
  if (estado) parts.push(estado);
  if (cep) parts.push(cep);

  const line = parts.join(", ").trim();
  return line || fallback;
}

// ====== limpar Q/L de dentro do complemento ======
function cleanComplementRemoveQuadraLote(obs: string) {
  let t = String(obs || "").trim();
  t = t.replace(/gemini\s*erro/gi, "").trim();

  t = t.replace(/\b(QUADRA|QD|Q\.)\s*[:\-]?\s*0*([A-Z0-9\-]+)\b/gi, "");
  t = t.replace(/\b(LOTE|LT|L\.)\s*[:\-]?\s*0*([A-Z0-9\-]+)\b/gi, "");

  t = t.replace(/\bQ\s*0*(\d+)\b/gi, "");
  t = t.replace(/\bL\s*0*(\d+)\b/gi, "");

  t = t.replace(/\bQD\s*0*(\d+)\b/gi, "");
  t = t.replace(/\bLT\s*0*(\d+)\b/gi, "");

  t = t.replace(/[-–—|]+/g, " ");
  t = t.replace(/\s{2,}/g, " ").trim();
  return t;
}

// ===== cidade Aparecida? (só pra decidir se pega quadra/lote no seu mapa) =====
function isAparecidaCity(v: string) {
  const s = String(v || "")
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  return s.includes("APARECIDA");
}

// ===== normalização simples de "Rua 25-e" vs "Rua vinte e cinco - E" =====
function numToPt(n: number) {
  const u: Record<number, string> = {
    0: "zero",
    1: "um",
    2: "dois",
    3: "tres",
    4: "quatro",
    5: "cinco",
    6: "seis",
    7: "sete",
    8: "oito",
    9: "nove",
    10: "dez",
    11: "onze",
    12: "doze",
    13: "treze",
    14: "quatorze",
    15: "quinze",
    16: "dezesseis",
    17: "dezessete",
    18: "dezoito",
    19: "dezenove",
  };
  const d: Record<number, string> = {
    20: "vinte",
    30: "trinta",
    40: "quarenta",
    50: "cinquenta",
    60: "sessenta",
    70: "setenta",
    80: "oitenta",
    90: "noventa",
  };
  if (n <= 19) return u[n] || String(n);
  const tens = Math.floor(n / 10) * 10;
  const ones = n % 10;
  if (ones === 0) return d[tens] || String(n);
  return `${d[tens] || tens} e ${u[ones] || ones}`;
}

function streetVariants(rua: string) {
  const base = String(rua || "").trim();
  if (!base) return [];

  const variants = new Set<string>();
  variants.add(base);

  const m = base.match(/\b(\d{1,3})\s*[-]?\s*([A-Za-z])\b/);
  if (m) {
    const num = Number(m[1]);
    const letter = String(m[2]).toUpperCase();
    const prefix = base.replace(m[0], "").trim() || "Rua";

    variants.add(`${prefix} ${num}-${letter}`.replace(/\s{2,}/g, " ").trim());
    variants.add(`${prefix} ${num} - ${letter}`.replace(/\s{2,}/g, " ").trim());
    variants.add(`${prefix} ${num} ${letter}`.replace(/\s{2,}/g, " ").trim());

    if (Number.isFinite(num) && num >= 0 && num <= 99) {
      const ext = numToPt(num);
      variants.add(`${prefix} ${ext} - ${letter}`.replace(/\s{2,}/g, " ").trim());
      variants.add(`${prefix} ${ext} ${letter}`.replace(/\s{2,}/g, " ").trim());
    }
  }

  return Array.from(variants);
}

function isHidrolandiaCity(value: string) {
  return normalizeKey(value).includes("HIDROLANDIA");
}

function isHerePlaceholderNumber(value: string) {
  const cleaned = String(value || "").trim().toUpperCase();
  return !cleaned || cleaned === "0" || cleaned === "00" || cleaned === "000" || cleaned === "S/N" || cleaned === "SN";
}

function stripHidrolandiaStreetNoise(value: string) {
  let street = stripQuadraLoteFromStreet(value || "");
  street = street.replace(/\bD\s*AP\s*\d+\b/gi, " ");
  street = street.replace(/\bAP\s*\d+\b/gi, " ");
  street = street.replace(/\b(APTO|APT|APARTAMENTO|APART|BLOCO|BL|CASA|FUNDOS|LOJA|SALA|BARRACAO|BARRACÃO)\b.*$/gi, " ");
  street = street.replace(/\b(ESQUINA|FRENTE|EM FRENTE|AO LADO|PROXIMO|PR[ÓO]XIMO|REFERENCIA|REFERÊNCIA)\b.*$/gi, " ");
  street = street.replace(/\s+,/g, ",").replace(/,+/g, ",").replace(/\s{2,}/g, " ").trim();
  return street;
}

function applyHidrolandiaStreetAliasForHere(value: string) {
  const key = normalizeKey(value);
  if (key === "AV GOIANIA") return "Avenida Goiania";
  if (key === "ALAMEDAS DOS EUCALIPTOS") return "Alameda dos Eucaliptos";
  return value;
}

function buildAparecidaStreetQuadraQueries(args: {
  rua: string;
  cidade: string;
  estado: string;
  quadra: string;
}) {
  const rua = cleanAddressForHere(stripQuadraLoteFromStreet(args.rua || ""));
  const cidade = cleanAddressForHere(args.cidade || "");
  const estado = cleanAddressForHere(args.estado || "GO") || "GO";
  const quadra = String(args.quadra || "").trim();

  if (!rua || !quadra) return [];

  const variants = new Set<string>();
  const add = (street: string) => {
    const cleaned = cleanAddressForHere(street);
    if (!cleaned) return;
    [
      [cleaned, `Quadra ${quadra}`, cidade, estado],
      [cleaned, `Q ${quadra}`, cidade, estado],
    ]
      .map((parts) => parts.filter(Boolean).join(", "))
      .map((query) => cleanAddressForHere(query))
      .filter(Boolean)
      .forEach((query) => variants.add(query));
  };

  add(rua);
  for (const variant of streetVariants(rua)) add(variant);

  const codeMatch = rua.match(/\b([A-Z])\s*0*(\d{1,3})\b/i);
  if (codeMatch) {
    const letter = String(codeMatch[1] || "").toUpperCase();
    const num = Number(codeMatch[2]);
    const compact = Number.isFinite(num) ? String(num) : String(codeMatch[2] || "");
    const padded = Number.isFinite(num) ? String(num).padStart(3, "0") : compact;
    add(rua.replace(codeMatch[0], `${letter}-${padded}`));
    add(rua.replace(codeMatch[0], `${letter}-${compact}`));
    add(`${letter}-${padded}`);
    add(`${letter}-${compact}`);
  }

  return Array.from(variants).slice(0, 6);
}

// ===== GEMINI =====
const GEMINI_MAX_CONCURRENT_FETCHES = 2;
let geminiActiveFetches = 0;
const geminiFetchQueue: Array<() => void> = [];

async function acquireGeminiFetchSlot() {
  const waited = geminiActiveFetches >= GEMINI_MAX_CONCURRENT_FETCHES;
  if (waited) {
    await new Promise<void>((resolve) =>
      geminiFetchQueue.push(() => {
        geminiActiveFetches += 1;
        resolve();
      })
    );
  } else {
    geminiActiveFetches += 1;
  }
  return { waited, active: geminiActiveFetches, queued: geminiFetchQueue.length };
}

function releaseGeminiFetchSlot() {
  geminiActiveFetches = Math.max(0, geminiActiveFetches - 1);
  const next = geminiFetchQueue.shift();
  if (next) next();
  return { active: geminiActiveFetches, queued: geminiFetchQueue.length };
}

async function geminiNormalize(params: GeminiNormalizeParams) {
  const apiKey = process.env.GEMINI_API_KEY;
  const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const startedAt = Date.now();
  const debugGemini =
    process.env.NODE_ENV !== "production" &&
    process.env.ROTTA_DEBUG_GEMINI_NORMALIZE === "1";
  const logGemini = (event: string, details: Record<string, unknown>) => {
    if (!debugGemini) return;
    console.info(`[${event}]`, {
      sequence: params.sequence ?? "",
      durationMs: Date.now() - startedAt,
      ...details,
    });
  };

  if (params.skipExternalCall) {
    logGemini("GEMINI_SKIPPED_STRONG_MEMORY", {
      status: "SKIPPED",
      fallbackLocalAssumed: true,
    });
    const normalized: Normalized = {
      rua: "",
      numero: "",
      quadra: "",
      lote: "",
      bairro: params.bairro || "",
      cidade: params.city || "",
      estado: "GO",
      cep: params.cep || "",
      observacao: "",
    };
    return { normalized, raw: "", model, usedGemini: false as const, geminiOk: false as const };
  }

  if (!apiKey) {
    logGemini("GEMINI_CALL_ERROR", {
      status: "NO_API_KEY",
      fallbackLocalAssumed: true,
    });
    const normalized: Normalized = {
      rua: "",
      numero: "",
      quadra: "",
      lote: "",
      bairro: params.bairro || "",
      cidade: params.city || "",
      estado: "GO",
      cep: params.cep || "",
      observacao: "",
    };
    return { normalized, raw: "", model, usedGemini: false as const, geminiOk: false as const };
  }

  const prompt = `
Extraia o endereço em JSON puro, sem markdown ou explicações. Use "" quando ausente. Não invente dados.

Entrada: "${params.address}"
Bairro: "${params.bairro || ""}"
Cidade: "${params.city || ""}"
CEP: "${params.cep || ""}"

Regras:
- rua: somente a via; não inclua quadra ou lote.
- Separe tokens compactados como RC8QD15LT40 em rua="Rua RC8", quadra="15", lote="40". Preserve códigos de via como RC, CV e AC.
- numero, quadra e lote: somente o valor, sem zeros à esquerda. Para SN, use numero="".
- observacao: complemento curto.

{
  "rua": "",
  "numero": "",
  "quadra": "",
  "lote": "",
  "bairro": "",
  "cidade": "",
  "estado": "GO",
  "cep": "",
  "observacao": ""
}
`.trim();

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/` +
    `${encodeURIComponent(model)}:generateContent?key=${apiKey}`;

  let res: Response;
  const queueSlot = await acquireGeminiFetchSlot();
  if (queueSlot.waited) {
    logGemini("GEMINI_QUEUE_WAIT", queueSlot);
  }
  logGemini("GEMINI_QUEUE_ACQUIRED", queueSlot);
  try {
    logGemini("GEMINI_CALL_START", { status: "STARTED" });
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 1024,
          responseMimeType: "application/json",
          thinkingConfig: {
            thinkingBudget: 0,
          },
        },
      }),
    });
  } catch (error) {
    logGemini("GEMINI_CALL_ERROR", {
      status: "FETCH_ERROR",
      fallbackLocalAssumed: false,
    });
    throw error;
  } finally {
    logGemini("GEMINI_QUEUE_RELEASED", releaseGeminiFetchSlot());
  }

  const data = await res.json().catch(() => null);

  if (!res.ok) {
    logGemini("GEMINI_CALL_ERROR", {
      status: res.status,
      is429: res.status === 429,
      fallbackLocalAssumed: true,
    });
    const normalized: Normalized = {
      rua: "",
      numero: "",
      quadra: "",
      lote: "",
      bairro: params.bairro || "",
      cidade: params.city || "",
      estado: "GO",
      cep: params.cep || "",
      observacao: "",
    };
    return { normalized, raw: JSON.stringify(data || {}), model, usedGemini: false as const, geminiOk: false as const };
  }

  const rawText: string =
    data?.candidates?.[0]?.content?.parts?.map((p: any) => p?.text || "").join("")?.trim?.() || "";

  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  const rawJson = jsonMatch ? jsonMatch[0] : "{}";

  let parsed: any = null;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    parsed = null;
  }

  if (!parsed || typeof parsed !== "object") {
    logGemini("GEMINI_CALL_ERROR", {
      status: "INVALID_JSON",
      fallbackLocalAssumed: true,
    });
    const normalized: Normalized = {
      rua: "",
      numero: "",
      quadra: "",
      lote: "",
      bairro: params.bairro || "",
      cidade: params.city || "",
      estado: "GO",
      cep: params.cep || "",
      observacao: "",
    };
    return { normalized, raw: rawText, model, usedGemini: false as const, geminiOk: false as const };
  }

  const hasUsefulField = [
    "rua",
    "numero",
    "quadra",
    "lote",
    "bairro",
    "cidade",
    "cep",
    "observacao",
  ].some((field) => typeof parsed[field] === "string" && parsed[field].trim());

  if (!hasUsefulField) {
    logGemini("GEMINI_CALL_ERROR", {
      status: "INVALID_EMPTY_JSON",
      fallbackLocalAssumed: true,
    });
    const normalized: Normalized = {
      rua: "",
      numero: "",
      quadra: "",
      lote: "",
      bairro: params.bairro || "",
      cidade: params.city || "",
      estado: "GO",
      cep: params.cep || "",
      observacao: "",
    };
    return { normalized, raw: rawText, model, usedGemini: false as const, geminiOk: false as const };
  }

  const normalized: Normalized = {
    rua: typeof parsed?.rua === "string" ? parsed.rua : "",
    numero: typeof parsed?.numero === "string" ? parsed.numero : "",
    quadra: typeof parsed?.quadra === "string" ? parsed.quadra : "",
    lote: typeof parsed?.lote === "string" ? parsed.lote : "",
    bairro: typeof parsed?.bairro === "string" ? parsed.bairro : (params.bairro || ""),
    cidade: typeof parsed?.cidade === "string" ? parsed.cidade : (params.city || ""),
    estado: typeof parsed?.estado === "string" ? parsed.estado : "GO",
    cep: typeof parsed?.cep === "string" ? parsed.cep : (params.cep || ""),
    observacao: typeof parsed?.observacao === "string" ? parsed.observacao : "",
  };

  logGemini("GEMINI_CALL_SUCCESS", {
    status: res.status,
    parsedKeys: Object.keys(parsed),
    fallbackLocalAssumed: false,
  });

  return { normalized, raw: rawText, model, usedGemini: true as const, geminiOk: true as const };
}

function geminiNormalizeForRun(
  params: GeminiNormalizeParams,
  runState?: ProcessRunState,
): Promise<GeminiNormalizeResult> {
  if (!runState || params.skipExternalCall) {
    return geminiNormalize(params);
  }

  const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const key = buildGeminiNormalizeRequestKey({
    model,
    address: params.address,
    bairro: params.bairro,
    city: params.city,
    cep: params.cep,
  });

  return getOrCreateJobSingleFlight({
    cache: runState.geminiNormalizeCache,
    key,
    create: () => geminiNormalize(params),
    isReusable: (result) => result.geminiOk === true,
  });
}

// ===== HERE =====
function normalizeHereCacheText(value: string) {
  return cleanAddressForHere(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();
}

function normalizeHereAt(value?: string | null) {
  return String(value || "")
    .trim()
    .replace(/\s*,\s*/g, ",")
    .replace(/\s+/g, "");
}

function makeHereGeocodeCacheKey(q: string, at?: string) {
  return [
    "here:geocode",
    `q=${normalizeHereCacheText(q)}`,
    `at=${normalizeHereAt(at)}`,
    "lang=pt-BR",
    "limit=10",
    "in=countryCode:BRA",
  ].join("|");
}

function makeHereDiscoverCacheKey(q: string, at: string) {
  return [
    "here:discover",
    `q=${normalizeHereCacheText(q)}`,
    `at=${normalizeHereAt(at)}`,
    "lang=pt-BR",
    "limit=10",
    "in=countryCode:BRA",
  ].join("|");
}

function makeHereAtByCepCacheKey(cep: string, city: string) {
  const normalizedCity = normalizeKey(city || "Goiânia").replace(/\s+/g, " ").trim() || "GOIANIA";
  return [
    "here:getAtByCep",
    `cep=${normalizeCep(cep)}`,
    `city=${normalizedCity}`,
    "uf=GO",
    "lang=pt-BR",
    "limit=1",
    "in=countryCode:BRA",
  ].join("|");
}

function hereMetricServiceForEndpoint(endpoint: HereJobEndpoint) {
  return endpoint === "discover" ? "HERE_DISCOVER" : "HERE_GEOCODE";
}

async function hereGet(url: string, runState: ProcessRunState | undefined, meta: HereJobRequestMeta) {
  recordHereHttpRequest(runState, meta);
  await incrementHereMetric(hereMetricServiceForEndpoint(meta.endpoint), "process").catch(() => {});
  console.info("[HERE_HTTP_REQUEST]", {
    endpoint: meta.endpoint,
    reason: meta.reason,
    origin: meta.origin,
  });

  const res = await fetch(url);
  const data = await res.json().catch(() => null);
  return { ok: res.ok, data };
}

function getOrCreateHereJobPromise<T>(
  runState: ProcessRunState | undefined,
  key: string,
  meta: HereJobRequestMeta,
  factory: () => Promise<T>,
) {
  if (!runState) {
    return factory();
  }

  const existing = runState.hereJobCache.get(key) as HereJobCacheEntry<T> | undefined;
  if (existing) {
    recordHereCacheHit(runState, meta, existing.status);
    console.info("[HERE_CACHE_HIT]", {
      endpoint: meta.endpoint,
      reason: meta.reason,
      origin: meta.origin,
      status: existing.status,
    });
    return existing.promise;
  }

  recordHereUniqueQuery(runState, meta, key);

  const entry: HereJobCacheEntry<T> = {
    endpoint: meta.endpoint,
    status: "pending",
    promise: Promise.resolve()
      .then(factory)
      .then(
        (value) => {
          entry.status = "fulfilled";
          return value;
        },
        (error) => {
          runState.hereJobCache.delete(key);
          throw error;
        },
      ),
  };

  runState.hereJobCache.set(key, entry);
  return entry.promise;
}

function getHereKey() {
  return (process.env.HERE_API_KEY || process.env.NEXT_PUBLIC_HERE_API_KEY || "").trim();
}

async function getAtByCep(
  cep: string,
  city: string,
  runState?: ProcessRunState,
  reason = "AT_BY_CEP",
  origin = "process:pre-here",
) {
  const hereKey = getHereKey();
  const c = normalizeCep(cep);
  if (!hereKey || !c) return null;

  const meta: HereJobRequestMeta = {
    endpoint: "getAtByCep",
    reason,
    origin,
  };
  const cacheKey = makeHereAtByCepCacheKey(c, city);

  const base = "https://geocode.search.hereapi.com/v1/geocode";
  const qs = new URLSearchParams({
    apiKey: hereKey,
    q: `${c}, ${city || "Goiânia"}, GO`,
    lang: "pt-BR",
    limit: "1",
    in: "countryCode:BRA",
  });

  return getOrCreateHereJobPromise(runState, cacheKey, meta, async () => {
    const { ok, data } = await hereGet(`${base}?${qs.toString()}`, runState, meta);
    if (!ok) return null;

    const item = data?.items?.[0];
    const pos = item?.position;
    if (!pos?.lat || !pos?.lng) return null;

    return `${pos.lat},${pos.lng}`;
  });
}

async function hereGeocode(
  q: string,
  at?: string,
  runState?: ProcessRunState,
  reason = "GEOCODE",
  origin = "process:here-geocode",
) {
  const hereKey = getHereKey();
  if (!hereKey) return { found: false as const, best: null as any, all: [] as any[] };

  const meta: HereJobRequestMeta = {
    endpoint: "geocode",
    reason,
    origin,
  };
  const cacheKey = makeHereGeocodeCacheKey(q, at);

  const base = "https://geocode.search.hereapi.com/v1/geocode";
  const qs = new URLSearchParams({
    q: cleanAddressForHere(q),
    apiKey: hereKey,
    lang: "pt-BR",
    limit: "10",
    in: "countryCode:BRA",
  });
  if (at) qs.set("at", at);

  return getOrCreateHereJobPromise(runState, cacheKey, meta, async () => {
    const { ok, data } = await hereGet(`${base}?${qs.toString()}`, runState, meta);
    const items = data?.items || [];
    if (!ok || !items.length) return { found: false as const, best: null, all: items };
    return { found: true as const, best: items[0], all: items };
  });
}

async function hereDiscover(
  q: string,
  at: string,
  runState?: ProcessRunState,
  reason = "DISCOVER",
  origin = "process:here-discover",
) {
  const hereKey = getHereKey();
  if (!hereKey) return { found: false as const, best: null as any, all: [] as any[] };

  const meta: HereJobRequestMeta = {
    endpoint: "discover",
    reason,
    origin,
  };
  const cacheKey = makeHereDiscoverCacheKey(q, at);

  const base = "https://discover.search.hereapi.com/v1/discover";
  const qs = new URLSearchParams({
    q: cleanAddressForHere(q),
    apiKey: hereKey,
    lang: "pt-BR",
    limit: "10",
    at,
    in: "countryCode:BRA",
  });

  return getOrCreateHereJobPromise(runState, cacheKey, meta, async () => {
    const { ok, data } = await hereGet(`${base}?${qs.toString()}`, runState, meta);
    const items = data?.items || [];
    if (!ok || !items.length) return { found: false as const, best: null, all: items };
    return { found: true as const, best: items[0], all: items };
  });
}

// ====== NOVO SCORE MELHORADO (NÃO ACEITA O 1º) ======
function scoreHereItemSmart(
  it: any,
  want: { cep?: string; city?: string; bairro?: string; rua?: string; quadra?: string; lote?: string },
) {
  const a = it?.address || {};
  const label = String(a?.label || it?.title || "").toUpperCase();
  const resultType = String(it?.resultType || "").toLowerCase();

  const cepWant = normalizeCep(want.cep || "");
  const cepGot = normalizeCep(a?.postalCode || "");

  const cityWant = String(want.city || "").trim().toUpperCase();
  const cityGot = String(a?.city || "").trim().toUpperCase();

  const bairroWant = String(want.bairro || "").trim().toUpperCase();
  const bairroGot = String(a?.district || a?.subdistrict || "").trim().toUpperCase();

  const ruaWant = String(want.rua || "").trim().toUpperCase();
  const streetGot = String(a?.street || "").trim().toUpperCase();

  const qWant = String(want.quadra || "").trim().toUpperCase();
  const lWant = String(want.lote || "").trim().toUpperCase();

  let s = 0;

  // preferência do tipo
  if (resultType === "housenumber") s += 60;
  else if (resultType === "street") s += 40;
  else if (resultType === "place") s += 15;

  // rua / label
  if (ruaWant && streetGot && (streetGot.includes(ruaWant) || ruaWant.includes(streetGot))) s += 35;
  if (ruaWant && label.includes(ruaWant)) s += 15;

  // cep / city / bairro
  if (cepWant && cepGot && cepWant === cepGot) s += 90;
  if (cityWant && cityGot && (cityGot.includes(cityWant) || cityWant.includes(cityGot))) s += 35;
  if (bairroWant && bairroGot && (bairroGot.includes(bairroWant) || bairroWant.includes(bairroGot))) s += 18;

  // quadra/lote (quando o HERE devolve no label - acontece às vezes)
  if (qWant) {
    const okQ =
      label.includes(`QUADRA ${qWant}`) ||
      label.includes(`QD ${qWant}`) ||
      label.includes(`Q ${qWant}`) ||
      label.includes(`Q${qWant}`);
    if (okQ) s += 45;
  }
  if (lWant) {
    const okL =
      label.includes(`LOTE ${lWant}`) ||
      label.includes(`LT ${lWant}`) ||
      label.includes(`L ${lWant}`) ||
      label.includes(`L${lWant}`);
    if (okL) s += 45;
  }

  // penaliza itens sem position
  if (!it?.position?.lat || !it?.position?.lng) s -= 999;

  return s;
}

function isGoianiaForStreetRanking(city: string) {
  const cityKey = normalizeKey(city || "").replace(/\s+/g, "");
  return cityKey.includes("GOIANIA") && !cityKey.includes("APARECIDA");
}

function streetScoreAdjustmentForGoiania(
  compatibility: GoianiaStreetComparison | null,
) {
  if (compatibility === "STREET_MATCH") return 25;
  if (compatibility === "STREET_PARTIAL_MATCH") return 10;
  if (compatibility === "STREET_MISMATCH") return -40;
  return 0;
}

function applyGoianiaStreetRankingScore(args: {
  baseScore: number;
  city: string;
  inputStreet: string;
  candidateStreet: string;
}) {
  const candidateStreet = String(args.candidateStreet || "").trim();
  const shouldApply =
    isGoianiaForStreetRanking(args.city) &&
    !!String(args.inputStreet || "").trim() &&
    !!candidateStreet;
  const streetCompatibility = shouldApply
    ? compareGoianiaStreet(args.inputStreet, candidateStreet)
    : null;
  const streetScoreAdjustment = streetScoreAdjustmentForGoiania(streetCompatibility);
  const finalScoreAfterStreet = args.baseScore + streetScoreAdjustment;

  return {
    score: finalScoreAfterStreet,
    streetCompatibility,
    streetScoreAdjustment,
    finalScoreBeforeStreet: args.baseScore,
    finalScoreAfterStreet,
  };
}

function dedupeKeyForHere(it: any) {
  const a = it?.address || {};
  const label = String(a?.label || it?.title || "").trim();
  const lat = it?.position?.lat ?? "";
  const lng = it?.position?.lng ?? "";
  return `${label}::${lat},${lng}`;
}

function clusterPoints(
  points: Array<{ lat: number; lng: number }>,
  maxDistanceMeters = 120,
) {
  if (points.length < 2) return { ok: false, center: null };

  // converte metros aproximados para graus
  const toDeg = (m: number) => m / 111_320;

  const center = {
    lat: points.reduce((s, p) => s + p.lat, 0) / points.length,
    lng: points.reduce((s, p) => s + p.lng, 0) / points.length,
  };

  const maxDeg = toDeg(maxDistanceMeters);

  const allNear = points.every(
    p =>
      Math.abs(p.lat - center.lat) <= maxDeg &&
      Math.abs(p.lng - center.lng) <= maxDeg,
  );

  return {
    ok: allNear,
    center: allNear ? center : null,
  };
}
function haversineMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const R = 6371000;
  const toRad = (x: number) => (x * Math.PI) / 180;

  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);

  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const s =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);

  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

function scoreArcgisLotMatch(
  arc: any,
  want: { quadra?: string; lote?: string; bairro?: string },
) {
  // arc = retorno do /api/aparecida/lot
  if (!arc || !arc.found) return -50;

  const aq = String(arc.quadra || "").trim();
  const al = String(arc.lote || "").trim();
  const ab = String(arc.bairro || "").trim();

  const wq = String(want.quadra || "").trim();
  const wl = String(want.lote || "").trim();
  const wb = String(want.bairro || "").trim();

  let s = 200; // achou um lote já é MUITO bom

  if (wq && aq) s += sameQLValue(wq, aq) ? 250 : -120;
  if (wl && al) s += sameQLValue(wl, al) ? 250 : -120;

  if (wb && ab) s += (ab.toUpperCase().includes(wb.toUpperCase()) || wb.toUpperCase().includes(ab.toUpperCase())) ? 30 : 0;

  return s;
}

function scoreAparecidaRerankCandidate(args: {
  baseScore: number;
  item: any;
  arc: any;
  wantArc: { quadra?: string; lote?: string; bairro?: string };
  expected: { rua?: string; bairro?: string; cidade?: string; cep?: string; quadra?: string; lote?: string };
  hereSpreadMeters?: number;
}) {
  const address = args.item?.address || {};
  const actualRua = String(address?.street || "");
  const actualBairro = String(address?.district || address?.subdistrict || "");
  const actualCidade = String(address?.city || address?.county || "");
  const actualCep = String(address?.postalCode || "");
  const resultType = String(args.item?.resultType || "");

  const arcQuadra = String(args.arc?.quadra || "").trim();
  const arcLote = String(args.arc?.lote || "").trim();
  const qlConflict =
    !!args.arc?.found &&
    ((!!args.wantArc.quadra && !!arcQuadra && !sameQLValue(args.wantArc.quadra, arcQuadra)) ||
      (!!args.wantArc.lote && !!arcLote && !sameQLValue(args.wantArc.lote, arcLote)));

  const confidence = computeGeocodeConfidence({
    source: "HERE_GEOCODE",
    expected: args.expected,
    actual: {
      rua: actualRua,
      bairro: actualBairro,
      cidade: actualCidade,
      cep: actualCep,
      resultType,
    },
    hasCoords: !!args.item?.position?.lat && !!args.item?.position?.lng,
    hasQuadra: !!args.expected.quadra,
    hasLote: !!args.expected.lote,
    hereSpreadMeters: args.hereSpreadMeters,
    memoryStrength: "NONE",
    hardSignals: qlConflict ? ["QL_CONFLICT"] : [],
  });

  let total = args.baseScore + scoreArcgisLotMatch(args.arc, args.wantArc);

  if (confidence.hardMismatch) total -= 120;
  if (confidence.flags.includes("CIDADE_MISMATCH")) total -= 220;
  if (confidence.flags.includes("BAIRRO_MISMATCH")) total -= 140;
  if (confidence.flags.includes("RUA_MISMATCH")) total -= 50;
  if (confidence.flags.includes("QL_CONFLICT")) total -= 180;
  if (confidence.flags.includes("HERE_SPREAD_HIGH")) total -= 35;
  if (confidence.flags.includes("HERE_SPREAD_MEDIUM")) total -= 12;

  if (args.arc?.found) total += 15;
  if (confidence.level === "HIGH") total += 20;
  else if (confidence.level === "MEDIUM") total += 8;

  return {
    total,
    confidence,
    qlConflict,
  };
}

function maxPairDistanceMeters(points: Array<{ lat: number; lng: number }>) {
  let max = 0;
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const d = haversineMeters(points[i], points[j]);
      if (d > max) max = d;
    }
  }
  return max;
}
function buildHereQueryVariants(args: {
  rua: string;
  numero: string;
  bairro: string;
  cidade: string;
  estado: string;
  cep: string;
  original: string;
  normalizedLine: string;
}) {
  const cep = normalizeCep(args.cep || "");
  const cidade = (args.cidade || "").trim();
  const bairro = (args.bairro || "").trim();
  const estado = (args.estado || "GO").trim() || "GO";
  const hidrolandia = isHidrolandiaCity(cidade);
  const effectiveNumber = hidrolandia && isHerePlaceholderNumber(args.numero || "") ? "" : String(args.numero || "").trim();
  const effectiveStreet = hidrolandia
    ? cleanAddressForHere(applyHidrolandiaStreetAliasForHere(stripHidrolandiaStreetNoise(args.rua || args.original || "")))
    : cleanAddressForHere(stripQuadraLoteFromStreet(args.rua || ""));

  const reasonsByQuery: Record<string, string> = {};
  const addReason = (query: string, reason: string) => {
    if (!query) return;
    reasonsByQuery[query] = reason;
  };

  if (hidrolandia) {
    const streetOnly = effectiveStreet;
    const streetWithNumber = cleanAddressForHere([effectiveStreet, effectiveNumber].filter(Boolean).join(", "));
    const streetCep = cleanAddressForHere([streetOnly, cep, cidade, estado].filter(Boolean).join(", "));
    const streetCity = cleanAddressForHere([streetOnly, bairro, cidade, estado].filter(Boolean).join(", "));
    const streetCepWithNumber = cleanAddressForHere([streetWithNumber, cep, cidade, estado].filter(Boolean).join(", "));
    const originalClean = effectiveNumber
      ? cleanAddressForHere(stripHidrolandiaStreetNoise(args.original || ""))
      : streetCity;

    const variants = [
      effectiveNumber ? streetCepWithNumber : streetCep,
      streetCity,
      originalClean,
    ]
      .map((x) => x.trim())
      .filter(Boolean);

    const queries = Array.from(new Set(variants)).slice(0, 3);
    for (const query of queries) {
      if (query === streetCepWithNumber) addReason(query, "hidrolandia_real_number_street_cep_city");
      else if (query === streetCep) addReason(query, "hidrolandia_placeholder_number_removed_street_cep_city");
      else if (query === streetCity) addReason(query, "hidrolandia_street_setor_city");
      else if (query === originalClean) addReason(query, "hidrolandia_original_sanitized");
    }

    return {
      queries,
      reasonsByQuery,
      strategy: effectiveNumber ? "HIDROLANDIA_REAL_NUMBER" : "HIDROLANDIA_SN_OR_PLACEHOLDER",
      effectiveStreet,
      effectiveNumber,
    } satisfies HereQueryPlan;
  }

  const full = cleanAddressForHere(args.normalizedLine || "");
  const fullNoQdLt = cleanAddressForHere(stripQuadraLoteFromQuery(full));

  const ruaOnly = cleanAddressForHere([stripQuadraLoteFromStreet(args.rua), args.numero].filter(Boolean).join(", "));

  const ruaCep = cleanAddressForHere([ruaOnly, cep, cidade, estado].filter(Boolean).join(", "));
  const ruaCity = cleanAddressForHere([ruaOnly, bairro, cidade, estado].filter(Boolean).join(", "));
  const originalClean = cleanAddressForHere(stripQuadraLoteFromStreet(args.original || ""));

  const ruaVariants = streetVariants(args.rua || "").map((rv) =>
    cleanAddressForHere([rv, args.numero].filter(Boolean).join(", ")),
  );

  const ruaVariantsCity = ruaVariants.map((rv) =>
    cleanAddressForHere([rv, bairro, cidade, estado].filter(Boolean).join(", ")),
  );

  const ruaVariantsCep = ruaVariants.map((rv) =>
    cleanAddressForHere([rv, cep, cidade, estado].filter(Boolean).join(", ")),
  );

  // ✅ limita (pra não ficar MUITO lento)
  const variants = [
    ruaCep,
    fullNoQdLt,
    ruaCity,
    ruaVariantsCep[0] || "",
    ruaVariantsCity[0] || "",
    full,
    originalClean,
  ]
    .map((x) => x.trim())
    .filter(Boolean);

  const queries = Array.from(new Set(variants)).slice(0, 3);
  for (const query of queries) {
    if (query === ruaCep) addReason(query, "street_number_cep_city");
    else if (query === fullNoQdLt) addReason(query, "normalized_line_without_qd_lt");
    else if (query === ruaCity) addReason(query, "street_number_bairro_city");
    else if (query === full) addReason(query, "normalized_line_full");
    else if (query === originalClean) addReason(query, "original_cleaned");
    else addReason(query, "street_variant");
  }
  return {
    queries,
    reasonsByQuery,
    strategy: "DEFAULT",
    effectiveStreet,
    effectiveNumber: String(args.numero || "").trim(),
  } satisfies HereQueryPlan;
}

function buildAparecidaRecoveryQueries(args: {
  rua: string;
  bairro: string;
  cidade: string;
  estado: string;
  quadra: string;
  lote: string;
}) {
  const rua = cleanAddressForHere(stripQuadraLoteFromStreet(args.rua || ""));
  const bairro = cleanAddressForHere(args.bairro || "");
  const cidade = cleanAddressForHere(args.cidade || "");
  const estado = cleanAddressForHere(args.estado || "GO") || "GO";
  const quadra = String(args.quadra || "").trim();
  const lote = String(args.lote || "").trim();

  const qlFull = [quadra ? `Quadra ${quadra}` : "", lote ? `Lote ${lote}` : ""]
    .filter(Boolean)
    .join(" ");

  const qlCompact = [quadra ? `Q ${quadra}` : "", lote ? `L ${lote}` : ""]
    .filter(Boolean)
    .join(" ");

  const streetQuadra = buildAparecidaStreetQuadraQueries({
    rua,
    cidade,
    estado,
    quadra,
  });

  const variants = [
    ...streetQuadra,
    [rua, qlFull, bairro, cidade, estado].filter(Boolean).join(", "),
    [rua, qlCompact, bairro, cidade, estado].filter(Boolean).join(", "),
    [rua, bairro, qlFull, cidade, estado].filter(Boolean).join(", "),
  ]
    .map((x) => cleanAddressForHere(x))
    .filter(Boolean);

  return Array.from(new Set(variants)).slice(0, 3);
}

// Use the same cadastral query as the map, in this request's module instance.
function getAparecidaLotFromArcgis(lat: number, lng: number) {
  try {
    return lookupAparecidaLotByCoordinates(lat, lng);
  } catch {
    return null;
  }
}

// ===== processa 1 linha =====
async function processOne(
  row: InputRow,
  _baseOrigin: string,
  debugMemory = false,
  runState?: ProcessRunState,
) {
  const addressRaw = String(row?.original || "").trim(); // <-- FIEL AO EXCEL
  const sourceTypeIn = String(row?.sourceType || "").trim();
  const clienteIn = String(row?.cliente || "").trim();
  const sourceMetadata = {
    ...(sourceTypeIn ? { sourceType: sourceTypeIn } : {}),
    ...(clienteIn ? { cliente: clienteIn } : {}),
  };
  const bairroIn = row?.bairro ? String(row.bairro) : "";
  const cityIn = row?.city ? String(row.city) : "";
  const cepIn = normalizeCep(String(row?.cep || ""));
  const shopeeGpsScope = isShopeeGpsCity(cityIn);
  const sheetCoordinates = {
    latFromSheet: typeof row?.latFromSheet === "number" && Number.isFinite(row.latFromSheet) ? row.latFromSheet : null,
    lngFromSheet: typeof row?.lngFromSheet === "number" && Number.isFinite(row.lngFromSheet) ? row.lngFromSheet : null,
  };

  if (!addressRaw) {
    return {
      sequence: row?.sequence ?? "",
      ...sourceMetadata,
      bairro: bairroIn,
      city: cityIn,
      cep: cepIn,
      original: "",
      normalized: null,
      normalizedLine: "",
      status: shopeeGpsScope ? "PARCIAL" : "NAO_ENCONTRADO",
      ...(shopeeGpsScope ? { ...sheetCoordinates, decisionReason: "SHOPEE_GPS_ADDRESS_EMPTY", locationResolved: false } : {}),
      lat: null,
      lng: null,
      model: "",
      usedGemini: false,
      notesAuto: "",
      quadraAuto: "",
      loteAuto: "",
      error: "Endereço vazio",
    };
  }

  // ✅ 0) MEMÓRIA GLOBAL: tenta reaproveitar coordenada já salva (ANTES do CONDOMINIO)
  const cityForKey = (cityIn || "").trim();
  const memoryKeyPlan = buildMemoryKeyCandidates({
    addressRaw,
    cityForKey,
  });
  const memoryKey = memoryKeyPlan.exactKey;
  const memoryBaseKey = memoryKeyPlan.memoryBaseKey;
  const condoMemoryKeyCandidates = memoryKeyPlan.candidates;

  await incrementDailyMetric(METRIC_MEMORY_LOOKUP_TOTAL).catch(() => {});

  let memoryHit: null | { lat: number; lng: number; label?: string | null } = null;
  let memoryHitKind:
    | null
    | "exact"
    | "base"
    | CondoMemoryKeyKind = null;
  let matchedMemoryKey: string | null = null;
  let manualMemoryConfirmed = false;
  let automaticMemory: { lat: number; lng: number; label?: string | null; exact: boolean } | null = null;
  let approxMemoryHit: null | { lat: number; lng: number; label?: string | null } = null;
  let approxMemoryTextHint: null | { suggestedAddressLine: string; reason: string } = null;
  let approxShadowSearchHint: ApproxMemorySearchHint | null = null;
  let approxMemoryStrength: ApproxMemoryStrength | null = null;
  let approxMemoryScore: number | null = null;
  let approxMemoryReasons: string[] = [];
  let approxMemoryMatchedBy: string[] = [];
  let approxMemoryUsedAsFinal = false;
  let approxMemoryUsedAsHint = false;
  let approxOperationalRisk: ApproxOperationalRisk | null = null;
  let approxOperationalRiskReasons: string[] = [];
  let approxOperationalWouldStillSkipHere = false;
  let approxOperationalSafeForAutoSave = false;
  let approxOperationalRecommendedAction: string | null = null;
  let approxHintApplied = false;
  let approxHintReason: string | null = null;
  let approxHintFieldsUsed: string[] = [];
  let approxHintSource: "TEXT_HINT" | "SHADOW_MEDIUM" | null = null;
  let approxHintBecameBestGeocodeQuery = false;
  let urbanPatternDetected = false;
  let urbanPatternType: UrbanPatternType | null = null;
  let urbanPatternQuery: string | null = null;
  let urbanPatternImprovedRanking = false;
  let urbanPatternBestCandidateKind: string | null = null;
  let urbanPatternSpreadReduction: number | null = null;
  let urbanPatternWouldReplaceWeakQuery = false;
  let urbanPatternAppliedToRealQueries = false;
  let urbanPatternAppliedReason: string | null = null;
  let urbanPatternReplacedQuery: string | null = null;
  let urbanPatternRealQueryIndex: number | null = null;
  let urbanPatternBecameBestGeocodeQuery = false;

  try {
    for (const candidate of condoMemoryKeyCandidates) {
      const mem = await prisma.addressMemory.findUnique({
        where: { key: candidate.key },
        select: { lat: true, lng: true, label: true, createdBy: true },
      });

      if (!mem || !Number.isFinite(mem.lat) || !Number.isFinite(mem.lng)) continue;
      if (shopeeGpsScope && (mem.lat === 0 || mem.lng === 0 || Math.abs(mem.lat) > 90 || Math.abs(mem.lng) > 180)) continue;
      if (shopeeGpsScope && !mem.createdBy) {
        automaticMemory ??= { ...mem, exact: candidate.kind === "exact" };
        continue;
      }

      manualMemoryConfirmed = !!mem.createdBy;
      memoryHit = { lat: mem.lat, lng: mem.lng, label: mem.label };
      memoryHitKind = candidate.kind;
      matchedMemoryKey = candidate.key;

      // incrementa contador de uso
      await prisma.addressMemory.update({
        where: { key: candidate.key },
        data: { hitCount: { increment: 1 } },
      });

      break;
    }
  } catch (e) {
    console.warn("AddressMemory lookup failed:", e);
  }

  if (memoryHit) {
    await incrementDailyMetric(METRIC_MEMORY_HIT_TOTAL).catch(() => {});
  }

  if (debugMemory) {
    console.info("[MEMORY_LOOKUP_RESULT]", {
      original: addressRaw,
      city: cityIn,
      memoryKey,
      memoryBaseKey,
      memoryHit: !!memoryHit,
      memoryHitKind,
      matchedMemoryKey,
    });
  }

  const aptLike = isApartmentLike(addressRaw);
  const hasQL = hasQuadraLoteText(addressRaw);

  if (aptLike && !hasQL) {
    console.info("[CONDOMINIO_NO_QD_LT_CONTINUE]", {
      sequence: row?.sequence ?? "",
      bairro: bairroIn,
      city: cityIn,
      original: addressRaw,
      memoryHit: !!memoryHit,
    });
  }

  // 1) Gemini
  const rx = extractByRegex(addressRaw);
  const localRuaBeforeGemini = stripQuadraLoteFromStreet(rx.rua || "").trim();
  const cityForGeminiSkipKey = normalizeKey(cityIn);
  const isTrindadeForLocalParser = cityForGeminiSkipKey.includes("TRINDADE");
  const trindadeCompactDdParser = isTrindadeForLocalParser
    ? extractTrindadeCompactDdQuadraLote(addressRaw)
    : null;
  const isGoianiaForGeminiSkip =
    cityForGeminiSkipKey.includes("GOIANIA") &&
    !cityForGeminiSkipKey.includes("APARECIDA");
  const isHidrolandiaForLocalParser = cityForGeminiSkipKey.includes("HIDROLANDIA");
  const preGeminiAddressSmartQL = extractQuadraLoteSmart(addressRaw, {
    allowGoianiaSafeVariants: isGoianiaForGeminiSkip,
  });
  const skipGeminiForStrongExactMemory =
    isGoianiaForGeminiSkip &&
    memoryHitKind === "exact" &&
    memoryHit?.lat != null &&
    memoryHit?.lng != null &&
    !!localRuaBeforeGemini &&
    !!preGeminiAddressSmartQL.quadra &&
    !!preGeminiAddressSmartQL.lote;

  const g = await geminiNormalizeForRun(
    {
      address: addressRaw,
      bairro: bairroIn,
      city: cityIn,
      cep: cepIn,
      sequence: row?.sequence,
      skipExternalCall: skipGeminiForStrongExactMemory,
    },
    runState,
  );

  // 1.1) fallback regex se Gemini falhar
  const finalRua = stripQuadraLoteFromStreet(g.normalized.rua || rx.rua || trindadeCompactDdParser?.rua || "").trim();

  const complementoIn = pickContextText(row, [
    "Complemento",
    "complemento",
    "compl",
    "comp",
    "complement",
    "Complemento Endereco",
    "Complemento Endereço",
    "address complement",
    "address_complement",
    "complemento_endereco",
  ]);
  const observacaoIn = pickContextText(row, [
    "Observação",
    "Observacao",
    "observação",
    "observacao",
    "obs",
    "OBS",
    "observacoes",
    "observações",
    "observations",
    "observation",
    "comentario",
    "comentário",
    "comments",
  ]);
  const referenciaIn = pickContextText(row, [
    "Referência",
    "Referencia",
    "referência",
    "referencia",
    "reference",
    "ponto_referencia",
    "pontoReferencia",
    "Ponto de Referência",
    "Ponto de Referencia",
    "ponto de referência",
    "ponto de referencia",
    "landmark",
  ]);
  const addressSmartQL = isHidrolandiaForLocalParser
    ? withParserCandidateMetadata(preGeminiAddressSmartQL, "address", addressRaw)
    : emptyQuadraLoteSmartResult();
  const smartQL = isGoianiaForGeminiSkip
    ? resolveQuadraLoteContext({
        row,
        addressRaw,
        complemento: complementoIn,
        observacaoPlanilha: observacaoIn,
        observacaoNormalizada: g.normalized.observacao || "",
        bairroIn,
        referencia: referenciaIn,
        allowGoianiaSafeVariants: true,
      })
    : emptyQuadraLoteSmartResult();
  const bairroSmartQL = isGoianiaForGeminiSkip
    ? withParserCandidateMetadata(
        extractQuadraLoteSmart(bairroIn, { allowGoianiaSafeVariants: true }),
        "bairro",
        bairroIn,
      )
    : emptyQuadraLoteSmartResult();
  const obsSmartQL = emptyQuadraLoteSmartResult();
  const bairroParser = isGoianiaForGeminiSkip
    ? normalizeGoianiaBairroParser(bairroIn, bairroSmartQL)
    : {
        bairro: "",
        bairroParserCleaned: false,
        bairroParserExtractedQdLt: false,
        bairroBeforeParser: bairroIn || null,
        bairroAfterParser: bairroIn || null,
      };
  const smartParserSource =
    smartQL.parserRule?.startsWith("context_qd_lt_conflict_")
      ? smartQL
      : smartQL.quadra && smartQL.lote
        ? smartQL
        : addressSmartQL.quadra && addressSmartQL.lote
          ? addressSmartQL
        : bairroSmartQL.quadra && bairroSmartQL.lote
          ? bairroSmartQL
          : obsSmartQL.quadra && obsSmartQL.lote
            ? { ...obsSmartQL, parserSource: "observacao" }
            : trindadeCompactDdParser ?? emptyQuadraLoteSmartResult();
  const contextParserConflict = smartQL.parserRule?.startsWith("context_qd_lt_conflict_") ?? false;
  const invalidGoianiaParserValue = (value: string) =>
    isGoianiaForGeminiSkip && /^(?:OTE|LTE|LT|L|LOTE|E)$/i.test(String(value || "").trim());
  const addressContext = detectAddressContext({
    address: addressRaw,
    complemento: complementoIn,
    observacao: observacaoIn,
    bairro: bairroIn,
    referencia: referenciaIn,
  });
  const addressContextCandidate = {
    detected: addressContext.addressContextDetected ?? false,
    type: addressContext.addressContextType ?? "OUTRO",
    confidence: addressContext.addressContextConfidence ?? "LOW",
    normalizedName: addressContext.addressContextNormalizedName ?? null,
    hasQdLt: addressContext.addressContextHasQdLt ?? false,
    source: addressContext.addressContextSource ?? null,
    qdLtSource: addressContext.addressContextQdLtSource ?? null,
  };
  const eligibleForCondominiumResolver =
    addressContextCandidate.detected &&
    (addressContextCandidate.confidence === "HIGH" ||
      addressContextCandidate.confidence === "MEDIUM") &&
    !!String(addressContextCandidate.normalizedName || "").trim();
  const eligibleReason = !addressContextCandidate.detected
    ? "NO_CONTEXT"
    : addressContextCandidate.confidence === "LOW"
      ? "LOW_CONFIDENCE"
      : !String(addressContextCandidate.normalizedName || "").trim()
        ? "NO_NORMALIZED_NAME"
        : "READY_FOR_CONDOMINIUM_RESOLVER";
  const addressContextResolverVersion = 1;

  const finalQuadra = mergeAparecidaLotValue(
    invalidGoianiaParserValue(g.normalized.quadra) ? "" : g.normalized.quadra || "",
    contextParserConflict
      ? ""
      : mergeParserCandidateValue(
          smartQL.quadra,
          addressSmartQL.quadra,
          bairroSmartQL.quadra,
          obsSmartQL.quadra,
        ),
    rx.quadra || trindadeCompactDdParser?.quadra || "",
    isAparecidaCity(cityIn || g.normalized.cidade || ""),
  ).trim();
  const finalLote = mergeAparecidaLotValue(
    invalidGoianiaParserValue(g.normalized.lote) ? "" : g.normalized.lote || "",
    contextParserConflict
      ? ""
      : mergeParserCandidateValue(
          smartQL.lote,
          addressSmartQL.lote,
          bairroSmartQL.lote,
          obsSmartQL.lote,
        ),
    rx.lote || trindadeCompactDdParser?.lote || "",
    isAparecidaCity(cityIn || g.normalized.cidade || ""),
  ).trim();

  const finalParserDebug =
    (isGoianiaForGeminiSkip || isHidrolandiaForLocalParser || !!trindadeCompactDdParser) &&
    ((finalQuadra && finalLote) || smartParserSource.parserRule?.startsWith("context_qd_lt_conflict_"))
      ? {
          inferredQdLt: !!smartParserSource.inferredQdLt,
          inferredPattern: smartParserSource.inferredPattern ?? null,
          parserRule: smartParserSource.parserRule ?? null,
          parserSource: smartParserSource.parserSource ?? null,
          campoOrigem: smartParserSource.campoOrigem ?? null,
          parserInputOriginal: smartParserSource.parserInputOriginal ?? null,
          parserConfidence:
            smartParserSource.parserConfidence === "HIGH" || smartParserSource.parserConfidence === "LOW"
              ? smartParserSource.parserConfidence
              : null,
        }
      : {
          inferredQdLt: false,
          inferredPattern: null,
          parserRule: null,
          parserSource: null,
          campoOrigem: null,
          parserInputOriginal: null,
          parserConfidence: null,
        };

  if (
    process.env.NODE_ENV !== "production" &&
    process.env.ROTTA_DEBUG_GEMINI_NORMALIZE === "1"
  ) {
    console.info("[GEMINI_POST_PARSE]", {
      sequence: row?.sequence ?? "",
      status: g.geminiOk ? "GEMINI_OK" : "LOCAL_FALLBACK",
      fallbackLocalAssumed: !g.geminiOk,
      geminiRuaChanged: !!g.normalized.rua && finalRua !== g.normalized.rua,
      geminiQuadraChanged: !!g.normalized.quadra && finalQuadra !== g.normalized.quadra,
      geminiLoteChanged: !!g.normalized.lote && finalLote !== g.normalized.lote,
      smartQLFilledQuadra: !g.normalized.quadra && !!smartQL.quadra,
      smartQLFilledLote: !g.normalized.lote && !!smartQL.lote,
      addressSmartQLFilledQuadra:
        !g.normalized.quadra && !smartQL.quadra && !!addressSmartQL.quadra,
      addressSmartQLFilledLote:
        !g.normalized.lote && !smartQL.lote && !!addressSmartQL.lote,
      addressSmartQLCampoOrigem: addressSmartQL.campoOrigem ?? null,
      addressSmartQLParserInputOriginal: addressSmartQL.parserInputOriginal ?? null,
      smartQLCampoOrigem: smartQL.campoOrigem ?? null,
      smartQLParserInputOriginal: smartQL.parserInputOriginal ?? null,
      smartQLConflict: smartQL.parserRule?.startsWith("context_qd_lt_conflict_") ?? false,
      bairroSmartQLFilledQuadra:
        !g.normalized.quadra && !smartQL.quadra && !addressSmartQL.quadra && !!bairroSmartQL.quadra,
      bairroSmartQLFilledLote:
        !g.normalized.lote && !smartQL.lote && !addressSmartQL.lote && !!bairroSmartQL.lote,
      obsSmartQLFilledQuadra:
        !g.normalized.quadra &&
        !smartQL.quadra &&
        !addressSmartQL.quadra &&
        !bairroSmartQL.quadra &&
        !!obsSmartQL.quadra,
      obsSmartQLFilledLote:
        !g.normalized.lote &&
        !smartQL.lote &&
        !addressSmartQL.lote &&
        !bairroSmartQL.lote &&
        !!obsSmartQL.lote,
      bairroParserCleaned: bairroParser.bairroParserCleaned,
    });
  }

  const obsCleanRaw = String(g.normalized.observacao || "")
    .trim()
    .replace(/\bQ\s*0+(\d+)/gi, "Q$1")
    .replace(/\bL\s*0+(\d+)/gi, "L$1")
    .replace(/\bQUADRA\s*0+(\d+)/gi, "Q$1")
    .replace(/\bLOTE\s*0+(\d+)/gi, "L$1")
    .replace(/\s{2,}/g, " ")
    .trim();

  const notesAuto = cleanComplementRemoveQuadraLote(obsCleanRaw);

  const normalized: Normalized = {
    ...g.normalized,
    rua: finalRua,
    quadra: finalQuadra,
    lote: finalLote,
    bairro: isGoianiaForGeminiSkip
      ? bairroParser.bairro || cleanGoianiaBairroText(g.normalized.bairro || bairroIn || "")
      : chooseAparecidaBairro(g.normalized.bairro || "", bairroIn || ""),
    cidade: (g.normalized.cidade || cityIn || "").trim(),
    cep: normalizeCep((g.normalized.cep || cepIn || "").trim()),
    estado: (g.normalized.estado || "GO").trim() || "GO",
    numero: (g.normalized.numero || "").trim(),
    observacao: obsCleanRaw.replace(/gemini\s*erro/gi, "").trim(),
    inferredQdLt: finalParserDebug.inferredQdLt,
    inferredPattern: finalParserDebug.inferredPattern,
    parserRule: finalParserDebug.parserRule,
    parserSource: finalParserDebug.parserSource,
    parserConfidence: finalParserDebug.parserConfidence as "HIGH" | "LOW" | null,
    campoOrigem: finalParserDebug.campoOrigem ?? null,
    parserInputOriginal: finalParserDebug.parserInputOriginal ?? null,
    bairroParserCleaned: bairroParser.bairroParserCleaned,
    bairroParserExtractedQdLt: bairroParser.bairroParserExtractedQdLt,
    bairroBeforeParser: bairroParser.bairroBeforeParser,
    bairroAfterParser: bairroParser.bairroAfterParser,
    addressContextDetected: addressContext.addressContextDetected,
    addressContextType: addressContext.addressContextType,
    addressContextConfidence: addressContext.addressContextConfidence,
    addressContextSource: addressContext.addressContextSource,
    addressContextText: addressContext.addressContextText,
    addressContextName: addressContext.addressContextName,
    addressContextNormalizedName: addressContext.addressContextNormalizedName,
    addressContextTokens: addressContext.addressContextTokens,
    addressContextBlock: addressContext.addressContextBlock,
    addressContextTower: addressContext.addressContextTower,
    addressContextApartment: addressContext.addressContextApartment,
    addressContextHouse: addressContext.addressContextHouse,
    addressContextQuadra: addressContext.addressContextQuadra,
    addressContextLot: addressContext.addressContextLot,
    addressContextHasQdLt: addressContext.addressContextHasQdLt,
    addressContextQdLtSource: addressContext.addressContextQdLtSource,
    addressContextCandidate,
    eligibleForCondominiumResolver,
    eligibleReason,
    addressContextResolverVersion,
  };

  const isRuaFraca = isWeakStreetForMemoryHint(normalized.rua);

  if (!memoryHit && automaticMemory) {
    approxMemoryHit = automaticMemory;
    approxMemoryUsedAsFinal = true;
  }
  if (!memoryHit && !approxMemoryHit) {
    const approx = await tryApproximateMemoryMatch({
      addressRaw,
      city: normalized.cidade || cityIn,
      bairro: normalized.bairro || bairroIn,
      rua: normalized.rua,
      quadra: normalized.quadra,
      lote: normalized.lote,
    });

    if (approx.shadow) {
      approxMemoryStrength = approx.shadow.strength;
      approxMemoryScore = approx.shadow.score;
      approxMemoryReasons = approx.shadow.reasons;
      approxMemoryMatchedBy = approx.shadow.matchedBy;
      const approxOperationalAudit = auditApproximateMemoryOperationalRisk({
        shadow: approx.shadow,
        city: normalized.cidade || cityIn,
        rua: normalized.rua,
        lote: normalized.lote,
      });
      approxOperationalRisk = approxOperationalAudit.risk;
      approxOperationalRiskReasons = approxOperationalAudit.reasons;
      approxOperationalWouldStillSkipHere = approxOperationalAudit.wouldStillSkipHere;
      approxOperationalSafeForAutoSave = approxOperationalAudit.safeForAutoSave;
      approxOperationalRecommendedAction = approxOperationalAudit.recommendedAction;
      approxShadowSearchHint = buildApproximateMemoryShadowHint({
        shadow: approx.shadow,
        city: normalized.cidade || cityIn,
        rua: normalized.rua,
      });
    }

    if (approx.matched && approx.lat != null && approx.lng != null) {
      approxMemoryHit = {
        lat: approx.lat,
        lng: approx.lng,
        label: approx.label || null,
      };
      approxMemoryUsedAsFinal = true;
    }
  }

  if (!memoryHit && !approxMemoryHit && isRuaFraca) {
    const hint = await tryApproximateMemoryTextHint({
      city: normalized.cidade || cityIn,
      bairro: normalized.bairro || bairroIn,
      rua: normalized.rua,
    });

    if (hint.matched && hint.suggestedAddressLine) {
      approxMemoryTextHint = {
        suggestedAddressLine: hint.suggestedAddressLine,
        reason: hint.reason || "MEMORY_TEXT_HINT",
      };
      approxMemoryUsedAsHint = true;
    }
  }

  // 2) normalizedLine (só pra debug/visual — você não vai usar no export)
  const fallbackLine =
    `${addressRaw}${bairroIn ? `, ${bairroIn}` : ""}${cityIn ? `, ${cityIn}` : ""}, GO${cepIn ? `, ${cepIn}` : ""}`.trim();
  const normalizedLine = buildNormalizedLine(normalized, fallbackLine);

  const cityForDecision = normalized.cidade || cityIn || "";
  const goianiaJardimCerradoRegional = resolveGoianiaJardimCerradoRegional({
    city: cityForDecision,
    address: addressRaw,
    bairro: normalized.bairro || bairroIn,
    complemento: String(row?.complemento ?? row?.compl ?? row?.comp ?? row?.complement ?? ""),
    observacao: String(
      row?.observacao ??
        row?.observação ??
        row?.obs ??
        row?.observacoes ??
        row?.observações ??
        "",
    ),
    referencia: String(
      row?.referencia ??
        row?.referência ??
        row?.reference ??
        row?.ponto_referencia ??
        row?.pontoReferencia ??
        "",
    ),
    normalizedLine,
    normalized,
  });
  if (goianiaJardimCerradoRegional.applied && goianiaJardimCerradoRegional.candidate) {
    normalized.bairro = goianiaJardimCerradoRegional.candidate.bairro || normalized.bairro;
    normalized.quadra = goianiaJardimCerradoRegional.candidate.quadra || normalized.quadra;
    if (!goianiaJardimCerradoRegional.anchorOnly && goianiaJardimCerradoRegional.candidate.lote) {
      normalized.lote = goianiaJardimCerradoRegional.candidate.lote;
    }
  }
  const poiShadow = lookupGoianiaPoiShadow({
    city: cityForDecision,
    address: addressRaw,
    bairro: normalized.bairro || bairroIn,
    normalizedLine,
    contextName: normalized.addressContextName ?? null,
  });
  const isAparecida = isAparecidaCity(cityForDecision);
  const originalStreetForGps = shopeeGpsScope ? stripQuadraLoteFromStreet(extractByRegex(
    addressRaw.normalize("NFD").replace(/[\u0300-\u036f]/g, ""),
  ).rua || "").trim() : "";
  const gpsAddress = {
    city: cityIn,
    normalizedCity: cityIn,
    state: "GO",
    bairro: bairroIn,
    ...readShopeeAddressParcel(shopeeGpsScope ? addressRaw : ""),
  };
  // An automatic legacy entry has no stored status. Reuse it as validated
  // only if an exact key is corroborated by current geographic evidence.
  const validatedAutomaticMemory = !memoryHit && automaticMemory?.exact &&
    assessShopeeSheetGps({ ...gpsAddress, street: originalStreetForGps, ...automaticMemory }).position?.quality === "STREET_STRONG"
    ? automaticMemory : null;
  const hasSheetCoordinate = row.latFromSheet != null || row.lngFromSheet != null;
  // A bare legacy city stays on the existing path. An explicit UF can place
  // an identically named municipality outside Goiás.
  let nationalMunicipality: ReturnType<typeof import("@/app/lib/shopee-gps-national-territory").resolveNationalShopeeGpsMunicipality> = null;
  let nationalShopeeGps: ReturnType<typeof assessShopeeSheetGps>["position"];
  if (!memoryHit && hasSheetCoordinate && isNationalShopeeGpsEnabled() && (!shopeeGpsScope || row.shopeeGpsUf != null)) {
    const { resolveNationalShopeeGpsMunicipality, assessNationalShopeeGps } = await import("@/app/lib/shopee-gps-national-territory");
    nationalMunicipality = resolveNationalShopeeGpsMunicipality(cityIn, row.shopeeGpsUf);
    if (nationalMunicipality) {
      nationalShopeeGps = assessNationalShopeeGps(nationalMunicipality.code, row.latFromSheet, row.lngFromSheet).position;
    }
  }
  const useLegacySheetGps = shopeeGpsScope && !nationalMunicipality;
  const shopeeGpsAssessment = useLegacySheetGps && !memoryHit && hasSheetCoordinate
    ? assessShopeeSheetGps({
        ...gpsAddress,
        lat: row.latFromSheet,
        lng: row.lngFromSheet,
        street: originalStreetForGps,
      })
    : null;
  const shopeeGps = nationalShopeeGps ?? shopeeGpsAssessment?.position ?? null;
  const goianiaLocalFirstShadowEnabled = process.env.ROTTA_GOIANIA_LOCAL_FIRST_SHADOW === "1";
  const goianiaLocalFirstBypassEnabled = process.env.ROTTA_GOIANIA_LOCAL_FIRST_BYPASS === "1";
  const goianiaRankingV2FinalEnabled = true;
  const exposeGoianiaLocalFirstDiagnostics =
    goianiaLocalFirstShadowEnabled ||
    goianiaLocalFirstBypassEnabled ||
    goianiaRankingV2FinalEnabled;
  const localFirstGoianiaShadow = lookupGoianiaLocalFirstShadow({
    city: cityForDecision,
    bairro: normalized.bairro || bairroIn,
    quadra: normalized.quadra,
    lote: normalized.lote,
    rua: normalized.rua,
    originalAddress: addressRaw,
  });
  const localFirstGoianiaCandidate = localFirstGoianiaShadow.candidate;
  let localFirstGoianiaCandidateEligible = false;
  let localFirstGoianiaCandidateScore: number | null = null;
  let localFirstGoianiaWouldBeatFinal = false;
  let localFirstGoianiaDistanceToFinalM: number | null = null;
  let localFirstGoianiaCandidateLat: number | null = localFirstGoianiaCandidate?.lat ?? null;
  let localFirstGoianiaCandidateLng: number | null = localFirstGoianiaCandidate?.lng ?? null;
  let localFirstGoianiaCandidateStreet: string | null = localFirstGoianiaCandidate?.streetLabel ?? null;
  let localFirstGoianiaFallbackStreetCompatibility:
    | GoianiaLocalFirstShadow["fallbackStreetCompatibility"]
    | null = localFirstGoianiaShadow.fallbackStreetCompatibility ?? null;
  let localFirstGoianiaStructuralAliasStreetCompatibility:
    | GoianiaLocalFirstShadow["structuralAliasStreetCompatibility"]
    | null = localFirstGoianiaShadow.structuralAliasStreetCompatibility ?? null;
  let localFirstGoianiaAliasBairroStreetCompatibility:
    | GoianiaLocalFirstShadow["aliasBairroStreetCompatibility"]
    | null = localFirstGoianiaShadow.aliasBairroStreetCompatibility ?? null;
  let localFirstGoianiaWouldBypass = false;
  let localFirstGoianiaBypassReason: string | null = null;
  let localFirstGoianiaUsedAsFinal = false;
  let goianiaJardimCerradoRegionalUsedAsFinal = false;
  let goianiaJardimCerradoRegionalAnchorOnly = false;
  let localFirstBypassHere = false;
  const hidrolandiaShadowEnabled = process.env.ROTTA_HIDROLANDIA_LOCALFIRST_SHADOW === "1";
  const hidrolandiaLocalFirstPromotionEnabled =
    process.env.ROTTA_HIDROLANDIA_LOCALFIRST_PROMOTION === "1";
  const hidrolandiaLocalFirstRuntimeEnabled =
    hidrolandiaShadowEnabled || hidrolandiaLocalFirstPromotionEnabled;
  const hidrolandiaCityDetected = normalizeKey(cityForDecision || "").includes("HIDROLANDIA");
  let hidrolandiaShadowAudit: Record<string, unknown> | null = null;
  let hidrolandiaLocalFirstUsedAsFinal = false;
  let hidrolandiaLocalFirstAppliedReason: string | null = null;
  let hidrolandiaLocalFirstFinalSource: string | null = null;
  let hidrolandiaLocalFirstFinalMatchType: string | null = null;
  let hidrolandiaLocalFirstModule: typeof import("@/app/lib/hidrolandia-localfirst-shadow") | null = null;
  let hidrolandiaHereAtEffective: string | null = null;
  let hidrolandiaHereQueriesTried: string[] = [];
  let hidrolandiaHereQueryReasonsByQuery: Record<string, string> = {};
  let hidrolandiaHereEffectiveQuery: string | null = null;
  let hidrolandiaHereEffectiveQueryReason: string | null = null;
  let hidrolandiaHereQueryStrategy: string | null = null;

  const resolveGoianiaLocalFirstBypassReason = () => {
    const cityKey = normalizeKey(cityForDecision).replace(/\s+/g, "");
    const isAtheneuStreetLotExact = localFirstGoianiaShadow.matchType === "atheneu_street_lot_exact";
    if (!cityKey.includes("GOIANIA") || cityKey.includes("APARECIDA")) return "CITY_NOT_GOIANIA";
    if (!(normalized.bairro || bairroIn)) return "MISSING_BAIRRO";
    if (!normalized.quadra && !isAtheneuStreetLotExact) return "MISSING_QUADRA";
    if (!normalized.lote && !isAtheneuStreetLotExact) return "MISSING_LOTE";
    if (localFirstGoianiaShadow.matchType === "same_quadra") return "SAME_QUADRA";
    if (localFirstGoianiaShadow.matchType === "missing_parts") return "MISSING_PARTS";
    if (localFirstGoianiaShadow.matchType === "bairro_not_found") return "BAIRRO_NOT_FOUND";
    if (!localFirstGoianiaShadow.found || !localFirstGoianiaCandidate) return "NO_LOCAL_CANDIDATE";
    if (
      localFirstGoianiaShadow.matchType === "partition_fallback_exact" &&
      localFirstGoianiaFallbackStreetCompatibility === "STREET_MISMATCH"
    ) {
      return "NO_LOCAL_CANDIDATE";
    }
    if (
      localFirstGoianiaShadow.matchType === "structural_alias_exact" &&
      localFirstGoianiaStructuralAliasStreetCompatibility !== "STREET_MATCH" &&
      localFirstGoianiaStructuralAliasStreetCompatibility !== "STREET_PARTIAL_MATCH"
    ) {
      return "NO_LOCAL_CANDIDATE";
    }
    if (
      localFirstGoianiaShadow.matchType === "alias_bairro_exact" &&
      localFirstGoianiaAliasBairroStreetCompatibility !== "STREET_MATCH" &&
      localFirstGoianiaAliasBairroStreetCompatibility !== "STREET_PARTIAL_MATCH"
    ) {
      return "NO_LOCAL_CANDIDATE";
    }
    if (
      localFirstGoianiaShadow.matchType !== "exact" &&
      localFirstGoianiaShadow.matchType !== "exact_canonical" &&
      localFirstGoianiaShadow.matchType !== "exact_alphanumeric_canonical" &&
      localFirstGoianiaShadow.matchType !== "compound_lot_canonical" &&
      localFirstGoianiaShadow.matchType !== "compound_lot" &&
      localFirstGoianiaShadow.matchType !== "partition_fallback_exact" &&
      localFirstGoianiaShadow.matchType !== "structural_alias_exact" &&
      localFirstGoianiaShadow.matchType !== "alias_bairro_exact" &&
      localFirstGoianiaShadow.matchType !== "ranking_v2_exact" &&
      localFirstGoianiaShadow.matchType !== "atheneu_street_lot_exact"
    ) {
      return "NO_LOCAL_CANDIDATE";
    }
    if (localFirstGoianiaShadow.matchType === "ranking_v2_exact") {
      if (
        localFirstGoianiaShadow.rankingV2StreetCompatibility !== "STREET_MATCH" &&
        localFirstGoianiaShadow.rankingV2StreetCompatibility !== "STREET_PARTIAL_MATCH"
      ) {
        return "NO_LOCAL_CANDIDATE";
      }
      if (
        typeof localFirstGoianiaShadow.rankingV2WinnerScore !== "number" ||
        localFirstGoianiaShadow.rankingV2WinnerScore < 180
      ) {
        return "NO_LOCAL_CANDIDATE";
      }
      if (
        localFirstGoianiaShadow.rankingV2RunnerUpScore !== null &&
        localFirstGoianiaShadow.rankingV2RunnerUpScore !== undefined &&
        (
          typeof localFirstGoianiaShadow.rankingV2ScoreGap !== "number" ||
          localFirstGoianiaShadow.rankingV2ScoreGap < 30
        )
      ) {
        return "NO_LOCAL_CANDIDATE";
      }
      if ((localFirstGoianiaShadow.rankingV2CandidatesCount ?? 0) < 1) {
        return "NO_LOCAL_CANDIDATE";
      }
    }
    if (localFirstGoianiaShadow.matchType === "atheneu_street_lot_exact") {
      if (localFirstGoianiaShadow.parqueAtheneuStreetLotStreetCompatibility !== "STREET_MATCH") {
        return "NO_LOCAL_CANDIDATE";
      }
      if (localFirstGoianiaShadow.parqueAtheneuStreetLotCandidatesCount !== 1) {
        return "NO_LOCAL_CANDIDATE";
      }
    }
    const goianiaCompoundLotInput = /(\/|-|\bE\b)/i.test(String(normalized.lote || ""));
    if (
      aptLike &&
      (localFirstGoianiaShadow.matchType === "compound_lot_canonical" || goianiaCompoundLotInput)
    ) {
      return "COMPOUND_LOT_BUILDING_CONTEXT";
    }
    if (localFirstGoianiaShadow.confidence !== "HIGH") return "NOT_HIGH_CONFIDENCE";
    if (localFirstGoianiaShadow.matchType !== "ranking_v2_exact") {
      if (
        typeof localFirstGoianiaShadow.distanceM !== "number" ||
        localFirstGoianiaShadow.distanceM > 120
      ) {
        return "DISTANCE_OVER_LIMIT";
      }
    }
    if (
      typeof localFirstGoianiaCandidate.lat !== "number" ||
      typeof localFirstGoianiaCandidate.lng !== "number"
    ) {
      return "NO_LOCAL_CANDIDATE";
    }
    return "WOULD_BYPASS";
  };

  localFirstGoianiaBypassReason = resolveGoianiaLocalFirstBypassReason();
  localFirstGoianiaWouldBypass = localFirstGoianiaBypassReason === "WOULD_BYPASS";
  const localFirstGoianiaCanFinalizeWithoutFlag =
    goianiaRankingV2FinalEnabled &&
    (localFirstGoianiaShadow.matchType === "ranking_v2_exact" ||
      localFirstGoianiaShadow.matchType === "atheneu_street_lot_exact") &&
    localFirstGoianiaWouldBypass;
  localFirstGoianiaCandidateEligible = localFirstGoianiaWouldBypass;
  const goianiaVerticalCondoCityKey = normalizeKey(cityForDecision).replace(/\s+/g, "");
  const goianiaVerticalCondoDetected =
    goianiaVerticalCondoCityKey.includes("GOIANIA") &&
    !goianiaVerticalCondoCityKey.includes("APARECIDA") &&
    memoryKeyPlan.condoPlan.shouldAttempt &&
    memoryKeyPlan.condoPlan.hasVerticalSignal;
  const goianiaCondoVerticalExactMemoryHit =
    goianiaVerticalCondoDetected && !!memoryHit && memoryHitKind !== "base";

// 3) GEOLOCALIZAÇÃO: ✅ prioriza MEMÓRIA GLOBAL; se não tiver, usa HERE
  let lat: number | null = memoryHit?.lat ?? approxMemoryHit?.lat ?? null;
  let lng: number | null = memoryHit?.lng ?? approxMemoryHit?.lng ?? null;
  const exactTrustedMemoryCityKey = normalizeKey(cityForDecision).replace(/\s+/g, "");
  const exactTrustedMemoryKind =
    !!memoryHit &&
    !approxMemoryHit &&
    (
      memoryHitKind === "exact" ||
      memoryHitKind === "condo_physical" ||
      memoryHitKind === "condo_name"
    ) &&
    !exactTrustedMemoryCityKey.includes("APARECIDA") &&
    !exactTrustedMemoryCityKey.includes("TRINDADE");
  const hasExactTrustedMemoryCoords = () => exactTrustedMemoryKind && lat != null && lng != null;

  // 🔒 variáveis que vão ser usadas mais abaixo (mesmo se pular HERE)
  let decisionReason: string = memoryHit
    ? memoryHitKind === "base"
      ? "MEMORY_HIT_BASE"
      : "MEMORY_HIT"
    : approxMemoryHit
      ? "MEMORY_APPROX_HIT"
    : "OK_CONFIDENT";
  let bestHereScore = memoryHit || approxMemoryHit ? 999 : -999;
  let bestItem: any = null;
  let finalRankedKind: "geocode" | "discover" | "local" | null = null;
  let aparecidaLowConfidence: { downgrade: boolean; clearCoords: boolean } | null = null;
  let localLotCandidateFound = false;
  let localLotStrongMatch = false;
  let localLotBoostApplied = false;
  let localLotUsedAsFinal = false;
  let localLotBlockedByBairro = false;
  let localLotQuadra = "";
  let localLotLote = "";
  let localLotBairro = "";
  let localLotLocalAliasAccepted = false;
  let localLotValidationBlocked = false;
  let localLotBairroDivergenteLocalForte = false;
  let localLotBairroMismatchLocalFirst = false;
  let localLotCanFinalizeLocalFirst = true;
  let localLotFinalItem: any = null;
  let localLotFinalScore = -999;
  let localLotFinalArc: any = null;
  let localFirstMatchedBy: "normalized" | "original" | null = null;
  let aparecidaBlockedLocalFirstPair: AparecidaBlockedLocalFirstPair | null = null;
  let partialStreetFallbackUsed = false;
  let partialStreetFallbackReason: "PARTIAL_STREET_LEVEL_MATCH" | "PARTIAL_SECTOR_MATCH" | null = null;

  let enriched: RankedHereEntryWithArcgis[] = [];
  let bestArcgisFromTop: any = null;

  let hereUncertain = false;
  let hereSpreadMeters = 0;
  let discoverGateDebug: DiscoverGateDebugRow | null = null;
  let queriesWithHint: string[] = [];
  let bestGeocodeQuery = "";

  // ✅ Só roda HERE quando NÃO tiver memória
  const scored: RankedHereEntry[] = [];

  if (hidrolandiaLocalFirstRuntimeEnabled && hidrolandiaCityDetected) {
    try {
      const hidrolandiaLocalFirst = await import("@/app/lib/hidrolandia-localfirst-shadow");
      hidrolandiaLocalFirstModule = hidrolandiaLocalFirst;
      const hidrolandiaInput = {
        city: cityForDecision || cityIn || "",
        setor: String(bairroIn || normalized.bairro || "").trim(),
        bairro: String(bairroIn || normalized.bairro || "").trim(),
        rua: normalized.rua || "",
        quadra: normalized.quadra || "",
        lote: normalized.lote || "",
        rawAddress: addressRaw,
        currentResult: {
          source: memoryHit ? "MEMORY" : approxMemoryHit ? "MEMORY_APPROX" : "PENDING_HERE",
          lat,
          lng,
          matchedKey: matchedMemoryKey || null,
          matchType: memoryHit ? "MEMORY" : approxMemoryHit ? "MEMORY_APPROX" : "PENDING_HERE",
          confidence: memoryHit || approxMemoryHit ? 1 : null,
          status: memoryHit || approxMemoryHit ? "OK" : "PENDENTE",
        },
      };
      const decision = hidrolandiaLocalFirstPromotionEnabled
        ? await hidrolandiaLocalFirst.runHidrolandiaLocalFirstForProcess(hidrolandiaInput)
        : {
            audit: await hidrolandiaLocalFirst.runHidrolandiaShadowForProcess(hidrolandiaInput),
            canPromote: false,
            blockedReason: "promotion_flag_off",
            candidate: null,
          };
      hidrolandiaShadowAudit = {
        ...decision.audit,
        promotionFlagEnabled: hidrolandiaLocalFirstPromotionEnabled,
        localFirstAppliedReason: null,
        blockedReason: decision.blockedReason,
      };

      if (
        hidrolandiaLocalFirstPromotionEnabled &&
        !memoryHit &&
        (!approxMemoryHit || shopeeGps || validatedAutomaticMemory) &&
        ((decision.canPromote && decision.candidate) ||
          (!shopeeGps && !validatedAutomaticMemory && decision.canApplyPartial && decision.partialCandidate)) &&
        Number.isFinite(Number((decision.candidate || decision.partialCandidate)?.lat)) &&
        Number.isFinite(Number((decision.candidate || decision.partialCandidate)?.lng))
      ) {
        const candidate = decision.canPromote ? decision.candidate : decision.partialCandidate;
        if (!candidate) throw new Error("hidrolandia_localfirst_missing_selected_candidate");
        const isPartialHidrolandiaLocalFirst = !decision.canPromote && decision.canApplyPartial;
        const localCandidateLat = Number(candidate.lat);
        const localCandidateLng = Number(candidate.lng);
        const localAddressLabel = cleanAddressForHere(
          [
            candidate.ruaOriginal || normalized.rua || "Hidrolandia",
            candidate.quadraOriginal ? `Quadra ${candidate.quadraOriginal}` : "",
            !isPartialHidrolandiaLocalFirst && candidate.loteOriginal ? `Lote ${candidate.loteOriginal}` : "",
            candidate.setorOriginal || normalized.bairro || bairroIn,
            normalized.cidade || cityIn || "Hidrolandia",
            normalized.estado || "GO",
            normalizeCep(normalized.cep || cepIn),
          ]
            .filter(Boolean)
            .join(", "),
        );

        bestItem = {
          title: localAddressLabel,
          id: `hidrolandia-local-first:${candidate.key}`,
          resultType: "street",
          address: {
            label: localAddressLabel,
            countryCode: "BRA",
            countryName: "Brasil",
            stateCode: "GO",
            state: "Goiás",
            city: normalized.cidade || cityIn || "Hidrolandia",
            district: candidate.setorOriginal || normalized.bairro || bairroIn || "",
            street: candidate.ruaOriginal || normalized.rua || "",
            postalCode: normalizeCep(normalized.cep || cepIn),
          },
          position: {
            lat: localCandidateLat,
            lng: localCandidateLng,
          },
        };
        bestHereScore = 999;
        finalRankedKind = "local";
        lat = localCandidateLat;
        lng = localCandidateLng;
        decisionReason = isPartialHidrolandiaLocalFirst
          ? decision.partialDecisionReason || "PARCIAL_LOCALFIRST_HIDROLANDIA_SETOR_RUA"
          : "OK_LOCALFIRST_HIDROLANDIA_SETOR_QUADRA_LOTE";
        localFirstBypassHere = true;
        hidrolandiaLocalFirstUsedAsFinal = true;
        hidrolandiaLocalFirstAppliedReason = isPartialHidrolandiaLocalFirst
          ? `partial_${decision.partialLevel || "SETOR_RUA"}_safety_gate_pass_v1`
          : "safety_gate_pass_v1";
        hidrolandiaLocalFirstFinalSource = isPartialHidrolandiaLocalFirst
          ? decision.partialSource || "LOCALFIRST_HIDROLANDIA_SETOR_RUA"
          : "LOCALFIRST_HIDROLANDIA";
        hidrolandiaLocalFirstFinalMatchType = isPartialHidrolandiaLocalFirst
          ? decision.partialMatchType || "LOCALFIRST_HIDROLANDIA_SETOR_RUA"
          : "LOCALFIRST_HIDROLANDIA";
        hidrolandiaShadowAudit = {
          ...hidrolandiaShadowAudit,
          localFirstAppliedAsFinal: true,
          localFirstAppliedReason: hidrolandiaLocalFirstAppliedReason,
          localFirstPartialLevel: isPartialHidrolandiaLocalFirst ? decision.partialLevel || null : null,
          localFirstPartialApplied: isPartialHidrolandiaLocalFirst,
          decisionSimulation: {
            ...((hidrolandiaShadowAudit?.decisionSimulation as Record<string, unknown>) || {}),
            currentWinner: "CURRENT",
            simulatedWinner: "HIDROLANDIA_LOCALFIRST",
            wouldReplaceCurrent: true,
          },
        };
      }
    } catch (error) {
      hidrolandiaShadowAudit = {
        enabled: true,
        skipped: true,
        cityDetected: true,
        localFirstFound: false,
        matchedKey: null,
        candidateCount: 0,
        matchType: "SKIPPED",
        comparisonResult: "NO_LOCAL_CANDIDATE",
        reason: error instanceof Error ? error.message : String(error),
        blockers: ["shadow_import_error"],
        warnings: [`shadow_import_error:${error instanceof Error ? error.message : String(error)}`],
        candidateSummary: null,
        candidateFeatureIds: [],
        streetResolution: null,
        setorResolution: null,
        safetyGate: null,
        decisionSimulation: {
          currentWinner: "CURRENT",
          simulatedWinner: "UNCHANGED",
          wouldReplaceCurrent: false,
          reason: "shadow_import_error",
          riskLevel: "LOW",
        },
        currentResultPreserved: true,
        manualMemorySovereign: true,
        localFirstAppliedAsFinal: false,
        addressMemoryWriteBlocked: true,
        promotionFlagEnabled: hidrolandiaLocalFirstPromotionEnabled,
        localFirstAppliedReason: null,
      };
    }
  }

  if (
    !memoryHit &&
    (!approxMemoryHit || shopeeGps || validatedAutomaticMemory) &&
    goianiaJardimCerradoRegional.applied &&
    !goianiaJardimCerradoRegional.anchorOnly &&
    goianiaJardimCerradoRegional.candidate
  ) {
    const regionalCandidate = goianiaJardimCerradoRegional.candidate;
    const localAddressLabel = cleanAddressForHere(
      [
        regionalCandidate.streetLabel || normalized.rua || "Goiânia",
        `Quadra ${regionalCandidate.quadra}`,
        regionalCandidate.lote ? `Lote ${regionalCandidate.lote}` : "",
        regionalCandidate.bairro || normalized.bairro || bairroIn,
        normalized.cidade || cityIn || "Goiânia",
        normalized.estado || "GO",
        normalizeCep(normalized.cep || cepIn),
      ]
        .filter(Boolean)
        .join(", "),
    );

    bestItem = {
      title: localAddressLabel,
      id: `goiania-jardim-cerrado-regional:${regionalCandidate.sourceKey || `${regionalCandidate.etapa}:${regionalCandidate.quadra}`}`,
      resultType: goianiaJardimCerradoRegional.anchorOnly ? "street" : "houseNumber",
      address: {
        label: localAddressLabel,
        countryCode: "BRA",
        countryName: "Brasil",
        stateCode: "GO",
        state: "Goiás",
        city: normalized.cidade || cityIn || "Goiânia",
        district: regionalCandidate.bairro || normalized.bairro || bairroIn || "",
        street: regionalCandidate.streetLabel || normalized.rua || "",
        postalCode: normalizeCep(normalized.cep || cepIn),
      },
      position: {
        lat: regionalCandidate.lat,
        lng: regionalCandidate.lng,
      },
    };
    bestHereScore = goianiaJardimCerradoRegional.anchorOnly ? 980 : 995;
    finalRankedKind = "local";
    lat = regionalCandidate.lat;
    lng = regionalCandidate.lng;
    decisionReason = goianiaJardimCerradoRegional.anchorOnly
      ? "GOIANIA_JARDIM_CERRADO_QUADRA_ANCHOR"
      : "GOIANIA_JARDIM_CERRADO_EXACT_LOTE";
    localFirstBypassHere = true;
    goianiaJardimCerradoRegionalUsedAsFinal = true;
    goianiaJardimCerradoRegionalAnchorOnly = goianiaJardimCerradoRegional.anchorOnly;
  }

  if (
    (goianiaLocalFirstBypassEnabled || localFirstGoianiaCanFinalizeWithoutFlag) &&
    !goianiaJardimCerradoRegionalUsedAsFinal &&
    localFirstGoianiaWouldBypass &&
    localFirstGoianiaCandidate
  ) {
    const localCandidateLat = localFirstGoianiaCandidate.lat as number;
    const localCandidateLng = localFirstGoianiaCandidate.lng as number;
    const localCandidateQuadraLabel = localFirstGoianiaCandidate.quadra
      ? `Quadra ${localFirstGoianiaCandidate.quadra}`
      : "";
    const localAddressLabel = cleanAddressForHere(
      [
        localFirstGoianiaCandidate.streetLabel || normalized.rua || "Goiânia",
        localCandidateQuadraLabel,
        `Lote ${localFirstGoianiaCandidate.lote}`,
        localFirstGoianiaCandidate.bairro || normalized.bairro || bairroIn,
        normalized.cidade || cityIn || "Goiânia",
        normalized.estado || "GO",
        normalizeCep(normalized.cep || cepIn),
      ]
        .filter(Boolean)
        .join(", "),
    );

    bestItem = {
      title: localAddressLabel,
      id: `goiania-local-first:${localFirstGoianiaShadow.key}`,
      resultType: "street",
      address: {
        label: localAddressLabel,
        countryCode: "BRA",
        countryName: "Brasil",
        stateCode: "GO",
        state: "Goiás",
        city: normalized.cidade || cityIn || "Goiânia",
        district: localFirstGoianiaCandidate.bairro || normalized.bairro || bairroIn || "",
        street: localFirstGoianiaCandidate.streetLabel || normalized.rua || "",
        postalCode: normalizeCep(normalized.cep || cepIn),
      },
      position: {
        lat: localCandidateLat,
        lng: localCandidateLng,
      },
    };
    bestHereScore = 999;
    finalRankedKind = "local";
    lat = localCandidateLat;
    lng = localCandidateLng;
    decisionReason =
      localFirstGoianiaShadow.matchType === "atheneu_street_lot_exact"
        ? "LOCAL_GOIANIA_ATHENEU_STREET_LOT_EXACT"
        : "LOCAL_GOIANIA_FIRST_SAFE_BYPASS";
    localFirstBypassHere = true;
    localFirstGoianiaUsedAsFinal = true;
  }

  const lookupAparecidaFallbackLot = () => findAparecidaLocalLotCandidate({
    quadra: normalized.quadra,
    lote: normalized.lote,
    bairro: normalized.bairro || bairroIn,
    planilhaBairro: bairroIn || normalized.bairro || "",
    rua: normalized.rua,
    cidade: normalized.cidade || cityIn,
    cep: normalized.cep || cepIn,
  });

  if (isAparecida && !memoryHit && (!approxMemoryHit || shopeeGps || validatedAutomaticMemory) && normalized.quadra && normalized.lote) {
    let localFirstCandidate = pickAparecidaLocalFirstCandidate({
      quadra: normalized.quadra,
      lote: normalized.lote,
      normalizedBairro: normalized.bairro || "",
      originalBairro: bairroIn || "",
      rua: normalized.rua,
      cidade: normalized.cidade || cityIn,
      cep: normalized.cep || cepIn,
    });

    if (!localFirstCandidate && (shopeeGps || validatedAutomaticMemory)) {
      const fallback = lookupAparecidaFallbackLot();
      if (fallback?.strongMatch && fallback.canFinalizeLocalFirst !== false) {
        localFirstCandidate = { candidate: fallback, matchedBy: "original" };
      }
    }

    if (localFirstCandidate?.candidate.canFinalizeLocalFirst === false) {
      localFirstBypassHere = !!localFirstCandidate.candidate.stopPaidSearch;
      localLotValidationBlocked = true;
      localLotBlockedByBairro = true;
      decisionReason = "APARECIDA_LOCAL_LOT_REVIEW";
    } else if (localFirstCandidate?.candidate) {
      const localAparecidaCandidate = localFirstCandidate.candidate;
      const localAddressLabel = cleanAddressForHere(
        [
          normalized.rua || "Aparecida",
          localAparecidaCandidate.quadra ? `Quadra ${localAparecidaCandidate.quadra}` : "",
          localAparecidaCandidate.lote ? `Lote ${localAparecidaCandidate.lote}` : "",
          localAparecidaCandidate.bairro || normalized.bairro || bairroIn,
          normalized.cidade || cityIn || "Aparecida de Goiânia",
          normalized.estado || "GO",
          normalizeCep(normalized.cep || cepIn),
        ]
          .filter(Boolean)
          .join(", "),
      );

      const localItem = {
        title: localAddressLabel,
        id: `aparecida-local:${localAparecidaCandidate.quadra}:${localAparecidaCandidate.lote}:${normalizeKey(localAparecidaCandidate.bairro)}`,
        resultType: "street",
        address: {
          label: localAddressLabel,
          countryCode: "BRA",
          countryName: "Brasil",
          stateCode: "GO",
          state: "Goiás",
          city: normalized.cidade || cityIn || "Aparecida de Goiânia",
          district: localAparecidaCandidate.bairro || normalized.bairro || bairroIn || "",
          street: normalized.rua || "",
          postalCode: normalizeCep(normalized.cep || cepIn),
        },
        position: {
          lat: localAparecidaCandidate.centroid.lat,
          lng: localAparecidaCandidate.centroid.lng,
        },
      };

      const localArc = {
        found: true,
        quadra: localAparecidaCandidate.quadra,
        lote: localAparecidaCandidate.lote,
        bairro: localAparecidaCandidate.bairro,
      };

      const localRerank = scoreAparecidaRerankCandidate({
        baseScore: scoreHereItemSmart(localItem, {
          cep: normalized.cep || cepIn,
          city: normalized.cidade || cityIn,
          bairro: normalized.bairro || bairroIn,
          rua: normalized.rua,
          quadra: normalized.quadra,
          lote: normalized.lote,
        }),
        item: localItem,
        arc: localArc,
        wantArc: {
          quadra: localAparecidaCandidate.quadra,
          lote: localAparecidaCandidate.lote,
          bairro: localAparecidaCandidate.bairro,
        },
        expected: {
          rua: normalized.rua,
          bairro: normalized.bairro || bairroIn,
          cidade: normalized.cidade || cityIn,
          cep: normalized.cep || cepIn,
          quadra: normalized.quadra,
          lote: normalized.lote,
        },
        hereSpreadMeters: 0,
      });

      localLotCandidateFound = true;
      localLotStrongMatch = true;
      localLotQuadra = localAparecidaCandidate.quadra || "";
      localLotLote = localAparecidaCandidate.lote || "";
      localLotBairro = localAparecidaCandidate.bairro || "";
      localLotLocalAliasAccepted = !!localAparecidaCandidate.localAliasAccepted;
      localLotBairroDivergenteLocalForte = !!localAparecidaCandidate.bairroDivergenteLocalForte;
      localLotCanFinalizeLocalFirst = localAparecidaCandidate.canFinalizeLocalFirst !== false;
      localFirstMatchedBy = localFirstCandidate.matchedBy;

      if (!localLotCanFinalizeLocalFirst) {
        localLotBlockedByBairro = true;
        aparecidaBlockedLocalFirstPair = buildAparecidaBlockedLocalFirstPair({
          expectedBairro: normalized.bairro || bairroIn,
          localBairro: localLotBairro,
          quadra: localLotQuadra,
          lote: localLotLote,
        });
        console.info("[APARECIDA_BLOCKED_LOCAL_FIRST_PAIR]", {
          sequence: row?.sequence ?? "",
          ...aparecidaBlockedLocalFirstPair,
        });
      } else {
        localLotBoostApplied = true;
        localLotUsedAsFinal = true;
        localLotFinalItem = localItem;
        localLotFinalScore = localRerank.total;
        localLotFinalArc = localArc;

        bestItem = localItem;
        bestArcgisFromTop = localArc;
        bestHereScore = localRerank.total;
        finalRankedKind = "local";
        lat = localAparecidaCandidate.centroid.lat;
        lng = localAparecidaCandidate.centroid.lng;
        scored.push({
          it: localItem,
          score: localRerank.total,
          from: "LOCAL_APARECIDA_LOT",
          kind: "geocode",
        });

        localFirstBypassHere = true;

        console.info("[LOCAL_FIRST_HIT]", {
          sequence: row?.sequence ?? "",
          matchedBy: localFirstMatchedBy,
          quadra: localLotQuadra,
          lote: localLotLote,
          bairro: localLotBairro,
          flags: [
            ...(localAparecidaCandidate.bairroDivergenteLocalForte
              ? ["BAIRRO_DIVERGENTE_LOCAL_FORTE"]
              : []),
            ...(localAparecidaCandidate.localAliasAccepted
              ? ["LOCAL_ALIAS_ACCEPTED"]
              : []),
          ],
        });
        console.info("[LOCAL_FIRST_BYPASS_HERE]", {
          sequence: row?.sequence ?? "",
          query: "LOCAL_APARECIDA_LOT",
          quadra: localLotQuadra,
          lote: localLotLote,
          bairro: localLotBairro,
        });
      }
    }
  }

  // Let the local stages decide before involving HERE. Trindade's
  // cadastral resolver also runs on this path with no provider coordinates.
  // A rejected cadastral candidate is not a veto on independent sheet evidence.
  // The local cadastral layers cover only the four Goiás municipalities.
  const shopeeGpsWinner = !localFirstBypassHere || localLotValidationBlocked || nationalShopeeGps ? shopeeGps : null;
  const shopeeGpsCanSkipHere = !!shopeeGpsWinner && !validatedAutomaticMemory;
  if ((shopeeGps || validatedAutomaticMemory) &&
      (shopeeGpsCanSkipHere || localLotUsedAsFinal || hidrolandiaLocalFirstUsedAsFinal ||
        localFirstGoianiaUsedAsFinal || (goianiaJardimCerradoRegionalUsedAsFinal && !goianiaJardimCerradoRegionalAnchorOnly))) {
    approxMemoryHit = null;
    approxMemoryUsedAsFinal = false;
    if (shopeeGpsCanSkipHere) {
      lat = null;
      lng = null;
    }
  }

  if (!memoryHit && !approxMemoryHit && !localFirstBypassHere && !shopeeGpsCanSkipHere) {
    discoverGateDebug = {
      preliminaryGeocodeConfidence: null,
      preliminaryGeocodeHardMismatch: false,
      preliminaryGeocodeFlags: [],
      discoverQualityAllowed: false,
      discoverQualityReason: "DISCOVER_NOT_EVALUATED",
      acceptedEarly: false,
      shouldBypassAcceptedEarly: false,
      acceptedEarlyBypassReason: null,
      budgetAllowed: null,
      budgetReason: null,
      discoverAttempted: false,
      discoverReserved: false,
      discoverSeenInTop5: false,
      discoverWonFinalRanking: false,
    };

    // base "at": se for Aparecida, começa perto de Aparecida; senão Goiânia
    const atBase = isAparecida ? "-16.8230,-49.2470" : "-16.8233,-49.2439";

    const atByCep = normalized.cep
      ? await getAtByCep(normalized.cep, normalized.cidade || cityIn, runState, "AT_BY_CEP", "process:pre-here")
      : null;
    const at = atByCep || atBase;

    const baseQueryPlan = buildHereQueryVariants({
      rua: normalized.rua,
      numero: normalized.numero,
      bairro: normalized.bairro || bairroIn,
      cidade: normalized.cidade || cityIn,
      estado: normalized.estado || "GO",
      cep: normalized.cep || cepIn,
      original: addressRaw,
      normalizedLine,
    });
    const baseQueries = baseQueryPlan.queries;
    if (hidrolandiaCityDetected) {
      hidrolandiaHereAtEffective = at;
      hidrolandiaHereQueryReasonsByQuery = { ...baseQueryPlan.reasonsByQuery };
      hidrolandiaHereQueryStrategy = baseQueryPlan.strategy;
    }

    const urbanPattern = buildUrbanPatternQueries({
      original: addressRaw,
      rua: normalized.rua,
      bairro: normalized.bairro || bairroIn,
      cidade: normalized.cidade || cityIn,
      estado: normalized.estado || "GO",
      cep: normalized.cep || cepIn,
      quadra: normalized.quadra,
      lote: normalized.lote,
    });

    const urbanPatternRealQueryApplication = applyUrbanPatternToRealQueries({
      queries: baseQueries,
      urbanPattern: urbanPattern,
      city: normalized.cidade || cityIn,
    });

    const queriesForHere = urbanPatternRealQueryApplication.updatedQueries;
    urbanPatternAppliedToRealQueries = urbanPatternRealQueryApplication.appliedToRealQueries;
    urbanPatternAppliedReason = urbanPatternRealQueryApplication.appliedReason;
    urbanPatternReplacedQuery = urbanPatternRealQueryApplication.replacedQuery;
    urbanPatternRealQueryIndex = urbanPatternRealQueryApplication.realQueryIndex;

    queriesWithHint = queriesForHere;

    if (approxMemoryTextHint?.suggestedAddressLine) {
      approxHintApplied = true;
      approxHintReason = approxMemoryTextHint.reason || "MEMORY_TEXT_HINT";
      approxHintFieldsUsed = ["street_text_hint", "bairro_text_hint"];
      approxHintSource = "TEXT_HINT";

      queriesWithHint = [
        approxMemoryTextHint.suggestedAddressLine,
        ...queriesForHere.filter((q) => q !== approxMemoryTextHint?.suggestedAddressLine),
      ];
    } else if (approxShadowSearchHint?.suggestedAddressLine) {
      approxHintApplied = true;
      approxHintReason = approxShadowSearchHint.reason;
      approxHintFieldsUsed = approxShadowSearchHint.fieldsUsed;
      approxHintSource = "SHADOW_MEDIUM";
      approxMemoryUsedAsHint = true;

      queriesWithHint = Array.from(
        new Set([
          queriesForHere[0] || "",
          approxShadowSearchHint.suggestedAddressLine,
          ...queriesForHere.slice(1),
        ].filter(Boolean)),
      ).slice(0, 3);
    }
    if (hidrolandiaCityDetected) {
      hidrolandiaHereQueriesTried = [...queriesWithHint];
    }

    const want = {
      cep: normalized.cep || cepIn,
      city: normalized.cidade || cityIn,
      bairro: normalized.bairro || bairroIn,
      rua: normalized.rua,
      quadra: normalized.quadra,
      lote: normalized.lote,
    };

    const seen = new Map<string, any>();
    const EARLY_ACCEPT_SCORE = 105;
    let bestGeocodeScoreOverall = -999;
    bestGeocodeQuery = queriesWithHint[0] || "";
    let bestGeocodeItem: any = null;
    let preliminaryGeocodeConfidence: number | null = null;
    let preliminaryGeocodeHardMismatch = false;
    let preliminaryGeocodeFlags: string[] = [];
    let acceptedEarly = false;
    let geocodeItemCount = 0;
    let geocodeItemsWithCoords = 0;

    // ✅ coleta candidatos de TODAS queries e escolhe o melhor no final
    for (const qTry of queriesWithHint) {
      const g1 = await hereGeocode(qTry, at, runState, "MAIN_VARIANT", "process:geocode-main");
      let bestGeocodeScoreForQuery = -999;
      if (Array.isArray(g1.all) && g1.all.length) {
        for (const it of g1.all) {
          geocodeItemCount += 1;
          if (
            typeof it?.position?.lat === "number" &&
            typeof it?.position?.lng === "number"
          ) {
            geocodeItemsWithCoords += 1;
          }

          const key = dedupeKeyForHere(it);
          if (seen.has(key)) continue;
          seen.set(key, it);
          const baseScore = scoreHereItemSmart(it, want);
          const streetRank = applyGoianiaStreetRankingScore({
            baseScore,
            city: cityForDecision,
            inputStreet: normalized.rua,
            candidateStreet: String(it?.address?.street || ""),
          });
          const sc = streetRank.score;
          if (sc > bestGeocodeScoreForQuery) bestGeocodeScoreForQuery = sc;
          if (sc > bestGeocodeScoreOverall) {
            bestGeocodeScoreOverall = sc;
            bestGeocodeQuery = qTry;
            bestGeocodeItem = it;
          }
          scored.push({ it, from: qTry, kind: "geocode", ...streetRank });
        }
      }

      if (bestGeocodeScoreForQuery >= EARLY_ACCEPT_SCORE) {
        acceptedEarly = true;
        break;
      }
    }

    const initialGeocodeOnlyTopPoints = scored
      .filter((x) => x.kind === "geocode")
      .slice(0, 2)
      .map((x) => x.it?.position)
      .filter(
        (p): p is { lat: number; lng: number } =>
          !!p && typeof p.lat === "number" && typeof p.lng === "number",
      );

    const initialPreliminaryGeocodeSpreadMeters =
      initialGeocodeOnlyTopPoints.length >= 2 ? maxPairDistanceMeters(initialGeocodeOnlyTopPoints) : 0;

    const initialPreliminaryConfidenceDiag = bestGeocodeItem
      ? computeGeocodeConfidence({
          source: "HERE_GEOCODE",
          expected: {
            rua: normalized.rua,
            bairro: normalized.bairro || bairroIn,
            cidade: normalized.cidade || cityIn,
            cep: normalized.cep || cepIn,
            quadra: normalized.quadra,
            lote: normalized.lote,
          },
          actual: {
            rua: String(bestGeocodeItem?.address?.street || ""),
            bairro: String(
              bestGeocodeItem?.address?.district ||
                bestGeocodeItem?.address?.subdistrict ||
                "",
            ),
            cidade: String(
              bestGeocodeItem?.address?.city ||
                bestGeocodeItem?.address?.county ||
                "",
            ),
            cep: String(bestGeocodeItem?.address?.postalCode || ""),
            resultType: String(bestGeocodeItem?.resultType || ""),
          },
          hasCoords:
            typeof bestGeocodeItem?.position?.lat === "number" &&
            typeof bestGeocodeItem?.position?.lng === "number",
          hasQuadra: !!normalized.quadra,
          hasLote: !!normalized.lote,
          hereSpreadMeters: initialPreliminaryGeocodeSpreadMeters,
          memoryStrength: "NONE",
          hardSignals: initialPreliminaryGeocodeSpreadMeters > 250 ? ["HERE_UNCERTAIN"] : [],
        })
      : null;

    const shouldTryAparecidaRecovery =
      isAparecida &&
      !memoryHit &&
      !approxMemoryHit &&
      (!!bestGeocodeItem || bestGeocodeScoreOverall < 0) &&
      !!initialPreliminaryConfidenceDiag &&
      (
        initialPreliminaryConfidenceDiag.hardMismatch ||
        initialPreliminaryConfidenceDiag.flags.includes("BAIRRO_MISMATCH") ||
        initialPreliminaryConfidenceDiag.flags.includes("RUA_MISMATCH") ||
        initialPreliminaryConfidenceDiag.flags.includes("CIDADE_MISMATCH") ||
        initialPreliminaryConfidenceDiag.flags.includes("HERE_SPREAD_HIGH") ||
        initialPreliminaryGeocodeSpreadMeters > 250 ||
        bestGeocodeScoreOverall < 120
      );

    if (shouldTryAparecidaRecovery) {
      const recoveryQueries = buildAparecidaRecoveryQueries({
        rua: normalized.rua,
        bairro: normalized.bairro || bairroIn,
        cidade: normalized.cidade || cityIn,
        estado: normalized.estado || "GO",
        quadra: normalized.quadra,
        lote: normalized.lote,
      });

      if (recoveryQueries.length) {
        console.info("[APARECIDA_RECOVERY_CHECK]", {
          initialScore: bestGeocodeScoreOverall,
          initialFlags: initialPreliminaryConfidenceDiag.flags,
          queries: recoveryQueries,
        });

        for (const qTry of recoveryQueries) {
          const g1 = await hereGeocode(
            qTry,
            at,
            runState,
            "APARECIDA_RECOVERY",
            "process:geocode-aparecida-recovery",
          );
          let bestGeocodeScoreForQuery = -999;
          if (Array.isArray(g1.all) && g1.all.length) {
            for (const it of g1.all) {
              geocodeItemCount += 1;
              if (
                typeof it?.position?.lat === "number" &&
                typeof it?.position?.lng === "number"
              ) {
                geocodeItemsWithCoords += 1;
              }

              const key = dedupeKeyForHere(it);
              if (seen.has(key)) continue;
              seen.set(key, it);
              const baseScore = scoreHereItemSmart(it, want);
              const streetRank = applyGoianiaStreetRankingScore({
                baseScore,
                city: cityForDecision,
                inputStreet: normalized.rua,
                candidateStreet: String(it?.address?.street || ""),
              });
              const sc = streetRank.score;
              if (sc > bestGeocodeScoreForQuery) bestGeocodeScoreForQuery = sc;
              if (sc > bestGeocodeScoreOverall) {
                bestGeocodeScoreOverall = sc;
                bestGeocodeQuery = qTry;
                bestGeocodeItem = it;
              }
              scored.push({ it, from: qTry, kind: "geocode", ...streetRank });
            }
          }

          if (bestGeocodeScoreForQuery >= EARLY_ACCEPT_SCORE) {
            acceptedEarly = true;
            break;
          }
        }
      }
    }

    const localAparecidaCandidate = isAparecida ? lookupAparecidaFallbackLot() : null;

    if (localAparecidaCandidate) {
      localLotCandidateFound = true;
      localLotStrongMatch = !!localAparecidaCandidate.strongMatch;
      localLotQuadra = localAparecidaCandidate.quadra || "";
      localLotLote = localAparecidaCandidate.lote || "";
      localLotBairro = localAparecidaCandidate.bairro || "";
      localLotLocalAliasAccepted = !!localAparecidaCandidate.localAliasAccepted;
      localLotBairroDivergenteLocalForte = !!localAparecidaCandidate.bairroDivergenteLocalForte;
      localLotBairroMismatchLocalFirst = !!localAparecidaCandidate.bairroMismatchLocalFirst;
      localLotCanFinalizeLocalFirst = localAparecidaCandidate.canFinalizeLocalFirst !== false;

      if (!localLotCanFinalizeLocalFirst) {
        localLotBlockedByBairro = true;
        if (!aparecidaBlockedLocalFirstPair) {
          aparecidaBlockedLocalFirstPair = buildAparecidaBlockedLocalFirstPair({
            expectedBairro: normalized.bairro || bairroIn,
            localBairro: localLotBairro,
            quadra: localLotQuadra,
            lote: localLotLote,
          });
        }
        console.info("[APARECIDA_BLOCKED_LOCAL_FIRST_PAIR]", {
          sequence: row?.sequence ?? "",
          ...aparecidaBlockedLocalFirstPair,
        });
      }

      const localAddressLabel = cleanAddressForHere(
        [
          normalized.rua || "Aparecida",
          localAparecidaCandidate.quadra ? `Quadra ${localAparecidaCandidate.quadra}` : "",
          localAparecidaCandidate.lote ? `Lote ${localAparecidaCandidate.lote}` : "",
          localAparecidaCandidate.bairro || normalized.bairro || bairroIn,
          normalized.cidade || cityIn || "Aparecida de Goiânia",
          normalized.estado || "GO",
          normalizeCep(normalized.cep || cepIn),
        ]
          .filter(Boolean)
          .join(", "),
      );

      const localItem = {
        title: localAddressLabel,
        id: `aparecida-local:${localAparecidaCandidate.quadra}:${localAparecidaCandidate.lote}:${normalizeKey(localAparecidaCandidate.bairro)}`,
        resultType: "street",
        address: {
          label: localAddressLabel,
          countryCode: "BRA",
          countryName: "Brasil",
          stateCode: "GO",
          state: "Goiás",
          city: normalized.cidade || cityIn || "Aparecida de Goiânia",
          district: localAparecidaCandidate.bairro || normalized.bairro || bairroIn || "",
          street: normalized.rua || "",
          postalCode: normalizeCep(normalized.cep || cepIn),
        },
        position: {
          lat: localAparecidaCandidate.centroid.lat,
          lng: localAparecidaCandidate.centroid.lng,
        },
      };

      const localKey = dedupeKeyForHere(localItem);
      const localArc = {
        found: true,
        quadra: localAparecidaCandidate.quadra,
        lote: localAparecidaCandidate.lote,
        bairro: localAparecidaCandidate.bairro,
      };
      if (
        !aparecidaBlockedLocalFirstPair &&
        !localLotBlockedByBairro &&
        !seen.has(localKey)
      ) {
        localLotFinalArc = localArc;
        seen.set(localKey, localItem);
        const localRerank = scoreAparecidaRerankCandidate({
          baseScore: scoreHereItemSmart(localItem, want),
          item: localItem,
          arc: localArc,
          wantArc: {
            quadra: localAparecidaCandidate.quadra,
            lote: localAparecidaCandidate.lote,
            bairro: localAparecidaCandidate.bairro,
          },
          expected: {
            rua: normalized.rua,
            bairro: normalized.bairro || bairroIn,
            cidade: normalized.cidade || cityIn,
            cep: normalized.cep || cepIn,
            quadra: normalized.quadra,
            lote: normalized.lote,
          },
          hereSpreadMeters: initialPreliminaryGeocodeSpreadMeters,
        });
        const localScore = localRerank.total;
        localLotBoostApplied = true;
        localLotFinalItem = localItem;
        localLotFinalScore = localScore;
        localLotFinalArc = localArc;
        scored.push({
          it: localItem,
          score: localScore,
          from: "LOCAL_APARECIDA_LOT",
          kind: "geocode",
        });
        if (localScore > bestGeocodeScoreOverall) {
          bestGeocodeScoreOverall = localScore;
          bestGeocodeQuery = "LOCAL_APARECIDA_LOT";
          bestGeocodeItem = localItem;
        }

        if (localLotBairroMismatchLocalFirst) {
          console.info("[BAIRRO_MISMATCH_LOCALFIRST]", {
            sequence: row?.sequence ?? "",
            planilhaBairro: bairroIn || "",
            localBairro: localLotBairro,
            quadra: localLotQuadra,
            lote: localLotLote,
            matchedBy: localFirstMatchedBy,
          });
        }
      }
    }

    approxHintBecameBestGeocodeQuery =
      approxHintApplied &&
      !!bestGeocodeQuery &&
      (
        bestGeocodeQuery === approxMemoryTextHint?.suggestedAddressLine ||
        bestGeocodeQuery === approxShadowSearchHint?.suggestedAddressLine
      );

    urbanPatternBecameBestGeocodeQuery =
      urbanPatternAppliedToRealQueries &&
      !!bestGeocodeQuery &&
      bestGeocodeQuery === urbanPatternQuery;

    const cityForSpread = normalized.cidade || cityIn || "";
    const cityForSpreadKey = normalizeKey(cityForSpread).replace(/\s+/g, "");
    const isGoianiaForSpread =
      cityForSpreadKey.includes("GOIANIA") && !cityForSpreadKey.includes("APARECIDA");
    const geocodeSpreadCandidates = isGoianiaForSpread
      ? [...scored].sort((a, b) => b.score - a.score)
      : scored;

    const geocodeOnlyTopPoints = geocodeSpreadCandidates
      .filter((x) => x.kind === "geocode")
      .slice(0, 2)
      .map((x) => x.it?.position)
      .filter(
        (p): p is { lat: number; lng: number } =>
          !!p && typeof p.lat === "number" && typeof p.lng === "number",
      );

    const preliminaryGeocodeSpreadMeters =
      geocodeOnlyTopPoints.length >= 2 ? maxPairDistanceMeters(geocodeOnlyTopPoints) : 0;

    if (debugMemory) {
      urbanPatternDetected = urbanPattern.detected;
      urbanPatternType = urbanPattern.type;
      urbanPatternQuery = urbanPattern.query;

      const urbanQueryNormalized = cleanAddressForHere(urbanPattern.query || "");
      const existingQueriesNormalized = new Set(
        baseQueries.map((q) => cleanAddressForHere(q || "")),
      );

      if (urbanPattern.detected && urbanPattern.query && urbanQueryNormalized && !existingQueriesNormalized.has(urbanQueryNormalized)) {
        const urbanGeocode = await hereGeocode(
          urbanPattern.query,
          at,
          runState,
          "DEBUG_MEMORY_URBAN_PATTERN",
          "process:debug-memory",
        );
        let urbanBestScore = -999;
        let urbanBestItem: any = null;
        const urbanSeen = new Set<string>();
        const urbanScored: RankedHereEntry[] = [];

        if (Array.isArray(urbanGeocode.all) && urbanGeocode.all.length) {
          for (const it of urbanGeocode.all) {
            const key = dedupeKeyForHere(it);
            if (urbanSeen.has(key)) continue;
            urbanSeen.add(key);
            const baseScore = scoreHereItemSmart(it, want);
            const streetRank = applyGoianiaStreetRankingScore({
              baseScore,
              city: cityForDecision,
              inputStreet: normalized.rua,
              candidateStreet: String(it?.address?.street || ""),
            });
            const sc = streetRank.score;
            if (sc > urbanBestScore) {
              urbanBestScore = sc;
              urbanBestItem = it;
            }
            urbanScored.push({ it, from: urbanPattern.query, kind: "geocode", ...streetRank });
          }
        }

        const urbanTopPoints = urbanScored
          .slice(0, 2)
          .map((x) => x.it?.position)
          .filter(
            (p): p is { lat: number; lng: number } =>
              !!p && typeof p.lat === "number" && typeof p.lng === "number",
          );

        const urbanSpreadMeters =
          urbanTopPoints.length >= 2 ? maxPairDistanceMeters(urbanTopPoints) : null;

        urbanPatternImprovedRanking = urbanBestScore > bestGeocodeScoreOverall;
        urbanPatternBestCandidateKind = urbanBestItem ? "geocode" : null;
        urbanPatternSpreadReduction =
          preliminaryGeocodeSpreadMeters > 0 && urbanSpreadMeters != null
            ? preliminaryGeocodeSpreadMeters - urbanSpreadMeters
            : null;
        urbanPatternWouldReplaceWeakQuery =
          urbanPatternImprovedRanking && bestGeocodeScoreOverall < 70;
      } else {
        urbanPatternImprovedRanking = false;
        urbanPatternBestCandidateKind = null;
        urbanPatternSpreadReduction = null;
        urbanPatternWouldReplaceWeakQuery = false;
      }
    }

    if (bestGeocodeItem) {
      const preliminaryConfidenceDiag = computeGeocodeConfidence({
        source: "HERE_GEOCODE",
        expected: {
          rua: normalized.rua,
          bairro: normalized.bairro || bairroIn,
          cidade: normalized.cidade || cityIn,
          cep: normalized.cep || cepIn,
          quadra: normalized.quadra,
          lote: normalized.lote,
        },
        actual: {
          rua: String(bestGeocodeItem?.address?.street || ""),
          bairro: String(
            bestGeocodeItem?.address?.district ||
              bestGeocodeItem?.address?.subdistrict ||
              "",
          ),
          cidade: String(
            bestGeocodeItem?.address?.city ||
              bestGeocodeItem?.address?.county ||
              "",
          ),
          cep: String(bestGeocodeItem?.address?.postalCode || ""),
          resultType: String(bestGeocodeItem?.resultType || ""),
        },
        hasCoords:
          typeof bestGeocodeItem?.position?.lat === "number" &&
          typeof bestGeocodeItem?.position?.lng === "number",
        hasQuadra: !!normalized.quadra,
        hasLote: !!normalized.lote,
        hereSpreadMeters: preliminaryGeocodeSpreadMeters,
        memoryStrength: "NONE",
        hardSignals: preliminaryGeocodeSpreadMeters > 250 ? ["HERE_UNCERTAIN"] : [],
      });

      preliminaryGeocodeConfidence = preliminaryConfidenceDiag.confidence;
      preliminaryGeocodeHardMismatch = preliminaryConfidenceDiag.hardMismatch;
      preliminaryGeocodeFlags = preliminaryConfidenceDiag.flags;
    }

    if (discoverGateDebug) {
      discoverGateDebug.preliminaryGeocodeConfidence = preliminaryGeocodeConfidence;
      discoverGateDebug.preliminaryGeocodeHardMismatch = preliminaryGeocodeHardMismatch;
      discoverGateDebug.preliminaryGeocodeFlags = preliminaryGeocodeFlags;
      discoverGateDebug.acceptedEarly = acceptedEarly;
    }

    console.info("[DISCOVER_QUALITY_CHECK]", {
      geocodeItemCount,
      geocodeItemsWithCoords,
      bestGeocodeScoreOverall,
      preliminaryGeocodeConfidence,
      preliminaryGeocodeHardMismatch,
      preliminaryGeocodeFlags,
    });

    const discoverQualityDecision = shouldAttemptDiscoverFromQuality({
      geocodeItemCount,
      geocodeItemsWithCoords,
      bestGeocodeScoreOverall,
      bestGeocodeItem,
      expectedCity: normalized.cidade || cityIn,
      expectedBairro: normalized.bairro || bairroIn,
      expectedRua: normalized.rua,
      discoverQuery: bestGeocodeQuery || queriesWithHint[0] || "",
      geocodeConfidence: preliminaryGeocodeConfidence ?? undefined,
      geocodeHardMismatch: preliminaryGeocodeHardMismatch,
      geocodeFlags: preliminaryGeocodeFlags,
    });

    if (discoverGateDebug) {
      discoverGateDebug.discoverQualityAllowed = discoverQualityDecision.allowed;
      discoverGateDebug.discoverQualityReason = discoverQualityDecision.reason;
    }

    const hasConfidenceOverrideFlag =
      preliminaryGeocodeFlags.includes("HERE_SPREAD_HIGH") ||
      preliminaryGeocodeFlags.includes("HERE_UNCERTAIN");

    const confidenceOverrideAcceptedEarly =
      preliminaryGeocodeHardMismatch &&
      hasConfidenceOverrideFlag &&
      discoverQualityDecision.allowed &&
      bestGeocodeScoreOverall < 160;

    const shouldBypassAcceptedEarly =
      acceptedEarly && confidenceOverrideAcceptedEarly;

    if (discoverGateDebug) {
      discoverGateDebug.shouldBypassAcceptedEarly = shouldBypassAcceptedEarly;
      discoverGateDebug.acceptedEarlyBypassReason = shouldBypassAcceptedEarly
        ? "HARD_MISMATCH_SPREAD_WITH_SCORE_LT_160"
        : null;
    }

    console.info("[DISCOVER_QUALITY_RESULT]", {
      allowed: discoverQualityDecision.allowed,
      reason: discoverQualityDecision.reason,
      acceptedEarly,
      shouldBypassAcceptedEarly,
    });


    if (
      (!acceptedEarly || shouldBypassAcceptedEarly) &&
      discoverQualityDecision.allowed &&
      !(localLotStrongMatch && localLotFinalItem)
    ) {
      const discoverQuery = bestGeocodeQuery || queriesWithHint[0] || "";

      if (discoverQuery) {
        // 🔥 DISCOVER LAST RESORT ONLY
        console.info("[DISCOVER_BUDGET_CHECK]");
        let budgetDecision:
          | Awaited<ReturnType<typeof getDiscoverBudgetDecision>>
          | null = null;

        try {
          budgetDecision = await getDiscoverBudgetDecision();
          if (discoverGateDebug) {
            discoverGateDebug.budgetAllowed = budgetDecision.allowed;
            discoverGateDebug.budgetReason = budgetDecision.reason;
          }
          console.info("[DISCOVER_BUDGET_RESULT]", budgetDecision);
        } catch (error) {
          console.warn("[DISCOVER_BUDGET_ERROR]", error);
          if (discoverGateDebug) {
            discoverGateDebug.budgetAllowed = false;
            discoverGateDebug.budgetReason = "DISCOVER_BUDGET_ERROR";
          }
        }

        if (!budgetDecision?.allowed) {
          // 🔥 COST GUARD: Discover blocked by budget
          console.warn("[DISCOVER_BLOCKED]", {
            reason: budgetDecision?.reason || "DISCOVER_BUDGET_ERROR",
          });
        } else {
          console.info("[DISCOVER_RESERVE_ATTEMPT]");
          let reservation:
            | Awaited<ReturnType<typeof reserveDiscoverUsage>>
            | null = null;

          try {
            reservation = await reserveDiscoverUsage();
            if (discoverGateDebug) {
              discoverGateDebug.discoverReserved = reservation.allowed;
              discoverGateDebug.budgetAllowed = reservation.allowed;
              discoverGateDebug.budgetReason = reservation.reason;
            }
            console.info("[DISCOVER_RESERVED]", reservation);
          } catch (error) {
            console.warn("[DISCOVER_RESERVE_ERROR]", error);
            if (discoverGateDebug) {
              discoverGateDebug.discoverReserved = false;
              discoverGateDebug.budgetAllowed = false;
              discoverGateDebug.budgetReason = "DISCOVER_RESERVE_ERROR";
            }
          }

          if (!reservation?.allowed) {
            // 🔥 COST GUARD: Discover blocked by budget
            console.warn("[DISCOVER_BLOCKED]", {
              reason: reservation?.reason || "DISCOVER_RESERVE_ERROR",
            });
          } else {
            if (discoverGateDebug) {
              discoverGateDebug.discoverAttempted = true;
            }
            console.info("[DISCOVER_CALL]", {
              query: discoverQuery,
            });
            const d1 = await hereDiscover(
              discoverQuery,
              at,
              runState,
              discoverQualityDecision.reason,
              "process:discover-last-resort",
            );
            if (Array.isArray(d1.all) && d1.all.length) {
              for (const it of d1.all) {
                const key = dedupeKeyForHere(it);
                if (seen.has(key)) continue;
                seen.set(key, it);
                const baseScore = scoreHereItemSmart(it, want);
                const streetRank = applyGoianiaStreetRankingScore({
                  baseScore,
                  city: cityForDecision,
                  inputStreet: normalized.rua,
                  candidateStreet: String(it?.address?.street || ""),
                });
                const sc = streetRank.score;
                scored.push({ it, from: discoverQuery, kind: "discover", ...streetRank });
              }
            }
          }
        }
      }
    }

    scored.sort((a, b) => b.score - a.score);
    if (discoverGateDebug) {
      discoverGateDebug.discoverSeenInTop5 = scored
        .slice(0, 5)
        .some((x) => x.kind === "discover");
    }
    const bestScoredEntry = scored[0] ?? null;
    const partialStreetFallback = isAparecida && !localLotStrongMatch
      ? pickAparecidaPartialStreetCandidate({
          scored,
          rua: normalized.rua,
          bairro: normalized.bairro || bairroIn,
          cidade: normalized.cidade || cityIn,
          cep: normalized.cep || cepIn,
        })
      : null;

    // melhor candidato inicial (HERE puro)
    bestItem = bestScoredEntry?.it || null;
    bestHereScore = bestScoredEntry?.score ?? -999;
    finalRankedKind = bestScoredEntry?.kind ?? null;
    if (discoverGateDebug) {
      discoverGateDebug.discoverWonFinalRanking = bestScoredEntry?.kind === "discover";
    }

    const currentBestDiag = bestItem
      ? computeGeocodeConfidence({
          source: finalRankedKind === "discover" ? "HERE_DISCOVER" : "HERE_GEOCODE",
          expected: {
            rua: normalized.rua,
            bairro: normalized.bairro || bairroIn,
            cidade: normalized.cidade || cityIn,
            cep: normalized.cep || cepIn,
          },
          actual: {
            rua: String(bestItem?.address?.street || ""),
            bairro: String(bestItem?.address?.district || bestItem?.address?.subdistrict || ""),
            cidade: String(bestItem?.address?.city || bestItem?.address?.county || ""),
            cep: String(bestItem?.address?.postalCode || ""),
            resultType: String(bestItem?.resultType || ""),
          },
          hasCoords: !!bestItem?.position?.lat && !!bestItem?.position?.lng,
          hasQuadra: !!normalized.quadra,
          hasLote: !!normalized.lote,
          hereSpreadMeters: preliminaryGeocodeSpreadMeters,
          memoryStrength: "NONE",
          hardSignals: [],
        })
      : null;

    const currentBestNeedsPartialFallback =
      !!partialStreetFallback?.item &&
      (!bestItem ||
        !currentBestDiag ||
        currentBestDiag.hardMismatch ||
        currentBestDiag.flags.includes("RUA_MISMATCH") ||
        currentBestDiag.flags.includes("CIDADE_MISMATCH") ||
        currentBestDiag.flags.includes("BAIRRO_MISMATCH") ||
        !currentBestDiag.flags.includes("HAS_COORDS"));

    if (currentBestNeedsPartialFallback) {
      bestItem = partialStreetFallback!.item;
      bestHereScore = partialStreetFallback!.score;
      finalRankedKind = "geocode";
      partialStreetFallbackUsed = true;
      partialStreetFallbackReason = partialStreetFallback!.reason;
    } else if (partialStreetFallback?.item) {
      partialStreetFallbackUsed = true;
      partialStreetFallbackReason = partialStreetFallback.reason;
    }

    if (partialStreetFallbackUsed && partialStreetFallbackReason) {
      decisionReason = partialStreetFallbackReason;
    }

    // ✅ Aparecida: re-rank TOP 3 do HERE usando ArcGIS
    if (
      isAparecida &&
      scored.length &&
      !(localLotStrongMatch && localLotFinalItem) &&
      !(partialStreetFallbackUsed && !localLotUsedAsFinal)
    ) {
      const topK = 3;
      const top = scored.slice(0, topK);

      const wantArc = {
        quadra: normalized.quadra,
        lote: normalized.lote,
        bairro: normalized.bairro || bairroIn,
      };

      enriched = top.map((x) => {
          const pos = x.it?.position;
          if (!pos?.lat || !pos?.lng) {
            return { ...x, arc: null, arcScore: -999, total: x.score - 999 };
          }

          const arc = getAparecidaLotFromArcgis(pos.lat, pos.lng);
          const rerank = scoreAparecidaRerankCandidate({
            baseScore: x.score,
            item: x.it,
            arc,
            wantArc,
            expected: {
              rua: normalized.rua,
              bairro: normalized.bairro || bairroIn,
              cidade: normalized.cidade || cityIn,
              cep: normalized.cep || cepIn,
              quadra: normalized.quadra,
              lote: normalized.lote,
            },
            hereSpreadMeters: preliminaryGeocodeSpreadMeters,
          });

          return { ...x, arc, total: rerank.total };
        });

      enriched.sort((a, b) => (b.total ?? 0) - (a.total ?? 0));

      if (enriched[0]?.it) {
        bestItem = enriched[0].it;
        bestArcgisFromTop = enriched[0].arc || null;
        bestHereScore = enriched[0].total ?? enriched[0].score ?? bestHereScore;
        finalRankedKind = enriched[0].kind ?? finalRankedKind;
      }
    }

    if (
      isAparecida &&
      localLotStrongMatch &&
      localLotFinalItem &&
      !localLotBlockedByBairro
    ) {
      bestItem = localLotFinalItem;
      bestArcgisFromTop = localLotFinalArc || bestArcgisFromTop;
      bestHereScore = Math.max(bestHereScore, localLotFinalScore);
      finalRankedKind = "local";
      localLotUsedAsFinal = true;
    }

    if (isAparecida && bestItem) {
      const finalConfidenceDiag = computeGeocodeConfidence({
        source:
          finalRankedKind === "discover"
            ? "HERE_DISCOVER"
            : finalRankedKind === "local"
              ? "LOCAL_APARECIDA_LOT"
              : "HERE_GEOCODE",
        expected: {
          rua: normalized.rua,
          bairro: normalized.bairro || bairroIn,
          cidade: normalized.cidade || cityIn,
          cep: normalized.cep || cepIn,
          quadra: normalized.quadra,
          lote: normalized.lote,
        },
        actual: {
          rua: String(bestItem?.address?.street || ""),
          bairro: String(bestItem?.address?.district || bestItem?.address?.subdistrict || ""),
          cidade: String(bestItem?.address?.city || bestItem?.address?.county || ""),
          cep: String(bestItem?.address?.postalCode || ""),
          resultType: String(bestItem?.resultType || ""),
        },
        hasCoords: !!bestItem?.position?.lat && !!bestItem?.position?.lng,
        hasQuadra: !!normalized.quadra,
        hasLote: !!normalized.lote,
        hereSpreadMeters: preliminaryGeocodeSpreadMeters,
        memoryStrength: "NONE",
        hardSignals: preliminaryGeocodeHardMismatch ? ["HERE_UNCERTAIN"] : [],
      });

      const finalArcStrong = !!bestArcgisFromTop?.found;
      const finalPairTooTight = scored.slice(0, 2).length >= 2 && (bestHereScore - (scored[1]?.score ?? -999)) < 25;
      const shouldDowngradeAparecida =
        finalConfidenceDiag.hardMismatch &&
        !finalArcStrong &&
        (
          finalConfidenceDiag.flags.includes("BAIRRO_MISMATCH") ||
          finalConfidenceDiag.flags.includes("RUA_MISMATCH") ||
          finalConfidenceDiag.flags.includes("CIDADE_MISMATCH") ||
          finalConfidenceDiag.flags.includes("HERE_SPREAD_HIGH") ||
          finalPairTooTight
      );

    if (shouldDowngradeAparecida && !partialStreetFallbackUsed) {
        aparecidaLowConfidence = {
          downgrade: true,
          clearCoords: lat != null && lng != null && bestHereScore < 140,
        };
      }
    }

    // coordenada final SEMPRE do bestItem
    lat = bestItem?.position?.lat ?? null;
    lng = bestItem?.position?.lng ?? null;

    const MIN_SCORE = 90;
    if (bestHereScore < MIN_SCORE && !partialStreetFallbackUsed) {
      lat = null;
      lng = null;
      decisionReason = "LOW_SCORE";
    }

    // mede “espalhamento” dos melhores candidatos
    const topN = 2;

    const spreadSource =
      isAparecida && Array.isArray(enriched) && enriched.length ? enriched : scored;

    const pts = spreadSource
      .slice(0, topN)
      .map((x: any) => x?.it?.position)
      .filter(
        (p: any): p is { lat: number; lng: number } =>
          p && typeof p.lat === "number" && typeof p.lng === "number",
      );

    hereSpreadMeters = pts.length >= 2 ? maxPairDistanceMeters(pts) : 0;
    hereUncertain = hereSpreadMeters > 250;
  }

  if (
    !memoryHit &&
    !approxMemoryHit &&
    !localFirstBypassHere &&
    goianiaJardimCerradoRegional.applied &&
    goianiaJardimCerradoRegional.anchorOnly &&
    goianiaJardimCerradoRegional.candidate
  ) {
    const regionalCandidate = goianiaJardimCerradoRegional.candidate;
    const hereAddress = bestItem?.address || {};
    const herePosition = bestItem?.position || null;
    const hereResultType = normalizeKey(String(bestItem?.resultType || ""));
    const hereStreet = String(hereAddress?.street || "");
    const inputStreet = normalized.rua || goianiaJardimCerradoRegional.ruaJc || "";
    const hereStreetCompatibility =
      inputStreet && hereStreet ? compareGoianiaStreet(inputStreet, hereStreet) : "STREET_UNKNOWN";
    const hereStreetCompatible =
      hereStreetCompatibility === "STREET_MATCH" ||
      hereStreetCompatibility === "STREET_PARTIAL_MATCH";
    const expectedCep = normalizeCep(normalized.cep || cepIn);
    const hereCep = normalizeCep(String(hereAddress?.postalCode || ""));
    const hereCepCompatible = !!expectedCep && !!hereCep && expectedCep === hereCep;
    const hereHasHouseNumber = hereResultType === "HOUSENUMBER";
    const hereProtectedByStreetCep = hereHasHouseNumber && hereStreetCompatible && hereCepCompatible;
    const regionalStreetMismatch =
      goianiaJardimCerradoRegional.streetCompatibility === "STREET_MISMATCH";
    const hereCityKey = normalizeKey(String(hereAddress?.city || hereAddress?.county || ""));
    const hereBairroText = normalizeKey(
      [
        hereAddress?.district,
        hereAddress?.subdistrict,
        hereAddress?.label,
        bestItem?.title,
      ]
        .filter(Boolean)
        .join(" "),
    );
    const hereCityMismatch =
      !!hereCityKey &&
      (!hereCityKey.includes("GOIANIA") || hereCityKey.includes("APARECIDA") || hereCityKey.includes("TRINDADE"));
    const hereOutsideCerrado =
      !!hereBairroText &&
      !hereBairroText.includes("CERRADO") &&
      !hereBairroText.includes("JC ");
    const hereEtapaMatch =
      hereBairroText.match(/\bJARDI(?:M|NS)\s+(?:DO\s+)?CERRADO\s+0?([1-9]|10|11)\b/) ||
      hereBairroText.match(/\bCERRADO\s+0?([1-9]|10|11)\b/);
    const hereOtherEtapa =
      !!hereEtapaMatch?.[1] &&
      String(Number(hereEtapaMatch[1])) !== String(regionalCandidate.etapa);
    const distanceToRegionalM =
      herePosition?.lat != null && herePosition?.lng != null
        ? haversineMeters(
            { lat: regionalCandidate.lat, lng: regionalCandidate.lng },
            { lat: Number(herePosition.lat), lng: Number(herePosition.lng) },
          )
        : null;
    const hereWeakResult =
      !bestItem ||
      !herePosition ||
      bestHereScore < 90 ||
      hereResultType === "LOCALITY" ||
      hereResultType === "ADMINISTRATIVEAREA" ||
      hereResultType === "PLACE";
    const hereClearlyWorse =
      hereWeakResult ||
      hereCityMismatch ||
      hereOtherEtapa ||
      (hereOutsideCerrado && !hereProtectedByStreetCep) ||
      (typeof distanceToRegionalM === "number" && distanceToRegionalM > 1000 && !hereHasHouseNumber);
    const regionalBlockedByStreetMismatch =
      regionalStreetMismatch && hereStreetCompatible;
    const shouldUseRegionalAnchor =
      !hereProtectedByStreetCep &&
      !regionalBlockedByStreetMismatch &&
      hereClearlyWorse;

    if (shouldUseRegionalAnchor) {
      const localAddressLabel = cleanAddressForHere(
        [
          regionalCandidate.streetLabel || normalized.rua || "Goiânia",
          `Quadra ${regionalCandidate.quadra}`,
          regionalCandidate.bairro || normalized.bairro || bairroIn,
          normalized.cidade || cityIn || "Goiânia",
          normalized.estado || "GO",
          normalizeCep(normalized.cep || cepIn),
        ]
          .filter(Boolean)
          .join(", "),
      );

      bestItem = {
        title: localAddressLabel,
        id: `goiania-jardim-cerrado-regional:${regionalCandidate.sourceKey || `${regionalCandidate.etapa}:${regionalCandidate.quadra}`}`,
        resultType: "street",
        address: {
          label: localAddressLabel,
          countryCode: "BRA",
          countryName: "Brasil",
          stateCode: "GO",
          state: "Goiás",
          city: normalized.cidade || cityIn || "Goiânia",
          district: regionalCandidate.bairro || normalized.bairro || bairroIn || "",
          street: regionalCandidate.streetLabel || normalized.rua || "",
          postalCode: normalizeCep(normalized.cep || cepIn),
        },
        position: {
          lat: regionalCandidate.lat,
          lng: regionalCandidate.lng,
        },
      };
      bestHereScore = Math.max(bestHereScore, 970);
      finalRankedKind = "local";
      lat = regionalCandidate.lat;
      lng = regionalCandidate.lng;
      decisionReason = "GOIANIA_JARDIM_CERRADO_QUADRA_ANCHOR_WEAK_HERE";
      goianiaJardimCerradoRegionalUsedAsFinal = true;
      goianiaJardimCerradoRegionalAnchorOnly = true;
    }
  }

  const bestScore = bestHereScore;
  const parqueAtheneuResolvedLote =
    localFirstGoianiaUsedAsFinal &&
    localFirstGoianiaShadow.matchType === "atheneu_street_lot_exact"
      ? localFirstGoianiaCandidate?.lote || ""
      : "";

 // 4) Aparecida: usa seu mapa real (ArcGIS) pra quadra/lote/bairro (só se tiver lat/lng)
let quadraAuto = normalized.quadra || "";
let loteAuto = normalized.lote || parqueAtheneuResolvedLote || "";
let bairroAuto = normalized.bairro || bairroIn || "";

if (goianiaJardimCerradoRegional.applied && goianiaJardimCerradoRegional.candidate) {
  quadraAuto = goianiaJardimCerradoRegional.candidate.quadra || quadraAuto;
  if (!goianiaJardimCerradoRegional.anchorOnly && goianiaJardimCerradoRegional.candidate.lote) {
    loteAuto = goianiaJardimCerradoRegional.candidate.lote;
  }
  bairroAuto = goianiaJardimCerradoRegional.candidate.bairro || bairroAuto;
}

// ✅ usa o ArcGIS do PASSO 3 (top3) quando tiver.
// se não tiver, faz 1 chamada usando o lat/lng final.
let arcgisLot: any = null;

if (
  isAparecida &&
  lat != null &&
  lng != null &&
  !memoryHit &&
  !(partialStreetFallbackUsed && !localLotUsedAsFinal)
) {
  // bestArcgisFromTop vem do PASSO 3 (top 3 do HERE)
  arcgisLot =
    (localLotStrongMatch && localLotFinalArc) ||
    ((typeof bestArcgisFromTop !== "undefined" && bestArcgisFromTop) ? bestArcgisFromTop : null);

  // fallback: se o PASSO 3 não trouxe ArcGIS, busca 1x no ponto final
  if (!arcgisLot) {
    arcgisLot = getAparecidaLotFromArcgis(lat, lng);
  }

  if (arcgisLot?.found) {
    if (String(arcgisLot.quadra || "").trim()) quadraAuto = String(arcgisLot.quadra).trim();
    if (String(arcgisLot.lote || "").trim()) loteAuto = String(arcgisLot.lote).trim();
    if (!bairroIn && String(arcgisLot.bairro || "").trim()) bairroAuto = String(arcgisLot.bairro).trim();
  }
}

  // 5) Status final (regra do Lucas)
  let status = calcStatusLucas({
    rua: normalized.rua,
    quadra: quadraAuto,
    lote: loteAuto,
    bairro: bairroAuto,
  });

  if (
    isAparecida &&
    aparecidaLowConfidence?.downgrade &&
    !(localLotUsedAsFinal && localLotStrongMatch) &&
    !partialStreetFallbackUsed
  ) {
    status = "PARCIAL";
    if (decisionReason === "OK_CONFIDENT") decisionReason = "APARECIDA_LOW_CONFIDENCE";
    if (aparecidaLowConfidence.clearCoords) {
      lat = null;
      lng = null;
    }
  }

  if (goianiaCondoVerticalExactMemoryHit && lat != null && lng != null) {
    status = "OK";
    decisionReason = "GOIANIA_CONDO_MEMORY_EXACT_HIT";
  }

  // ✅ apt/prédio sem QD/LT só cai no HERE se não houver memória vertical segura de Goiânia
  if (
    aptLike &&
    !hasQL &&
    lat != null &&
    lng != null &&
    !goianiaCondoVerticalExactMemoryHit &&
    !hasExactTrustedMemoryCoords()
  ) {
    const hereAddress = bestItem?.address || {};
    const hereHouseNumber = extractConservativeHereHouseNumber(hereAddress, bestItem);
    const hereResultType = normalizeKey(String(bestItem?.resultType || ""));
    const hereStreet = normalizeKey(
      String(hereAddress?.street || hereAddress?.address?.street || ""),
    );
    const rawHereStreet = String(hereAddress?.street || hereAddress?.address?.street || "");
    const hereCity = normalizeKey(
      String(
        hereAddress?.city ||
          hereAddress?.county ||
          hereAddress?.address?.city ||
          hereAddress?.address?.county ||
          "",
      ),
    );
    const hereBairro = normalizeKey(
      String(
        hereAddress?.district ||
          hereAddress?.subdistrict ||
          hereAddress?.address?.district ||
          hereAddress?.address?.subdistrict ||
          "",
      ),
    );
    const hereCep = String(
      hereAddress?.postalCode ||
        hereAddress?.address?.postalCode ||
        "",
    ).replace(/\D+/g, "");
    const wantStreet = normalizeKey(String(normalized.rua || ""));
    const rawWantStreet = String(normalized.rua || "");
    const wantCity = normalizeKey(String(cityForDecision || ""));
    const wantBairro = normalizeKey(String(normalized.bairro || bairroIn || ""));
    const wantCep = String(normalized.cep || cepIn || "").replace(/\D+/g, "");
    const wantNumber = normalizeKey(String(normalized.numero || ""));
    const hereNumber = normalizeKey(String(hereHouseNumber.number || ""));
    const isGoianiaStreetDecision =
      wantCity.includes("GOIANIA") && !wantCity.includes("APARECIDA");

    const streetOk =
      !!wantStreet &&
      !!hereStreet &&
      (isGoianiaStreetDecision
        ? compareGoianiaStreet(rawWantStreet, rawHereStreet) === "STREET_MATCH"
        : hereStreet === wantStreet || hereStreet.includes(wantStreet) || wantStreet.includes(hereStreet));
    const cityOk =
      !!wantCity &&
      !!hereCity &&
      (hereCity === wantCity || hereCity.includes(wantCity) || wantCity.includes(hereCity));
    const bairroOk =
      !!wantBairro &&
      !!hereBairro &&
      (hereBairro === wantBairro || hereBairro.includes(wantBairro) || wantBairro.includes(hereBairro));
    const cepOk = !!wantCep && !!hereCep && wantCep === hereCep;
    const numberOk = !!wantNumber && !!hereNumber && wantNumber === hereNumber;
    const strictHereHouseNumberOk =
      hereResultType === "HOUSENUMBER" &&
      hereHouseNumber.confirmed &&
      !!hereNumber;

    if (
      strictHereHouseNumberOk &&
      streetOk &&
      numberOk &&
      cepOk &&
      bairroOk &&
      cityOk &&
      !hereUncertain
    ) {
      status = "OK";
      decisionReason = "OK_BUILDING_STREET_NUMBER";
    } else {
      status = "PARCIAL";
      decisionReason = !strictHereHouseNumberOk
        ? "BUILDING_NUMBER_UNCONFIRMED"
        : !numberOk
          ? "BUILDING_NUMBER_MISMATCH"
          : !cepOk
            ? "BUILDING_CEP_MISMATCH"
            : !bairroOk
              ? "BUILDING_BAIRRO_MISMATCH"
          : !streetOk
            ? "BUILDING_STREET_MISMATCH"
            : !cityOk
              ? "BUILDING_CITY_MISMATCH"
              : "BUILDING_STREET_ONLY";
    }
  }

const goianiaAtheneuStreetLotOk =
  localFirstGoianiaUsedAsFinal &&
  localFirstGoianiaShadow.matchType === "atheneu_street_lot_exact" &&
  !!normalized.rua &&
  !!loteAuto &&
  lat != null &&
  lng != null;

// ✅ Para endereços normais: se faltar algo, rebaixa para PARCIAL
if (
  !aptLike &&
  status === "OK" &&
  !goianiaAtheneuStreetLotOk &&
  (!normalized.rua || !quadraAuto || !loteAuto || lat == null || lng == null)
) {
  status = "PARCIAL";
}

// ✅ se não tem lat/lng, NÃO deixa como OK (vira PARCIAL)
// (mas para apt/prédio a gente aceita OK só se tiver coord)
if (!aptLike && status === "OK" && (lat == null || lng == null)) {
  status = "PARCIAL";
  decisionReason = "NO_COORD";
}
// ✅ conflito entre Q/L do texto vs ArcGIS => vira PARCIAL (sem status novo)
const wantQ = String(normalized.quadra || "").trim();
const wantL = String(normalized.lote || "").trim();

const conflictQL =
  (wantQ && quadraAuto && (isAparecida ? !sameQLValue(wantQ, quadraAuto) : wantQ !== quadraAuto)) ||
  (wantL && loteAuto && (isAparecida ? !sameQLValue(wantL, loteAuto) : wantL !== loteAuto));

if (conflictQL) {
  status = "PARCIAL";
  lat = null;
  lng = null;
  decisionReason = "QL_CONFLICT";
}
// ✅ se HERE está “espalhado”, não deixa virar OK automático
  if (hereUncertain && !(isAparecida && localLotUsedAsFinal && localLotStrongMatch)) {
    status = "PARCIAL";
    if (!partialStreetFallbackUsed) {
      decisionReason = "HERE_SPREAD";
    }
  }

  const strictHereHouseNumberAddressOk = isStrictHereHouseNumberAddressMatch({
    bestItem,
    normalized,
    bairroIn,
    cityForDecision,
    cepIn,
    lat,
    lng,
  });

  if (
    strictHereHouseNumberAddressOk &&
    finalRankedKind === "geocode" &&
    !memoryHit &&
    !goianiaJardimCerradoRegionalUsedAsFinal &&
    !localFirstGoianiaUsedAsFinal &&
    !localLotUsedAsFinal &&
    !conflictQL &&
    decisionReason !== "BUILDING_NUMBER_MISMATCH" &&
    decisionReason !== "BUILDING_CEP_MISMATCH" &&
    decisionReason !== "BUILDING_BAIRRO_MISMATCH" &&
    decisionReason !== "BUILDING_CITY_MISMATCH"
  ) {
    status = "OK";
    decisionReason = aptLike && !hasQL ? "OK_BUILDING_STREET_NUMBER" : "OK_HERE_STRICT_STREET_NUMBER";
  }
// 🔒 PARTE 4.5 — TRAVA FINAL DE CONFIANÇA
if (status === "OK") {
  const buildingValidatedOk = aptLike && !hasQL && decisionReason === "OK_BUILDING_STREET_NUMBER";
  const goianiaVerticalCondoOK = goianiaCondoVerticalExactMemoryHit;
  const strictHereValidatedOk = decisionReason === "OK_HERE_STRICT_STREET_NUMBER";
  const missingCore =
    !goianiaVerticalCondoOK &&
    !goianiaAtheneuStreetLotOk &&
    (!normalized.rua ||
      (!buildingValidatedOk && !strictHereValidatedOk && !quadraAuto) ||
      (!buildingValidatedOk && !strictHereValidatedOk && !loteAuto) ||
      lat == null ||
      lng == null);

  if (missingCore) {
    status = "PARCIAL";
      decisionReason = "MISSING_CORE";
    }
  }

  const exactTrustedMemoryBlockedByHardReason =
    decisionReason === "QL_CONFLICT" ||
    decisionReason === "HERE_SPREAD" ||
    decisionReason === "BUILDING_NUMBER_MISMATCH" ||
    decisionReason === "BUILDING_CEP_MISMATCH" ||
    decisionReason === "BUILDING_BAIRRO_MISMATCH" ||
    decisionReason === "BUILDING_STREET_MISMATCH" ||
    decisionReason === "BUILDING_CITY_MISMATCH";

  if (
    hasExactTrustedMemoryCoords() &&
    !conflictQL &&
    !hereUncertain &&
    !exactTrustedMemoryBlockedByHardReason
  ) {
    status = "OK";
    if (decisionReason !== "GOIANIA_CONDO_MEMORY_EXACT_HIT") {
      decisionReason = "MEMORY_HIT";
    }
  }

  const bestRankedAddress = bestItem?.address || {};
  const goianiaStreetDebugCityKey = normalizeKey(cityForDecision || "").replace(/\s+/g, "");
  const shouldExposeGoianiaStreetDebug =
    goianiaStreetDebugCityKey.includes("GOIANIA") && !goianiaStreetDebugCityKey.includes("APARECIDA");
  const goianiaHereStreetCandidate =
    String(bestRankedAddress?.street || "") ||
    String(bestItem?.title || "") ||
    String(bestRankedAddress?.label || "");
  const goianiaLocalFirstStreetCompatibility =
    shouldExposeGoianiaStreetDebug && normalized.rua && localFirstGoianiaCandidateStreet
      ? compareGoianiaStreet(normalized.rua, localFirstGoianiaCandidateStreet)
      : null;
  const goianiaHereStreetCompatibility =
    shouldExposeGoianiaStreetDebug && normalized.rua && goianiaHereStreetCandidate
      ? compareGoianiaStreet(normalized.rua, goianiaHereStreetCandidate)
      : null;
  const goianiaInputStreetNormalized =
    shouldExposeGoianiaStreetDebug && normalized.rua ? normalizeGoianiaStreetName(normalized.rua) : null;
  const goianiaLocalFirstCandidateStreetNormalized =
    shouldExposeGoianiaStreetDebug && localFirstGoianiaCandidateStreet
      ? normalizeGoianiaStreetName(localFirstGoianiaCandidateStreet)
      : null;
  const goianiaHereCandidateStreetNormalized =
    shouldExposeGoianiaStreetDebug && goianiaHereStreetCandidate
      ? normalizeGoianiaStreetName(goianiaHereStreetCandidate)
      : null;

  const geocodeConfidenceDiag = computeGeocodeConfidence({
    source: goianiaJardimCerradoRegionalUsedAsFinal
      ? "LOCAL_GOIANIA_FIRST"
      : localFirstGoianiaUsedAsFinal
      ? "LOCAL_GOIANIA_FIRST"
      : memoryHit
      ? memoryHitKind === "base"
        ? "MEMORY_BASE"
        : "MEMORY_EXACT"
      : approxMemoryHit
        ? "MEMORY_APPROX"
        : finalRankedKind === "discover"
          ? "HERE_DISCOVER"
          : finalRankedKind === "local"
            ? localFirstGoianiaUsedAsFinal
              ? "LOCAL_GOIANIA_FIRST"
              : "LOCAL_APARECIDA_LOT"
          : finalRankedKind === "geocode"
            ? "HERE_GEOCODE"
            : "NONE",
    expected: {
      rua: normalized.rua,
      bairro: normalized.bairro || bairroIn,
      cidade: normalized.cidade || cityIn,
      cep: normalized.cep || cepIn,
      quadra: normalized.quadra,
      lote: normalized.lote,
    },
    actual: {
      rua: String(bestRankedAddress?.street || ""),
      bairro: String(bestRankedAddress?.district || bestRankedAddress?.subdistrict || ""),
      cidade: String(bestRankedAddress?.city || bestRankedAddress?.county || ""),
      cep: String(bestRankedAddress?.postalCode || ""),
      resultType: String(bestItem?.resultType || ""),
    },
    hasCoords: lat != null && lng != null,
    hasQuadra: !!quadraAuto,
    hasLote: !!loteAuto,
    hereSpreadMeters,
    memoryStrength: memoryHit ? "STRONG" : approxMemoryHit ? "MEDIUM" : "NONE",
    hardSignals: [
      ...(conflictQL ? ["QL_CONFLICT"] : []),
      ...(hereUncertain ? ["HERE_UNCERTAIN"] : []),
      ...(decisionReason === "LOW_SCORE" ? ["LOW_SCORE"] : []),
    ],
  });
  if (
    hidrolandiaCityDetected &&
    hidrolandiaLocalFirstPromotionEnabled &&
    hidrolandiaLocalFirstModule &&
    !memoryHit &&
    !approxMemoryHit &&
    !hidrolandiaLocalFirstUsedAsFinal &&
    !shopeeGpsCanSkipHere
  ) {
    const currentHereSource =
      finalRankedKind === "discover"
        ? "HERE_DISCOVER"
        : finalRankedKind === "geocode"
          ? "HERE_GEOCODE"
          : null;
    if (currentHereSource) {
      hidrolandiaHereEffectiveQuery = bestGeocodeQuery || queriesWithHint[0] || null;
      hidrolandiaHereEffectiveQueryReason =
        (hidrolandiaHereEffectiveQuery && hidrolandiaHereQueryReasonsByQuery[hidrolandiaHereEffectiveQuery]) ||
        (approxHintApplied &&
        hidrolandiaHereEffectiveQuery &&
        hidrolandiaHereEffectiveQuery === approxMemoryTextHint?.suggestedAddressLine
          ? approxHintReason || "MEMORY_TEXT_HINT"
          : null) ||
        (approxHintApplied &&
        hidrolandiaHereEffectiveQuery &&
        hidrolandiaHereEffectiveQuery === approxShadowSearchHint?.suggestedAddressLine
          ? approxHintReason || "SHADOW_MEDIUM"
          : null) ||
        (urbanPatternAppliedToRealQueries &&
        hidrolandiaHereEffectiveQuery &&
        hidrolandiaHereEffectiveQuery === urbanPatternQuery
          ? urbanPatternAppliedReason || "URBAN_PATTERN_REAL_QUERY"
          : null) ||
        null;
      const resultCity = String(bestRankedAddress?.city || bestRankedAddress?.county || "");
      const cityMismatch =
        geocodeConfidenceDiag.flags.includes("CIDADE_MISMATCH") ||
        (resultCity
          ? !normalizeKey(resultCity).includes("HIDROLANDIA")
          : false);
      const streetMismatch = geocodeConfidenceDiag.flags.includes("RUA_MISMATCH");
      const hereRejectedReason =
        lat == null ||
        lng == null ||
        decisionReason === "HERE_SPREAD" ||
        decisionReason === "LOW_SCORE" ||
        decisionReason === "NO_COORD" ||
        cityMismatch ||
        streetMismatch;
      if (hereRejectedReason) {
        try {
          const fallbackDecision = await hidrolandiaLocalFirstModule.runHidrolandiaStreetFallbackAfterHere({
            city: cityForDecision || cityIn || "",
            setor: String(bairroIn || normalized.bairro || "").trim(),
            bairro: String(bairroIn || normalized.bairro || "").trim(),
            rua: normalized.rua || "",
            quadra: normalized.quadra || "",
            lote: normalized.lote || "",
            rawAddress: addressRaw,
            currentResult: {
              source: currentHereSource,
              lat,
              lng,
              matchedKey: bestGeocodeQuery || null,
              matchType: currentHereSource,
              confidence: typeof bestHereScore === "number" && Number.isFinite(bestHereScore) ? bestHereScore : null,
              status,
            },
          });
          hidrolandiaShadowAudit = {
            ...(hidrolandiaShadowAudit || {}),
            ...fallbackDecision.audit,
            promotionFlagEnabled: hidrolandiaLocalFirstPromotionEnabled,
            hereQueryDebug: {
              effectiveQuery: hidrolandiaHereEffectiveQuery,
              effectiveQueryReason: hidrolandiaHereEffectiveQueryReason,
              queriesTried: hidrolandiaHereQueriesTried,
              at: hidrolandiaHereAtEffective,
              strategy: hidrolandiaHereQueryStrategy,
              reasonsByQuery: hidrolandiaHereQueryReasonsByQuery,
            },
          };
          if (
            fallbackDecision.canApplyPartial &&
            fallbackDecision.partialCandidate &&
            Number.isFinite(Number(fallbackDecision.partialCandidate.lat)) &&
            Number.isFinite(Number(fallbackDecision.partialCandidate.lng))
          ) {
            const candidate = fallbackDecision.partialCandidate;
            const localCandidateLat = Number(candidate.lat);
            const localCandidateLng = Number(candidate.lng);
            const localAddressLabel = cleanAddressForHere(
              [
                candidate.ruaOriginal || normalized.rua || "Hidrolandia",
                candidate.setorOriginal || normalized.bairro || bairroIn,
                normalized.cidade || cityIn || "Hidrolandia",
                normalized.estado || "GO",
                normalizeCep(normalized.cep || cepIn),
              ]
                .filter(Boolean)
                .join(", "),
            );
            bestItem = {
              title: localAddressLabel,
              id: `hidrolandia-local-street-fallback:${candidate.key}`,
              resultType: "street",
              address: {
                label: localAddressLabel,
                countryCode: "BRA",
                countryName: "Brasil",
                stateCode: "GO",
                state: "Goiás",
                city: normalized.cidade || cityIn || "Hidrolandia",
                district: candidate.setorOriginal || normalized.bairro || bairroIn || "",
                street: candidate.ruaOriginal || normalized.rua || "",
                postalCode: normalizeCep(normalized.cep || cepIn),
              },
              position: {
                lat: localCandidateLat,
                lng: localCandidateLng,
              },
            };
            bestHereScore = 940;
            finalRankedKind = "local";
            lat = localCandidateLat;
            lng = localCandidateLng;
            status = "PARCIAL";
            decisionReason =
              fallbackDecision.partialDecisionReason ||
              "PARTIAL_LOCALFIRST_HIDROLANDIA_RUA_AFTER_HERE_FAILURE";
            hidrolandiaLocalFirstUsedAsFinal = true;
            hidrolandiaLocalFirstAppliedReason = "after_here_failure_setor_rua_anchor";
            hidrolandiaLocalFirstFinalSource =
              fallbackDecision.partialSource || "LOCALFIRST_HIDROLANDIA_RUA_FALLBACK";
            hidrolandiaLocalFirstFinalMatchType =
              fallbackDecision.partialMatchType || "LOCALFIRST_HIDROLANDIA_SETOR_RUA_FALLBACK";
            hidrolandiaShadowAudit = {
              ...(hidrolandiaShadowAudit || {}),
              localFirstAppliedAsFinal: true,
              localFirstAppliedReason: hidrolandiaLocalFirstAppliedReason,
              localFirstPartialLevel: fallbackDecision.partialLevel || "SETOR_RUA_AFTER_HERE",
              localFirstPartialApplied: true,
              decisionSimulation: {
                ...((hidrolandiaShadowAudit?.decisionSimulation as Record<string, unknown>) || {}),
                currentWinner: "CURRENT",
                simulatedWinner: "HIDROLANDIA_LOCALFIRST",
                wouldReplaceCurrent: true,
              },
            };
          }
        } catch (error) {
          hidrolandiaShadowAudit = {
            ...(hidrolandiaShadowAudit || {}),
            hereQueryDebug: {
              effectiveQuery: hidrolandiaHereEffectiveQuery,
              effectiveQueryReason: hidrolandiaHereEffectiveQueryReason,
              queriesTried: hidrolandiaHereQueriesTried,
              at: hidrolandiaHereAtEffective,
              strategy: hidrolandiaHereQueryStrategy,
              reasonsByQuery: hidrolandiaHereQueryReasonsByQuery,
            },
            afterHereFallbackError: error instanceof Error ? error.message : String(error),
          };
        }
      }
    }
  }
  if (hidrolandiaCityDetected && hidrolandiaShadowAudit) {
    hidrolandiaShadowAudit = {
      ...hidrolandiaShadowAudit,
      hereQueryDebug: {
        effectiveQuery: hidrolandiaHereEffectiveQuery,
        effectiveQueryReason: hidrolandiaHereEffectiveQueryReason,
        queriesTried: hidrolandiaHereQueriesTried,
        at: hidrolandiaHereAtEffective,
        strategy: hidrolandiaHereQueryStrategy,
        reasonsByQuery: hidrolandiaHereQueryReasonsByQuery,
      },
    };
  }
// ✅ SALVAR NA MEMÓRIA GLOBAL (se válido)
const aparecidaShadowActualBairro =
  arcgisLot?.found && String(arcgisLot.bairro || "").trim()
    ? String(arcgisLot.bairro || "")
    : String(bestRankedAddress?.district || bestRankedAddress?.subdistrict || "");
const aparecidaShadowSource =
  finalRankedKind ?? (memoryHit ? "memory" : approxMemoryHit ? "approx_memory" : null);
const aparecidaShadowActualRuaSource =
  finalRankedKind === "local"
    ? "input"
    : String(bestRankedAddress?.street || "").trim()
      ? "candidate"
      : "unknown";
const aparecidaShadowDebug = buildAparecidaContextShadow({
  isAparecida,
  expectedRua: normalized.rua,
  actualRua: String(bestRankedAddress?.street || ""),
  actualRuaSource: aparecidaShadowActualRuaSource,
  expectedBairro: normalized.bairro || bairroIn,
  actualBairro: aparecidaShadowActualBairro,
  expectedQuadra: normalized.quadra,
  actualQuadra: quadraAuto,
  expectedLote: normalized.lote,
  actualLote: loteAuto,
  source: aparecidaShadowSource,
  localCandidate: localLotCandidateFound
    ? {
        quadra: localLotQuadra,
        lote: localLotLote,
        bairro: localLotBairro,
        hasRua: false,
        localAliasAccepted: localLotLocalAliasAccepted,
        bairroDivergenteLocalForte: localLotBairroDivergenteLocalForte,
      }
    : null,
});

if (debugMemory && aparecidaShadowDebug) {
  console.info("[APARECIDA_CONTEXT_SHADOW]", {
    sequence: row?.sequence ?? "",
    ...aparecidaShadowDebug,
  });
}

const aparecidaLocalStreetShadow = buildAparecidaLocalStreetShadow({
  debugMemory,
  isAparecida,
  finalRankedKind,
  expectedRua: normalized.rua,
  bairro: localLotBairro,
  quadra: localLotQuadra,
  lote: localLotLote,
});

  if (
    isAparecida &&
    localLotUsedAsFinal &&
    localLotStrongMatch &&
    !localLotBlockedByBairro &&
    lat != null &&
    lng != null &&
    !!localLotQuadra &&
    !!localLotLote &&
    !!localLotBairro &&
    !conflictQL
  ) {
    const shouldDowngradeAparecidaLocalLot =
      !localLotCanFinalizeLocalFirst ||
      (
        aparecidaLocalStreetShadow?.streetStatus === "STREET_MISMATCH" &&
        !!aparecidaShadowDebug?.flags?.includes("APARECIDA_BAIRRO_MISMATCH_SHADOW") &&
        !localLotLocalAliasAccepted &&
        !localLotBairroDivergenteLocalForte
      );

    if (shouldDowngradeAparecidaLocalLot) {
      status = "PARCIAL";
      decisionReason = "APARECIDA_LOCAL_LOT_REVIEW";
    } else {
      status = "OK";
      decisionReason = "LOCAL_APARECIDA_LOT_OK";
    }
} else if (isAparecida && partialStreetFallbackUsed) {
  status = "PARCIAL";
  if (partialStreetFallbackReason) {
    decisionReason = partialStreetFallbackReason;
  }
}

if (localLotValidationBlocked) {
  status = "PARCIAL";
  lat = null;
  lng = null;
  decisionReason = "APARECIDA_LOCAL_LOT_REVIEW";
}

const aparecidaMemoryDebugFlags = [
  ...(aparecidaShadowDebug?.flags || []),
  ...(aparecidaBlockedLocalFirstPair
    ? ["APARECIDA_BLOCKED_LOCAL_FIRST_PAIR"]
    : []),
];

localFirstGoianiaCandidateLat = localFirstGoianiaCandidate?.lat ?? null;
localFirstGoianiaCandidateLng = localFirstGoianiaCandidate?.lng ?? null;
localFirstGoianiaCandidateStreet = localFirstGoianiaCandidate?.streetLabel ?? null;

localFirstGoianiaCandidateEligible = localFirstGoianiaWouldBypass;

if (localFirstGoianiaCandidateEligible && localFirstGoianiaCandidate) {
  const localCandidateLat = localFirstGoianiaCandidate.lat as number;
  const localCandidateLng = localFirstGoianiaCandidate.lng as number;
  const localCandidateDistanceM = localFirstGoianiaShadow.distanceM as number;
  const localCandidateQuadraLabel = localFirstGoianiaCandidate.quadra
    ? `Quadra ${localFirstGoianiaCandidate.quadra}`
    : "";
  const localAddressLabel = cleanAddressForHere(
    [
      localFirstGoianiaCandidate.streetLabel || normalized.rua || "Goiânia",
      localCandidateQuadraLabel,
      `Lote ${localFirstGoianiaCandidate.lote}`,
      localFirstGoianiaCandidate.bairro || normalized.bairro || bairroIn,
      normalized.cidade || cityIn || "Goiânia",
      normalized.estado || "GO",
      normalizeCep(normalized.cep || cepIn),
    ]
      .filter(Boolean)
      .join(", "),
  );

  const localItem = {
    title: localAddressLabel,
    id: `goiania-local-first:${localFirstGoianiaShadow.key}`,
    resultType: "street",
    address: {
      label: localAddressLabel,
      countryCode: "BRA",
      countryName: "Brasil",
      stateCode: "GO",
      state: "Goiás",
      city: normalized.cidade || cityIn || "Goiânia",
      district: localFirstGoianiaCandidate.bairro || normalized.bairro || bairroIn || "",
      street: localFirstGoianiaCandidate.streetLabel || normalized.rua || "",
      postalCode: normalizeCep(normalized.cep || cepIn),
    },
    position: {
      lat: localCandidateLat,
      lng: localCandidateLng,
    },
  };

  const localBaseScore = scoreHereItemSmart(localItem, {
    cep: normalized.cep || cepIn,
    city: normalized.cidade || cityIn,
    bairro: normalized.bairro || bairroIn,
    rua: normalized.rua,
    quadra: normalized.quadra,
    lote: normalized.lote,
  });
  const localStreetRank = applyGoianiaStreetRankingScore({
    baseScore: localBaseScore,
    city: cityForDecision,
    inputStreet: normalized.rua,
    candidateStreet: localFirstGoianiaCandidate.streetLabel || "",
  });
  const localEvidenceBonus =
    25 +
    (
      localFirstGoianiaShadow.matchType === "exact" ||
      localFirstGoianiaShadow.matchType === "exact_canonical" ||
      localFirstGoianiaShadow.matchType === "exact_alphanumeric_canonical" ||
      localFirstGoianiaShadow.matchType === "partition_fallback_exact" ||
      localFirstGoianiaShadow.matchType === "structural_alias_exact" ||
      localFirstGoianiaShadow.matchType === "alias_bairro_exact" ||
      localFirstGoianiaShadow.matchType === "ranking_v2_exact" ||
      localFirstGoianiaShadow.matchType === "atheneu_street_lot_exact"
        ? 10
        : 0
    ) +
    (localCandidateDistanceM <= 50 ? 10 : 0);

  localFirstGoianiaCandidateScore = localStreetRank.score + localEvidenceBonus;
  localFirstGoianiaWouldBeatFinal = localFirstGoianiaCandidateScore > bestHereScore;

  if (lat != null && lng != null) {
    localFirstGoianiaDistanceToFinalM = haversineMeters(
      { lat: localCandidateLat, lng: localCandidateLng },
      { lat, lng },
    );
  }
}

const autoSaveCurrentBehaviorWouldSave =
  !localFirstGoianiaUsedAsFinal &&
  !goianiaJardimCerradoRegionalAnchorOnly &&
  !memoryHit &&
  lat != null &&
  lng != null &&
  status === "OK";
const autoSaveAudit = auditAutoSaveMemory({
  currentBehaviorWouldSave: autoSaveCurrentBehaviorWouldSave,
  status,
  lat,
  lng,
  geocodeConfidenceLevel: geocodeConfidenceDiag.level,
  geocodeConfidenceHardMismatch: geocodeConfidenceDiag.hardMismatch,
  geocodeConfidenceFlags: geocodeConfidenceDiag.flags,
  approxOperationalRisk,
  approxMemoryStrength,
  usedApproxMemory: !!approxMemoryHit,
  approxMemoryUsedAsFinal,
  city: cityForDecision,
});

// Memória manual tem prioridade máxima: auto-save nunca pode sobrescrever um
// registro já confirmado pelo usuário.
const memoryProtectionKeys = memoryKeyPlan.candidates.map((candidate) => candidate.key);
const existingMemoryForAutoSave = autoSaveCurrentBehaviorWouldSave
  ? await prisma.addressMemory.findMany({
      where: { key: { in: memoryProtectionKeys } },
      select: { key: true, createdBy: true },
    })
  : [];
const manualMemoryProtected = existingMemoryForAutoSave.some((row) => !!row.createdBy);
const autoSaveDisabled = true;
const autoSaveDisabledReason = "MANUAL_MEMORY_ONLY_MODE";

const shouldAutoSaveAddressMemory =
  autoSaveCurrentBehaviorWouldSave &&
  autoSaveAudit.autoSaveWouldAllow &&
  !approxMemoryHit &&
  !approxMemoryUsedAsFinal &&
  geocodeConfidenceDiag.level === "HIGH" &&
  geocodeConfidenceDiag.hardMismatch !== true &&
  !manualMemoryProtected &&
  !autoSaveDisabled;

if (shouldAutoSaveAddressMemory) {
  const saveLat = lat as number;
  const saveLng = lng as number;
  try {
    await prisma.$transaction(
      memoryProtectionKeys.map((key) =>
        prisma.addressMemory.upsert({
          where: { key },
          update: {
            lat: saveLat,
            lng: saveLng,
            label: normalizedLine || addressRaw,
            updatedAt: new Date(),
          },
          create: {
            key,
            lat: saveLat,
            lng: saveLng,
            label: normalizedLine || addressRaw,
            createdBy: null,
          },
        }),
      ),
    );
    await incrementDailyMetric(METRIC_MEMORY_BATCH_SAVE_OK).catch(() => {});
  } catch (e) {
    await incrementDailyMetric(METRIC_MEMORY_BATCH_SAVE_ERROR).catch(() => {});
    console.warn("AddressMemory save failed:", e);
  }
}

  const goianiaLocalFirstDiagnostics = exposeGoianiaLocalFirstDiagnostics
    ? {
        localFirstGoianiaAttempted: localFirstGoianiaShadow.attempted,
        localFirstGoianiaFound: localFirstGoianiaShadow.found,
        localFirstGoianiaMatchType: localFirstGoianiaShadow.matchType,
        localFirstGoianiaConfidence: localFirstGoianiaShadow.confidence,
        localFirstGoianiaDistanceM: localFirstGoianiaShadow.distanceM,
        localFirstGoianiaCandidatesCount: localFirstGoianiaShadow.candidatesCount,
        localFirstGoianiaReason: localFirstGoianiaShadow.reason,
        localFirstGoianiaKey: localFirstGoianiaShadow.key,
        structuralAliasFrom: localFirstGoianiaShadow.structuralAliasFrom ?? null,
        structuralAliasTo: localFirstGoianiaShadow.structuralAliasTo ?? null,
        structuralAliasStreetCompatibility:
          localFirstGoianiaShadow.structuralAliasStreetCompatibility ?? null,
        structuralAliasCandidatesCount:
          localFirstGoianiaShadow.structuralAliasCandidatesCount ?? 0,
        aliasBairroApplied: !!localFirstGoianiaShadow.aliasBairroApplied,
        aliasBairroFrom: localFirstGoianiaShadow.aliasBairroFrom ?? null,
        aliasBairroTo: localFirstGoianiaShadow.aliasBairroTo ?? null,
        aliasBairroStreetCompatibility:
          localFirstGoianiaShadow.aliasBairroStreetCompatibility ?? null,
        aliasBairroUniqueCandidate:
          localFirstGoianiaShadow.aliasBairroUniqueCandidate ?? null,
        aliasBairroCandidatesCount:
          localFirstGoianiaShadow.aliasBairroCandidatesCount ?? 0,
        localFirstGoianiaCandidateEligible,
        localFirstGoianiaCandidateScore,
        localFirstGoianiaWouldBeatFinal,
        localFirstGoianiaDistanceToFinalM,
        localFirstGoianiaCandidateLat,
        localFirstGoianiaCandidateLng,
        localFirstGoianiaCandidateStreet,
        localFirstStreetCompatibility: localFirstGoianiaShadow.localFirstStreetCompatibility ?? null,
        localFirstStreetScoreAdjustment: localFirstGoianiaShadow.localFirstStreetScoreAdjustment ?? 0,
        localFirstScoreBeforeStreet: localFirstGoianiaShadow.localFirstScoreBeforeStreet ?? null,
        localFirstScoreAfterStreet: localFirstGoianiaShadow.localFirstScoreAfterStreet ?? null,
        localFirstStreetLabel: localFirstGoianiaShadow.localFirstStreetLabel ?? null,
        localFirstStreetAdjustedCandidatesCount: localFirstGoianiaShadow.localFirstStreetAdjustedCandidatesCount ?? 0,
        localFirstWinnerChangedByStreet: !!localFirstGoianiaShadow.localFirstWinnerChangedByStreet,
        localFirstWinnerBeforeStreetLabel: localFirstGoianiaShadow.localFirstWinnerBeforeStreetLabel ?? null,
        localFirstWinnerAfterStreetLabel: localFirstGoianiaShadow.localFirstWinnerAfterStreetLabel ?? null,
        rankingV2Attempted: !!localFirstGoianiaShadow.rankingV2Attempted,
        rankingV2CandidatesCount: localFirstGoianiaShadow.rankingV2CandidatesCount ?? 0,
        rankingV2WinnerScore: localFirstGoianiaShadow.rankingV2WinnerScore ?? null,
        rankingV2RunnerUpScore: localFirstGoianiaShadow.rankingV2RunnerUpScore ?? null,
        rankingV2ScoreGap: localFirstGoianiaShadow.rankingV2ScoreGap ?? null,
        rankingV2WinnerPartition: localFirstGoianiaShadow.rankingV2WinnerPartition ?? null,
        rankingV2WinnerStreet: localFirstGoianiaShadow.rankingV2WinnerStreet ?? null,
        rankingV2StreetCompatibility: localFirstGoianiaShadow.rankingV2StreetCompatibility ?? null,
        rankingV2Reason: localFirstGoianiaShadow.rankingV2Reason ?? null,
        rankingV2BlockedReason: localFirstGoianiaShadow.rankingV2BlockedReason ?? null,
        rankingV2PartitionScopeMode: localFirstGoianiaShadow.rankingV2PartitionScan?.mode ?? null,
        rankingV2UsedStreetAfterEmptyBairro:
          !!localFirstGoianiaShadow.rankingV2PartitionScan?.usedStreetAfterEmptyBairro,
        rankingV2StreetFallbackPartitionsCount:
          localFirstGoianiaShadow.rankingV2PartitionScan?.streetFallbackPartitionsCount ?? 0,
        rankingV2StreetFallbackPartitionKeys:
          localFirstGoianiaShadow.rankingV2PartitionScan?.streetFallbackPartitionKeys ?? [],
        parqueAtheneuStreetLotAttempted:
          localFirstGoianiaShadow.parqueAtheneuStreetLotAttempted ?? false,
        parqueAtheneuStreetLotFound:
          localFirstGoianiaShadow.parqueAtheneuStreetLotFound ?? false,
        parqueAtheneuStreetLotUsedAsFinal:
          localFirstGoianiaUsedAsFinal &&
          localFirstGoianiaShadow.matchType === "atheneu_street_lot_exact",
        parqueAtheneuStreetLotKey:
          localFirstGoianiaShadow.parqueAtheneuStreetLotKey ?? null,
        parqueAtheneuStreetLotCandidatesCount:
          localFirstGoianiaShadow.parqueAtheneuStreetLotCandidatesCount ?? 0,
        parqueAtheneuStreetLotStreetCompatibility:
          localFirstGoianiaShadow.parqueAtheneuStreetLotStreetCompatibility ?? null,
        parqueAtheneuStreetLotConfidence:
          localFirstGoianiaShadow.parqueAtheneuStreetLotConfidence ?? null,
        parqueAtheneuStreetLotBlockedReason:
          localFirstGoianiaShadow.parqueAtheneuStreetLotBlockedReason ?? null,
        parqueAtheneuStreetLotDistanceToStreetM:
          localFirstGoianiaShadow.parqueAtheneuStreetLotDistanceToStreetM ?? null,
        inferredQdLt: !!normalized.inferredQdLt,
        inferredPattern: normalized.inferredPattern ?? null,
        parserRule: normalized.parserRule ?? null,
        parserSource: normalized.parserSource ?? null,
        parserConfidence: normalized.parserConfidence ?? null,
        campoOrigem: normalized.campoOrigem ?? null,
        parserInputOriginal: normalized.parserInputOriginal ?? null,
        bairroParserCleaned: !!normalized.bairroParserCleaned,
        bairroParserExtractedQdLt: !!normalized.bairroParserExtractedQdLt,
        bairroBeforeParser: normalized.bairroBeforeParser ?? null,
        bairroAfterParser: normalized.bairroAfterParser ?? null,
        addressContextDetected: normalized.addressContextDetected ?? false,
        addressContextType: normalized.addressContextType ?? "OUTRO",
        addressContextConfidence: normalized.addressContextConfidence ?? "LOW",
        addressContextSource: normalized.addressContextSource ?? null,
        addressContextText: normalized.addressContextText ?? null,
        addressContextName: normalized.addressContextName ?? null,
        addressContextNormalizedName: normalized.addressContextNormalizedName ?? null,
        addressContextTokens: normalized.addressContextTokens ?? [],
        addressContextBlock: normalized.addressContextBlock ?? null,
        addressContextTower: normalized.addressContextTower ?? null,
        addressContextApartment: normalized.addressContextApartment ?? null,
        addressContextHouse: normalized.addressContextHouse ?? null,
        addressContextQuadra: normalized.addressContextQuadra ?? null,
        addressContextLot: normalized.addressContextLot ?? null,
        addressContextHasQdLt: normalized.addressContextHasQdLt ?? false,
        addressContextQdLtSource: normalized.addressContextQdLtSource ?? null,
        addressContextCandidate: normalized.addressContextCandidate,
        eligibleForCondominiumResolver: normalized.eligibleForCondominiumResolver,
        eligibleReason: normalized.eligibleReason,
        addressContextResolverVersion: normalized.addressContextResolverVersion ?? 1,
        goianiaLocalFirstStreetCompatibility,
        goianiaLocalFirstInputStreetNormalized: goianiaInputStreetNormalized,
        goianiaLocalFirstCandidateStreetNormalized,
        localFirstGoianiaWouldBypass,
        localFirstGoianiaBypassReason,
        localFirstGoianiaUsedAsFinal,
        goianiaJardimCerradoRegional,
        goianiaJardimCerradoRegionalApplied: goianiaJardimCerradoRegional.applied,
        goianiaJardimCerradoRegionalUsedAsFinal,
        goianiaJardimCerradoRegionalAnchorOnly,
        goianiaJardimCerradoRegionalReason: goianiaJardimCerradoRegional.reason,
      }
    : {};

  const trindadeShadowEnabled = process.env.ROTTA_TRINDADE_LOCALFIRST_SHADOW === "1";
  const trindadeLocalFirstDecisionEnabled = process.env.ROTTA_TRINDADE_LOCALFIRST_DECISION === "1";
  const trindadeLocalFirstInspectAllEnabled =
    process.env.ROTTA_TRINDADE_LOCALFIRST_INSPECT_ALL === "1";
  const trindadeLocalFirstRuntimeEnabled = trindadeShadowEnabled || trindadeLocalFirstDecisionEnabled;
  let trindadeShadowAudit: Record<string, unknown> | null = null;
  let trindadeLocalFirstUsedAsFinal = false;
  let trindadeLocalFirstAppliedReason: string | null = null;
  let trindadeLocalFirstFinalSource: string | null = null;
  let trindadeLocalFirstFinalMatchType: string | null = null;
  let trindadeLocalFirstInspectApplied = false;
  let trindadeLocalFirstInspectAppliedReason: string | null = null;
  let trindadeLocalFirstInspectOriginalBlockedReason: string | null = null;
  let trindadeLocalFirstInspectOriginalSafetyGate: Record<string, unknown> | null = null;
  const trindadeDecisionCityDetected = normalizeKey(cityForDecision || "").includes("TRINDADE");
  const trindadeDecisionHasQuadra = Boolean(normalized.quadra || quadraAuto);
  const trindadeDecisionHasLote = Boolean(normalized.lote || loteAuto);
  if (trindadeLocalFirstRuntimeEnabled && trindadeDecisionCityDetected) {
    const trindadeCurrentResultForShadow = {
      source: memoryHit
        ? "MEMORY"
        : goianiaJardimCerradoRegionalUsedAsFinal
          ? "LOCALFIRST_GOIANIA_JARDIM_CERRADO"
        : localFirstGoianiaUsedAsFinal
          ? "LOCALFIRST_GOIANIA"
          : finalRankedKind === "discover"
            ? "HERE_DISCOVER"
            : "HERE_GEOCODE",
      lat,
      lng,
      matchedKey: matchedMemoryKey || null,
      matchType: memoryHit
        ? "MEMORY"
        : goianiaJardimCerradoRegionalUsedAsFinal
          ? "LOCALFIRST_GOIANIA_JARDIM_CERRADO"
        : localFirstGoianiaUsedAsFinal
          ? "LOCALFIRST_GOIANIA"
          : finalRankedKind === "discover"
            ? "HERE_DISCOVER"
            : "HERE_GEOCODE",
      confidence: geocodeConfidenceDiag.confidence,
      status,
    };

    try {
      const trindadeShadow = await import("@/app/lib/trindade-localfirst-shadow");
      const trindadeShadowInput = trindadeShadow.normalizeTrindadeInput({
        city: cityForDecision || cityIn || "",
        bairro: String(bairroIn || "").trim() || bairroAuto || "",
        rua: normalized.rua || "",
        cdbairro: normalized.bairro || bairroIn || "",
        cdlogradouro: normalized.rua || "",
        nmlogradouro: normalized.rua || "",
        tipologradouro: "",
        quadra: normalized.quadra || quadraAuto || "",
        lote: normalized.lote || loteAuto || "",
        loteamento: "",
        cdloteamento: "",
        cdquadra: normalized.quadra || quadraAuto || "",
        cdlote: normalized.lote || loteAuto || "",
        rawAddress: addressRaw,
        cep: normalized.cep || cepIn || "",
        currentResult: trindadeCurrentResultForShadow,
      });

      if (trindadeShadow.isTrindadeCandidate(trindadeShadowInput)) {
        const shadow = await trindadeShadow.runTrindadeLocalFirstShadow(trindadeShadowInput);
        const comparison = trindadeShadow.compareTrindadeShadowWithCurrent(
          shadow,
          trindadeCurrentResultForShadow,
        );
        const trindadeLocalFirstCandidate = shadow.candidate;
        const trindadeLocalFirstBlockedReason = !trindadeLocalFirstDecisionEnabled
          ? "flag_off"
          : !shadow.cityDetected
            ? "city_not_trindade"
            : !shadow.localFirstFound
              ? "no_local_candidate"
              : shadow.safetyGate?.pass !== true
                ? "safety_gate_blocked"
                : shadow.decisionSimulation?.riskLevel !== "LOW"
                  ? "risk_not_low"
                  : shadow.promotionSimulation?.eligible !== true
                    ? "promotion_not_eligible"
                    : shadow.streetBairroResolution?.level !== "STRONG_STREET_BAIRRO"
                      ? "weak_street_bairro"
                      : (shadow.streetBairroResolution?.candidatesCount || 0) !== 1
                        ? "multiple_candidates"
                        : shadow.matchedLayer !== "lotes"
                          ? "unsafe_match_layer"
                          : shadow.comparisonResult === "DIFF_CONFLICT"
                            ? "diff_conflict"
                            : !Number.isFinite(Number(trindadeLocalFirstCandidate?.lat)) ||
                                !Number.isFinite(Number(trindadeLocalFirstCandidate?.lng))
                              ? "candidate_without_coords"
                              : "not_promoted";
        const trindadeLocalFirstCanApply =
          trindadeLocalFirstDecisionEnabled &&
          shadow.cityDetected &&
          shadow.localFirstFound &&
          shadow.safetyGate?.pass === true &&
          shadow.comparisonResult !== "DIFF_CONFLICT" &&
          shadow.promotionSimulation?.eligible === true &&
          shadow.decisionSimulation?.riskLevel === "LOW" &&
          Number.isFinite(Number(trindadeLocalFirstCandidate?.lat)) &&
          Number.isFinite(Number(trindadeLocalFirstCandidate?.lng));
        const trindadeLocalFirstInspectBlockedReason =
          !trindadeLocalFirstInspectAllEnabled
            ? "inspect_flag_off"
            : !trindadeDecisionCityDetected
              ? "city_not_trindade"
              : !shadow.localFirstFound
                ? "no_local_candidate"
                : !trindadeLocalFirstCandidate
                ? "no_candidate"
                : !Number.isFinite(Number(trindadeLocalFirstCandidate.lat)) ||
                    !Number.isFinite(Number(trindadeLocalFirstCandidate.lng))
                  ? "candidate_without_coords"
                  : shadow.matchedLayer !== "lotes" &&
                      shadow.matchedLayer !== "quadras" &&
                      shadow.matchedLayer !== "logradouros"
                        ? "unsafe_match_layer"
                        : null;
        if (trindadeLocalFirstCanApply && trindadeLocalFirstCandidate && !(shopeeGpsScope && memoryHit)) {
          lat = Number(trindadeLocalFirstCandidate.lat);
          lng = Number(trindadeLocalFirstCandidate.lng);
          trindadeLocalFirstUsedAsFinal = true;
          trindadeLocalFirstAppliedReason = "safety_gate_pass_v1";
          trindadeLocalFirstFinalSource = "LOCALFIRST_TRINDADE";
          trindadeLocalFirstFinalMatchType = "LOCALFIRST_TRINDADE";
        }
        if (
          trindadeLocalFirstInspectAllEnabled &&
          !(shopeeGpsScope && memoryHit) &&
          !trindadeLocalFirstUsedAsFinal &&
          trindadeDecisionCityDetected &&
          trindadeLocalFirstCandidate &&
          shadow.localFirstFound &&
          Number.isFinite(Number(trindadeLocalFirstCandidate.lat)) &&
          Number.isFinite(Number(trindadeLocalFirstCandidate.lng)) &&
          (shadow.matchedLayer === "lotes" ||
            shadow.matchedLayer === "quadras" ||
            shadow.matchedLayer === "logradouros")
        ) {
          lat = Number(trindadeLocalFirstCandidate.lat);
          lng = Number(trindadeLocalFirstCandidate.lng);
          trindadeLocalFirstUsedAsFinal = true;
          // Logradouro aqui é apenas para inspeção visual; nunca deve virar regra de produção.
          trindadeLocalFirstAppliedReason =
            shadow.matchedLayer === "logradouros"
              ? "trindade_localfirst_inspect_logradouro"
              : "trindade_localfirst_inspect_lote_quadra";
          trindadeLocalFirstFinalSource = "LOCALFIRST_TRINDADE";
          trindadeLocalFirstFinalMatchType = "LOCALFIRST_TRINDADE_INSPECT";
          trindadeLocalFirstInspectApplied = true;
          trindadeLocalFirstInspectAppliedReason = trindadeLocalFirstAppliedReason;
          trindadeLocalFirstInspectOriginalBlockedReason = trindadeLocalFirstBlockedReason;
          trindadeLocalFirstInspectOriginalSafetyGate = shadow.safetyGate
            ? { ...shadow.safetyGate }
            : null;
        }
        const comparisonPayload = {
          currentStatus: trindadeCurrentResultForShadow.status ?? null,
          currentSource: trindadeCurrentResultForShadow.source ?? null,
          currentLat: Number.isFinite(Number(trindadeCurrentResultForShadow.lat))
            ? Number(trindadeCurrentResultForShadow.lat)
            : null,
          currentLng: Number.isFinite(Number(trindadeCurrentResultForShadow.lng))
            ? Number(trindadeCurrentResultForShadow.lng)
            : null,
          currentMatchedKey: trindadeCurrentResultForShadow.matchedKey ?? null,
          comparisonResult: comparison.comparisonResult,
        };

        trindadeShadowAudit = {
          enabled: true,
          cityDetected: shadow.cityDetected,
          skipped: shadow.skipped,
          localFirstFound: shadow.localFirstFound,
          candidate: shadow.candidate || null,
          matchType: shadow.matchType,
          confidence: shadow.confidence,
          matchedKey: shadow.matchedKey,
          matchedLayer: shadow.matchedLayer,
          fallbackUsed: shadow.fallbackUsed,
          conflictWithHere: shadow.conflictWithHere || comparison.conflictWithHere,
          comparisonResult: comparison.comparisonResult,
          comparison: shadow.comparison || comparisonPayload,
          reason: shadow.reason || shadow.notes[0] || comparison.comparisonResult,
          flags: shadow.flags,
          notes: [...shadow.notes, ...comparison.notes],
          streetBairroResolution: shadow.streetBairroResolution || null,
          promotionSimulation: shadow.promotionSimulation || null,
          shadowConfidence: shadow.shadowConfidence || null,
          decisionSimulation: shadow.decisionSimulation || null,
          safetyGate: shadow.safetyGate || null,
          localFirstAppliedAsFinal: trindadeLocalFirstUsedAsFinal,
          localFirstAppliedReason: trindadeLocalFirstAppliedReason,
        };
      } else {
        trindadeShadowAudit = {
          enabled: true,
          cityDetected: false,
          skipped: true,
          localFirstFound: false,
          candidate: null,
          matchType: "SKIPPED",
          confidence: 0,
          matchedKey: null,
          matchedLayer: null,
          fallbackUsed: false,
          conflictWithHere: false,
          comparisonResult: "SKIPPED_NOT_TRINDADE",
          comparison: {
            currentStatus: trindadeCurrentResultForShadow.status ?? null,
            currentSource: trindadeCurrentResultForShadow.source ?? null,
            currentLat: Number.isFinite(Number(trindadeCurrentResultForShadow.lat))
              ? Number(trindadeCurrentResultForShadow.lat)
              : null,
            currentLng: Number.isFinite(Number(trindadeCurrentResultForShadow.lng))
              ? Number(trindadeCurrentResultForShadow.lng)
              : null,
            currentMatchedKey: trindadeCurrentResultForShadow.matchedKey ?? null,
            comparisonResult: "SKIPPED_NOT_TRINDADE",
          },
          reason: "shadow_skipped_not_trindade",
          flags: {
            exactKeyMatch: false,
            fallbackUsed: false,
            aliasUsed: false,
            relationshipUsed: false,
            weakRelation: false,
            conflictWithHere: false,
            manualMemorySovereign: true,
            currentResultPreserved: true,
          },
          notes: ["shadow_skipped_not_trindade"],
          streetBairroResolution: null,
          promotionSimulation: null,
          shadowConfidence: null,
          decisionSimulation: null,
          safetyGate: null,
          localFirstAppliedAsFinal: false,
          localFirstAppliedReason: null,
        };
      }
    } catch (error) {
      trindadeShadowAudit = {
        enabled: true,
        cityDetected: true,
        skipped: true,
        localFirstFound: false,
        candidate: null,
        matchType: "SKIPPED",
        confidence: 0,
        matchedKey: null,
        matchedLayer: null,
        fallbackUsed: false,
        conflictWithHere: false,
        comparisonResult: "NO_LOCAL_CANDIDATE",
        comparison: {
          currentStatus: trindadeCurrentResultForShadow.status ?? null,
          currentSource: trindadeCurrentResultForShadow.source ?? null,
          currentLat: Number.isFinite(Number(trindadeCurrentResultForShadow.lat))
            ? Number(trindadeCurrentResultForShadow.lat)
            : null,
          currentLng: Number.isFinite(Number(trindadeCurrentResultForShadow.lng))
            ? Number(trindadeCurrentResultForShadow.lng)
            : null,
          currentMatchedKey: trindadeCurrentResultForShadow.matchedKey ?? null,
          comparisonResult: "NO_LOCAL_CANDIDATE",
        },
        reason: error instanceof Error ? error.message : String(error),
        flags: {
          exactKeyMatch: false,
          fallbackUsed: false,
          aliasUsed: false,
          relationshipUsed: false,
          weakRelation: false,
          conflictWithHere: false,
          manualMemorySovereign: true,
          currentResultPreserved: true,
        },
        notes: [
          `shadow_error:${error instanceof Error ? error.message : String(error)}`,
        ],
        streetBairroResolution: null,
        promotionSimulation: null,
        shadowConfidence: null,
        decisionSimulation: null,
        safetyGate: null,
        localFirstAppliedAsFinal: false,
        localFirstAppliedReason: null,
      };
    }
  }

  let finalSource = trindadeLocalFirstUsedAsFinal
    ? trindadeLocalFirstFinalSource || "LOCALFIRST_TRINDADE"
    : hidrolandiaLocalFirstUsedAsFinal
      ? hidrolandiaLocalFirstFinalSource || "LOCALFIRST_HIDROLANDIA"
    : goianiaJardimCerradoRegionalUsedAsFinal
      ? "LOCALFIRST_GOIANIA_JARDIM_CERRADO"
    : localFirstGoianiaUsedAsFinal
      ? localFirstGoianiaShadow.matchType === "atheneu_street_lot_exact"
        ? "LOCALFIRST_GOIANIA_ATHENEU_STREET_LOT"
        : "LOCALFIRST_GOIANIA"
      : memoryHit
        ? "MEMORY"
        : finalRankedKind === "discover"
          ? "HERE_DISCOVER"
          : "HERE_GEOCODE";
  let finalMatchType = trindadeLocalFirstUsedAsFinal
    ? trindadeLocalFirstFinalMatchType || "LOCALFIRST_TRINDADE"
    : hidrolandiaLocalFirstUsedAsFinal
      ? hidrolandiaLocalFirstFinalMatchType || "LOCALFIRST_HIDROLANDIA"
    : goianiaJardimCerradoRegionalUsedAsFinal
      ? goianiaJardimCerradoRegional.matchType || "LOCALFIRST_GOIANIA_JARDIM_CERRADO"
    : localFirstGoianiaUsedAsFinal
      ? localFirstGoianiaShadow.matchType === "atheneu_street_lot_exact"
        ? "LOCAL_GOIANIA_ATHENEU_STREET_LOT"
        : "LOCALFIRST_GOIANIA"
      : memoryHit
        ? "MEMORY"
      : finalRankedKind === "discover"
          ? "HERE_DISCOVER"
          : "HERE_GEOCODE";
  let finalGeocodeConfidenceDiag = geocodeConfidenceDiag;
  const trindadeLocalFirstValidated = isSafeTrindadeLocalFirstFinal({
    audit: trindadeShadowAudit,
    finalSource,
    lat,
    lng,
  });
  const hidrolandiaLocalFirstValidated = isSafeHidrolandiaLocalFirstFinal({
    audit: hidrolandiaShadowAudit,
    finalSource,
    lat,
    lng,
  });
  const hidrolandiaLocalFirstPartialValidated = isSafeHidrolandiaLocalFirstPartial({
    audit: hidrolandiaShadowAudit,
    finalSource,
    lat,
    lng,
  });
  const hereHouseNumberGenericDistrictValidated =
    !trindadeLocalFirstValidated &&
    !hidrolandiaLocalFirstValidated &&
    !hidrolandiaLocalFirstPartialValidated &&
    finalSource === "HERE_GEOCODE" &&
    isHereHouseNumberGenericDistrictValid({
      bestItem,
      normalized,
      cityForDecision,
      cepIn,
      geocodeConfidenceFlags: geocodeConfidenceDiag.flags,
      lat,
      lng,
    });

  if (trindadeLocalFirstValidated) {
    status = "OK";
    decisionReason = "OK_LOCALFIRST_TRINDADE_RUA_BAIRRO";
    finalGeocodeConfidenceDiag = buildTrindadeLocalFirstValidatedConfidence();
  } else if (hidrolandiaLocalFirstValidated) {
    status = "OK";
    decisionReason = "OK_LOCALFIRST_HIDROLANDIA_SETOR_QUADRA_LOTE";
    finalGeocodeConfidenceDiag = buildHidrolandiaLocalFirstValidatedConfidence();
  } else if (hidrolandiaLocalFirstPartialValidated) {
    status = "PARCIAL";
    decisionReason =
      finalSource === "LOCALFIRST_HIDROLANDIA_SETOR_RUA_QUADRA"
        ? "PARCIAL_LOCALFIRST_HIDROLANDIA_SETOR_RUA_QUADRA"
        : finalSource === "LOCALFIRST_HIDROLANDIA_RUA_FALLBACK"
          ? "PARTIAL_LOCALFIRST_HIDROLANDIA_RUA_AFTER_HERE_FAILURE"
        : "PARCIAL_LOCALFIRST_HIDROLANDIA_SETOR_RUA";
    finalGeocodeConfidenceDiag = buildHidrolandiaLocalFirstPartialConfidence(finalSource);
  } else if (hereHouseNumberGenericDistrictValidated) {
    status = "OK";
    decisionReason = "OK_HERE_HOUSENUMBER_GENERIC_DISTRICT";
    finalGeocodeConfidenceDiag = buildHereHouseNumberValidatedConfidence();
  }

  let coordinatePrecision: "LOT" | "HOUSE_NUMBER" | "MEMORY" | "STREET" | "UNRESOLVED" | undefined;
  if (isAparecida) {
    const hasFinalCoords = lat != null && lng != null;
    if (memoryHit || approxMemoryHit) {
      coordinatePrecision = hasFinalCoords ? (approxMemoryHit ? "STREET" : "MEMORY") : "UNRESOLVED";
    } else if (localLotUsedAsFinal && localLotCanFinalizeLocalFirst && !conflictQL && hasFinalCoords) {
      coordinatePrecision = "LOT";
    } else {
      const expected = { rua: normalized.rua, bairro: bairroIn || normalized.bairro,
        cidade: cityForDecision, cep: normalized.cep || cepIn };
      const street = !localLotValidationBlocked ? selectAparecidaStreetCoordinate(scored, expected) : null;
      const legacyResolved = hasFinalCoords && !localLotValidationBlocked &&
        compareAparecidaStreetForValidation(normalized.rua, String(bestItem?.address?.street || "")) === "STREET_MATCH";
      if (legacyResolved) {
        // This patch preserves established approvals and coordinates. It does
        // not reinterpret an old HERE street result as new parcel evidence.
        coordinatePrecision = bestItem?.resultType === "houseNumber" ? "HOUSE_NUMBER" : "STREET";
      } else if (street && !hasFinalCoords && status !== "OK") {
        lat = street.item.position!.lat;
        lng = street.item.position!.lng;
        bestItem = street.item;
        finalRankedKind = scored.find(entry => entry.it === street.item)?.kind || "geocode";
        finalSource = finalRankedKind === "discover" ? "HERE_DISCOVER" : "HERE_GEOCODE";
        finalMatchType = "HERE_STREET_TERRITORY_VERIFIED";
        quadraAuto = normalized.quadra || "";
        loteAuto = normalized.lote || "";
        arcgisLot = null;
        status = "PARCIAL";
        decisionReason = street.reason;
        coordinatePrecision = "STREET";
        partialStreetFallbackUsed = true;
        partialStreetFallbackReason = street.reason;
        finalGeocodeConfidenceDiag = computeGeocodeConfidence({
          source: finalRankedKind === "discover" ? "HERE_DISCOVER" : "HERE_GEOCODE", expected,
          actual: { rua: bestItem.address?.street || "", bairro: bestItem.address?.district || "",
            cidade: bestItem.address?.city || "", cep: bestItem.address?.postalCode || "", resultType: "street" },
          hasCoords: true, hasQuadra: false, hasLote: false, hereSpreadMeters,
          memoryStrength: "NONE", hardSignals: [],
        });
        finalGeocodeConfidenceDiag.flags.push("APARECIDA_STREET_TERRITORY_VERIFIED", "STREET_COORDINATE_ONLY");
      } else {
        if (hasFinalCoords) decisionReason = "APARECIDA_COORDINATE_REVIEW";
        lat = null;
        lng = null;
        status = "PARCIAL";
        coordinatePrecision = "UNRESOLVED";
      }
    }
  }

  const trindadeTrustedLocalFirst = trindadeLocalFirstUsedAsFinal && !trindadeLocalFirstInspectApplied &&
    trindadeShadowAudit?.matchedLayer !== "logradouros";
  const trustedLocal = !nationalShopeeGps && (trindadeTrustedLocalFirst || trindadeLocalFirstValidated || hidrolandiaLocalFirstValidated ||
    localFirstGoianiaUsedAsFinal || (goianiaJardimCerradoRegionalUsedAsFinal && !goianiaJardimCerradoRegionalAnchorOnly) ||
    (localLotUsedAsFinal && localLotCanFinalizeLocalFirst && localLotStrongMatch && !conflictQL && status === "OK"));
  const trustedHere = lat != null && lng != null && status === "OK" &&
    (strictHereHouseNumberAddressOk || hereHouseNumberGenericDistrictValidated);
  const useValidatedMemory = !memoryHit && !trustedLocal ? validatedAutomaticMemory : null;
  const selectedSheetPoint = shopeeGpsWinner && !trustedLocal && !trustedHere && !useValidatedMemory
    ? shopeeGpsWinner : null;
  const replacedApproximateHere = !!selectedSheetPoint && lat != null && lng != null &&
    !trustedHere && !approxMemoryUsedAsFinal && !trindadeLocalFirstUsedAsFinal && !hidrolandiaLocalFirstUsedAsFinal &&
    (finalSource === "HERE_GEOCODE" || finalSource === "HERE_DISCOVER");
  if (selectedSheetPoint) {
    ({ lat, lng } = selectedSheetPoint);
    const strong = selectedSheetPoint.quality === "STREET_STRONG";
    decisionReason = strong ? "SHOPEE_GPS_STREET_VALIDATED" :
      selectedSheetPoint.quality === "STREET_NEAR" ? "SHOPEE_GPS_STREET_TERRITORY_VERIFIED" :
      selectedSheetPoint.quality === "CITY_ONLY" ? "SHOPEE_GPS_BAIRRO_UNVERIFIED_APPROXIMATE" : "SHOPEE_GPS_BAIRRO_VERIFIED";
    status = "OK";
    finalSource = "SHOPEE_GPS";
    finalMatchType = decisionReason;
    coordinatePrecision = selectedSheetPoint.distanceM == null || selectedSheetPoint.quality === "CITY_ONLY" ? undefined : "STREET";
    arcgisLot = null;
    approxMemoryUsedAsFinal = false;
    quadraAuto = normalized.quadra || "";
    loteAuto = normalized.lote || "";
    finalGeocodeConfidenceDiag = {
      confidence: strong ? 90 : selectedSheetPoint.quality === "STREET_NEAR" ? 68 : 55,
      level: strong ? "HIGH" : "MEDIUM",
      hardMismatch: false,
      flags: ["SOURCE_SHOPEE_GPS", "HAS_COORDS", selectedSheetPoint.quality],
      reasons: [strong ? "GPS, eixo da rua e bairro corroborados localmente." : "GPS da planilha com evid?ncia territorial parcial."],
    };
  } else if (useValidatedMemory) {
    ({ lat, lng } = useValidatedMemory);
    status = "OK";
    finalSource = "MEMORY_AUTOMATIC";
    finalMatchType = "MEMORY_AUTOMATIC_VALIDATED";
    decisionReason = "MEMORY_AUTOMATIC_VALIDATED";
    coordinatePrecision = "MEMORY";
    approxMemoryUsedAsFinal = false;
    finalGeocodeConfidenceDiag = {
      confidence: 90,
      level: "HIGH",
      hardMismatch: false,
      flags: ["SOURCE_MEMORY_AUTOMATIC", "HAS_COORDS", "STREET_STRONG"],
      reasons: ["Memória automática exata corroborada pela rua e pelo bairro."],
    };
  } else if (shopeeGpsScope && approxMemoryUsedAsFinal && approxMemoryHit &&
      lat === approxMemoryHit.lat && lng === approxMemoryHit.lng && !trustedLocal) {
    status = "PARCIAL";
    finalSource = "MEMORY_APPROX";
    finalMatchType = "MEMORY_APPROX";
  }

  const finalManualStatus = shopeeGpsScope && memoryHit && manualMemoryConfirmed && memoryHitKind === "exact"
    ? "CONFIRMADO" as const : null;
  if (shopeeGpsScope && memoryHit) {
    ({ lat, lng } = memoryHit);
    status = "OK";
    finalSource = "MEMORY";
    finalMatchType = "MEMORY";
    coordinatePrecision = "MEMORY";
  }
  // Preserve the legacy API codes for compatibility. Unresolved scoped rows
  // have PARCIAL plus locationResolved=false, and become eligible for recovery.
  if (shopeeGpsScope && (lat == null || lng == null)) status = "PARCIAL";
  const shouldRecoverSheetGps = useLegacySheetGps && status === "PARCIAL" && (lat == null || lng == null) && !memoryHit;
  const shopeeGpsRecovery = shouldRecoverSheetGps && hasSheetCoordinate
    ? recoverShopeeSheetGps({ ...gpsAddress, lat: row.latFromSheet, lng: row.lngFromSheet })
    : null;
  const shopeeGpsPreviousDecisionReason = shopeeGpsRecovery?.position ? decisionReason : null;
  if (shopeeGpsRecovery?.position) {
    ({ lat, lng } = shopeeGpsRecovery.position);
    status = "OK";
    finalSource = "SHOPEE_GPS";
    finalMatchType = "SHOPEE_GPS_RECOVERED_NO_COORDS";
    decisionReason = "SHOPEE_GPS_RECOVERED_NO_COORDS";
    coordinatePrecision = undefined;
    approxMemoryUsedAsFinal = false;
    arcgisLot = null;
    finalGeocodeConfidenceDiag = {
      confidence: 45,
      level: "LOW",
      hardMismatch: false,
      flags: ["SOURCE_SHOPEE_GPS", "HAS_COORDS", "SHOPEE_GPS_RECOVERED_NO_COORDS"],
      reasons: ["GPS da planilha recuperado sem conflito territorial comprovado."],
    };
  }

  if (shopeeGpsScope && (lat == null || lng == null) && automaticMemory?.exact && !memoryHit) {
    // ArcGIS/HERE can disagree with a legacy point near a parcel edge.
    // Keep an exact automatic match as approximate if there is no proven
    // conflict and neither a cadastral result nor the sheet supplied a point.
    const legacyPoint = recoverShopeeSheetGps({ ...gpsAddress, ...automaticMemory }).position;
    if (legacyPoint) {
      ({ lat, lng } = legacyPoint);
      status = "PARCIAL";
      decisionReason = "MEMORY_APPROX_EXACT_FALLBACK";
      finalSource = "MEMORY_APPROX";
      finalMatchType = "MEMORY_APPROX";
      coordinatePrecision = undefined;
      approxMemoryUsedAsFinal = true;
      arcgisLot = null;
      finalGeocodeConfidenceDiag = {
        confidence: 45, level: "LOW", hardMismatch: false,
        flags: ["SOURCE_MEMORY_APPROX", "HAS_COORDS"],
        reasons: ["Memória antiga com chave exata e sem conflito territorial comprovado."],
      };
    }
  }

  if (finalSource === "SHOPEE_GPS") {
    // Keep shadow diagnostics, but mark the previous candidates as unselected.
    // The UI also uses the Trindade flags to recognize validated cadastral rows.
    if (trindadeLocalFirstUsedAsFinal) {
      trindadeLocalFirstUsedAsFinal = false;
      trindadeLocalFirstAppliedReason = null;
      trindadeLocalFirstInspectApplied = false;
      if (trindadeShadowAudit) trindadeShadowAudit.localFirstAppliedAsFinal = false;
    }
    if (hidrolandiaLocalFirstUsedAsFinal) {
      hidrolandiaLocalFirstUsedAsFinal = false;
      hidrolandiaLocalFirstAppliedReason = null;
      if (hidrolandiaShadowAudit) hidrolandiaShadowAudit.localFirstAppliedAsFinal = false;
    }
  }

  const poiShadowUseful = poiShadow.confidence === "POI_HIGH" && poiShadow.found;
  const poiShadowDistanceToFinalM =
    poiShadowUseful &&
    typeof poiShadow.lat === "number" &&
    typeof poiShadow.lng === "number" &&
    typeof lat === "number" &&
    typeof lng === "number"
      ? haversineMeters({ lat: poiShadow.lat, lng: poiShadow.lng }, { lat, lng })
      : null;
  const poiShadowWouldHelpCurrentResult =
    poiShadowUseful &&
    (status !== "OK" ||
      lat == null ||
      lng == null ||
      (typeof poiShadowDistanceToFinalM === "number" && poiShadowDistanceToFinalM > 120) ||
      (finalSource !== "MEMORY" &&
        finalSource !== "LOCALFIRST_GOIANIA_JARDIM_CERRADO" &&
        finalSource !== "LOCALFIRST_GOIANIA" &&
        finalSource !== "LOCALFIRST_TRINDADE" &&
        finalSource !== "LOCALFIRST_HIDROLANDIA" &&
        finalSource !== "LOCALFIRST_HIDROLANDIA_SETOR_RUA_QUADRA" &&
        finalSource !== "LOCALFIRST_HIDROLANDIA_SETOR_RUA" &&
        finalSource !== "LOCALFIRST_HIDROLANDIA_RUA_FALLBACK"));

  if (poiShadow.confidence === "POI_HIGH" || poiShadow.confidence === "POI_MEDIUM") {
    console.info("[GOIANIA_POI_SHADOW]", {
      sequence: row?.sequence ?? null,
      city: cityForDecision,
      original: addressRaw,
      finalSource,
      finalMatchType,
      finalStatus: status,
      poiShadowFound: poiShadow.found,
      poiShadowConfidence: poiShadow.confidence,
      poiShadowCategory: poiShadow.category,
      poiShadowName: poiShadow.name,
      poiShadowSources: poiShadow.sources,
      poiShadowReason: poiShadow.reason,
      poiShadowScore: poiShadow.score,
      poiShadowDistanceToFinalM,
      poiShadowWouldHelpCurrentResult,
    });
  }

  const bairroFinal = String(bairroIn || "").trim() || bairroAuto;
  const result = {
    sequence: row?.sequence ?? "",
    ...sourceMetadata,
    bairro: bairroFinal,
    city: nationalShopeeGps && selectedSheetPoint && nationalMunicipality ? nationalMunicipality.cityLabel : cityForDecision,
    cep: normalized.cep || cepIn,

    // ✅ ESTE É O CAMPO QUE TEM QUE IR PRA "Destination Address" NA TABELA
    original: addressRaw,

    normalized,
    normalizedLine,

    source: finalSource,
    matchType: finalMatchType,
    localFirstTrindadeUsedAsFinal: trindadeLocalFirstUsedAsFinal,
    localFirstTrindadeAppliedReason: trindadeLocalFirstAppliedReason,
    localFirstHidrolandiaUsedAsFinal: hidrolandiaLocalFirstUsedAsFinal,
    localFirstHidrolandiaAppliedReason: hidrolandiaLocalFirstAppliedReason,
    ...(hidrolandiaCityDetected
      ? {
          hidrolandiaHereAtEffective,
          hidrolandiaHereQueriesTried,
          hidrolandiaHereEffectiveQuery,
          hidrolandiaHereEffectiveQueryReason,
          hidrolandiaHereQueryStrategy,
        }
      : {}),
    ...(trindadeLocalFirstInspectApplied
      ? {
          localFirstInspectApplied: true,
          appliedReason: trindadeLocalFirstInspectAppliedReason,
          originalBlockedReason: trindadeLocalFirstInspectOriginalBlockedReason,
          originalSafetyGate: trindadeLocalFirstInspectOriginalSafetyGate,
        }
      : {}),
    status: finalManualStatus ?? status,
    ...(shopeeGpsScope || (selectedSheetPoint && nationalShopeeGps) ? {
      ...sheetCoordinates, locationResolved: lat != null && lng != null,
      ...(selectedSheetPoint ? { shopeeGpsQuality: selectedSheetPoint.quality, shopeeGpsDistanceM: selectedSheetPoint.distanceM } : {}),
      ...(replacedApproximateHere ? { shopeeGpsReplacedApproximateHere: true } : {}),
      ...(shouldRecoverSheetGps && !hasSheetCoordinate ? { shopeeGpsRecoveryRejectedReason: "GPS_ABSENT" } : {}),
      ...(debugMemory && (shopeeGpsAssessment?.evidence || shopeeGpsRecovery?.evidence)
        ? { shopeeGpsEvidence: shopeeGpsRecovery?.evidence ?? shopeeGpsAssessment?.evidence } : {}),
    } : {}),
    ...(coordinatePrecision ? { coordinatePrecision } : {}),
    ...(shopeeGpsAssessment?.position || (selectedSheetPoint && nationalShopeeGps) ? { shopeeGpsValidation: "ACCEPTED" } : {}),
    ...(shopeeGpsAssessment?.reason ? { shopeeGpsValidationRejectedReason: shopeeGpsAssessment.reason } : {}),
    ...(shopeeGpsPreviousDecisionReason ? { shopeeGpsPreviousDecisionReason } : {}),
    ...(shopeeGpsRecovery?.reason ? { shopeeGpsRecoveryRejectedReason: shopeeGpsRecovery.reason } : {}),
    lat,
    lng,
    ...(manualMemoryConfirmed && memoryHit
      ? { manualMemoryCoordinates: { lat: memoryHit.lat, lng: memoryHit.lng } }
      : {}),
    decisionReason,
    geocodeConfidence: finalGeocodeConfidenceDiag.confidence,
    geocodeConfidenceLevel: finalGeocodeConfidenceDiag.level,
    geocodeConfidenceHardMismatch: finalGeocodeConfidenceDiag.hardMismatch,
    geocodeConfidenceFlags: finalGeocodeConfidenceDiag.flags,
    geocodeConfidenceReasons: finalGeocodeConfidenceDiag.reasons,
    goianiaHereStreetCompatibility,
    goianiaHereInputStreetNormalized: goianiaInputStreetNormalized,
    goianiaHereCandidateStreetNormalized,
    approxMemoryStrength,
    approxMemoryScore,
    approxMemoryReasons,
    approxMemoryMatchedBy,
    approxMemoryUsedAsFinal,
    approxMemoryUsedAsHint,
    approxOperationalRisk,
    approxOperationalRiskReasons,
    approxOperationalWouldStillSkipHere,
    approxOperationalSafeForAutoSave,
    approxOperationalRecommendedAction,
    approxHintApplied,
    approxHintReason,
    approxHintFieldsUsed,
    approxHintSource,
    approxHintBecameBestGeocodeQuery,
    autoSaveWouldAllow: autoSaveAudit.autoSaveWouldAllow,
    autoSaveWouldBlockReason: autoSaveAudit.autoSaveWouldBlockReason,
    autoSaveWouldBlockReasons: autoSaveAudit.autoSaveWouldBlockReasons,
    autoSaveCurrentBehaviorWouldSave: autoSaveAudit.autoSaveCurrentBehaviorWouldSave,
    autoSaveHardeningApplied: autoSaveAudit.autoSaveHardeningApplied,
    autoSaveHardeningBlockedReason: autoSaveAudit.autoSaveHardeningBlockedReason,
    autoSaveDisabled,
    autoSaveDisabledReason,
    manualMemoryProtected,
    manualMemoryProtectionReason: manualMemoryProtected ? "MANUAL_MEMORY_PROTECTED" : null,
    localLotCandidateFound,
    localLotStrongMatch,
    localLotQuadra,
    localLotLote,
    localLotBairro,
    localLotBoostApplied,
    localLotUsedAsFinal,
    localLotBlockedByBairro,
    ...goianiaLocalFirstDiagnostics,
    poiShadowFound: poiShadow.found,
    poiShadowConfidence: poiShadow.confidence,
    poiShadowCategory: poiShadow.category,
    poiShadowName: poiShadow.name,
    poiShadowLat: poiShadow.confidence === "POI_HIGH" ? poiShadow.lat : null,
    poiShadowLng: poiShadow.confidence === "POI_HIGH" ? poiShadow.lng : null,
    poiShadowSources: poiShadow.sources,
    poiShadowReason: poiShadow.reason,
    poiShadowWouldHelpCurrentResult,
    bairroParserCleaned: !!normalized.bairroParserCleaned,
    bairroParserExtractedQdLt: !!normalized.bairroParserExtractedQdLt,
    bairroBeforeParser: normalized.bairroBeforeParser ?? null,
    bairroAfterParser: normalized.bairroAfterParser ?? null,
    urbanPatternDetected,
    urbanPatternType,
    urbanPatternQuery,
    urbanPatternImprovedRanking,
    urbanPatternBestCandidateKind,
    urbanPatternSpreadReduction,
    urbanPatternWouldReplaceWeakQuery,
    urbanPatternAppliedToRealQueries,
    urbanPatternAppliedReason,
    urbanPatternReplacedQuery,
    urbanPatternRealQueryIndex,
    urbanPatternBecameBestGeocodeQuery,
    ...(discoverGateDebug ? { discoverGateDebug } : {}),
    ...(trindadeShadowAudit ? { trindadeShadow: trindadeShadowAudit } : {}),
    ...(hidrolandiaShadowAudit ? { hidrolandiaShadow: hidrolandiaShadowAudit } : {}),

    model: g.model,
    usedGemini: g.usedGemini,

    notesAuto,
    quadraAuto,
    loteAuto,

    // debug
    raw: g.raw,
    hereBest: scored[0]?.it || null,
    arcgisLotUsed: arcgisLot || null,
   hereRankTop5: scored.slice(0, 5).map((x: any) => ({
      score: x.score,
      streetCompatibility: x.streetCompatibility ?? null,
      streetScoreAdjustment: x.streetScoreAdjustment ?? 0,
      finalScoreBeforeStreet: x.finalScoreBeforeStreet ?? x.score,
      finalScoreAfterStreet: x.finalScoreAfterStreet ?? x.score,
      label: x.it?.address?.label || x.it?.title || "",
      resultType: x.it?.resultType || "",
      from: x.from,
      kind: x.kind,
      pos: x.it?.position || null,
    })),
  };

  if (
    runState &&
    (poiShadow.confidence === "POI_HIGH" || poiShadow.confidence === "POI_MEDIUM") &&
    poiShadow.name &&
    poiShadow.category
  ) {
    runState.goianiaPoiShadowAudits.push({
      id: `gyn_poi_shadow_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
      occurredAt: new Date(),
      jobId: runState.jobId || null,
      userId: runState.userId,
      userEmail: runState.userEmail,
      spreadsheetName: runState.spreadsheetName,
      stopSequence: row?.sequence != null ? String(row.sequence) : null,
      originalAddress: addressRaw,
      normalizedAddress: normalizedLine || null,
      bairro: bairroFinal || null,
      poiId: poiShadow.poiId,
      poiName: poiShadow.name,
      poiCategory: poiShadow.category,
      poiConfidence: poiShadow.confidence === "POI_HIGH" ? "HIGH" : "MEDIUM",
      poiLat: poiShadow.lat,
      poiLng: poiShadow.lng,
      poiSources: poiShadow.sources,
      poiReason: poiShadow.reason,
      finalSource,
      finalMatchType,
      finalStatus: status,
      finalLat: typeof lat === "number" ? lat : null,
      finalLng: typeof lng === "number" ? lng : null,
      poiShadowWouldHelpCurrentResult,
      metadata: {
        poiShadowScore: poiShadow.score,
        poiShadowMatchedTokens: poiShadow.matchedTokens,
        poiShadowDistanceToFinalM,
        currentDecisionReason: decisionReason,
        geocodeConfidenceLevel: finalGeocodeConfidenceDiag.level,
        geocodeConfidenceFlags: finalGeocodeConfidenceDiag.flags,
      },
    });
  }

  if (debugMemory) {
    (result as any).memoryDebug = {
      memoryKey,
      memoryBaseKey,
      memoryHit: !!memoryHit,
      memoryHitKind,
      matchedKey: matchedMemoryKey,
      hereSkippedBecauseMemory: !!memoryHit,
      decisionReason,
      usedApproxMemory: !!approxMemoryHit,
      geocodeConfidence: finalGeocodeConfidenceDiag.confidence,
      geocodeConfidenceLevel: finalGeocodeConfidenceDiag.level,
      geocodeConfidenceHardMismatch: finalGeocodeConfidenceDiag.hardMismatch,
      geocodeConfidenceFlags: finalGeocodeConfidenceDiag.flags,
      goianiaHereStreetCompatibility,
      goianiaHereInputStreetNormalized: goianiaInputStreetNormalized,
      goianiaHereCandidateStreetNormalized,
      aparecidaShadowFlags: aparecidaMemoryDebugFlags,
      aparecidaShadowDebug,
      aparecidaLocalStreetShadow,
      aparecidaBlockedLocalFirstPair,
      approxMemoryStrength,
      approxMemoryScore,
      approxMemoryReasons,
      approxMemoryUsedAsFinal,
      approxMemoryUsedAsHint,
      approxOperationalRisk,
      approxOperationalRiskReasons,
      approxOperationalWouldStillSkipHere,
      approxOperationalSafeForAutoSave,
      approxOperationalRecommendedAction,
      approxHintApplied,
      approxHintReason,
      approxHintFieldsUsed,
      approxHintSource,
      approxHintBecameBestGeocodeQuery,
      autoSaveWouldAllow: autoSaveAudit.autoSaveWouldAllow,
      autoSaveWouldBlockReason: autoSaveAudit.autoSaveWouldBlockReason,
      autoSaveWouldBlockReasons: autoSaveAudit.autoSaveWouldBlockReasons,
      autoSaveCurrentBehaviorWouldSave: autoSaveAudit.autoSaveCurrentBehaviorWouldSave,
      autoSaveHardeningApplied: autoSaveAudit.autoSaveHardeningApplied,
      autoSaveHardeningBlockedReason: autoSaveAudit.autoSaveHardeningBlockedReason,
      autoSaveDisabled,
      autoSaveDisabledReason,
      manualMemoryProtected,
      manualMemoryProtectionReason: manualMemoryProtected ? "MANUAL_MEMORY_PROTECTED" : null,
      localLotCandidateFound,
      localLotStrongMatch,
      localLotQuadra,
      localLotLote,
      localLotBairro,
      localLotBoostApplied,
      localLotUsedAsFinal,
      ...goianiaLocalFirstDiagnostics,
      urbanPatternDetected,
      urbanPatternType,
      urbanPatternQuery,
      urbanPatternImprovedRanking,
      urbanPatternBestCandidateKind,
      urbanPatternSpreadReduction,
      urbanPatternWouldReplaceWeakQuery,
      urbanPatternAppliedToRealQueries,
      urbanPatternAppliedReason,
      urbanPatternReplacedQuery,
      urbanPatternRealQueryIndex,
      urbanPatternBecameBestGeocodeQuery,
    } satisfies MemoryDebugRow;
  }

  return result;
}

// ===== HANDLER (BATCH) =====
export async function POST(req: Request) {
  let jobId = "";

  try {
    const session = await getServerSession(authOptions);
    const userId = (session?.user as any)?.id as string | undefined;
    const role = (((session?.user as any)?.role as string | undefined) ?? "USER") as
      | "ADMIN"
      | "USER";

    if (!userId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const currentUser = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        role: true,
        email: true,
        accessBlockedAt: true,
        accessBlockReason: true,
      },
    });

    if (!currentUser) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (currentUser.role !== "ADMIN" && currentUser.accessBlockedAt) {
      return NextResponse.json(
        {
          error: currentUser.accessBlockReason ?? "Seu acesso está bloqueado.",
          code: "ACCESS_BLOCKED",
        },
        { status: 403 }
      );
    }

    const body = await req.json().catch(() => ({} as any));

    const rowsIn: InputRow[] = Array.isArray(body?.rows) ? body.rows : [];
    const debugMemoryFromEnv = process.env.ROTTA_DEBUG_MEMORY === "1";
    const debugMemory = body?.debugMemory === true || debugMemoryFromEnv;
    if (debugMemoryFromEnv) {
      console.info("[ROTTA_DEBUG_MEMORY] debugMemory enabled by ROTTA_DEBUG_MEMORY=1");
    }
    if (!rowsIn.length) {
      return NextResponse.json({ error: "Envie { rows: [...] }" }, { status: 400 });
    }

    if (rowsIn.length > MAX_ROUTE_STOPS) {
      return NextResponse.json(
        { error: "A planilha excede o limite máximo de 200 paradas." },
        { status: 400 }
      );
    }

    jobId = String(body?.jobId || "").trim();
    let spreadsheetName: string | null = null;
    let nationalOwner: { jobId: string; userId: string } | null = null;
    const nationalRead = isNationalMemoryReadEnabled();
    const nationalWrite = isNationalMemoryWriteEnabled();

    if (!jobId && role === "USER") {
      return NextResponse.json(
        { error: "jobId é obrigatório para este usuário." },
        { status: 400 }
      );
    }

    if (jobId) {
      const job = await prisma.importJob.findUnique({
        where: { id: jobId },
        select: { id: true, userId: true, status: true, originalName: true, storedName: true },
      });

      if (!job) {
        return NextResponse.json({ error: "ImportJob não encontrado." }, { status: 404 });
      }

      if (role === "USER" && job.userId !== userId) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }

      if (job.status === "PROCESSING") {
        return NextResponse.json(
          { error: "Este processamento já está em andamento." },
          { status: 409 }
        );
      }

      if (job.status === "DONE") {
        return NextResponse.json(
          { error: "Este processamento já foi concluído." },
          { status: 409 }
        );
      }
      spreadsheetName = job.originalName || job.storedName || null;
      if ((nationalRead || nationalWrite) && job.userId === userId) nationalOwner = { jobId, userId };

      await consumeRouteAllowance({
        userId,
        jobId: job.id,
        role,
      });

      const started = await prisma.importJob.updateMany({
        where: {
          id: job.id,
          status: { in: ["PENDING", "FAILED"] },
        },
        data: {
          status: "PROCESSING",
          startedAt: new Date(),
          finishedAt: null,
          totalStops: rowsIn.length,
          processedStops: 0,
          errorMessage: null,
          errorStack: null,
        },
      });

      if (!started.count) {
        const currentJob = await prisma.importJob.findUnique({
          where: { id: job.id },
          select: { status: true },
        });

        if (currentJob?.status === "PROCESSING") {
          return NextResponse.json(
            { error: "Este processamento já está em andamento." },
            { status: 409 }
          );
        }

        if (currentJob?.status === "DONE") {
          return NextResponse.json(
            { error: "Este processamento já foi concluído." },
            { status: 409 }
          );
        }

        return NextResponse.json(
          { error: "Este processamento não pode ser iniciado agora." },
          { status: 409 }
        );
      }
    }

    // ✅ Se não vier jobId, avisa no console (isso explica admin não atualizar)
    if (!jobId) {
      console.warn("⚠️ /api/process chamado SEM jobId — progresso não será salvo no banco.");
    }

    const baseOrigin = new URL(req.url).origin;

    logMemoryDiagnostics("process:before-runstate", {
      route: "/api/process",
      jobId: jobId || null,
      rows: rowsIn.length,
      processed: 0,
      cacheSnapshot: getProcessCacheSnapshot(),
    });

    const runState: ProcessRunState = {
      jobId,
      geminiNormalizeCache: new Map(),
      userId,
      userEmail: currentUser.email || null,
      spreadsheetName,
      goianiaPoiShadowAudits: [],
      hereJobCache: new Map(),
      hereJobMetrics: createHereJobMetrics(),
    };

    logMemoryDiagnostics("process:job:start", {
      route: "/api/process",
      jobId: jobId || null,
      rows: rowsIn.length,
      processed: 0,
      cacheSnapshot: getProcessCacheSnapshot(runState),
    });

    const nationalConfirmation = nationalOwner ? await import("@/app/lib/national-memory-confirmation") : null;
    const nationalCandidates = nationalConfirmation && nationalOwner
      ? rowsIn.map((row, i) => nationalConfirmation.verifiedNationalMemoryImport(row, nationalOwner, i))
      : [];
    const nationalMatches = nationalRead && nationalConfirmation && nationalCandidates.some(Boolean) ? await (async () => {
      const { readPreparedNationalMemoryBatch, readPilotNationalManualRecords } = await import("@/app/lib/national-memory-pilot");
      const batch = await readPreparedNationalMemoryBatch(
        nationalCandidates.map((candidate) => candidate ?? { status: "ineligible", reason: "unverified_import" }),
        async (keys) => {
          const records = await readPilotNationalManualRecords(prisma.addressMemory, keys);
          if (process.env.NODE_ENV !== "production" || !records.length) return records;
          const checkTerritory = await nationalConfirmation.getNationalMemoryTerritoryCheck();
          return records.filter((record) => checkTerritory(record.key, record));
        },
      );
      return batch.rows;
    })() : [];

    const concurrency = 5;
    const results: any[] = new Array(rowsIn.length);
    let index = 0;
    let completedCount = 0;
    let lastPersistedCount = 0;

    async function worker() {
      while (index < rowsIn.length) {
        const i = index++;
        try {
          const row = rowsIn[i];
          const nationalMatch = nationalMatches[i];
          if (nationalMatch?.status === "manual_match") {
            const original = String(row.original).trim();
            const { quadra, lote } = extractByRegex(original);
            results[i] = {
              sequence: row.sequence ?? "",
              ...(row.sourceType ? { sourceType: String(row.sourceType) } : {}),
              ...(row.cliente ? { cliente: String(row.cliente) } : {}),
              original,
              bairro: row.bairro ?? "",
              city: row.city ?? "",
              cep: normalizeCep(String(row.cep || "")),
              normalized: null,
              normalizedLine: original,
              quadraAuto: quadra,
              loteAuto: lote,
              notesAuto: "",
              model: "",
              usedGemini: false,
              source: nationalMatch.source,
              matchType: nationalMatch.source,
              decisionReason: "MEMORY_NATIONAL_MANUAL_EXACT",
              coordinatePrecision: "MEMORY",
              locationResolved: true,
              status: "CONFIRMADO",
              ...nationalMatch.coordinates,
            };
          } else {
            results[i] = await processOne(row, baseOrigin, debugMemory, runState);
          }
        } catch (e: any) {
          results[i] = {
            sequence: rowsIn[i]?.sequence ?? "",
            ...(rowsIn[i]?.sourceType ? { sourceType: String(rowsIn[i].sourceType) } : {}),
            ...(rowsIn[i]?.cliente ? { cliente: String(rowsIn[i].cliente) } : {}),
            bairro: rowsIn[i]?.bairro ?? "",
            city: rowsIn[i]?.city ?? "",
            cep: rowsIn[i]?.cep ?? "",
            original: String(rowsIn[i]?.original || ""),
            normalized: null,
            normalizedLine: "",
            status: "FAILED",
            lat: null,
            lng: null,
            model: "",
            usedGemini: false,
            notesAuto: "",
            quadraAuto: "",
            loteAuto: "",
            error: e?.message || "Erro ao processar linha",
          };
        } finally {
          const candidate = nationalCandidates[i];
          if (nationalOwner && nationalConfirmation && candidate) {
            const reference = nationalConfirmation.issueNationalMemoryConfirmation(nationalOwner, i, candidate, results[i]);
            if (reference) results[i].nationalMemoryConfirmation = reference;
          }

          completedCount += 1;

          if (completedCount % 20 === 0 || completedCount === rowsIn.length) {
            logMemoryDiagnostics("process:rows:progress", {
              route: "/api/process",
              jobId: jobId || null,
              rows: rowsIn.length,
              processed: completedCount,
              cacheSnapshot: getProcessCacheSnapshot(runState),
            });
          }

          if (jobId) {
            const shouldFlushProgress =
              completedCount - lastPersistedCount >= PROGRESS_BATCH_SIZE ||
              completedCount === rowsIn.length;

            if (shouldFlushProgress) {
              const nextProcessedStops = completedCount;
              lastPersistedCount = nextProcessedStops;

              await prisma.importJob.update({
                where: { id: jobId },
                data: {
                  processedStops: nextProcessedStops,
                  status: "PROCESSING",
                },
              });
            }
          }
        }
      }
    }

    logMemoryDiagnostics("process:before-workers", {
      route: "/api/process",
      jobId: jobId || null,
      rows: rowsIn.length,
      processed: completedCount,
      cacheSnapshot: getProcessCacheSnapshot(runState),
    });
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    await saveGoianiaPoiShadowAudits(runState.goianiaPoiShadowAudits);
    if (runState.goianiaPoiShadowAudits.length) {
      console.info("[GOIANIA_POI_SHADOW_AUDIT_SAVED]", {
        jobId: jobId || null,
        count: runState.goianiaPoiShadowAudits.length,
      });
    }
    logMemoryDiagnostics("process:after-workers", {
      route: "/api/process",
      jobId: jobId || null,
      rows: rowsIn.length,
      processed: completedCount,
      cacheSnapshot: getProcessCacheSnapshot(runState),
    });

    let importedStopGroups = buildAutoStopGroups(results);
    if (nationalMatches.some((match) => match.status === "manual_match")) {
      const nationalStopGroups = new Map<string, number[]>();
      for (const [i, match] of nationalMatches.entries()) {
        const candidate = nationalCandidates[i];
        if (!candidate || match.status !== "manual_match") continue;
        const indexes = nationalStopGroups.get(candidate.key) ?? [];
        indexes.push(i);
        nationalStopGroups.set(candidate.key, indexes);
      }
      // A national hit cannot become the representative of another address
      // that happens to display identical text in the legacy grouping.
      importedStopGroups = importedStopGroups
        .map((group) => ({ ...group, idxs: group.idxs.filter((i) => nationalMatches[i]?.status !== "manual_match") }))
        .filter(({ idxs }) => idxs.length > 1);
      for (const [key, idxs] of nationalStopGroups) {
        if (idxs.length > 1) importedStopGroups.push({ key, idxs });
      }
    }
    const workspace = { autoGrouped: true, importedStopGroups };
    let resultPath: string | null = null;

    // ✅ no final, marca DONE e salva resultado completo
    if (jobId) {
      logMemoryDiagnostics("process:before-save-result", {
        route: "/api/process",
        jobId,
        rows: results.length,
        processed: completedCount,
        cacheSnapshot: getProcessCacheSnapshot(runState),
      });
      resultPath = await saveJobResult(jobId, results);
      logMemoryDiagnostics("process:after-save-result", {
        route: "/api/process",
        jobId,
        rows: results.length,
        processed: completedCount,
        resultPath,
        cacheSnapshot: getProcessCacheSnapshot(runState),
      });
      await prisma.importJob.update({
        where: { id: jobId },
        data: {
          status: "DONE",
          finishedAt: new Date(),
          processedStops: rowsIn.length,

          // 🔥 SALVA O RESULTADO FINAL NO BANCO
          resultPath,
          resultJson: results as Prisma.InputJsonValue,
          workspaceJson: workspace,
          resultSavedAt: new Date(),
        },
      });
    }


    let debugMemorySummary: any = undefined;

    if (debugMemory) {
      const rowsWithDebug = results.filter((r: any) => r?.memoryDebug);
      const hits = rowsWithDebug.filter((r: any) => r.memoryDebug.memoryHit).length;
      const baseHits = rowsWithDebug.filter((r: any) => r.memoryDebug.memoryHitKind === "base").length;
      const exactHits = rowsWithDebug.filter((r: any) => r.memoryDebug.memoryHitKind === "exact").length;
      const misses = rowsWithDebug.length - hits;
      const hereSkippedBecauseMemory = rowsWithDebug.filter((r: any) => r.memoryDebug.hereSkippedBecauseMemory).length;
      const countAparecidaShadow = (flag: string) =>
        rowsWithDebug.filter((r: any) => r.memoryDebug.aparecidaShadowFlags?.includes(flag)).length;
      const countAparecidaLocalStreetShadow = (status: AparecidaLocalStreetShadowStatus) =>
        rowsWithDebug.filter((r: any) => r.memoryDebug.aparecidaLocalStreetShadow?.streetStatus === status).length;
      const aparecidaShadowTotal = rowsWithDebug.filter(
        (r: any) => r.memoryDebug.aparecidaShadowFlags?.length,
      ).length;
      const aparecidaLocalStreetShadowTotal = rowsWithDebug.filter(
        (r: any) => r.memoryDebug.aparecidaLocalStreetShadow,
      ).length;
      debugMemorySummary = {
        enabled: true,
        totalRows: rowsWithDebug.length,
        hits,
        exactHits,
        baseHits,
        misses,
        hereSkippedBecauseMemory,
        aparecidaShadowTotal,
        aparecidaBairroMismatchShadow: countAparecidaShadow("APARECIDA_BAIRRO_MISMATCH_SHADOW"),
        aparecidaRuaMismatchShadow: countAparecidaShadow("APARECIDA_RUA_MISMATCH_SHADOW"),
        aparecidaQlMatchButContextMismatchShadow: countAparecidaShadow(
          "APARECIDA_QL_MATCH_BUT_CONTEXT_MISMATCH_SHADOW",
        ),
        aparecidaLocalRuaNotVerifiedShadow: countAparecidaShadow(
          "APARECIDA_LOCAL_RUA_NOT_VERIFIED_SHADOW",
        ),
        aparecidaLocalQlOnlyMatchShadow: countAparecidaShadow(
          "APARECIDA_LOCAL_QL_ONLY_MATCH_SHADOW",
        ),
        aparecidaLocalBairroMismatchWithUnverifiedRuaShadow: countAparecidaShadow(
          "APARECIDA_LOCAL_BAIRRO_MISMATCH_WITH_UNVERIFIED_RUA_SHADOW",
        ),
        aparecidaBlockedLocalFirstPair: countAparecidaShadow(
          "APARECIDA_BLOCKED_LOCAL_FIRST_PAIR",
        ),
        aparecidaLocalStreetShadowTotal,
        aparecidaLocalStreetMatchShadow: countAparecidaLocalStreetShadow("STREET_MATCH"),
        aparecidaLocalStreetMismatchShadow: countAparecidaLocalStreetShadow("STREET_MISMATCH"),
        aparecidaLocalStreetMissingShadow: countAparecidaLocalStreetShadow("STREET_MISSING"),
        aparecidaLocalStreetUnsafeNearDistShadow: countAparecidaLocalStreetShadow(
          "STREET_UNSAFE_NEAR_DIST",
        ),
        aparecidaLocalStreetNotCheckedShadow: countAparecidaLocalStreetShadow("STREET_NOT_CHECKED"),
      };

      console.info("[MEMORY_BATCH_SUMMARY]", debugMemorySummary);
    }

    logMemoryDiagnostics("process:before-response", {
      route: "/api/process",
      jobId: jobId || null,
      rows: results.length,
      processed: completedCount,
      cacheSnapshot: getProcessCacheSnapshot(runState),
    });
    const hereJobMetrics = getHereJobMetricsSnapshot(runState);
    console.info("[HERE_JOB_METRICS]", {
      route: "/api/process",
      jobId: jobId || null,
      rows: results.length,
      ...hereJobMetrics,
    });
    if (isNationalMemoryShadowEnabled()) {
      const started = performance.now();
      const before = process.memoryUsage();
      try {
        const { collectNationalMemoryShadow, nationalInputFromProcessRow, readNationalMemoryExact } =
          await import("@/app/lib/national-memory-shadow");
        const metrics = await collectNationalMemoryShadow(rowsIn.map(nationalInputFromProcessRow), {
          readExact: (keys) => readNationalMemoryExact(prisma.addressMemory, keys),
        });
        const after = process.memoryUsage();
        console.info("[NATIONAL_MEMORY_SHADOW]", {
          ...metrics,
          elapsedMs: performance.now() - started,
          heapUsedDeltaBytes: after.heapUsed - before.heapUsed,
          rssDeltaBytes: after.rss - before.rss,
        });
      } catch {
        console.warn("[NATIONAL_MEMORY_SHADOW_FAILED]", { rows: rowsIn.length });
      }
    }

    return NextResponse.json({
      total: results.length,
      rows: results,
      workspace,
      ...(shouldIncludeHereJobMetricsInResponse(debugMemory) ? { hereJobMetrics } : {}),
      ...(debugMemory ? { debugMemorySummary } : {}),
    });
  } catch (err: any) {
    if (err instanceof AccessControlError) {
      return NextResponse.json(
        {
          error: err.message,
          code: err.code,
        },
        { status: err.status }
      );
    }

    console.error("Erro /api/process:", err);

    if (jobId) {
      await prisma.importJob.update({
        where: { id: jobId },
        data: {
          status: "FAILED",
          errorMessage: err?.message || "Erro desconhecido",
          errorStack: String(err?.stack || ""),
          finishedAt: new Date(),
        },
      });
    }

    return NextResponse.json({ error: "Erro interno em /api/process" }, { status: 500 });
  }
}
