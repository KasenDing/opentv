import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { rawProcessEnv } from '../server/providers/store.ts';

const run = promisify(execFile);

const FD_BUDGET_HELPERS = `
    function installFdBudget(budget, configPath, hooks = {}) {
      let openFds = 0;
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
          return realListen(...listenArgs, () => { listening = true; openFds += 1; cb?.(); });
        };
        server.close = function(cb) {
          return realClose(err => {
            if (listening) { listening = false; openFds -= 1; }
            cb?.(err);
          });
        };
        return server;
      });
      const realOpen = fs.open;
      mock.method(fs, 'open', async function(target, flags, ...rest) {
        if (hooks.beforeOpen) await hooks.beforeOpen(target, openFds, trackBudget);
        if (trackBudget && openFds >= budget) {
          throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
        }
        openFds += 1;
        try {
          const handle = await realOpen.call(this, target, flags, ...rest);
          hooks.afterOpen?.(target, handle);
          const realClose = handle.close.bind(handle);
          let closed = false;
          handle.close = async () => {
            try { return await realClose(); } finally {
              if (!closed) { closed = true; openFds -= 1; }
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
      return {
        get openFds() { return openFds; },
        get tracking() { return trackBudget; },
        setTrack(v) { trackBudget = v; },
      };
    }
`;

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
  const isolatedHome = join(dir, 'home');
  const locksDir = join(dir, 'locks');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  const childScript = `
    import assert from 'node:assert/strict';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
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
    ${FD_BUDGET_HELPERS}
    const fd = installFdBudget(5, configPath);

    const writerEnv = { OPENTV_TEST_MODE: '1', OPENTV_LIBRARY_LOCKS_DIR: locksDir };
    const writer = new LibraryWriter(location, undefined, writerEnv);

    // 1. Two-file save succeeds under exactly 5 free FDs.
    await writer.run(async () => {
      fd.setTrack(true);
      try {
        await saveLocalMedia({
          model: 'mock',
          outputs: [
            { mimeType: 'image/png', buffer: next1 },
            { mimeType: 'image/png', buffer: next2 },
          ],
        }, first);
      } finally {
        fd.setTrack(false);
      }
    });
    assert.equal(fd.openFds, 0);
    assert.deepEqual(await readFile(first), next1);
    assert.deepEqual(await readFile(second), next2);

    // 2. Rollback after ENOSPC on the second file also succeeds cleanly under 5 free FDs.
    const rollback1 = Buffer.from('library-rollbak-1');
    const rollback2 = Buffer.from('library-rollbak-2');
    const realWrite = proto.write;
    const writeMock = mock.method(proto, 'write', async function(data, ...args) {
      if (Buffer.isBuffer(data) && data.equals(rollback2)) {
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      }
      return realWrite.call(this, data, ...args);
    });
    await writer.run(async () => {
      fd.setTrack(true);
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
        fd.setTrack(false);
        writeMock.mock.restore();
      }
    });
    assert.equal(fd.openFds, 0);
    assert.deepEqual(await readFile(first), next1);
    assert.deepEqual(await readFile(second), next2);

    // 3. A genuinely stale library is still rejected with library_stale even under 5 free FDs.
    await assert.rejects(
      writer.run(async () => {
        await writeConfig(2);
        fd.setTrack(true);
        try {
          await saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: original1 },
              { mimeType: 'image/png', buffer: original2 },
            ],
          }, first);
        } finally {
          fd.setTrack(false);
        }
      }),
      { code: 'library_stale' },
    );
    assert.deepEqual(await readFile(first), next1);
    assert.deepEqual(await readFile(second), next2);
    assert.ok((await readdir(locksDir)).length > 0);
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], {
    timeout: 15_000,
    env: {
      ...rawProcessEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    },
  });
  const homeEntries = await readdir(isolatedHome);
  if (homeEntries.length !== 0) {
    throw new Error(`Expected isolated home to stay empty, found: ${homeEntries.join(', ')}`);
  }
});

test('saveLocalMedia preserves external edits made while reopening the rollback reserve under five descriptors', {
  skip: process.platform !== 'linux' && process.platform !== 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media library-reopen-edit-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const isolatedHome = join(dir, 'home');
  const locksDir = join(dir, 'locks');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  const childScript = `
    import assert from 'node:assert/strict';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import net from 'node:net';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { setTimeout as delay } from 'node:timers/promises';
    import { identifyLibrary, LibraryWriter } from './server/projects/library-lock.ts';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    const root = process.argv[1];
    const libraryDir = join(root, 'projects');
    const locksDir = join(root, 'locks');
    const configPath = join(root, 'projects-location.json');
    await mkdir(libraryDir, { recursive: true });
    const identity = identifyLibrary(libraryDir);
    await writeFile(configPath, JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      active: { path: libraryDir, id: identity.id, volumeId: identity.volumeId },
      knownRoots: [],
    }));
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

    const first = join(libraryDir, 'shot.png');
    const second = join(libraryDir, 'shot-2.png');
    const original1 = Buffer.from('original-shot-1');
    const original2 = Buffer.from('original-shot-2');
    const externalEdit1 = Buffer.from('external-editor-change-during-reserve-reopen-1');
    const externalEdit2 = Buffer.from('external-editor-change-during-reserve-reopen-2');
    const replacement1 = Buffer.from('replacement-shot-1');
    const replacement2 = Buffer.from('replacement-shot-2');
    await writeFile(first, original1);
    await writeFile(second, original2);

    let openFds = 0;
    const budget = 5;
    let trackBudget = false;
    let backupOpenCount = 0;
    let editOnBackupOpen = 0;
    let editTarget = '';
    let editBytes = Buffer.alloc(0);
    let preserveTimestamps = false;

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
      if (trackBudget && typeof target === 'string' && target.endsWith('0.old')) {
        backupOpenCount += 1;
        if (backupOpenCount === editOnBackupOpen) {
          // Delay reserve reacquisition and simulate another process editing the destination in between.
          assert.equal(openFds, 4);
          if (editTarget === second) {
            assert.deepEqual(fsSync.readFileSync(first), replacement1);
          }
          await delay(100);
          const beforeEdit = preserveTimestamps ? fsSync.statSync(editTarget) : undefined;
          fsSync.writeFileSync(editTarget, editBytes);
          if (beforeEdit) {
            fsSync.utimesSync(editTarget, beforeEdit.atimeMs / 1000, beforeEdit.mtimeMs / 1000);
            const afterEdit = fsSync.statSync(editTarget);
            assert.equal(afterEdit.size, beforeEdit.size);
            assert.equal(afterEdit.mtimeMs, beforeEdit.mtimeMs);
          }
        }
      }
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

    const writer = new LibraryWriter(location, undefined, {
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    });

    // 0.old opens: #1 initial acquireReserve, #2 reopen for 1st destination, #3 reopen for 2nd destination.
    // Case 1: external edit hits the first destination while reopening the reserve (2nd open of 0.old).
    backupOpenCount = 0;
    editOnBackupOpen = 2;
    editTarget = first;
    editBytes = externalEdit1;
    await writer.run(async () => {
      trackBudget = true;
      try {
        await assert.rejects(
          saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: replacement1 },
              { mimeType: 'image/png', buffer: replacement2 },
            ],
          }, first),
          error => {
            assert.match(error?.cause?.message ?? error?.message ?? '', /edited during the save|destination changed/i);
            return true;
          },
        );
      } finally {
        trackBudget = false;
      }
    });
    assert.equal(openFds, 0);
    assert.deepEqual(await readFile(first), externalEdit1);
    assert.deepEqual(await readFile(second), original2);

    // Case 2: external edit hits the second destination while reopening the reserve (3rd open of 0.old).
    // First destination must roll back to its pre-save contents, and second keeps the external edit.
    await writeFile(first, original1);
    await writeFile(second, original2);
    backupOpenCount = 0;
    editOnBackupOpen = 3;
    editTarget = second;
    editBytes = externalEdit2;
    await writer.run(async () => {
      trackBudget = true;
      try {
        await assert.rejects(
          saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: replacement1 },
              { mimeType: 'image/png', buffer: replacement2 },
            ],
          }, first),
          error => {
            assert.match(error?.cause?.message ?? error?.message ?? '', /edited during the save|destination changed/i);
            return true;
          },
        );
      } finally {
        trackBudget = false;
      }
    });
    assert.equal(openFds, 0);
    assert.deepEqual(await readFile(first), original1);
    assert.deepEqual(await readFile(second), externalEdit2);

    // Case 3 & 4: edits spanning beyond the 64 KB chunk boundary that preserve size, atime, and mtime.
    const fixedTime = new Date(1_700_000_000 * 1000);
    const largeOriginal1 = Buffer.alloc(70 * 1024, 0x41);
    const largeOriginal2 = Buffer.alloc(70 * 1024, 0x42);
    const sameMetaEdit1 = Buffer.from(largeOriginal1);
    sameMetaEdit1[66 * 1024] ^= 0xff;
    const sameMetaEdit2 = Buffer.from(largeOriginal2);
    sameMetaEdit2[66 * 1024] ^= 0xff;
    assert.equal(sameMetaEdit1.length, largeOriginal1.length);
    assert.equal(sameMetaEdit2.length, largeOriginal2.length);

    const resetLarge = async () => {
      await writeFile(first, largeOriginal1);
      await writeFile(second, largeOriginal2);
      await fs.utimes(first, fixedTime, fixedTime);
      await fs.utimes(second, fixedTime, fixedTime);
    };

    // Case 3: first destination edited with preserved size and mtime (caught by ctime).
    await resetLarge();
    preserveTimestamps = true;
    backupOpenCount = 0;
    editOnBackupOpen = 2;
    editTarget = first;
    editBytes = sameMetaEdit1;
    await writer.run(async () => {
      trackBudget = true;
      try {
        await assert.rejects(
          saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: replacement1 },
              { mimeType: 'image/png', buffer: replacement2 },
            ],
          }, first),
          error => {
            assert.match(error?.cause?.message ?? error?.message ?? '', /destination changed|edited during the save/i);
            return true;
          },
        );
      } finally {
        trackBudget = false;
      }
    });
    assert.equal(openFds, 0);
    assert.deepEqual(await readFile(first), sameMetaEdit1);
    assert.deepEqual(await readFile(second), largeOriginal2);

    // Case 4: second destination edited with preserved size and mtime; first rolls back.
    await resetLarge();
    backupOpenCount = 0;
    editOnBackupOpen = 3;
    editTarget = second;
    editBytes = sameMetaEdit2;
    await writer.run(async () => {
      trackBudget = true;
      try {
        await assert.rejects(
          saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: replacement1 },
              { mimeType: 'image/png', buffer: replacement2 },
            ],
          }, first),
          error => {
            assert.match(error?.cause?.message ?? error?.message ?? '', /destination changed|edited during the save/i);
            return true;
          },
        );
      } finally {
        trackBudget = false;
      }
    });
    assert.equal(openFds, 0);
    assert.deepEqual(await readFile(first), largeOriginal1);
    assert.deepEqual(await readFile(second), sameMetaEdit2);

    // Case 5: edit byte 7 (preserving size and mtime) during reserve-reopen backup verification
    // AFTER the scan has already passed byte 7; post-scan ctime recheck must catch it.
    await resetLarge();
    preserveTimestamps = false;
    backupOpenCount = 0;
    editOnBackupOpen = 0;
    let editedDuringScan = false;
    const expectedDuringScan = Buffer.from(largeOriginal1);
    expectedDuringScan[7] ^= 0xff;
    const realOpenForScan = fs.open;
    const scanOpenMock = mock.method(fs, 'open', async function(target, flags, ...rest) {
      const handle = await realOpenForScan.call(this, target, flags, ...rest);
      if (trackBudget && typeof target === 'string' && target.endsWith('0.old')) {
        const realRead = handle.read.bind(handle);
        handle.read = async (buffer, offset, length, position) => {
          if (!editedDuringScan && position >= 64 * 1024) {
            editedDuringScan = true;
            const beforeEdit = fsSync.statSync(first);
            const fd = fsSync.openSync(first, 'r+');
            try {
              fsSync.writeSync(fd, Buffer.from([expectedDuringScan[7]]), 0, 1, 7);
            } finally {
              fsSync.closeSync(fd);
            }
            fsSync.utimesSync(first, beforeEdit.atimeMs / 1000, beforeEdit.mtimeMs / 1000);
            const afterEdit = fsSync.statSync(first);
            assert.equal(afterEdit.size, beforeEdit.size);
            assert.equal(afterEdit.mtimeMs, beforeEdit.mtimeMs);
          }
          return realRead(buffer, offset, length, position);
        };
      }
      return handle;
    });
    syncBuiltinESMExports();
    await writer.run(async () => {
      trackBudget = true;
      try {
        await assert.rejects(
          saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: replacement1 },
              { mimeType: 'image/png', buffer: replacement2 },
            ],
          }, first),
          error => {
            assert.match(error?.cause?.message ?? error?.message ?? '', /edited during the save|destination changed/i);
            return true;
          },
        );
      } finally {
        trackBudget = false;
        scanOpenMock.mock.restore();
        syncBuiltinESMExports();
      }
    });
    assert.equal(editedDuringScan, true);
    assert.equal(openFds, 0);
    assert.deepEqual(await readFile(first), expectedDuringScan);
    assert.deepEqual(await readFile(second), largeOriginal2);
    assert.ok((await readdir(locksDir)).length > 0);
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], {
    timeout: 15_000,
    env: {
      ...rawProcessEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    },
  });
  const homeEntries = await readdir(isolatedHome);
  if (homeEntries.length !== 0) {
    throw new Error(`Expected isolated home to stay empty, found: ${homeEntries.join(', ')}`);
  }
});

