// SPDX-License-Identifier: MIT
// Copyright (c) 2026 AlexbeatsZ and xnohat. See THIRD_PARTY_NOTICES.md.
import http from 'node:http';
import path from 'node:path';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, open, stat, unlink, rmdir, utimes } from 'node:fs/promises';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { getSystemErrorMap } from 'node:util';
import { createPageHandler } from './pages.js';
import { byteRange, createUploadHandler } from './uploads.js';
import { createMaintenance } from './maintenance.js';
import { retryWinTransient } from './backup.js';
export { BackupRepository, lifecyclePolicy, lifecycleDefaults } from './backup.js';
export { lifecycleCli } from './admin.js';
export { pruneUpgrades, verifyUpgrade, prepareUpgrade } from './upgrade.js';

export const hashPattern = /^[a-f0-9]{64}(?![\s\S])/;
export const idPattern = /^[A-Za-z0-9_-]{16,80}(?![\s\S])/;

const defaultMaxBlobBytes = 1024 * 1024 * 1024;
const maxCommitBytes = 4 * 1024 * 1024;
const safeErrorCodes = new Set([...getSystemErrorMap().values()].map(([name]) => name));
for (const code of ['ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_DESTROYED', 'ABORT_ERR']) safeErrorCodes.add(code);
const safeErrorNames = new Set(['Error', 'TypeError', 'SyntaxError', 'RangeError']);

function rejectPromise(value, hook) {
  if (value && typeof value.then === 'function') {
    Promise.resolve(value).catch(() => {});
    throw new Error(`${hook} must be synchronous`);
  }
}

