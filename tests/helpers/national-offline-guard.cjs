// Preload before application code. This intentionally denies even loopback I/O.
const fs = require('node:fs');
const child = require('node:child_process');
const { registerHooks, syncBuiltinESMExports } = require('node:module');

const mocked = Object.create(null);
const record = Symbol.for('rotta.offline.mock');
const block = Symbol.for('rotta.offline.block');
globalThis[record] = (name) => { mocked[name] = (mocked[name] ?? 0) + 1; };
globalThis[block] = (channel) => {
  // Fixed tags only. URLs could contain credentials, CEPs or addresses.
  fs.writeSync(2, '[ROTTA_OFFLINE_BLOCKED] ' + channel + '\n');
  process.exit(86);
};
process.on('exit', () => {
  if (Object.keys(mocked).length) fs.writeSync(1, '[ROTTA_OFFLINE_COUNTS] ' + JSON.stringify(mocked) + '\n');
});

const deny = (channel) => () => globalThis[block](channel);
globalThis.fetch = (request) => {
  if (process.env.ROTTA_OFFLINE_BUILD === '1') {
    const host = URL.parse(String(request?.url ?? request))?.hostname;
    if (host) fs.writeSync(2, '[ROTTA_BUILD_FETCH_HOST] ' + host + '\n');
    if (process.env.ROTTA_OFFLINE_BUILD_TRACE === '1') fs.writeSync(2, new Error('Build fetch trace').stack + '\n');
  }
  return globalThis[block]('fetch');
};
for (const [module, methods] of [
  ['http', ['request', 'get']], ['https', ['request', 'get']], ['http2', ['connect']],
  ['net', ['connect', 'createConnection']], ['tls', ['connect']],
  ['dgram', ['createSocket']], ['dns', ['lookup', 'lookupService', 'resolve', 'reverse']],
]) {
  const api = require('node:' + module);
  for (const method of methods) api[method] = deny(module + '.' + method);
}
require('node:net').Socket.prototype.connect = deny('net.Socket.connect');
for (const dns of [require('node:dns'), require('node:dns/promises')]) {
  for (const target of [dns, dns.Resolver.prototype]) {
    for (const key of Object.keys(target)) {
      if (/^(lookup|resolve|reverse)/u.test(key) && typeof target[key] === 'function') target[key] = deny('dns.' + key);
    }
  }
}

