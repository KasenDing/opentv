import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { lstat, mkdir, readdir, rename } from '../projects/project-files.ts';
import {
  applyLockAccess,
  bestEffort,
  busyError,
  canRemoveLockDir,
  cleanAbandonedOwnerTmps,
  closeDb,
  existingStat,
  foreignLockError,
  hasNonOpenTvTables,
  hasUnexpectedEntries,
  INIT_DB_RE,
  INIT_JOURNAL_RE,
  inspectHolderReadOnly,
  isIncidentalMetadataEntry,
  isNotFound,
  isOpenTvHolderDb,
  isOpenTvOwnerTmp,
  isPermError,
  isProcessDead,
  OWNER_KIND,
  OWNER_TABLE,
  OWNER_TMP_RE,
  parseEncodedPid,
  readOwnerFile,
  readSqliteDeleteHeader,
  resolveAccessFromStat,
  resolveAccessFromTargetStats,
  rmdirIfEmpty,
  sameFile,
  tryExclusiveSqlite,
  unlinkIfPresent,
  unlinkOwnOwnerFile,
  writeOwnerFile,
  type LockAccessPolicy,
} from './local-media-lock-fs.ts';

const LOCK_TIMEOUT_MS = 15_000;
const POLL_MS = 25;

type HeldLock = { release: () => Promise<void> };
type LockTarget = { primaryPath: string; access: LockAccessPolicy };
type SlotOutcome =
  | { status: 'acquired'; lock: HeldLock }
  | { status: 'busy' | 'retry' | 'foreign' }
  | { status: 'blocked'; error: unknown };

const inProcessLocks = new Map<string, Promise<void>>();

