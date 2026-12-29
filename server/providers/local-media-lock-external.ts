import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { lstat, mkdir, rename } from '../projects/project-files.ts';
import {
  applyLockAccess,
  assertContainedPath,
  bestEffort,
  busyError,
  canRemoveLockDir,
  closeDb,
  existingStat,
  externalHolderDirName,
  hasUnexpectedEntries,
  inspectHolderReadOnly,
  inspectJournalFile,
  isOpenTvHolderDb,
  isProcessDead,
  isSqliteBusy,
  OWNER_TABLE,
  readOpenTvHolderRow,
  rmdirIfEmpty,
  sameFile,
  shortHolderRoot,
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
const OWNER_ALLOWED_ENTRIES = new Set(['owner.json']);
const EMPTY_ALLOWED_ENTRIES = new Set<string>();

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
  await bestEffort(() => unlinkInDir(stageDir, 'holder.db'));
  await bestEffort(() => rmdirIfEmpty(stageDir));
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

  try {
    if (!sameFile(holderStat, await existingStat(holderPath))) return;
    await unlinkVerifiedOwnerTmp(lockDir, process.pid, token);
    const lockStillMatches = sameFile(lockDirStat, await existingStat(lockDir));
    if (lockStillMatches) {
      const otherEntries = await hasUnexpectedEntries(lockDir, OWNER_ALLOWED_ENTRIES);
      if (otherEntries || !(await canRemoveLockDir(lockDir))) {
        // Keep owner.json pointing at unlocked holder.db when .DS_Store or
        // permissions prevent rmdir(lockDir) so later saves do not wedge.
        return;
      }
      await unlinkOwnOwnerFile(lockDir, token);
      if (await hasUnexpectedEntries(lockDir, EMPTY_ALLOWED_ENTRIES)) return;
      await rmdirIfEmpty(lockDir);
    }
    if (!(await hasUnexpectedEntries(holderDir, HOLDER_ALLOWED_ENTRIES)) && (await canRemoveLockDir(holderDir))) {
      await unlinkInDir(holderDir, 'holder.db');
      await rmdirIfEmpty(holderDir);
    }
  } finally {
    closeDb(db);
  }
}

async function acquireShortExternalHolder(
  stageStat: Stats,
  token: string,
  accessPolicy: LockAccessPolicy,
  createCommittedHolderDb: (holderPath: string, token: string) => DatabaseSync,
): Promise<{ status: 'ok'; holderDir: string; holderPath: string; db: DatabaseSync; holderStat: Stats } | { status: 'retry' }> {
  const holderDir = path.join(shortHolderRoot(), externalHolderDirName(stageStat));
  const holderPath = assertContainedPath(holderDir, path.join(holderDir, 'holder.db'));
  const holderStage = path.join(shortHolderRoot(), shortStageName(randomUUID()));
  const holderStageDb = assertContainedPath(holderStage, path.join(holderStage, 'holder.db'));

  await mkdir(holderStage, { mode: 0o700 });
  let db: DatabaseSync | undefined;
  try {
    db = createCommittedHolderDb(holderStageDb, token);
    db.exec('BEGIN EXCLUSIVE');
    await applyLockAccess(holderStageDb, accessPolicy, false);
    await applyLockAccess(holderStage, accessPolicy, true);
    try {
      await rename(holderStage, holderDir);
      const holderStat = await lstat(holderPath);
      const activeDb = db;
      db = undefined;
      return { status: 'ok', holderDir, holderPath, db: activeDb, holderStat };
    } catch (error) {
      if (!isRenameCollision(error) || !(await existingStat(holderDir))) throw error;
    }
  } catch (error) {
    await cleanupStageDir(holderStage, db);
    throw error;
  }
  await cleanupStageDir(holderStage, db);

  // Recycled inode left a stale external holder dir; recover only if verified OpenTV.
  const existing = await inspectHolderReadOnly(holderPath);
  if (existing !== 'opentv') return { status: 'retry' };
  const journal = await inspectJournalFile(`${holderPath}-journal`);
  if (journal === 'foreign' || typeof journal === 'object') return { status: 'retry' };
  const probe = tryExclusiveSqliteNoCreate(holderPath);
  if (!probe.ok) return { status: 'retry' };
  try {
    if (!isOpenTvHolderDb(probe.db) || (await inspectJournalFile(`${holderPath}-journal`)) !== 'missing') {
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
    // fail-open: retry acquisition if the recycled external holder raced or disappeared.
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
): Promise<{ status: 'acquired'; lock: ExternalHeldLock } | { status: 'exists' | 'retry' }> {
  const stageStat = await lstat(stageDir);
  const acquired = await acquireShortExternalHolder(stageStat, token, accessPolicy, createCommittedHolderDb);
  if (acquired.status === 'retry') {
    await cleanupStageDir(stageDir);
    return { status: 'retry' };
  }
  const { holderDir, holderPath, holderStat } = acquired;
  let db: DatabaseSync | undefined = acquired.db;
  let published = false;
  try {
    await writeOwnerFileDirect(stageDir, token, accessPolicy, holderPath);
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
): Promise<ExternalSlotOutcome> {
  const holderPath = owner.holder;
  const holderDir = path.dirname(holderPath);
  const journalPath = `${holderPath}-journal`;
  const status = await inspectHolderReadOnly(holderPath);
  if (status === 'busy') return { status: 'busy' };
  if (typeof status === 'object') return { status: 'blocked', error: status.blocked };
  if (status === 'foreign-journal') return { status: 'foreign' };
  if (status === 'foreign' || status === 'opentv-uncommitted') return { status: 'blocked', error: busyError() };

  if (status === 'missing') {
    if (!isProcessDead(owner.pid)) return { status: 'busy' };
    // A dead verified OpenTV long-path owner whose temporary holder was removed
    // (e.g. by OS temp cleanup) can be superseded cleanly if no unknown files exist.
    if (await hasUnexpectedEntries(lockDir, OWNER_ALLOWED_ENTRIES)) return { status: 'busy' };
    if (!sameFile(lockDirStat, await existingStat(lockDir))) return { status: 'retry' };
    await unlinkOwnOwnerFile(lockDir, owner.token);
    await rmdirIfEmpty(lockDir);
    return { status: 'retry' };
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
    // Allow takeover whenever holder.db is verified OpenTV for this exact (dev, ino),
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
    if (!(await existingStat(lockDir))) return { status: 'retry' };
    return { status: 'blocked', error };
  }
}
