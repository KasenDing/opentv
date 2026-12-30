import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);

test('saveLocalMedia preserves originals and cause error when closing the reserve handle fails', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media reserve-close-eio-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const childScript = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    const root = process.argv[1];
    const original1 = Buffer.from('original-first-file-contents');
    const original2 = Buffer.from('original-second-file-contents');
    const updated1 = Buffer.from('replacement-first-contents');
    const updated2 = Buffer.from('replacement-second-contents');
    const batch = {
      model: 'mock',
      outputs: [
        { mimeType: 'image/png', buffer: updated1 },
        { mimeType: 'image/png', buffer: updated2 },
      ],
    };

    const sample = await fs.open(join(root, '.proto'), 'w+');
    const proto = Object.getPrototypeOf(sample);
    await sample.close();

    // Case 1: ENOSPC on the second write and EIO once on closing the first backup handle (reserve).
    // Rollback must still restore the first destination and surface ENOSPC as the cause.
    {
      const caseDir = join(root, 'once');
      await mkdir(caseDir, { recursive: true });
      const first = join(caseDir, 'out.png');
      const second = join(caseDir, 'out-2.png');
      await writeFile(first, original1);
      await writeFile(second, original2);

      let failFirstBackupClose = true;
      const realOpen = fs.open;
      const openMock = mock.method(fs, 'open', async function(target, flags, ...rest) {
        const handle = await realOpen.call(this, target, flags, ...rest);
        if (typeof target === 'string' && target.endsWith('0.old') && failFirstBackupClose) {
          failFirstBackupClose = false;
          const realClose = handle.close.bind(handle);
          handle.close = async () => {
            await realClose();
            throw Object.assign(new Error('i/o error closing reserve'), { code: 'EIO' });
          };
        }
        return handle;
      });
      const realWrite = proto.write;
      const writeMock = mock.method(proto, 'write', async function(data, ...args) {
        if (Buffer.isBuffer(data) && data.equals(updated2)) {
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        }
        return realWrite.call(this, data, ...args);
      });
      syncBuiltinESMExports();

      try {
        await assert.rejects(
          saveLocalMedia(batch, first),
          error => {
            assert.equal(error?.code, 'ENOSPC');
            const rootCause = error?.cause?.cause ?? error?.cause;
            assert.equal(rootCause?.code, 'ENOSPC');
            return true;
          },
        );
      } finally {
        openMock.mock.restore();
        writeMock.mock.restore();
        syncBuiltinESMExports();
      }
      assert.deepEqual(await readFile(first), original1);
      assert.deepEqual(await readFile(second), original2);
    }

    // Case 2: ENOSPC on the second write and persistent EIO when closing every handle to 0.old.
    // Rollback must still restore the first destination, retain both backups because close failed,
    // and preserve ENOSPC as the RollbackError cause.
    {
      const caseDir = join(root, 'persistent');
      await mkdir(caseDir, { recursive: true });
      const first = join(caseDir, 'out.png');
      const second = join(caseDir, 'out-2.png');
      await writeFile(first, original1);
      await writeFile(second, original2);

      const realOpen = fs.open;
      const openMock = mock.method(fs, 'open', async function(target, flags, ...rest) {
        const handle = await realOpen.call(this, target, flags, ...rest);
        if (typeof target === 'string' && target.endsWith('0.old')) {
          const realClose = handle.close.bind(handle);
          handle.close = async () => {
            await realClose();
            throw Object.assign(new Error('i/o error closing backup'), { code: 'EIO' });
          };
        }
        return handle;
      });
      const realWrite = proto.write;
      const writeMock = mock.method(proto, 'write', async function(data, ...args) {
        if (Buffer.isBuffer(data) && data.equals(updated2)) {
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        }
        return realWrite.call(this, data, ...args);
      });
      syncBuiltinESMExports();

      try {
        await assert.rejects(
          saveLocalMedia(batch, first),
          error => {
            assert.equal(error?.code, 'ENOSPC');
            assert.match(error?.message ?? '', /rollback failed.*backups/i);
            assert.equal(error?.cause?.cause?.code, 'ENOSPC');
            return true;
          },
        );
      } finally {
        openMock.mock.restore();
        writeMock.mock.restore();
        syncBuiltinESMExports();
      }
      assert.deepEqual(await readFile(first), original1);
      assert.deepEqual(await readFile(second), original2);
      const stage = (await readdir(caseDir)).find(name => name.startsWith('.opentv-media-'));
      assert.ok(stage);
      assert.deepEqual(await readFile(join(caseDir, stage, '0.old')), original1);
      assert.deepEqual(await readFile(join(caseDir, stage, '1.old')), original2);
    }
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], { timeout: 15_000 });
});

