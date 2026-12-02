const assert = require('node:assert/strict');
const fs = require('node:fs');
const { gunzipSync } = require('node:zlib');
const { join } = require('node:path');
const pointInPolygon = require('@turf/boolean-point-in-polygon').default;

const asset = join(__dirname, '../../data/localfirst/shopee-gps-municipalities/municipalities');
const codeCatalog = require('../../experiments/national-address-memory/municipalities.json').municipalities;
const wanted = [
  ['São Paulo', 'SP'], ['Rio de Janeiro', 'RJ'], ['Campinas', 'SP'], ['Sorocaba', 'SP'],
  ['Belo Horizonte', 'MG'], ['Curitiba', 'PR'], ['Salvador', 'BA'], ['Recife', 'PE'],
  ['Fortaleza', 'CE'], ['Manaus', 'AM'], ['Bom Jesus', 'PI'], ['Bom Jesus', 'RS'],
  ['Trindade', 'PE'], ['Hidrolândia', 'CE'], ['Santa Cruz de Minas', 'MG'],
  ['Águas de São Pedro', 'SP'], ['Ladário', 'MS'],
];
const smallCities = new Set(['Santa Cruz de Minas', 'Águas de São Pedro', 'Ladário']);

function readRings(fd, [offset, size], scale) {
  const compressed = Buffer.alloc(size);
  assert.equal(fs.readSync(fd, compressed, 0, size, offset), size);
  const bytes = gunzipSync(compressed);
  const ringCount = bytes.readInt32LE();
  const rings = [];
  let cursor = 4;
  for (let ring = 0; ring < ringCount; ring++) {
    const points = bytes.readInt32LE(cursor);
    cursor += 4;
    const coordinates = [];
    let x = 0;
    let y = 0;
    for (let i = 0; i < points; i++, cursor += 8) {
      x += bytes.readInt32LE(cursor);
      y += bytes.readInt32LE(cursor + 4);
      coordinates.push([x / scale, y / scale]);
    }
    rings.push(coordinates);
  }
  assert.equal(cursor, bytes.length);
  return rings;
}

function asPoint([lng, lat]) {
  return { lat, lng };
}

function contains(rings, point) {
  return rings.reduce((inside, ring) => {
    const hit = pointInPolygon(point, { type: 'Polygon', coordinates: [ring] }, { ignoreBoundary: true });
    return inside !== hit;
  }, false);
}

// Independent local tangent metric on WGS84. Over a 125 m neighborhood the
// variation in the scale factors is negligible compared with mesh rounding.
function metersPerDegree(latitude) {
  const rads = Math.PI / 180;
  const sin = Math.sin(latitude * rads);
  const eccentricitySquared = 0.0066943799901413165;
  const radius = 6_378_137;
  const w = Math.sqrt(1 - eccentricitySquared * sin * sin);
  return [
    radius / w * Math.cos(latitude * rads) * rads,
    radius * (1 - eccentricitySquared) / (w * w * w) * rads,
  ];
}

function distanceToBoundary(rings, [x, y]) {
  const [mx, my] = metersPerDegree(y);
  let minimum = Infinity;
  for (const ring of rings) {
    for (let i = 1; i < ring.length; i++) {
      const [a, b] = [ring[i - 1], ring[i]];
      const ax = (a[0] - x) * mx;
      const ay = (a[1] - y) * my;
      const dx = (b[0] - a[0]) * mx;
      const dy = (b[1] - a[1]) * my;
      const fromA = ax * dx + ay * dy;
      const length2 = dx ** 2 + dy ** 2;
      const t = length2 ? Math.max(0, Math.min(1, -fromA / length2)) : 0;
      minimum = Math.min(minimum, (ax + t * dx) ** 2 + (ay + t * dy) ** 2);
    }
  }
  return Math.sqrt(minimum);
}

function interiorWitness(rings, [west, south, east, north]) {
  let best;
  let clearance = 0;
  for (let i = 0; i < 11; i++) {
    for (let j = 0; j < 11; j++) {
      const point = [west + (i + .5) / 11 * (east - west), south + (j + .5) / 11 * (north - south)];
      if (!contains(rings, point)) continue;
      const distance = distanceToBoundary(rings, point);
      if (distance > clearance) {
        best = point;
        clearance = distance;
      }
    }
  }
  assert(best && clearance > 250, 'No safely interior witness');
  return { ...asPoint(best), clearance };
}

function boundaryWitness(rings) {
  const segments = [];
  for (const ring of rings) {
    for (let i = 1; i < ring.length; i++) {
      const [a, b] = [ring[i - 1], ring[i]];
      const middle = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const [mx, my] = metersPerDegree(middle[1]);
      const dx = (b[0] - a[0]) * mx;
      const dy = (b[1] - a[1]) * my;
      const length = Math.hypot(dx, dy);
      if (length > 30) segments.push({ middle, length, normal: [-dy / length / mx, dx / length / my] });
    }
  }

  for (const { middle, length, normal } of segments.sort((a, b) => b.length - a.length).slice(0, 160)) {
    for (const side of [1, -1]) {
      const pointAt = (distance) => middle.map((value, i) => value + distance * side * normal[i]);
      const points = [0, 80, 124, 126, 200, -200].map(pointAt);
      if (!points.slice(1, 5).every((point) => contains(rings, point)) || contains(rings, points[5])) continue;
      if (!points.every((point, i) => Math.abs(distanceToBoundary(rings, point) - [0, 80, 124, 126, 200, 200][i]) < .04)) continue;
      return { on: asPoint(points[0]), near: asPoint(points[1]), below: asPoint(points[2]), above: asPoint(points[3]),
        far: asPoint(points[4]), outside: asPoint(points[5]), pointAt };
    }
  }
  assert.fail('No isolated boundary segment for geometric checks');
}

