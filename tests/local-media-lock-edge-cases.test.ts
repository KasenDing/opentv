import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import fs, { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  MediaLockConflictError,
  ownerFileName,
  resolveTempLockRoot,
  SHORT_OWNER_TMP_NAMES,
  writeOwnerFile,
} from '../server/providers/local-media-lock-fs.ts';
import { withMediaSaveLocks } from '../server/providers/local-media-locks.ts';
import { LocalMediaSaveError, saveLocalMedia } from '../server/providers/local-media-save.ts';
import { rawProcessEnv } from '../server/providers/store.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';

const execFileAsync = promisify(execFile);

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

function mediaBytes(ext: 'png' | 'mp4', id: number) {
  return ext === 'png'
    ? makeValidPng(id)
    : Buffer.concat([VALID_MP4_BUFFER, Buffer.from('0000000966726565', 'hex'), Buffer.of(id)]);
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

test('unrelated holder.db-journal files survive byte-for-byte across recovery, release, and ENOSPC rollback', async t => {
  const notes14 = Buffer.from('user notes 123');
  const zeros30 = Buffer.alloc(30);
  assert.equal(notes14.length, 14);
  assert.equal(zeros30.length, 30);

  // 1. Recovery: both 14-byte notes and 30-byte zero-filled holder.db-journal survive for PNG & MP4.
  for (const ext of ['png', 'mp4'] as const) {
    const mimeType = ext === 'png' ? 'image/png' : 'video/mp4';
    for (const [label, payload] of [['notes14', notes14], ['zeros30', zeros30]] as const) {
      const dir = await realpath(await mkdtemp(join(tmpdir(), `media keep-hjournal-${ext}-${label}-`)));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const lockDir = join(dir, '.opentv-media.lock');
      await mkdir(lockDir);
      const token = '12121212-1212-1212-1212-121212121212';
      createOpenTvDb(join(lockDir, 'holder.db'), token, 999_999_999);
      await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ kind: 'opentv-media-lock', version: 1, pid: 999_999_999, token }));
      const journalPath = join(lockDir, 'holder.db-journal');
      await writeFile(journalPath, payload);

      const target = join(dir, `take.${ext}`);
      const orig = mediaBytes(ext, 300);
      await writeFile(target, orig);
      await assert.rejects(
        saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: mediaBytes(ext, 301), mimeType }] }, target),
        { code: 'EEXIST' },
      );
      assert.deepEqual(await readFile(journalPath), payload, `${ext} ${label} holder.db-journal was modified or deleted`);
      assert.deepEqual(await readFile(target), orig);
    }
  }

  // 2. Successful publication + release AND forced ENOSPC rollback preserve an externally added holder.db-journal.
  for (const failCode of ['', 'ENOSPC'] as const) {
    const dir = await realpath(await mkdtemp(join(tmpdir(), `media rel-hjournal-${failCode || 'ok'}-`)));
    const tmpIn = await realpath(await mkdtemp(join(tmpdir(), 'media rel-hjournal-in-')));
    t.after(() => rm(dir, { recursive: true, force: true }));
    t.after(() => rm(tmpIn, { recursive: true, force: true }));

    const first = join(dir, 'take.png');
    const second = join(dir, 'take-2.png');
    const orig1 = makeValidPng(310);
    const orig2 = makeValidPng(311);
    const next1 = makeValidPng(312);
    const next2 = makeValidPng(313);
    await writeFile(first, orig1);
    await writeFile(second, orig2);
    const in1 = join(tmpIn, 'in1');
    const in2 = join(tmpIn, 'in2');
    await Promise.all([writeFile(in1, next1), writeFile(in2, next2)]);

    const workerScript = `
      import fs, { readFile } from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { saveLocalMedia } from './server/providers/local-media-save.ts';

      const [target, secondTarget, f1, f2, failErrCode] = process.argv.slice(1);
      const outputs = [
        { buffer: await readFile(f1), mimeType: 'image/png' },
        { buffer: await readFile(f2), mimeType: 'image/png' },
      ];
      const sample = await fs.open(secondTarget, 'r');
      const proto = Object.getPrototypeOf(sample);
      await sample.close();
      const { write } = proto;
      let paused = false;
      proto.write = async function(data, ...rest) {
        if (!paused && data.equals(outputs[1].buffer)) {
          paused = true;
          process.send?.('paused');
          await new Promise(resolve => process.once('message', () => resolve()));
          if (failErrCode) throw Object.assign(new Error('no space left'), { code: failErrCode });
        }
        return write.call(this, data, ...rest);
      };
      syncBuiltinESMExports();
      try {
        await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
        process.disconnect?.();
        process.exit(failErrCode ? 2 : 0);
      } catch (error) {
        process.disconnect?.();
        if (failErrCode && error && error.code === failErrCode) process.exit(0);
        throw error;
      }
    `;

    const child = spawn(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', workerScript, first, second, in1, in2, failCode],
      { env: childEnv(tmpIn), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
    );
    let stderr = '';
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    const exit = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null) child.kill('SIGKILL');
      await exit;
    });
    const msg = await Promise.race([
      once(child, 'message').then(([m]) => m),
      exit.then(([c]) => `exit:${c}:${stderr}`),
    ]);
    assert.equal(msg, 'paused');

    const journalPath = join(dir, '.opentv-media.lock', 'holder.db-journal');
    await writeFile(journalPath, notes14);
    child.send('continue');
    const [code] = await exit;
    assert.equal(code, 0, stderr);
    assert.deepEqual(await readFile(journalPath), notes14, `holder.db-journal lost during ${failCode || 'release'}`);
    assert.deepEqual(await readFile(first), failCode ? orig1 : next1);
    assert.deepEqual(await readFile(second), failCode ? orig2 : next2);
  }
});

