import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { lstat, mkdir, readdir, rename, rm, rmdir, unlink, writeFile } from '../projects/project-files.ts';

const LOCK_TIMEOUT_MS = 15_000;
const POLL_MS = 25;
const UNOWNED_GRACE_MS = 300;
const MAX_CANDIDATES = 32;
const SQLITE_BUSY = 5;
const OWNER_KIND = 'opentv-media-lock';
const DIR_LOCK_FILES = new Set([
  'owner.json',
  'owner.tmp',
  'holder.db',
  'holder.db-journal',
  'holder.db-wal',
  'holder.db-shm',
]);

type HeldLock = { release: () => Promise<void> | void };
type LockOwner = { token: string; pid: number };

function busyError() {
  return Object.assign(
    new Error('Another save is still writing to this destination. Wait for it to finish and retry.'),
    { code: 'EBUSY' },
  );
}

function isSqliteBusy(error: unknown) {
  return typeof error === 'object' && error !== null && (error as { errcode?: number }).errcode === SQLITE_BUSY;
}

async function existingStat(file: string): Promise<Stats | undefined> {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function unlinkIfPresent(file: string) {
  try {
    await unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function closeDb(db: DatabaseSync) {
  try {
    db.exec('ROLLBACK');
  } catch {
    // fail-open: closing the handle releases any remaining OS lock even without an open transaction.
  }
  db.close();
}

function tryExclusiveSqlite(file: string): { ok: true; db: DatabaseSync } | { ok: false; busy: boolean; error: unknown } {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file);
    db.exec('BEGIN EXCLUSIVE');
    return { ok: true, db };
  } catch (error) {
    if (db) closeDb(db);
    return { ok: false, busy: isSqliteBusy(error), error };
  }
}

function sameFile(a: Stats, b: Stats | undefined): b is Stats {
  return Boolean(b && a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs);
}

async function writeOwnerFile(lockDir: string, token: string) {
  const tmpPath = path.join(lockDir, 'owner.tmp');
  const ownerPath = path.join(lockDir, 'owner.json');
  const payload = JSON.stringify({ kind: OWNER_KIND, version: 1, pid: process.pid, token });
  await writeFile(tmpPath, payload, 'utf8');
  await rename(tmpPath, ownerPath);
}

async function readOwnerFile(ownerPath: string): Promise<LockOwner | 'missing' | 'foreign'> {
  let raw: string;
  try {
    raw = await readFile(ownerPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'missing';
    if (code === 'EISDIR') return 'foreign';
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.kind === OWNER_KIND &&
      parsed.version === 1 &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0 &&
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      return { token: parsed.token, pid: parsed.pid };
    }
    return 'foreign';
  } catch {
    // fail-open: invalid JSON means the directory does not carry a valid OpenTV owner marker.
    return 'foreign';
  }
}

async function ensureInodeLockRoot(): Promise<string> {
  const uid = process.getuid?.();
  const base = uid !== undefined ? `.opentv-media-locks-${uid}` : '.opentv-media-locks';
  for (let i = 0; i < MAX_CANDIDATES; i++) {
    const candidate = path.join(tmpdir(), i === 0 ? base : `${base}-${i}`);
    try {
      await mkdir(candidate, { mode: 0o700 });
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const info = await existingStat(candidate);
      if (info?.isDirectory() && (uid === undefined || info.uid === uid)) return candidate;
    }
  }
  throw Object.assign(new Error('Could not prepare the temporary media lock directory.'), { code: 'EEXIST' });
}

// Persistent SQLite lock files in tmpdir are never unlinked and are released
// immediately by the OS when a process exits or is terminated.
async function acquireInodeLock(root: string, key: string, deadline: number): Promise<HeldLock> {
  for (let i = 0; i < MAX_CANDIDATES; i++) {
    const file = path.join(root, i === 0 ? `${key}.lock` : `${key}-${i}.lock`);
    for (;;) {
      const info = await existingStat(file);
      if (info && (!info.isFile() || info.nlink !== 1)) break;
      const opened = tryExclusiveSqlite(file);
      if (opened.ok) {
        const after = await existingStat(file);
        if (after?.isFile() && after.nlink === 1) {
          return { release: () => closeDb(opened.db) };
        }
        closeDb(opened.db);
        break;
      }
      if (opened.busy) {
        if (performance.now() >= deadline) throw busyError();
        await delay(POLL_MS);
        continue;
      }
      if (!info) throw opened.error;
      // Leave any non-SQLite foreign file untouched and advance to the next deterministic slot.
      break;
    }
  }
  throw Object.assign(new Error('Could not acquire the media inode lock.'), { code: 'EEXIST' });
}

async function releaseDirLock(lockDir: string, db: DatabaseSync) {
  const ownerPath = path.join(lockDir, 'owner.json');
  const tmpPath = path.join(lockDir, 'owner.tmp');
  const holderPath = path.join(lockDir, 'holder.db');
  const journalPath = holderPath + '-journal';

  if (process.platform !== 'win32') {
    try {
      await unlinkIfPresent(tmpPath);
      await unlinkIfPresent(ownerPath);
      await unlinkIfPresent(holderPath);
      await unlinkIfPresent(journalPath);
      try {
        await rmdir(lockDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    } finally {
      closeDb(db);
    }
    return;
  }

  // Remove owner.json while still holding the OS lock so waiters do not reclaim
  // mid-release, then close the handle before removing files on Windows.
  try {
    await unlinkIfPresent(tmpPath);
    await unlinkIfPresent(ownerPath);
  } finally {
    closeDb(db);
  }

  for (let attempt = 0; attempt < 10; attempt++) {
    if (await existingStat(ownerPath)) return;
    try {
      await unlinkIfPresent(holderPath);
      await unlinkIfPresent(journalPath);
      await rmdir(lockDir);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      if (attempt < 9 && ['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(code ?? '')) {
        await delay(15);
        continue;
      }
      throw error;
    }
  }
}

async function initNewDirLock(lockDir: string): Promise<HeldLock> {
  const holderPath = path.join(lockDir, 'holder.db');
  const opened = tryExclusiveSqlite(holderPath);
  if (!opened.ok) {
    await rm(lockDir, { recursive: true, force: true }).catch(() => {
      console.warn('Could not clean up an incomplete local media lock directory.');
    });
    throw opened.busy ? busyError() : opened.error;
  }
  try {
    await writeOwnerFile(lockDir, randomUUID());
    return { release: () => releaseDirLock(lockDir, opened.db) };
  } catch (error) {
    closeDb(opened.db);
    await rm(lockDir, { recursive: true, force: true }).catch(() => {
      console.warn('Could not clean up an incomplete local media lock directory.');
    });
    throw error;
  }
}

async function tryTakeOverHolder(
  lockDir: string,
  expectedOwner: LockOwner | 'missing',
): Promise<{ status: 'acquired'; lock: HeldLock } | { status: 'busy' | 'retry' | 'foreign' }> {
  const holderPath = path.join(lockDir, 'holder.db');
  const ownerPath = path.join(lockDir, 'owner.json');
  const beforeHolder = await existingStat(holderPath);
  if (!beforeHolder) return { status: 'retry' };
  if (!beforeHolder.isFile() || beforeHolder.nlink !== 1) return { status: 'foreign' };

  const probe = tryExclusiveSqlite(holderPath);
  if (!probe.ok) return { status: probe.busy ? 'busy' : 'foreign' };

  try {
    const afterHolder = await existingStat(holderPath);
    const afterOwner = await readOwnerFile(ownerPath);
    const matchesOwner = expectedOwner === 'missing'
      ? afterOwner === 'missing'
      : afterOwner !== 'missing' && afterOwner !== 'foreign' && afterOwner.token === expectedOwner.token;
    if (!sameFile(beforeHolder, afterHolder) || !matchesOwner) {
      closeDb(probe.db);
      return { status: 'retry' };
    }
    await writeOwnerFile(lockDir, randomUUID());
    return { status: 'acquired', lock: { release: () => releaseDirLock(lockDir, probe.db) } };
  } catch (error) {
    closeDb(probe.db);
    throw error;
  }
}

// Directory-local locks serialize writers even when they use different TMPDIRs.
// Each lock embeds an OS-locked SQLite file so dead writers recover immediately
// while live writers are never stolen and unrelated files are left untouched.
async function acquireDirLock(dir: string, deadline: number): Promise<HeldLock> {
  for (let i = 0; i < MAX_CANDIDATES; i++) {
    const lockDir = path.join(dir, i === 0 ? '.opentv-media.lock' : `.opentv-media.lock-${i}`);
    let unownedIno: number | undefined;
    let unownedSince: number | undefined;

    for (;;) {
      try {
        await mkdir(lockDir);
        return await initNewDirLock(lockDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }

      const info = await existingStat(lockDir);
      if (!info) continue;
      if (!info.isDirectory()) break;

      let entries: string[];
      try {
        entries = await readdir(lockDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (entries.some(entry => !DIR_LOCK_FILES.has(entry))) break;

      const owner = await readOwnerFile(path.join(lockDir, 'owner.json'));
      if (owner === 'foreign') break;

      if (owner !== 'missing') {
        if (!entries.includes('holder.db')) {
          if (unownedIno !== info.ino) {
            unownedIno = info.ino;
            unownedSince = performance.now();
          }
          if (performance.now() - (unownedSince ?? 0) >= UNOWNED_GRACE_MS) break;
          if (performance.now() >= deadline) throw busyError();
          await delay(POLL_MS);
          continue;
        }
        unownedIno = undefined;
        unownedSince = undefined;
        const takeover = await tryTakeOverHolder(lockDir, owner);
        if (takeover.status === 'acquired') return takeover.lock;
        if (takeover.status === 'foreign') break;
        if (takeover.status === 'busy') {
          if (performance.now() >= deadline) throw busyError();
          await delay(POLL_MS);
        }
        continue;
      }

      // Directory exists without owner.json: could be a brief live init/release,
      // a crash mid-init/release, or an unrelated empty directory.
      if (unownedIno !== info.ino) {
        unownedIno = info.ino;
        unownedSince = performance.now();
      }
      if (performance.now() - (unownedSince ?? 0) < UNOWNED_GRACE_MS) {
        if (performance.now() >= deadline) throw busyError();
        await delay(POLL_MS);
        continue;
      }
      if (!entries.includes('holder.db')) break;

      const takeover = await tryTakeOverHolder(lockDir, 'missing');
      if (takeover.status === 'acquired') return takeover.lock;
      if (takeover.status === 'foreign') break;
      if (takeover.status === 'busy') {
        unownedSince = performance.now();
        if (performance.now() >= deadline) throw busyError();
        await delay(POLL_MS);
      }
    }
  }
  throw Object.assign(new Error('Could not acquire a local media save lock in the destination directory.'), { code: 'EEXIST' });
}

export async function withMediaSaveLocks(dirs: Set<string>, targets: string[], work: () => Promise<void>) {
  const inodeKeys = new Set<string>();
  const writableDirs: string[] = [];

  for (const dir of [...dirs].sort()) {
    const dirInfo = await lstat(dir);
    inodeKeys.add(`${dirInfo.dev}-${dirInfo.ino}`);
    try {
      await access(dir, constants.W_OK);
      writableDirs.push(dir);
    } catch (error) {
      if (!['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }

  // Hard links can expose the same writable file in independent directories.
  for (const target of targets) {
    const info = await existingStat(target);
    if (info?.isFile() && info.nlink > 1) inodeKeys.add(`${info.dev}-${info.ino}`);
  }

  const deadline = performance.now() + LOCK_TIMEOUT_MS;
  const held: HeldLock[] = [];
  try {
    const lockRoot = await ensureInodeLockRoot();
    for (const key of [...inodeKeys].sort()) {
      held.push(await acquireInodeLock(lockRoot, key, deadline));
    }
    for (const dir of writableDirs) {
      held.push(await acquireDirLock(dir, deadline));
    }
    await work();
  } finally {
    for (const lock of held.reverse()) {
      try {
        await lock.release();
      } catch {
        // A cleanup failure must not hide a rollback error or trigger a second save.
        console.warn('Could not release a local media save lock.');
      }
    }
  }
}
