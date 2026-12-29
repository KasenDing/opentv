import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { link, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { saveLocalMedia } from '../server/providers/local-media-save.ts';
import { rawProcessEnv } from '../server/providers/store.ts';
import { makeValidPng } from './fixtures/media.ts';

function childEnv(customTmp?: string): NodeJS.ProcessEnv {
  const source = rawProcessEnv();
  const base: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'COMSPEC', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP']) {
    const val = source[key];
    if (val !== undefined) base[key] = val;
  }
  if (customTmp) {
    base.TMPDIR = customTmp;
    base.TEMP = customTmp;
    base.TMP = customTmp;
  }
  return base;
}

function createOpenTvDb(dbPath: string, token: string, pid: number) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = DELETE; CREATE TABLE opentv_media_lock (kind TEXT NOT NULL, version INTEGER NOT NULL, token TEXT NOT NULL, pid INTEGER NOT NULL)');
    db.prepare('INSERT INTO opentv_media_lock (kind, version, token, pid) VALUES (?, ?, ?, ?)').run('opentv-media-lock', 1, token, pid);
  } finally {
    db.close();
  }
}

// Create a genuine SQLite hot rollback journal (magic d9 d5 05 f9 20 a1 63 d7)
// that causes read-only opens to fail with SQLITE_READONLY_RECOVERY (errcode 776).
async function createHotJournalPair(srcDbPath: string, destDbPath: string, updateSql: string) {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), 'media hot-src-')));
  try {
    const workDb = join(workDir, 'work.db');
    await fs.copyFile(srcDbPath, workDb);
    const db = new DatabaseSync(workDb);
    try {
      db.exec(`PRAGMA cache_size = 1; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE; ${updateSql}`);
      const journalBytes = await readFile(`${workDb}-journal`);
      const hotJournal = Buffer.from(journalBytes);
      Buffer.from('d9d505f920a163d7', 'hex').copy(hotJournal, 0);
      await fs.copyFile(workDb, destDbPath);
      await writeFile(`${destDbPath}-journal`, hotJournal);
      db.exec('ROLLBACK');
    } finally {
      db.close();
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

test('unrelated .init files, standalone journals, owner.*.tmp, and mixed lock dirs survive byte-for-byte', async t => {
  const png = makeValidPng(251);
  const original = makeValidPng(250);

  // 1. Text file named .init-19990101-01.db
  const dir1 = await realpath(await mkdtemp(join(tmpdir(), 'media keep-init-txt-')));
  t.after(() => rm(dir1, { recursive: true, force: true }));
  const lock1 = join(dir1, '.opentv-media.lock');
  await mkdir(lock1);
  const textInitPath = join(lock1, '.init-19990101-01.db');
  const textInitBytes = Buffer.from('not a sqlite database — user notes\n');
  await writeFile(textInitPath, textInitBytes);
  await writeFile(join(dir1, 'frame.png'), original);
  await assert.rejects(
    saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: png, mimeType: 'image/png' }] }, join(dir1, 'frame.png')),
    { code: 'EEXIST' },
  );
  assert.deepEqual(await readFile(textInitPath), textInitBytes);
  assert.deepEqual(await readFile(join(dir1, 'frame.png')), original);

  // 2. Standalone .init-cafe.db-journal containing transaction data
  const dir2 = await realpath(await mkdtemp(join(tmpdir(), 'media keep-journal-')));
  t.after(() => rm(dir2, { recursive: true, force: true }));
  const lock2 = join(dir2, '.opentv-media.lock');
  await mkdir(lock2);
  const journalPath = join(lock2, '.init-cafe.db-journal');
  const journalBytes = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7, 0x01, 0x02, 0x03, 0x04]);
  await writeFile(journalPath, journalBytes);
  await assert.rejects(
    saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: png, mimeType: 'image/png' }] }, join(dir2, 'frame.png')),
    { code: 'EEXIST' },
  );
  assert.deepEqual(await readFile(journalPath), journalBytes);

  // 3a. Standalone owner.cafe.tmp containing JSON with the expected OpenTV prefix (failed save)
  const dir3 = await realpath(await mkdtemp(join(tmpdir(), 'media keep-owner-tmp-')));
  t.after(() => rm(dir3, { recursive: true, force: true }));
  const lock3 = join(dir3, '.opentv-media.lock');
  await mkdir(lock3);
  const ownerTmpPath = join(lock3, 'owner.cafe.tmp');
  const ownerTmpBytes = Buffer.from('{"kind":"opentv-media-lock","custom":"keep-these-bytes"}');
  await writeFile(ownerTmpPath, ownerTmpBytes);
  await assert.rejects(
    saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: png, mimeType: 'image/png' }] }, join(dir3, 'frame.png')),
    { code: 'EEXIST' },
  );
  assert.deepEqual(await readFile(ownerTmpPath), ownerTmpBytes);

  // 3b. Unrelated owner.cafe.tmp alongside a recoverable OpenTV holder.db (successful save)
  const dir3b = await realpath(await mkdtemp(join(tmpdir(), 'media keep-owner-tmp-ok-')));
  t.after(() => rm(dir3b, { recursive: true, force: true }));
  const lock3b = join(dir3b, '.opentv-media.lock');
  await mkdir(lock3b);
  createOpenTvDb(join(lock3b, 'holder.db'), 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 999_999_999);
  const ownerTmpPath3b = join(lock3b, 'owner.cafe.tmp');
  await writeFile(ownerTmpPath3b, ownerTmpBytes);
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: png, mimeType: 'image/png' }] }, join(dir3b, 'frame.png'));
  assert.deepEqual(await readFile(join(dir3b, 'frame.png')), png);
  assert.deepEqual(await readFile(ownerTmpPath3b), ownerTmpBytes);

  // 4. .init-999999999-cafe.db alongside keep.txt: BOTH must survive byte-for-byte on EEXIST
  const dir4 = await realpath(await mkdtemp(join(tmpdir(), 'media keep-mixed-init-')));
  t.after(() => rm(dir4, { recursive: true, force: true }));
  const lock4 = join(dir4, '.opentv-media.lock');
  await mkdir(lock4);
  const mixedInitPath = join(lock4, '.init-999999999-cafe.db');
  const keepPath = join(lock4, 'keep.txt');
  createOpenTvDb(mixedInitPath, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 999_999_999);
  const mixedInitBytes = await readFile(mixedInitPath);
  const keepBytes = Buffer.from('do not delete anything in this folder\n');
  await writeFile(keepPath, keepBytes);
  await assert.rejects(
    saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: png, mimeType: 'image/png' }] }, join(dir4, 'frame.png')),
    { code: 'EEXIST' },
  );
  assert.deepEqual(await readFile(mixedInitPath), mixedInitBytes);
  assert.deepEqual(await readFile(keepPath), keepBytes);
});