test('saveLocalMedia revalidates chunks immediately before overwriting when ctime and mtime do not change', {
  skip: process.platform !== 'linux' && process.platform !== 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media chunk-recheck-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const isolatedHome = join(dir, 'home');
  const locksDir = join(dir, 'locks');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  const childScript = `
    import assert from 'node:assert/strict';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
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
    const identity = identifyLibrary(libraryDir);
    await writeFile(configPath, JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      active: { path: libraryDir, id: identity.id, volumeId: identity.volumeId },
      knownRoots: [],
    }));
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

    const first = join(libraryDir, 'frame.bin');
    const second = join(libraryDir, 'frame-2.bin');
    const original1 = Buffer.alloc(192 * 1024, 0x41);
    const original2 = Buffer.alloc(16, 0x42);
    const replacement1 = Buffer.alloc(192 * 1024, 0x51);
    const replacement2 = Buffer.alloc(16, 0x52);
    const editOffset = 64 * 1024 + 7;
    const editByte = 0xfe;
    await writeFile(first, original1);
    await writeFile(second, original2);
    const pinnedCtimeNs = (await fs.lstat(first, { bigint: true })).ctimeNs;
    const pinnedMtimeNs = (await fs.lstat(first, { bigint: true })).mtimeNs;

    // Simulate an already-dirty shared-mapping write that leaves ctimeNs and mtimeNs unchanged.
    const realLstat = fs.lstat;
    mock.method(fs, 'lstat', async (target, opts) => {
      const info = await realLstat(target, opts);
      if (target === first && opts?.bigint) {
        info.ctimeNs = pinnedCtimeNs;
        info.mtimeNs = pinnedMtimeNs;
      }
      return info;
    });

    let edited = false;
    ${FD_BUDGET_HELPERS}
    const fd = installFdBudget(5, configPath, {
      afterOpen(target, handle) {
        if (target === first) {
          const realStat = handle.stat.bind(handle);
          handle.stat = async (opts) => {
            const info = await realStat(opts);
            if (opts?.bigint) {
              info.ctimeNs = pinnedCtimeNs;
              info.mtimeNs = pinnedMtimeNs;
            }
            return info;
          };
        } else if (typeof target === 'string' && target.endsWith('0.old')) {
          const realRead = handle.read.bind(handle);
          handle.read = async (buffer, offset, length, position) => {
            if (!edited && position === 0 && length > 1) {
              edited = true;
              const rawFd = fsSync.openSync(first, 'r+');
              try {
                fsSync.writeSync(rawFd, Buffer.from([editByte]), 0, 1, editOffset);
              } finally {
                fsSync.closeSync(rawFd);
              }
            }
            return realRead(buffer, offset, length, position);
          };
        }
      },
    });

    const writer = new LibraryWriter(location, undefined, {
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    });
    await writer.run(async () => {
      fd.setTrack(true);
      try {
        await assert.rejects(
          saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: replacement1 },
              { mimeType: 'image/png', buffer: replacement2 },
            ],
          }, first),
          error => {
            assert.match(error?.cause?.message ?? error?.message ?? '', /edited during the save/i);
            assert.doesNotMatch(error?.message ?? '', /rollback failed/i);
            return true;
          },
        );
      } finally {
        fd.setTrack(false);
      }
    });
    assert.equal(edited, true);
    assert.equal(fd.openFds, 0);
    const expected1 = Buffer.from(original1);
    expected1[editOffset] = editByte;
    assert.deepEqual(await readFile(first), expected1);
    assert.deepEqual(await readFile(second), original2);
    assert.ok((await readdir(locksDir)).length > 0);
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], {
    timeout: 15_000,
    env: {
      ...rawProcessEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    },
  });
  const homeEntries = await readdir(isolatedHome);
  if (homeEntries.length !== 0) {
    throw new Error(`Expected isolated home to stay empty, found: ${homeEntries.join(', ')}`);
  }
});

test('saveLocalMedia preserves already-dirty MAP_SHARED edits during reserve-reopen verification', {
  skip: process.platform !== 'linux',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media mmap-dirty-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const isolatedHome = join(dir, 'home');
  const locksDir = join(dir, 'locks');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  const childScript = `
    import assert from 'node:assert/strict';
    import { spawn, spawnSync } from 'node:child_process';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import net from 'node:net';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { setTimeout as delay } from 'node:timers/promises';
    import { identifyLibrary, LibraryWriter } from './server/projects/library-lock.ts';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    if (spawnSync('python3', ['--version']).status !== 0) {
      process.exit(0);
    }

    const root = process.argv[1];
    const libraryDir = join(root, 'projects');
    const locksDir = join(root, 'locks');
    const configPath = join(root, 'projects-location.json');
    await mkdir(libraryDir, { recursive: true });
    const identity = identifyLibrary(libraryDir);
    await writeFile(configPath, JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      active: { path: libraryDir, id: identity.id, volumeId: identity.volumeId },
      knownRoots: [],
    }));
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

    const first = join(libraryDir, 'mapped.bin');
    const second = join(libraryDir, 'mapped-2.bin');
    const size = 256 * 1024;
    const editOffset = 64 * 1024 + 7;
    const original1 = Buffer.alloc(size, 0x41);
    const original2 = Buffer.alloc(16, 0x42);
    const replacement1 = Buffer.alloc(size, 0x51);
    const replacement2 = Buffer.alloc(16, 0x52);
    await writeFile(first, original1);
    await writeFile(second, original2);

    const py = spawn('python3', ['-u', '-c', [
      'import mmap, os, sys',
      'fd = os.open(sys.argv[1], os.O_RDWR)',
      'buf = mmap.mmap(fd, int(sys.argv[2]), mmap.MAP_SHARED)',
      'off = int(sys.argv[3])',
      'buf[off] = 0x7a',
      'print("ready", flush=True)',
      'sys.stdin.readline()',
      'buf[off] = 0xfe',
      'print("edited", flush=True)',
      'buf.close()',
      'os.close(fd)',
    ].join('; '), first, String(size), String(editOffset)], { stdio: ['pipe', 'pipe', 'inherit'] });

    const waitLine = (expected) => new Promise((resolve, reject) => {
      let text = '';
      const onData = (chunk) => {
        text += chunk.toString('utf8');
        if (text.includes(expected)) {
          py.stdout.off('data', onData);
          resolve();
        }
      };
      py.stdout.on('data', onData);
      py.once('exit', code => reject(new Error('python3 exited early: ' + code)));
    });

    try {
      await waitLine('ready');
      await delay(50);
      const beforeEdit = await fs.lstat(first, { bigint: true });

      let edited = false;
      ${FD_BUDGET_HELPERS}
      const fd = installFdBudget(5, configPath, {
        afterOpen(target, handle) {
          if (typeof target === 'string' && target.endsWith('0.old')) {
            const realRead = handle.read.bind(handle);
            handle.read = async (buffer, offset, length, position) => {
              if (!edited && position === 0 && length > 1) {
                edited = true;
                py.stdin.write('go\\n');
                await waitLine('edited');
              }
              return realRead(buffer, offset, length, position);
            };
          }
        },
      });

      const writer = new LibraryWriter(location, undefined, {
        OPENTV_TEST_MODE: '1',
        OPENTV_LIBRARY_LOCKS_DIR: locksDir,
      });
      await writer.run(async () => {
        fd.setTrack(true);
        try {
          await assert.rejects(
            saveLocalMedia({
              model: 'mock',
              outputs: [
                { mimeType: 'image/png', buffer: replacement1 },
                { mimeType: 'image/png', buffer: replacement2 },
              ],
            }, first),
            error => {
              assert.match(error?.cause?.message ?? error?.message ?? '', /edited during the save|destination changed/i);
              assert.doesNotMatch(error?.message ?? '', /rollback failed/i);
              return true;
            },
          );
        } finally {
          fd.setTrack(false);
        }
      });
      const afterEdit = await fs.lstat(first, { bigint: true });
      assert.equal(afterEdit.size, beforeEdit.size);
      assert.equal(edited, true);
      assert.equal(fd.openFds, 0);
      const expected1 = Buffer.from(original1);
      expected1[editOffset] = 0xfe;
      assert.deepEqual(await readFile(first), expected1);
      assert.deepEqual(await readFile(second), original2);
      assert.ok((await readdir(locksDir)).length > 0);
    } finally {
      py.kill();
    }
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], {
    timeout: 15_000,
    env: {
      ...rawProcessEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    },
  });
  const homeEntries = await readdir(isolatedHome);
  if (homeEntries.length !== 0) {
    throw new Error(`Expected isolated home to stay empty, found: ${homeEntries.join(', ')}`);
  }
});

