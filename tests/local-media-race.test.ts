import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs, { link, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { LocalMediaSaveError, saveLocalMedia } from '../server/providers/local-media-save.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';

function batch(id: number) {
  const outputs = [id, id + 1].map(n => ({ buffer: makeValidPng(n), mimeType: 'image/png' }));
  return { modelId: 'local', providerId: 'local', outputs };
}

// Hold the directory until every output has taken its initial snapshot.
async function queuedSave(t: TestContext, dir: string, save: () => Promise<unknown>, change: () => Promise<void>, count = 2) {
  const blocker = join(dir, 'block.png');
  const stat = fs.stat;
  let queued: Promise<unknown> | undefined;
  const stage = t.mock.method(fs, 'mkdtemp', async (prefix: string) => {
    const ready = Promise.withResolvers<void>();
    let snapshots = 0;
    const observe = t.mock.method(fs, 'stat', async (path: string) => {
      const info = await stat(path);
      if (path === dir && ++snapshots === count) setImmediate(ready.resolve);
      return info;
    });
    syncBuiltinESMExports();
    try {
      queued = save();
      await ready.promise;
    } finally {
      observe.mock.restore();
      stage.mock.restore();
      syncBuiltinESMExports();
    }
    await change();
    return mkdtemp(prefix);
  });
  syncBuiltinESMExports();
  await saveLocalMedia(batch(5), blocker);
  assert.ok(queued);
  await queued;
}

for (const [kind, scenario] of [
  ['hard links across directories', 'publication'],
  ['hard links across directories', 'rollback'],
  ['queued replacements', 'publication'],
  ['queued replacements', 'rollback'],
  ['file mounts', 'rollback'],
  ['directory aliases', 'publication'],
  ['directory aliases', 'new files'],
  ['directory aliases', 'rollback'],
]) {
  test(`same-process ${kind} serialize ${scenario}`, async t => {
    const queued = kind === 'queued replacements';
    const rollback = scenario === 'rollback';
    const fresh = scenario === 'new files';
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'media race-')));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const alias = join(dir, 'alias');
    const first = join(dir, 'take.png'), second = join(dir, 'take-2.png');
    const other = join(alias, 'take.png');
    const original = makeValidPng(0);
    if (!fresh) await writeFile(first, original);
    if (!fresh && !rollback) await writeFile(second, original);
    if (kind === 'directory aliases') {
      // Simulate a bind mount: distinct real paths, same directory device and inode.
      await fs.symlink(dir, alias, 'junction');
      const resolve = fs.realpath;
      const mock = t.mock.method(fs, 'realpath', (path: string) => path === alias ? Promise.resolve(alias) : resolve(path));
      syncBuiltinESMExports();
      t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    } else {
      await fs.mkdir(alias);
      if (queued) {
        await writeFile(other, original);
        if (!rollback) await writeFile(join(alias, 'take-2.png'), original);
      } else {
        await link(first, other);
        if (!rollback) await link(second, join(alias, 'take-2.png'));
      }
      if (kind === 'file mounts') {
        // A bind mount of a single file shares its inode without increasing nlink.
        const lstat = fs.lstat;
        const mock = t.mock.method(fs, 'lstat', async (path: string) => {
          const info = await lstat(path);
          if (path === first || path === other) info.nlink = 1;
          return info;
        });
        syncBuiltinESMExports();
        t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
      }
    }

    const a = batch(1), b = batch(3);
    let competitor: Promise<unknown> | undefined;
    // Start B after A's last guard, just before publishing PNG 2 or restoring PNG 1.
    // A serialized B needs A to resume before it can finish.
    async function compete() {
      competitor = saveLocalMedia(b, other);
      await Promise.race([competitor, delay(100, undefined, { ref: false })]);
    }
    if (rollback || fresh) {
      const move = rename;
      const mock = t.mock.method(fs, 'rename', async (from: string, to: string) => {
        if (to === second) {
          if (rollback) throw Object.assign(new Error('publish failed'), { code: 'EIO' });
          await compete();
        }
        await move(from, to);
      });
      t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    }
    if (!fresh) {
      const sample = await fs.open(first);
      const proto = Object.getPrototypeOf(sample);
      await sample.close();
      const { write } = proto;
      t.mock.method(proto, 'write', async function(this: FileHandle, data: Buffer, ...args: number[]) {
        if (!competitor && (rollback ? data.equals(original) : data === a.outputs[1].buffer)) await compete();
        return write.call(this, data, ...args);
      });
    }

    for (let i = 0; i < (rollback || queued || kind === 'directory aliases' ? 1 : 10); i++) {
      competitor = undefined;
      const start = () => saveLocalMedia(a, first);
      const save = queued ? queuedSave(t, dir, start, async () => {
        for (const file of rollback ? [first] : [first, second]) {
          await rm(file);
          await link(join(alias, basename(file)), file);
        }
      }) : start();
      if (rollback) await assert.rejects(save, { code: 'EIO' });
      else await save;
      assert.ok(competitor);
      await competitor;
      assert.deepEqual(await readFile(first), b.outputs[0].buffer);
      assert.deepEqual(await readFile(join(alias, 'take-2.png')), b.outputs[1].buffer);
    }
  });
}

