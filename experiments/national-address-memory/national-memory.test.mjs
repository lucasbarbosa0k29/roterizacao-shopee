import assert from "node:assert/strict";
import { test } from "node:test";
import fixtures from "./postal-fixtures.json" with { type: "json" };
import { createPostalReference, municipalities, normalizeCep, resolveMunicipality } from "./municipality.mjs";
import { buildNationalMemoryKey, planNationalMemory } from "./memory-key.mjs";
import { readShopeeRow } from "./shopee-row.mjs";

const postal = createPostalReference(fixtures);
const address = { address: "Rua das Flores, 42", neighborhood: "Centro" };

test("every official municipality resolves with UF and gets an isolated key", () => {
  assert.equal(municipalities.length, 5571);
  const keys = new Set();
  const ufs = new Set();
  for (const { code, name, uf } of municipalities) {
    assert.match(code, /^\d{7}$/u);
    ufs.add(uf);
    const result = buildNationalMemoryKey({ ...address, city: name, uf });
    assert.equal(result.resolution.municipality?.code, code, name + "/" + uf);
    assert.match(result.key, new RegExp("^AM:v1:BR:" + code + ":[a-f0-9]{64}$"));
    assert(!keys.has(result.key), code);
    keys.add(result.key);
  }
  assert.equal(ufs.size, 27);
  assert.equal(keys.size, 5571);
});

test("every official name without UF resolves only when its normalized group is unique", () => {
  const sizes = new Map();
  const normalize = (name) => name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[’‘ʼ]/gu, "'").replace(/-/gu, " ").replace(/\s+/gu, " ").trim();
  for (const { name } of municipalities) {
    const key = normalize(name);
    sizes.set(key, (sizes.get(key) ?? 0) + 1);
  }
  assert.equal([...sizes.values()].filter((size) => size > 1).length, 240);
  let resolved = 0;
  let inconclusive = 0;
  for (const { name, code } of municipalities) {
    const result = resolveMunicipality({ city: name });
    if (sizes.get(normalize(name)) > 1) {
      assert.equal(result.reason, "homonym", name);
      ++inconclusive;
    } else {
      assert.equal(result.municipality?.code, code, name);
      ++resolved;
    }
  }
  assert.equal(resolved, 5050);
  assert.equal(inconclusive, 521);
});

test("public CEPs resolve the GO/PE and GO/CE homonyms with no UF", () => {
  for (const { cep, code, name, uf } of fixtures) {
    assert.equal(resolveMunicipality({ city: name, cep }, postal).municipality?.code, code);
    assert.equal(resolveMunicipality({ city: name, uf, cep }, postal).municipality?.code, code);
  }
  for (const [city, uf, code] of [
    ["Trindade", "GO", "5221403"], ["Trindade", "PE", "2615607"],
    ["Hidrolândia", "GO", "5209705"], ["Hidrolândia", "CE", "2305209"],
  ]) {
    assert.equal(resolveMunicipality({ city, uf }).municipality?.code, code);
    assert.equal(resolveMunicipality({ city }).reason, "homonym");
  }
});

test("normalizes accents, whitespace, official punctuation variants and explicit UF suffix", () => {
  for (const [city, code] of [
    ["  ApArEcIdA  DE  GoiA\u0302nia  ", "5201405"], ["TRINDADE / pe", "2615607"],
    ["HIDROLANDIA (ce)", "2305209"], ["Trindade – GO", "5221403"],
    ["Olho d’Água das Flores", "2705705"], ["Passa Quatro", "3147600"],
  ]) assert.equal(resolveMunicipality({ city }).municipality?.code, code, city);
  assert.equal(normalizeCep(1001000), "01001000");
  assert.equal(normalizeCep("01001-000"), "01001000");
  for (const value of ["00000000", "1001000", "0100 1000", "01001A000", 12.5, -123]) {
    assert.equal(normalizeCep(value), null);
  }
});

