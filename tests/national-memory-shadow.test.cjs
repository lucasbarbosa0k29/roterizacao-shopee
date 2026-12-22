const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createOfflineProcess } = require('./helpers/process-offline.cjs');

const current = createOfflineProcess();
const { collectNationalMemoryShadow, nationalInputFromProcessRow } = current.readModule('app/lib/national-memory-shadow.ts');
const { buildNationalMemoryKey, createPostalReference } = current.readModule('app/lib/national-address-memory.ts');
const { isNationalMemoryShadowEnabled } = current.readModule('app/lib/national-memory-settings.ts');
const postal = createPostalReference(require('../experiments/national-address-memory/postal-fixtures.json'));
const street = { address: 'Rua das Flores, Quadra 7, Lote 8', neighborhood: 'Centro' };

function localMode(flag) {
  process.env.NODE_ENV = 'development';
  process.env.ROTTA_LOCAL_DEV = '1';
  process.env.ROTTA_NATIONAL_MEMORY_SHADOW = flag;
  process.env.DATABASE_URL = 'postgresql://fixture:fixture@127.0.0.1:1/rotta_local_dev';
}

test('shadow is off by default and cannot enable without local development', () => {
  localMode('0');
  delete process.env.ROTTA_NATIONAL_MEMORY_SHADOW;
  assert.equal(isNationalMemoryShadowEnabled(), false);
  process.env.ROTTA_NATIONAL_MEMORY_SHADOW = '1';
  process.env.ROTTA_LOCAL_DEV = '0';
  assert.equal(isNationalMemoryShadowEnabled(), false);
  process.env.ROTTA_LOCAL_DEV = '1';
  process.env.NODE_ENV = 'production';
  assert.throws(isNationalMemoryShadowEnabled, /modo local/);
  localMode('1');
  process.env.DATABASE_URL = 'postgresql://fixture:fixture@example.invalid/rotta_local_dev';
  assert.throws(isNationalMemoryShadowEnabled, /modo local/);
  localMode('0');
});

test('aggregates one exact lookup, keeps false candidates out and sends no ambiguous keys', async () => {
  const rows = [
    { ...street, city: 'Trindade', cep: '75380001' },
    { ...street, city: 'Trindade', cep: '75380-001' },
    { ...street, city: 'Trindade', cep: '56250000' },
    { ...street, city: 'Trindade' },
    { ...street, city: 'Hidrolândia', uf: 'GO', cep: '62270-000' },
    { ...street, city: 'Goiânia', cep: 'invalid' },
    { ...street, city: 'São Paulo', cep: 1001000 },
    { ...street, city: 'Porto Alegre' },
    { address: '', city: 'Goiânia' },
  ];
  const batches = [];
  const result = await collectNationalMemoryShadow(rows, {
    postalReference: postal,
    readExact: async (keys) => {
      batches.push(keys);
      return [
        { key: keys[0], createdBy: 'fixture-manual' },
        { key: keys[0], createdBy: 'fixture-manual' },
        { key: 'legacy-key', createdBy: 'fixture-manual' },
      ];
    },
  });
  const requestedCodes = batches[0].map((key) => key.split(':')[3]);
  assert.deepEqual(requestedCodes, ['5221403', '2615607', '3550308', '4314902']);
  for (const [field, expected] of Object.entries({
    rows: 9, identified: 7, distinctMunicipalities: 5, ambiguous: 1, conflicts: 1, ineligible: 4,
    generatedKeys: 5, uniqueKeys: 4, possibleCollisions: 1, conflictingIdentities: 0, databaseQueries: 1,
    potentialHitRows: 2, potentialManualHitRows: 2, lookupStatus: 'ok',
  })) assert.equal(result[field], expected, field);
  assert.equal(batches.length, 1);
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /Rua das Flores|75380001|fixture-manual|AM:v1|5221403/);
});