test('saveLocalMedia detects an ordinary staging edit that preserves size and mtime via ctime', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media staging-ctime-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const childScript = `
    import assert from 'node:assert/strict';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { readFile, writeFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    const root = process.argv[1];
    const first = join(root, 'frame.png');
    const second = join(root, 'frame-2.png');
    const fixedSec = 1_700_000_000;
    const original1 = Buffer.alloc(70 * 1024, 0x31);
    const original2 = Buffer.alloc(16, 0x32);
    const edited1 = Buffer.from(original1);
    edited1[7] ^= 0xff;
    await writeFile(first, original1);
    await writeFile(second, original2);
    await fs.utimes(first, fixedSec, fixedSec);
    await fs.utimes(second, fixedSec, fixedSec);

    let edited = false;
    const realCopyFile = fs.copyFile;
    const copyMock = mock.method(fs, 'copyFile', async (src, dest, mode) => {
      await realCopyFile(src, dest, mode);
      if (!edited && src === first) {
        edited = true;
        const before = fsSync.statSync(first);
        const fd = fsSync.openSync(first, 'r+');
        try {
          fsSync.writeSync(fd, Buffer.from([edited1[7]]), 0, 1, 7);
        } finally {
          fsSync.closeSync(fd);
        }
        fsSync.utimesSync(first, before.atimeMs / 1000, before.mtimeMs / 1000);
        const after = fsSync.statSync(first);
        assert.equal(after.size, before.size);
        assert.equal(after.mtimeMs, before.mtimeMs);
      }
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        saveLocalMedia({
          model: 'mock',
          outputs: [
            { mimeType: 'image/png', buffer: Buffer.from('next-1') },
            { mimeType: 'image/png', buffer: Buffer.from('next-2') },
          ],
        }, first),
        error => {
          assert.match(error?.cause?.message ?? error?.message ?? '', /destination changed/i);
          return true;
        },
      );
    } finally {
      copyMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(edited, true);
    assert.deepEqual(await readFile(first), edited1);
    assert.deepEqual(await readFile(second), original2);
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], { timeout: 15_000 });
});

test('saveLocalMedia with a configured LibraryWriter saves and rolls back two new files within two descriptors', {
  skip: process.platform !== 'linux' && process.platform !== 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media library-new-2fd-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const isolatedHome = join(dir, 'home');
  const locksDir = join(dir, 'locks');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  const childScript = `
    import assert from 'node:assert/strict';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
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

    ${FD_BUDGET_HELPERS}
    const fd = installFdBudget(2, configPath);

    const writer = new LibraryWriter(location, undefined, {
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    });

    // 1. Two new files succeed within exactly 2 free FDs (1 IPC dir lock + 1 reserve).
    const first = join(libraryDir, 'fresh.png');
    const second = join(libraryDir, 'fresh-2.png');
    const next1 = Buffer.from('new-file-contents-1');
    const next2 = Buffer.from('new-file-contents-2');
    await writer.run(async () => {
      fd.setTrack(true);
      try {
        await saveLocalMedia({
          model: 'mock',
          outputs: [
            { mimeType: 'image/png', buffer: next1 },
            { mimeType: 'image/png', buffer: next2 },
          ],
        }, first);
      } finally {
        fd.setTrack(false);
      }
    });
    assert.equal(fd.openFds, 0);
    assert.deepEqual(await readFile(first), next1);
    assert.deepEqual(await readFile(second), next2);

    // 2. Failing the second rename rolls back the first new file within 2 free FDs.
    const rollbackFirst = join(libraryDir, 'rollback.png');
    const rollbackSecond = join(libraryDir, 'rollback-2.png');
    const realRename = fs.rename;
    const renameMock = mock.method(fs, 'rename', async (from, to) => {
      if (to === rollbackSecond) {
        throw Object.assign(new Error('simulated rename failure'), { code: 'EIO' });
      }
      return realRename(from, to);
    });
    syncBuiltinESMExports();
    await writer.run(async () => {
      fd.setTrack(true);
      try {
        await assert.rejects(
          saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: next1 },
              { mimeType: 'image/png', buffer: next2 },
            ],
          }, rollbackFirst),
          error => {
            assert.equal(error?.code, 'EIO');
            assert.doesNotMatch(error?.message ?? '', /rollback failed/i);
            return true;
          },
        );
      } finally {
        fd.setTrack(false);
        renameMock.mock.restore();
        syncBuiltinESMExports();
      }
    });
    assert.equal(fd.openFds, 0);
    assert.deepEqual((await readdir(libraryDir)).sort(), ['fresh-2.png', 'fresh.png']);
    assert.ok((await readdir(locksDir)).length > 0);
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], {
    timeout: 15_000,
    env: {
      ...rawProcessEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    },
  });
  const homeEntries = await readdir(isolatedHome);
  if (homeEntries.length !== 0) {
    throw new Error(`Expected isolated home to stay empty, found: ${homeEntries.join(', ')}`);
  }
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

