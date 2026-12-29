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
  closeDb,
  exceedsSqlitePathLimit,
  existingStat,
  externalHolderDirName,
  foreignLockError,
  hasUnexpectedEntries,
  INIT_DB_RE,
  inspectHolderReadOnly,
  isIncidentalMetadataEntry,
  isNotFound,
  isOpenTvHolderDb,
  isPermError,
  isProcessDead,
  isSqliteBusy,
  isValidExternalHolderPath,
  OWNER_KIND,
  OWNER_TABLE,
  parseEncodedPid,
  readOpenTvHolderRow,
  readOwnerFile,
  readSqliteDeleteHeader,
  resolveAccessFromStat,
  resolveAccessFromTargetStats,
  rmdirIfEmpty,
  sameFile,
  shortHolderRoot,
  tryExclusiveSqliteNoCreate,
  unlinkIfPresent,
  unlinkOwnOwnerFile,
  unlinkVerifiedOwnerTmp,
  writeOwnerFile,
  type LockAccessPolicy,
  type LockOwner,
} from './local-media-lock-fs.ts';

const LOCK_TIMEOUT_MS = 15_000;
const POLL_MS = 25;
const HOLDER_ALLOWED_ENTRIES = new Set(['holder.db', 'holder.db-journal']);
const EMPTY_ALLOWED_ENTRIES = new Set<string>();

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
  const journalPath = `${holderPath}-journal`;

  if (process.platform !== 'win32') {
    try {
      const currentHolder = await existingStat(holderPath);
      if (!sameFile(holderStat, currentHolder)) return;
      await unlinkVerifiedOwnerTmp(lockDir, process.pid, token);
      await unlinkOwnOwnerFile(ownerPath, token);
      // Keep unlocked holder.db in place if unknown entries (such as .DS_Store or
      // a foreign replacement owner.json) or sticky-parent permissions prevent
      // removing lockDir, so later saves do not see an unmarked busy directory.
      if ((await hasUnexpectedEntries(lockDir, HOLDER_ALLOWED_ENTRIES)) || !(await canRemoveLockDir(lockDir))) return;
      await unlinkIfPresent(journalPath);
      await unlinkIfPresent(holderPath);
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
      await unlinkOwnOwnerFile(ownerPath, token);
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
      await unlinkIfPresent(journalPath);
      await unlinkIfPresent(holderPath);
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

async function initHolderInDir(
  holderDir: string,
  token: string,
  accessPolicy: LockAccessPolicy,
): Promise<{ status: 'ok'; db: DatabaseSync; holderStat: Stats } | { status: 'retry' }> {
  const initPath = path.join(holderDir, `.init-${process.pid}-${token}.db`);
  const initJournal = `${initPath}-journal`;
  const holderPath = path.join(holderDir, 'holder.db');
  let db: DatabaseSync | undefined;

  try {
    // Synchronously initialize and commit OpenTV ownership inside the 0o700 dir
    // so there are zero extra awaits before .init exists with positive ownership.
    db = new DatabaseSync(initPath);
    db.exec(`PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE; CREATE TABLE ${OWNER_TABLE} (kind TEXT NOT NULL, version INTEGER NOT NULL, token TEXT NOT NULL, pid INTEGER NOT NULL)`);
    db.prepare(`INSERT INTO ${OWNER_TABLE} (kind, version, token, pid) VALUES (?, ?, ?, ?)`).run(OWNER_KIND, 1, token, process.pid);
    db.exec('COMMIT');

    if (process.platform !== 'win32') {
      // Acquire the kernel exclusive lock BEFORE atomic rename or widening dir
      // permissions so holder.db never exists without ownership and an OS lock.
      db.exec('BEGIN EXCLUSIVE');
      await applyLockAccess(initPath, accessPolicy, false);
      await applyLockAccess(holderDir, accessPolicy, true);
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
      const holderStat = await lstat(holderPath);
      const activeDb = db;
      db = undefined;
      return { status: 'ok', db: activeDb, holderStat };
    }

    db.close();
    db = undefined;
    try {
      await rename(initPath, holderPath);
    } catch (error) {
      if (isNotFound(error)) return { status: 'retry' };
      throw error;
    }
    const opened = tryExclusiveSqliteNoCreate(holderPath);
    if (!opened.ok) return { status: 'retry' };
    db = opened.db;
    if (readOpenTvHolderRow(db)?.token !== token) {
      closeDb(db);
      db = undefined;
      return { status: 'retry' };
    }
    const holderStat = await lstat(holderPath);
    const activeDb = db;
    db = undefined;
    return { status: 'ok', db: activeDb, holderStat };
  } catch (error) {
    if (db) closeDb(db);
    await bestEffort(() => unlinkIfPresent(initPath));
    await bestEffort(() => unlinkIfPresent(initJournal));
    throw error;
  }
}

async function releaseExternalDirLock(
  lockDir: string,
  lockDirStat: Stats,
  holderDir: string,
  db: DatabaseSync,
  token: string,
  holderStat: Stats,
) {
  const ownerPath = path.join(lockDir, 'owner.json');
  const holderPath = path.join(holderDir, 'holder.db');
  const journalPath = `${holderPath}-journal`;

  try {
    if (!sameFile(holderStat, await existingStat(holderPath))) return;
    await unlinkVerifiedOwnerTmp(lockDir, process.pid, token);
    const lockStillMatches = sameFile(lockDirStat, await existingStat(lockDir));
    if (lockStillMatches) {
      const otherEntries = await hasUnexpectedEntries(lockDir, new Set(['owner.json']));
      const removableLockDir = !otherEntries && (await canRemoveLockDir(lockDir));
      if (!removableLockDir) {
        // Keep owner.json pointing at unlocked holder.db when .DS_Store or
        // permissions prevent rmdir(lockDir) so later saves do not see an unmarked dir.
        return;
      }
      await unlinkOwnOwnerFile(ownerPath, token);
      if (await hasUnexpectedEntries(lockDir, EMPTY_ALLOWED_ENTRIES)) return;
      await rmdirIfEmpty(lockDir);
    }
    if (await canRemoveLockDir(holderDir)) {
      await unlinkIfPresent(journalPath);
      await unlinkIfPresent(holderPath);
      await rmdirIfEmpty(holderDir);
    }
  } finally {
    closeDb(db);
  }
}

async function initExternalDirLock(
  lockDir: string,
  accessPolicy: LockAccessPolicy,
): Promise<{ status: 'acquired'; lock: HeldLock } | { status: 'retry' }> {
  const lockDirStat = await lstat(lockDir);
  const holderDir = path.join(shortHolderRoot(), externalHolderDirName(lockDirStat));
  const holderPath = path.join(holderDir, 'holder.db');
  const token = randomUUID();
  let db: DatabaseSync | undefined;
  let holderStat: Stats | undefined;

  try {
    let createdHolderDir = false;
    try {
      await mkdir(holderDir, { mode: 0o700 });
      createdHolderDir = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    if (createdHolderDir) {
      const initialized = await initHolderInDir(holderDir, token, accessPolicy);
      if (initialized.status === 'retry') {
        await bestEffort(() => rmdirIfEmpty(holderDir));
        await bestEffort(() => rmdirIfEmpty(lockDir));
        return { status: 'retry' };
      }
      db = initialized.db;
      holderStat = initialized.holderStat;
    } else {
      // Recycled inode left a stale external holder dir; recover only if verified OpenTV.
      const existing = await inspectHolderReadOnly(holderPath);
      if (existing !== 'opentv') {
        await bestEffort(() => rmdirIfEmpty(lockDir));
        return { status: 'retry' };
      }
      const probe = tryExclusiveSqliteNoCreate(holderPath);
      if (!probe.ok) {
        await bestEffort(() => rmdirIfEmpty(lockDir));
        return { status: 'retry' };
      }
      db = probe.db;
      if (!isOpenTvHolderDb(db)) {
        closeDb(db);
        db = undefined;
        await bestEffort(() => rmdirIfEmpty(lockDir));
        return { status: 'retry' };
      }
      db.prepare(`UPDATE ${OWNER_TABLE} SET token = ?, pid = ?`).run(token, process.pid);
      db.exec('COMMIT');
      db.exec('BEGIN EXCLUSIVE');
      holderStat = await existingStat(holderPath);
      if (!holderStat || readOpenTvHolderRow(db)?.token !== token) {
        closeDb(db);
        db = undefined;
        await bestEffort(() => rmdirIfEmpty(lockDir));
        return { status: 'retry' };
      }
    }

    await applyLockAccess(lockDir, accessPolicy, true);
    await writeOwnerFile(lockDir, token, accessPolicy, holderPath);
    const activeDb = db;
    const activeStat = holderStat;
    db = undefined;
    return {
      status: 'acquired',
      lock: { release: () => releaseExternalDirLock(lockDir, lockDirStat, holderDir, activeDb, token, activeStat) },
    };
  } catch (error) {
    if (db && holderStat) {
      await bestEffort(() => releaseExternalDirLock(lockDir, lockDirStat, holderDir, db!, token, holderStat!));
    } else {
      if (db) closeDb(db);
      await bestEffort(() => unlinkVerifiedOwnerTmp(lockDir, process.pid, token));
      await bestEffort(() => rmdirIfEmpty(lockDir));
      await bestEffort(() => rmdirIfEmpty(holderDir));
    }
    throw error;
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
  const probeInitPath = path.join(lockDir, `.init-${process.pid}-${token}.db`);
  if (exceedsSqlitePathLimit(probeInitPath)) {
    return initExternalDirLock(lockDir, accessPolicy);
  }

  let db: DatabaseSync | undefined;
  let holderStat: Stats | undefined;
  try {
    const initialized = await initHolderInDir(lockDir, token, accessPolicy);
    if (initialized.status === 'retry') {
      await bestEffort(() => rmdirIfEmpty(lockDir));
      return { status: 'retry' };
    }
    db = initialized.db;
    holderStat = initialized.holderStat;

    await writeOwnerFile(lockDir, token, accessPolicy);
    const activeDb = db;
    const activeStat = holderStat;
    db = undefined;
    return { status: 'acquired', lock: { release: () => releaseDirLock(lockDir, activeDb, token, activeStat) } };
  } catch (error) {
    if (db && holderStat) {
      await bestEffort(() => releaseDirLock(lockDir, db!, token, holderStat!));
    } else {
      if (db) closeDb(db);
      await bestEffort(() => unlinkVerifiedOwnerTmp(lockDir, process.pid, token));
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

    // Only unlink a temp marker whose exact (pid, token) matches the verified holder.db row.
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
    if (!(await existingStat(lockDir))) return { status: 'retry' };
    return { status: 'blocked', error };
  }
}

async function inspectExternalDirLock(
  lockDir: string,
  lockDirStat: Stats,
  owner: LockOwner & { holder: string },
  accessPolicy: LockAccessPolicy,
): Promise<SlotOutcome> {
  const holderPath = owner.holder;
  const holderDir = path.dirname(holderPath);
  const status = await inspectHolderReadOnly(holderPath);
  if (status === 'busy') return { status: 'busy' };
  if (typeof status === 'object') return { status: 'blocked', error: status.blocked };
  if (status === 'foreign' || status === 'opentv-uncommitted') return { status: 'blocked', error: busyError() };

  if (status === 'missing') {
    // Without a backing verified SQLite holder.db, do not delete owner.json.
    return { status: 'busy' };
  }

  const beforeHolder = await existingStat(holderPath);
  if (!beforeHolder || !beforeHolder.isFile() || beforeHolder.nlink !== 1) return { status: 'retry' };
  const probe = tryExclusiveSqliteNoCreate(holderPath);
  if (!probe.ok) {
    if (probe.busy) return { status: 'busy' };
    if (!(await existingStat(holderPath)) || !(await existingStat(lockDir))) return { status: 'retry' };
    return { status: 'blocked', error: probe.error };
  }

  try {
    const afterHolder = await existingStat(holderPath);
    const holderRow = readOpenTvHolderRow(probe.db);
    if (
      !sameFile(beforeHolder, afterHolder) ||
      !sameFile(lockDirStat, await existingStat(lockDir)) ||
      !holderRow ||
      holderRow.token !== owner.token ||
      holderRow.pid !== owner.pid
    ) {
      closeDb(probe.db);
      return { status: 'retry' };
    }

    await unlinkVerifiedOwnerTmp(lockDir, holderRow.pid, holderRow.token);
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

async function tryCleanVerifiedInitDb(
  lockDir: string,
  entry: string,
): Promise<'cleaned' | 'busy' | 'retry' | 'foreign' | { blocked: unknown }> {
  const initPath = path.join(lockDir, entry);
  const before = await existingStat(initPath);
  if (!before) return 'retry';
  if (!before.isFile() || before.nlink !== 1) return 'foreign';

  // If the encoded creator PID is still alive, wait safely rather than mistaking
  // an in-progress SQLite initialization (0-byte/uncommitted) for a foreign file.
  const creatorPid = parseEncodedPid(entry, INIT_DB_RE);
  if (creatorPid !== undefined && !isProcessDead(creatorPid)) return 'busy';

  // Require positive OpenTV SQLite ownership (read-only or zero-mutation hot-journal copy).
  // Never delete text files, empty files, or unrelated databases based on filename or PID.
  const status = await inspectHolderReadOnly(initPath);
  if (status === 'missing') return 'retry';
  if (status === 'busy') return 'busy';
  if (typeof status === 'object') return status;
  if (status === 'foreign') return 'foreign';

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
      await unlinkIfPresent(initPath);
      await unlinkIfPresent(`${initPath}-journal`);
      await rmdirIfEmpty(lockDir);
      return 'cleaned';
    }
  } finally {
    closeDb(probe.db);
  }
  if (sameFile(before, await existingStat(initPath))) {
    await bestEffort(() => unlinkIfPresent(initPath));
    await bestEffort(() => unlinkIfPresent(`${initPath}-journal`));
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

  // Long-path external SQLite holder linked from owner.json (verified by dev/ino + token).
  if (substantiveEntries.includes('owner.json')) {
    const owner = await readOwnerFile(ownerPath);
    if (typeof owner === 'object' && 'blocked' in owner) return { status: 'blocked', error: owner.blocked };
    if (owner !== 'missing' && owner !== 'foreign' && owner.holder && isValidExternalHolderPath(owner.holder, info)) {
      return inspectExternalDirLock(lockDir, info, { ...owner, holder: owner.holder }, accessPolicy);
    }
    if (substantiveEntries.length === 1) {
      if (owner === 'missing') return { status: 'retry' };
      if (owner === 'foreign') return { status: 'foreign' };
      return { status: 'busy' };
    }
  }

  // Without holder.db, inspect ALL entries holistically BEFORE touching anything:
  // if any unrelated entry (such as keep.txt, a standalone journal, or owner.*.tmp)
  // is present, fail immediately as foreign without deleting a single file.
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