test("abstains on typo, missing City, contradictions and nonunique names without corroboration", () => {
  const rows = [
    [{ city: "Goiâniaa", uf: "GO", cep: "74003010" }, "unknown_city"],
    [{ city: "Goiâna" }, "homonym"],
    [{ city: "Goiâna", uf: "GO", cep: "74003010" }, "city_uf_conflict"],
    [{ city: "  ", cep: "74003010", Latitude: -16.68, Longitude: -49.25 }, "missing_city"],
    [{ city: "Trindade", Latitude: -16.65, Longitude: -49.49 }, "homonym"],
    [{ city: "Santa Helena" }, "homonym"],
    [{ city: "Bom Jesus", cep: "123" }, "homonym"],
    [{ city: "Hidrolândia", cep: "99999999" }, "homonym"],
    [{ city: "Trindade", uf: "GO", cep: "56250000" }, "cep_conflict"],
    [{ city: "Goiânia", cep: "56250000" }, "cep_conflict"],
    [{ city: "Goiânia", uf: "SP" }, "city_uf_conflict"],
    [{ city: "Trindade/PE", uf: "GO" }, "uf_conflict"],
    [{ city: "Trindade", uf: "XX" }, "invalid_uf"],
  ];
  for (const [row, reason] of rows) {
    const result = buildNationalMemoryKey({ ...row, ...address }, postal);
    assert.equal(result.reason, reason);
    assert.equal(result.key, null);
    assert.equal(result.resolution.municipality, undefined);
  }
  for (const [cep, postalStatus] of [[null, "missing"], ["123", "invalid"], ["99999999", "unverified"]]) {
    const result = resolveMunicipality({ city: "Goiânia", cep }, postal);
    assert.equal(result.municipality?.code, "5208707");
    assert.equal(result.postalStatus, postalStatus);
  }
});

test("validates postal references and blocks disagreement between sources", () => {
  assert.throws(() => createPostalReference([{ ...fixtures[0], code: "2615607" }]));
  assert.throws(() => createPostalReference([{ ...fixtures[0], name: "Goiânia" }]));
  const reference = createPostalReference([fixtures[0], { ...fixtures[3], cep: fixtures[0].cep }]);
  const result = resolveMunicipality({ city: "Trindade", uf: "GO", cep: fixtures[0].cep }, reference);
  assert.equal(result.reason, "postal_reference_conflict");
});

test("mixed Shopee rows keep each City and CEP separate", () => {
  const rows = [
    ["Goiânia", "", "5208707"], ["Aparecida de Goiânia", "", "5201405"],
    ["Trindade", "75380-001", "5221403"], ["Trindade", "56250-000", "2615607"],
    ["Hidrolândia", "75341-000", "5209705"], ["Hidrolândia", "62270-000", "2305209"],
    ["Trindade", "", null],
  ];
  const results = rows.map(([City, cep]) => buildNationalMemoryKey(readShopeeRow({
    City, "Zipcode/Postal code": cep, Bairro: address.neighborhood,
    "Destination Address": address.address, Latitude: -16.65, Longitude: -49.49,
  }), postal));
  assert.deepEqual(results.map(({ resolution }) => resolution.municipality?.code ?? null), rows.map(([, , code]) => code));
  assert.equal(new Set(results.map(({ key }) => key)).size, rows.length);
});

test("keeps house numbers, quadras, lotes, complements, punctuation and neighborhoods distinct", () => {
  const variants = [
    "Rua das Flores, 42", "Rua das Flores, 042", "Rua das Flores, 43",
    "Rua das Flores, 42, casa 1", "Rua das Flores, 42, casa 2",
    "Rua das Flores, 42, bloco 2, apto 1", "Rua das Flores, 42, bloco 2, apto 2",
    "Rua das Flores, 42, fundo", "Rua das Flores, 42, frente",
    "Rua das Flores, Qd. 7, Lt. 08 A", "Rua das Flores, Qd. 7, Lt. 08 B",
    "Rua das Flores, Qd. 8, Lt. 08 A", "Rua das Flores, Qd. 7, Lt. 09 A",
    "Rua das Flores, Qd. 7, Lt. 08-A",
  ];
  const row = { city: "Goiânia", neighborhood: "Centro" };
  const keys = variants.map((address) => buildNationalMemoryKey({ ...row, address }).key);
  assert(keys.every(Boolean));
  assert.equal(new Set(keys).size, variants.length);
  assert.equal(buildNationalMemoryKey({ ...row, address: " RUA  das Flores ,  42  " }).key, keys[0]);
  assert.notEqual(buildNationalMemoryKey({ ...row, address: variants[0], neighborhood: "Setor Norte" }).key, keys[0]);
  assert.notEqual(buildNationalMemoryKey({ ...row, address: variants[0], cep: "74003010" }).key, keys[0]);
});

