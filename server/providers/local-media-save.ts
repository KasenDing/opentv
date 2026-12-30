import { constants, type BigIntStats, type Stats } from 'node:fs';
import { access, chmod, readlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, rm, rmdir, stat as statDirectory, unlink, writeFile } from '../projects/project-files.ts';
import { assertActiveLibrary } from '../projects/library-scope.ts';
import { renameWithRetry } from '../rename-with-retry.ts';
import { extractCrossProcessLockKeys, MEDIA_LOCK_TIMEOUT_MS, withCrossProcessMediaLocks, withMediaRollbackPriority } from './local-media-locks.ts';
import type { MediaGenerationResult } from './store.ts';

type Save = () => Promise<MediaGenerationResult>;
class RollbackError extends Error {}

// The caller holding the error can retry the same save. Do not put media or
// the cleanup callback on a serializable error or keep a global cache of outputs.
export class LocalMediaSaveError extends Error {
  readonly code?: string;
  readonly #save: Save;

  constructor(cause: unknown, save: Save) {
    super(cause instanceof RollbackError ? cause.message :
      'Could not save local media. Check the destination and retry saving.', { cause });
    this.code = ((cause instanceof RollbackError ? cause.cause : cause) as NodeJS.ErrnoException)?.code;
    this.#save = save;
  }

  retrySave() { return this.#save(); }
}

type FileStats = Stats | BigIntStats;

const writes = new Map<string, Promise<void>>();
async function existing(file: string): Promise<FileStats | undefined> {
  return lstat(file, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

function sameFileState(a: FileStats | undefined, b: FileStats | undefined, checkCtime = true): boolean {
  if (!a || !b) return a === b;
  if (
    BigInt(a.dev) !== BigInt(b.dev) || BigInt(a.ino) !== BigInt(b.ino) ||
    BigInt(a.uid) !== BigInt(b.uid) || BigInt(a.gid) !== BigInt(b.gid) ||
    BigInt(a.mode) !== BigInt(b.mode) || BigInt(a.size) !== BigInt(b.size)
  ) {
    return false;
  }
  if ('ctimeNs' in a && a.ctimeNs !== undefined && 'mtimeNs' in a && a.mtimeNs !== undefined &&
      'ctimeNs' in b && b.ctimeNs !== undefined && 'mtimeNs' in b && b.mtimeNs !== undefined) {
    return a.mtimeNs === b.mtimeNs && (!checkCtime || a.ctimeNs === b.ctimeNs);
  }
  return Number(a.mtimeMs) === Number(b.mtimeMs) && (!checkCtime || Number(a.ctimeMs) === Number(b.ctimeMs));
}

// A different writer may have replaced the target while we staged the batch.
function guards(file: string, expected?: FileStats, checkCtime = true) {
  return { assertLocked: assertActiveLibrary, beforeRename: async () => {
    const current = await existing(file);
    if (!sameFileState(current, expected, checkCtime)) {
      throw new Error('The file destination changed during the save.');
    }
  } };
}

type Destination = { savedPath: string; buffer: Buffer; target: string };

function filename(file: string) {
  const name = path.basename(file);
  if (!name || name === '.' || name === '..' || file.endsWith('/') || file.endsWith(path.sep)) {
    throw Object.assign(new Error('Expected a filename.'), { code: 'EINVAL' });
  }
  return name;
}

function dirKey(dir: string, info: FileStats) {
  return info.dev || info.ino ? `dir:${info.dev}:${info.ino}` : `dir-path:${dir}`;
}

function inodeKey(target: string, file: FileStats) {
  return file.dev || file.ino ? `inode:${file.dev}:${file.ino}` : `file-path:${target}`;
}

async function resolveTarget(savedPath: string, keys?: Set<string>) {
  // Let the filesystem traverse links before '..'. Normalizing first can select
  // an entirely different directory or silently drop a trailing separator.
  const links = new Set<string>();
  let current = savedPath;
  for (;;) {
    const dir = await realpath(path.dirname(current));
    const file = path.join(dir, filename(current));
    const stat = await existing(file);
    if (!stat?.isSymbolicLink()) {
      if (keys) {
        // Bind mounts can give one directory several distinct real paths.
        const directory = await statDirectory(dir);
        keys.add(dir);
        keys.add(dirKey(dir, directory));
        // Mounting a file directly also aliases it, even with a single link.
        if (stat?.isFile()) keys.add(inodeKey(file, stat));
      }
      return file;
    }
    if (links.has(file) || links.size >= 40) {
      throw Object.assign(new Error('Too many symbolic links in the destination.'), { code: 'ELOOP' });
    }
    links.add(file);
    // The link may be prepared before its target file exists.
    const link = await readlink(file);
    current = path.isAbsolute(link) ? link : dir + path.sep + link;
  }
}

type Undo = () => Promise<void>;

async function writeBytes(
  handle: FileHandle,
  data: Buffer,
  position: number,
  progress?: (written: number) => void,
  beforeChunkWrite?: (offset: number) => Promise<void>,
) {
  let offset = 0;
  while (offset < data.length) {
    if (offset > 0 && beforeChunkWrite) await beforeChunkWrite(offset);
    const { bytesWritten } = await handle.write(data, offset, data.length - offset, position + offset);
    if (!bytesWritten) throw new Error('The file write made no progress.');
    offset += bytesWritten;
    progress?.(offset);
  }
}

async function checkBytes(handle: FileHandle, data: Buffer, position = 0) {
  const chunk = Buffer.allocUnsafe(Math.min(data.length, 64 * 1024));
  for (let offset = 0; offset < data.length;) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, data.length - offset), position + offset);
    if (!bytesRead || !chunk.subarray(0, bytesRead).equals(data.subarray(offset, offset + bytesRead))) {
      throw new Error('The file was edited during the save.');
    }
    offset += bytesRead;
  }
}