test('hot-journal recovery recovers OpenTV holder.db and .init-*.db while preserving unrelated hot-journal DBs', async t => {
  const retry1 = makeValidPng(261);
  const retry2 = makeValidPng(262);
  const deadPid = 999_999_999;

  // 1. OpenTV holder.db + hot holder.db-journal
  const dir1 = await realpath(await mkdtemp(join(tmpdir(), 'media hot-holder-')));
  t.after(() => rm(dir1, { recursive: true, force: true }));
  const lock1 = join(dir1, '.opentv-media.lock');
  await mkdir(lock1);
  const seed1 = join(dir1, 'seed.db');
  createOpenTvDb(seed1, 'cccccccc-cccc-cccc-cccc-cccccccccccc', deadPid);
  await createHotJournalPair(seed1, join(lock1, 'holder.db'), 'UPDATE opentv_media_lock SET pid = 123456;');
  await rm(seed1);

  const target1 = join(dir1, 'frame.png');
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: retry1, mimeType: 'image/png' }] }, target1);
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: retry2, mimeType: 'image/png' }] }, target1);
  assert.deepEqual(await readFile(target1), retry2);
  assert.equal((await readdir(dir1)).some(name => name.startsWith('.opentv-media.lock')), false);

  // 2. OpenTV .init-<deadPid>-<uuid>.db + hot .init-<deadPid>-<uuid>.db-journal
  const dir2 = await realpath(await mkdtemp(join(tmpdir(), 'media hot-init-')));
  t.after(() => rm(dir2, { recursive: true, force: true }));
  const lock2 = join(dir2, '.opentv-media.lock');
  await mkdir(lock2);
  const seed2 = join(dir2, 'seed.db');
  createOpenTvDb(seed2, 'dddddddd-dddd-dddd-dddd-dddddddddddd', deadPid);
  const hotInit = join(lock2, `.init-${deadPid}-dddddddd-dddd-dddd-dddd-dddddddddddd.db`);
  await createHotJournalPair(seed2, hotInit, 'UPDATE opentv_media_lock SET pid = 654321;');
  await rm(seed2);

  const target2 = join(dir2, 'frame.png');
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: retry1, mimeType: 'image/png' }] }, target2);
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: retry2, mimeType: 'image/png' }] }, target2);
  assert.deepEqual(await readFile(target2), retry2);
  assert.equal((await readdir(dir2)).some(name => name.startsWith('.opentv-media.lock')), false);

  // 3. Unrelated user SQLite DB + hot journal survives 100% byte-for-byte untouched
  const dir3 = await realpath(await mkdtemp(join(tmpdir(), 'media hot-foreign-')));
  t.after(() => rm(dir3, { recursive: true, force: true }));
  const lock3 = join(dir3, '.opentv-media.lock');
  await mkdir(lock3);
  const seed3 = join(dir3, 'seed-user.db');
  const udb = new DatabaseSync(seed3);
  udb.exec("PRAGMA journal_mode = DELETE; CREATE TABLE user_records (id INT, note TEXT); INSERT INTO user_records VALUES (1, 'orig');");
  udb.close();
  const foreignHot = join(lock3, 'holder.db');
  await createHotJournalPair(seed3, foreignHot, "UPDATE user_records SET note = 'uncommitted';");
  await rm(seed3);
  const origDbBytes = await readFile(foreignHot);
  const origJournalBytes = await readFile(`${foreignHot}-journal`);

  await assert.rejects(
    saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: retry1, mimeType: 'image/png' }] }, join(dir3, 'frame.png')),
    { code: 'EEXIST' },
  );
  assert.deepEqual(await readFile(foreignHot), origDbBytes);
  assert.deepEqual(await readFile(`${foreignHot}-journal`), origJournalBytes);
});

