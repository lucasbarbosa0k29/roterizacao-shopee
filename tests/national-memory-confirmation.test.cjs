const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createOfflineProcess } = require('./helpers/process-offline.cjs');

assert.equal(typeof globalThis[Symbol.for('rotta.offline.block')], 'function', 'Preload the offline guard');

const offline = createOfflineProcess();
const importRoute = 'app/api/import/route.ts';
const processRoute = 'app/api/process/route.ts';
const memoryRoute = 'app/api/address-memory/route.ts';
const nationalSource = 'NATIONAL_MANUAL_MEMORY';
const point = { lat: -23.548, lng: -46.637 };
const address = 'Rua das Flores, 42, Bloco A, Apto 201';
const sp = { city: 'São Paulo', uf: 'SP', cep: '01001000', address };
const sheetRow = (fields = {}) => ({
  city: 'Campinas', uf: '', cep: '13015000', bairro: 'Centro', address,
  complement: '', lat: '-22.9', lng: '-47.06', ...fields,
});

function configure(t) {
  const values = {
    NODE_ENV: 'development', ROTTA_LOCAL_DEV: '1', ROTTA_NATIONAL_MEMORY_SHADOW: '0', ROTTA_SHOPEE_GPS_NATIONAL: '0',
    ROTTA_NATIONAL_MEMORY_READ_PILOT: '0', ROTTA_NATIONAL_MEMORY_PILOT_IBGE: undefined, ROTTA_NATIONAL_MEMORY_READ: '1', ROTTA_NATIONAL_MEMORY_WRITE: '1',
    NEXTAUTH_SECRET: 'test-only-secret', DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/rotta_local_dev?schema=public',
  };
  const before = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function storage() {
  const jobs = new Map();
  const memories = new Map();
  const selectJob = ({ where, select }) => {
    const job = jobs.get(where.id);
    if (!job || (where.userId && where.userId !== job.userId) || (where.status && where.status !== job.status)) return null;
    return Object.fromEntries(Object.keys(select).map((key) => [key, job[key]]));
  };
  return {
    jobs, memories,
    fixture: {
      jobs: {
        create({ data }) {
          const id = 'job-' + jobs.size;
          jobs.set(id, { ...data, id });
          return { id };
        },
        findFirst: selectJob,
        findUnique: selectJob,
        updateMany({ where, data }) {
          const job = jobs.get(where.id);
          if (!job || !where.status.in.includes(job.status)) return { count: 0 };
          Object.assign(job, data);
          return { count: 1 };
        },
        update({ where, data }) {
          Object.assign(jobs.get(where.id), data);
        },
      },
      findMemoryMany({ where }) {
        if (!where.key.startsWith) return [];
        assert.equal(where.key.startsWith, 'AM:v1:BR:');
        assert.deepEqual(where.createdBy, { not: null });
        return where.key.in.map((key) => memories.get(key)).filter((row) => row?.createdBy);
      },
      createManyMemory({ data, skipDuplicates }) {
        assert.equal(skipDuplicates, true);
        assert.match(data.key, /^AM:v1:BR:[0-9]{7}:[a-f0-9]{64}$/u);
        if (memories.has(data.key)) return { count: 0 };
        memories.set(data.key, { ...data });
        return { count: 1 };
      },
      updateManyMemory({ where, data }) {
        assert.deepEqual(where.createdBy, { not: null });
        const memory = memories.get(where.key);
        const [lat, lng] = where.OR;
        if (!memory?.createdBy || (memory.lat === lat.lat.not && memory.lng === lng.lng.not)) return { count: 0 };
        Object.assign(memory, data);
        return { count: 1 };
      },
    },
  };
}

function route(relative, body, fixture) {
  const init = body instanceof FormData ? { body } : {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  };
  return offline.runRoute(relative, new Request('http://127.0.0.1:3000/' + relative.slice(4, -9), {
    method: 'POST', ...init,
  }), fixture);
}

async function importSheet(rows, fixture, format = 'csv') {
  const columns = ['Sequence', 'Bairro', 'City', 'UF', 'CEP', 'Destination Address', 'Complemento', 'Latitude', 'Longitude'];
  const values = rows.map((input, i) => {
    const row = sheetRow(input);
    return [i + 1, row.bairro, row.city, row.uf, row.cep, row.address, row.complement, row.lat, row.lng];
  });
  const form = new FormData();
  if (format === 'xlsx') {
    const xlsx = require('xlsx');
    const book = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(book, xlsx.utils.aoa_to_sheet([columns, ...values]), 'Entregas');
    form.set('file', new File([xlsx.write(book, { type: 'buffer', bookType: 'xlsx' })], 'entregas-sinteticas.xlsx'));
  } else {
    const csv = [columns, ...values].map((line) => line
      .map((cell) => '"' + String(cell).replaceAll('"', '""') + '"').join(',')).join('\n');
    form.set('file', new File(['\uFEFF' + csv], 'entregas-sinteticas.csv', { type: 'text/csv' }));
  }
  const result = await route(importRoute, form, fixture);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

async function processImport(imported, fixture) {
  const result = await route(processRoute, imported, fixture);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return { ...result, body: { ...result.body, jobId: imported.jobId } };
}

async function upload(rows, fixture) {
  return processImport(await importSheet(rows, fixture), fixture);
}

function confirm(result, row, fixture, override = {}) {
  return route(memoryRoute, {
    address: row.original, city: row.city, jobId: result.body.jobId,
    nationalMemoryConfirmation: row.nationalMemoryConfirmation,
    ...point, ...override,
  }, fixture);
}

function exactReads(result) {
  return result.memoryCalls.filter(({ operation, args }) => operation === 'findMany' && args.where.key.startsWith === 'AM:v1:BR:');
}

function baseline(row) {
  const { nationalMemoryConfirmation, ...current } = row;
  return current;
}

test('cycle: spreadsheet import, manual correction, retry, reimport and exact reuse', async (t) => {
  configure(t);
  const { jobs, memories, fixture } = storage();
  const first = await upload([sp, { ...sp, address: 'Rua das Flores, 45' }], fixture);
  const [original, other] = first.body.rows;
  assert.match(original.nationalMemoryConfirmation.key, /^AM:v1:BR:3550308:/u);
  assert.equal(first.memoryCalls.some(({ operation }) => operation === 'createMany'), false);
  assert.equal(memories.size, 0);
  assert.equal(exactReads(first).length, 1);
  assert.notEqual(original.source, nationalSource);

  const { applyManualCoordinateToState } = offline.readModule('app/lib/manual-correction-persistence.ts');
  const manual = applyManualCoordinateToState({
    rows: first.body.rows, manualEdits: {}, idxsToApply: [0], coord: point,
  });
  assert.equal(manual.rows[0].status, 'CONFIRMADO');
  jobs.get(first.body.jobId).resultJson = { rows: manual.rows }; // Workspace/history shape after the confirmation.
  const persisted = jobs.get(first.body.jobId).resultJson.rows[0];
  const saved = await confirm(first, persisted, fixture);
  assert.deepEqual(saved.body, { ok: true, mode: 'created' });
  assert.equal(saved.memoryCalls.length, 1);
  assert.equal(memories.get(original.nationalMemoryConfirmation.key).createdBy, 'offline');
  assert.equal((await confirm(first, persisted, fixture)).body.mode, 'unchanged');
  assert.equal(memories.size, 1);

  const nearby = { ...sp, address: other.original };
  const next = await upload([sp, nearby, sp], fixture);
  assert.equal(exactReads(next).length, 1);
  assert.equal(exactReads(next)[0].args.where.key.in.length, 2);
  for (const i of [0, 2]) {
    const found = next.body.rows[i];
    assert.equal(found.source, nationalSource);
    assert.equal(found.status, 'CONFIRMADO');
    assert.deepEqual({ lat: found.lat, lng: found.lng }, point);
  }
  assert.notEqual(next.body.rows[1].source, nationalSource);
  assert.deepEqual(baseline(next.body.rows[1]), baseline(other));

  const hitsOnly = await upload([sp, sp], fixture);
  assert.deepEqual(hitsOnly.calls, []);
  assert.equal(hitsOnly.memoryCalls.length, 1);
  assert.equal(memories.size, 1);
});

test('no cross-municipality or cross-unit reuse, including homonyms and identical raw text', async (t) => {
  configure(t);
  const { fixture } = storage();
  const pe = { city: 'Trindade', uf: 'PE', cep: '', address: 'Rua das Flores, S/N, QD 3A, LT 5, Casa 2' };
  const go = { ...pe, uf: 'GO' };
  const mg = { city: 'Belo Horizonte', uf: '', cep: '', address: pe.address };
  const rj = { ...mg, city: 'Rio de Janeiro' };
  const parcel = await upload([pe, go, mg, rj, sp, { ...sp, complement: 'Entrada lateral' }], fixture);
  const refs = parcel.body.rows.map((row) => row.nationalMemoryConfirmation?.key);
  assert.match(refs[0], /^AM:v1:BR:2615607:/u);
  assert.equal(refs[1], undefined);
  assert.match(refs[2], /^AM:v1:BR:3106200:/u);
  assert.match(refs[3], /^AM:v1:BR:3304557:/u);
  assert.notEqual(refs[4], refs[5]);
  const pointPE = { lat: -7.75, lng: -40.25 };
  const pointMG = { lat: -19.91, lng: -43.93 };
  for (const [i, coords] of [[0, pointPE], [2, pointMG], [4, point]]) {
    assert.equal((await confirm(parcel, parcel.body.rows[i], fixture, coords)).body.mode, 'created');
  }

  const changed = [
    pe, go, mg, rj, sp,
    { ...pe, address: pe.address.replace('QD 3A', 'QD 4A') },
    { ...pe, address: pe.address.replace('LT 5', 'LT 6') },
    { ...pe, address: pe.address.replace('Casa 2', 'Casa 3') },
    { ...sp, address: sp.address.replace('42', '43') },
    { ...sp, address: sp.address.replace('201', '202') },
    { ...sp, address: sp.address.replace('Bloco A', 'Bloco B') },
    { ...sp, complement: 'Entrada lateral' },
  ];
  const read = await upload(changed, fixture);
  assert.deepEqual(read.body.rows.map((row, i) => row.source === nationalSource ? i : null).filter((i) => i !== null), [0, 2, 4]);
  assert.equal(read.body.rows[0].lat, pointPE.lat);
  assert.equal(read.body.rows[2].lat, pointMG.lat);
  assert.equal(read.body.rows[4].lat, point.lat);
  for (const group of read.body.workspace.importedStopGroups) {
    const hitKey = group.idxs.map((i) => read.body.rows[i]).find((row) => row.source === nationalSource)?.nationalMemoryConfirmation.key;
    if (hitKey) assert(group.idxs.every((i) => read.body.rows[i].nationalMemoryConfirmation?.key === hitKey));
  }
});

test('ambiguous, contradictory or incomplete addresses keep the normal result and issue no national proof', async (t) => {
  configure(t);
  const { fixture } = storage();
  const rows = [
    { city: 'Trindade', uf: '', cep: '' },
    { city: 'Hidrolândia', uf: '', cep: '99999000' },
    { city: 'Trindade', uf: 'PE', cep: '75380001' },
    { city: 'São Paulo', uf: 'RJ', cep: '' },
    { city: 'Sao Pualo', uf: 'SP' },
    { ...sp, cep: '123' },
    { ...sp, address: 'Rua das Flores' },
    { ...sp, address: 'Rua das Flores, S/N, QD 3A' },
    { ...sp, address: 'Rua das Flores, 42, Bloco A, Apto' },
  ];
  const imported = await importSheet(rows, fixture);
  assert.deepEqual(imported.rows.flatMap((row, i) => row.nationalMemoryImport ? [i] : []), []);
  const ignored = await processImport(imported, fixture);
  assert.equal(exactReads(ignored).length, 0);
  assert(ignored.body.rows.every((row) => !row.nationalMemoryConfirmation && row.source !== nationalSource));
  assert.equal((await confirm(ignored, ignored.body.rows[0], fixture, {
    nationalMemoryConfirmation: { key: 'AM:v1:BR:2615607:forged', index: 0, signature: 'invalid' },
  })).status, 403);
});

test('only a signed original row and its completed owned job can write, including from history', async (t) => {
  configure(t);
  const { jobs, fixture, memories } = storage();
  const imported = await importSheet([sp, { city: 'Fortaleza', cep: '60000000' }], fixture);
  const mutated = await processImport({
    ...imported, rows: [{ ...imported.rows[0], original: 'Rua das Flores, 999' }, { ...imported.rows[1], nationalMemoryImport: imported.rows[0].nationalMemoryImport }],
  }, fixture);
  assert.equal(exactReads(mutated).length, 0);
  assert(mutated.body.rows.every((row) => !row.nationalMemoryConfirmation));

  const result = await upload([sp], fixture);
  const row = result.body.rows[0];
  const ref = row.nationalMemoryConfirmation;
  const bad = [
    { address: row.original + ' , Apto 99' },
    { city: 'Campinas' },
    { jobId: mutated.body.jobId },
    { nationalMemoryConfirmation: { ...ref, index: 1 } },
    { nationalMemoryConfirmation: { ...ref, key: ref.key.replace('3550308', '3509502') } },
    { nationalMemoryConfirmation: imported.rows[0].nationalMemoryImport },
  ];
  for (const input of bad) {
    const refused = await confirm(result, row, fixture, input);
    assert.equal(refused.status, 403);
    assert.deepEqual(refused.memoryCalls, []);
  }
  assert.equal((await confirm(result, row, { ...fixture, session: null })).status, 401);
  assert.equal((await confirm(result, row, { ...fixture, session: { user: { id: 'other', role: 'ADMIN' } } })).status, 403);
  assert.equal((await confirm(result, row, fixture, { lat: 0 })).status, 400);
  jobs.get(result.body.jobId).status = 'PROCESSING';
  assert.equal((await confirm(result, row, fixture)).status, 403);
  jobs.get(result.body.jobId).status = 'DONE';
  assert.equal(memories.size, 0);
  assert.equal((await confirm(result, row, fixture)).body.mode, 'created');
});

test('independent flags, protected cities, production gates and storage failures', async (t) => {
  configure(t);
  const { fixture, memories } = storage();
  const protectedRows = [
    { city: 'Goiânia', uf: 'GO', cep: '74003010', address: 'Rua das Flores, 42' },
    { city: 'Aparecida de Goiânia', uf: 'GO', cep: '74905010', address: 'Rua das Flores, 42' },
    { city: 'Trindade', uf: 'GO', cep: '75380001', address: 'Rua das Flores, 42' },
    { city: 'Hidrolândia', uf: 'GO', cep: '75340001', address: 'Rua das Flores, 42' },
  ];
  const legacyFixture = { ...fixture, memory: { ...point, label: 'fixture', createdBy: 'offline' } };
  const enabled = await upload(protectedRows, legacyFixture);
  assert.equal(exactReads(enabled).length, 0);
  assert(enabled.body.rows.every((row) => !row.nationalMemoryConfirmation && row.source === 'MEMORY'));
  delete process.env.ROTTA_NATIONAL_MEMORY_READ;
  delete process.env.ROTTA_NATIONAL_MEMORY_WRITE;
  const disabled = await upload(protectedRows, legacyFixture);
  assert.deepEqual(enabled.body.rows, disabled.body.rows);
  assert.deepEqual(enabled.body.workspace, disabled.body.workspace);
  assert.deepEqual(enabled.calls, disabled.calls);
  assert.deepEqual(enabled.memoryCalls, disabled.memoryCalls);
  for (const result of [enabled, disabled]) {
    process.env.ROTTA_NATIONAL_MEMORY_WRITE = result === enabled ? "1" : "0";
    for (const row of result.body.rows) {
      const saved = await route(memoryRoute, { jobId: result.body.jobId, address: row.original,
        city: row.city, ...point }, fixture);
      assert.equal(saved.body.mode, 'created');
      assert(saved.memoryCalls.some(({ operation }) => operation === 'create'));
      assert(saved.memoryCalls.every(({ operation }) => operation !== 'createMany'));
    }
  }

  process.env.ROTTA_NATIONAL_MEMORY_WRITE = '1';
  const writeOnly = await upload([sp], fixture);
  assert.equal(exactReads(writeOnly).length, 0);
  const origin = writeOnly.body.rows[0];
  assert(origin.nationalMemoryConfirmation);
  const failed = await confirm(writeOnly, origin, { ...fixture, createManyMemory: () => { throw Error('offline unavailable'); } });
  assert.deepEqual(failed.body, { ok: true, mode: 'unavailable' });
  assert.equal(memories.size, 0);
  assert.equal((await confirm(writeOnly, origin, fixture)).body.mode, 'created');

  process.env.ROTTA_NATIONAL_MEMORY_WRITE = '0';
  process.env.ROTTA_NATIONAL_MEMORY_READ = '1';
  const readOnly = await upload([sp], fixture);
  assert.equal(readOnly.body.rows[0].source, nationalSource);
  const noFallback = await confirm(readOnly, readOnly.body.rows[0], fixture);
  assert.equal(noFallback.body.mode, 'disabled');
  assert.deepEqual(noFallback.memoryCalls, []);

  const readFailure = await upload([sp], { ...fixture, findMemoryMany: ({ where }) => {
    if (where.key.startsWith) throw Error('offline unavailable');
    return [];
  } });
  assert.deepEqual(baseline(readFailure.body.rows[0]), baseline(origin));

  process.env.ROTTA_NATIONAL_MEMORY_WRITE = '1';
  const localDb = process.env.DATABASE_URL;
  for (const [mode, url] of [
    ['production', localDb],
    ['development', 'postgresql://fixture:fixture@remote.invalid/rotta_local_dev'],
    ['development', localDb + '&host=remote.invalid'],
  ]) {
    process.env.NODE_ENV = mode;
    process.env.DATABASE_URL = url;
    const blocked = await upload([sp], fixture);
    assert.deepEqual(blocked.body.rows[0], baseline(origin));
    assert.equal(exactReads(blocked).length, 0);
    assert.equal((await confirm(writeOnly, origin, fixture)).body.mode, 'disabled');
  }
});

test('concurrent duplicate and contradictory confirmations keep one record and quarantine a conflict', async (t) => {
  configure(t);
  const { fixture, memories } = storage();
  const first = await upload([sp], fixture);
  const row = first.body.rows[0];
  const key = row.nationalMemoryConfirmation.key;
  const { saveNationalManualMemory } = offline.readModule('app/lib/national-memory-confirmation.ts');
  const delegate = { createMany: async (args) => fixture.createManyMemory(args), updateMany: async (args) => fixture.updateManyMemory(args) };
  const data = { key, ...point, createdBy: 'offline' };
  assert.deepEqual((await Promise.all([
    saveNationalManualMemory(delegate, data), saveNationalManualMemory(delegate, data),
  ])).sort(), ['created', 'unchanged']);
  assert.equal(memories.size, 1);
  assert.deepEqual((await Promise.all([
    saveNationalManualMemory(delegate, { ...data, lat: -23.6 }),
    saveNationalManualMemory(delegate, { ...data, lat: -23.7 }),
  ])).sort(), ['conflict', 'unchanged']);
  assert.equal(memories.get(key).createdBy, null);
  assert.equal((await confirm(first, row, fixture)).body.mode, 'unchanged');
  assert.notEqual((await upload([sp], fixture)).body.rows[0].source, nationalSource);
  assert.equal(memories.size, 1);
});


test('national mesh covers the complete catalog and checks polygons, holes and the boundary margin', () => {
  const { readFileSync, statSync, openSync, readSync, closeSync } = require('node:fs');
  const { gunzipSync } = require('node:zlib');
  const asset = 'data/localfirst/shopee-gps-municipalities/municipalities';
  const { municipalities } = offline.readModule('app/lib/national-address-memory.ts');
  const { assessNationalShopeeGps } = offline.readModule('app/lib/shopee-gps-national-territory.ts');
  const index = JSON.parse(readFileSync(asset + '.json', 'utf8'));
  assert.equal(municipalities.length, 5571);
  assert.equal(Object.keys(index.municipalities).length, municipalities.length);
  assert(municipalities.every(({ code }) => Object.hasOwn(index.municipalities, code)));
  let cursor = 0;
  for (const [offset, length] of Object.values(index.municipalities).sort((a, b) => a[0] - b[0])) {
    assert.equal(offset, cursor);
    assert(length > 0);
    cursor += length;
  }
  assert.equal(cursor, statSync(asset + '.pack').size);

  const spCode = '3550308';
  const [offset, length, west, south, east, north] = index.municipalities[spCode];
  const fd = openSync(asset + '.pack', 'r');
  const block = Buffer.alloc(length);
  try { assert.equal(readSync(fd, block, 0, length, offset), length); }
  finally { closeSync(fd); }
  const shape = gunzipSync(block);
  const lng = shape.readInt32LE(8) / index.scale;
  const lat = shape.readInt32LE(12) / index.scale;
  assert.equal(assessNationalShopeeGps(spCode, lat, lng).position, undefined);
  const outsidePolygon = { lat: -23.46, lng: -46.53 }; // Guarulhos, inside the São Paulo rectangular envelope.
  assert(outsidePolygon.lng > west && outsidePolygon.lng < east && outsidePolygon.lat > south && outsidePolygon.lat < north);
  assert.equal(assessNationalShopeeGps(spCode, outsidePolygon.lat, outsidePolygon.lng).reason, 'CITY_CONFLICT');
  const corumba = municipalities.find(({ name, uf }) => name === 'Corumbá' && uf === 'MS');
  const ladario = municipalities.find(({ name, uf }) => name === 'Ladário' && uf === 'MS');
  assert(assessNationalShopeeGps(ladario.code, -19.008, -57.605).position);
  assert.equal(assessNationalShopeeGps(corumba.code, -19.008, -57.605).reason, 'CITY_CONFLICT');
  assert.equal(assessNationalShopeeGps('0', -23.55, -46.63).reason, 'CITY_UNVERIFIED');
});

test('Shopee national uses the existing processing route in multiple states without national memory or HERE', async (t) => {
  configure(t);
  process.env.ROTTA_SHOPEE_GPS_NATIONAL = '1';
  process.env.ROTTA_NATIONAL_MEMORY_READ = process.env.ROTTA_NATIONAL_MEMORY_WRITE = '0';
  const { fixture } = storage();
  const cities = [
    ['São Paulo', '', -23.55052, -46.63331],
    ['Manaus', 'AM', -3.11903, -60.02173],
    ['Recife', 'PE', -8.04756, -34.87696],
    ['Curitiba', 'PR', -25.42840, -49.27330],
    ['Macapá', 'AP', 0, -51.0694],
    ['Porto Alegre', 'RS', -30.0346, -51.2177],
    ['Brasília', 'DF', -15.7939, -47.8828],
    ['Trindade', 'PE', -7.7632, -40.2627],
    ['Hidrolândia', 'CE', -4.4084, -40.4067],
    ['Bom Jesus', 'PI', -9.0745, -44.3574],
    ['Bom Jesus', 'RS', -28.6681, -50.4271],
  ];
  const input = cities.map(([city, uf, lat, lng]) => ({ city, uf, lat, lng, address: 'Rua das Flores, 42', cep: '' }));
  const imported = await importSheet(input, fixture, 'xlsx');
  assert.equal(imported.rows[7].shopeeGpsUf, 'PE');
  const result = await processImport(imported, fixture);
  assert.deepEqual(exactReads(result), []);
  assert.deepEqual(result.body.rows.slice(-2).map((row) => row.city), ['Bom Jesus/PI', 'Bom Jesus/RS']);
  assert.deepEqual(result.body.workspace.importedStopGroups, []);
  result.body.rows.forEach((row, index) => {
    assert.equal(row.source, 'SHOPEE_GPS', cities[index].join('/'));
    assert.equal(row.status, 'OK');
    assert.equal(row.locationResolved, true);
    assert.equal(row.shopeeGpsQuality, 'CITY_ONLY');
    assert.equal(row.shopeeGpsValidation, 'ACCEPTED');
    assert.equal(row.decisionReason, 'SHOPEE_GPS_BAIRRO_UNVERIFIED_APPROXIMATE');
    assert.deepEqual([row.lat, row.lng], cities[index].slice(2));
    assert.equal(row.nationalMemoryConfirmation, undefined);
  });
  assert(result.calls.every(({ endpoint }) => endpoint === 'gemini'));
  assert(!result.memoryCalls.some(({ operation }) => ['create', 'createMany', 'upsert'].includes(operation)));
});

test('national Shopee refuses bad, swapped, foreign and ambiguous points and keeps existing fallbacks', async (t) => {
  configure(t);
  process.env.ROTTA_SHOPEE_GPS_NATIONAL = '1';
  process.env.ROTTA_NATIONAL_MEMORY_READ = process.env.ROTTA_NATIONAL_MEMORY_WRITE = '0';
  const { fixture } = storage();
  const row = { city: 'Curitiba', uf: 'PR', lat: -25.42840, lng: -49.27330, cep: '', address: 'Rua das Flores, 42' };
  const inputs = [
    { ...row, lat: '', lng: '' }, { ...row, lat: '', lng: 80 }, { ...row, lat: 'NaN' },
    { ...row, lat: -91 }, { ...row, lat: 0, lng: 0 }, { ...row, lat: row.lng, lng: row.lat },
    { ...row, lat: -23.55052, lng: -46.63331 }, { ...row, uf: 'SP' },
    { ...row, city: 'Bom Jesus', uf: '', lat: -9.0745, lng: -44.3574 },
    { ...row, city: 'Bom Jesus', uf: 'RS', lat: -9.0745, lng: -44.3574 },
  ];
  const baseline = await upload(inputs.map((r) => ({ ...r, lat: '', lng: '' })), fixture);
  const rejected = await upload(inputs, fixture);
  assert.deepEqual(rejected.body.rows, baseline.body.rows);
  assert.deepEqual(rejected.body.workspace, baseline.body.workspace);
  assert(rejected.calls.some(({ endpoint }) => endpoint === 'geocode'));
  const goPointForPe = await upload([{ ...row, city: 'Trindade', uf: 'PE', lat: -16.65, lng: -49.50 }], fixture);
  assert.notEqual(goPointForPe.body.rows[0].source, 'SHOPEE_GPS');
});

test('national Shopee and manual IBGE run independently and together with manual priority', async (t) => {
  configure(t);
  const { fixture, memories } = storage();
  const sheetPoint = { lat: -23.55052, lng: -46.63331 };
  const row = { ...sp, ...sheetPoint };
  process.env.ROTTA_SHOPEE_GPS_NATIONAL = '1';
  const first = await upload([row], fixture);
  const delivery = first.body.rows[0];
  assert.equal(delivery.source, 'SHOPEE_GPS');
  assert.equal(delivery.status, 'OK');
  assert.deepEqual({ lat: delivery.lat, lng: delivery.lng }, sheetPoint);
  assert.equal(memories.size, 0);
  const { applyManualCoordinateToState } = offline.readModule('app/lib/manual-correction-persistence.ts');
  const corrected = applyManualCoordinateToState({ rows: first.body.rows, manualEdits: {}, idxsToApply: [0], coord: point });
  assert.equal(corrected.rows[0].status, 'CONFIRMADO');
  assert.equal((await confirm(first, corrected.rows[0], fixture)).body.mode, 'created');
  const key = delivery.nationalMemoryConfirmation.key;

  for (const gpsFlag of ['0', '1']) {
    process.env.ROTTA_SHOPEE_GPS_NATIONAL = gpsFlag;
    const again = await upload([row], fixture);
    assert.equal(again.body.rows[0].source, nationalSource);
    assert.equal(again.body.rows[0].status, 'CONFIRMADO');
    assert.deepEqual({ lat: again.body.rows[0].lat, lng: again.body.rows[0].lng }, point);
    assert.deepEqual(again.calls, []);
    assert.equal(exactReads(again).length, 1);
    assert.deepEqual(memories.get(key), { key, ...point, createdBy: 'offline' });
  }

  process.env.ROTTA_NATIONAL_MEMORY_READ = process.env.ROTTA_NATIONAL_MEMORY_WRITE = '0';
  const legacy = await upload([row], { ...fixture, memory: { ...point, createdBy: 'offline', label: 'manual legacy' } });
  assert.equal(legacy.body.rows[0].source, 'MEMORY');
  assert.deepEqual({ lat: legacy.body.rows[0].lat, lng: legacy.body.rows[0].lng }, point);
  assert.equal(memories.size, 1);
});

test('four Goiás cities preserve complete GPS results, grouped row order and Circuit CSV', async (t) => {
  configure(t);
  Object.assign(process.env, { NODE_ENV: 'production', ROTTA_LOCAL_DEV: '0', DATABASE_URL: 'postgresql://stub:stub@production.invalid/fake' });
  const { fixture } = storage();
  process.env.ROTTA_NATIONAL_MEMORY_READ = process.env.ROTTA_NATIONAL_MEMORY_WRITE = '0';
  const rows = [
    { city: 'Goiânia', lat: -16.671, lng: -49.281 },
    { city: 'Aparecida de Goiânia', lat: -16.83234, lng: -49.22156 },
    { city: 'Trindade', lat: -16.651, lng: -49.501 },
    { city: 'Hidrolândia', lat: -17.006916, lng: -49.21964 },
  ].flatMap((item) => [{ ...item, uf: 'GO', cep: '', address: 'Rua das Flores, 42' }, { ...item, uf: 'GO', cep: '', address: 'Rua das Flores, 42' }]);
  const forCircuit = async (body) => {
    const exported = await offline.readModule('app/api/export/route.ts').POST(new Request('http://127.0.0.1/api/export', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rows: body.rows }),
    }));
    assert.equal(exported.status, 200);
    return exported.text();
  };
  const disabledImport = await importSheet(rows, fixture);
  const disabled = await processImport(disabledImport, fixture);
  process.env.ROTTA_SHOPEE_GPS_NATIONAL = process.env.ROTTA_NATIONAL_MEMORY_READ = process.env.ROTTA_NATIONAL_MEMORY_WRITE = '1';
  const enabledImport = await importSheet(rows, fixture);
  assert.deepEqual(enabledImport.rows, disabledImport.rows);
  const enabled = await processImport(enabledImport, fixture);
  assert.deepEqual(enabled.body.rows, disabled.body.rows);
  assert.deepEqual(enabled.body.workspace, disabled.body.workspace);
  assert.deepEqual(enabled.calls, disabled.calls);
  assert.deepEqual(enabled.memoryCalls, disabled.memoryCalls);
  assert.deepEqual(exactReads(enabled), []);
  for (const result of [enabled, disabled]) {
    process.env.ROTTA_NATIONAL_MEMORY_WRITE = result === enabled ? '1' : '0';
    for (const row of result.body.rows.filter((_, i) => i % 2 === 0)) {
      const saved = await route(memoryRoute, { jobId: result.body.jobId, address: row.original, city: row.city, ...point }, fixture);
      assert.equal(saved.status, 200);
      assert.equal(saved.body.mode, 'created');
      assert(saved.memoryCalls.some(({ operation }) => operation === 'create'));
      assert(saved.memoryCalls.every(({ operation }) => operation !== 'createMany'));
    }
  }
  assert.equal(enabled.body.workspace.importedStopGroups.length, 4);
  assert(enabled.body.rows.every((r) => r.source === 'SHOPEE_GPS'));
  const exported = await forCircuit(enabled.body);
  assert.equal(exported, await forCircuit(disabled.body));
  assert.deepEqual(exported.split('\n').slice(1).map((line) => line.split(',')[0]), rows.map((_, i) => String(i + 1)));
});