test('saveLocalMedia with a configured LibraryWriter succeeds and rolls back within a five-descriptor budget', {
  skip: process.platform !== 'linux' && process.platform !== 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media library-5fd-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const childScript = `
    import assert from 'node:assert/strict';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { mkdir, readFile, writeFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import net from 'node:net';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { identifyLibrary, LibraryWriter } from './server/projects/library-lock.ts';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    const root = process.argv[1];
    const libraryDir = join(root, 'projects');
    const locksDir = join(root, 'locks');
    const configPath = join(root, 'projects-location.json');
    await mkdir(libraryDir, { recursive: true });
    await mkdir(locksDir, { recursive: true });
    const identity = identifyLibrary(libraryDir);
    const writeConfig = async (revision) => {
      await writeFile(configPath, JSON.stringify({
        schemaVersion: 1,
        revision,
        active: { path: libraryDir, id: identity.id, volumeId: identity.volumeId },
        knownRoots: [],
      }));
    };
    await writeConfig(1);

    const location = {
      ok: true,
      dir: libraryDir,
      source: 'config',
      configPath,
      revision: 1,
      activeId: identity.id,
      volumeId: identity.volumeId,
      knownRoots: [],
      overriddenByEnv: false,
    };

    const first = join(libraryDir, 'frame.png');
    const second = join(libraryDir, 'frame-2.png');
    const original1 = Buffer.from('library-original-1');
    const original2 = Buffer.from('library-original-2');
    const next1 = Buffer.from('library-updated-1');
    const next2 = Buffer.from('library-updated-2');
    await writeFile(first, original1);
    await writeFile(second, original2);

    const sample = await fs.open(join(root, '.proto'), 'w+');
    const proto = Object.getPrototypeOf(sample);
    await sample.close();

    // Enforce a strict 5-FD budget across IPC locks, file handles, and projects-location.json reads.
    let openFds = 0;
    const budget = 5;
    let trackBudget = false;

    const realCreateServer = net.createServer;
    mock.method(net, 'createServer', function(...args) {
      const server = realCreateServer.apply(this, args);
      const realListen = server.listen.bind(server);
      const realClose = server.close.bind(server);
      let listening = false;
      server.listen = function(...listenArgs) {
        if (trackBudget && openFds >= budget) {
          queueMicrotask(() => {
            server.emit('error', Object.assign(new Error('too many open files'), { code: 'EMFILE' }));
          });
          return server;
        }
        const cb = typeof listenArgs.at(-1) === 'function' ? listenArgs.pop() : undefined;
        return realListen(...listenArgs, () => {
          listening = true;
          openFds += 1;
          cb?.();
        });
      };
      server.close = function(cb) {
        return realClose(err => {
          if (listening) {
            listening = false;
            openFds -= 1;
          }
          cb?.(err);
        });
      };
      return server;
    });

    const realOpen = fs.open;
    mock.method(fs, 'open', async function(target, flags, ...rest) {
      if (trackBudget && openFds >= budget) {
        throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
      }
      openFds += 1;
      try {
        const handle = await realOpen.call(this, target, flags, ...rest);
        const realClose = handle.close.bind(handle);
        let closed = false;
        handle.close = async () => {
          try {
            return await realClose();
          } finally {
            if (!closed) {
              closed = true;
              openFds -= 1;
            }
          }
        };
        return handle;
      } catch (error) {
        openFds -= 1;
        throw error;
      }
    });

    const realReadFileSync = fsSync.readFileSync;
    mock.method(fsSync, 'readFileSync', function(target, ...rest) {
      if (trackBudget && target === configPath && openFds >= budget) {
        throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
      }
      return realReadFileSync.call(this, target, ...rest);
    });
    syncBuiltinESMExports();

    const writer = new LibraryWriter(location, undefined, { OPENTV_TEST_LIBRARY_LOCKS_DIR: locksDir });

    // 1. Two-file save succeeds under exactly 5 free FDs.
    await writer.run(async () => {
      trackBudget = true;
      try {
        await saveLocalMedia({
          model: 'mock',
          outputs: [
            { mimeType: 'image/png', buffer: next1 },
            { mimeType: 'image/png', buffer: next2 },
          ],
        }, first);
      } finally {
        trackBudget = false;
      }
    });
    assert.equal(openFds, 0);
    assert.deepEqual(await readFile(first), next1);
    assert.deepEqual(await readFile(second), next2);

    // 2. Rollback after ENOSPC on the second file also succeeds cleanly under 5 free FDs.
    const rollback1 = Buffer.from('library-rollback-1');
    const rollback2 = Buffer.from('library-rollback-2');
    const realWrite = proto.write;
    const writeMock = mock.method(proto, 'write', async function(data, ...args) {
      if (Buffer.isBuffer(data) && data.equals(rollback2)) {
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      }
      return realWrite.call(this, data, ...args);
    });
    await writer.run(async () => {
      trackBudget = true;
      try {
        await assert.rejects(
          saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: rollback1 },
              { mimeType: 'image/png', buffer: rollback2 },
            ],
          }, first),
          error => {
            assert.equal(error?.code, 'ENOSPC');
            assert.doesNotMatch(error?.message ?? '', /rollback failed/i);
            return true;
          },
        );
      } finally {
        trackBudget = false;
        writeMock.mock.restore();
      }
    });
    assert.equal(openFds, 0);
    assert.deepEqual(await readFile(first), next1);
    assert.deepEqual(await readFile(second), next2);

    // 3. A genuinely stale library is still rejected with library_stale even under 5 free FDs.
    await assert.rejects(
      writer.run(async () => {
        await writeConfig(2);
        trackBudget = true;
        try {
          await saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: original1 },
              { mimeType: 'image/png', buffer: original2 },
            ],
          }, first);
        } finally {
          trackBudget = false;
        }
      }),
      { code: 'library_stale' },
    );
    assert.deepEqual(await readFile(first), next1);
    assert.deepEqual(await readFile(second), next2);
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], { timeout: 15_000 });
});

test('lock acquisition retries EMFILE when a competing batch finishes during partial-lock cleanup', {
  skip: process.platform !== 'linux' && process.platform !== 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media lock-cleanup-race-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const childScript = `
    import assert from 'node:assert/strict';
    import net from 'node:net';
    import { syncBuiltinESMExports } from 'node:module';
    import { mock } from 'node:test';
    import { withCrossProcessMediaLocks } from './server/providers/local-media-locks.ts';

    const realCreateServer = net.createServer;
    let activeServers = 0;
    let failWhenActive = 3;
    let emfileCount = 0;
    const batch2CleanupStarted = Promise.withResolvers();
    const allowBatch2CleanupFinish = Promise.withResolvers();
    let delayedOnce = false;

    mock.method(net, 'createServer', function(...args) {
      const server = realCreateServer.apply(this, args);
      const realListen = server.listen.bind(server);
      const realClose = server.close.bind(server);
      let listening = false;
      let isBatch2FirstLock = false;
      server.listen = function(...listenArgs) {
        if (failWhenActive > 0 && activeServers >= failWhenActive) {
          emfileCount += 1;
          queueMicrotask(() => {
            server.emit('error', Object.assign(new Error('too many open files'), { code: 'EMFILE' }));
          });
          return server;
        }
        const cb = typeof listenArgs.at(-1) === 'function' ? listenArgs.pop() : undefined;
        return realListen(...listenArgs, () => {
          listening = true;
          activeServers += 1;
          if (!delayedOnce && activeServers === 3) {
            delayedOnce = true;
            isBatch2FirstLock = true;
          }
          cb?.();
        });
      };
      server.close = function(cb) {
        const finishClose = () => realClose(err => {
          if (listening) {
            listening = false;
            activeServers -= 1;
          }
          cb?.(err);
        });
        if (isBatch2FirstLock) {
          isBatch2FirstLock = false;
          batch2CleanupStarted.resolve();
          void allowBatch2CleanupFinish.promise.then(finishClose);
          return server;
        }
        return finishClose();
      };
      return server;
    });
    syncBuiltinESMExports();

    const held1 = Promise.withResolvers();
    const release1 = Promise.withResolvers();
    const p1 = withCrossProcessMediaLocks(['dir:cr-1', 'inode:cr-1'], performance.now() + 2000, async () => {
      held1.resolve();
      await release1.promise;
    }, { backend: 'ipc' });
    await held1.promise;

    let entered2 = false;
    const p2 = withCrossProcessMediaLocks(['dir:cr-2', 'inode:cr-2'], performance.now() + 2000, async () => {
      entered2 = true;
    }, { backend: 'ipc' });

    // Wait until batch 2 hits EMFILE on its 2nd lock and starts closing its 1st lock,
    // then finish batch 1 completely BEFORE batch 2's partial-lock cleanup finishes.
    await batch2CleanupStarted.promise;
    release1.resolve();
    await p1;
    allowBatch2CleanupFinish.resolve();

    await p2;
    assert.ok(emfileCount >= 1);
    assert.equal(entered2, true);
    assert.equal(activeServers, 0);
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
  ], { timeout: 15_000 });
});