function areaSample(rings, bounds, assess) {
  const [west, south, east, north] = bounds;
  let inside = 0;
  let accepted = 0;
  for (let i = 0; i < 41; i++) {
    for (let j = 0; j < 41; j++) {
      const point = [west + (i + .5) / 41 * (east - west), south + (j + .5) / 41 * (north - south)];
      if (!contains(rings, point)) continue;
      inside++;
      if (assess(asPoint(point))) accepted++;
    }
  }
  return { inside, accepted, pct: +(100 * accepted / inside).toFixed(1) };
}

function loadScenarios() {
  const manifest = JSON.parse(fs.readFileSync(asset + '.json', 'utf8'));
  const fd = fs.openSync(asset + '.pack', 'r');
  try {
    return wanted.map(([name, uf]) => {
      const [code] = codeCatalog.find(([, city, state]) => city === name && state === uf);
      const block = manifest.municipalities[code];
      const rings = readRings(fd, block, manifest.scale);
      const bounds = block.slice(2);
      return { code, name, uf, rings, bounds, small: smallCities.has(name), center: interiorWitness(rings, bounds), border: boundaryWitness(rings) };
    });
  } finally {
    fs.closeSync(fd);
  }
}

async function benchmark(scenarios) {
  assert.equal(typeof globalThis[Symbol.for('rotta.offline.block')], 'function', 'Preload the offline guard');
  assert.equal(typeof global.gc, 'function', 'Start with --expose-gc');
  const { createOfflineProcess } = require('./process-offline.cjs');
  const { assessNationalShopeeGps } = createOfflineProcess().readModule('app/lib/shopee-gps-national-territory.ts');
  // Input generation is outside both the timed region and RAM deltas.
  const pool = scenarios.flatMap(({ code, center, border }) => [
    [code, center, true], [code, border.far, true], [code, border.near, false], [code, border.outside, false],
  ]);
  const opens = { manifest: 0, pack: 0 };
  const readFile = fs.readFileSync;
  const open = fs.openSync;
  fs.readFileSync = function (file, ...args) {
    if (String(file).endsWith('shopee-gps-municipalities\\municipalities.json') ||
        String(file).endsWith('shopee-gps-municipalities/municipalities.json')) opens.manifest++;
    return readFile.call(this, file, ...args);
  };
  fs.openSync = function (file, ...args) {
    if (String(file).endsWith('municipalities.pack')) opens.pack++;
    return open.call(this, file, ...args);
  };
  const before = () => {
    global.gc();
    const { rss, heapUsed, arrayBuffers } = process.memoryUsage();
    return { rss, heapUsed, arrayBuffers };
  };
  const checks = (size) => {
    let good = 0;
    for (let i = 0; i < size; i++) {
      const [code, p, expected] = pool[i % pool.length];
      const matched = !!assessNationalShopeeGps(code, p.lat, p.lng).position;
      if (matched === expected) good++;
    }
    assert.equal(good, size);
  };

  try {
    const baseline = before();
    let start = performance.now();
    checks(1);
    const firstMs = performance.now() - start;
    start = performance.now();
    checks(pool.length);
    const allMs = performance.now() - start;
    const warmed = before();
    const coldOpens = { ...opens };
    const batches = [80, 200, 500].map((size) => {
      const repetitions = [];
      for (let n = 0; n < 7; n++) {
        const started = performance.now();
        checks(size);
        repetitions.push(performance.now() - started);
      }
      const sorted = repetitions.sort((a, b) => a - b);
      return { size, medianMs: +sorted[3].toFixed(2), maxMs: +sorted[6].toFixed(2), repetitions: sorted.length };
    });
    const concurrentStarted = performance.now();
    await Promise.all([0, 17, 32, 51].map(async (offset) => {
      for (let i = 0; i < 200; i++) {
        await Promise.resolve();
        const [code, point, expected] = pool[(i + offset) % pool.length];
        assert.equal(!!assessNationalShopeeGps(code, point.lat, point.lng).position, expected);
      }
    }));
    const concurrentMs = performance.now() - concurrentStarted;
    const finished = before();
    assert.equal(coldOpens.manifest, 1);
    assert.equal(coldOpens.pack, scenarios.length);
    assert.deepEqual(opens, coldOpens);
    return {
      platform: process.platform, node: process.version, municipalities: scenarios.length,
      cold: { firstMs: +firstMs.toFixed(2), poolMsAfterFirst: +allMs.toFixed(2), ...coldOpens },
      retainedBytes: Object.fromEntries(Object.keys(baseline).map((key) => [key, warmed[key] - baseline[key]])),
      bytesAfterWarmBatches: Object.fromEntries(Object.keys(warmed).map((key) => [key, finished[key] - warmed[key]])),
      warmOpens: 0, batches, interleavedBatches: { number: 4, size: 200, totalMs: +concurrentMs.toFixed(2), reloads: 0 },
    };
  } finally {
    fs.readFileSync = readFile;
    fs.openSync = open;
  }
}

module.exports = { loadScenarios, areaSample, distanceToBoundary, benchmark };

if (require.main === module) {
  benchmark(loadScenarios()).then((result) => console.log(JSON.stringify(result, null, 2))).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