test('saveLocalMedia preserves concurrent appends across equal-length, shorter, and longer replacements under five descriptors', {
  skip: process.platform !== 'linux' && process.platform !== 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media concurrent-append-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const isolatedHome = join(dir, 'home');
  const locksDir = join(dir, 'locks');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  const childScript = `
    import assert from 'node:assert/strict';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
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
    const identity = identifyLibrary(libraryDir);
    await writeFile(configPath, JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      active: { path: libraryDir, id: identity.id, volumeId: identity.volumeId },
      knownRoots: [],
    }));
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

    const first = join(libraryDir, 'clip.bin');
    const second = join(libraryDir, 'clip-2.bin');
    const original1 = Buffer.alloc(192 * 1024, 0x41);
    const original2 = Buffer.alloc(16, 0x42);
    const appended = Buffer.from('APND');
    const cases = [
      { name: 'equal-mid', next: Buffer.alloc(192 * 1024, 0x51), triggerAfterFirstChunk: true, singleFdRollback: false },
      { name: 'shorter-mid', next: Buffer.alloc(128 * 1024, 0x52), triggerAfterFirstChunk: true, singleFdRollback: false },
      { name: 'shorter-pre-truncate', next: Buffer.alloc(128 * 1024, 0x53), triggerAfterFirstChunk: false, singleFdRollback: false },
      { name: 'longer-pre-tail', next: Buffer.alloc(256 * 1024, 0x54), triggerAfterFirstChunk: false, singleFdRollback: false },
      { name: 'shorter-1fd-rollback', next: Buffer.alloc(128 * 1024, 0x55), triggerAfterFirstChunk: true, singleFdRollback: true },
    ];

    let activeCase = null;
    let appendedOnce = false;
    let forceSingleFdOnce = false;
    ${FD_BUDGET_HELPERS}
    const fd = installFdBudget(5, configPath, {
      async beforeOpen(target, openFds, trackBudget) {
        if (trackBudget && activeCase?.singleFdRollback && forceSingleFdOnce && target === first && openFds === 3) {
          forceSingleFdOnce = false;
          throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
        }
      },
      afterOpen(target, handle) {
        if (target === first) {
          const realWrite = handle.write.bind(handle);
          handle.write = async (buffer, offset, length, position) => {
            const res = await realWrite(buffer, offset, length, position);
            if (activeCase && !appendedOnce && Buffer.isBuffer(buffer) && buffer.buffer === activeCase.next.buffer) {
              const endOffset = position + res.bytesWritten;
              const overlap = Math.min(activeCase.next.length, original1.length);
              const hit = activeCase.triggerAfterFirstChunk
                ? position === 0
                : endOffset === overlap;
              if (hit) {
                appendedOnce = true;
                fsSync.appendFileSync(first, appended);
                if (activeCase.singleFdRollback) forceSingleFdOnce = true;
              }
            }
            return res;
          };
        }
      },
    });

    const writer = new LibraryWriter(location, undefined, {
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    });

    for (const testCase of cases) {
      await writeFile(first, original1);
      await writeFile(second, original2);
      activeCase = testCase;
      appendedOnce = false;
      forceSingleFdOnce = false;
      await writer.run(async () => {
        fd.setTrack(true);
        try {
          await assert.rejects(
            saveLocalMedia({
              model: 'mock',
              outputs: [
                { mimeType: 'image/png', buffer: testCase.next },
                { mimeType: 'image/png', buffer: Buffer.alloc(16, 0x62) },
              ],
            }, first),
            error => {
              assert.match(error?.cause?.message ?? error?.message ?? '', /edited during the save/i, testCase.name);
              assert.doesNotMatch(error?.message ?? '', /rollback failed/i, testCase.name);
              return true;
            },
          );
        } finally {
          fd.setTrack(false);
        }
      });
      assert.equal(appendedOnce, true, testCase.name);
      assert.equal(fd.openFds, 0, testCase.name);
      assert.deepEqual(await readFile(first), Buffer.concat([original1, appended]), testCase.name);
      assert.deepEqual(await readFile(second), original2, testCase.name);
    }

    // Same-size edit in the discarded tail right before truncation must also survive.
    const tailEditOffset = 150 * 1024;
    const tailEdited = Buffer.from(original1);
    tailEdited[tailEditOffset] ^= 0xff;
    await writeFile(first, original1);
    await writeFile(second, original2);
    activeCase = null;
    let tailEditedOnce = false;
    const realOpen = fs.open;
    const openMock = mock.method(fs, 'open', async function(target, flags, ...rest) {
      const handle = await realOpen.call(this, target, flags, ...rest);
      if (target === first) {
        const realWrite = handle.write.bind(handle);
        handle.write = async (buffer, offset, length, position) => {
          const res = await realWrite(buffer, offset, length, position);
          if (!tailEditedOnce && position + res.bytesWritten === 128 * 1024) {
            tailEditedOnce = true;
            const rawFd = fsSync.openSync(first, 'r+');
            try {
              fsSync.writeSync(rawFd, Buffer.from([tailEdited[tailEditOffset]]), 0, 1, tailEditOffset);
            } finally {
              fsSync.closeSync(rawFd);
            }
          }
          return res;
        };
      }
      return handle;
    });
    syncBuiltinESMExports();
    try {
      await writer.run(async () => {
        fd.setTrack(true);
        try {
          await assert.rejects(
            saveLocalMedia({
              model: 'mock',
              outputs: [
                { mimeType: 'image/png', buffer: Buffer.alloc(128 * 1024, 0x56) },
                { mimeType: 'image/png', buffer: Buffer.alloc(16, 0x62) },
              ],
            }, first),
            error => {
              assert.match(error?.cause?.message ?? error?.message ?? '', /edited during the save/i);
              assert.doesNotMatch(error?.message ?? '', /rollback failed/i);
              return true;
            },
          );
        } finally {
          fd.setTrack(false);
        }
      });
    } finally {
      openMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(tailEditedOnce, true);
    assert.equal(fd.openFds, 0);
    assert.deepEqual(await readFile(first), tailEdited);
    assert.deepEqual(await readFile(second), original2);
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], {
    timeout: 20_000,
    env: {
      ...rawProcessEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    },
  });
  const homeEntries = await readdir(isolatedHome);
  if (homeEntries.length !== 0) {
    throw new Error(`Expected isolated home to stay empty, found: ${homeEntries.join(', ')}`);
  }
});

test('saveLocalMedia preserves a 4-byte external truncate-and-rewrite during a 48 MiB chunked write', {
  skip: process.platform !== 'linux' && process.platform !== 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media truncate-rewrite-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const isolatedHome = join(dir, 'home');
  const locksDir = join(dir, 'locks');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  const childScript = `
    import assert from 'node:assert/strict';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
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
    const identity = identifyLibrary(libraryDir);
    await writeFile(configPath, JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      active: { path: libraryDir, id: identity.id, volumeId: identity.volumeId },
      knownRoots: [],
    }));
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

    const first = join(libraryDir, 'large.bin');
    const second = join(libraryDir, 'large-2.bin');
    const size = 48 * 1024 * 1024;
    const original1 = Buffer.alloc(size, 0x41);
    const original2 = Buffer.alloc(16, 0x42);
    const replacement1 = Buffer.alloc(size, 0x51);
    const replacement2 = Buffer.alloc(16, 0x52);
    const external = Buffer.from('WXYZ');
    const triggerOffset = 17 * 1024 * 1024;

    await writeFile(first, original1);
    await writeFile(second, original2);

    // Case 1: external truncate-and-rewrite hits between backup verification and
    // the positional write near 17 MiB; no sparse zero-filled gap may be written.
    let mode = 'pre-chunk-write';
    let replaced = false;
    let shortWriteDone = false;
    ${FD_BUDGET_HELPERS}
    const fd = installFdBudget(5, configPath, {
      afterOpen(target, handle) {
        if (target === first) {
          const realStat = handle.stat.bind(handle);
          const realWrite = handle.write.bind(handle);
          let sawTriggerChunk = false;
          handle.write = async (buffer, offset, length, position) => {
            if (mode === 'pre-chunk-write' && !replaced && position >= triggerOffset) {
              // Ensure the hook only fires if the code failed to stat before writing.
              assert.fail('positional write executed after external truncate-and-rewrite');
            }
            if (mode === 'short-write' && !shortWriteDone && position >= triggerOffset && length > 64 * 1024) {
              shortWriteDone = true;
              const partial = await realWrite(buffer, offset, 64 * 1024, position);
              fsSync.writeFileSync(first, external);
              replaced = true;
              return partial;
            }
            if (mode === 'pre-chunk-write' && !replaced && position + length >= triggerOffset) {
              sawTriggerChunk = true;
            }
            return realWrite(buffer, offset, length, position);
          };
          handle.stat = async (opts) => {
            if (mode === 'pre-chunk-write' && sawTriggerChunk && !replaced) {
              replaced = true;
              fsSync.writeFileSync(first, external);
            }
            return realStat(opts);
          };
        }
      },
    });

    const writer = new LibraryWriter(location, undefined, {
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    });

    await writer.run(async () => {
      fd.setTrack(true);
      try {
        await assert.rejects(
          saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: replacement1 },
              { mimeType: 'image/png', buffer: replacement2 },
            ],
          }, first),
          error => {
            assert.match(error?.cause?.cause?.message ?? error?.cause?.message ?? error?.message ?? '', /edited during the save/i);
            return true;
          },
        );
      } finally {
        fd.setTrack(false);
      }
    });
    assert.equal(replaced, true);
    assert.equal(fd.openFds, 0);
    assert.deepEqual(await readFile(first), external);
    assert.deepEqual(await readFile(second), original2);

    // Case 2: external truncate-and-rewrite hits between a short positional write
    // and its continuation inside writeBytes; no sparse gap may be created.
    await writeFile(first, original1);
    await writeFile(second, original2);
    mode = 'short-write';
    replaced = false;
    shortWriteDone = false;
    await writer.run(async () => {
      fd.setTrack(true);
      try {
        await assert.rejects(
          saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: replacement1 },
              { mimeType: 'image/png', buffer: replacement2 },
            ],
          }, first),
          error => {
            assert.match(error?.cause?.cause?.message ?? error?.cause?.message ?? error?.message ?? '', /edited during the save/i);
            return true;
          },
        );
      } finally {
        fd.setTrack(false);
      }
    });
    assert.equal(shortWriteDone, true);
    assert.equal(replaced, true);
    assert.equal(fd.openFds, 0);
    assert.deepEqual(await readFile(first), external);
    assert.deepEqual(await readFile(second), original2);
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], {
    timeout: 30_000,
    env: {
      ...rawProcessEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    },
  });
  const homeEntries = await readdir(isolatedHome);
  if (homeEntries.length !== 0) {
    throw new Error(`Expected isolated home to stay empty, found: ${homeEntries.join(', ')}`);
  }
});
