import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, lstat, mkdir, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { assertActiveLibrary } from '../projects/library-scope.ts';

export const MEDIA_LOCK_TIMEOUT_MS = 15_000;
const LOCK_POLL_MS = 25;
const MAX_LOCK_SLOTS = 16;

// Capture host platform once so tests that mock process.platform (e.g. win32
// on POSIX) still use the real host OS's kernel lock primitive.
const HOST_PLATFORM = process.platform;
const HOST_SEP = path.sep;

type ReleaseLock = () => Promise<void>;
type LockBackend = 'ipc' | 'sqlite';

export type CrossProcessLockOptions = {
  backend?: LockBackend;
  lockDir?: string;
};

const MAX_CONCURRENT_LOCK_BATCHES = 2;

let sqliteModulePromise: Promise<typeof import('node:sqlite')> | undefined;
let activeLockBatches = 0;
let activeRollbacks = 0;
let heldCrossProcessLocks = 0;
const lockBatchWaiters: Array<() => void> = [];
const lockReleaseWaiters: Array<() => void> = [];

function isFdExhausted(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'EMFILE' || code === 'ENFILE';
}

function canEnterLockSlot() {
  return activeLockBatches < MAX_CONCURRENT_LOCK_BATCHES && activeRollbacks === 0;
}

function wakeLockBatchWaiters() {
  while (canEnterLockSlot() && lockBatchWaiters.length > 0) {
    activeLockBatches += 1;
    lockBatchWaiters.shift()!();
  }
}

function notifyLockReleased() {
  for (const wake of lockReleaseWaiters.splice(0)) wake();
}

async function waitForLockRelease(deadline: number) {
  if (heldCrossProcessLocks === 0) return;
  const remaining = deadline - performance.now();
  if (remaining <= 0) return;
  await new Promise<void>(resolve => {
    const onWake = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      const idx = lockReleaseWaiters.indexOf(onWake);
      if (idx !== -1) lockReleaseWaiters.splice(idx, 1);
      resolve();
    }, remaining);
    timer.unref?.();
    lockReleaseWaiters.push(onWake);
  });
}

// Pause admitting new in-process lock batches while an active batch is rolling back
// so queued saves do not take descriptors released for rollback.
export async function withMediaRollbackPriority<T>(work: () => Promise<T>): Promise<T> {
  activeRollbacks += 1;
  try {
    return await work();
  } finally {
    activeRollbacks -= 1;
    wakeLockBatchWaiters();
  }
}

async function withInProcessLockSlot<T>(deadline: number, work: (effectiveDeadline: number) => Promise<T>): Promise<T> {
  const enteredAt = performance.now();
  if (canEnterLockSlot()) {
    activeLockBatches += 1;
  } else {
    await new Promise<void>(resolve => {
      lockBatchWaiters.push(resolve);
    });
  }
  const waited = performance.now() - enteredAt;
  try {
    return await work(deadline + waited);
  } finally {
    activeLockBatches -= 1;
    wakeLockBatchWaiters();
  }
}

function loadSqlite() {
  return sqliteModulePromise ??= import('node:sqlite');
}

function busyError() {
  return Object.assign(new Error('Another process is currently saving to this destination.'), { code: 'EBUSY' });
}

function hashLockKey(key: string) {
  return createHash('sha256').update(key).digest('hex').slice(0, 40);
}

function ipcLockAddress(key: string): string | undefined {
  const digest = hashLockKey(key);
  if (HOST_PLATFORM === 'linux' && HOST_SEP === '/') return `\0opentv-media-v2-${digest}`;
  if (HOST_PLATFORM === 'win32' && HOST_SEP === '\\') return `\\\\.\\pipe\\opentv-media-v2-${digest}`;
  return undefined;
}

async function acquireIpcLock(address: string, deadline: number): Promise<ReleaseLock | undefined> {
  for (;;) {
    assertActiveLibrary();
    const server = createServer(socket => socket.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        if (HOST_PLATFORM === 'win32' && HOST_SEP === '\\') {
          server.listen({ path: address, exclusive: true }, () => {
            server.off('error', reject);
            resolve();
          });
        } else {
          server.listen(address, () => {
            server.off('error', reject);
            resolve();
          });
        }
      });
      return () => new Promise<void>(resolve => {
        server.close(error => {
          if (error) console.warn('Could not release a local media save lock.');
          resolve();
        });
      });
    } catch (error) {
      server.close(() => {});
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (code === 'EADDRINUSE') {
        if (performance.now() >= deadline) throw busyError();
        await delay(LOCK_POLL_MS);
        continue;
      }
      if (['EACCES', 'EPERM', 'EAFNOSUPPORT', 'ENOSYS', 'EINVAL'].includes(code)) return undefined;
      throw error;
    }
  }
}

async function ensureOwnedLockDir(base: string, prefix: string): Promise<string | undefined> {
  const uid = process.getuid?.();
  for (let slot = 0; slot < MAX_LOCK_SLOTS; slot++) {
    const dir = path.join(base, slot === 0 ? prefix : `${prefix}-${slot}`);
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return undefined;
    }
    try {
      const info = await lstat(dir);
      if (!info.isDirectory()) continue;
      if (uid !== undefined && info.uid !== uid) continue;
      if (HOST_PLATFORM !== 'win32' && (info.mode & 0o077) !== 0) {
        await chmod(dir, 0o700);
      }
      await access(dir, constants.R_OK | constants.W_OK | constants.X_OK);
      return dir;
    } catch {
      continue;
    }
  }
  return undefined;
}

