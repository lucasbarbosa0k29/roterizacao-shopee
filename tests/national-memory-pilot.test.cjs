const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createOfflineProcess } = require('./helpers/process-offline.cjs');

assert(typeof globalThis[Symbol.for('rotta.offline.block')] === 'function', 'Preload the offline guard');

const offline = createOfflineProcess();
const { buildNationalMemoryKey, createPostalReference } = offline.readModule('app/lib/national-address-memory.ts');
const { readNationalMemoryPilotBatch } = offline.readModule('app/lib/national-memory-pilot.ts');
const postal = createPostalReference(require('../experiments/national-address-memory/postal-fixtures.json'));
const pilotPath = 'app/api/address-memory/pilot/route.ts';
const localUrl = 'http://127.0.0.1:3000/api/address-memory/pilot';
const sp = '3550308', rj = '3304557', mg = '3106200', rs = '4314902', pe = '2615607', ce = '2305209';
const protectedCodes = ['5208707', '5201405', '5221403', '5209705'];
const cityCodes = [sp, rj, mg, rs, pe, ce];
const address = 'Rua das Flores, 42';
const row = (city, extra) => ({ city, address, neighborhood: 'Centro', ...extra });

function configure(t, overrides = {}) {
  const values = {
    NODE_ENV: 'development',
    ROTTA_LOCAL_DEV: '1',
    ROTTA_NATIONAL_MEMORY_READ_PILOT: '1',
    ROTTA_NATIONAL_MEMORY_PILOT_IBGE: cityCodes.join(','),
    ROTTA_NATIONAL_MEMORY_SHADOW: '0',
    DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/rotta_local_dev?schema=public',
    ...overrides,
  };
  const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

function request(rows, fixture = {}, url = localUrl, headers = { 'content-type': 'application/json' }) {
  return offline.runRoute(pilotPath, new Request(url, {
    method: 'POST', headers, body: JSON.stringify({ rows }),
  }), fixture);
}

function memory(input, i, extra = {}) {
  const built = buildNationalMemoryKey(input, postal);
  assert.ok(built.key);
  return { key: built.key, lat: -20 + i / 100, lng: -45 - i / 100, createdBy: 'fixture-manual', ...extra };
}

test('pilot requires its own flag, allowlist, loopback and active local-development environment', async (t) => {
  configure(t, { ROTTA_NATIONAL_MEMORY_READ_PILOT: undefined, ROTTA_NATIONAL_MEMORY_SHADOW: '1' });
  const input = [row('São Paulo')];
  const disabled = async (url) => {
    const result = await request(input, {}, url);
    assert.equal(result.status, 404);
    assert.deepEqual(result.memoryCalls, []);
  };
  await disabled();
  process.env.ROTTA_NATIONAL_MEMORY_READ_PILOT = '1';
  await disabled('https://production.invalid/api/address-memory/pilot');
  process.env.NODE_ENV = 'production';
  await disabled();
  process.env.NODE_ENV = 'development';
  process.env.ROTTA_LOCAL_DEV = '0';
  await disabled();
  process.env.ROTTA_LOCAL_DEV = '1';
  const db = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgresql://fixture:fixture@production.invalid/rotta_local_dev';
  await disabled();
  process.env.DATABASE_URL = db + '&host=production.invalid';
  await disabled();
  process.env.DATABASE_URL = db;
  for (const value of ['', '9999999,' + sp, protectedCodes.join(',')]) {
    process.env.ROTTA_NATIONAL_MEMORY_PILOT_IBGE = value;
    await disabled();
  }
  process.env.ROTTA_NATIONAL_MEMORY_PILOT_IBGE = sp;
  process.env.ROTTA_NATIONAL_MEMORY_SHADOW = '0';
  const enabled = await request(input, { findMemoryMany: () => [memory(input[0], 1)] });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.rows[0].status, 'manual_match');
  process.env.ROTTA_NATIONAL_MEMORY_READ_PILOT = '0';
  await disabled();
});

