import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { lstat, mkdir, readdir, rename, rmdir } from '../projects/project-files.ts';
import {
  cleanupStageDir,
  inspectExternalDirLock,
  isRenameCollision,
  tryCreateExternalDirLock,
} from './local-media-lock-external.ts';
import {
  applyLockAccess,
  assertContainedPath,
  bestEffort,
  busyError,
  canRemoveLockDir,
  closeDb,
  exceedsPosixPathBudget,
  exceedsSqlitePathLimit,
  existingStat,
  foreignLockError,
  hasUnexpectedEntries,
  INIT_DB_RE,
  inspectHolderReadOnly,
  inspectJournalFile,
  isIncidentalMetadataEntry,
  isNotFound,
  isOpenTvHolderDb,
  isPermError,
  isProcessDead,
  isSqliteBusy,
  isValidExternalHolderPath,
  MediaLockConflictError,
  OWNER_KIND,
  OWNER_TABLE,
  ownerFileName,
  parseEncodedPid,
  readOpenTvHolderRow,
  readOwnerFile,
  readSqliteDeleteHeader,
  resolveAccessFromStat,
  resolveAccessFromTargetStats,
  resolveTempLockRoot,
  rmdirIfEmpty,
  sameFile,
  shortStageName,
  tryExclusiveSqliteNoCreate,
  unlinkInDir,
  unlinkOwnOwnerFile,
  unlinkVerifiedOwnerTmp,
  writeOwnerFile,
  writeOwnerFileDirect,
  type LockAccessPolicy,
} from './local-media-lock-fs.ts';

const LOCK_TIMEOUT_MS = 15_000;
const POLL_MS = 25;
const HOLDER_ALLOWED_ENTRIES = new Set(['holder.db']);

type HeldLock = { release: () => Promise<void> };
type LockTarget = { primaryPath: string; access: LockAccessPolicy };
type SlotOutcome =
  | { status: 'acquired'; lock: HeldLock }
  | { status: 'busy' | 'retry' | 'foreign' }
  | { status: 'blocked'; error: unknown };

const inProcessLocks = new Map<string, Promise<void>>();