// A backup can exceed the whole-file read limit. Reuse one buffer and keep
// offsets relative to the original file, including after short reads.
async function readBackup(source: FileHandle, start: number, end: number, visit: (bytes: Buffer, position: number) => Promise<void>) {
  if (start >= end) return;
  const chunk = Buffer.allocUnsafe(Math.min(end - start, 1024 * 1024));
  for (let position = start; position < end;) {
    const { bytesRead } = await source.read(chunk, 0, Math.min(chunk.length, end - position), position);
    if (!bytesRead) throw new Error('The file backup ended early.');
    await visit(chunk.subarray(0, bytesRead), position);
    position += bytesRead;
  }
}

const BACKUP_CHECK_CHUNK_BYTES = 64 * 1024;
const ROLLBACK_CHUNK_BYTES = 1024 * 1024;
const ROLLBACK_FD_RETRIES = 20;
const ROLLBACK_FD_RETRY_MS = 15;

async function verifyHandleSliceMatchesBackup(
  handle: FileHandle,
  source: FileHandle,
  start: number,
  end: number,
  targetChunk: Buffer,
  backupChunk: Buffer,
): Promise<boolean> {
  for (let position = start; position < end;) {
    const want = Math.min(targetChunk.length, end - position);
    const backupRead = await source.read(backupChunk, 0, want, position);
    if (!backupRead.bytesRead) throw new Error('The file backup ended early.');
    const targetRead = await handle.read(targetChunk, 0, backupRead.bytesRead, position);
    if (!targetRead.bytesRead || !targetChunk.subarray(0, targetRead.bytesRead).equals(backupChunk.subarray(0, targetRead.bytesRead))) {
      return false;
    }
    position += targetRead.bytesRead;
  }
  return true;
}

function isFdExhausted(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'EMFILE' || code === 'ENFILE';
}

async function openForRollback(target: string, flags: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await open(target, flags);
    } catch (error) {
      if (!isFdExhausted(error) || attempt >= ROLLBACK_FD_RETRIES) throw error;
      await delay(ROLLBACK_FD_RETRY_MS);
    }
  }
}