test('malformed ownership tokens cannot remove files outside the lock directory', async t => {
  const outer = await realpath(await mkdtemp(join(tmpdir(), 'media token-escape-')));
  t.after(() => rm(outer, { recursive: true, force: true }));
  const dir = join(outer, 'sub');
  await mkdir(dir);
  const outsideFile = join(outer, 'outside.txt');
  const outsideBytes = Buffer.from('must-never-be-deleted-outside-lock-dir\n');
  await writeFile(outsideFile, outsideBytes);

  const lockDir = join(dir, '.opentv-media.lock');
  await mkdir(lockDir);
  const badToken = '../../outside.txt';
  createOpenTvDb(join(lockDir, 'holder.db'), badToken, 999_999_999);
  const badOwner = Buffer.from(JSON.stringify({ kind: 'opentv-media-lock', version: 1, pid: 999_999_999, token: badToken }));
  await writeFile(join(lockDir, 'owner.json'), badOwner);

  await assert.rejects(
    saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: makeValidPng(320), mimeType: 'image/png' }] }, join(dir, 'shot.png')),
    { code: 'EEXIST' },
  );
  assert.deepEqual(await readFile(outsideFile), outsideBytes);
  assert.deepEqual(await readFile(join(lockDir, 'owner.json')), badOwner);
});

test('abandoned empty .opentv-media.lock directory recovers immediately across two consecutive saves', async t => {
  for (const ext of ['png', 'mp4'] as const) {
    const mimeType = ext === 'png' ? 'image/png' : 'video/mp4';
    const dir = await realpath(await mkdtemp(join(tmpdir(), `media empty-lock-${ext}-`)));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, '.opentv-media.lock'));

    const target = join(dir, `shot.${ext}`);
    const b1 = mediaBytes(ext, 331);
    const b2 = mediaBytes(ext, 332);
    const started = performance.now();
    await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: b1, mimeType }] }, target);
    await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: b2, mimeType }] }, target);
    assert.ok(performance.now() - started < 5_000, `empty lock recovery took too long for ${ext}`);
    assert.deepEqual(await readFile(target), b2);
    assert.equal((await readdir(dir)).some(name => name.startsWith('.opentv-media.lock') || name.startsWith('.otv-')), false);
  }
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

  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: bytesB, mimeType: 'image/png' }] }, target);
  assert.equal((await readdir(dir)).some(name => name.startsWith('.opentv-media.lock')), false);

  childA.send('go');
  const [codeA] = await exitA;
  assert.equal(codeA, 0, `concurrent recovery child failed: ${stderrA}`);
  assert.deepEqual(await readFile(target), bytesA);
  assert.equal((await readdir(dir)).some(name => name.startsWith('.opentv-media.lock')), false);

  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: bytesC, mimeType: 'image/png' }] }, target);
  assert.deepEqual(await readFile(target), bytesC);
});