async function releaseDirLock(lockDir: string, db: DatabaseSync, token: string, holderStat: Stats) {
  const ownerPath = path.join(lockDir, 'owner.json');
  const holderPath = path.join(lockDir, 'holder.db');
  const journalPath = holderPath + '-journal';

  if (process.platform !== 'win32') {
    try {
      const currentHolder = await existingStat(holderPath);
      if (!sameFile(holderStat, currentHolder)) return;
      await bestEffort(() => cleanAbandonedOwnerTmps(lockDir));
      await unlinkOwnOwnerFile(ownerPath, token);
      // Keep unlocked holder.db in place if unknown entries (such as .DS_Store or
      // a foreign replacement owner.json) or sticky-parent permissions prevent
      // removing lockDir, so later saves do not see an unmarked busy directory.
      if ((await hasUnexpectedEntries(lockDir)) || !(await canRemoveLockDir(lockDir))) return;
      await unlinkIfPresent(holderPath);
      await unlinkIfPresent(journalPath);
      await rmdirIfEmpty(lockDir);
    } finally {
      closeDb(db);
    }
    return;
  }

  let keepHolder = false;
  try {
    const currentHolder = await existingStat(holderPath);
    if (!sameFile(holderStat, currentHolder)) {
      keepHolder = true;
    } else {
      await bestEffort(() => cleanAbandonedOwnerTmps(lockDir));
      await unlinkOwnOwnerFile(ownerPath, token);
      keepHolder = await hasUnexpectedEntries(lockDir);
    }
  } finally {
    closeDb(db);
  }
  if (keepHolder) return;

  for (let attempt = 0; attempt < 10; attempt++) {
    if (await existingStat(ownerPath)) return;
    if (await hasUnexpectedEntries(lockDir)) return;
    if (!sameFile(holderStat, await existingStat(holderPath))) return;
    try {
      await unlinkIfPresent(holderPath);
      await unlinkIfPresent(journalPath);
      await rmdirIfEmpty(lockDir);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (isNotFound(error)) return;
      if (['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(code ?? '')) {
        if (attempt < 9) {
          await delay(15);
          continue;
        }
        return;
      }
      throw error;
    }
  }
}

async function tryCreateNewDirLock(
  lockDir: string,
  accessPolicy: LockAccessPolicy,
): Promise<{ status: 'acquired'; lock: HeldLock } | { status: 'exists' | 'retry' }> {
  try {
    await mkdir(lockDir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { status: 'exists' };
    throw error;
  }

  const token = randomUUID();
  const initPath = path.join(lockDir, `.init-${process.pid}-${token}.db`);
  const initJournal = initPath + '-journal';
  const holderPath = path.join(lockDir, 'holder.db');
  const tmpOwnerPath = path.join(lockDir, `owner.${process.pid}.${token}.tmp`);
  let db: DatabaseSync | undefined;
  let holderPublished = false;
  let holderStat: Stats | undefined;

  try {
    // Synchronously initialize and commit OpenTV ownership right after mkdir
    // inside the 0o700 directory so there are zero extra awaits before .init exists.
    db = new DatabaseSync(initPath);
    db.exec(`PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE; CREATE TABLE ${OWNER_TABLE} (kind TEXT NOT NULL, version INTEGER NOT NULL, token TEXT NOT NULL, pid INTEGER NOT NULL)`);
    db.prepare(`INSERT INTO ${OWNER_TABLE} (kind, version, token, pid) VALUES (?, ?, ?, ?)`).run(OWNER_KIND, 1, token, process.pid);
    db.exec('COMMIT');

    if (process.platform !== 'win32') {
      // Acquire the kernel exclusive lock BEFORE atomic rename or widening dir
      // permissions so holder.db never exists without ownership and an OS lock.
      db.exec('BEGIN EXCLUSIVE');
      await applyLockAccess(initPath, accessPolicy, false);
      await applyLockAccess(lockDir, accessPolicy, true);
      try {
        await rename(initPath, holderPath);
      } catch (error) {
        if (isNotFound(error)) {
          closeDb(db);
          db = undefined;
          return { status: 'retry' };
        }
        throw error;
      }
      holderPublished = true;
      holderStat = await lstat(holderPath);
    } else {
      db.close();
      db = undefined;
      try {
        await rename(initPath, holderPath);
      } catch (error) {
        if (isNotFound(error)) return { status: 'retry' };
        throw error;
      }
      holderPublished = true;
      const opened = tryExclusiveSqlite(holderPath);
      if (!opened.ok) return { status: 'retry' };
      db = opened.db;
      const rows = db.prepare(`SELECT token FROM ${OWNER_TABLE}`).all() as Array<{ token?: unknown }>;
      if (rows.length !== 1 || rows[0]?.token !== token) {
        closeDb(db);
        db = undefined;
        return { status: 'retry' };
      }
      holderStat = await lstat(holderPath);
    }

    await writeOwnerFile(lockDir, token, accessPolicy);

    const activeDb = db;
    const activeStat = holderStat;
    db = undefined;
    return { status: 'acquired', lock: { release: () => releaseDirLock(lockDir, activeDb, token, activeStat) } };
  } catch (error) {
    if (db && holderPublished && holderStat) {
      await bestEffort(() => releaseDirLock(lockDir, db!, token, holderStat!));
    } else {
      if (db) closeDb(db);
      await bestEffort(() => unlinkIfPresent(initPath));
      await bestEffort(() => unlinkIfPresent(initJournal));
      await bestEffort(() => unlinkIfPresent(tmpOwnerPath));
      await bestEffort(() => rmdirIfEmpty(lockDir));
    }
    throw error;
  }
}

async function tryTakeOverHolder(lockDir: string, accessPolicy: LockAccessPolicy): Promise<SlotOutcome> {
  const holderPath = path.join(lockDir, 'holder.db');
  const ownerPath = path.join(lockDir, 'owner.json');
  const beforeHolder = await existingStat(holderPath);
  if (!beforeHolder) return { status: 'retry' };
  if (!beforeHolder.isFile() || beforeHolder.nlink !== 1) {
    return { status: 'blocked', error: busyError() };
  }

  const header = await readSqliteDeleteHeader(holderPath);
  if (header === 'missing') return { status: 'retry' };
  if (typeof header === 'object') {
    if (!(await existingStat(holderPath))) return { status: 'retry' };
    return { status: 'blocked', error: header.blocked };
  }
  if (header === 'not-sqlite') {
    return { status: 'blocked', error: busyError() };
  }

  const probe = tryExclusiveSqlite(holderPath);
  if (!probe.ok) {
    if (probe.busy) return { status: 'busy' };
    if (!(await existingStat(holderPath)) || !(await existingStat(lockDir))) return { status: 'retry' };
    return { status: 'blocked', error: probe.error };
  }

  try {
    const afterHolder = await existingStat(holderPath);
    if (!sameFile(beforeHolder, afterHolder)) {
      closeDb(probe.db);
      return { status: 'retry' };
    }
    if (!isOpenTvHolderDb(probe.db)) {
      closeDb(probe.db);
      return { status: 'blocked', error: busyError() };
    }

    // Holding BEGIN EXCLUSIVE guarantees no live writer is creating owner.*.tmp.
    await bestEffort(() => cleanAbandonedOwnerTmps(lockDir));

    const newToken = randomUUID();
    const currentOwner = await readOwnerFile(ownerPath);
    if (currentOwner === 'missing' || (typeof currentOwner === 'object' && 'token' in currentOwner)) {
      // Never overwrite an unrelated replacement owner.json.
      await writeOwnerFile(lockDir, newToken, accessPolicy);
    }

    return {
      status: 'acquired',
      lock: { release: () => releaseDirLock(lockDir, probe.db, newToken, afterHolder) },
    };
  } catch (error) {
    closeDb(probe.db);
    if (!(await existingStat(lockDir))) return { status: 'retry' };
    return { status: 'blocked', error };
  }
}

async function tryCleanStaleInitDb(
  lockDir: string,
  entry: string,
): Promise<'cleaned' | 'busy' | 'retry' | 'foreign' | { blocked: unknown }> {
  const initPath = path.join(lockDir, entry);
  const before = await existingStat(initPath);
  if (!before) return 'retry';
  if (!before.isFile() || before.nlink !== 1) return 'foreign';

  if (INIT_JOURNAL_RE.test(entry)) {
    const pid = parseEncodedPid(entry, INIT_JOURNAL_RE);
    if (pid !== undefined && !isProcessDead(pid)) return 'busy';
    if (sameFile(before, await existingStat(initPath))) {
      await unlinkIfPresent(initPath);
      await rmdirIfEmpty(lockDir);
    }
    return 'cleaned';
  }

  const status = await inspectHolderReadOnly(initPath);
  if (status === 'missing') return 'retry';
  if (status === 'busy') return 'busy';
  if (typeof status === 'object') return status;

  if (status === 'foreign') {
    if (hasNonOpenTvTables(initPath)) return 'foreign';
    const pid = parseEncodedPid(entry, INIT_DB_RE);
    if (pid !== undefined) {
      if (!isProcessDead(pid)) return 'busy';
    } else if (before.size > 0) {
      return 'foreign';
    }
    if (sameFile(before, await existingStat(initPath))) {
      await unlinkIfPresent(initPath);
      await unlinkIfPresent(initPath + '-journal');
      await rmdirIfEmpty(lockDir);
    }
    return 'cleaned';
  }

  const probe = tryExclusiveSqlite(initPath);
  if (!probe.ok) {
    if (probe.busy) return 'busy';
    if (!(await existingStat(initPath))) return 'retry';
    return { blocked: probe.error };
  }
  try {
    const after = await existingStat(initPath);
    if (!sameFile(before, after) || !isOpenTvHolderDb(probe.db)) return 'retry';
    if (process.platform !== 'win32') {
      await unlinkIfPresent(initPath);
      await unlinkIfPresent(initPath + '-journal');
      await rmdirIfEmpty(lockDir);
      return 'cleaned';
    }
  } finally {
    closeDb(probe.db);
  }
  if (sameFile(before, await existingStat(initPath))) {
    await bestEffort(() => unlinkIfPresent(initPath));
    await bestEffort(() => unlinkIfPresent(initPath + '-journal'));
    await bestEffort(() => rmdirIfEmpty(lockDir));
  }
  return 'cleaned';
}

async function tryCleanStaleOwnerTmp(lockDir: string, entry: string): Promise<'cleaned' | 'busy' | 'retry' | 'foreign'> {
  const tmpPath = path.join(lockDir, entry);
  const before = await existingStat(tmpPath);
  if (!before) return 'retry';
  if (!before.isFile() || before.nlink !== 1) return 'foreign';

  const pid = parseEncodedPid(entry, OWNER_TMP_RE);
  const deadPid = pid !== undefined && isProcessDead(pid);
  if (pid !== undefined && !deadPid) return 'busy';
  if (!(await isOpenTvOwnerTmp(tmpPath, deadPid))) return 'foreign';
  // Re-verify holder.db is still absent before removing an orphaned temp marker.
  if (await existingStat(path.join(lockDir, 'holder.db'))) return 'retry';

  if (sameFile(before, await existingStat(tmpPath))) {
    await unlinkIfPresent(tmpPath);
    await rmdirIfEmpty(lockDir);
  }
  return 'cleaned';
}

async function inspectExistingDirLock(lockDir: string, accessPolicy: LockAccessPolicy): Promise<SlotOutcome> {
  let info: Stats | undefined;
  try {
    info = await existingStat(lockDir);
  } catch (error) {
    return { status: 'blocked', error };
  }
  if (!info) return { status: 'retry' };
  if (!info.isDirectory()) return { status: 'foreign' };

  let entries: string[];
  try {
    entries = await readdir(lockDir);
  } catch (error) {
    if (isNotFound(error)) return { status: 'retry' };
    return { status: 'blocked', error };
  }

  // Empty directories or directories containing only incidental OS metadata
  // (.DS_Store, Thumbs.db, desktop.ini, ._*) may belong to a live legacy (#1150)
  // writer or a writer paused right after mkdir. Wait safely without bypassing.
  const substantiveEntries = entries.filter(entry => !isIncidentalMetadataEntry(entry));
  if (substantiveEntries.length === 0) return { status: 'busy' };

  // Check holder.db liveness and ownership BEFORE checking owner.json so a
  // corrupted or replaced owner.json can never make an active holder look unrelated.
  const ownerPath = path.join(lockDir, 'owner.json');
  if (substantiveEntries.includes('holder.db')) {
    const holderPath = path.join(lockDir, 'holder.db');
    const holderStatus = await inspectHolderReadOnly(holderPath);
    if (holderStatus === 'missing') return { status: 'retry' };
    if (holderStatus === 'busy') return { status: 'busy' };
    if (typeof holderStatus === 'object') return { status: 'blocked', error: holderStatus.blocked };
    if (holderStatus === 'opentv') return tryTakeOverHolder(lockDir, accessPolicy);

    const owner = await readOwnerFile(ownerPath);
    if (typeof owner === 'object' && 'blocked' in owner) return { status: 'blocked', error: owner.blocked };
    if (owner !== 'missing' && owner !== 'foreign') return { status: 'blocked', error: busyError() };
    return { status: 'foreign' };
  }

  const initEntry = substantiveEntries.find(entry => INIT_DB_RE.test(entry))
    ?? substantiveEntries.find(entry => INIT_JOURNAL_RE.test(entry));
  if (initEntry) {
    const cleaned = await tryCleanStaleInitDb(lockDir, initEntry);
    if (typeof cleaned === 'object') return { status: 'blocked', error: cleaned.blocked };
    if (cleaned === 'busy') return { status: 'busy' };
    if (cleaned === 'foreign') return { status: 'foreign' };
    return { status: 'retry' };
  }

  const tmpEntry = substantiveEntries.find(entry => OWNER_TMP_RE.test(entry));
  if (tmpEntry) {
    const cleaned = await tryCleanStaleOwnerTmp(lockDir, tmpEntry);
    if (cleaned === 'busy') return { status: 'busy' };
    if (cleaned === 'foreign') return { status: 'foreign' };
    return { status: 'retry' };
  }

  if (substantiveEntries.includes('owner.json')) {
    const owner = await readOwnerFile(ownerPath);
    if (typeof owner === 'object' && 'blocked' in owner) return { status: 'blocked', error: owner.blocked };
    if (owner === 'missing') return { status: 'retry' };
    if (owner === 'foreign') return { status: 'foreign' };
    if (!isProcessDead(owner.pid)) return { status: 'busy' };
    if (!(await existingStat(path.join(lockDir, 'holder.db')))) {
      await unlinkOwnOwnerFile(ownerPath, owner.token);
      await rmdirIfEmpty(lockDir);
    }
    return { status: 'retry' };
  }

  return { status: 'foreign' };
}

async function acquirePrimaryLock(target: LockTarget, deadline: number): Promise<HeldLock> {
  const { primaryPath, access } = target;
  let lastBlocked: unknown;

  for (;;) {
    const attempt = await tryCreateNewDirLock(primaryPath, access);
    if (attempt.status === 'acquired') return attempt.lock;

    if (attempt.status === 'exists') {
      const outcome = await inspectExistingDirLock(primaryPath, access);
      if (outcome.status === 'acquired') return outcome.lock;
      if (outcome.status === 'foreign') throw foreignLockError(primaryPath);
      lastBlocked = outcome.status === 'blocked' ? outcome.error : undefined;
    }

    if (performance.now() >= deadline) {
      throw lastBlocked ?? busyError();
    }
    await delay(POLL_MS);
  }
}

async function collectLockTargets(dirs: Set<string>, targets: string[]): Promise<LockTarget[]> {
  const byPrimary = new Map<string, LockTarget>();
  const tempRoot = tmpdir();
  const add = (parentDir: string, baseName: string, accessPolicy: LockAccessPolicy) => {
    const primaryPath = path.join(parentDir, baseName);
    if (!byPrimary.has(primaryPath)) byPrimary.set(primaryPath, { primaryPath, access: accessPolicy });
  };

  const targetStats = new Map<string, Stats>();
  for (const target of targets) {
    const info = await existingStat(target);
    if (info) targetStats.set(target, info);
  }

  for (const dir of dirs) {
    const dirInfo = await lstat(dir);
    let writableDir = false;
    try {
      await access(dir, constants.W_OK);
      writableDir = true;
    } catch (error) {
      if (!isPermError(error)) throw error;
    }

    const dirAccess = writableDir
      ? resolveAccessFromStat(dirInfo)
      : resolveAccessFromTargetStats(
          targets.filter(target => path.dirname(target) === dir).flatMap(target => {
            const stat = targetStats.get(target);
            return stat?.isFile() ? [stat] : [];
          }),
        );

    add(tempRoot, `.opentv-media-${dirInfo.dev}-${dirInfo.ino}.lock`, dirAccess);
    if (writableDir) add(dir, '.opentv-media.lock', dirAccess);
  }

  // Hard links can expose the same writable file in independent directories.
  for (const [, info] of targetStats) {
    if (info.isFile() && info.nlink > 1) {
      add(tempRoot, `.opentv-media-${info.dev}-${info.ino}.lock`, resolveAccessFromStat(info));
    }
  }

  // Match legacy #1150's global UTF-16 lexicographic path order so rolling
  // upgrades between older and newer writers cannot deadlock.
  return [...byPrimary.values()].sort((a, b) => (a.primaryPath < b.primaryPath ? -1 : a.primaryPath > b.primaryPath ? 1 : 0));
}

async function acquireInProcessLock(key: string): Promise<() => void> {
  for (;;) {
    const existing = inProcessLocks.get(key);
    if (!existing) break;
    await existing;
  }
  const gate = Promise.withResolvers<void>();
  inProcessLocks.set(key, gate.promise);
  return () => {
    if (inProcessLocks.get(key) === gate.promise) inProcessLocks.delete(key);
    gate.resolve();
  };
}

export async function withMediaSaveLocks(dirs: Set<string>, targets: string[], work: () => Promise<void>) {
  const deadline = performance.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    const lockTargets = await collectLockTargets(dirs, targets);
    const held: HeldLock[] = [];
    let needExpand = false;
    try {
      for (const lockTarget of lockTargets) {
        const releaseLocal = await acquireInProcessLock(lockTarget.primaryPath);
        try {
          const osLock = await acquirePrimaryLock(lockTarget, deadline);
          held.push({
            release: async () => {
              try {
                await osLock.release();
              } finally {
                releaseLocal();
              }
            },
          });
        } catch (error) {
          releaseLocal();
          throw error;
        }
      }

      // Re-check targets in case a hard link was added while waiting for locks.
      const lockedKeys = new Set(lockTargets.map(t => t.primaryPath));
      const latestTargets = await collectLockTargets(dirs, targets);
      if (latestTargets.some(t => !lockedKeys.has(t.primaryPath))) {
        needExpand = true;
      } else {
        await work();
        return;
      }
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
    if (needExpand) {
      if (performance.now() >= deadline) throw busyError();
      await delay(POLL_MS);
    }
  }
}