test("insufficient addresses leave lookup and persistence to the existing flow", () => {
  for (const address of [
    "", "Centro", "Rua 7", "Rua das Flores", "Rua das Flores, s/n", "Rua das Flores, 74003010",
    "Rua das Flores, Quadra 2", "Rua das Flores, Lote 8", "Rua das Flores, Quadra, Lote 8",
    "Rua das Flores, bloco 2, apto 30", "Rua das Flores, Quadra 2, Lote 8, Lote 9",
    "Rua das Flores, Qd. 7, Lt. 08/A",
  ]) {
    assert.equal(buildNationalMemoryKey({ city: "Goiânia", neighborhood: "Centro", address }).key, null, address);
  }
  assert.equal(buildNationalMemoryKey({ city: "Goiânia", address: "Rua das Flores, 42" }).key, null);
  assert.equal(buildNationalMemoryKey({ city: "Goiânia", ...address, cep: "123" }).reason, "invalid_cep");
  assert(buildNationalMemoryKey({ city: "Goiânia", ...address, address: "Rua das Flores, nº 42" }).key);
});

test("manual confirmation gates national writes and exact legacy manual memory leads reads", () => {
  const row = { city: "Goiânia", ...address };
  const legacyManualKey = "exact-legacy-manual";
  const read = planNationalMemory(row, { legacyManualKey });
  const write = planNationalMemory(row, { legacyManualKey, confirmedManually: true });
  assert.deepEqual(read.readKeys, [legacyManualKey, write.key]);
  assert.equal(read.writeKey, null);
  assert.equal(write.writeKey, read.key);
  assert.equal(planNationalMemory({ ...row, city: "Trindade" }, { confirmedManually: true }).writeKey, null);
});


test("zero alone cannot identify a property, including explicit street number syntax", () => {
  for (const address of [
    "Rua das Flores, 0", "Rua das Flores, 000, casa 2", "Rua das Flores n.º 000",
    "Rua das Flores, Nº 000", "Rua das Flores 42", "Rua 10", "Rua das Flores, 000, bloco 3, apto 7", "Rua das Flores, 000 17",
  ]) assert.equal(buildNationalMemoryKey({ city: "Goiânia", neighborhood: "Centro", address }).key, null, address);
});

test("a single exact parcel can identify property with zero placeholders, S/N and alphanumeric units", () => {
  const rows = [
    { address: "Rua das Flores, 000, QD07 Lt09-A" },
    { address: "Rua das Flores, S/N, Q AP 4, L 003A", complement: "Casa 0, Bloco 00, Apartamento 101" },
    { address: "Rua das Flores, sem número", complement: "Qd A0, Lt 001A, Condomínio das Flores" },
    { address: "Rua Q, S/N, Quadra 0001, Lote 0008" },
    { address: "Rua 10, Quadra 7, Lote 8" },
    { address: "Rua das Flores, 0042, Bloco 0, Apto 007" },
  ].map((row) => ({ ...row, city: "Goiânia", neighborhood: "Centro" }));
  const keys = rows.map((row) => {
    const result = buildNationalMemoryKey(row);
    assert.ok(result.key, row.address);
    return result.key;
  });
  assert.equal(new Set(keys).size, rows.length);
  assert.notEqual(buildNationalMemoryKey({ ...rows[1], complement: "Casa 0, Bloco 0, Apartamento 101" }).key, keys[1]);
  assert.notEqual(buildNationalMemoryKey({ ...rows[4], address: "Rua 10, Quadra 7, Lote 08" }).key, keys[4]);
});

test("inconsistent and compound parcel descriptions stay outside national memory", () => {
  for (const address of [
    "Rua das Flores, S/N, Quadra 7, Lote 8/9",
    "Rua das Flores, Quadra 7, Lote 8-9",
    "Rua das Flores, Quadra 7, Lote 8 e 9",
    "Rua das Flores, Quadra 7, Lote 8 9",
    "Rua das Flores, Quadra 7, Lote 000",
    "Rua das Flores, 42, S/N, Quadra 7, Lote 8",
    "Rua das Flores, S/N, Quadra 7, Apto 21",
    "Rua Q 7, L 8",
    "Rua QD 7 LT 8", "Rua das Flores, 42 e 43", "Rua das Flores, 12 de Setembro",
    "Condomínio das Flores, Bloco A, Apartamento 10",
  ]) assert.equal(buildNationalMemoryKey({ city: "Goiânia", neighborhood: "Centro", address }).key, null, address);
});