test('concurrent recovery never recreates a zero-byte holder.db after another writer unlinks it', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media conc-rec-')));
  const tmpA = await realpath(await mkdtemp(join(tmpdir(), 'media conc-rec-tmpA-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => rm(tmpA, { recursive: true, force: true }));

  const lockDir = join(dir, '.opentv-media.lock');
  await mkdir(lockDir);
  const holderPath = join(lockDir, 'holder.db');
  createOpenTvDb(holderPath, 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 999_999_999);

  const target = join(dir, 'shot.png');
  const bytesA = makeValidPng(271);
  const bytesB = makeValidPng(272);
  const bytesC = makeValidPng(273);
  const inA = join(tmpA, 'a.png');
  await writeFile(inA, bytesA);

  // Child A pauses right after reading holder.db's header (the 2nd read inside tryTakeOverHolder)
  // while parent completes recovery and removes holder.db + lockDir.
  const raceScript = `
    import fs, { readFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';

    const [target, holderPath, inputFile] = process.argv.slice(1);
    let openCount = 0;
    const realOpen = fs.open;
    fs.open = async (p, ...rest) => {
      const handle = await realOpen(p, ...rest);
      if (String(p) === holderPath) {
        openCount++;
        if (openCount === 2) {
          const realClose = handle.close.bind(handle);
          handle.close = async () => {
            await realClose();
            process.send?.('header-read');
            await new Promise(resolve => process.once('message', () => resolve()));
          };
        }
      }
      return handle;
    };
    syncBuiltinESMExports();
    const { saveLocalMedia } = await import('./server/providers/local-media-save.ts');
    const buffer = await readFile(inputFile);
    await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer, mimeType: 'image/png' }] }, target);
    process.disconnect?.();
  `;

  const childA = spawn(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', raceScript, target, holderPath, inA],
    { env: childEnv(tmpA), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  let stderrA = '';
  childA.stderr?.on('data', chunk => { stderrA += String(chunk); });
  const exitA = once(childA, 'exit');
  t.after(async () => {
    if (childA.exitCode === null) childA.kill('SIGKILL');
    await exitA;
  });

  const msg = await Promise.race([
    once(childA, 'message').then(([m]) => m),
    exitA.then(([code]) => `exit:${code}:${stderrA}`),
  ]);
  assert.equal(msg, 'header-read');

  // Parent recovers and removes holder.db + lockDir completely before A calls mode=rw open.
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: bytesB, mimeType: 'image/png' }] }, target);
  assert.equal((await readdir(dir)).some(name => name.startsWith('.opentv-media.lock')), false);

  // Resume A: mode=rw must NOT recreate a 0-byte holder.db; A must retry and succeed.
  childA.send('go');
  const [codeA] = await exitA;
  assert.equal(codeA, 0, `concurrent recovery child failed: ${stderrA}`);
  assert.deepEqual(await readFile(target), bytesA);
  assert.equal((await readdir(dir)).some(name => name.startsWith('.opentv-media.lock')), false);

  // Next retry must also succeed cleanly.
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: bytesC, mimeType: 'image/png' }] }, target);
  assert.deepEqual(await readFile(target), bytesC);
});