test('geometric SPX witnesses from 17 municipalities verify the margin and legacy fallbacks', async (t) => {
  configure(t);
  process.env.ROTTA_SHOPEE_GPS_NATIONAL = '1';
  process.env.ROTTA_NATIONAL_MEMORY_READ = process.env.ROTTA_NATIONAL_MEMORY_WRITE = '0';
  const { fixture } = storage();
  const { loadScenarios, areaSample, distanceToBoundary } = require('./helpers/national-gps-geometry.cjs');
  const { assessNationalShopeeGps, isInsideNationalMunicipality } = offline.readModule('app/lib/shopee-gps-national-territory.ts');
  const scenarios = loadScenarios();
  const expected = [];
  const records = [];
  const transitions = [];
  const smallCities = [];
  for (const scenario of scenarios) {
    const { code, name, uf, rings, center, border } = scenario;
    const ok = ({ lat, lng }) => !!assessNationalShopeeGps(code, lat, lng).position;
    for (const [label, point, gps] of [
      ['interior', center, true], ['divisa', border.on, false], ['80m', border.near, false],
      ['124m', border.below, false], ['126m', border.above, true], ['exterior', border.outside, false],
    ]) {
      assert.equal(ok(point), gps, name + '/' + uf + ' ' + label);
      expected.push({ name, uf, label, gps, point });
      records.push({ city: name, uf, cep: '', lat: point.lat, lng: point.lng, address: 'Rua de Teste, ' + expected.length });
    }
    assert(isInsideNationalMunicipality(code, border.near.lat, border.near.lng));
    let rejected = 124, accepted = 126;
    for (let i = 0; i < 13; i++) {
      const target = (rejected + accepted) / 2;
      const [lng, lat] = border.pointAt(target);
      if (ok({ lat, lng })) accepted = target;
      else rejected = target;
    }
    const switchDistance = distanceToBoundary(rings, border.pointAt(accepted));
    assert(Math.abs(switchDistance - 125) < 1, name + ': ' + switchDistance);
    transitions.push(switchDistance);
    if (scenario.small) {
      const sample = areaSample(rings, scenario.bounds, ok);
      assert(sample.accepted > 0, name + ' should retain eligible interior');
      smallCities.push({ city: name, pct: sample.pct, clearanceM: +center.clearance.toFixed(0), samples: sample.inside });
    }
  }

  const workbook = await importSheet(records, fixture, 'xlsx');
  const result = await processImport(workbook, fixture);
  assert.equal(result.body.rows.length, expected.length);
  result.body.rows.forEach((row, index) => {
    const { name, label, gps, point } = expected[index];
    assert.equal(row.source === 'SHOPEE_GPS', gps, name + ' ' + label);
    if (gps) {
      assert.equal(row.status, 'OK');
      assert.deepEqual({ lat: row.lat, lng: row.lng }, { lat: point.lat, lng: point.lng });
    }
  });

  const withheld = records.filter((_, i) => !expected[i].gps);
  const withoutSheetPoint = await upload(withheld.map((row) => ({ ...row, lat: '', lng: '' })), fixture);
  const noGpsRows = result.body.rows.filter((_, i) => !expected[i].gps);
  // Homonyms of Goiás preserve raw sheet diagnostics in the existing response.
  const operationalResult = ({ sequence, latFromSheet, lngFromSheet, shopeeGpsRecoveryRejectedReason, ...row }) => row;
  assert.deepEqual(noGpsRows.map(operationalResult),
    withoutSheetPoint.body.rows.map(operationalResult));
  console.log('NATIONAL_GEOMETRY', JSON.stringify({
    cities: scenarios.length, rows: records.length, accepted: expected.filter(({ gps }) => gps).length,
    fallback: withheld.length, smallCities, transitionMeters: [Math.min(...transitions), Math.max(...transitions)].map((m) => +m.toFixed(2)),
  }));
});

