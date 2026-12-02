import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { buildNationalMemoryKey, catalogVersion, createPostalReference, readShopeeRow } from "../app/lib/national-address-memory.ts";
import { collectNationalMemoryShadow } from "../app/lib/national-memory-shadow.ts";
import publicCeps from "../experiments/national-address-memory/postal-fixtures.json" with { type: "json" };

import { buildPreviousKey } from "../experiments/national-address-memory/previous-key.mjs";
import { createEligibilityAudit } from "../experiments/national-address-memory/eligibility-audit.mjs";

assert(typeof globalThis[Symbol.for("rotta.offline.block")] === "function", "Preload the offline guard");
const postal = createPostalReference(publicCeps);
const street = { address: "Rua das Flores, Quadra 7, Lote 8", neighborhood: "Centro" };

test("mixed shipment resolves across 14 UFs and identical addresses stay isolated", async () => {
  const cases = [
    ["São Paulo", undefined, 1001000, "3550308"], ["Belo Horizonte", undefined, "", "3106200"],
    ["Rio de Janeiro", undefined, "20040-010", "3304557"], ["Curitiba", undefined, "", "4106902"],
    ["Salvador", undefined, "", "2927408"], ["Trindade", undefined, "56250000", "2615607"],
    ["Hidrolândia", undefined, "62270000", "2305209"], ["Porto Alegre", undefined, "", "4314902"],
    ["Manaus", undefined, "", "1302603"], ["Macapá", undefined, "", "1600303"],
    ["Brasília", undefined, "", "5300108"], ["Trindade", undefined, "75380001", "5221403"],
    ["Palmas", "TO", "", "1721000"], ["Palmas", "PR", "", "4117602"],
    ["Santa Helena", "PR", "", "4123501"], ["Santa Helena", "SC", "", "4215554"],
  ];
  const input = cases.map(([City, UF, CEP]) => readShopeeRow({
    City, UF, CEP, Bairro: street.neighborhood, "Destination Address": street.address,
  }));
  const result = input.map((row) => buildNationalMemoryKey(row, postal));
  assert.deepEqual(result.map(({ resolution }) => resolution.municipality?.code), cases.map((item) => item[3]));
  assert.equal(new Set(result.map(({ key }) => key)).size, cases.length);
  const aggregate = await collectNationalMemoryShadow(input, {
    postalReference: postal,
    readExact: async (keys) => [{ key: keys[0], createdBy: "fixture" }, { key: "legacy", createdBy: "fixture" }],
  });
  assert.equal(aggregate.databaseQueries, 1);
  assert.equal(aggregate.potentialHitRows, 1);
});

test("national negative cases and exact identities preserve conservative behavior", () => {
  const key = (fields) => buildNationalMemoryKey({ city: "São Paulo", ...street, ...fields }, postal);
  for (const [fields, reason] of [
    [{ city: "Salavdor", uf: "BA" }, "unknown_city"],
    [{ city: "Palmas" }, "homonym"],
    [{ city: "Santa Helena", cep: "00000000" }, "homonym"],
    [{ city: "São Paulo", uf: "PR" }, "city_uf_conflict"],
    [{ city: "Rio de Janeiro", cep: "01001000" }, "cep_conflict"],
    [{ city: "Hidrolândia", uf: "GO", cep: "62270000" }, "cep_conflict"],
    [{ cep: "A1001000" }, "invalid_cep"],
    [{ address: "Residencial das Flores, Bloco A, Apto 21" }, "insufficient_address"],
    [{ address: "Rua das Flores, Quadra 7" }, "insufficient_address"],
    [{ address: "Rua das Flores 17" }, "insufficient_address"],
  ]) assert.equal(key(fields).reason, reason);
  const withUnit = { complement: "Bloco A, Apartamento 9, Casa 2", cep: "01001-000" };
  assert.equal(key(withUnit).key, key({ ...withUnit, city: "  SAO   PAULO ", cep: 1001000 }).key);
  assert.notEqual(key(withUnit).key, key({ ...withUnit, complement: "Bloco A, Apartamento 9, Casa 3" }).key);
  assert.notEqual(key(withUnit).key, key({ ...withUnit, neighborhood: "Jardim Central" }).key);
  assert.notEqual(key(withUnit).key, key({ ...withUnit, address: "Rua das Flores, Qd. 7, Lt. 8" }).key);
  assert.notEqual(key(withUnit).key, key({ ...withUnit, cep: "" }).key);
  assert(buildNationalMemoryKey({ ...street, city: "Belo Horizonte" }, postal).key);
});