test('in-process competing wait on withMediaSaveLocks times out after 15s with EBUSY', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media inproc-lock-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'shared.png');
  await writeFile(file, makeValidPng(280));

  const acquired = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());

  const holder = withMediaSaveLocks(new Set([dir]), [file], async () => {
    acquired.resolve();
    await release.promise;
  });
  await acquired.promise;

  const started = performance.now();
  await assert.rejects(
    withMediaSaveLocks(new Set([dir]), [file], async () => {}),
    { code: 'EBUSY' },
  );
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 14_500 && elapsed < 18_000, `expected ~15s timeout, got ${elapsed}ms`);

  release.resolve();
  await holder;
});

function buildLongDirSegments(baseLen: number, prefix: string, targetLen: number): string[] {
  const segments: string[] = [];
  let currentLen = baseLen;
  let step = 0;
  while (currentLen < targetLen) {
    const needed = targetLen - currentLen;
    const segLen = needed <= 101 ? needed - 1 : needed - 101 === 1 ? 99 : 100;
    const tag = step === 0 ? prefix : 'd';
    const seg = segLen <= tag.length ? 'a'.repeat(segLen) : tag + 'x'.repeat(segLen - tag.length);
    segments.push(seg);
    currentLen += 1 + seg.length;
    step++;
  }
  return segments;
}

async function makeDirOfLength(base: string, prefix: string, targetLen: number): Promise<string> {
  let cur = base;
  for (const seg of buildLongDirSegments(base.length, prefix, targetLen)) {
    cur = join(cur, seg);
    await mkdir(cur, { recursive: true });
  }
  assert.equal(cur.length, targetLen);
  return cur;
}

test('long destination paths (463..4072 chars) leave no lock on fresh saves, other filenames, or interrupted retries on POSIX', async t => {
  if (process.platform === 'win32') {
    t.skip('POSIX long paths are tested on Linux/macOS');
    return;
  }
  const base = await realpath(await mkdtemp(join(tmpdir(), 'media long-path-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sysTmp = await realpath('/tmp');

  const lengths = process.platform === 'linux'
    ? [463, 465, 467, 519, 919, 3019, 4050, 4060, 4066, 4070, 4072]
    : [463, 465, 467, 519];
  for (const targetLen of lengths) {
    const cur = await makeDirOfLength(base, `L${targetLen}_`, targetLen);
    const lockDir = join(cur, '.opentv-media.lock');
    const shot = join(cur, 'shot.png');
    const other = join(cur, 'other.png');
    const retryTarget = targetLen >= 4069 ? join(cur, 'next.png') : shot;
    const bytes1 = makeValidPng(targetLen % 250);
    const bytes2 = makeValidPng((targetLen + 1) % 250);
    const bytes3 = makeValidPng((targetLen + 2) % 250);

    // 1. Fresh save succeeds and leaves NO active lock directory behind.
    await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: bytes1, mimeType: 'image/png' }] }, shot);
    assert.deepEqual(await readFile(shot), bytes1);
    assert.equal(existsSync(lockDir), false, `fresh save at ${targetLen} chars left ${lockDir} behind`);
    assert.equal((await readdir(cur)).some(name => name.startsWith('.opentv-media.lock') || name.startsWith('.otv-')), false);

    // 2. Subsequent save under a different filename also succeeds and leaves NO lock behind.
    await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: bytes3, mimeType: 'image/png' }] }, other);
    assert.deepEqual(await readFile(other), bytes3);
    assert.equal(existsSync(lockDir), false, `second filename save at ${targetLen} chars left ${lockDir} behind`);

    // 3. Retry after interrupted save (abandoned external holder + owner marker) succeeds and leaves NO lock behind.
    await mkdir(lockDir);
    const dirStat = await lstat(cur);
    const holderDir = join(sysTmp, `.opentv-media-h-${dirStat.dev}-${dirStat.ino}.lock`);
    t.after(() => rm(holderDir, { recursive: true, force: true }));
    await mkdir(holderDir, { recursive: true });
    const holderPath = join(holderDir, 'holder.db');
    const abandonedToken = '11111111-1111-1111-1111-111111111111';
    createOpenTvDb(holderPath, abandonedToken, 999_999_999);
    await writeFile(
      join(lockDir, ownerFileName(lockDir)),
      JSON.stringify({ kind: 'opentv-media-lock', version: 1, pid: 999_999_999, token: abandonedToken, holder: holderPath }),
    );
    await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: bytes2, mimeType: 'image/png' }] }, retryTarget);
    assert.deepEqual(await readFile(retryTarget), bytes2);
    assert.equal(existsSync(lockDir), false, `interrupted retry at ${targetLen} chars left ${lockDir} behind`);
    assert.equal((await readdir(cur)).some(name => name.startsWith('.opentv-media.lock') || name.startsWith('.otv-')), false);

    // 4. Also test diverged token & missing external holder at 519 chars.
    if (targetLen === 519) {
      await mkdir(lockDir);
      await mkdir(holderDir, { recursive: true });
      createOpenTvDb(holderPath, '11111111-1111-1111-1111-111111111111', 999_999_999);
      await writeFile(
        join(lockDir, 'owner.json'),
        JSON.stringify({ kind: 'opentv-media-lock', version: 1, pid: 999_999_999, token: '22222222-2222-2222-2222-222222222222', holder: holderPath }),
      );
      await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: bytes1, mimeType: 'image/png' }] }, shot);
      assert.equal(existsSync(lockDir), false);

      await mkdir(lockDir);
      const lockStat2 = await lstat(lockDir);
      const missingHolder = join(sysTmp, `.opentv-media-h-${lockStat2.dev}-${lockStat2.ino}.lock`, 'holder.db');
      await writeFile(
        join(lockDir, 'owner.json'),
        JSON.stringify({ kind: 'opentv-media-lock', version: 1, pid: 999_999_999, token: '33333333-3333-3333-3333-333333333333', holder: missingHolder }),
      );
      await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: bytes2, mimeType: 'image/png' }] }, shot);
      assert.equal(existsSync(lockDir), false);
      await mkdir(lockDir);
      await rmdir(lockDir);
    }
  }

  // Beyond PATH_MAX for lockDir markers (4074 bytes on Linux): fails cleanly without leaving any lock or stage dir behind.
  if (process.platform === 'linux') {
    const cur = await makeDirOfLength(base, 'L4074_', 4074);
    await assert.rejects(
      saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: makeValidPng(499), mimeType: 'image/png' }] }, join(cur, 'a.png')),
      { code: 'ENAMETOOLONG' },
    );
    assert.equal(existsSync(join(cur, '.opentv-media.lock')), false);
    assert.equal((await readdir(cur)).some(name => name.startsWith('.opentv-media.lock') || name.startsWith('.otv-')), false);
  }
});