test('production flags stay explicit and independent and keep the experimental pilot local', async (t) => {
  configure(t);
  Object.assign(process.env, {
    NODE_ENV: 'production', ROTTA_LOCAL_DEV: '0',
    DATABASE_URL: 'postgresql://stub:stub@production.invalid/fake',
    ROTTA_NATIONAL_MEMORY_READ_PILOT: '1', ROTTA_NATIONAL_MEMORY_PILOT_IBGE: '3550308',
  });
  const { fixture, memories } = storage();
  const { getNationalMemoryReadPilotCodes } = offline.readModule('app/lib/national-memory-pilot.ts');
  assert.equal(getNationalMemoryReadPilotCodes(), null);
  const pilot = await route('app/api/address-memory/pilot/route.ts', { rows: [] }, fixture);
  assert.equal(pilot.status, 404);

  delete process.env.ROTTA_NATIONAL_MEMORY_READ;
  delete process.env.ROTTA_NATIONAL_MEMORY_WRITE;
  const defaults = await upload([sp], fixture);
  assert.equal(defaults.body.rows[0].nationalMemoryConfirmation, undefined);
  assert.deepEqual(exactReads(defaults), []);

  const originalSecret = process.env.NEXTAUTH_SECRET;
  process.env.ROTTA_NATIONAL_MEMORY_READ = process.env.ROTTA_NATIONAL_MEMORY_WRITE = '1';
  delete process.env.NEXTAUTH_SECRET;
  const noSecret = await upload([sp], fixture);
  assert.deepEqual(noSecret.body.rows, defaults.body.rows);
  assert.deepEqual(exactReads(noSecret), []);
  process.env.NEXTAUTH_SECRET = originalSecret;

  process.env.ROTTA_NATIONAL_MEMORY_READ = '0';
  const writeOnly = await upload([sp], fixture);
  const row = writeOnly.body.rows[0];
  assert(row.nationalMemoryConfirmation);
  assert.deepEqual(exactReads(writeOnly), []);
  assert.equal((await confirm(writeOnly, row, { ...fixture, session: null })).status, 401);
  assert.equal((await confirm(writeOnly, row, { ...fixture, session: { user: { id: 'wrong-owner', role: 'ADMIN' } } })).status, 403);
  assert.equal((await confirm(writeOnly, row, fixture, { city: 'Campinas' })).status, 403);
  assert.equal(memories.size, 0);
  assert.equal((await confirm(writeOnly, row, fixture)).body.mode, 'created');

  process.env.ROTTA_NATIONAL_MEMORY_READ = '1';
  process.env.ROTTA_NATIONAL_MEMORY_WRITE = '0';
  const readOnly = await upload([sp], fixture);
  assert.equal(readOnly.body.rows[0].source, nationalSource);
  assert.equal(exactReads(readOnly).length, 1);
  assert.deepEqual(await confirm(readOnly, readOnly.body.rows[0], fixture).then(({ body, memoryCalls }) => ({ body, memoryCalls })),
    { body: { ok: true, mode: 'disabled' }, memoryCalls: [] });
});

