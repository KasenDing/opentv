import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { saveLocalMedia } from '../server/providers/local-media-save.ts';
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

test('unrelated file or directory named .opentv-media.lock is preserved and does not block saves', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media unrelated-file-')));
  const dir2 = await realpath(await mkdtemp(join(tmpdir(), 'media unrelated-dir-')));
  const dir3 = await realpath(await mkdtemp(join(tmpdir(), 'media unrelated-empty-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => rm(dir2, { recursive: true, force: true }));
  t.after(() => rm(dir3, { recursive: true, force: true }));

  const lockFile = join(dir, '.opentv-media.lock');
  await writeFile(lockFile, 'unrelated user notes');

  const png = makeValidPng(7);
  const t0 = performance.now();
  await saveLocalMedia(
    { modelId: 'local', providerId: 'local', outputs: [{ buffer: png, mimeType: 'image/png' }] },
    join(dir, 'frame.png'),
  );
  assert.ok(performance.now() - t0 < 5_000, 'save delayed by unrelated .opentv-media.lock file');
  assert.equal(await readFile(lockFile, 'utf8'), 'unrelated user notes');
  assert.deepEqual(await readFile(join(dir, 'frame.png')), png);
  assert.deepEqual((await readdir(dir)).sort(), ['.opentv-media.lock', 'frame.png']);

  const unrelatedDir = join(dir2, '.opentv-media.lock');
  await mkdir(unrelatedDir);
  await writeFile(join(unrelatedDir, 'keep.txt'), 'do not delete');

  const t1 = performance.now();
  await saveLocalMedia(
    { modelId: 'local', providerId: 'local', outputs: [{ buffer: png, mimeType: 'image/png' }] },
    join(dir2, 'frame.png'),
  );
  assert.ok(performance.now() - t1 < 5_000, 'save delayed by unrelated .opentv-media.lock directory');
  assert.equal(await readFile(join(unrelatedDir, 'keep.txt'), 'utf8'), 'do not delete');
  assert.deepEqual(await readFile(join(dir2, 'frame.png')), png);
  assert.deepEqual((await readdir(dir2)).sort(), ['.opentv-media.lock', 'frame.png']);

  const emptyDir = join(dir3, '.opentv-media.lock');
  await mkdir(emptyDir);

  const t2 = performance.now();
  await saveLocalMedia(
    { modelId: 'local', providerId: 'local', outputs: [{ buffer: png, mimeType: 'image/png' }] },
    join(dir3, 'frame.png'),
  );
  assert.ok(performance.now() - t2 < 5_000, 'save delayed by empty unrelated .opentv-media.lock directory');
  assert.deepEqual(await readdir(emptyDir), []);
  assert.deepEqual(await readFile(join(dir3, 'frame.png')), png);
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