test('pilot endpoint requires a local admin and rejects oversized or forged input before looking up memory', async (t) => {
  configure(t);
  const input = [row('São Paulo')];
  for (const [session, status] of [[null, 401], [{ user: { id: 'ordinary', role: 'USER' } }, 403]]) {
    const result = await request(input, { session });
    assert.equal(result.status, status);
    assert.deepEqual(result.memoryCalls, []);
  }
  const origin = await request(input, {}, localUrl, { origin: 'https://external.invalid' });
  assert.equal(origin.status, 403);
  for (const bad of [
    { ...input[0], key: memory(input[0], 1).key }, { ...input[0], ibge: sp },
    { ...input[0], latFromSheet: -23.55 }, { ...input[0], uf: ['SP', 'RJ'] },
  ]) {
    const result = await request([bad]);
    assert.equal(result.status, 400);
    assert.deepEqual(result.memoryCalls, []);
  }
  assert.equal((await request(Array.from({ length: 201 }, () => input[0]))).status, 400);
});

test('multi-state fixtures compare exact manual hits and negative outcomes row by row', async (t) => {
  configure(t);
  const apt1 = row('São Paulo', { cep: '01001-000', complement: 'Bloco 2, Apto 001' });
  const apt2 = { ...apt1, complement: 'Bloco 2, Apto 002' };
  const house1 = row('Belo Horizonte', { address: 'Rua das Flores, 000, Qd 07, Lt 09-A', complement: 'Casa 1' });
  const house2 = { ...house1, complement: 'Casa 2' };
  const lot = row('Porto Alegre', { address: 'Rua 12, S/N, Qd A0, Lt 009B' });
  const cases = [
    [row('São Paulo'), 'manual_match', sp],
    [row('Rio de Janeiro'), 'miss', rj],
    [row('Rio de Janeiro', { address: 'Rua das Flores, 43' }), 'manual_match', rj],
    [row('Trindade', { cep: '56250-000' }), 'manual_match', pe],
    [row('Hidrolândia', { uf: 'CE' }), 'manual_match', ce],
    [apt1, 'manual_match', sp],
    [apt2, 'manual_match', sp],
    [house1, 'manual_match', mg],
    [house2, 'miss', mg],
    [lot, 'manual_match', rs],
    [{ ...lot, address: 'Rua 12, S/N, Qd A0, Lt 009C' }, 'miss', rs],
    [row('Trindade'), 'ineligible', 'homonym'],
    [row('Hidrolândia'), 'ineligible', 'homonym'],
    [row('Rio de Janeiro', { cep: '01001000' }), 'ineligible', 'cep_conflict'],
    [row('Trindade', { uf: 'PE', cep: '75380001' }), 'ineligible', 'cep_conflict'],
    [row('São Paulo', { cep: '20040-010' }), 'ineligible', 'unverified_cep'],
    [row('São Paulo', { cep: '0-001' }), 'ineligible', 'invalid_cep'],
    [row('Rio de Janeiro', { uf: 'SP' }), 'ineligible', 'city_uf_conflict'],
    [row('Sao Pauo'), 'ineligible', 'unknown_city'],
    [row('Curitiba'), 'ineligible', 'municipality_outside_pilot'],
    [row('São Paulo', { address: 'Rua 12' }), 'ineligible', 'insufficient_address'],
    [row('São Paulo', { neighborhood: '' }), 'ineligible', 'insufficient_address'],
    [row('São Paulo', { address: 'Rua das Flores, 000, Bloco 4' }), 'ineligible', 'insufficient_address'],
    [row('São Paulo', { address: 'Rua das Flores, 0, Qd 7, Lt 1/2' }), 'ineligible', 'insufficient_address'],
    [row('São Paulo', { complement: 'Condomínio das Flores, Bloco 5' }), 'ineligible', 'incomplete_unit'],
    [row('São Paulo', { complement: 'Apartamento 0' }), 'ineligible', 'incomplete_unit'],
    [row('São Paulo', { complement: 'Apto 10 e 11' }), 'ineligible', 'incomplete_unit'],
  ];
  const manual = new Map(cases.flatMap(([input, status], index) => status === 'manual_match'
    ? [[index, memory(input, index)]] : []));
  // Return wrong-city and legacy rows even though the query didn't request them.
  const extraneous = [memory(row('Curitiba'), 28), { ...memory(apt1, 29), key: 'legacy-raw' }];
  const output = await request(cases.map(([input]) => input), {
    findMemoryMany: ({ where }) => [...manual.values()].filter(({ key }) => where.key.in.includes(key)).concat(extraneous),
  });
  assert.equal(output.status, 200);
  assert.deepEqual(output.calls, []);
  assert.equal(output.memoryCalls.length, 1);
  assert.equal(output.memoryCalls[0].operation, 'findMany');
  assert.deepEqual(output.memoryCalls[0].args.select, { key: true, lat: true, lng: true, createdBy: true });
  const where = output.memoryCalls[0].args.where;
  assert.deepEqual(where.createdBy, { not: null });
  assert.equal(where.key.startsWith, 'AM:v1:BR:');
  assert.equal(where.key.in.length, 11);
  let recovered = 0, falsePositive = 0, falseNegative = 0, wrongPoint = 0;
  cases.forEach(([, expectedStatus, ibgeOrReason], index) => {
    const actual = output.body.rows[index];
    if (actual.status === 'manual_match') {
      if (expectedStatus !== 'manual_match') ++falsePositive;
      else {
        ++recovered;
        const expected = manual.get(index);
        if (expected.lat !== actual.coordinates.lat || expected.lng !== actual.coordinates.lng ||
            actual.municipalityCode !== ibgeOrReason) ++wrongPoint;
        assert.equal(actual.source, 'NATIONAL_MANUAL_MEMORY');
      }
    } else if (expectedStatus === 'manual_match') ++falseNegative;
    assert.equal(actual.status, expectedStatus, 'row ' + (index + 1));
    assert.equal(actual.reason ?? actual.municipalityCode, ibgeOrReason);
  });
  assert.deepEqual({ recovered, falsePositive, falseNegative, wrongPoint },
    { recovered: 8, falsePositive: 0, falseNegative: 0, wrongPoint: 0 });
  assert(!JSON.stringify(output.body).includes('fixture-manual'));
  console.log('[PILOT_FIXTURE_RESULT]', JSON.stringify({ records: manual.size, rows: cases.length, recovered, falsePositive, falseNegative, wrongPoint }));
});

