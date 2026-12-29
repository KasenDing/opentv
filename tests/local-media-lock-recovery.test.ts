import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { LocalMediaSaveError, saveLocalMedia } from '../server/providers/local-media-save.ts';
import { rawProcessEnv } from '../server/providers/store.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';

const execFileAsync = promisify(execFile);

const holderScript = `
  import fs, { readFile } from 'node:fs/promises';
  import { syncBuiltinESMExports } from 'node:module';
  import { saveLocalMedia } from './server/providers/local-media-save.ts';

  const [target, mimeType, ...files] = process.argv.slice(1);
  const outputs = await Promise.all(files.map(async file => ({ buffer: await readFile(file), mimeType })));

  let paused = false;
  const pause = () => new Promise(resolve => {
    process.send?.('locked');
    process.once('message', () => resolve());
  });

  const realRename = fs.rename;
  fs.rename = async (from, to) => {
    if (to === target && !paused) {
      paused = true;
      await pause();
    }
    return realRename(from, to);
  };
  syncBuiltinESMExports();

  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
  process.send?.('done');
  process.disconnect?.();
`;

const runnerScript = `
  import { readFile } from 'node:fs/promises';
  import { saveLocalMedia } from './server/providers/local-media-save.ts';

  const [target, mimeType, ...files] = process.argv.slice(1);
  const outputs = await Promise.all(files.map(async file => ({ buffer: await readFile(file), mimeType })));
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
`;

function mediaBytes(ext: 'png' | 'mp4', id: number) {
  return ext === 'png'
    ? makeValidPng(id)
    : Buffer.concat([VALID_MP4_BUFFER, Buffer.from('0000000966726565', 'hex'), Buffer.of(id)]);
}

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