for (const kind of ['existing PNG', 'parent directory', 'second PNG']) {
  test(`queued save rejects a redirected symlink for the ${kind}`, async t => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'media redirect-')));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const other = join(dir, 'other');
    await fs.mkdir(other);
    const parent = kind === 'parent directory';
    const second = kind === 'second PNG';
    const linkPath = join(dir, parent ? 'alias' : second ? 'take-2.png' : 'take.png');
    const target = join(parent ? linkPath : dir, 'take.png');
    const original = join(dir, parent ? 'take.png' : 'original.png');
    const redirected = join(other, parent ? 'take.png' : 'other.png');
    await writeFile(original, makeValidPng(1));
    await writeFile(redirected, makeValidPng(2));
    if (second) await writeFile(target, makeValidPng(3));
    const type = parent ? 'junction' : 'file';
    await fs.symlink(parent ? dir : original, linkPath, type);
    const result = batch(4);
    if (!second) result.outputs.pop();
    let cleaned = false;
    const start = () => saveLocalMedia(result, target, async () => { cleaned = true; });
    const save = queuedSave(t, dir, start, async () => {
      await fs.unlink(linkPath);
      await fs.symlink(parent ? other : redirected, linkPath, type);
    }, result.outputs.length);
    let failure: LocalMediaSaveError | undefined;
    await assert.rejects(save, error => {
      if (!(error instanceof LocalMediaSaveError)) return false;
      failure = error;
      return true;
    });
    assert.equal(cleaned, false);
    assert.deepEqual(await readFile(original), makeValidPng(1));
    assert.deepEqual(await readFile(redirected), makeValidPng(2));
    if (second) assert.deepEqual(await readFile(target), makeValidPng(3));
    assert.ok(failure);
    await failure.retrySave();
    assert.equal(cleaned, true);
    assert.deepEqual(await readFile(redirected), result.outputs.at(-1)!.buffer);
  });
}

const crossProcessCompetitor = `
  import { readFile } from 'node:fs/promises';
  import { saveLocalMedia } from './server/providers/local-media-save.ts';
  const [target, mimeType, ...files] = process.argv.slice(1);
  const outputs = await Promise.all(files.map(async file => ({ buffer: await readFile(file), mimeType })));
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
`;

for (const ext of ['png', 'mp4']) {
  const mimeType = ext === 'png' ? 'image/png' : 'video/mp4';
  const media = (id: number) => ext === 'png' ? makeValidPng(id) :
    Buffer.concat([VALID_MP4_BUFFER, Buffer.from('0000000966726565', 'hex'), Buffer.of(id)]);
  for (const existing of [false, true]) {
    const races = ['publication', 'numbered path failure', 'rollback'];
    if (existing) races.push('hard-linked publication');
    for (const race of races) {
      test(`concurrent ${ext} saves to ${existing ? 'existing' : 'new'} files during ${race}`, async t => {
        const fail = race === 'numbered path failure' || race === 'rollback';
        const dir = await realpath(await mkdtemp(join(tmpdir(), 'media race-')));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const first = join(dir, 'take.' + ext), second = join(dir, 'take-2.' + ext);
        const target = fail ? second : first;
        const last = fail ? join(dir, 'take-2-2.' + ext) : second;
        const inputs = [join(dir, 'a'), join(dir, 'b')];
        const other = [media(3), media(4)];
        await Promise.all(inputs.map((file, i) => writeFile(file, other[i])));
        if (existing) {
          await writeFile(first, media(5));
          await writeFile(second, media(6));
        }
        let competingTarget = first;
        if (race === 'hard-linked publication') {
          const alias = await mkdtemp(join(tmpdir(), 'linked media-'));
          t.after(() => rm(alias, { recursive: true, force: true }));
          competingTarget = join(alias, 'take.' + ext);
          await fs.link(first, competingTarget);
          await fs.link(second, join(alias, 'take-2.' + ext));
        }

        // Pause after the final guard on the shared path. Give the other process
        // time to finish, but let a serialized writer wait for us to release.
        let child: Promise<unknown> | undefined;
        async function compete() {
          child = promisify(execFile)(process.execPath, ['--experimental-strip-types', '--input-type=module',
            '-e', crossProcessCompetitor, competingTarget, mimeType, ...inputs]);
          await Promise.race([child, delay(750, undefined, { ref: false })]);
        }
        const outputs = [media(1), media(2)].map(buffer => ({ buffer, mimeType }));
        if (existing) {
          const sample = await fs.open(second);
          const proto = Object.getPrototypeOf(sample);
          await sample.close();
          const { write } = proto;
          t.mock.method(proto, 'write', async function(this: FileHandle, data: Buffer, ...args: number[]) {
            const shared = race === 'rollback' ? data.equals(media(6)) : data === outputs[fail ? 0 : 1].buffer;
            if (shared && !child) await compete();
            return write.call(this, data, ...args);
          });
        }
        t.mock.method(fs, 'rename', async (from: string, to: string) => {
          if ((race === 'rollback' ? from : to) === second && !child) await compete();
          if (fail && to === last) throw Object.assign(new Error('publish failed'), { code: 'EIO' });
          await rename(from, to);
        });
        const save = saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
        if (fail) await assert.rejects(save, { code: 'EIO' });
        else await save;
        assert.ok(child);
        await child;
        assert.deepEqual((await readdir(dir)).sort(), ['a', 'b', 'take-2.' + ext, 'take.' + ext]);
        const actual = await Promise.all([readFile(first), readFile(second)]);
        const expected = !fail && actual[0].equals(outputs[0].buffer) ? outputs.map(o => o.buffer) : other;
        assert.ok(actual.every((bytes, i) => bytes.equals(expected[i])), 'completed batch was mixed or overwritten by rollback');
      });
    }
  }
}