async function readBackupSlice(backup: string, expectedSize: number, start: number, end: number) {
  const source = await openForRollback(backup, 'r');
  try {
    if ((await source.stat()).size !== expectedSize) throw new Error('The file backup changed size.');
    const length = end - start;
    const buffer = Buffer.allocUnsafe(length);
    for (let offset = 0; offset < length;) {
      const { bytesRead } = await source.read(buffer, offset, length - offset, start + offset);
      if (!bytesRead) throw new Error('The file backup ended early.');
      offset += bytesRead;
    }
    return buffer;
  } finally {
    await source.close();
  }
}

// Keep the original inode and ACL. A delayed write error can first surface
// on close, so both publication and rollback must await it before succeeding.
async function withExisting(
  target: string,
  expected: FileStats,
  write: (handle: FileHandle, backupSource?: FileHandle) => Promise<void>,
  openTarget: (file: string, flags: string) => Promise<FileHandle> = open,
  checkLibrary: () => Promise<boolean> | void = assertActiveLibrary,
  savedPath?: string,
  withReserveBackup?: (verify: (backupSource: FileHandle, reopened: boolean) => Promise<void>) => Promise<void>,
) {
  const useBigInt = 'ctimeNs' in expected && expected.ctimeNs !== undefined;
  const handle = await openTarget(target, 'r+');
  try {
    const verifyDestination = async () => {
      const opened = useBigInt ? await handle.stat({ bigint: true }) : await handle.stat();
      if (!sameFileState(opened, expected)) {
        throw new Error('The file destination changed.');
      }
      if (savedPath && await resolveTarget(savedPath) !== target) {
        throw new Error('The file destination changed.');
      }
      await guards(target, expected).beforeRename();
    };
    await verifyDestination();
    const checked = checkLibrary();
    if (checked && await checked) {
      await verifyDestination();
      if (withReserveBackup) {
        await withReserveBackup(async (backupSource, reopened) => {
          if (reopened) await verifyDestination();
          await write(handle, backupSource);
        });
      } else {
        await write(handle);
      }
      return;
    }
    await write(handle);
  } finally {
    await handle.close();
  }
}