test('production blocks a signed foreign pin on write and read while GPS and manual memory stay independent', async (t) => {
  configure(t);
  Object.assign(process.env, {
    NODE_ENV: 'production', ROTTA_LOCAL_DEV: '0',
    DATABASE_URL: 'postgresql://stub:stub@production.invalid/fake',
    ROTTA_SHOPEE_GPS_NATIONAL: '1',
  });
  const { fixture, memories } = storage();
  const { loadScenarios } = require('./helpers/national-gps-geometry.cjs');
  const scenarios = loadScenarios();
  const saoPaulo = scenarios.find(({ name }) => name === 'São Paulo');
  const sorocaba = scenarios.find(({ name }) => name === 'Sorocaba');
  const sheetRow = { ...sp, cep: '', lat: saoPaulo.center.lat, lng: saoPaulo.center.lng };
  const first = await upload([sheetRow], fixture);
  const row = first.body.rows[0];
  assert.equal(row.source, 'SHOPEE_GPS');
  assert.equal(memories.size, 0);
  assert(first.memoryCalls.every(({ operation }) => operation !== 'createMany'));

  const foreign = { lat: sorocaba.center.lat, lng: sorocaba.center.lng };
  const refused = await confirm(first, row, fixture, foreign);
  assert.deepEqual(refused.body, { ok: true, mode: 'territory_unverified' });
  assert.deepEqual(refused.memoryCalls, []);

  const key = row.nationalMemoryConfirmation.key;
  memories.set(key, { key, ...foreign, createdBy: 'offline' });
  const fallback = await upload([sheetRow], fixture);
  assert.equal(fallback.body.rows[0].source, 'SHOPEE_GPS');
  assert.equal(exactReads(fallback).length, 1);
  memories.delete(key);

  // The 125 m policy remains GPS-only. A user can confirm a real interior pin at 80 m.
  const corrected = saoPaulo.border.near;
  const { applyManualCoordinateToState } = offline.readModule('app/lib/manual-correction-persistence.ts');
  const manual = applyManualCoordinateToState({ rows: first.body.rows, manualEdits: {}, idxsToApply: [0], coord: corrected });
  assert.equal(manual.rows[0].status, 'CONFIRMADO');
  assert.equal((await confirm(first, manual.rows[0], fixture, corrected)).body.mode, 'created');

  for (const gps of ['1', '0']) {
    process.env.ROTTA_SHOPEE_GPS_NATIONAL = gps;
    const reimported = await upload([sheetRow], fixture);
    const selected = reimported.body.rows[0];
    assert.equal(selected.source, nationalSource);
    assert.deepEqual({ lat: selected.lat, lng: selected.lng }, corrected);
    assert.deepEqual(reimported.calls, []);
    assert.equal(exactReads(reimported).length, 1);
  }

  process.env.ROTTA_SHOPEE_GPS_NATIONAL = '1';
  const sameAddressAnotherCity = await upload([{ ...sheetRow, city: 'Sorocaba', lat: foreign.lat, lng: foreign.lng }], fixture);
  assert.equal(sameAddressAnotherCity.body.rows[0].source, 'SHOPEE_GPS');
  assert.notEqual(sameAddressAnotherCity.body.rows[0].nationalMemoryConfirmation.key, key);

  process.env.ROTTA_NATIONAL_MEMORY_READ = process.env.ROTTA_NATIONAL_MEMORY_WRITE = '0';
  const gpsOnly = await upload([sheetRow], fixture);
  assert.equal(gpsOnly.body.rows[0].source, 'SHOPEE_GPS');
  assert.deepEqual(exactReads(gpsOnly), []);
  process.env.ROTTA_SHOPEE_GPS_NATIONAL = '0';
  const off = await upload([sheetRow], fixture);
  const original = await upload([{ ...sheetRow, lat: '', lng: '' }], fixture);
  assert.deepEqual(off.body.rows, original.body.rows);
  assert.deepEqual(off.body.workspace, original.body.workspace);
  assert.equal(memories.size, 1);
});
