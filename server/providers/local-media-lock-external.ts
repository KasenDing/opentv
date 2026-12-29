import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { lstat, mkdir, readdir, rename, rmdir } from '../projects/project-files.ts';
import {
  applyLockAccess,
  assertContainedPath,
  bestEffort,
  busyError,
  canRemoveLockDir,
  closeDb,
  exceedsPosixPathBudget,
  existingStat,
  externalHolderDirName,
  hasUnexpectedEntries,
  inspectHolderReadOnly,
  inspectJournalFile,
  isNotFound,
  isOpenTvHolderDb,
  isProcessDead,
  isSqliteBusy,
  MediaLockConflictError,
  OWNER_TABLE,
  ownerFileName,
  ownerTmpName,
  readOpenTvHolderRow,
  readOwnerFile,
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
  type LockOwner,
} from './local-media-lock-fs.ts';

const HOLDER_ALLOWED_ENTRIES = new Set(['holder.db']);
const EMPTY_ALLOWED_ENTRIES = new Set<string>();

function ownerAllowedEntries(lockDir: string): ReadonlySet<string> {
  return new Set([ownerFileName(lockDir)]);
}

export type ExternalHeldLock = { release: () => Promise<void> };
export type ExternalSlotOutcome =
  | { status: 'acquired'; lock: ExternalHeldLock }
  | { status: 'busy' | 'retry' | 'foreign' }
  | { status: 'blocked'; error: unknown };

export function isRenameCollision(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOTDIR' || code === 'EISDIR' || code === 'EPERM' || code === 'EACCES';
}

export async function cleanupStageDir(stageDir: string, db?: DatabaseSync) {
  if (db) closeDb(db);
  await bestEffort(() => unlinkInDir(stageDir, 'owner.json'));
  await bestEffort(() => unlinkInDir(stageDir, 'o'));
  await bestEffort(() => unlinkInDir(stageDir, 'holder.db'));
  await bestEffort(() => rmdirIfEmpty(stageDir));
}