// Stream backup verification and restoration with at most one open descriptor at
// a time so rollback still completes when the process is down to a single FD.
async function restoreExistingSingleFd(
  file: Destination,
  previous: FileStats,
  backup: string,
  written: number,
  truncated: boolean,
  expected: FileStats,
  size: number,
  preWriteMismatch = false,
  preserveAppend = false,
) {
  const previousSize = Number(previous.size);
  const useBigInt = 'ctimeNs' in previous && previous.ctimeNs !== undefined;
  const statHandle = (handle: FileHandle): Promise<FileStats> =>
    useBigInt ? handle.stat({ bigint: true }) : handle.stat();
  const shouldTruncate = !preWriteMismatch && !preserveAppend && (truncated || written > previousSize);
  const expectedRestoredSize = preserveAppend ? size : previousSize;
  const checkBackup = await openForRollback(backup, 'r');
  try {
    if (Number((await checkBackup.stat()).size) !== previousSize) throw new Error('The file backup changed size.');
  } finally {
    await checkBackup.close();
  }
  await withExisting(file.target, expected, handle => checkBytes(handle, file.buffer.subarray(0, written)), openForRollback);
  if (!truncated && !preWriteMismatch) {
    for (let pos = written; pos < previousSize; pos += ROLLBACK_CHUNK_BYTES) {
      const bytes = await readBackupSlice(backup, previousSize, pos, Math.min(pos + ROLLBACK_CHUNK_BYTES, previousSize));
      await withExisting(file.target, expected, handle => checkBytes(handle, bytes, pos), openForRollback);
    }
  }
  const restore = preWriteMismatch ? written : (truncated ? previousSize : Math.min(previousSize, written));
  let current = expected;
  for (let pos = 0; pos < restore; pos += ROLLBACK_CHUNK_BYTES) {
    const bytes = await readBackupSlice(backup, previousSize, pos, Math.min(pos + ROLLBACK_CHUNK_BYTES, restore));
    await withExisting(file.target, current, async handle => {
      const end = Math.min(pos + bytes.length, written);
      if (pos < end) await checkBytes(handle, file.buffer.subarray(pos, end), pos);
      await guards(file.target, current).beforeRename();
      assertActiveLibrary();
      await writeBytes(handle, bytes, pos, undefined, async offset => {
        if (Number((await statHandle(handle)).size) !== Math.max(size, pos + offset)) {
          throw new Error('The file changed during rollback.');
        }
      });
      current = await statHandle(handle);
      if (Number(current.size) !== Math.max(size, pos + bytes.length)) throw new Error('The file changed during rollback.');
    }, openForRollback);
  }
  let restored = current;
  await withExisting(file.target, current, async handle => {
    if (previousSize < written) {
      await checkBytes(handle, file.buffer.subarray(previousSize, written), previousSize);
    }
    await guards(file.target, current).beforeRename();
    assertActiveLibrary();
    if (shouldTruncate) await handle.truncate(previousSize);
    restored = await statHandle(handle);
    if (Number(restored.size) !== expectedRestoredSize) throw new Error('The restored file changed size.');
    await guards(file.target, restored).beforeRename();
  }, openForRollback);
  const verifyEnd = preWriteMismatch ? written : previousSize;
  for (let pos = 0; pos < verifyEnd; pos += ROLLBACK_CHUNK_BYTES) {
    const bytes = await readBackupSlice(backup, previousSize, pos, Math.min(pos + ROLLBACK_CHUNK_BYTES, verifyEnd));
    await withExisting(file.target, restored, async handle => {
      await checkBytes(handle, bytes, pos);
      await guards(file.target, restored).beforeRename();
    }, openForRollback);
  }
}