test('no national query for ineligible input and lookup errors stay in shadow metrics', async () => {
  const noKeys = await collectNationalMemoryShadow([{ ...street, city: 'Hidrolândia' }], {
    readExact: async () => assert.fail('Unexpected read'),
  });
  assert.equal(noKeys.databaseQueries, 0);
  assert.equal(noKeys.lookupStatus, 'no_keys');
  const failed = await collectNationalMemoryShadow([{ ...street, city: 'Goiânia' }], {
    readExact: async () => { throw new Error('private fixture'); },
  });
  assert.equal(failed.databaseQueries, 1);
  assert.equal(failed.lookupStatus, 'failed');
  assert.doesNotMatch(JSON.stringify(failed), /private fixture/);
});

test('formatting joins expected duplicates while CEP, neighborhood and complements can fragment keys', () => {
  const input = { ...street, city: 'Goiânia', cep: '74003010', complement: 'Bloco 2, Apto 5' };
  const key = (row) => buildNationalMemoryKey(row).key;
  assert.equal(key(input), key({ ...input, city: ' GOIANIA ', cep: '74003-010', complement: ' BLOCO 2 , APTO 5 ' }));
  for (const changed of [
    { address: street.address.replace('Quadra', 'Qd.') }, { neighborhood: 'Setor Central' },
    { complement: 'Bloco 2, Apto 6' }, { complement: '' }, { cep: '' }, { cep: '74003011' },
  ]) assert.notEqual(key(input), key({ ...input, ...changed }));
});

test('actual importer retains explicit UF and raw evidence only in shadow', async () => {
  const raw = 'Sequence,City,UF,State,Bairro,CEP,Destination Address,Complemento\n1,Aparecida de Goiânia / SP,GO,PE,Centro,75A380001,"Rua das Flores, 42",Bloco 1\n';
  const original = current.readModule('app/api/import/route.ts').POST;
  const upload = async () => {
    const form = new FormData();
    form.set('file', new File([raw], 'fixture.csv', { type: 'text/csv' }));
    const response = await original(new Request('https://audit.invalid/api/import', { method: 'POST', body: form }));
    assert.equal(response.status, 200);
    return (await response.json()).rows[0];
  };
  localMode('0');
  const off = await upload();
  assert.equal(off.nationalMemoryEvidence, undefined);
  localMode('1');
  const { nationalMemoryEvidence, ...on } = await upload();
  assert.deepEqual(on, off);
  assert.equal(off.city, 'Aparecida de Goiânia');
  assert.equal(nationalMemoryEvidence.city, 'Aparecida de Goiânia / SP');
  assert.equal(nationalMemoryEvidence.cep, '75A380001');
  assert.equal(nationalMemoryEvidence.complement, 'Bloco 1');
  assert.deepEqual(nationalMemoryEvidence.uf, ['GO', 'PE']);
  const shadow = nationalInputFromProcessRow({ ...on, nationalMemoryEvidence });
  assert.equal(buildNationalMemoryKey(shadow).reason, 'uf_conflict');
  assert.equal(buildNationalMemoryKey({ ...shadow, uf: 'GO' }).reason, 'uf_conflict');
  localMode('0');
});

test('both legacy approximate queries filter every national version before take', async () => {
  const approx = current.readModule('app/lib/address-memory-approx.ts');
  const options = {
    addressRaw: street.address, city: 'Goiânia', bairro: 'Centro', rua: 'Rua das Flores', quadra: '7', lote: '8',
  };
  for (const method of [approx.tryApproximateMemoryMatch, approx.tryApproximateMemoryTextHint]) {
    const candidates = Array.from({ length: 30 }, (_, i) => ({ key: 'AM:v' + (i + 1) + ':BR:5208707:hash' }));
    candidates.push({ key: 'legacy', label: 'Rua das Flores, Quadra 7, Lote 8, Centro, Goiânia', lat: -16.6, lng: -49.2,
      hitCount: 10, updatedAt: new Date(0) });
    const queries = [];
    await current.post([], { findMemoryMany: (query) => {
      queries.push(query);
      return candidates.filter((row) => !row.key.startsWith(query.where.NOT.key.startsWith)).slice(0, query.take);
    } });
    const result = await method(options);
    assert.equal(queries.length, 1);
    const [query] = queries;
    assert.equal(query.where.NOT.key.startsWith, 'AM:');
    assert.equal(query.take, method === approx.tryApproximateMemoryMatch ? 25 : 10);
    assert.equal(result.shadow?.candidateKey ?? result.key, 'legacy');
  }
});