async function cleanupHolderDirAfterClose(holderDir: string, holderStat: Stats) {
  const holderPath = assertContainedPath(holderDir, path.join(holderDir, 'holder.db'));
  for (let attempt = 0; attempt < 10; attempt++) {
    if (await hasUnexpectedEntries(holderDir, HOLDER_ALLOWED_ENTRIES)) return;
    if (!sameFile(holderStat, await existingStat(holderPath))) return;
    try {
      await unlinkInDir(holderDir, 'holder.db');
      await rmdirIfEmpty(holderDir);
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

async function releaseHolderOnly(holderDir: string, db: DatabaseSync, holderStat: Stats) {
  const holderPath = assertContainedPath(holderDir, path.join(holderDir, 'holder.db'));
  if (process.platform !== 'win32') {
    try {
      if (!sameFile(holderStat, await existingStat(holderPath))) return;
      if (!(await hasUnexpectedEntries(holderDir, HOLDER_ALLOWED_ENTRIES)) && (await canRemoveLockDir(holderDir))) {
        await unlinkInDir(holderDir, 'holder.db');
        await rmdirIfEmpty(holderDir);
      }
    } finally {
      closeDb(db);
    }
    return;
  }
  closeDb(db);
  await cleanupHolderDirAfterClose(holderDir, holderStat);
}

async function releaseExternalDirLock(
  lockDir: string,
  lockDirStat: Stats,
  holderDir: string,
  db: DatabaseSync,
  token: string,
  holderStat: Stats,
) {
  const holderPath = assertContainedPath(holderDir, path.join(holderDir, 'holder.db'));
  let removeHolderAfterClose = false;

  try {
    if (!sameFile(holderStat, await existingStat(holderPath))) return;
    await unlinkVerifiedOwnerTmp(lockDir, process.pid, token);
    const lockStillMatches = sameFile(lockDirStat, await existingStat(lockDir));
    if (lockStillMatches) {
      const otherEntries = await hasUnexpectedEntries(lockDir, ownerAllowedEntries(lockDir));
      if (otherEntries || !(await canRemoveLockDir(lockDir))) {
        // Keep owner marker pointing at unlocked holder.db when .DS_Store or
        // permissions prevent rmdir(lockDir) so later saves do not wedge.
        return;
      }
      await unlinkOwnOwnerFile(lockDir, token);
      if (await hasUnexpectedEntries(lockDir, EMPTY_ALLOWED_ENTRIES)) return;
      await rmdirIfEmpty(lockDir);
    }
    if (process.platform !== 'win32') {
      if (!(await hasUnexpectedEntries(holderDir, HOLDER_ALLOWED_ENTRIES)) && (await canRemoveLockDir(holderDir))) {
        await unlinkInDir(holderDir, 'holder.db');
        await rmdirIfEmpty(holderDir);
      }
    } else {
      removeHolderAfterClose = true;
    }
  } finally {
    closeDb(db);
  }
  if (removeHolderAfterClose) {
    await cleanupHolderDirAfterClose(holderDir, holderStat);
  }
}

async function acquireShortExternalHolder(
  parentDirStat: Stats,
  token: string,
  accessPolicy: LockAccessPolicy,
  createCommittedHolderDb: (holderPath: string, token: string) => DatabaseSync,
): Promise<{ status: 'ok'; holderDir: string; holderPath: string; db: DatabaseSync; holderStat: Stats } | { status: 'busy' | 'retry' }> {
  const { root, error: rootError } = await resolveTempLockRoot(true);
  if (!root) throw rootError ?? Object.assign(new Error('Temporary lock directory is unavailable.'), { code: 'ENOENT' });

  const holderDir = path.join(root, externalHolderDirName(parentDirStat));
  const holderPath = assertContainedPath(holderDir, path.join(holderDir, 'holder.db'));
  const holderStage = path.join(root, shortStageName(randomUUID()));
  const holderStageDb = assertContainedPath(holderStage, path.join(holderStage, 'holder.db'));

  await mkdir(holderStage, { mode: 0o700 });
  let db: DatabaseSync | undefined;
  let published = false;
  try {
    db = createCommittedHolderDb(holderStageDb, token);
    if (process.platform !== 'win32') {
      db.exec('BEGIN EXCLUSIVE');
      await applyLockAccess(holderStageDb, accessPolicy, false);
      await applyLockAccess(holderStage, accessPolicy, true);
      try {
        await rename(holderStage, holderDir);
        published = true;
      } catch (error) {
        if (!isRenameCollision(error) || !(await existingStat(holderDir))) throw error;
      }
      if (published) {
        const holderStat = await lstat(holderPath);
        const activeDb = db;
        db = undefined;
        return { status: 'ok', holderDir, holderPath, db: activeDb, holderStat };
      }
    } else {
      db.close();
      db = undefined;
      try {
        await rename(holderStage, holderDir);
        published = true;
      } catch (error) {
        if (!isRenameCollision(error) || !(await existingStat(holderDir))) throw error;
      }
      if (published) {
        const opened = tryExclusiveSqliteNoCreate(holderPath);
        if (!opened.ok) return opened.busy ? { status: 'busy' } : { status: 'retry' };
        db = opened.db;
        if (readOpenTvHolderRow(db)?.token !== token) {
          closeDb(db);
          db = undefined;
          return { status: 'retry' };
        }
        const holderStat = await lstat(holderPath);
        const activeDb = db;
        db = undefined;
        return { status: 'ok', holderDir, holderPath, db: activeDb, holderStat };
      }
    }
  } catch (error) {
    if (!published) await cleanupStageDir(holderStage, db);
    else if (db) closeDb(db);
    throw error;
  }
  await cleanupStageDir(holderStage, db);

  // Existing holderDir for this parentDirStat: wait if live, clean if empty, or take over if stale OpenTV.
  const existing = await inspectHolderReadOnly(holderPath);
  if (existing === 'busy') return { status: 'busy' };
  if (existing === 'missing') {
    await bestEffort(async () => {
      const entries = await readdir(holderDir);
      if (entries.length === 0) await rmdir(holderDir);
    });
    return { status: 'retry' };
  }
  if (existing !== 'opentv') return { status: 'retry' };

  const journal = await inspectJournalFile(`${holderPath}-journal`);
  if (journal === 'foreign' || typeof journal === 'object') return { status: 'retry' };
  const probe = tryExclusiveSqliteNoCreate(holderPath);
  if (!probe.ok) return probe.busy ? { status: 'busy' } : { status: 'retry' };
  try {
    if (!isOpenTvHolderDb(probe.db)) {
      closeDb(probe.db);
      return { status: 'retry' };
    }
    const journalNow = await inspectJournalFile(`${holderPath}-journal`);
    if (journalNow === 'foreign' || typeof journalNow === 'object') {
      closeDb(probe.db);
      return { status: 'retry' };
    }
    probe.db.prepare(`UPDATE ${OWNER_TABLE} SET token = ?, pid = ?`).run(token, process.pid);
    probe.db.exec('COMMIT');
    probe.db.exec('BEGIN EXCLUSIVE');
    const holderStat = await existingStat(holderPath);
    if (!holderStat || readOpenTvHolderRow(probe.db)?.token !== token) {
      closeDb(probe.db);
      return { status: 'retry' };
    }
    return { status: 'ok', holderDir, holderPath, db: probe.db, holderStat };
  } catch {
    // fail-open: retry acquisition if the external holder raced or disappeared.
    closeDb(probe.db);
    return { status: 'retry' };
  }
}

export async function tryCreateExternalDirLock(
  lockDir: string,
  stageDir: string,
  token: string,
  accessPolicy: LockAccessPolicy,
  createCommittedHolderDb: (holderPath: string, token: string) => DatabaseSync,
): Promise<{ status: 'acquired'; lock: ExternalHeldLock } | { status: 'exists' | 'busy' | 'retry' }> {
  const ownerName = ownerFileName(lockDir);
  const publishedOwnerPath = assertContainedPath(lockDir, path.join(lockDir, ownerName));
  const publishedTmpPath = assertContainedPath(lockDir, path.join(lockDir, ownerTmpName(lockDir, process.pid, token)));
  if (exceedsPosixPathBudget(publishedOwnerPath) || exceedsPosixPathBudget(publishedTmpPath)) {
    await cleanupStageDir(stageDir);
    throw Object.assign(new Error(`Lock path exceeds platform path limit: ${publishedOwnerPath}`), { code: 'ENAMETOOLONG' });
  }

  const stageStat = await lstat(stageDir);
  const parentDirStat = await lstat(path.dirname(lockDir));
  const acquired = await acquireShortExternalHolder(parentDirStat, token, accessPolicy, createCommittedHolderDb);
  if (acquired.status !== 'ok') {
    await cleanupStageDir(stageDir);
    return { status: acquired.status };
  }
  const { holderDir, holderPath, holderStat } = acquired;
  let db: DatabaseSync | undefined = acquired.db;
  let published = false;
  try {
    await writeOwnerFileDirect(stageDir, token, accessPolicy, holderPath, ownerName);
    await applyLockAccess(stageDir, accessPolicy, true);
    try {
      await rename(stageDir, lockDir);
      published = true;
    } catch (error) {
      if (isRenameCollision(error) && (await existingStat(lockDir))) {
        await releaseExternalDirLock(stageDir, stageStat, holderDir, db, token, holderStat);
        db = undefined;
        await cleanupStageDir(stageDir);
        return { status: 'exists' };
      }
      throw error;
    }
    const activeDb = db;
    db = undefined;
    return {
      status: 'acquired',
      lock: { release: () => releaseExternalDirLock(lockDir, stageStat, holderDir, activeDb, token, holderStat) },
    };
  } catch (error) {
    if (db) {
      await bestEffort(() => releaseExternalDirLock(published ? lockDir : stageDir, stageStat, holderDir, db!, token, holderStat));
    }
    if (!published) await cleanupStageDir(stageDir);
    throw error;
  }
}

export async function inspectExternalDirLock(
  lockDir: string,
  lockDirStat: Stats,
  owner: LockOwner & { holder: string },
  accessPolicy: LockAccessPolicy,
  createCommittedHolderDb: (holderPath: string, token: string) => DatabaseSync,
): Promise<ExternalSlotOutcome> {
  const holderPath = owner.holder;
  const holderDir = path.dirname(holderPath);
  const journalPath = `${holderPath}-journal`;
  const status = await inspectHolderReadOnly(holderPath);
  if (status === 'busy') return { status: 'busy' };
  if (typeof status === 'object') return { status: 'blocked', error: status.blocked };
  if (status === 'foreign-journal') return { status: 'foreign' };
  if (status === 'foreign' || status === 'opentv-uncommitted') return { status: 'blocked', error: busyError() };

  const ownerName = ownerFileName(lockDir);
  const allowedEntries = ownerAllowedEntries(lockDir);

  if (status === 'missing') {
    if (!isProcessDead(owner.pid)) return { status: 'busy' };
    if (await hasUnexpectedEntries(lockDir, allowedEntries)) return { status: 'busy' };

    // Serialize missing-holder recovery across all writers (even across different
    // TMPDIRs) by acquiring the destination directory's canonical external SQLite
    // holder FIRST, re-verifying lockDir & owner marker, and adopting in place so a
    // stalled cleaner can never unlink or rmdir a live replacement lock.
    const parentDirStat = await lstat(path.dirname(lockDir));
    const newToken = randomUUID();
    const acquired = await acquireShortExternalHolder(parentDirStat, newToken, accessPolicy, createCommittedHolderDb);
    if (acquired.status !== 'ok') return { status: acquired.status };

    const { holderDir: nextHolderDir, holderPath: nextHolderPath, db, holderStat } = acquired;
    try {
      const currentLockStat = await existingStat(lockDir);
      const currentOwner = await readOwnerFile(assertContainedPath(lockDir, path.join(lockDir, ownerName)));
      const unexpected = await hasUnexpectedEntries(lockDir, allowedEntries);
      if (
        !sameFile(lockDirStat, currentLockStat) ||
        unexpected ||
        typeof currentOwner !== 'object' ||
        !('token' in currentOwner) ||
        currentOwner.token !== owner.token
      ) {
        await releaseHolderOnly(nextHolderDir, db, holderStat);
        return { status: 'retry' };
      }

      await writeOwnerFile(lockDir, newToken, accessPolicy, nextHolderPath);
      return {
        status: 'acquired',
        lock: { release: () => releaseExternalDirLock(lockDir, currentLockStat, nextHolderDir, db, newToken, holderStat) },
      };
    } catch (error) {
      await bestEffort(() => releaseHolderOnly(nextHolderDir, db, holderStat));
      if (error instanceof MediaLockConflictError) return { status: 'foreign' };
      if (!(await existingStat(lockDir))) return { status: 'retry' };
      return { status: 'blocked', error };
    }
  }

  const beforeHolder = await existingStat(holderPath);
  if (!beforeHolder || !beforeHolder.isFile() || beforeHolder.nlink !== 1) return { status: 'retry' };
  const journalBefore = await inspectJournalFile(journalPath);
  if (journalBefore === 'foreign') return { status: 'foreign' };
  if (typeof journalBefore === 'object') return { status: 'blocked', error: journalBefore.blocked };

  const probe = tryExclusiveSqliteNoCreate(holderPath);
  if (!probe.ok) {
    if (probe.busy) return { status: 'busy' };
    if (!(await existingStat(holderPath)) || !(await existingStat(lockDir))) return { status: 'retry' };
    return { status: 'blocked', error: probe.error };
  }

  try {
    const afterHolder = await existingStat(holderPath);
    const holderRow = readOpenTvHolderRow(probe.db);
    // Allow takeover whenever holder.db is verified OpenTV for this destination,
    // even if a previous crash diverged holderRow.token from owner.json.
    if (!sameFile(beforeHolder, afterHolder) || !sameFile(lockDirStat, await existingStat(lockDir)) || !holderRow) {
      closeDb(probe.db);
      return { status: 'retry' };
    }
    if ((await inspectJournalFile(journalPath)) === 'foreign') {
      closeDb(probe.db);
      return { status: 'foreign' };
    }

    await unlinkVerifiedOwnerTmp(lockDir, holderRow.pid, holderRow.token);
    await unlinkVerifiedOwnerTmp(lockDir, owner.pid, owner.token);
    const newToken = randomUUID();
    probe.db.prepare(`UPDATE ${OWNER_TABLE} SET token = ?, pid = ?`).run(newToken, process.pid);
    probe.db.exec('COMMIT');
    try {
      probe.db.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      closeDb(probe.db);
      return isSqliteBusy(error) ? { status: 'busy' } : { status: 'retry' };
    }
    const confirmedHolder = await existingStat(holderPath);
    if (!sameFile(beforeHolder, confirmedHolder) || readOpenTvHolderRow(probe.db)?.token !== newToken) {
      closeDb(probe.db);
      return { status: 'retry' };
    }
    await writeOwnerFile(lockDir, newToken, accessPolicy, holderPath);
    return {
      status: 'acquired',
      lock: { release: () => releaseExternalDirLock(lockDir, lockDirStat, holderDir, probe.db, newToken, confirmedHolder) },
    };
  } catch (error) {
    closeDb(probe.db);
    if (error instanceof MediaLockConflictError) return { status: 'foreign' };
    if (!(await existingStat(lockDir))) return { status: 'retry' };
    return { status: 'blocked', error };
  }
}