async function updateExisting(
  file: Destination,
  previous: FileStats,
  backup: string,
  undo: Undo[],
  checkLibrary: () => Promise<boolean> | void = assertActiveLibrary,
  withReserveBackup?: (verify: (backupSource: FileHandle, reopened: boolean) => Promise<void>) => Promise<void>,
) {
  const previousSize = Number(previous.size);
  const useBigInt = 'ctimeNs' in previous && previous.ctimeNs !== undefined;
  const statHandle = (handle: FileHandle): Promise<FileStats> =>
    useBigInt ? handle.stat({ bigint: true }) : handle.stat();
  let written = 0;
  let truncated = false;
  let preWriteMismatch = false;
  let after: FileStats | undefined;
  undo.push(async () => {
    if (!written && !truncated) return;
    if (!after) throw new Error('Cannot verify the partially written file.');
    // Preserve external appends that landed before truncation while we only
    // touched bytes within [0, previousSize).
    const expectedSize = truncated ? written : Math.max(previousSize, written);
    const afterSize = Number(after.size);
    const concurrentAppend = !truncated && written <= previousSize && afterSize > previousSize;
    if (!concurrentAppend && afterSize !== expectedSize) {
      throw new Error('The file was edited during the save.');
    }
    const size = concurrentAppend ? afterSize : expectedSize;
    const expectedRestoredSize = concurrentAppend ? afterSize : previousSize;
    const shouldTruncate = !preWriteMismatch && !concurrentAppend && (truncated || written > previousSize);
    const expected = after;
    let source: FileHandle | undefined;
    let entered = false;
    try {
      source = await openForRollback(backup, 'r');
      if (Number((await source.stat()).size) !== previousSize) throw new Error('The file backup changed size.');
      const backupSource = source;
      await withExisting(file.target, expected, async handle => {
        entered = true;
        await checkBytes(handle, file.buffer.subarray(0, written));
        if (!truncated && !preWriteMismatch) {
          await readBackup(backupSource, written, previousSize, (bytes, position) => checkBytes(handle, bytes, position));
        }
        // Before truncation, the verified tail is already in place. When a
        // pre-write chunk check caught an edit at `written`, only restore our
        // own bytes in [0, written) so the external edit survives untouched.
        const restore = preWriteMismatch ? written : (truncated ? previousSize : Math.min(previousSize, written));
        let current = expected;
        await readBackup(backupSource, 0, restore, async (bytes, position) => {
          // A slow backup read gives other writers time to edit the next range,
          // even without changing size or mtime. Only overwrite our own bytes.
          const end = Math.min(position + bytes.length, written);
          if (position < end) await checkBytes(handle, file.buffer.subarray(position, end), position);
          await guards(file.target, current).beforeRename();
          assertActiveLibrary();
          await writeBytes(handle, bytes, position, undefined, async offset => {
            if (Number((await statHandle(handle)).size) !== Math.max(size, position + offset)) {
              throw new Error('The file changed during rollback.');
            }
          });
          current = await statHandle(handle);
          if (Number(current.size) !== Math.max(size, position + bytes.length)) throw new Error('The file changed during rollback.');
        });
        if (previousSize < written) {
          await checkBytes(handle, file.buffer.subarray(previousSize, written), previousSize);
        }
        await guards(file.target, current).beforeRename();
        assertActiveLibrary();
        if (shouldTruncate) await handle.truncate(previousSize);
        // An earlier chunk may have changed while a later one was being restored.
        // Keep the backup unless the complete restored range still matches it.
        const restored = await statHandle(handle);
        if (Number(restored.size) !== expectedRestoredSize) throw new Error('The restored file changed size.');
        await readBackup(backupSource, 0, preWriteMismatch ? written : previousSize, (bytes, position) => checkBytes(handle, bytes, position));
        await guards(file.target, restored).beforeRename();
      });
    } catch (error) {
      if (!entered && (isFdExhausted(error) || (error as { code?: string })?.code === 'library_stale')) {
        if (source) {
          const toClose = source;
          source = undefined;
          try {
            await toClose.close();
          } catch {
            console.warn('Could not close the media backup descriptor before single-descriptor rollback.');
          }
        }
        // Re-verify whether library_stale was only caused by EMFILE while holding source + target.
        if (!isFdExhausted(error)) assertActiveLibrary();
        await restoreExistingSingleFd(file, previous, backup, written, truncated, expected, size, preWriteMismatch, concurrentAppend);
        return;
      }
      throw error;
    } finally {
      if (source) await source.close();
    }
  });
  await withExisting(file.target, previous, async (handle, backupSource) => {
    try {
      let targetChunk: Buffer | undefined;
      let backupChunk: Buffer | undefined;
      if (backupSource) {
        if (Number((await backupSource.stat({ bigint: true })).size) !== previousSize) {
          throw new Error('The file backup changed size.');
        }
        const chunkLen = Math.min(Math.max(previousSize, file.buffer.length, 1), ROLLBACK_CHUNK_BYTES);
        targetChunk = Buffer.allocUnsafe(chunkLen);
        backupChunk = Buffer.allocUnsafe(chunkLen);
        if ((await backupSource.read(backupChunk, 0, 1, previousSize)).bytesRead) {
          throw new Error('The file backup changed size.');
        }
        if (Number((await statHandle(handle)).size) !== previousSize) {
          throw new Error('The file was edited during the save.');
        }
        const overlap = Math.min(file.buffer.length, previousSize);
        if (file.buffer.length < previousSize) {
          if (!await verifyHandleSliceMatchesBackup(handle, backupSource, file.buffer.length, previousSize, targetChunk, backupChunk)) {
            throw new Error('The file was edited during the save.');
          }
        }
        // Keep the first chunk at 64 KiB for fine-grained detection right after
        // reserve reopen, then step up to 1 MiB to minimize the write window.
        for (let pos = 0; pos < overlap;) {
          const step = pos === 0 ? BACKUP_CHECK_CHUNK_BYTES : ROLLBACK_CHUNK_BYTES;
          const end = Math.min(pos + step, overlap);
          if (!await verifyHandleSliceMatchesBackup(handle, backupSource, pos, end, targetChunk, backupChunk)) {
            if (pos > 0) preWriteMismatch = true;
            throw new Error('The file was edited during the save.');
          }
          if (Number((await statHandle(handle)).size) !== previousSize) {
            throw new Error('The file was edited during the save.');
          }
          await writeBytes(handle, file.buffer.subarray(pos, end), pos, count => { written = pos + count; }, async () => {
            if (Number((await statHandle(handle)).size) !== previousSize) {
              throw new Error('The file was edited during the save.');
            }
          });
          pos = end;
        }
        if (file.buffer.length > previousSize) {
          if (Number((await statHandle(handle)).size) !== previousSize) {
            throw new Error('The file was edited during the save.');
          }
          await writeBytes(handle, file.buffer.subarray(previousSize), previousSize, count => { written = previousSize + count; }, async offset => {
            if (Number((await statHandle(handle)).size) !== previousSize + offset) {
              throw new Error('The file was edited during the save.');
            }
          });
        }
      } else {
        await writeBytes(handle, file.buffer, 0, count => { written = count; }, async offset => {
          if (Number((await statHandle(handle)).size) !== Math.max(previousSize, offset)) {
            throw new Error('The file was edited during the save.');
          }
        });
      }
      // Leave the old tail in place until every new byte has been written, and
      // revalidate both the discarded range and expected size before truncating.
      if (file.buffer.length < previousSize) {
        if (backupSource && targetChunk && backupChunk) {
          if (!await verifyHandleSliceMatchesBackup(handle, backupSource, file.buffer.length, previousSize, targetChunk, backupChunk)) {
            if (written > 0) preWriteMismatch = true;
            throw new Error('The file was edited during the save.');
          }
        }
        if (Number((await statHandle(handle)).size) !== Math.max(previousSize, written)) {
          throw new Error('The file was edited during the save.');
        }
        await handle.truncate(file.buffer.length);
        truncated = true;
      } else if (Number((await statHandle(handle)).size) !== file.buffer.length) {
        throw new Error('The file was edited during the save.');
      }
    } finally {
      after = await statHandle(handle);
    }
    await guards(file.target, after).beforeRename();
  }, open, checkLibrary, file.savedPath, withReserveBackup);
}