// Prefer the system-wide /tmp on POSIX so writers with different TMPDIR settings
// contend on the exact same OS-locked SQLite files when IPC locks are unavailable.
async function resolveSqliteLockDir(overrideDir?: string): Promise<string> {
  if (overrideDir) {
    const resolved = await realpath(overrideDir);
    await access(resolved, constants.R_OK | constants.W_OK | constants.X_OK);
    return resolved;
  }
  const candidates = HOST_PLATFORM !== 'win32' ? ['/tmp', tmpdir()] : [tmpdir()];
  const uid = process.getuid?.();
  const prefix = uid !== undefined ? `.opentv-media-locks-${uid}` : '.opentv-media-locks';
  for (const candidate of candidates) {
    try {
      const base = await realpath(candidate);
      await access(base, constants.R_OK | constants.W_OK | constants.X_OK);
      const owned = await ensureOwnedLockDir(base, prefix);
      if (owned) return owned;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!['ENOENT', 'EACCES', 'EPERM', 'EROFS'].includes(code)) throw error;
    }
  }
  throw Object.assign(new Error('Could not prepare a directory for local media save locks.'), { code: 'EACCES' });
}

async function resolveSqliteLockFile(lockDir: string, digest: string): Promise<string> {
  for (let slot = 0; slot < MAX_LOCK_SLOTS; slot++) {
    const file = path.join(lockDir, slot === 0 ? `${digest}.lock` : `${digest}-${slot}.lock`);
    try {
      const info = await lstat(file);
      if (info.isFile() && info.nlink === 1) return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return file;
      throw error;
    }
  }
  throw Object.assign(new Error('Could not allocate a local media save lock file.'), { code: 'EEXIST' });
}

function isSqliteBusy(error: unknown) {
  const errcode = (error as { errcode?: unknown })?.errcode;
  if (typeof errcode !== 'number') return false;
  const primary = errcode & 0xff;
  return primary === 5 || primary === 6;
}

// SQLite BEGIN EXCLUSIVE acquires an OS-level lock that the kernel reclaims
// immediately if the writer crashes or is killed. Never unlink these files.
async function acquireSqliteLock(key: string, lockDir: string, deadline: number): Promise<ReleaseLock> {
  const { DatabaseSync: SqliteDatabase } = await loadSqlite();
  const file = await resolveSqliteLockFile(lockDir, hashLockKey(key));
  for (;;) {
    assertActiveLibrary();
    let db: DatabaseSync | undefined;
    try {
      db = new SqliteDatabase(file);
      db.exec('PRAGMA journal_mode = OFF');
      db.exec('BEGIN EXCLUSIVE');
      const heldDb = db;
      return async () => {
        try {
          heldDb.close();
        } catch {
          console.warn('Could not release a local media save lock.');
        }
      };
    } catch (error) {
      try {
        db?.close();
      } catch {
        // fail-open: close cleanup after failed lock acquisition must not mask the acquisition error.
      }
      if (isSqliteBusy(error)) {
        if (performance.now() >= deadline) throw busyError();
        await delay(LOCK_POLL_MS);
        continue;
      }
      throw error;
    }
  }
}

export function extractCrossProcessLockKeys(keys: ReadonlySet<string>): string[] {
  const selected: string[] = [];
  for (const key of keys) {
    if (key.startsWith('dir:') || key.startsWith('dir-path:') ||
        key.startsWith('inode:') || key.startsWith('file-path:')) {
      selected.push(key);
    }
  }
  return selected.sort();
}

// Acquire kernel-reclaimed cross-process locks in strict sorted order so
// overlapping saves across processes and distinct TMPDIRs serialize without
// deadlocks and recover immediately after an abrupt process crash.
export async function withCrossProcessMediaLocks<T>(
  keys: readonly string[],
  deadline: number,
  work: () => Promise<T>,
  options?: CrossProcessLockOptions,
): Promise<T> {
  const sorted = [...new Set(keys)].sort();
  if (!sorted.length) return work();
  return withInProcessLockSlot(deadline, async effectiveDeadline => {
    const held: ReleaseLock[] = [];
    let sqliteDir: string | undefined;
    const preferIpc = options?.backend !== 'sqlite';
    const allowSqlite = options?.backend !== 'ipc';
    const releaseHeld = async () => {
      if (!held.length) return;
      const toRelease = held.splice(0).reverse();
      try {
        for (const release of toRelease) {
          try {
            await release();
          } finally {
            heldCrossProcessLocks -= 1;
          }
        }
      } finally {
        notifyLockReleased();
      }
    };
    try {
      for (;;) {
        assertActiveLibrary();
        try {
          for (const key of sorted) {
            let release: ReleaseLock | undefined;
            if (preferIpc) {
              const address = ipcLockAddress(key);
              if (address) release = await acquireIpcLock(address, effectiveDeadline);
            }
            if (!release && allowSqlite) {
              sqliteDir ??= await resolveSqliteLockDir(options?.lockDir);
              release = await acquireSqliteLock(key, sqliteDir, effectiveDeadline);
            }
            if (!release) {
              throw Object.assign(new Error('No cross-process media lock backend is available.'), { code: 'ENOSYS' });
            }
            held.push(release);
            heldCrossProcessLocks += 1;
          }
          break;
        } catch (error) {
          const hadOtherHolders = heldCrossProcessLocks > held.length;
          await releaseHeld();
          if (
            !isFdExhausted(error) ||
            (!hadOtherHolders && heldCrossProcessLocks === 0) ||
            performance.now() >= effectiveDeadline
          ) {
            throw error;
          }
          if (heldCrossProcessLocks > 0) {
            await waitForLockRelease(effectiveDeadline);
          }
        }
      }
      return await work();
    } finally {
      await releaseHeld();
    }
  });
}