test('in-process competing save through hard-linked aliases times out after 15s with EBUSY', async t => {
  const dirA = await realpath(await mkdtemp(join(tmpdir(), 'media inproc-a-')));
  const dirB = await realpath(await mkdtemp(join(tmpdir(), 'media inproc-b-')));
  t.after(() => rm(dirA, { recursive: true, force: true }));
  t.after(() => rm(dirB, { recursive: true, force: true }));

  const fileA = join(dirA, 'shared.png');
  const fileB = join(dirB, 'shared.png');
  await writeFile(fileA, makeValidPng(280));
  await link(fileA, fileB);

  const bytesA = makeValidPng(281);
  const bytesB = makeValidPng(282);

  const sample = await open(fileA, 'r');
  const proto = Object.getPrototypeOf(sample) as { write: (...args: unknown[]) => Promise<unknown> };
  await sample.close();
  const realWrite = proto.write;
  const pausedGate = Promise.withResolvers<void>();
  const releaseGate = Promise.withResolvers<void>();
  let hooked = false;
  proto.write = async function (data: unknown, ...rest: unknown[]) {
    if (!hooked && Buffer.isBuffer(data) && data.equals(bytesA)) {
      hooked = true;
      pausedGate.resolve();
      await releaseGate.promise;
    }
    return realWrite.call(this, data, ...rest);
  };
  t.after(() => {
    proto.write = realWrite;
    releaseGate.resolve();
  });

  const saveA = saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: bytesA, mimeType: 'image/png' }] }, fileA);
  await pausedGate.promise;

  const started = performance.now();
  await assert.rejects(
    saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: bytesB, mimeType: 'image/png' }] }, fileB),
    { code: 'EBUSY' },
  );
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 14_500 && elapsed < 18_000, `expected ~15s timeout, got ${elapsed}ms`);

  releaseGate.resolve();
  await saveA;
  assert.deepEqual(await readFile(fileA), bytesA);
});

test('long destination paths (519, 919, 3019 chars) save, coordinate with legacy mkdir, and recover crashes on POSIX', async t => {
  if (process.platform === 'win32') {
    t.skip('POSIX PATH_MAX up to 4096 bytes is tested on Linux/macOS');
    return;
  }
  const base = await realpath(await mkdtemp(join(tmpdir(), 'media long-path-')));
  t.after(() => rm(base, { recursive: true, force: true }));

  for (const targetLen of [519, 919, 3019]) {
    let cur = base;
    while (cur.length < targetLen) {
      const remaining = targetLen - cur.length - 1;
      const segLen = Math.min(100, Math.max(8, remaining));
      cur = join(cur, `p${targetLen}_${'x'.repeat(Math.max(1, segLen - String(targetLen).length - 2))}`);
      await mkdir(cur, { recursive: true });
    }
    const shot = join(cur, 'shot.png');
    const bytes = makeValidPng(targetLen % 250);
    await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: bytes, mimeType: 'image/png' }] }, shot);
    assert.deepEqual(await readFile(shot), bytes);
    assert.equal((await readdir(cur)).some(name => name.startsWith('.opentv-media.lock')), false);
    // Legacy mkdir can still acquire and release dir/.opentv-media.lock cleanly.
    const lockDir = join(cur, '.opentv-media.lock');
    await mkdir(lockDir);
    await rmdir(lockDir);
  }
});
