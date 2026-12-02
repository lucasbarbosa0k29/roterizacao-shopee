// Loads private process functions without adding exports to a Next.js route.
// Run only in an isolated test process. No .env file is loaded and all I/O to
// providers/Prisma is intercepted. Provider fixtures stay outside the repo.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const recordMock = (provider) => globalThis[Symbol.for('rotta.offline.mock')]?.(provider);

function createOfflineProcess({ root = process.cwd(), overlay = null, sourceOverrides = {} } = {}) {
  const ts = require(path.join(root, 'node_modules/typescript'));
  const cache = new Map();
  let fixture = {};
  let calls = [];
  let memoryCalls = [];
  const noop = async () => {};
  const prisma = {
    user: { findUnique: async () => ({ id: 'offline', role: 'ADMIN' }) },
    importJob: {
      create: async (args) => fixture.jobs?.create(args) ?? { id: 'offline' },
      findUnique: async (args) => fixture.jobs?.findUnique(args) ?? null,
      findFirst: async (args) => fixture.jobs?.findFirst(args) ?? null,
      updateMany: async (args) => fixture.jobs?.updateMany(args) ?? { count: 0 },
      update: async (args) => fixture.jobs?.update(args),
    },
    addressMemory: {
      findUnique: async (args) => {
        memoryCalls.push({ operation: 'findUnique', args });
        return fixture.memory || null;
      },
      findMany: async (args) => {
        memoryCalls.push({ operation: 'findMany', args });
        return fixture.findMemoryMany ? fixture.findMemoryMany(args) : [];
      },
      update: async (args) => {
        memoryCalls.push({ operation: 'update', args });
        return {};
      },
      create: async (args) => {
        memoryCalls.push({ operation: 'create', args });
        return fixture.createMemory?.(args) ?? {};
      },
      createMany: async (args) => {
        memoryCalls.push({ operation: 'createMany', args });
        if (!fixture.createManyMemory) throw new Error('Unexpected national memory write');
        return fixture.createManyMemory(args);
      },
      updateMany: async (args) => {
        memoryCalls.push({ operation: 'updateMany', args });
        if (!fixture.updateManyMemory) throw new Error('Unexpected national memory update');
        return fixture.updateManyMemory(args);
      },
      upsert: async (args) => {
        memoryCalls.push({ operation: 'upsert', args });
        throw new Error('Unexpected memory write');
      },
    },
  };
  for (const model of Object.values(prisma)) {
    for (const [method, execute] of Object.entries(model)) {
      model[method] = (...args) => {
        recordMock('Prisma');
        return execute(...args);
      };
    }
  }
  prisma.$transaction = async (operations) => {
    recordMock('Prisma');
    return Promise.all(operations);
  };
  const mocks = {
    '@/app/lib/prisma': { prisma },
    '@/app/lib/admin-observability': { incrementDailyMetric: noop, incrementHereMetric: noop },
    '@/app/lib/job-storage': { saveJobResult: async () => null },
    '@/app/lib/auth': {},
    '@/app/lib/access-control': { getUserAccessSnapshot: async () => ({ canStartRoute: true }), consumeRouteAllowance: noop },
    '@/app/lib/import-job-cleanup': { cleanupOldImportJobsIfNeeded: noop },
    '@prisma/client': {},
    'next-auth': { getServerSession: async () => fixture.session === undefined ? { user: { id: 'offline', role: 'ADMIN' } } : fixture.session },
    'next/server': { NextResponse: Response },
  };
  function sourceFile(relative) {
    const candidate = overlay && path.join(overlay, relative);
    return candidate && fs.existsSync(candidate) ? candidate : path.join(root, relative);
  }
  function overlayFile(file) {
    if (typeof file !== 'string' || !overlay) return file;
    const relative = path.relative(root, file);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return file;
    const alternate = path.join(overlay, relative);
    return fs.existsSync(alternate) ? alternate : file;
  }
  function readModule(relative) {
    if (cache.has(relative)) return cache.get(relative).exports;
    const file = path.join(root, relative);
    let src = sourceOverrides[relative] ?? fs.readFileSync(sourceFile(relative), 'utf8');
    if (relative === 'app/api/process/route.ts') {
      src += '\nmodule.exports.audit = { processOne, createHereJobMetrics, normalizeQLValue, mergeAparecidaLotValue, pickAparecidaPartialStreetCandidate, scoreAparecidaRerankCandidate, buildMemoryKeyCandidates };';
    }
    const mod = new Module(file, module);
    cache.set(relative, mod);
    mod.filename = file;
    mod.paths = Module._nodeModulePaths(path.dirname(file));
    const realRequire = Module.createRequire(file);
    mod.require = (id) => {
      if (id === 'fs' || id === 'node:fs') return { ...fs,
        readFileSync: (file, ...options) => fs.readFileSync(overlayFile(file), ...options),
        existsSync: file => fs.existsSync(overlayFile(file)),
        openSync: (file, ...options) => fs.openSync(overlayFile(file), ...options),
      };
      if (Object.hasOwn(mocks, id)) return mocks[id];
      if (id.startsWith('@/')) return readModule(id.slice(2) + (path.extname(id) ? '' : '.ts'));
      if (id.startsWith('.')) {
        const target = path.relative(root, path.resolve(path.dirname(file), id));
        const relativeTarget = target.replaceAll('\\', '/');
        if (fs.existsSync(sourceFile(relativeTarget + '.ts'))) return readModule(relativeTarget + '.ts');
      }
      return realRequire(id);
    };
    mod._compile(ts.transpileModule(src, { fileName: file, compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
    }}).outputText, file);
    return mod.exports;
  }
  const memory = readModule('app/lib/address-memory-approx.ts');
  mocks['@/app/lib/address-memory-approx'] = {
    ...memory,
    tryApproximateMemoryMatch: async () => fixture.approx || { matched: false },
    tryApproximateMemoryTextHint: async () => ({ matched: false }),
  };
  const budget = readModule('app/lib/here-discover-budget.ts');
  mocks['@/app/lib/here-discover-budget'] = {
    ...budget,
    getDiscoverBudgetDecision: async () => ({ allowed: true, reason: 'OFFLINE', count: 0, projected: 0 }),
    reserveDiscoverUsage: async () => ({ allowed: true, reason: 'OFFLINE', count: 0, projected: 0 }),
  };
  // These exist only inside the child test process. No local env file is read.
  process.env.GEMINI_API_KEY = 'offline-fixture';
  process.env.HERE_API_KEY = 'offline-fixture';
  delete process.env.GEMINI_MODEL;
  const route = readModule('app/api/process/route.ts');
  const api = route.audit;
  const lots = readModule('app/lib/aparecida-local-lots.ts');
  const offlineFetch = async (url, options) => {
    const u = new URL(url);
    if (u.hostname === 'audit.invalid' && u.pathname === '/api/aparecida/lot') {
      recordMock('Aparecida: consulta cadastral local');
      return Response.json(lots.lookupAparecidaLotByCoordinates(Number(u.searchParams.get('lat')), Number(u.searchParams.get('lng'))));
    }
    const endpoint = u.hostname === 'generativelanguage.googleapis.com' ? 'gemini'
      : u.hostname === 'geocode.search.hereapi.com' ? 'geocode'
      : u.hostname === 'discover.search.hereapi.com' ? 'discover' : null;
    if (!endpoint) {
      globalThis[Symbol.for('rotta.offline.block')]?.('unmocked_fetch');
      throw new Error('External request blocked');
    }
    recordMock(endpoint === 'gemini' ? 'Gemini' : 'HERE:' + endpoint);
    const q = u.searchParams.get('q') || '';
    calls.push({ endpoint, q });
    if (endpoint === 'gemini') return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(fixture.gemini || {}) }] } }] });
    const queryKey = (text) => text.replace(/\b0+(\d+)\b/g, '$1').replace(/\s+/g, ' ').trim();
    const items = (fixture.here || []).filter(x => x.endpoint === endpoint && queryKey(x.query) === queryKey(q)).map(x => x.item);
    return Response.json({ items });
  };
  async function runRoute(relative, request, nextFixture) {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = offlineFetch;
    fixture = nextFixture;
    calls = [];
    memoryCalls = [];
    try {
      const response = await readModule(relative).POST(request);
      return { status: response.status, body: await response.json(), calls: [...calls], memoryCalls: [...memoryCalls] };
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  return {
    api, lots, readModule, runRoute,
    post(rows, nextFixture = {}) {
      return runRoute('app/api/process/route.ts', new Request('https://audit.invalid/api/process', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rows }),
      }), nextFixture);
    },
    async runBatch(rows, concurrency, onRow) {
      globalThis.fetch = offlineFetch;
      fixture = {};
      calls = [];
      let next = 0;
      const results = new Array(rows.length);
      const runState = {
        jobId: 'offline', userId: 'offline', userEmail: null, spreadsheetName: null,
        geminiNormalizeCache: new Map(), hereJobCache: new Map(),
        hereJobMetrics: api.createHereJobMetrics(), goianiaPoiShadowAudits: [],
      };
      async function worker() {
        while (next < rows.length) {
          const index = next++;
          results[index] = await api.processOne(rows[index], 'https://audit.invalid', false, runState);
          onRow();
        }
      }
      await Promise.all(Array.from({ length: concurrency }, worker));
      return results;
    },
    async run(row, nextFixture = {}, debugMemory = false) {
      globalThis.fetch = offlineFetch;
      fixture = nextFixture;
      calls = [];
      const result = await api.processOne(row, 'https://audit.invalid', debugMemory);
      return { result, calls: [...calls] };
    },
  };
}

module.exports = { createOfflineProcess };