test('identical parcel and complement map to independent manual records across municipalities', async () => {
  const extra = { address: 'Rua das Flores, Quadra 7, Lote 8', complement: 'Casa 2, Bloco 1, Apto 04' };
  const inputs = [row('Trindade', { ...extra, uf: 'PE' }), row('Santa Helena', { ...extra, uf: 'PR' }),
    row('Santa Helena', { ...extra, uf: 'SC' })];
  const records = inputs.map((input, index) => memory(input, index));
  assert.equal(new Set(records.map(({ key }) => key)).size, 3);
  const allowedCodes = new Set([pe, '4123501', '4215554']);
  const response = await readNationalMemoryPilotBatch(inputs, { allowedCodes, readExact: async () => records });
  assert.deepEqual(response.rows.map(({ coordinates }) => coordinates),
    records.map(({ lat, lng }) => ({ lat, lng })));
  const onlyPe = await readNationalMemoryPilotBatch(inputs, { allowedCodes, readExact: async () => [records[0]] });
  assert.deepEqual(onlyPe.rows.map(({ status }) => status), ['manual_match', 'miss', 'miss']);
});

test('manual exact wins over automatic, ambiguous manual points fail closed and database failure stays isolated', async () => {
  const input = row('São Paulo');
  const confirmed = memory(input, 1);
  const automatic = memory(input, 2, { createdBy: null });
  const allowedCodes = new Set([sp]);
  const run = (readExact) => readNationalMemoryPilotBatch([input], { allowedCodes, readExact });
  assert.deepEqual((await run(async () => [automatic, confirmed])).rows[0].coordinates,
    { lat: confirmed.lat, lng: confirmed.lng });
  assert.equal((await run(async () => [automatic, { ...confirmed, createdBy: '  ' }])).rows[0].status, 'miss');
  assert.equal((await run(async () => [confirmed, memory(input, 3)])).rows[0].status, 'conflict');
  assert.equal((await run(async () => [{ ...confirmed, lat: 0 }])).rows[0].status, 'invalid_record');
  assert.equal((await run(async () => { throw new Error('private'); })).rows[0].status, 'unavailable');
});