test('concurrent missing-holder recovery cannot remove a live replacement lock, mix outputs, or disturb rollback', async t => {
  for (const failA of [false, true]) {
    const dir = await realpath(await mkdtemp(join(tmpdir(), `media missing-race-${failA ? 'rb' : 'ok'}-`)));
    const tmpA = await realpath(await mkdtemp(join(tmpdir(), 'media missing-race-tmpA-')));
    const tmpB = await realpath(await mkdtemp(join(tmpdir(), 'media missing-race-tmpB-')));
    t.after(() => rm(dir, { recursive: true, force: true }));
    t.after(() => rm(tmpA, { recursive: true, force: true }));
    t.after(() => rm(tmpB, { recursive: true, force: true }));

    const first = join(dir, 'take.png');
    const second = join(dir, 'take-2.png');
    const orig = [makeValidPng(400), makeValidPng(401)];
    const batchA = [makeValidPng(402), makeValidPng(403)];
    const batchB = [makeValidPng(404), makeValidPng(405)];
    await writeFile(first, orig[0]);
    await writeFile(second, orig[1]);
    const inA1 = join(tmpA, 'a1');
    const inA2 = join(tmpA, 'a2');
    const inB1 = join(tmpB, 'b1');
    const inB2 = join(tmpB, 'b2');
    await Promise.all([writeFile(inA1, batchA[0]), writeFile(inA2, batchA[1]), writeFile(inB1, batchB[0]), writeFile(inB2, batchB[1])]);

    // Pre-create an abandoned lock dir whose external holder directory does NOT exist.
    const lockDir = join(dir, '.opentv-media.lock');
    await mkdir(lockDir);
    const lockStat = await lstat(lockDir);
    const ownerPath = join(lockDir, 'owner.json');
    const missingHolder = join(tmpA, `.opentv-media-h-${lockStat.dev}-${lockStat.ino}.lock`, 'holder.db');
    await writeFile(
      ownerPath,
      JSON.stringify({ kind: 'opentv-media-lock', version: 1, pid: 999_999_999, token: '99999999-9999-9999-9999-999999999999', holder: missingHolder }),
    );

    // Process B observes the dead owner.json and pauses BEFORE entering missing-holder recovery.
    const pausedBScript = `
      import fs, { readFile } from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';

      const [target, ownerPath, f1, f2] = process.argv.slice(1);
      let paused = false;
      const realOpen = fs.open;
      fs.open = async (p, ...rest) => {
        const handle = await realOpen(p, ...rest);
        if (!paused && String(p) === ownerPath) {
          paused = true;
          const realClose = handle.close.bind(handle);
          handle.close = async () => {
            await realClose();
            process.send?.('observed');
            await new Promise(resolve => process.once('message', () => resolve()));
          };
        }
        return handle;
      };
      syncBuiltinESMExports();
      const { saveLocalMedia } = await import('./server/providers/local-media-save.ts');
      const outputs = [
        { buffer: await readFile(f1), mimeType: 'image/png' },
        { buffer: await readFile(f2), mimeType: 'image/png' },
      ];
      await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
      process.disconnect?.();
    `;

    // Process A wins missing-holder recovery, writes A1, and pauses before A2 (or fails A2 with EIO).
    const pausedAScript = `
      import fs, { readFile } from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { saveLocalMedia } from './server/providers/local-media-save.ts';

      const [target, secondTarget, f1, f2, shouldFail] = process.argv.slice(1);
      const outputs = [
        { buffer: await readFile(f1), mimeType: 'image/png' },
        { buffer: await readFile(f2), mimeType: 'image/png' },
      ];
      const sample = await fs.open(secondTarget, 'r');
      const proto = Object.getPrototypeOf(sample);
      await sample.close();
      const { write } = proto;
      let paused = false;
      proto.write = async function(data, ...rest) {
        if (!paused && data.equals(outputs[1].buffer)) {
          paused = true;
          process.send?.('a-live');
          await new Promise(resolve => process.once('message', () => resolve()));
          if (shouldFail === '1') throw Object.assign(new Error('disk error'), { code: 'EIO' });
        }
        return write.call(this, data, ...rest);
      };
      syncBuiltinESMExports();
      try {
        await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
        process.disconnect?.();
        process.exit(shouldFail === '1' ? 2 : 0);
      } catch (error) {
        process.disconnect?.();
        if (shouldFail === '1' && error && error.code === 'EIO') process.exit(0);
        throw error;
      }
    `;

    const childB = spawn(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', pausedBScript, first, ownerPath, inB1, inB2],
      { env: childEnv(tmpB), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
    );
    let stderrB = '';
    childB.stderr?.on('data', chunk => { stderrB += String(chunk); });
    let bDone = false;
    const exitB = once(childB, 'exit').then(res => { bDone = true; return res; });
    t.after(async () => {
      if (childB.exitCode === null) childB.kill('SIGKILL');
      await exitB;
    });
    const msgB = await Promise.race([
      once(childB, 'message').then(([m]) => m),
      exitB.then(([c]) => `exitB:${c}:${stderrB}`),
    ]);
    assert.equal(msgB, 'observed');

    // Start Process A while B is paused; wait until A publishes its live replacement lock and writes A1.
    const childA = spawn(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', pausedAScript, first, second, inA1, inA2, failA ? '1' : '0'],
      { env: childEnv(tmpA), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
    );
    let stderrA = '';
    childA.stderr?.on('data', chunk => { stderrA += String(chunk); });
    const exitA = once(childA, 'exit');
    t.after(async () => {
      if (childA.exitCode === null) childA.kill('SIGKILL');
      await exitA;
    });
    const msgA = await Promise.race([
      once(childA, 'message').then(([m]) => m),
      exitA.then(([c]) => `exitA:${c}:${stderrA}`),
    ]);
    assert.equal(msgA, 'a-live');

    // Resume B while A still holds the live replacement lock!
    childB.send('resume');
    await delay(600);
    assert.equal(bDone, false, 'process B bypassed or removed A\'s live replacement lock');
    assert.equal(existsSync(lockDir), true, 'process B removed A\'s live replacement lock directory');
    assert.deepEqual(await readFile(first), batchA[0], 'process B overwrote A\'s in-flight file 1');
    assert.deepEqual(await readFile(second), orig[1], 'process B wrote file 2 while A held lock');

    // Resume A (normal publish or forced rollback) and verify clean serialized completion.
    childA.send('resume');
    const [[codeA], [codeB]] = await Promise.all([exitA, exitB]);
    assert.equal(codeA, 0, stderrA);
    assert.equal(codeB, 0, stderrB);
    assert.deepEqual(await readFile(first), batchB[0]);
    assert.deepEqual(await readFile(second), batchB[1]);
    assert.equal(existsSync(lockDir), false);
  }
});

test('interrupted takeover zeroed-header 4616-byte SQLite journal recovers across two consecutive retries', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media zeroed-journal-')));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const lockDir = join(dir, '.opentv-media.lock');
  await mkdir(lockDir);
  const seed = join(dir, 'seed.db');
  const token = 'abababab-abab-abab-abab-abababababab';
  createOpenTvDb(seed, token, 999_999_999);

  // Capture a genuine 4,616-byte SQLite rollback journal with a zeroed 8-byte header
  // (as left when a replacement writer is killed immediately after SQLite ownership update).
  const db = new DatabaseSync(seed);
  try {
    db.exec('PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE; UPDATE opentv_media_lock SET pid = 888888888;');
    const zeroedJournal = await readFile(`${seed}-journal`);
    assert.equal(zeroedJournal.length, 4616);
    assert.equal(zeroedJournal.subarray(0, 8).equals(Buffer.alloc(8)), true);
    await fs.copyFile(seed, join(lockDir, 'holder.db'));
    await writeFile(join(lockDir, 'holder.db-journal'), zeroedJournal);
    db.exec('ROLLBACK');
  } finally {
    db.close();
  }
  await rm(seed);

  const shot = join(dir, 'shot.png');
  const b1 = makeValidPng(411);
  const b2 = makeValidPng(412);
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: b1, mimeType: 'image/png' }] }, shot);
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: b2, mimeType: 'image/png' }] }, shot);
  assert.deepEqual(await readFile(shot), b2);
  assert.equal(existsSync(lockDir), false);
});