function undoNewFile(file: Destination, next: string, staged: FileStats) {
  // rename(next, target) updates ctime on NTFS (and POSIX allows it), so skip
  // ctime against pre-rename metadata; verifySource rechecks all bytes.
  const check = guards(file.target, staged, false);
  return renameWithRetry(file.target, next, {
    ...check,
    // Recheck the bytes on every retry. An editor can preserve size and mtime.
    async verifySource() {
      await check.beforeRename();
      const handle = await openForRollback(file.target, 'r');
      try {
        await checkBytes(handle, file.buffer);
      } finally {
        await handle.close();
      }
    },
  });
}

async function publish(outputs: Destination[], reserved: ReadonlySet<string>) {
  const stages = new Map<string, string>();
  const stagedFiles: string[] = [];
  const identities = new Set<string>();
  const files = [];
  let firstBackup: string | undefined;
  let reserve: FileHandle | undefined;
  let reservePath: string | undefined;
  let keepBackups = false;
  const closeReserve = async () => {
    const handle = reserve;
    const extra = reservePath;
    reserve = undefined;
    reservePath = undefined;
    try {
      if (handle) await handle.close();
    } finally {
      if (extra) {
        await unlink(extra).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.warn('Could not remove the temporary media reserve file.');
          }
        });
      }
    }
  };
  try {
    for (const [i, output] of outputs.entries()) {
      const { target } = output;
      const dir = path.dirname(target);
      const previous = await existing(target);
      let stage = stages.get(dir);
      if (!stage) {
        try {
          stage = await mkdtemp(path.join(dir, '.opentv-media-'));
          stages.set(dir, stage);
        } catch (error) {
          // A collaborator may write an existing file but not add siblings.
          // Only backups may cross volumes. New files still need a local rename.
          if (!previous?.isFile() || !['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          stage = stages.get('') ?? await mkdtemp(path.join(tmpdir(), '.opentv-media-'));
          stages.set('', stage);
        }
      }
      if (previous) {
        if (!previous.isFile()) {
          throw Object.assign(new Error('Expected a file destination.'), { code: previous.isDirectory() ? 'EISDIR' : 'EINVAL' });
        }
        const identity = inodeKey(target, previous);
        if (!reserved.has(identity)) throw new Error('The file destination changed during the save.');
        if (identities.has(identity)) throw new Error('Multiple outputs resolve to the same file.');
        identities.add(identity);
        await access(target, constants.R_OK | constants.W_OK);
        const backup = path.join(stage, i + '.old');
        await copyFile(target, backup, constants.COPYFILE_FICLONE);
        stagedFiles.push(backup);
        firstBackup ??= backup;
        // The copy belongs to the writer, who may only have group access to the source.
        if (process.platform !== 'win32') {
          assertActiveLibrary();
          await chmod(backup, 0o600);
        }
        await access(backup, constants.R_OK);
        files.push({ ...output, previous, backup });
      } else {
        const next = path.join(stage, String(i));
        await writeFile(next, output.buffer, { flag: 'wx' });
        stagedFiles.push(next);
        files.push({ ...output, previous, next, staged: await lstat(next, { bigint: true }) });
      }
    }

    const acquireReserve = async () => {
      if (reserve) return;
      if (firstBackup) {
        reserve = await open(firstBackup, 'r');
      } else if (files.length > 1) {
        const stageDir = stages.values().next().value;
        if (stageDir) {
          reservePath = path.join(stageDir, '.reserve');
          reserve = await open(reservePath, 'wx');
        }
      }
    };

    const checkActiveLibrary = (): Promise<boolean> | void => {
      try {
        assertActiveLibrary();
      } catch (error) {
        // Under a tight descriptor budget, holding the rollback reserve alongside
        // an open destination handle can starve projects-location.json reads.
        // Release the reserve to run the real library check, then reacquire it
        // before mutating the destination.
        if (!reserve || (error as { code?: string })?.code !== 'library_stale') throw error;
        return (async () => {
          try {
            await closeReserve();
          } catch {
            console.warn('Could not close the temporary media reserve descriptor.');
          }
          assertActiveLibrary();
          await acquireReserve();
          return true;
        })();
      }
    };

    // Hold one descriptor before mutating any destination so rollback still has
    // a guaranteed descriptor slot if the process hits EMFILE mid-batch.
    await acquireReserve();

    const undo: Undo[] = [];
    try {
      for (const file of files) {
        const check = guards(file.target, file.previous);
        const beforeRename = async () => {
          if (await resolveTarget(file.savedPath) !== file.target) throw new Error('The file destination changed.');
          await check.beforeRename();
        };
        if (file.previous) {
          await beforeRename();
          const withReserveBackup = async (verify: (backupSource: FileHandle, reopened: boolean) => Promise<void>) => {
            if (file.backup === firstBackup && reserve) {
              await verify(reserve, false);
              return;
            }
            const hadReserve = Boolean(reserve);
            if (hadReserve) {
              try {
                await closeReserve();
              } catch {
                console.warn('Could not close the temporary media reserve descriptor.');
              }
            }
            const source = await open(file.backup, 'r');
            try {
              await verify(source, hadReserve);
            } finally {
              await source.close();
            }
            if (hadReserve) await acquireReserve();
          };
          await updateExisting(file, file.previous, file.backup, undo, checkActiveLibrary, withReserveBackup);
        } else {
          await renameWithRetry(file.next, file.target, { ...check, assertLocked: checkActiveLibrary, beforeRename });
          undo.push(() => undoNewFile(file, file.next, file.staged));
        }
      }
    } catch (error) {
      await withMediaRollbackPriority(async () => {
        try {
          await closeReserve();
        } catch {
          console.warn('Could not close the temporary media reserve descriptor.');
        }
        for (const restore of undo.reverse()) {
          try {
            await restore();
          } catch {
            // Never delete the remaining originals when a restore itself fails.
            keepBackups = true;
          }
        }
      });
      if (keepBackups) throw new RollbackError('Media rollback failed. The destination may be incomplete. Check .opentv-media- folders in the output or system temporary directory for backups.', { cause: error });
      throw error;
    }
  } finally {
    await closeReserve().catch(() => {
      console.warn('Could not close the temporary media reserve descriptor.');
    });
    if (!keepBackups) {
      for (const stagedFile of stagedFiles) {
        await unlink(stagedFile).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.warn('Could not remove a temporary media save file.');
          }
        });
      }
      for (const stage of stages.values()) {
        await rmdir(stage).catch(async error => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          await rm(stage, { recursive: true, force: true }).catch(() => {
            console.warn('Could not remove the temporary media save directory.');
          });
        });
      }
    }
  }
}