test('pilot never changes production-route results or exact lookups in any of the four protected cities', async (t) => {
  configure(t, { ROTTA_NATIONAL_MEMORY_PILOT_IBGE: [...protectedCodes, sp].join(',') });
  const cities = ['Goiânia', 'Aparecida de Goiânia', 'Trindade', 'Hidrolândia'];
  const items = cities.map((city) => row(city, { uf: 'GO', address: 'Rua das Flores, Quadra 7, Lote 8' }));
  const pilot = await request(items);
  assert.equal(pilot.status, 200);
  assert.deepEqual(pilot.body.rows.map(({ reason }) => reason), cities.map(() => 'municipality_outside_pilot'));
  assert.deepEqual(pilot.memoryCalls, []);

  const input = items.map(({ city, uf, address, neighborhood }, index) => ({
    city, uf, original: address, bairro: neighborhood, sequence: String(index + 1),
  }));
  const legacy = { lat: -16.83, lng: -49.22, label: 'legacy', createdBy: 'fixture' };
  const fixture = { memory: legacy, findMemoryMany: () => assert.fail('Operational route must not query national memory') };
  const original = console.info;
  const warn = console.warn;
  console.info = console.warn = () => {};
  try {
    const enabled = await offline.post(input, fixture);
    process.env.ROTTA_NATIONAL_MEMORY_READ_PILOT = '0';
    const disabled = await offline.post(input, fixture);
    assert.equal(enabled.status, 200);
    assert.deepEqual(enabled, disabled);
    assert(!enabled.memoryCalls.some(({ args }) => {
      const key = args.where.key;
      return typeof key === 'string' ? key.startsWith('AM:') : key?.in?.some((item) => item.startsWith('AM:'));
    }));
    for (const routeRow of enabled.body.rows) {
      assert.equal(routeRow.status, 'CONFIRMADO');
      assert.equal(routeRow.source, 'MEMORY');
      assert.deepEqual([routeRow.lat, routeRow.lng], [legacy.lat, legacy.lng]);
    }
  } finally {
    console.info = original;
    console.warn = warn;
  }
});

test('pilot POST batches 80 and 200 stops as one deduplicated manual query each', async (t) => {
  configure(t);
  const pool = Array.from({ length: 10 }, (_, index) => row(index % 2 ? 'São Paulo' : 'Rio de Janeiro',
    { address: 'Rua das Flores, ' + (index + 1) }));
  const records = pool.slice(0, 7).map((input, index) => memory(input, index));
  for (const size of [80, 200]) {
    const rows = Array.from({ length: size }, (_, index) => pool[index % pool.length]);
    const result = await request(rows, { findMemoryMany: () => records });
    assert.equal(result.status, 200);
    assert.deepEqual(result.calls, []);
    assert.equal(result.memoryCalls.length, 1);
    const keys = result.memoryCalls[0].args.where.key.in;
    assert.equal(keys.length, 10);
    assert.equal(new Set(keys).size, 10);
    assert.deepEqual(result.body.metrics, { queriedKeys: 10, databaseQueries: 1, manualHits: size / 10 * 7 });
    for (const [index, outcome] of result.body.rows.entries()) {
      const expected = records[index % pool.length];
      assert.equal(outcome.status, expected ? 'manual_match' : 'miss');
      if (expected) assert.deepEqual(outcome.coordinates, { lat: expected.lat, lng: expected.lng });
    }
  }
});