test('missing or regular-file TMPDIR still saves cleanly and foreign lock errors are actionable', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media bad-tmpdir-')));
  const helperDir = await realpath(await mkdtemp(join(tmpdir(), 'media bad-tmpdir-in-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => rm(helperDir, { recursive: true, force: true }));

  const regularTmpFile = join(helperDir, 'not-a-dir');
  await writeFile(regularTmpFile, 'regular file');
  const missingTmpDir = join(helperDir, 'does-not-exist');

  const runner = `
    import { readFile } from 'node:fs/promises';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';
    const [target, inputFile] = process.argv.slice(1);
    await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: await readFile(inputFile), mimeType: 'image/png' }] }, target);
  `;

  for (const [idx, badTmp] of [missingTmpDir, regularTmpFile].entries()) {
    const bytes = makeValidPng(420 + idx);
    const inFile = join(helperDir, `in-${idx}.png`);
    await writeFile(inFile, bytes);
    const out = join(dir, `shot-${idx}.png`);
    await execFileAsync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', runner, out, inFile],
      { env: childEnv(badTmp) },
    );
    assert.deepEqual(await readFile(out), bytes);
  }

  // Actionable recovery message when an unrelated entry occupies .opentv-media.lock.
  await writeFile(join(dir, '.opentv-media.lock'), 'unrelated');
  let err: unknown;
  await assert.rejects(
    saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: makeValidPng(425), mimeType: 'image/png' }] }, join(dir, 'blocked.png'))
      .catch(e => { err = e; throw e; }),
    { code: 'EEXIST' },
  );
  assert.ok(err instanceof LocalMediaSaveError);
  assert.match(err.message, /\.opentv-media\.lock/);
  assert.match(err.message, /Move or rename/i);
});