test("eligibility recovery quarantines a transformed key already present in the baseline", () => {
  const audit = createEligibilityAudit({ referenceBuilder: buildPreviousKey });
  const base = { ...street, city: "São Paulo", cep: "01001000" };
  audit.observe(base, postal);
  audit.observe({ ...base, address: "Rua das Flores, S/N, Qd. 7, Lt. 8" }, postal);
  audit.observe({ ...base, address: "Rua das Flores 7" }, postal);
  audit.observe({ ...base, address: "Rua 7" }, postal);
  audit.observe({ ...base, address: "Rua das Flores, 000" }, postal);
  const summary = audit.summary();
  assert.equal(summary.ineligible, 3);
  assert.equal(summary.eligibleRelyingOnZero, 1);
  assert.deepEqual(summary.estimated.structuralWithPostal, {
    candidateRows: 1, quarantined: 1, repeatedRows: 0, zeroOnlyOutsideQuarantine: 0, withoutObservedKeyConflict: 0,
  });
  assert.equal(summary.estimated.trailingForReviewWithPostal.candidateRows, 1);
});

// In-memory contract test. No application handler, table, provider or live flags.
function confirmationSimulation() {
  const secret = Buffer.alloc(32, 91);
  const now = 10_000;
  const state = { enabled: true, epoch: 1, owner: "owner", job: "job", rowId: "row", status: "DONE",
    revision: 1, postalVersion: "test-postal-1", memoryRevision: 0, manual: false, receipt: null,
    input: { city: "São Paulo", uf: "SP", cep: "01001000", ...street } };
  const sign = (payload) => createHmac("sha256", secret).update(payload).digest();
  const digest = (content) => createHash("sha256").update(JSON.stringify(content)).digest("hex");
  const keyFor = () => {
    const result = buildNationalMemoryKey(state.input, postal);
    return result.resolution.evidence?.some((evidence) => evidence === "uf" || evidence === "cep") ? result.key : null;
  };
  const binding = () => [state.owner, state.job, state.rowId, state.revision,
    digest(state.input), keyFor(), catalogVersion, state.postalVersion, state.epoch];
  const issue = (expires = now + 1000) => {
    const payload = Buffer.from(JSON.stringify(["national-confirm", binding(), state.memoryRevision, expires])).toString("base64url");
    return payload + "." + sign(payload).toString("base64url");
  };
  const denied = (reason) => ({ channel: "national", accepted: false, reason });
  const bodyField = new Set(["intent", "ref", "lat", "lng", "requestId"]);
  async function confirm(actor, body, beforeCompareAndSwap = async () => {}) {
    if (!actor || actor !== state.owner) return denied("forbidden");
    if (!state.enabled) return denied("disabled");
    if (body.intent !== "national" || Object.keys(body).some((field) => !bodyField.has(field))) return denied("payload");
    if (!Number.isFinite(body.lat) || !Number.isFinite(body.lng) || Math.abs(body.lat) > 90 || Math.abs(body.lng) > 180 ||
        typeof body.requestId !== "string" || !body.requestId) return denied("payload");
    if (typeof body.ref !== "string" || body.ref.length > 2048) return denied("reference");
    const [payload, signature, extra] = body.ref.split(".");
    if (!payload || !signature || extra !== undefined || !/^[A-Za-z0-9_-]{43}$/u.test(signature)) return denied("reference");
    const compared = Buffer.from(signature, "base64url");
    if (compared.toString("base64url") !== signature || !timingSafeEqual(sign(payload), compared)) return denied("reference");
    const [intent, sealed, version, expires] = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (intent !== "national-confirm" || expires <= now ||
        state.status !== "DONE" || !sealed[5] || !isDeepStrictEqual(sealed, binding())) return denied("state");
    const operation = digest([actor, body.requestId, body.lat, body.lng, sealed]);
    await beforeCompareAndSwap();
    // Equivalent to one transactional predicate over server-owned records and a write flag epoch.
    if (!state.enabled || state.status !== "DONE" || !isDeepStrictEqual(sealed, binding())) return denied("state");
    if (state.receipt === operation) return { channel: "national", accepted: true, idempotent: true };
    if (state.memoryRevision !== version) return denied("concurrent_or_replay");
    ++state.memoryRevision;
    state.manual = true;
    state.receipt = operation;
    return { channel: "national", accepted: true };
  }
  const automaticWriteWouldBeAllowed = () => !state.manual;
  const payload = (ref, extra = {}) => ({ intent: "national", ref, lat: -23.55, lng: -46.63, requestId: "request", ...extra });
  return { state, issue, confirm, payload, automaticWriteWouldBeAllowed };
}