async function releaseDirLock(lockDir: string, db: DatabaseSync, token: string, holderStat: Stats) {
  const holderPath = assertContainedPath(lockDir, path.join(lockDir, 'holder.db'));
  const ownerPath = assertContainedPath(lockDir, path.join(lockDir, 'owner.json'));

  if (process.platform !== 'win32') {
    try {
      const currentHolder = await existingStat(holderPath);
      if (!sameFile(holderStat, currentHolder)) return;
      await unlinkVerifiedOwnerTmp(lockDir, process.pid, token);
      await unlinkOwnOwnerFile(lockDir, token);
      // Keep unlocked holder.db in place if ANY unexpected entry (such as .DS_Store,
      // a foreign holder.db-journal, or replacement owner.json) or sticky-parent
      // permissions prevent clean removal. Never unlink an unverified journal.
      if ((await hasUnexpectedEntries(lockDir, HOLDER_ALLOWED_ENTRIES)) || !(await canRemoveLockDir(lockDir))) return;
      await unlinkInDir(lockDir, 'holder.db');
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
      await unlinkVerifiedOwnerTmp(lockDir, process.pid, token);
      await unlinkOwnOwnerFile(lockDir, token);
      keepHolder = await hasUnexpectedEntries(lockDir, HOLDER_ALLOWED_ENTRIES);
    }
  } finally {
    closeDb(db);
  }
  if (keepHolder) return;

  for (let attempt = 0; attempt < 10; attempt++) {
    if (await existingStat(ownerPath)) return;
    if (await hasUnexpectedEntries(lockDir, HOLDER_ALLOWED_ENTRIES)) return;
    if (!sameFile(holderStat, await existingStat(holderPath))) return;
    try {
      await unlinkInDir(lockDir, 'holder.db');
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

function createCommittedHolderDb(holderPath: string, token: string): DatabaseSync {
  const db = new DatabaseSync(holderPath);
  try {
    db.exec(`PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE; CREATE TABLE ${OWNER_TABLE} (kind TEXT NOT NULL, version INTEGER NOT NULL, token TEXT NOT NULL, pid INTEGER NOT NULL)`);
    db.prepare(`INSERT INTO ${OWNER_TABLE} (kind, version, token, pid) VALUES (?, ?, ?, ?)`).run(OWNER_KIND, 1, token, process.pid);
    db.exec('COMMIT');
    return db;
  } catch (error) {
    closeDb(db);
    throw error;
  }
}

// Initialize new locks inside a private staging directory and publish atomically
// via rename(stageDir, lockDir): zero empty-dir window, zero uninitialized .init
// inside lockDir, and atomic POSIX replacement of abandoned empty lock dirs.
async function tryCreateNewDirLock(
  lockDir: string,
  accessPolicy: LockAccessPolicy,
): Promise<{ status: 'acquired'; lock: HeldLock } | { status: 'exists' | 'busy' | 'retry' }> {
  if (exceedsPosixPathBudget(lockDir)) {
    throw Object.assign(new Error(`Lock path exceeds platform path limit: ${lockDir}`), { code: 'ENAMETOOLONG' });
  }
  const token = randomUUID();
  const stageDir = path.join(path.dirname(lockDir), shortStageName(token));
  await mkdir(stageDir, { mode: 0o700 });

  const stageHolderPath = assertContainedPath(stageDir, path.join(stageDir, 'holder.db'));
  const publishedHolderPath = assertContainedPath(lockDir, path.join(lockDir, 'holder.db'));
  if (exceedsSqlitePathLimit(stageHolderPath) || exceedsSqlitePathLimit(publishedHolderPath)) {
    return tryCreateExternalDirLock(lockDir, stageDir, token, accessPolicy, createCommittedHolderDb);
  }

  let db: DatabaseSync | undefined;
  let published = false;
  let holderStat: Stats | undefined;
  try {
    db = createCommittedHolderDb(stageHolderPath, token);
    await writeOwnerFileDirect(stageDir, token, accessPolicy);

    if (process.platform !== 'win32') {
      db.exec('BEGIN EXCLUSIVE');
      await applyLockAccess(stageHolderPath, accessPolicy, false);
      await applyLockAccess(stageDir, accessPolicy, true);
      try {
        await rename(stageDir, lockDir);
        published = true;
      } catch (error) {
        if (isRenameCollision(error) && (await existingStat(lockDir))) {
          await cleanupStageDir(stageDir, db);
          db = undefined;
          return { status: 'exists' };
        }
        throw error;
      }
      holderStat = await lstat(assertContainedPath(lockDir, path.join(lockDir, 'holder.db')));
    } else {
      db.close();
      db = undefined;
      try {
        await rename(stageDir, lockDir);
        published = true;
      } catch (error) {
        if (isRenameCollision(error) && (await existingStat(lockDir))) {
          await cleanupStageDir(stageDir);
          return { status: 'exists' };
        }
        throw error;
      }
      const holderPath = assertContainedPath(lockDir, path.join(lockDir, 'holder.db'));
      const opened = tryExclusiveSqliteNoCreate(holderPath);
      if (!opened.ok) return { status: 'retry' };
      db = opened.db;
      if (readOpenTvHolderRow(db)?.token !== token) {
        closeDb(db);
        db = undefined;
        return { status: 'retry' };
      }
      holderStat = await lstat(holderPath);
    }

    const activeDb = db;
    const activeStat = holderStat;
    db = undefined;
    return { status: 'acquired', lock: { release: () => releaseDirLock(lockDir, activeDb, token, activeStat) } };
  } catch (error) {
    if (published && db && holderStat) {
      await bestEffort(() => releaseDirLock(lockDir, db!, token, holderStat!));
    } else if (!published) {
      await cleanupStageDir(stageDir, db);
    } else if (db) {
      closeDb(db);
    }
    throw error;
  }
}

async function tryTakeOverHolder(lockDir: string, accessPolicy: LockAccessPolicy): Promise<SlotOutcome> {
  const holderPath = assertContainedPath(lockDir, path.join(lockDir, 'holder.db'));
  const journalPath = `${holderPath}-journal`;
  const ownerPath = assertContainedPath(lockDir, path.join(lockDir, 'owner.json'));
  const beforeHolder = await existingStat(holderPath);
  if (!beforeHolder) return { status: 'retry' };
  if (!beforeHolder.isFile() || beforeHolder.nlink !== 1) return { status: 'blocked', error: busyError() };

  // Never open holder.db RW when an unrelated holder.db-journal sits beside it.
  const journalBefore = await inspectJournalFile(journalPath);
  if (journalBefore === 'foreign') return { status: 'foreign' };
  if (typeof journalBefore === 'object') return { status: 'blocked', error: journalBefore.blocked };

  const header = await readSqliteDeleteHeader(holderPath);
  if (header === 'missing') return { status: 'retry' };
  if (typeof header === 'object') {
    if (!(await existingStat(holderPath))) return { status: 'retry' };
    return { status: 'blocked', error: header.blocked };
  }
  if (header === 'not-sqlite') return { status: 'blocked', error: busyError() };

  const probe = tryExclusiveSqliteNoCreate(holderPath);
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
    const prevOwner = readOpenTvHolderRow(probe.db);
    if (!prevOwner) {
      closeDb(probe.db);
      return { status: 'blocked', error: busyError() };
    }

    // Re-check before UPDATE/COMMIT so a foreign journal dropped concurrently is never touched.
    const journalNow = await inspectJournalFile(journalPath);
    if (journalNow === 'foreign') {
      closeDb(probe.db);
      return { status: 'foreign' };
    }
    if (typeof journalNow === 'object') {
      closeDb(probe.db);
      return { status: 'blocked', error: journalNow.blocked };
    }

    await unlinkVerifiedOwnerTmp(lockDir, prevOwner.pid, prevOwner.token);

    const newToken = randomUUID();
    probe.db.prepare(`UPDATE ${OWNER_TABLE} SET token = ?, pid = ?`).run(newToken, process.pid);
    probe.db.exec('COMMIT');
    try {
      probe.db.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      closeDb(probe.db);
      if (isSqliteBusy(error)) return { status: 'busy' };
      if (!(await existingStat(holderPath)) || !(await existingStat(lockDir))) return { status: 'retry' };
      return { status: 'blocked', error };
    }

    const confirmedHolder = await existingStat(holderPath);
    if (!sameFile(beforeHolder, confirmedHolder) || readOpenTvHolderRow(probe.db)?.token !== newToken) {
      closeDb(probe.db);
      return { status: 'retry' };
    }

    const currentOwner = await readOwnerFile(ownerPath);
    if (currentOwner === 'missing' || (typeof currentOwner === 'object' && 'token' in currentOwner)) {
      // Never overwrite an unrelated replacement owner.json.
      await writeOwnerFile(lockDir, newToken, accessPolicy);
    }

    return {
      status: 'acquired',
      lock: { release: () => releaseDirLock(lockDir, probe.db, newToken, confirmedHolder) },
    };
  } catch (error) {
    closeDb(probe.db);
    if (error instanceof MediaLockConflictError) return { status: 'foreign' };
    if (!(await existingStat(lockDir))) return { status: 'retry' };
    return { status: 'blocked', error };
  }
}

async function tryCleanVerifiedInitDb(
  lockDir: string,
  entry: string,
): Promise<'cleaned' | 'busy' | 'retry' | 'foreign' | { blocked: unknown }> {
  const initPath = assertContainedPath(lockDir, path.join(lockDir, entry));
  const before = await existingStat(initPath);
  if (!before) return 'retry';
  if (!before.isFile() || before.nlink !== 1) return 'foreign';

  const creatorPid = parseEncodedPid(entry, INIT_DB_RE);
  if (creatorPid !== undefined && !isProcessDead(creatorPid)) return 'busy';

  const status = await inspectHolderReadOnly(initPath);
  if (status === 'missing') return 'retry';
  if (status === 'busy') return 'busy';
  if (typeof status === 'object') return status;
  if (status === 'foreign' || status === 'foreign-journal') return 'foreign';

  const journalName = `${entry}-journal`;
  const journalStatus = await inspectJournalFile(assertContainedPath(lockDir, path.join(lockDir, journalName)));
  if (journalStatus === 'foreign') return 'foreign';
  if (typeof journalStatus === 'object') return journalStatus;

  const probe = tryExclusiveSqliteNoCreate(initPath);
  if (!probe.ok) {
    if (probe.busy) return 'busy';
    if (!(await existingStat(initPath))) return 'retry';
    return { blocked: probe.error };
  }
  try {
    const after = await existingStat(initPath);
    if (!sameFile(before, after)) return 'retry';
    if (status === 'opentv' && !isOpenTvHolderDb(probe.db)) return 'retry';
    if (process.platform !== 'win32') {
      await unlinkInDir(lockDir, entry);
      if (journalStatus === 'sqlite-hot-journal' || journalStatus === 'sqlite-zeroed-journal') {
        await unlinkInDir(lockDir, journalName);
      }
      await rmdirIfEmpty(lockDir);
      return 'cleaned';
    }
  } finally {
    closeDb(probe.db);
  }
  if (sameFile(before, await existingStat(initPath))) {
    await bestEffort(() => unlinkInDir(lockDir, entry));
    if (journalStatus === 'sqlite-hot-journal' || journalStatus === 'sqlite-zeroed-journal') {
      await bestEffort(() => unlinkInDir(lockDir, journalName));
    }
    await bestEffort(() => rmdirIfEmpty(lockDir));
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

  // Because new locks publish atomically via rename(stageDir, lockDir), a truly
  // empty .opentv-media.lock directory is an abandoned legacy (#1150) lock.
  // On POSIX, rename(stageDir, lockDir) atomically replaces an empty directory
  // (failing with ENOTEMPTY if populated concurrently); on Windows, rmdir safely.
  if (entries.length === 0) {
    if (process.platform !== 'win32') {
      if (!(await canRemoveLockDir(lockDir))) {
        return { status: 'blocked', error: Object.assign(new Error('Cannot replace another user\'s empty lock directory.'), { code: 'EACCES' }) };
      }
      const replaced = await tryCreateNewDirLock(lockDir, accessPolicy);
      if (replaced.status === 'acquired') return replaced;
      return { status: 'retry' };
    }
    try {
      await rmdir(lockDir);
      return { status: 'retry' };
    } catch (error) {
      if (isNotFound(error)) return { status: 'retry' };
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOTEMPTY' || code === 'EEXIST') return { status: 'retry' };
      return { status: 'blocked', error };
    }
  }

  // Unmarked directories containing incidental OS metadata (.DS_Store, Thumbs.db,
  // desktop.ini, ._*) are preserved and waited on without deleting metadata.
  const substantiveEntries = entries.filter(entry => !isIncidentalMetadataEntry(entry));
  if (substantiveEntries.length === 0) return { status: 'busy' };

  // Check holder.db liveness and ownership BEFORE owner marker so a corrupted or
  // replaced owner.json can never make an active holder look unrelated.
  const ownerName = ownerFileName(lockDir);
  const ownerPath = assertContainedPath(lockDir, path.join(lockDir, ownerName));
  if (substantiveEntries.includes('holder.db')) {
    const holderPath = assertContainedPath(lockDir, path.join(lockDir, 'holder.db'));
    const holderStatus = await inspectHolderReadOnly(holderPath);
    if (holderStatus === 'missing') return { status: 'retry' };
    if (holderStatus === 'busy') return { status: 'busy' };
    if (typeof holderStatus === 'object') return { status: 'blocked', error: holderStatus.blocked };
    if (holderStatus === 'foreign-journal') return { status: 'foreign' };
    if (holderStatus === 'opentv') return tryTakeOverHolder(lockDir, accessPolicy);

    const owner = await readOwnerFile(ownerPath);
    if (typeof owner === 'object' && 'blocked' in owner) return { status: 'blocked', error: owner.blocked };
    if (owner !== 'missing' && owner !== 'foreign') return { status: 'blocked', error: busyError() };
    return { status: 'foreign' };
  }

  // Long-path external SQLite holder linked from owner marker (verified by dev/ino).
  if (substantiveEntries.includes(ownerName)) {
    const owner = await readOwnerFile(ownerPath);
    if (typeof owner === 'object' && 'blocked' in owner) return { status: 'blocked', error: owner.blocked };
    const parentDirStat = await existingStat(path.dirname(lockDir));
    if (owner !== 'missing' && owner !== 'foreign' && owner.holder && isValidExternalHolderPath(owner.holder, info, parentDirStat)) {
      return inspectExternalDirLock(lockDir, info, { ...owner, holder: owner.holder }, accessPolicy, createCommittedHolderDb);
    }
    if (substantiveEntries.length === 1) {
      if (owner === 'missing') return { status: 'retry' };
      if (owner === 'foreign') return { status: 'foreign' };
      return { status: 'busy' };
    }
  }

  // Without holder.db, inspect ALL entries holistically before touching anything.
  const initDbs = substantiveEntries.filter(entry => INIT_DB_RE.test(entry));
  if (initDbs.length > 0) {
    const allowedInit = new Set(initDbs.flatMap(name => [name, `${name}-journal`]));
    if (substantiveEntries.every(entry => allowedInit.has(entry))) {
      const cleaned = await tryCleanVerifiedInitDb(lockDir, initDbs[0]);
      if (typeof cleaned === 'object') return { status: 'blocked', error: cleaned.blocked };
      if (cleaned === 'busy') return { status: 'busy' };
      if (cleaned === 'foreign') return { status: 'foreign' };
      return { status: 'retry' };
    }
  }

  return { status: 'foreign' };
}

async function acquirePrimaryLock(target: LockTarget, deadline: number): Promise<HeldLock> {
  const { primaryPath, access } = target;
  let lastBlocked: unknown;

  for (;;) {
    let outcome: SlotOutcome | undefined;
    if (!(await existingStat(primaryPath))) {
      const attempt = await tryCreateNewDirLock(primaryPath, access);
      if (attempt.status === 'acquired') return attempt.lock;
      if (attempt.status === 'exists') outcome = await inspectExistingDirLock(primaryPath, access);
    } else {
      outcome = await inspectExistingDirLock(primaryPath, access);
    }

    if (outcome) {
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
  const { root: tempRoot, error: tempRootError } = await resolveTempLockRoot(false);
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

    if (tempRoot) {
      add(tempRoot, `.opentv-media-${dirInfo.dev}-${dirInfo.ino}.lock`, dirAccess);
    } else if (!writableDir) {
      // Non-writable destination directories cannot host a directory-local lock;
      // refuse uncoordinated writes when no temporary lock root is usable.
      throw tempRootError ?? Object.assign(new Error('Temporary lock directory is unavailable.'), { code: 'ENOENT' });
    }
    if (writableDir) add(dir, '.opentv-media.lock', dirAccess);
  }

  // Hard links can expose the same writable file in independent directories.
  for (const [, info] of targetStats) {
    if (info.isFile() && info.nlink > 1) {
      if (!tempRoot) {
        throw tempRootError ?? Object.assign(new Error('Temporary lock directory is unavailable.'), { code: 'ENOENT' });
      }
      add(tempRoot, `.opentv-media-${info.dev}-${info.ino}.lock`, resolveAccessFromStat(info));
    }
  }

  // Global UTF-16 lexicographic path order prevents cross-process deadlocks.
  return [...byPrimary.values()].sort((a, b) => (a.primaryPath < b.primaryPath ? -1 : a.primaryPath > b.primaryPath ? 1 : 0));
}

async function acquireInProcessLock(key: string, deadline: number): Promise<() => void> {
  for (;;) {
    const existing = inProcessLocks.get(key);
    if (!existing) break;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw busyError();
    const controller = new AbortController();
    try {
      const winner = await Promise.race([
        existing.then(() => 'released' as const),
        delay(remaining, 'timeout' as const, { signal: controller.signal }),
      ]);
      if (winner === 'timeout') throw busyError();
    } finally {
      controller.abort();
    }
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
        const releaseLocal = await acquireInProcessLock(lockTarget.primaryPath, deadline);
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