// Git only serves checked-in source to the parity tests. Other subprocesses and
// native addons could bypass the JavaScript transports.
const execFileSync = child.execFileSync;
child.execFileSync = (file, args, options) => {
  const allowedSource = /^HEAD:app\/(?:api\/process\/route|lib\/address-memory-approx)\.ts$/u;
  if (file === 'git' && args?.length === 2 && args[0] === 'show' && allowedSource.test(args[1]) && !options?.shell) {
    return execFileSync(file, args, { ...options, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" } });
  }
  return globalThis[block]('child_process.execFileSync');
};
const offlineBuild = process.env.ROTTA_OFFLINE_BUILD === '1';
const fork = child.fork;
const spawn = child.spawn;
const dlopen = process.dlopen;
for (const key of ['exec', 'execSync', 'execFile', 'spawn', 'spawnSync', 'fork']) child[key] = deny('child_process.' + key);
process.dlopen = deny('native_addon');

if (offlineBuild) {
  const path = require('node:path');
  const nextRoot = path.dirname(require.resolve('next/package.json'));
  const workerPath = path.join(nextRoot, 'dist', 'compiled', 'jest-worker', 'processChild.js');
  const physicalPath = (file) => fs.realpathSync.native(file.replace(/^\\\\\?\\/u, ''));
  const tscPath = physicalPath(require.resolve('typescript/bin/tsc'));
  const prismaEngine = physicalPath(path.resolve('node_modules/.prisma/client/query_engine-windows.dll.node'));
  // Route discovery can construct Prisma engines. Replace the engine without
  // loading its native library, and abort if a build tries to connect or query.
  const prismaBuildStub = {
    version: () => ({ version: 'offline-build-fixture' }),
    QueryEngine: class {
      constructor() { globalThis[record]('Prisma: build constructor'); }
      connect() { return globalThis[block]('prisma_build_connect'); }
      query() { return globalThis[block]('prisma_build_query'); }
      startTransaction() { return globalThis[block]('prisma_build_transaction'); }
      commitTransaction() { return globalThis[block]('prisma_build_transaction'); }
      rollbackTransaction() { return globalThis[block]('prisma_build_transaction'); }
      async disconnect() {}
      async trace() { return '[]'; }
    },
  };
  const localAddons = new Set([
    physicalPath(require.resolve('@next/swc-win32-x64-msvc')),
    physicalPath(require.resolve('lightningcss-win32-x64-msvc')),
    physicalPath(require.resolve('@tailwindcss/oxide-win32-x64-msvc')),
    physicalPath(path.join(path.dirname(require.resolve('bcrypt/package.json')), 'prebuilds/win32-x64/bcrypt.node')),
  ]);
  if (!process.env.NODE_OPTIONS?.includes('national-offline-guard.cjs')) throw new Error('Build children require the same offline preload');
  const guardedEnv = (options) => ({
    ...process.env, ...options?.env, NODE_OPTIONS: process.env.NODE_OPTIONS, ROTTA_OFFLINE_BUILD: '1',
  });
  child.spawn = (file, args, options) => {
    const [script, ...cli] = args ?? [];
    const config = path.resolve('tsconfig.json');
    const showConfig = cli.length === 5 && cli[0] === '--showConfig' && cli[1] === '--project' &&
      path.resolve(cli[2]) === config && cli[3] === '--pretty' && cli[4] === 'false';
    const cacheFile = cli.length === 9 && cli[7] === '--tsBuildInfoFile' &&
      path.relative(path.resolve('.next'), path.resolve(cli[8])) === path.join('cache', '.tsbuildinfo');
    const typeCheck = (cli.length === 7 || cacheFile) && cli[0] === '--project' &&
      path.resolve(cli[1]) === config && cli[2] === '--noEmit' && cli[3] === '--declarationMap' &&
      cli[4] === 'false' && cli[5] === '--emitDeclarationOnly' && cli[6] === 'false';
    if (path.normalize(file).toLowerCase() !== path.normalize(process.execPath).toLowerCase() || options?.shell ||
        !script || !fs.existsSync(script) || physicalPath(script) !== tscPath || (!showConfig && !typeCheck)) {
      return globalThis[block]('unexpected_build_spawn');
    }
    return spawn(file, args, { ...options, env: guardedEnv(options) });
  };
  child.fork = (file, args, options) => {
    if (args && !Array.isArray(args)) {
      options = args;
      args = [];
    }
    if (path.normalize(file) !== workerPath || options?.shell ||
        (options?.execPath && options.execPath !== process.execPath)) return globalThis[block]('unexpected_build_worker');
    return fork(file, args, {
      ...options,
      env: guardedEnv(options),
    });
  };
  process.dlopen = (module, file, ...options) => {
    const resolvedFile = physicalPath(file);
    if (resolvedFile === prismaEngine) {
      module.exports = prismaBuildStub;
      return;
    }
    if (!localAddons.has(resolvedFile)) {
      const addon = path.basename(file).replace(/[^a-z0-9_.-]/giu, '');
      return globalThis[block]('unexpected_build_addon:' + addon);
    }
    return dlopen.call(process, module, file, ...options);
  };
}
syncBuiltinESMExports();

// The isolated suite uses Node type stripping. This hook resolves the two
// bundler conventions used by its existing TypeScript imports without tsx/esbuild.
registerHooks({
  load(url, context, next) {
    const withJson = /\/(?:municipalities|parcel-review-quarantine|postal-fixtures)\.json$/.test(url) && !context.importAttributes?.type
      ? { ...context, importAttributes: { type: 'json' } } : context;
    return next(url, withJson);
  },
  resolve(specifier, context, next) {
    const withJson = /\/(?:municipalities|parcel-review-quarantine|postal-fixtures)\.json$/.test(specifier) && !context.importAttributes?.type
      ? { ...context, importAttributes: { type: 'json' } } : context;
    try {
      return next(specifier, withJson);
    } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !context.parentURL?.endsWith('.ts') ||
          !specifier.startsWith('.') || require('node:path').extname(specifier)) throw error;
      return next(specifier + '.ts', withJson);
    }
  },
});