test('symlinked TMPDIR and symlinked system /tmp resolve cleanly for hard-linked saves while rejecting file and dangling symlinks', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'media sym-tmp-')));
  t.after(() => rm(base, { recursive: true, force: true }));

  const realTmp = join(base, 'real-tmp');
  const linkTmp = join(base, 'link-tmp');
  const dirA = join(base, 'dir-a');
  const dirB = join(base, 'dir-b');
  await Promise.all([mkdir(realTmp), mkdir(dirA), mkdir(dirB)]);
  await symlink(realTmp, linkTmp, process.platform === 'win32' ? 'junction' : 'dir');

  // Hard-linked file across two directories forces resolveTempLockRoot to resolve the symlinked TMPDIR.
  const fileA = join(dirA, 'shared.png');
  const fileB = join(dirB, 'shared.png');
  const initial = makeValidPng(430);
  const updated = makeValidPng(431);
  await writeFile(fileA, initial);
  await link(fileA, fileB);
  const inFile = join(base, 'updated.png');
  await writeFile(inFile, updated);

  const hardLinkRunner = `
    import { readFile } from 'node:fs/promises';
    import { resolveTempLockRoot } from './server/providers/local-media-lock-fs.ts';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';
    const [target, inputFile, expectedRoot, sysTmp] = process.argv.slice(1);
    const resolved = await resolveTempLockRoot(false, sysTmp);
    if (resolved.root !== expectedRoot) {
      throw new Error('unexpected temp root: ' + JSON.stringify(resolved) + ' expected ' + expectedRoot);
    }
    if (process.platform !== 'win32') {
      const shared = await resolveTempLockRoot(true, sysTmp);
      if (shared.root !== expectedRoot) {
        throw new Error('unexpected shared system tmp root: ' + JSON.stringify(shared) + ' expected ' + expectedRoot);
      }
    }
    await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: await readFile(inputFile), mimeType: 'image/png' }] }, target);
  `;

  await execFileAsync(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', hardLinkRunner, fileA, inFile, realTmp, linkTmp],
    { env: childEnv(linkTmp) },
  );
  assert.deepEqual(await readFile(fileA), updated);
  assert.deepEqual(await readFile(fileB), updated);
  assert.equal((await readdir(realTmp)).some(name => name.startsWith('.opentv-media')), false);
  assert.equal(existsSync(join(dirA, '.opentv-media.lock')), false);

  // Verify symlink pointing to a regular file and a dangling symlink are rejected (never treated as dirs).
  if (process.platform !== 'win32') {
    const targetFile = join(base, 'regular-file');
    await writeFile(targetFile, 'not a dir');
    const fileSym = join(base, 'file-sym');
    const danglingSym = join(base, 'dangling-sym');
    await symlink(targetFile, fileSym);
    await symlink(join(base, 'nonexistent'), danglingSym);

    const probeRunner = `
      import { resolveTempLockRoot } from './server/providers/local-media-lock-fs.ts';
      const [sysTmp] = process.argv.slice(1);
      const res = await resolveTempLockRoot(false, sysTmp);
      process.stdout.write(JSON.stringify({ root: res.root ?? null, code: res.error?.code ?? null }));
    `;
    const fileSymOut = await execFileAsync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', probeRunner, fileSym],
      { env: childEnv(fileSym) },
    );
    assert.deepEqual(JSON.parse(fileSymOut.stdout), { root: null, code: 'ENOTDIR' });

    const danglingOut = await execFileAsync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', probeRunner, danglingSym],
      { env: childEnv(danglingSym) },
    );
    assert.deepEqual(JSON.parse(danglingOut.stdout), { root: null, code: 'ENOENT' });

    // And when real /tmp is available, a save with fileSym or danglingSym TMPDIR falls back cleanly to /tmp.
    const fallbackOut = await execFileAsync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', probeRunner, '/tmp'],
      { env: childEnv(fileSym) },
    );
    assert.equal(JSON.parse(fallbackOut.stdout).root, await realpath('/tmp'));
  } else {
    const resolved = await resolveTempLockRoot(false);
    assert.ok(resolved.root);
  }
});