test("confirmation is owned by server-side job, row, original data and municipality", async () => {
  const { state, issue, confirm, payload } = confirmationSimulation();
  const ref = issue();
  for (const actor of [null, "other"]) assert.equal((await confirm(actor, payload(ref))).reason, "forbidden");
  for (const field of ["city", "uf", "key", "codigoIBGE", "rowId", "original"]) {
    assert.equal((await confirm("owner", payload(ref, { [field]: "spoofed" }))).reason, "payload");
  }
  for (const mutate of [
    () => { state.job = "changed"; }, () => { state.rowId = "another"; },
    () => { state.input = { ...state.input, address: street.address + ", casa 2" }; },
    () => { state.input = { ...state.input, city: "Rio de Janeiro" }; },
    () => { state.postalVersion = "new-version"; },
  ]) {
    const restore = { ...state };
    mutate();
    assert.equal((await confirm("owner", payload(ref))).reason, "state");
    Object.assign(state, restore);
  }
  assert.equal((await confirm("owner", payload(ref + "tampered"))).reason, "reference");
  assert.equal((await confirm("owner", payload(issue(9000)))).reason, "state");
  assert.equal((await confirm("owner", payload(ref, { intent: "legacy" }))).channel, "national");
  assert.equal(state.memoryRevision, 0);
});

test("history reissues a fresh reference and the write gate stops in-flight confirmation", async () => {
  const { state, issue, confirm, payload } = confirmationSimulation();
  const ref = issue();
  ++state.revision;
  assert.equal((await confirm("owner", payload(ref))).reason, "state");
  const fresh = issue();
  assert.equal((await confirm("owner", payload(fresh), async () => {
    state.enabled = false;
    ++state.epoch;
  })).accepted, false);
  state.enabled = true;
  assert.equal((await confirm("owner", payload(fresh))).reason, "state");
  assert.equal((await confirm("owner", payload(issue()))).accepted, true);
});

test("simultaneous corrections get one winner, retry is idempotent and automation is blocked", async () => {
  const { state, issue, confirm, payload, automaticWriteWouldBeAllowed } = confirmationSimulation();
  const ref = issue();
  const first = payload(ref);
  const second = payload(ref, { requestId: "different-request", lat: -23.56 });
  const results = await Promise.all([confirm("owner", first), confirm("owner", second)]);
  assert.deepEqual(results.map((result) => result.accepted), [true, false]);
  assert.equal(results[1].reason, "concurrent_or_replay");
  assert.equal((await confirm("owner", first)).idempotent, true);
  assert.equal((await confirm("owner", { ...first, lat: -23.57 })).accepted, false);
  assert.equal(automaticWriteWouldBeAllowed(), false);
  assert.equal(state.memoryRevision, 1);
});

test("even a freshly issued fixture token cannot persist an ambiguous or uncorroborated municipality", async () => {
  for (const input of [
    { ...street, city: "Trindade" },
    { ...street, city: "São Paulo" },
    { ...street, city: "Hidrolândia", uf: "GO", cep: "62270000" },
  ]) {
    const { state, issue, confirm, payload } = confirmationSimulation();
    state.input = input;
    assert.equal((await confirm("owner", payload(issue()))).accepted, false);
    assert.equal(state.memoryRevision, 0);
  }
});

test("108 historical rows preserve the current HEAD result through stage 1B", {
  skip: !process.env.ROTTA_AUDIT_FIXTURE,
}, async () => {
  const require = createRequire(import.meta.url);
  const { createOfflineProcess } = require("./helpers/process-offline.cjs");
  const { fixtureFor, summarize } = require("../scripts/replay-aparecida.cjs");
  const rows = JSON.parse(readFileSync(process.env.ROTTA_AUDIT_FIXTURE, "utf8"));
  const changed = ["app/api/process/route.ts", "app/lib/address-memory-approx.ts"];
  const sources = Object.fromEntries(changed.map((file) => [
    file, execFileSync("git", ["show", "HEAD:" + file], { encoding: "utf8" }),
  ]));
  const before = createOfflineProcess({ sourceOverrides: sources });
  const after = createOfflineProcess();
  const output = [];
  const changedLegacy = { originallyOk: 0, stillOk: 0, originallyOkNowPartial: 0,
    coordinatesDifferFromExport: 0 };
  const info = console.info;
  const warn = console.warn;
  console.info = console.warn = () => {};
  try {
    assert.equal(rows.length, 108);
    for (const [index, row] of rows.entries()) {
      const fixture = fixtureFor(row, index);
      const input = { sequence: row.sequence, original: row.original, bairro: row.bairro, city: row.city, cep: row.cep };
      const old = await before.run(input, fixture);
      const current = await after.run(input, fixture);
      assert(isDeepStrictEqual(old, current), "HEAD parity failed on row " + (index + 1));
      output.push(current.result);
      if (row.status === "OK") {
        ++changedLegacy.originallyOk;
        if (current.result.status === "OK") ++changedLegacy.stillOk;
        if (current.result.status === "PARCIAL") ++changedLegacy.originallyOkNowPartial;
      }
      if (row.lat !== current.result.lat || row.lng !== current.result.lng) ++changedLegacy.coordinatesDifferFromExport;
    }
  } finally {
    console.info = info;
    console.warn = warn;
  }
  console.log("[APARECIDA_108_HEAD_PARITY]", JSON.stringify({ ...summarize(output), ...changedLegacy }));
});