async function syncDirectory(target) {
  if (process.platform === 'win32') return;
  const directory = await open(target, 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

async function atomicJson(target, value) {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(value));
      await handle.sync();
    } finally { await handle.close(); }
    await retryWinTransient(() => rename(temporary, target));
    await syncDirectory(path.dirname(target));
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function acquireLock(root) {
  // Serialize the read-dead-PID/unlink/create sequence. A contender must never unlink
  // a new writer's lock after inspecting the previous dead writer's PID.
  // Crash during this short claim requires manual recovery, just like an empty PID lock.
  const claimPath = path.join(root, 'server.lock.claim');
  await mkdir(claimPath);
  let release;
  try { release = await acquirePidLock(root); }
  finally {
    try { await rmdir(claimPath); }
    catch (error) { if (release) await release(); throw error; }
  }
  return release;
}

async function acquirePidLock(root) {
  const lockPath = path.join(root, 'server.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    let lock;
    try {
      lock = await open(lockPath, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST' || attempt) throw error;
      const owner = Number(await readFile(lockPath, 'utf8'));
      if (!Number.isSafeInteger(owner) || owner <= 0) throw new Error('Invalid lock; manual recovery required');
      try {
        process.kill(owner, 0);
        throw new Error('Sync data root is already in use');
      } catch (failure) {
        if (failure.code !== 'ESRCH') throw failure;
      }
      await unlink(lockPath);
      continue;
    }
    try { await lock.writeFile(String(process.pid)); await lock.sync(); }
    catch (error) { await lock.close(); await unlink(lockPath); throw error; }
    return async () => { await lock.close(); await unlink(lockPath); };
  }
}

/** Entries are files (`hash`), directories (`directory: true`, null hash) or tombstones (null hash). */
function validEntryShape(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.directory !== undefined && entry.directory !== true) return false;
  if (entry.directory) return entry.hash === null;
  return entry.hash === null || (typeof entry.hash === 'string' && hashPattern.test(entry.hash));
}
const isLive = entry => entry.hash !== null || entry.directory === true;

function setFile(files, name, entry) {
  Object.defineProperty(files, name, { value: entry, enumerable: true, configurable: true, writable: true });
}

export async function createFileSyncServer(options) {
  if (!options || typeof options !== 'object') throw new Error('Options are required');
  const {
    token,
    routePrefix,
    validPath,
    validateManifest,
    maxBlobBytes = defaultMaxBlobBytes,
    validateToken,
    validateRequest = () => true,
    onError = ({ code }) => console.error('File sync request failed:', code),
  } = options;
  let { root } = options;
  if (typeof root !== 'string' || !root.trim()) throw new Error('root must be a nonempty string');
  if (typeof token !== 'string' || !token || /[\r\n]/.test(token)) throw new Error('token must be a nonempty string without CR/LF');
  if (typeof routePrefix !== 'string' || !routePrefix.startsWith('/') || routePrefix.length < 2 || routePrefix.endsWith('/') ||
      /[?#\\]/.test(routePrefix) || routePrefix.split('/').some(part => part === '.' || part === '..') ||
      new URL(routePrefix, 'http://localhost').pathname !== routePrefix) throw new Error('Invalid routePrefix');
  if (typeof validPath !== 'function' || typeof validateManifest !== 'function') throw new Error('Path and manifest policies are required');
  if (!Number.isSafeInteger(maxBlobBytes) || maxBlobBytes <= 0) throw new Error('maxBlobBytes must be a positive safe integer');
  if (validateToken !== undefined && typeof validateToken !== 'function') throw new Error('validateToken must be a function');
  if (typeof validateRequest !== 'function' || typeof onError !== 'function') throw new Error('Request and error hooks must be functions');
  if (validateToken) rejectPromise(validateToken(token), 'validateToken');

  const acceptsPath = name => {
    if (typeof name !== 'string') return false;
    const accepted = validPath(name);
    rejectPromise(accepted, 'validPath');
    return accepted === true;
  };
  const checkManifest = manifest => {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
        typeof manifest.workspaceId !== 'string' || !idPattern.test(manifest.workspaceId) ||
        !Number.isSafeInteger(manifest.revision) || manifest.revision < 0 ||
        !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
      throw new Error('Invalid stored manifest');
    }
    // Tombstones keep their exact name so a case-only rename can retire `A` and create `a`.
    const live = new Set();
    for (const [name, entry] of Object.entries(manifest.files)) {
      if (!acceptsPath(name) || !validEntryShape(entry) ||
          !Number.isSafeInteger(entry.version) || entry.version <= 0 || entry.version > manifest.revision) {
        throw new Error('Invalid stored entry');
      }
      if (!isLive(entry)) continue;
      if (live.has(name.toLowerCase())) throw new Error('Invalid stored entry');
      live.add(name.toLowerCase());
    }
    rejectPromise(validateManifest(manifest), 'validateManifest');
  };

  root = path.resolve(root);
  await mkdir(path.join(root, 'blobs'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(root, 'history'), { recursive: true, mode: 0o700 });
  const release = await acquireLock(root);
  const statePath = path.join(root, 'state.json');
  let state;
  try {
    try { state = JSON.parse(await readFile(statePath, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      let manifest;
      try { manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8')); }
      catch (failure) {
        if (failure.code !== 'ENOENT') throw failure;
        manifest = { workspaceId: randomUUID(), revision: 0, files: {} };
      }
      state = { manifest, receipts: {} };
      checkManifest(manifest);
      await atomicJson(statePath, state);
    }
    checkManifest(state?.manifest);
    if (!state.receipts || typeof state.receipts !== 'object' || Array.isArray(state.receipts)) throw new Error('Invalid stored receipts');
    for (const [key, record] of Object.entries(state.receipts)) {
      const parts = key.split(':');
      const receipt = record?.receipt;
      if (parts.length !== 2 || !parts.every(part => idPattern.test(part)) || !hashPattern.test(record?.fingerprint) ||
          !receipt || receipt.workspaceId !== state.manifest.workspaceId || receipt.operationId !== parts[1] ||
          !Number.isSafeInteger(receipt.revision) || receipt.revision <= 0 || receipt.revision > state.manifest.revision) {
        throw new Error('Invalid stored receipt');
      }
      checkManifest({ workspaceId: receipt.workspaceId, revision: receipt.revision, files: receipt.files });
    }
  } catch (error) {
    await release();
    throw error;
  }

  const pages = createPageHandler(root, checkManifest);
  const uploads = createUploadHandler(root, maxBlobBytes, atomicJson, syncDirectory);
  let commits = Promise.resolve();
  let storageFailed = false;
  let closing = false;
  let closePromise;
  let activeRequests = 0;
  let drainRequests;
  const blobPins = new Map();
  const pin = hash => blobPins.set(hash, (blobPins.get(hash) ?? 0) + 1);
  const unpin = hash => { const n = blobPins.get(hash) - 1; if (n) blobPins.set(hash, n); else blobPins.delete(hash); };
  let maintenanceActive = false;
  let maintenanceTimer;
  let maintenancePending = false;
  let maintenance;
  try {
    if (options.lifecycle !== undefined) maintenance = createMaintenance({
      root, configuration: options.lifecycle, getState: () => state, checkManifest, pins: blobPins,
      replaceState: async next => {
        try { await atomicJson(statePath, next); state = next; }
        catch (e) { storageFailed = true; throw e; }
      },
    });
    await maintenance?.ready;
  } catch (e) { await release(); throw e; }
  const runMaintenance = (action, dryRun = true) => {
    if (action === 'backup' && !options.maintenanceActions?.[action]) {
      return (async () => {
        if (storageFailed || closing) throw new Error('Server is unavailable for maintenance');
        if (!maintenance) throw new Error('Lifecycle management is not configured');
        const pinned = Object.values(state.manifest.files).filter(f => f.hash).map(f => f.hash);
        for (const hash of pinned) pin(hash);
        try { return await maintenance.run('backup', dryRun); }
        finally { for (const hash of pinned) unpin(hash); }
      })();
    }
    const runExclusive = async (preBackedUp = false) => {
      const pending = commits.then(async () => {
        if (storageFailed || closing) throw new Error('Server is unavailable for maintenance');
        if (!maintenance) throw new Error('Lifecycle management is not configured');
        maintenanceActive = true;
        const snapshotPins = pages.references();
        for (const hash of snapshotPins) pin(hash);
        try {
          if (options.maintenanceActions?.[action]) return await options.maintenanceActions[action](dryRun);
          return await maintenance.run(action, dryRun, { skipBackup: preBackedUp });
        } finally { for (const hash of snapshotPins) unpin(hash); maintenanceActive = false; }
      });
      commits = pending.catch(() => {});
      return pending;
    };
    if (action === 'cleanup' && !dryRun && !options.maintenanceActions?.[action]) {
      return (async () => {
        if (storageFailed || closing) throw new Error('Server is unavailable for maintenance');
        if (!maintenance) throw new Error('Lifecycle management is not configured');
        const pinned = Object.values(state.manifest.files).filter(f => f.hash).map(f => f.hash);
        for (const hash of pinned) pin(hash);
        try { await maintenance.backupNow(); }
        finally { for (const hash of pinned) unpin(hash); }
        return await runExclusive(true);
      })();
    }
    return runExclusive(false);
  };
  const tokenHmacKey = randomBytes(32);
  const expectedTokenDigest = createHmac('sha256', tokenHmacKey).update(`Bearer ${token}`).digest();
  const touchBlob = async blobPath => {
    try { await retryWinTransient(() => utimes(blobPath, new Date(), new Date())); }
    catch (error) { if (error.code !== 'ENOENT') reportError(error); }
  };
  const json = (response, status, body) => {
    if (response.destroyed) return;
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(body));
  };
  const reportError = error => {
    const code = safeErrorCodes.has(error?.code) ? error.code : safeErrorNames.has(error?.name) ? error.name : 'Error';
    try { rejectPromise(onError({ code }), 'onError'); }
    catch { /* Diagnostics must not alter request or storage behavior. */ }
  };

  const handleRequest = async (request, response) => {
    try {
      const authDigest = createHmac('sha256', tokenHmacKey).update(request.headers.authorization ?? '').digest();
      if (!timingSafeEqual(authDigest, expectedTokenDigest)) {
        json(response, 401, { error: 'unauthorized' });
        return;
      }
      const url = new URL(request.url, 'http://localhost');
      const requestAccepted = validateRequest(request, url);
      rejectPromise(requestAccepted, 'validateRequest');
      if (requestAccepted !== true) {
        json(response, 400, { error: 'invalid_request' });
        return;
      }
      if (storageFailed) {
        json(response, 503, { error: 'storage_failure' });
        return;
      }
      if (url.pathname === `${routePrefix}/maintenance` && maintenance) {
        if (request.method === 'GET') { json(response, 200, await runMaintenance('status')); return; }
        if (request.method === 'POST') {
          const chunks = []; let length = 0; let oversized = false;
          for await (const c of request) {
            length += c.length;
            if (length > 4096) { oversized = true; break; }
            chunks.push(c);
          }
          if (oversized) {
            response.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
            response.end(JSON.stringify({ error: 'request_too_large' }));
            request.destroy();
            return;
          }
          let body;
          try { body = JSON.parse(Buffer.concat(chunks)); } catch { body = null; }
          if (!body || !['cleanup', 'backup', ...Object.keys(options.maintenanceActions ?? {})].includes(body.action) || typeof body.dryRun !== 'boolean') {
            json(response, 400, { error: 'invalid_maintenance_request' }); return;
          }
          json(response, 200, await runMaintenance(body.action, body.dryRun)); return;
        }
      }
      if (maintenanceActive && url.pathname !== `${routePrefix}/manifest` && !url.pathname.endsWith('/commit')) {
        json(response, 503, { error: 'maintenance_busy' }); return;
      }
      if (url.pathname === `${routePrefix}/manifest` && request.method === 'GET') {
        json(response, 200, state.manifest);
        return;
      }
      if (request.method === 'GET') {
        if (url.pathname === `${routePrefix}/manifest/pages`) {
          const pending = commits.then(() => pages('manifest', url.searchParams, state.manifest, response, json));
          commits = pending.catch(() => {});
          await pending;
          return;
        }
        if (url.pathname === `${routePrefix}/changes`) {
          // First-page boundary I/O must finish before GC takes its snapshot pins.
          // Otherwise a page begun before maintenance could publish a new snapshot
          // after GC captured the old reference set.
          const pending = commits.then(() => pages('changes', url.searchParams, state.manifest, response, json));
          commits = pending.catch(() => {});
          await pending;
          return;
        }
      }
      const uploadPrefix = `${routePrefix}/uploads/`;
      const uploadHash = url.pathname.startsWith(uploadPrefix) ? url.pathname.slice(uploadPrefix.length) : '';
      if (hashPattern.test(uploadHash) && ['GET', 'PUT'].includes(request.method)) {
        await uploads(request, response, uploadHash, json);
        await touchBlob(path.join(root, 'blobs', uploadHash));
        return;
      }
      const blobPrefix = `${routePrefix}/blobs/`;
      const blobHash = url.pathname.startsWith(blobPrefix) ? url.pathname.slice(blobPrefix.length) : '';
      if (hashPattern.test(blobHash)) {
        const blobPath = path.join(root, 'blobs', blobHash);
        if (request.method === 'GET') {
          let size;
          try { size = (await stat(blobPath)).size; }
          catch (error) {
            if (error.code !== 'ENOENT') throw error;
            json(response, 404, { error: 'blob_missing' });
            return;
          }
          const rangeHeader = request.headers.range;
          const range = rangeHeader ? byteRange(rangeHeader, size) : null;
          const headers = { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' };
          if (rangeHeader && !range) {
            response.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Cache-Control': 'no-store' }).end();
            return;
          }
          if (range) {
            response.writeHead(206, {
              ...headers, 'Content-Length': range.end - range.start + 1,
              'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
            });
          } else response.writeHead(200, { ...headers, 'Content-Length': size });
          await pipeline(createReadStream(blobPath, range ?? undefined), response);
          return;
        }
        if (request.method === 'PUT') {
          const temporary = path.join(root, 'blobs', `${randomUUID()}.tmp`);
          let bytes = 0;
          let oversized = false;
          const hash = createHash('sha256');
          try {
            const writer = createWriteStream(temporary, { flags: 'wx', mode: 0o600 });
            const limiter = new Transform({
              transform(chunk, encoding, callback) {
                bytes += chunk.length;
                if (bytes > maxBlobBytes) {
                  oversized = true;
                  callback(Object.assign(new Error('blob_too_large'), { code: 'MOJIAN_OVERSIZED' }));
                  return;
                }
                hash.update(chunk);
                callback(null, chunk);
              },
            });
            try { await pipeline(request, limiter, writer); }
            catch (error) { if (!oversized) throw error; }
            if (oversized) {
              response.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
              response.end(JSON.stringify({ error: 'blob_too_large' }));
              request.destroy();
              return;
            }
            if (hash.digest('hex') !== blobHash) {
              json(response, 422, { error: 'hash_mismatch' });
              return;
            }
            const handle = await open(temporary, 'r+');
            try { await handle.sync(); } finally { await handle.close(); }
            try { await retryWinTransient(() => rename(temporary, blobPath)); }
            catch (error) {
              if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
              await stat(blobPath);
            }
            await syncDirectory(path.dirname(blobPath));
            await touchBlob(blobPath);
            json(response, 200, { hash: blobHash });
          } finally {
            await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
          }
          return;
        }
      }
      if (url.pathname === `${routePrefix}/commit` && request.method === 'POST') {
        const chunks = [];
        let bytes = 0;
        let oversized = false;
        for await (const chunk of request) {
          bytes += chunk.length;
          if (bytes > maxCommitBytes) { oversized = true; break; }
          chunks.push(chunk);
        }
        if (oversized) {
          response.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
          response.end(JSON.stringify({ error: 'request_too_large' }));
          request.destroy();
          return;
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch {
          json(response, 400, { error: 'invalid_json' });
          return;
        }
        if (!body || typeof body.deviceId !== 'string' || typeof body.operationId !== 'string' ||
            !idPattern.test(body.deviceId) || !idPattern.test(body.operationId) ||
            !Array.isArray(body.changes) || !body.changes.length || body.changes.length > 20000 ||
            body.changes.some(change => !change || !acceptsPath(change.path) ||
              !Number.isSafeInteger(change.expectedVersion) || change.expectedVersion < 0 || !validEntryShape(change)) ||
            new Set(body.changes.map(change => change.path)).size !== body.changes.length ||
            new Set(body.changes.filter(isLive).map(change => change.path.toLowerCase())).size !== body.changes.filter(isLive).length) {
          json(response, 400, { error: 'invalid_commit' });
          return;
        }
        // `directory` is omitted for files so v1 operation fingerprints and receipts stay byte-identical.
        const changes = body.changes.map(({ path: name, expectedVersion, hash, directory }) =>
          directory ? { path: name, expectedVersion, hash, directory: true } : { path: name, expectedVersion, hash })
          .sort((first, second) => first.path < second.path ? -1 : first.path > second.path ? 1 : 0);
        const fingerprint = createHash('sha256').update(JSON.stringify({ workspaceId: body.workspaceId, changes })).digest('hex');
        const key = `${body.deviceId}:${body.operationId}`;
        const commit = async () => {
          if (storageFailed) {
            json(response, 503, { error: 'storage_failure' });
            return;
          }
          const manifest = state.manifest;
          if (body.workspaceId !== manifest.workspaceId) {
            json(response, 409, { error: 'workspace_mismatch' });
            return;
          }
          const previous = state.receipts[key];
          if (previous) {
            json(response, previous.fingerprint === fingerprint ? 200 : 409,
              previous.fingerprint === fingerprint ? previous.receipt : { error: 'operation_reused' });
            return;
          }
          // A different spelling may only become live when this batch retires the current live spelling.
          const retired = new Set(changes.filter(change => !isLive(change)).map(change => change.path));
          const aliases = new Map(Object.entries(manifest.files).filter(([name, entry]) => isLive(entry) && !retired.has(name))
            .map(([name]) => [name.toLowerCase(), name]));
          if (changes.some(change => isLive(change) && aliases.has(change.path.toLowerCase()) && aliases.get(change.path.toLowerCase()) !== change.path)) {
            json(response, 400, { error: 'invalid_path' });
            return;
          }
          const conflicts = changes.filter(change =>
            (Object.hasOwn(manifest.files, change.path) ? manifest.files[change.path].version : 0) !== change.expectedVersion)
            .map(change => change.path);
          if (conflicts.length) {
            json(response, 409, { error: 'version_conflict', revision: manifest.revision, conflicts });
            return;
          }
          for (const change of changes) {
            if (change.hash === null) continue;
            try { await stat(path.join(root, 'blobs', change.hash)); }
            catch (error) {
              if (error.code !== 'ENOENT') throw error;
              json(response, 422, { error: 'blob_missing' });
              return;
            }
          }
          if (!Number.isSafeInteger(manifest.revision + 1)) throw new Error('Revision exhausted');
          const next = structuredClone(state);
          next.manifest.revision++;
          const files = {};
          for (const change of changes) {
            const entry = change.directory ? { hash: null, version: next.manifest.revision, directory: true }
              : { hash: change.hash, version: next.manifest.revision };
            setFile(files, change.path, entry);
            setFile(next.manifest.files, change.path, entry);
          }
          try { checkManifest(next.manifest); }
          catch {
            json(response, 400, { error: 'invalid_path' });
            return;
          }
          const receipt = { workspaceId: manifest.workspaceId, operationId: body.operationId, revision: next.manifest.revision, files };
          next.receipts[key] = { fingerprint, receipt, createdAt: Date.now() };
          await atomicJson(path.join(root, 'history', `${manifest.revision}.json`), manifest);
          try { await atomicJson(statePath, next); }
          catch (error) {
            storageFailed = true;
            throw error;
          }
          state = next;
          json(response, 200, receipt);
        };
        const pending = commits.then(commit);
        commits = pending.catch(() => {});
        await pending;
        return;
      }
      json(response, 404, { error: 'not_found' });
    } catch (error) {
      if (!response.headersSent && !response.destroyed) json(response, 500, { error: 'storage_failure' });
      else response.destroy();
      reportError(error);
    }
  };

  const server = http.createServer(async (request, response) => {
    if (closing) {
      json(response, 503, { error: 'server_closing' });
      return;
    }
    activeRequests++;
    const hash = request.url?.match(/\/(?:blobs|uploads)\/([a-f0-9]{64})(?:\?|$)/)?.[1];
    if (hash) pin(hash);
    try { await handleRequest(request, response); }
    finally {
      if (hash) unpin(hash);
      activeRequests--;
      if (!activeRequests) drainRequests?.();
    }
  });
  server.requestTimeout = 10 * 60 * 1000;
  server.headersTimeout = 30000;
  server.on('connection', socket => socket.setKeepAlive(true, 30000));

  if (maintenance) {
    maintenanceTimer = setInterval(async () => {
      if (closing || maintenancePending) return;
      maintenancePending = true;
      try { const action = await maintenance.due(); if (action) await runMaintenance(action, false); }
      catch (e) { reportError(e); console.error('File sync lifecycle maintenance failed; inspect authenticated maintenance status'); }
      finally { maintenancePending = false; }
    }, 60000);
    maintenanceTimer.unref();
  }

  return {
    server,
    maintenance: runMaintenance,
    close: () => closePromise ??= (async () => {
      closing = true;
      clearInterval(maintenanceTimer);
      if (server.listening) {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
      if (activeRequests) await new Promise(resolve => { drainRequests = resolve; });
      await commits;
      await release();
    })(),
  };
}