test('actual POST before, off and on preserves the response apart from confirmed grouping evidence', async () => {
  const files = ['app/api/process/route.ts', 'app/lib/address-memory-approx.ts'];
  const sourceOverrides = Object.fromEntries(files.map((file) => [
    file, execFileSync('git', ['show', 'HEAD:' + file], { encoding: 'utf8' }),
  ]));
  const baseline = createOfflineProcess({ sourceOverrides });
  const rows = ['Goiânia', 'Aparecida de Goiânia', 'Trindade', 'Hidrolândia'].map((city, i) => ({
    sequence: String(i + 1), city, uf: 'GO', bairro: street.neighborhood, original: street.address,
    latFromSheet: -16.82, lngFromSheet: -49.22,
  }));
  const source = { lat: -16.830363, lng: -49.222699, label: 'Manual confirmation', createdBy: 'offline-user' };
  const nationalLookup = (call) => call.operation === 'findMany' && !!call.args.where?.key?.in?.[0]?.startsWith('AM:');
  const info = console.info;
  const warn = console.warn;
  const metrics = [];
  console.info = (name, data) => { if (name === '[NATIONAL_MEMORY_SHADOW]') metrics.push(data); };
  console.warn = () => {};
  try {
    for (const memory of [source, null]) {
      const fixture = {
        memory,
        findMemoryMany: (query) => query.select.createdBy ? query.where.key.in
          .filter((key) => key.startsWith('AM:'))
          .map((key) => ({ key, createdBy: 'different-manual', lat: -1, lng: -2 })) : [],
      };
      localMode('0');
      const prior = await baseline.post(rows, fixture);
      const disabled = await current.post(rows, fixture);
      assert.equal(metrics.length, 0);
      const expectedBody = {
        ...prior.body,
        rows: prior.body.rows.map((row) => memory ? {
          ...row, manualMemoryCoordinates: { lat: memory.lat, lng: memory.lng },
        } : row),
      };
      assert.deepEqual(disabled, { ...prior, body: expectedBody });
      localMode('1');
      const enabled = await current.post(rows, fixture);
      assert.equal(enabled.status, 200);
      assert.deepEqual(enabled.body, expectedBody);
      assert.deepEqual(enabled.calls, prior.calls);
      assert.deepEqual(enabled.memoryCalls.filter((call) => !nationalLookup(call)), prior.memoryCalls);
      const national = enabled.memoryCalls.filter(nationalLookup);
      assert.equal(national.length, 1);
      assert.equal(national[0].args.where.key.in.length, 4);
      assert.equal(national[0].args.where.key.startsWith, 'AM:v1:BR:');
      assert.deepEqual(national[0].args.select, { key: true, createdBy: true });
      assert(!enabled.memoryCalls.some((call) => call.operation !== 'findMany' && call.args.where.key.startsWith('AM:')));
      assert.deepEqual(enabled.body.rows.map((row) => row.city), rows.map((row) => row.city));
      if (memory) for (const row of enabled.body.rows) {
        assert.equal(row.status, 'CONFIRMADO');
        assert.equal(row.source, 'MEMORY');
        assert.equal(row.lat, source.lat);
        assert.equal(row.lng, source.lng);
      }
      assert.equal(metrics.at(-1).potentialManualHitRows, 4);
      assert.equal(metrics.at(-1).databaseQueries, 1);
      metrics.length = 0;
    }
  } finally {
    localMode('0');
    console.info = info;
    console.warn = warn;
  }
});