test('writeOwnerFile never deletes pre-existing temp markers and preserves unrelated .t across retries', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'media keep-tmp-')));
  t.after(() => rm(base, { recursive: true, force: true }));

  const keepBytes = Buffer.from('keep me');
  const accessPolicy = { dirMode: 0o700, fileMode: 0o600 };

  // 1. Direct writeOwnerFile with pre-existing regular file at owner.<pid>.<token>.tmp leaves it untouched.
  const dirFile = join(base, 'pre-file');
  await mkdir(dirFile);
  const tokFile = '11111111-2222-3333-4444-555555555555';
  const fullTmpPath = join(dirFile, `owner.${process.pid}.${tokFile}.tmp`);
  await writeFile(fullTmpPath, keepBytes);
  await assert.rejects(
    writeOwnerFile(dirFile, tokFile, accessPolicy),
    error => error instanceof MediaLockConflictError && error.code === 'EEXIST',
  );
  assert.deepEqual(await readFile(fullTmpPath), keepBytes);

  // 2. Pre-existing directory or symlink/junction at owner.<pid>.<token>.tmp is also preserved.
  const dirCollision = join(base, 'pre-dir');
  await mkdir(dirCollision);
  const tokDir = '22222222-2222-3333-4444-555555555555';
  const dirTmpPath = join(dirCollision, `owner.${process.pid}.${tokDir}.tmp`);
  await mkdir(dirTmpPath);
  await writeFile(join(dirTmpPath, 'inside.txt'), keepBytes);
  await assert.rejects(
    writeOwnerFile(dirCollision, tokDir, accessPolicy),
    error => error instanceof MediaLockConflictError && error.code === 'EEXIST',
  );
  assert.deepEqual(await readFile(join(dirTmpPath, 'inside.txt')), keepBytes);

  const dirSym = join(base, 'pre-sym');
  const symTarget = join(base, 'sym-target');
  await Promise.all([mkdir(dirSym), mkdir(symTarget)]);
  const tokSym = '33333333-2222-3333-4444-555555555555';
  const symTmpPath = join(dirSym, `owner.${process.pid}.${tokSym}.tmp`);
  await symlink(symTarget, symTmpPath, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    writeOwnerFile(dirSym, tokSym, accessPolicy),
    error => error instanceof MediaLockConflictError && error.code === 'EEXIST',
  );
  assert.equal((await lstat(symTmpPath)).isSymbolicLink(), true);

  // 3. End-to-end: abandoned lock dir containing unrelated .t ("keep me") survives two consecutive saves.
  const dirE2e = join(base, 'e2e');
  const lockE2e = join(dirE2e, '.opentv-media.lock');
  await mkdir(lockE2e, { recursive: true });
  const deadToken = '44444444-2222-3333-4444-555555555555';
  createOpenTvDb(join(lockE2e, 'holder.db'), deadToken, 999_999_999);
  await writeFile(
    join(lockE2e, 'owner.json'),
    JSON.stringify({ kind: 'opentv-media-lock', version: 1, pid: 999_999_999, token: deadToken }),
  );
  const dotT = join(lockE2e, '.t');
  await writeFile(dotT, keepBytes);
  const shot = join(dirE2e, 'shot.png');
  const b1 = makeValidPng(441);
  const b2 = makeValidPng(442);
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: b1, mimeType: 'image/png' }] }, shot);
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: b2, mimeType: 'image/png' }] }, shot);
  assert.deepEqual(await readFile(shot), b2);
  assert.deepEqual(await readFile(dotT), keepBytes);

  // 4. Linux 4068, 4070, and 4072-byte destination directories: unrelated .t ("keep me") in an
  // abandoned lock directory survives two consecutive saves byte-for-byte via short fallback markers,
  // and occupying every short temp candidate fails fast without removing any file.
  if (process.platform === 'linux') {
    const sysTmp = await realpath('/tmp');
    for (const targetLen of [4068, 4070, 4072]) {
      const cur = await makeDirOfLength(base, `T${targetLen}_`, targetLen);
      const lockDir = join(cur, '.opentv-media.lock');
      await mkdir(lockDir);
      const dirStat = await lstat(cur);
      const holderDir = join(sysTmp, `.opentv-media-h-${dirStat.dev}-${dirStat.ino}.lock`);
      t.after(() => rm(holderDir, { recursive: true, force: true }));
      await mkdir(holderDir, { recursive: true });
      const holderPath = join(holderDir, 'holder.db');
      const abandonedTok = '55555555-2222-3333-4444-555555555555';
      createOpenTvDb(holderPath, abandonedTok, 999_999_999);
      await writeFile(
        join(lockDir, ownerFileName(lockDir)),
        JSON.stringify({ kind: 'opentv-media-lock', version: 1, pid: 999_999_999, token: abandonedTok, holder: holderPath }),
      );
      const longDotT = join(lockDir, '.t');
      await writeFile(longDotT, keepBytes);

      const out1 = join(cur, 'first.png');
      const out2 = join(cur, 'second.png');
      await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: b1, mimeType: 'image/png' }] }, out1);
      assert.deepEqual(await readFile(out1), b1);
      assert.deepEqual(await readFile(longDotT), keepBytes);

      await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: b2, mimeType: 'image/png' }] }, out2);
      assert.deepEqual(await readFile(out2), b2);
      assert.deepEqual(await readFile(longDotT), keepBytes);

      if (targetLen === 4068) {
        for (const name of SHORT_OWNER_TMP_NAMES) {
          await writeFile(join(lockDir, name), Buffer.from(`keep-${name}`));
        }
        const started = performance.now();
        await assert.rejects(
          saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: b1, mimeType: 'image/png' }] }, join(cur, 'third.png')),
          { code: 'EEXIST' },
        );
        assert.ok(performance.now() - started < 5_000, 'all-candidates-occupied collision should fail fast');
        for (const name of SHORT_OWNER_TMP_NAMES) {
          assert.deepEqual(await readFile(join(lockDir, name)), Buffer.from(`keep-${name}`));
        }
      }
    }
  }
});