async function spawnPausedHolder(target: string, mimeType: string, inputs: string[], customTmp?: string) {
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', holderScript, target, mimeType, ...inputs],
    { env: childEnv(customTmp), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  let stderr = '';
  child.stderr?.on('data', chunk => { stderr += String(chunk); });
  const exit = once(child, 'exit');
  const first = await Promise.race([
    once(child, 'message').then(([msg]) => ({ kind: 'message' as const, msg })),
    exit.then(([code, signal]) => ({ kind: 'exit' as const, code, signal })),
  ]);
  if (first.kind !== 'message' || first.msg !== 'locked') {
    throw new Error(`Holder exited before locking: ${JSON.stringify(first)} stderr=${stderr}`);
  }
  return { child, exit, getStderr: () => stderr };
}

for (const ext of ['png', 'mp4'] as const) {
  const mimeType = ext === 'png' ? 'image/png' : 'video/mp4';

  test(`abruptly terminated ${ext} save does not block retry, other filenames, or hard-linked saves`, async t => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), `media crash-${ext}-`)));
    const aliasDir = await realpath(await mkdtemp(join(tmpdir(), `media alias-${ext}-`)));
    t.after(() => rm(dir, { recursive: true, force: true }));
    t.after(() => rm(aliasDir, { recursive: true, force: true }));

    const first = join(dir, 'shot.' + ext);
    const second = join(dir, 'shot-2.' + ext);
    const linked = join(dir, 'shared.' + ext);
    const alias = join(aliasDir, 'shared.' + ext);
    await writeFile(linked, mediaBytes(ext, 10));
    await fs.link(linked, alias);

    const crashedInputs = [join(dir, 'in-a'), join(dir, 'in-b')];
    const batch1 = [mediaBytes(ext, 1), mediaBytes(ext, 2)];
    await Promise.all(crashedInputs.map((f, i) => writeFile(f, batch1[i])));

    const { child, exit } = await spawnPausedHolder(first, mimeType, crashedInputs);
    child.kill('SIGKILL');
    await exit;

    const started = performance.now();
    const retryResult = await saveLocalMedia(
      { modelId: 'local', providerId: 'local', outputs: batch1.map(buffer => ({ buffer, mimeType })) },
      first,
    );
    assert.ok(performance.now() - started < 5_000, 'retry waited too long after crashed writer');
    assert.deepEqual(retryResult.outputs.map(o => o.savedPath), [first, second]);
    assert.deepEqual(await readFile(first), batch1[0]);
    assert.deepEqual(await readFile(second), batch1[1]);

    const otherPath = join(dir, 'other.' + ext);
    const otherBytes = mediaBytes(ext, 3);
    await saveLocalMedia(
      { modelId: 'local', providerId: 'local', outputs: [{ buffer: otherBytes, mimeType }] },
      otherPath,
    );
    assert.deepEqual(await readFile(otherPath), otherBytes);

    // Also simulate a crash while holding a hard-linked file's inode lock.
    const linkedCrashInput = join(dir, 'in-link');
    const batchLink = mediaBytes(ext, 4);
    await writeFile(linkedCrashInput, batchLink);
    const linkedChild = spawn(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', `
        import fs, { readFile } from 'node:fs/promises';
        import { saveLocalMedia } from './server/providers/local-media-save.ts';
        const [target, mimeType, file] = process.argv.slice(1);
        const buffer = await readFile(file);
        const sample = await fs.open(target, 'r');
        const proto = Object.getPrototypeOf(sample);
        await sample.close();
        const { write } = proto;
        let paused = false;
        proto.write = async function(...args) {
          if (!paused) {
            paused = true;
            process.send?.('locked');
            await new Promise(() => {});
          }
          return write.apply(this, args);
        };
        await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer, mimeType }] }, target);
      `, linked, mimeType, linkedCrashInput],
      { env: childEnv(), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
    );
    const linkedExit = once(linkedChild, 'exit');
    const msg = await Promise.race([once(linkedChild, 'message'), linkedExit]);
    assert.equal(msg[0], 'locked');
    linkedChild.kill('SIGKILL');
    await linkedExit;

    const linkedStart = performance.now();
    await saveLocalMedia(
      { modelId: 'local', providerId: 'local', outputs: [{ buffer: batchLink, mimeType }] },
      alias,
    );
    assert.ok(performance.now() - linkedStart < 5_000, 'hard-linked save waited too long after crash');
    assert.deepEqual(await readFile(linked), batchLink);
    assert.deepEqual(await readFile(alias), batchLink);
    assert.equal((await readdir(aliasDir)).some(name => name.startsWith('.opentv-media.lock')), false);

    // A subsequent save in dir also recovers and removes the crashed directory lock.
    await saveLocalMedia(
      { modelId: 'local', providerId: 'local', outputs: [{ buffer: otherBytes, mimeType }] },
      otherPath,
    );
    const remaining = await readdir(dir);
    assert.equal(remaining.some(name => name.startsWith('.opentv-media.lock')), false, `leftover lock: ${remaining.join(', ')}`);
  });
}

test('unrelated file, directory, or database at .opentv-media.lock fails fast safely and preserves originals', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media unrelated-file-')));
  const dir2 = await realpath(await mkdtemp(join(tmpdir(), 'media unrelated-dir-')));
  const dir3 = await realpath(await mkdtemp(join(tmpdir(), 'media unrelated-db-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => rm(dir2, { recursive: true, force: true }));
  t.after(() => rm(dir3, { recursive: true, force: true }));

  const original = makeValidPng(6);
  const png = makeValidPng(7);

  // Unrelated file occupying .opentv-media.lock: refuse immediately (no 15s wait,
  // no numbered fallback that older writers ignore), preserve file and originals.
  const lockFile = join(dir, '.opentv-media.lock');
  await writeFile(lockFile, 'unrelated user notes');
  await writeFile(join(dir, 'frame.png'), original);

  const t0 = performance.now();
  let err0: unknown;
  await assert.rejects(
    saveLocalMedia(
      { modelId: 'local', providerId: 'local', outputs: [{ buffer: png, mimeType: 'image/png' }] },
      join(dir, 'frame.png'),
    ).catch(error => { err0 = error; throw error; }),
    { code: 'EEXIST' },
  );
  assert.ok(performance.now() - t0 < 5_000, 'unrelated .opentv-media.lock file caused 15s wait');
  assert.equal(await readFile(lockFile, 'utf8'), 'unrelated user notes');
  assert.deepEqual(await readFile(join(dir, 'frame.png')), original);
  assert.deepEqual((await readdir(dir)).sort(), ['.opentv-media.lock', 'frame.png']);
  // Once the unrelated file is removed, retrySave() succeeds immediately.
  await rm(lockFile);
  assert.ok(err0 instanceof LocalMediaSaveError);
  await err0.retrySave();
  assert.deepEqual(await readFile(join(dir, 'frame.png')), png);

  const unrelatedDir = join(dir2, '.opentv-media.lock');
  await mkdir(unrelatedDir);
  await writeFile(join(unrelatedDir, 'keep.txt'), 'do not delete');
  await writeFile(join(dir2, 'frame.png'), original);

  const t1 = performance.now();
  await assert.rejects(
    saveLocalMedia(
      { modelId: 'local', providerId: 'local', outputs: [{ buffer: png, mimeType: 'image/png' }] },
      join(dir2, 'frame.png'),
    ),
    { code: 'EEXIST' },
  );
  assert.ok(performance.now() - t1 < 5_000, 'unrelated .opentv-media.lock directory caused 15s wait');
  assert.equal(await readFile(join(unrelatedDir, 'keep.txt'), 'utf8'), 'do not delete');
  assert.deepEqual(await readFile(join(dir2, 'frame.png')), original);
  assert.deepEqual((await readdir(dir2)).sort(), ['.opentv-media.lock', 'frame.png']);

  // Finding 1: an unrelated SQLite holder.db without OpenTV ownership must survive intact.
  const unrelatedDbDir = join(dir3, '.opentv-media.lock');
  await mkdir(unrelatedDbDir);
  const unrelatedDbPath = join(unrelatedDbDir, 'holder.db');
  const userDb = new DatabaseSync(unrelatedDbPath);
  userDb.exec("CREATE TABLE user_records (id INTEGER PRIMARY KEY, label TEXT NOT NULL); INSERT INTO user_records (label) VALUES ('preserve-me');");
  userDb.close();
  await writeFile(join(dir3, 'frame.png'), original);

  const t2 = performance.now();
  await assert.rejects(
    saveLocalMedia(
      { modelId: 'local', providerId: 'local', outputs: [{ buffer: png, mimeType: 'image/png' }] },
      join(dir3, 'frame.png'),
    ),
    { code: 'EEXIST' },
  );
  assert.ok(performance.now() - t2 < 5_000, 'unrelated .opentv-media.lock/holder.db caused 15s wait');
  assert.deepEqual(await readFile(join(dir3, 'frame.png')), original);
  const verifyDb = new DatabaseSync(unrelatedDbPath, { readOnly: true });
  try {
    const rows = verifyDb.prepare('SELECT label FROM user_records').all() as Array<{ label: string }>;
    assert.deepEqual(rows.map(r => r.label), ['preserve-me']);
  } finally {
    verifyDb.close();
  }
  assert.deepEqual((await readdir(dir3)).sort(), ['.opentv-media.lock', 'frame.png']);
});

test('crashed writer using a different temporary directory does not block later saves', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media diff-tmp-')));
  const tmpA = await realpath(await mkdtemp(join(tmpdir(), 'media tmpA-')));
  const tmpB = await realpath(await mkdtemp(join(tmpdir(), 'media tmpB-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => rm(tmpA, { recursive: true, force: true }));
  t.after(() => rm(tmpB, { recursive: true, force: true }));

  const first = join(dir, 'frame.png');
  const inA = join(dir, 'in-a');
  const inB = join(dir, 'in-b');
  const bytesA = makeValidPng(11);
  const bytesB = makeValidPng(22);
  await writeFile(inA, bytesA);
  await writeFile(inB, bytesB);

  const { child, exit } = await spawnPausedHolder(first, 'image/png', [inA], tmpA);
  child.kill('SIGKILL');
  await exit;

  const t0 = performance.now();
  await execFileAsync(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', runnerScript, first, 'image/png', inB],
    { env: childEnv(tmpB) },
  );
  assert.ok(performance.now() - t0 < 5_000, 'save with different TMPDIR waited too long after crash');
  assert.deepEqual(await readFile(first), bytesB);
  assert.equal((await readdir(dir)).some(name => name.startsWith('.opentv-media.lock')), false);
});

test('live writer holding locks longer than 15 seconds is left alone until it finishes', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media slow-live-')));
  const otherTmp = await realpath(await mkdtemp(join(tmpdir(), 'media slow-tmp-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => rm(otherTmp, { recursive: true, force: true }));

  const first = join(dir, 'slow.png');
  const second = join(dir, 'slow-2.png');
  const other = join(dir, 'other.png');
  const inA = join(dir, 'in-a');
  const inB = join(dir, 'in-b');
  const inC = join(dir, 'in-c');
  const slowBatch = [makeValidPng(31), makeValidPng(32)];
  const secondBatch = [makeValidPng(41), makeValidPng(42)];
  const otherBytes = makeValidPng(51);
  await writeFile(inA, slowBatch[0]);
  await writeFile(inB, slowBatch[1]);
  await writeFile(inC, otherBytes);

  const { child, exit } = await spawnPausedHolder(first, 'image/png', [inA, inB]);
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });

  // Hold both the inode and directory locks past 15s while the writer stays alive.
  await delay(15_500);

  let sameTmpFinished = false;
  const sameTmpCompetitor = saveLocalMedia(
    { modelId: 'local', providerId: 'local', outputs: secondBatch.map(buffer => ({ buffer, mimeType: 'image/png' })) },
    first,
  ).then(res => {
    sameTmpFinished = true;
    return res;
  });

  let diffTmpFinished = false;
  const diffTmpCompetitor = execFileAsync(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', runnerScript, other, 'image/png', inC],
    { env: childEnv(otherTmp) },
  ).then(res => {
    diffTmpFinished = true;
    return res;
  });

  // Neither same-TMPDIR (inode lock) nor different-TMPDIR (dir lock) may steal a live lock.
  await delay(600);
  assert.equal(sameTmpFinished, false, 'same-TMPDIR competitor stole lock from live writer after >15s');
  assert.equal(diffTmpFinished, false, 'different-TMPDIR competitor stole dir lock from live writer after >15s');

  const done = once(child, 'message');
  child.send('finish');
  await done;
  await exit;

  await Promise.all([sameTmpCompetitor, diffTmpCompetitor]);
  assert.equal(sameTmpFinished, true);
  assert.equal(diffTmpFinished, true);
  assert.deepEqual(await readFile(first), secondBatch[0]);
  assert.deepEqual(await readFile(second), secondBatch[1]);
  assert.deepEqual(await readFile(other), otherBytes);
  assert.equal((await readdir(dir)).some(name => name.startsWith('.opentv-media.lock')), false);
});

const batchPausedOnSecondScript = `
  import fs, { readFile } from 'node:fs/promises';
  import { syncBuiltinESMExports } from 'node:module';
  import { saveLocalMedia } from './server/providers/local-media-save.ts';

  const [target, secondTarget, mimeType, fileA, fileB, fakeUid, denyDirWrite] = process.argv.slice(1);
  if (fakeUid) {
    const uid = Number(fakeUid);
    process.getuid = () => uid;
  }
  if (denyDirWrite === '1') {
    const realAccess = fs.access;
    const dir = target.slice(0, Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\\\')));
    fs.access = async (p, mode) => {
      if (String(p) === dir) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return realAccess(p, mode);
    };
  }
  const outputs = [
    { buffer: await readFile(fileA), mimeType },
    { buffer: await readFile(fileB), mimeType },
  ];

  let paused = false;
  const pause = () => new Promise(resolve => {
    process.send?.('paused');
    process.once('message', () => resolve());
  });

  const sample = await fs.open(secondTarget, 'r');
  const proto = Object.getPrototypeOf(sample);
  await sample.close();
  const { write } = proto;
  proto.write = async function(data, ...rest) {
    if (!paused && data.equals(outputs[1].buffer)) {
      paused = true;
      await pause();
    }
    return write.call(this, data, ...rest);
  };
  syncBuiltinESMExports();

  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
  process.send?.('done');
  process.disconnect?.();
`;

const batchRunnerScript = `
  import { existsSync } from 'node:fs';
  import fs, { readFile } from 'node:fs/promises';
  import sqlite from 'node:sqlite';
  import { syncBuiltinESMExports } from 'node:module';

  const [target, mimeType, fileA, fileB, fakeUid, denyDirWrite, failHolderPath] = process.argv.slice(1);
  if (fakeUid) {
    const uid = Number(fakeUid);
    process.getuid = () => uid;
  }
  if (denyDirWrite === '1') {
    const realAccess = fs.access;
    const dir = target.slice(0, Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\\\')));
    fs.access = async (p, mode) => {
      if (String(p) === dir) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return realAccess(p, mode);
    };
  }
  if (failHolderPath) {
    const realOpen = fs.open;
    fs.open = async (p, ...rest) => {
      if (String(p) === failHolderPath && existsSync(failHolderPath)) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return realOpen(p, ...rest);
    };
    const RealDb = sqlite.DatabaseSync;
    sqlite.DatabaseSync = class extends RealDb {
      constructor(file, ...rest) {
        if (String(file) === failHolderPath && existsSync(failHolderPath)) {
          throw Object.assign(new Error('unable to open database file'), { errcode: 14, code: 'ERR_SQLITE_ERROR' });
        }
        super(file, ...rest);
      }
    };
  }
  syncBuiltinESMExports();
  const { saveLocalMedia } = await import('./server/providers/local-media-save.ts');
  const outputs = [
    { buffer: await readFile(fileA), mimeType },
    { buffer: await readFile(fileB), mimeType },
  ];
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
`;

async function stopChild(child: ReturnType<typeof spawn>, exit: Promise<unknown>) {
  if (child.exitCode === null) child.kill('SIGKILL');
  try {
    await exit;
  } catch {
    // fail-open: child process teardown after test completion.
  }
}

function spawnBatchRunner(args: string[], customTmp: string) {
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', batchRunnerScript, ...args],
    { env: childEnv(customTmp), stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  child.stderr?.on('data', chunk => { stderr += String(chunk); });
  let done = false;
  const finished = once(child, 'exit').then(([code, signal]) => {
    done = true;
    return { code, signal, stderr };
  });
  return {
    child,
    isDone: () => done,
    async waitSuccess() {
      const res = await finished;
      assert.equal(res.code, 0, `batch runner exited with code=${res.code} signal=${res.signal} stderr=${res.stderr}`);
    },
    cleanup: () => stopChild(child, finished),
  };
}

async function assertSingleWriterPair(first: string, second: string, batchA: Buffer[], batchB: Buffer[]) {
  const [actual1, actual2] = await Promise.all([readFile(first), readFile(second)]);
  const matchesA = actual1.equals(batchA[0]) && actual2.equals(batchA[1]);
  const matchesB = actual1.equals(batchB[0]) && actual2.equals(batchB[1]);
  assert.ok(matchesA || matchesB, 'batch files were mixed across concurrent writers');
}

test('collaborators under different UIDs share tmpdir inode locks when output dir disallows siblings', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media collab-uid-')));
  const sharedTmp = await realpath(await mkdtemp(join(tmpdir(), 'media collab-tmp-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => rm(sharedTmp, { recursive: true, force: true }));

  const first = join(dir, 'take.png');
  const second = join(dir, 'take-2.png');
  const batchA = [makeValidPng(61), makeValidPng(62)];
  const batchB = [makeValidPng(71), makeValidPng(72)];
  await writeFile(first, makeValidPng(60));
  await writeFile(second, makeValidPng(60));
  const inA1 = join(sharedTmp, 'a1');
  const inA2 = join(sharedTmp, 'a2');
  const inB1 = join(sharedTmp, 'b1');
  const inB2 = join(sharedTmp, 'b2');
  await Promise.all([writeFile(inA1, batchA[0]), writeFile(inA2, batchA[1]), writeFile(inB1, batchB[0]), writeFile(inB2, batchB[1])]);

  const childA = spawn(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', batchPausedOnSecondScript, first, second, 'image/png', inA1, inA2, '1001', '1'],
    { env: childEnv(sharedTmp), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  let stderrA = '';
  childA.stderr?.on('data', chunk => { stderrA += String(chunk); });
  const exitA = once(childA, 'exit');
  t.after(() => stopChild(childA, exitA));
  const firstMsg = await Promise.race([
    once(childA, 'message').then(([msg]) => msg),
    exitA.then(([code]) => `exit:${code}:${stderrA}`),
  ]);
  assert.equal(firstMsg, 'paused');

  const runnerB = spawnBatchRunner([first, 'image/png', inB1, inB2, '1002', '1'], sharedTmp);
  t.after(() => runnerB.cleanup());

  await delay(600);
  assert.equal(runnerB.isDone(), false, 'different-UID collaborator bypassed shared tmpdir inode lock');

  childA.send('resume');
  await Promise.all([exitA, runnerB.waitSuccess()]);
  await assertSingleWriterPair(first, second, batchA, batchB);
});

test('writer paused >300ms after creating lock directory cannot resume into another save', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media paused-init-')));
  const tmpA = await realpath(await mkdtemp(join(tmpdir(), 'media paused-tmpA-')));
  const tmpB = await realpath(await mkdtemp(join(tmpdir(), 'media paused-tmpB-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => rm(tmpA, { recursive: true, force: true }));
  t.after(() => rm(tmpB, { recursive: true, force: true }));

  const first = join(dir, 'take.png');
  const second = join(dir, 'take-2.png');
  const batchA = [makeValidPng(81), makeValidPng(82)];
  const batchB = [makeValidPng(91), makeValidPng(92)];
  await writeFile(first, makeValidPng(80));
  await writeFile(second, makeValidPng(80));
  const inA1 = join(tmpA, 'a1');
  const inA2 = join(tmpA, 'a2');
  const inB1 = join(tmpB, 'b1');
  const inB2 = join(tmpB, 'b2');
  await Promise.all([writeFile(inA1, batchA[0]), writeFile(inA2, batchA[1]), writeFile(inB1, batchB[0]), writeFile(inB2, batchB[1])]);

  const pausedAfterMkdirScript = `
    import fs, { readFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    const [target, lockDir, mimeType, fileA, fileB] = process.argv.slice(1);
    const outputs = [
      { buffer: await readFile(fileA), mimeType },
      { buffer: await readFile(fileB), mimeType },
    ];
    let paused = false;
    const realMkdir = fs.mkdir;
    fs.mkdir = async (p, ...rest) => {
      const res = await realMkdir(p, ...rest);
      if (!paused && String(p) === lockDir) {
        paused = true;
        process.send?.('mkdir-done');
        await new Promise(resolve => process.once('message', () => resolve()));
      }
      return res;
    };
    syncBuiltinESMExports();
    await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
    process.disconnect?.();
  `;

  const lockDir = join(dir, '.opentv-media.lock');
  const childA = spawn(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', pausedAfterMkdirScript, first, lockDir, 'image/png', inA1, inA2],
    { env: childEnv(tmpA), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  let stderrA = '';
  childA.stderr?.on('data', chunk => { stderrA += String(chunk); });
  const exitA = once(childA, 'exit');
  t.after(() => stopChild(childA, exitA));
  const msg = await Promise.race([
    once(childA, 'message').then(([m]) => m),
    exitA.then(([code]) => `exit:${code}:${stderrA}`),
  ]);
  assert.equal(msg, 'mkdir-done');

  const runnerB = spawnBatchRunner([first, 'image/png', inB1, inB2], tmpB);
  t.after(() => runnerB.cleanup());

  // Hold A past the old 300ms unowned grace before resuming.
  await delay(600);
  assert.equal(runnerB.isDone(), false, 'competitor bypassed writer paused after mkdir');

  childA.send('resume');
  await Promise.all([exitA, runnerB.waitSuccess()]);
  await assertSingleWriterPair(first, second, batchA, batchB);
  assert.equal((await readdir(dir)).some(name => name.startsWith('.opentv-media.lock')), false);
});

test('unreadable active holder.db never allows a competitor to bypass the lock', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media unreadable-holder-')));
  const tmpA = await realpath(await mkdtemp(join(tmpdir(), 'media unreadable-tmpA-')));
  const tmpB = await realpath(await mkdtemp(join(tmpdir(), 'media unreadable-tmpB-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => rm(tmpA, { recursive: true, force: true }));
  t.after(() => rm(tmpB, { recursive: true, force: true }));

  const first = join(dir, 'take.png');
  const second = join(dir, 'take-2.png');
  const batchA = [makeValidPng(101), makeValidPng(102)];
  const batchB = [makeValidPng(111), makeValidPng(112)];
  await writeFile(first, makeValidPng(100));
  await writeFile(second, makeValidPng(100));
  const inA1 = join(tmpA, 'a1');
  const inA2 = join(tmpA, 'a2');
  const inB1 = join(tmpB, 'b1');
  const inB2 = join(tmpB, 'b2');
  await Promise.all([writeFile(inA1, batchA[0]), writeFile(inA2, batchA[1]), writeFile(inB1, batchB[0]), writeFile(inB2, batchB[1])]);

  const childA = spawn(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', batchPausedOnSecondScript, first, second, 'image/png', inA1, inA2],
    { env: childEnv(tmpA), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  let stderrA = '';
  childA.stderr?.on('data', chunk => { stderrA += String(chunk); });
  const exitA = once(childA, 'exit');
  t.after(() => stopChild(childA, exitA));
  const msg = await Promise.race([
    once(childA, 'message').then(([m]) => m),
    exitA.then(([code]) => `exit:${code}:${stderrA}`),
  ]);
  assert.equal(msg, 'paused');

  const holderPath = join(dir, '.opentv-media.lock', 'holder.db');
  if (process.platform !== 'win32') await chmod(holderPath, 0o000);
  t.after(async () => {
    try {
      await chmod(holderPath, 0o600);
    } catch {
      // fail-open: lock file may already be removed by the holder on release.
    }
  });

  const runnerB = spawnBatchRunner([
    first, 'image/png', inB1, inB2, '', '', process.platform === 'win32' ? holderPath : '',
  ], tmpB);
  t.after(() => runnerB.cleanup());

  await delay(600);
  assert.equal(runnerB.isDone(), false, 'competitor bypassed active lock when holder.db was unreadable');

  childA.send('resume');
  await Promise.all([exitA, runnerB.waitSuccess()]);
  await assertSingleWriterPair(first, second, batchA, batchB);
});

test('extra metadata like .DS_Store inside an active lock directory does not invalidate it and survives cleanup', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media ds-store-')));
  const tmpA = await realpath(await mkdtemp(join(tmpdir(), 'media ds-tmpA-')));
  const tmpB = await realpath(await mkdtemp(join(tmpdir(), 'media ds-tmpB-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => rm(tmpA, { recursive: true, force: true }));
  t.after(() => rm(tmpB, { recursive: true, force: true }));

  const first = join(dir, 'take.png');
  const second = join(dir, 'take-2.png');
  const batchA = [makeValidPng(121), makeValidPng(122)];
  const batchB = [makeValidPng(131), makeValidPng(132)];
  await writeFile(first, makeValidPng(120));
  await writeFile(second, makeValidPng(120));
  const inA1 = join(tmpA, 'a1');
  const inA2 = join(tmpA, 'a2');
  const inB1 = join(tmpB, 'b1');
  const inB2 = join(tmpB, 'b2');
  await Promise.all([writeFile(inA1, batchA[0]), writeFile(inA2, batchA[1]), writeFile(inB1, batchB[0]), writeFile(inB2, batchB[1])]);

  const childA = spawn(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', batchPausedOnSecondScript, first, second, 'image/png', inA1, inA2],
    { env: childEnv(tmpA), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  let stderrA = '';
  childA.stderr?.on('data', chunk => { stderrA += String(chunk); });
  const exitA = once(childA, 'exit');
  t.after(() => stopChild(childA, exitA));
  const msg = await Promise.race([
    once(childA, 'message').then(([m]) => m),
    exitA.then(([code]) => `exit:${code}:${stderrA}`),
  ]);
  assert.equal(msg, 'paused');

  const dsStore = join(dir, '.opentv-media.lock', '.DS_Store');
  await writeFile(dsStore, 'finder-metadata');

  const runnerB = spawnBatchRunner([first, 'image/png', inB1, inB2], tmpB);
  t.after(() => runnerB.cleanup());

  await delay(600);
  assert.equal(runnerB.isDone(), false, 'competitor bypassed active lock directory containing .DS_Store');

  childA.send('resume');
  await Promise.all([exitA, runnerB.waitSuccess()]);
  await assertSingleWriterPair(first, second, batchA, batchB);
  assert.equal(await readFile(dsStore, 'utf8'), 'finder-metadata');
  // holder.db stays unlocked alongside .DS_Store so subsequent saves do not see an unmarked busy dir.
  assert.deepEqual((await readdir(join(dir, '.opentv-media.lock'))).sort(), ['.DS_Store', 'holder.db']);
  const batchC = [makeValidPng(135), makeValidPng(136)];
  await saveLocalMedia(
    { modelId: 'local', providerId: 'local', outputs: batchC.map(buffer => ({ buffer, mimeType: 'image/png' })) },
    first,
  );
  assert.deepEqual(await readFile(first), batchC[0]);
  assert.deepEqual(await readFile(second), batchC[1]);
  assert.equal(await readFile(dsStore, 'utf8'), 'finder-metadata');
});

for (const ext of ['png', 'mp4'] as const) {
  const mimeType = ext === 'png' ? 'image/png' : 'video/mp4';

  test(`mixed-version ${ext} saves never bypass primary lock across unrelated collision, publication, and rollback`, async t => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), `media mixed-ver-${ext}-`)));
    const tmpA = await realpath(await mkdtemp(join(tmpdir(), `media mixed-tmpA-${ext}-`)));
    t.after(() => rm(dir, { recursive: true, force: true }));
    t.after(() => rm(tmpA, { recursive: true, force: true }));

    const primaryLock = join(dir, '.opentv-media.lock');
    const first = join(dir, 'take.' + ext);
    const second = join(dir, 'take-2.' + ext);
    const orig = [mediaBytes(ext, 140), mediaBytes(ext, 141)];
    const batchA = [mediaBytes(ext, 142), mediaBytes(ext, 143)];
    const batchB = [mediaBytes(ext, 144), mediaBytes(ext, 145)];
    await writeFile(first, orig[0]);
    await writeFile(second, orig[1]);

    // 1. Unrelated file at primary lock name: revised writer refuses safely without
    // taking a numbered fallback that an older mkdir-based writer would ignore.
    await writeFile(primaryLock, 'temporary unrelated file');
    await assert.rejects(
      saveLocalMedia(
        { modelId: 'local', providerId: 'local', outputs: batchA.map(buffer => ({ buffer, mimeType })) },
        first,
      ),
      { code: 'EEXIST' },
    );
    assert.equal(await readFile(primaryLock, 'utf8'), 'temporary unrelated file');
    assert.deepEqual(await readFile(first), orig[0]);
    assert.deepEqual(await readFile(second), orig[1]);
    await rm(primaryLock);

    // 2. Live publication with different TMPDIR: older mkdir writer cannot enter until A finishes.
    const inA1 = join(tmpA, 'a1');
    const inA2 = join(tmpA, 'a2');
    await Promise.all([writeFile(inA1, batchA[0]), writeFile(inA2, batchA[1])]);
    const childA = spawn(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', batchPausedOnSecondScript, first, second, mimeType, inA1, inA2],
      { env: childEnv(tmpA), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
    );
    let stderrA = '';
    childA.stderr?.on('data', chunk => { stderrA += String(chunk); });
    const exitA = once(childA, 'exit');
    t.after(() => stopChild(childA, exitA));
    const msg = await Promise.race([
      once(childA, 'message').then(([m]) => m),
      exitA.then(([code]) => `exit:${code}:${stderrA}`),
    ]);
    assert.equal(msg, 'paused');

    // Older writer using another TMPDIR only recognizes dir/.opentv-media.lock via mkdir.
    await assert.rejects(mkdir(primaryLock), { code: 'EEXIST' });
    childA.send('resume');
    await exitA;
    assert.deepEqual(await readFile(first), batchA[0]);
    assert.deepEqual(await readFile(second), batchA[1]);

    // Older writer now acquires dir/.opentv-media.lock cleanly after A releases.
    await mkdir(primaryLock);
    await writeFile(first, batchB[0]);
    await writeFile(second, batchB[1]);
    await rmdir(primaryLock);

    // 3. Forced second-file failure + rollback: older writer stays blocked throughout rollback.
    const failingScript = `
      import fs, { readFile } from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { saveLocalMedia } from './server/providers/local-media-save.ts';

      const [target, secondTarget, mime, f1, f2] = process.argv.slice(1);
      const outputs = [{ buffer: await readFile(f1), mimeType: mime }, { buffer: await readFile(f2), mimeType: mime }];
      const sample = await fs.open(secondTarget, 'r');
      const proto = Object.getPrototypeOf(sample);
      await sample.close();
      const { write } = proto;
      let tripped = false;
      proto.write = async function(data, ...rest) {
        if (!tripped && data.equals(outputs[1].buffer)) {
          tripped = true;
          process.send?.('failing');
          await new Promise(resolve => process.once('message', () => resolve()));
          throw Object.assign(new Error('disk full'), { code: 'EIO' });
        }
        return write.call(this, data, ...rest);
      };
      syncBuiltinESMExports();
      try {
        await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
        process.exit(2);
      } catch (error) {
        if (error && error.code === 'EIO') process.exit(0);
        throw error;
      }
    `;
    const failingChild = spawn(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', failingScript, first, second, mimeType, inA1, inA2],
      { env: childEnv(tmpA), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
    );
    let failStderr = '';
    failingChild.stderr?.on('data', chunk => { failStderr += String(chunk); });
    const failExit = once(failingChild, 'exit');
    t.after(() => stopChild(failingChild, failExit));
    const failMsg = await Promise.race([
      once(failingChild, 'message').then(([m]) => m),
      failExit.then(([code]) => `exit:${code}:${failStderr}`),
    ]);
    assert.equal(failMsg, 'failing');

    await assert.rejects(mkdir(primaryLock), { code: 'EEXIST' });
    failingChild.send('fail-now');
    const [failCode] = await failExit;
    assert.equal(failCode, 0, failStderr);

    await mkdir(primaryLock);
    await rmdir(primaryLock);
    assert.deepEqual(await readFile(first), batchB[0]);
    assert.deepEqual(await readFile(second), batchB[1]);
  });
}

test('older mkdir-based writers and crash-recoverable writers coordinate on hard-linked folders across rollback', async t => {
  const dirA = await realpath(await mkdtemp(join(tmpdir(), 'media upgrade-dirA-')));
  const dirB = await realpath(await mkdtemp(join(tmpdir(), 'media upgrade-dirB-')));
  const customTmp = await realpath(await mkdtemp(join(tmpdir(), 'media upgrade-tmp-')));
  t.after(() => rm(dirA, { recursive: true, force: true }));
  t.after(() => rm(dirB, { recursive: true, force: true }));
  t.after(() => rm(customTmp, { recursive: true, force: true }));

  const a1 = join(dirA, 'take.png');
  const a2 = join(dirA, 'take-2.png');
  const b1 = join(dirB, 'take.png');
  const b2 = join(dirB, 'take-2.png');
  const initial = [makeValidPng(160), makeValidPng(161)];
  const nextBatch = [makeValidPng(171), makeValidPng(172)];
  await writeFile(a1, initial[0]);
  await writeFile(a2, initial[1]);
  await fs.link(a1, b1);
  await fs.link(a2, b2);
  const in1 = join(customTmp, 'in1');
  const in2 = join(customTmp, 'in2');
  await writeFile(in1, nextBatch[0]);
  await writeFile(in2, nextBatch[1]);

  // Compute the exact sorted mkdir lock set used by main (#1150) for dirA's hard-linked pair.
  const inodeLock = (s: { dev: number; ino: number }) => join(customTmp, `.opentv-media-${s.dev}-${s.ino}.lock`);
  const legacyLocks = [
    inodeLock(await lstat(dirA)),
    join(dirA, '.opentv-media.lock'),
    inodeLock(await lstat(a1)),
    inodeLock(await lstat(a2)),
  ].sort();

  // Order 1: legacy main writer holds sorted mkdir locks while simulating a failing write + rollback.
  for (const lock of legacyLocks) await mkdir(lock);
  t.after(async () => {
    for (const lock of [...legacyLocks].reverse()) await rmdir(lock).catch(() => {});
  });
  const newWriter = spawnBatchRunner([b1, 'image/png', in1, in2], customTmp);
  t.after(() => newWriter.cleanup());

  await delay(600);
  assert.equal(newWriter.isDone(), false, 'new writer bypassed legacy main mkdir inode locks');
  // Legacy writer rolls back to initial bytes and releases locks.
  await writeFile(a1, initial[0]);
  await writeFile(a2, initial[1]);
  for (const lock of [...legacyLocks].reverse()) await rmdir(lock);

  await newWriter.waitSuccess();
  assert.deepEqual(await readFile(a1), nextBatch[0]);
  assert.deepEqual(await readFile(a2), nextBatch[1]);

  // Order 2: new writer acquires locks first, fails on second file and rolls back; legacy mkdir writer waits.
  const failingNewScript = `
    import fs, { readFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    const [target, secondTarget, mimeType, fileA, fileB] = process.argv.slice(1);
    const outputs = [
      { buffer: await readFile(fileA), mimeType },
      { buffer: await readFile(fileB), mimeType },
    ];
    const sample = await fs.open(secondTarget, 'r');
    const proto = Object.getPrototypeOf(sample);
    await sample.close();
    const { write } = proto;
    let tripped = false;
    proto.write = async function(data, ...rest) {
      if (!tripped && data.equals(outputs[1].buffer)) {
        tripped = true;
        process.send?.('failing');
        await new Promise(resolve => process.once('message', () => resolve()));
        throw Object.assign(new Error('disk full'), { code: 'EIO' });
      }
      return write.call(this, data, ...rest);
    };
    syncBuiltinESMExports();
    try {
      await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
      process.exit(2);
    } catch (error) {
      if (error && error.code === 'EIO') process.exit(0);
      throw error;
    }
  `;

  const failBatch = [makeValidPng(181), makeValidPng(182)];
  const fail1 = join(customTmp, 'fail1');
  const fail2 = join(customTmp, 'fail2');
  await writeFile(fail1, failBatch[0]);
  await writeFile(fail2, failBatch[1]);

  const failingChild = spawn(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', failingNewScript, b1, b2, 'image/png', fail1, fail2],
    { env: childEnv(customTmp), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  let failStderr = '';
  failingChild.stderr?.on('data', chunk => { failStderr += String(chunk); });
  const failExit = once(failingChild, 'exit');
  t.after(() => stopChild(failingChild, failExit));
  const failMsg = await Promise.race([
    once(failingChild, 'message').then(([m]) => m),
    failExit.then(([code]) => `exit:${code}:${failStderr}`),
  ]);
  assert.equal(failMsg, 'failing');

  // Legacy main writer attempts to acquire the same inode lock via mkdir and must see EEXIST until rollback finishes.
  const sharedFileLock = inodeLock(await lstat(a1));
  await assert.rejects(mkdir(sharedFileLock), { code: 'EEXIST' });

  failingChild.send('fail-now');
  const [exitCode] = await failExit;
  assert.equal(exitCode, 0, failStderr);

  // After rollback + lock release, legacy mkdir succeeds and the previous completed batch is intact.
  await mkdir(sharedFileLock);
  await rmdir(sharedFileLock);
  assert.deepEqual(await readFile(a1), nextBatch[0]);
  assert.deepEqual(await readFile(a2), nextBatch[1]);
});

for (const ext of ['png', 'mp4'] as const) {
  const mimeType = ext === 'png' ? 'image/png' : 'video/mp4';

  test(`unmarked legacy lock directory with incidental metadata (.DS_Store) preserves ${ext} exclusion and metadata`, async t => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), `media legacy-meta-${ext}-`)));
    const tmpB = await realpath(await mkdtemp(join(tmpdir(), `media legacy-meta-tmp-${ext}-`)));
    t.after(() => rm(dir, { recursive: true, force: true }));
    t.after(() => rm(tmpB, { recursive: true, force: true }));

    const first = join(dir, 'take.' + ext);
    const second = join(dir, 'take-2.' + ext);
    const batchA = [mediaBytes(ext, 191), mediaBytes(ext, 192)];
    const batchB = [mediaBytes(ext, 193), mediaBytes(ext, 194)];
    await writeFile(first, mediaBytes(ext, 190));
    await writeFile(second, mediaBytes(ext, 190));

    // Older mkdir-based writer A creates unmarked .opentv-media.lock, writes A1,
    // and Finder/Explorer drops .DS_Store / Thumbs.db / ._meta into it.
    const lockDir = join(dir, '.opentv-media.lock');
    await mkdir(lockDir);
    const dsStore = join(lockDir, '.DS_Store');
    const thumbsDb = join(lockDir, 'Thumbs.db');
    const appleDouble = join(lockDir, '._meta');
    await writeFile(dsStore, 'finder-meta');
    await writeFile(thumbsDb, 'win-thumb');
    await writeFile(appleDouble, 'apple-double');
    await writeFile(first, batchA[0]);

    const inB1 = join(tmpB, 'b1');
    const inB2 = join(tmpB, 'b2');
    await Promise.all([writeFile(inB1, batchB[0]), writeFile(inB2, batchB[1])]);
    const runnerB = spawnBatchRunner([first, mimeType, inB1, inB2], tmpB);
    t.after(() => runnerB.cleanup());

    // Revised writer B must NOT bypass A's unmarked lock dir containing incidental metadata.
    await delay(600);
    assert.equal(runnerB.isDone(), false, 'revised writer bypassed legacy lock dir containing incidental metadata');

    // A completes A2; metadata files survive untouched while B waits.
    await writeFile(second, batchA[1]);
    assert.deepEqual(await readFile(first), batchA[0]);
    assert.deepEqual(await readFile(second), batchA[1]);
    assert.equal(await readFile(dsStore, 'utf8'), 'finder-meta');
    assert.equal(await readFile(thumbsDb, 'utf8'), 'win-thumb');
    assert.equal(await readFile(appleDouble, 'utf8'), 'apple-double');

    // Once the unmarked legacy lock dir is cleared, waiting writer B completes cleanly.
    await rm(lockDir, { recursive: true, force: true });
    await runnerB.waitSuccess();
    assert.deepEqual(await readFile(first), batchB[0]);
    assert.deepEqual(await readFile(second), batchB[1]);
  });
}

test('replacing owner.json with unrelated content cannot bypass an active holder or delete replacement content', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media replace-owner-')));
  const tmpA = await realpath(await mkdtemp(join(tmpdir(), 'media replace-owner-tmpA-')));
  const tmpB = await realpath(await mkdtemp(join(tmpdir(), 'media replace-owner-tmpB-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => rm(tmpA, { recursive: true, force: true }));
  t.after(() => rm(tmpB, { recursive: true, force: true }));

  const first = join(dir, 'take.png');
  const second = join(dir, 'take-2.png');
  const batchA = [makeValidPng(201), makeValidPng(202)];
  const batchB = [makeValidPng(203), makeValidPng(204)];
  await writeFile(first, makeValidPng(200));
  await writeFile(second, makeValidPng(200));
  const inA1 = join(tmpA, 'a1');
  const inA2 = join(tmpA, 'a2');
  const inB1 = join(tmpB, 'b1');
  const inB2 = join(tmpB, 'b2');
  await Promise.all([writeFile(inA1, batchA[0]), writeFile(inA2, batchA[1]), writeFile(inB1, batchB[0]), writeFile(inB2, batchB[1])]);

  const childA = spawn(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', batchPausedOnSecondScript, first, second, 'image/png', inA1, inA2],
    { env: childEnv(tmpA), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  let stderrA = '';
  childA.stderr?.on('data', chunk => { stderrA += String(chunk); });
  const exitA = once(childA, 'exit');
  t.after(() => stopChild(childA, exitA));
  const msg = await Promise.race([
    once(childA, 'message').then(([m]) => m),
    exitA.then(([code]) => `exit:${code}:${stderrA}`),
  ]);
  assert.equal(msg, 'paused');

  // Overwrite owner.json with unrelated content while A still holds holder.db.
  const ownerPath = join(dir, '.opentv-media.lock', 'owner.json');
  const replacement = '{"unrelated":"preserve-this-marker"}';
  await writeFile(ownerPath, replacement, 'utf8');

  const runnerB = spawnBatchRunner([first, 'image/png', inB1, inB2], tmpB);
  t.after(() => runnerB.cleanup());

  await delay(600);
  assert.equal(runnerB.isDone(), false, 'replacing owner.json allowed competitor to bypass active holder.db');

  childA.send('resume');
  await Promise.all([exitA, runnerB.waitSuccess()]);
  await assertSingleWriterPair(first, second, batchA, batchB);
  assert.equal(await readFile(ownerPath, 'utf8'), replacement, 'unrelated replacement owner.json was deleted or overwritten');
});

test('two consecutive retries recover abandoned .init-*.db and owner.*.tmp crash leftovers', async t => {
  const deadPid = 999_999_999;

  // Case 1: Uninitialized 0-byte .init-<deadPid>-<uuid>.db + orphaned journal.
  const dirInit = await realpath(await mkdtemp(join(tmpdir(), 'media crash-init-')));
  t.after(() => rm(dirInit, { recursive: true, force: true }));
  const initLockDir = join(dirInit, '.opentv-media.lock');
  await mkdir(initLockDir);
  await writeFile(join(initLockDir, `.init-${deadPid}-11111111-1111-1111-1111-111111111111.db`), Buffer.alloc(0));
  await writeFile(join(initLockDir, `.init-${deadPid}-11111111-1111-1111-1111-111111111111.db-journal`), Buffer.from('partial'));

  const retry1 = makeValidPng(211);
  const retry2 = makeValidPng(212);
  const targetInit = join(dirInit, 'frame.png');
  const tInit = performance.now();
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: retry1, mimeType: 'image/png' }] }, targetInit);
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: retry2, mimeType: 'image/png' }] }, targetInit);
  assert.ok(performance.now() - tInit < 5_000, 'consecutive retries after uninitialized .init-*.db took too long');
  assert.deepEqual(await readFile(targetInit), retry2);
  assert.equal((await readdir(dirInit)).some(name => name.startsWith('.opentv-media.lock')), false);

  // Case 2: OpenTV holder.db + abandoned owner.*.tmp (both PID-tagged and legacy UUID formats).
  const dirHolderTmp = await realpath(await mkdtemp(join(tmpdir(), 'media crash-owner-tmp-')));
  t.after(() => rm(dirHolderTmp, { recursive: true, force: true }));
  const tmpLockDir = join(dirHolderTmp, '.opentv-media.lock');
  await mkdir(tmpLockDir);
  const staleDb = new DatabaseSync(join(tmpLockDir, 'holder.db'));
  staleDb.exec("PRAGMA journal_mode = DELETE; CREATE TABLE opentv_media_lock (kind TEXT NOT NULL, version INTEGER NOT NULL, token TEXT NOT NULL, pid INTEGER NOT NULL); INSERT INTO opentv_media_lock VALUES ('opentv-media-lock', 1, 'old-token', 999999999);");
  staleDb.close();
  await writeFile(
    join(tmpLockDir, 'owner.22222222-2222-2222-2222-222222222222.tmp'),
    '{"kind":"opentv-media-lock","version":1,"pid":999999999,"token":"22222222"}',
  );
  await writeFile(join(tmpLockDir, `owner.${deadPid}.33333333-3333-3333-3333-333333333333.tmp`), '');

  const targetHolderTmp = join(dirHolderTmp, 'frame.png');
  const tTmp = performance.now();
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: retry1, mimeType: 'image/png' }] }, targetHolderTmp);
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: retry2, mimeType: 'image/png' }] }, targetHolderTmp);
  assert.ok(performance.now() - tTmp < 5_000, 'consecutive retries after holder.db + owner.*.tmp took too long');
  assert.deepEqual(await readFile(targetHolderTmp), retry2);
  assert.equal((await readdir(dirHolderTmp)).some(name => name.startsWith('.opentv-media.lock')), false);

  // Case 3: Abandoned owner.<deadPid>.<uuid>.tmp alone in .opentv-media.lock.
  const dirOnlyTmp = await realpath(await mkdtemp(join(tmpdir(), 'media crash-only-tmp-')));
  t.after(() => rm(dirOnlyTmp, { recursive: true, force: true }));
  const onlyTmpLockDir = join(dirOnlyTmp, '.opentv-media.lock');
  await mkdir(onlyTmpLockDir);
  await writeFile(
    join(onlyTmpLockDir, `owner.${deadPid}.44444444-4444-4444-4444-444444444444.tmp`),
    '{"kind":"opentv-media-lock","version":1,"pid":999999999,"token":"44444444"}',
  );

  const targetOnlyTmp = join(dirOnlyTmp, 'frame.png');
  const tOnly = performance.now();
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: retry1, mimeType: 'image/png' }] }, targetOnlyTmp);
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: retry2, mimeType: 'image/png' }] }, targetOnlyTmp);
  assert.ok(performance.now() - tOnly < 5_000, 'consecutive retries after lone owner.*.tmp took too long');
  assert.deepEqual(await readFile(targetOnlyTmp), retry2);
  assert.equal((await readdir(dirOnlyTmp)).some(name => name.startsWith('.opentv-media.lock')), false);

  // Safety check: an unrelated populated SQLite DB named .init-<deadPid>-*.db is never deleted.
  const dirUserInit = await realpath(await mkdtemp(join(tmpdir(), 'media user-init-db-')));
  t.after(() => rm(dirUserInit, { recursive: true, force: true }));
  const userInitLock = join(dirUserInit, '.opentv-media.lock');
  await mkdir(userInitLock);
  const userInitPath = join(userInitLock, `.init-${deadPid}-55555555-5555-5555-5555-555555555555.db`);
  const foreignInitDb = new DatabaseSync(userInitPath);
  foreignInitDb.exec("CREATE TABLE user_data (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO user_data (val) VALUES ('keep');");
  foreignInitDb.close();
  await assert.rejects(
    saveLocalMedia({ modelId: 'local', providerId: 'local', outputs: [{ buffer: retry1, mimeType: 'image/png' }] }, join(dirUserInit, 'frame.png')),
    { code: 'EEXIST' },
  );
  const checkForeign = new DatabaseSync(userInitPath, { readOnly: true });
  try {
    const rows = checkForeign.prepare('SELECT val FROM user_data').all() as Array<{ val: string }>;
    assert.deepEqual(rows.map(r => r.val), ['keep']);
  } finally {
    checkForeign.close();
  }
});

test('dangling holder.db symlink fails cleanly within the lock timeout and is preserved', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media dangling-holder-')));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const lockDir = join(dir, '.opentv-media.lock');
  await mkdir(lockDir);
  const holderLink = join(lockDir, 'holder.db');
  try {
    await symlink(join(dir, 'does-not-exist.db'), holderLink);
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('Windows environment does not grant SeCreateSymbolicLinkPrivilege');
      return;
    }
    throw error;
  }

  const started = performance.now();
  await assert.rejects(
    saveLocalMedia(
      { modelId: 'local', providerId: 'local', outputs: [{ buffer: makeValidPng(221), mimeType: 'image/png' }] },
      join(dir, 'frame.png'),
    ),
    { code: 'EEXIST' },
  );
  assert.ok(performance.now() - started < 5_000, 'dangling holder.db symlink hung or exceeded deadline');
  assert.equal((await lstat(holderLink)).isSymbolicLink(), true);
});

test('write-and-search-only destination folder without read/list permission succeeds', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media no-list-dir-')));
  t.after(async () => {
    if (process.platform !== 'win32') {
      try {
        await chmod(dir, 0o700);
      } catch {
        // fail-open: restore directory permissions before cleanup.
      }
    }
    await rm(dir, { recursive: true, force: true });
  });

  const first = join(dir, 'shot.png');
  const second = join(dir, 'shot-2.png');
  const batch = [makeValidPng(231), makeValidPng(232)];

  if (process.platform !== 'win32') {
    await chmod(dir, 0o300);
    await saveLocalMedia(
      { modelId: 'local', providerId: 'local', outputs: batch.map(buffer => ({ buffer, mimeType: 'image/png' })) },
      first,
    );
    await chmod(dir, 0o700);
    assert.deepEqual(await readFile(first), batch[0]);
    assert.deepEqual(await readFile(second), batch[1]);
    return;
  }

  // On Windows, simulate EACCES on listing the destination directory while allowing write/search.
  const tmpIn = await realpath(await mkdtemp(join(tmpdir(), 'media no-list-in-')));
  t.after(() => rm(tmpIn, { recursive: true, force: true }));
  const in1 = join(tmpIn, 'in1');
  const in2 = join(tmpIn, 'in2');
  await Promise.all([writeFile(in1, batch[0]), writeFile(in2, batch[1])]);

  const noListScript = `
    import fs, { readFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';

    const [target, blockedDir, f1, f2] = process.argv.slice(1);
    const realReaddir = fs.readdir;
    fs.readdir = async (p, ...rest) => {
      if (String(p) === blockedDir) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return realReaddir(p, ...rest);
    };
    syncBuiltinESMExports();
    const { saveLocalMedia } = await import('./server/providers/local-media-save.ts');
    const outputs = [
      { buffer: await readFile(f1), mimeType: 'image/png' },
      { buffer: await readFile(f2), mimeType: 'image/png' },
    ];
    await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
  `;
  await execFileAsync(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', noListScript, first, dir, in1, in2],
    { env: childEnv() },
  );
  assert.deepEqual(await readFile(first), batch[0]);
  assert.deepEqual(await readFile(second), batch[1]);
});

test('POSIX lock directories and files are never world-writable and match destination collaboration scope', async t => {
  if (process.platform === 'win32') {
    t.skip('POSIX file permission bits are verified on Linux/macOS');
    return;
  }
  const privDir = await realpath(await mkdtemp(join(tmpdir(), 'media perm-priv-')));
  const groupDir = await realpath(await mkdtemp(join(tmpdir(), 'media perm-grp-')));
  const customTmp = await realpath(await mkdtemp(join(tmpdir(), 'media perm-tmp-')));
  t.after(() => rm(privDir, { recursive: true, force: true }));
  t.after(() => rm(groupDir, { recursive: true, force: true }));
  t.after(() => rm(customTmp, { recursive: true, force: true }));

  await chmod(privDir, 0o700);
  await chmod(groupDir, 0o770);

  for (const [dir, expectedDirMode, expectedFileMode] of [
    [privDir, 0o700, 0o600],
    [groupDir, 0o770, 0o660],
  ] as const) {
    const first = join(dir, 'shot.png');
    const second = join(dir, 'shot-2.png');
    await writeFile(first, makeValidPng(240));
    await writeFile(second, makeValidPng(240));
    const in1 = join(customTmp, 'in1');
    const in2 = join(customTmp, 'in2');
    await writeFile(in1, makeValidPng(241));
    await writeFile(in2, makeValidPng(242));

    const child = spawn(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', batchPausedOnSecondScript, first, second, 'image/png', in1, in2],
      { env: childEnv(customTmp), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
    );
    const exit = once(child, 'exit');
    t.after(() => stopChild(child, exit));
    const msg = await Promise.race([once(child, 'message').then(([m]) => m), exit.then(([c]) => `exit:${c}`)]);
    assert.equal(msg, 'paused');

    const dirInfo = await lstat(dir);
    const lockDirs = [
      join(dir, '.opentv-media.lock'),
      join(customTmp, `.opentv-media-${dirInfo.dev}-${dirInfo.ino}.lock`),
    ];
    for (const lockDir of lockDirs) {
      const ldMode = (await lstat(lockDir)).mode & 0o777;
      const dbMode = (await lstat(join(lockDir, 'holder.db'))).mode & 0o777;
      const owMode = (await lstat(join(lockDir, 'owner.json'))).mode & 0o777;
      assert.equal(ldMode & 0o007, 0, `lock dir ${lockDir} exposed world bits: 0o${ldMode.toString(8)}`);
      assert.equal(dbMode & 0o007, 0, `holder.db exposed world bits: 0o${dbMode.toString(8)}`);
      assert.equal(owMode & 0o007, 0, `owner.json exposed world bits: 0o${owMode.toString(8)}`);
      assert.equal(ldMode, expectedDirMode);
      assert.equal(dbMode, expectedFileMode);
      assert.equal(owMode, expectedFileMode);
    }

    child.send('resume');
    await exit;
  }
});