export async function saveLocalMedia(result: MediaGenerationResult, target?: string, cleanup?: () => Promise<void>) {
  if (!target || !result.outputs.length) return result;
  if (result.leftOutMovie) {
    // The movie may stand for a failed picture. The numbered files would then shift over saved ones.
    throw Object.assign(new Error('Local generation completed without usable output'), { code: 'LOCAL_OUTPUT_INVALID' });
  }
  const ext = path.extname(target);
  const stem = ext ? target.slice(0, -ext.length) : target;
  const outputs = result.outputs.map((output, i) => ({
    ...output, savedPath: i === 0 ? target : `${stem}-${i + 1}${ext}`,
  }));
  async function write() {
    const first = outputs[0].savedPath;
    filename(first);
    await mkdir(path.dirname(first), { recursive: true });
    async function resolveBatch() {
      const keys = new Set<string>();
      const destinations = await Promise.all(outputs.map(async ({ buffer, savedPath }) =>
        ({ buffer, savedPath, target: await resolveTarget(savedPath, keys) })));
      if (new Set(destinations.map(file => file.target)).size !== destinations.length) {
        throw new Error('Multiple outputs resolve to the same file.');
      }
      return { keys, destinations };
    }

    const initial = await resolveBatch();
    const deadline = performance.now() + MEDIA_LOCK_TIMEOUT_MS;
    let nextKeys = initial.keys;
    for (let attempt = 1; ; attempt++) {
      const keys = nextKeys;
      // Join every queue together. Never wait for a new key while holding
      // the old set: another batch may already be waiting for us.
      const previous = Array.from(keys, key => writes.get(key));
      const gate = Promise.withResolvers<void>();
      for (const key of keys) writes.set(key, gate.promise);
      try {
        await Promise.all(previous);
        const published = await withCrossProcessMediaLocks(extractCrossProcessLockKeys(keys), deadline, async () => {
          const refreshed = await resolveBatch();
          if (initial.destinations.some((file, i) => file.target !== refreshed.destinations[i].target)) {
            throw new Error('The file destination changed during the save.');
          }
          nextKeys = refreshed.keys;
          if (keys.size === nextKeys.size && [...keys].every(key => nextKeys.has(key))) {
            await publish(initial.destinations, keys);
            return true;
          }
          return false;
        });
        if (published) break;
        if (attempt >= 8) throw Object.assign(new Error('Media destinations kept changing.'), { code: 'EAGAIN' });
      } finally {
        gate.resolve();
        for (const key of keys) if (writes.get(key) === gate.promise) writes.delete(key);
      }
    }
    await cleanup?.();
    return { ...result, outputs };
  }

  let pending: Promise<MediaGenerationResult> | undefined;
  const save: Save = () => pending ??= write().catch(error => {
    pending = undefined;
    throw new LocalMediaSaveError(error, save);
  });
  return save();
}
