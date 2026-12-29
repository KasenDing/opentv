import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { access, chmod, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { assertActiveLibrary } from '../projects/library-scope.ts';
import { lstat, mkdir, open, readdir, rename, rmdir, unlink, writeFile } from '../projects/project-files.ts';

const LOCK_TIMEOUT_MS = 15_000;
const POLL_MS = 25;
const MAX_CANDIDATES = 32;
const SQLITE_BUSY = 5;
const OWNER_KIND = 'opentv-media-lock';
const OWNER_TABLE = 'opentv_media_lock';
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const INIT_DB_RE = /^\.init-[0-9a-f-]+\.db$/i;
const OWNER_TMP_RE = /^owner\.[0-9a-f-]+\.tmp$/i;

type HeldLock = { release: () => Promise<void> };
type LockOwner = { token: string; pid: number };
type LockTarget = { primaryPath: string; parentDir: string; baseName: string; shared: boolean };
type SlotOutcome =
  | { status: 'acquired'; lock: HeldLock }
  | { status: 'busy' | 'retry' | 'foreign' }
  | { status: 'blocked'; error: unknown };

const inProcessLocks = new Map<string, Promise<void>>();

function busyError() {
  return Object.assign(
    new Error('Another save is still writing to this destination. Wait for it to finish and retry.'),
    { code: 'EBUSY' },
  );
}

function isSqliteBusy(error: unknown) {
  return typeof error === 'object' && error !== null && (error as { errcode?: number }).errcode === SQLITE_BUSY;
}

function isNotFound(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isPermError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EACCES' || code === 'EPERM';
}

async function existingStat(file: string): Promise<Stats | undefined> {
  try {
    return await lstat(file);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function unlinkIfPresent(file: string) {
  try {
    await unlink(file);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

async function rmdirIfEmpty(dir: string) {
  try {
    await rmdir(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!['ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes(code ?? '')) throw error;
  }
}

async function bestEffort(work: () => Promise<unknown>) {
  try {
    await work();
  } catch {
    // fail-open: best-effort lock cleanup must not mask the primary failure or block recovery.
  }
}

async function applySharedMode(target: string, mode: number) {
  if (process.platform === 'win32') return;
  assertActiveLibrary();
  await chmod(target, mode);
}

function closeDb(db: DatabaseSync) {
  try {
    db.exec('ROLLBACK');
  } catch {
    // fail-open: closing the handle releases any remaining OS lock even without an open transaction.
  }
  db.close();
}

function sameFile(a: Stats, b: Stats | undefined): b is Stats {
  return Boolean(b && a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs);
}

function slotPath(parentDir: string, baseName: string, slot: number) {
  return path.join(parentDir, slot === 0 ? baseName : `${baseName}-${slot}`);
}

function parseSlotIndex(entry: string, baseName: string): number | undefined {
  if (entry === baseName) return 0;
  const prefix = `${baseName}-`;
  if (!entry.startsWith(prefix)) return undefined;
  const suffix = entry.slice(prefix.length);
  if (!/^[1-9]\d*$/.test(suffix)) return undefined;
  const index = Number(suffix);
  return index < MAX_CANDIDATES ? index : undefined;
}

async function listExistingSlotIndices(parentDir: string, baseName: string): Promise<number[]> {
  const entries = await readdir(parentDir);
  const slots: number[] = [];
  for (const entry of entries) {
    const idx = parseSlotIndex(entry, baseName);
    if (idx !== undefined) slots.push(idx);
  }
  return slots.sort((a, b) => a - b);
}

function isOpenTvHolderDb(db: DatabaseSync): boolean {
  const tables = db.prepare("SELECT type, name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>;
  if (tables.length !== 1 || tables[0]?.name !== OWNER_TABLE) return false;
  const rows = db.prepare(`SELECT kind, version, token, pid FROM ${OWNER_TABLE}`).all() as Array<Record<string, unknown>>;
  if (rows.length !== 1) return false;
  const row = rows[0];
  return (
    row.kind === OWNER_KIND &&
    row.version === 1 &&
    typeof row.token === 'string' &&
    row.token.length > 0 &&
    typeof row.pid === 'number' &&
    Number.isInteger(row.pid) &&
    row.pid > 0
  );
}

async function readSqliteDeleteHeader(file: string): Promise<'sqlite-delete' | 'not-sqlite' | 'missing' | { blocked: unknown }> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    if (isNotFound(error)) return 'missing';
    return { blocked: error };
  }
  try {
    const header = Buffer.alloc(20);
    const { bytesRead } = await handle.read(header, 0, 20, 0);
    if (bytesRead < 20) return 'not-sqlite';
    if (!header.subarray(0, 16).equals(SQLITE_MAGIC) || header[18] !== 1 || header[19] !== 1) {
      return 'not-sqlite';
    }
    return 'sqlite-delete';
  } catch (error) {
    return { blocked: error };
  } finally {
    await handle.close();
  }
}

async function inspectHolderReadOnly(holderPath: string): Promise<'opentv' | 'foreign' | 'busy' | 'missing' | { blocked: unknown }> {
  const header = await readSqliteDeleteHeader(holderPath);
  if (header === 'missing') return 'missing';
  if (header === 'not-sqlite') return 'foreign';
  if (typeof header === 'object') return header;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(holderPath, { readOnly: true });
    return isOpenTvHolderDb(db) ? 'opentv' : 'foreign';
  } catch (error) {
    if (isSqliteBusy(error)) return 'busy';
    if (!(await existingStat(holderPath))) return 'missing';
    return { blocked: error };
  } finally {
    db?.close();
  }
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

async function writeOwnerFile(lockDir: string, token: string, shared: boolean) {
  const tmpPath = path.join(lockDir, `owner.${token}.tmp`);
  const ownerPath = path.join(lockDir, 'owner.json');
  const payload = JSON.stringify({ kind: OWNER_KIND, version: 1, pid: process.pid, token });
  try {
    await writeFile(tmpPath, payload, 'utf8');
    if (shared) await applySharedMode(tmpPath, 0o666);
    await rename(tmpPath, ownerPath);
  } catch (error) {
    await bestEffort(() => unlinkIfPresent(tmpPath));
    throw error;
  }
}

async function readOwnerFile(ownerPath: string): Promise<LockOwner | 'missing' | 'foreign' | { blocked: unknown }> {
  let raw: string;
  try {
    raw = await readFile(ownerPath, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return 'missing';
    if ((error as NodeJS.ErrnoException).code === 'EISDIR') return 'foreign';
    return { blocked: error };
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

async function canRemoveSharedLockDir(lockDir: string, shared: boolean): Promise<boolean> {
  if (!shared || process.platform === 'win32') return true;
  const uid = process.getuid?.();
  if (uid === undefined) return true;
  const [parentInfo, dirInfo] = await Promise.all([
    existingStat(path.dirname(lockDir)),
    existingStat(lockDir),
  ]);
  if (!parentInfo || !dirInfo) return true;
  const sticky = (parentInfo.mode & 0o1000) !== 0;
  return !sticky || dirInfo.uid === uid || parentInfo.uid === uid;
}

async function releaseDirLock(lockDir: string, db: DatabaseSync, token: string, holderStat: Stats, shared: boolean) {
  const ownerPath = path.join(lockDir, 'owner.json');
  const tmpPath = path.join(lockDir, `owner.${token}.tmp`);
  const holderPath = path.join(lockDir, 'holder.db');
  const journalPath = holderPath + '-journal';

  if (process.platform !== 'win32') {
    try {
      const currentHolder = await existingStat(holderPath);
      if (!sameFile(holderStat, currentHolder)) return;
      // If we took over another user's lock inside a sticky shared tmpdir, keep
      // holder.db/owner.json intact instead of leaving an unremovable empty dir.
      if (!(await canRemoveSharedLockDir(lockDir, shared))) return;
      await unlinkIfPresent(tmpPath);
      await unlinkIfPresent(ownerPath);
      await unlinkIfPresent(holderPath);
      await unlinkIfPresent(journalPath);
      await rmdirIfEmpty(lockDir);
    } finally {
      closeDb(db);
    }
    return;
  }

  // On Windows, remove owner.json while holding the OS lock, then close the DB
  // handle before removing holder.db if no competitor took ownership first.
  try {
    const currentHolder = await existingStat(holderPath);
    if (sameFile(holderStat, currentHolder)) {
      await unlinkIfPresent(tmpPath);
      await unlinkIfPresent(ownerPath);
    }
  } finally {
    closeDb(db);
  }

  for (let attempt = 0; attempt < 10; attempt++) {
    if (await existingStat(ownerPath)) return;
    if (!sameFile(holderStat, await existingStat(holderPath))) return;
    try {
      await unlinkIfPresent(holderPath);
      await unlinkIfPresent(journalPath);
      await rmdirIfEmpty(lockDir);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (isNotFound(error)) return;
      if (attempt < 9 && ['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(code ?? '')) {
        await delay(15);
        continue;
      }
      throw error;
    }
  }
}

async function tryCreateNewDirLock(lockDir: string, shared: boolean): Promise<{ status: 'acquired'; lock: HeldLock } | { status: 'exists' | 'retry' }> {
  try {
    await mkdir(lockDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { status: 'exists' };
    throw error;
  }

  const token = randomUUID();
  const initPath = path.join(lockDir, `.init-${token}.db`);
  const initJournal = initPath + '-journal';
  const holderPath = path.join(lockDir, 'holder.db');
  let db: DatabaseSync | undefined;
  let holderPublished = false;
  let holderStat: Stats | undefined;

  try {
    if (shared) await applySharedMode(lockDir, 0o777);
    const created = await open(initPath, 'wx', shared ? 0o666 : 0o600);
    await created.close();
    if (shared) await applySharedMode(initPath, 0o666);

    // Commit OpenTV ownership inside the private DB before publishing holder.db.
    db = new DatabaseSync(initPath);
    db.exec(`PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE; CREATE TABLE ${OWNER_TABLE} (kind TEXT NOT NULL, version INTEGER NOT NULL, token TEXT NOT NULL, pid INTEGER NOT NULL)`);
    db.prepare(`INSERT INTO ${OWNER_TABLE} (kind, version, token, pid) VALUES (?, ?, ?, ?)`).run(OWNER_KIND, 1, token, process.pid);
    db.exec('COMMIT');

    if (process.platform !== 'win32') {
      // Acquire the kernel exclusive lock BEFORE atomic rename so holder.db never
      // exists for a single instant without both ownership and an active OS lock.
      db.exec('BEGIN EXCLUSIVE');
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

    await writeOwnerFile(lockDir, token, shared);
    const activeDb = db;
    const activeStat = holderStat;
    db = undefined;
    return { status: 'acquired', lock: { release: () => releaseDirLock(lockDir, activeDb, token, activeStat, shared) } };
  } catch (error) {
    if (db && holderPublished && holderStat) {
      await bestEffort(() => releaseDirLock(lockDir, db!, token, holderStat!, shared));
    } else {
      if (db) closeDb(db);
      await bestEffort(() => unlinkIfPresent(initPath));
      await bestEffort(() => unlinkIfPresent(initJournal));
      await bestEffort(() => unlinkIfPresent(path.join(lockDir, `owner.${token}.tmp`)));
      await bestEffort(() => rmdirIfEmpty(lockDir));
    }
    throw error;
  }
}

async function tryTakeOverHolder(
  lockDir: string,
  expectedOwner: LockOwner | 'missing',
  shared: boolean,
): Promise<SlotOutcome> {
  const holderPath = path.join(lockDir, 'holder.db');
  const ownerPath = path.join(lockDir, 'owner.json');
  const beforeHolder = await existingStat(holderPath);
  if (!beforeHolder) return { status: 'retry' };
  if (!beforeHolder.isFile() || beforeHolder.nlink !== 1) {
    return expectedOwner === 'missing'
      ? { status: 'foreign' }
      : { status: 'blocked', error: busyError() };
  }

  const header = await readSqliteDeleteHeader(holderPath);
  if (header === 'missing') return { status: 'retry' };
  if (typeof header === 'object') {
    if (!(await existingStat(holderPath))) return { status: 'retry' };
    return { status: 'blocked', error: header.blocked };
  }
  if (header === 'not-sqlite') {
    return expectedOwner === 'missing' ? { status: 'foreign' } : { status: 'blocked', error: busyError() };
  }

  const probe = tryExclusiveSqlite(holderPath);
  if (!probe.ok) {
    if (probe.busy) return { status: 'busy' };
    if (!(await existingStat(holderPath)) || !(await existingStat(lockDir))) return { status: 'retry' };
    return { status: 'blocked', error: probe.error };
  }

  try {
    const afterHolder = await existingStat(holderPath);
    const afterOwner = await readOwnerFile(ownerPath);
    if (typeof afterOwner === 'object' && 'blocked' in afterOwner) {
      closeDb(probe.db);
      return { status: 'blocked', error: afterOwner.blocked };
    }
    const matchesOwner = expectedOwner === 'missing'
      ? afterOwner === 'missing'
      : afterOwner !== 'missing' && afterOwner !== 'foreign' && afterOwner.token === expectedOwner.token;
    if (!sameFile(beforeHolder, afterHolder) || !matchesOwner) {
      closeDb(probe.db);
      return { status: 'retry' };
    }
    if (!isOpenTvHolderDb(probe.db)) {
      closeDb(probe.db);
      return expectedOwner === 'missing' ? { status: 'foreign' } : { status: 'blocked', error: busyError() };
    }

    const newToken = randomUUID();
    await writeOwnerFile(lockDir, newToken, shared);
    return {
      status: 'acquired',
      lock: { release: () => releaseDirLock(lockDir, probe.db, newToken, afterHolder, shared) },
    };
  } catch (error) {
    closeDb(probe.db);
    if (!(await existingStat(lockDir))) return { status: 'retry' };
    return { status: 'blocked', error };
  }
}

async function tryCleanStaleInitDb(lockDir: string, entry: string): Promise<'cleaned' | 'busy' | 'retry' | { blocked: unknown }> {
  const initPath = path.join(lockDir, entry);
  const before = await existingStat(initPath);
  if (!before) return 'retry';
  if (!before.isFile() || before.nlink !== 1) return 'busy';

  const status = await inspectHolderReadOnly(initPath);
  if (status === 'missing') return 'retry';
  if (status === 'busy') return 'busy';
  if (typeof status === 'object') return status;
  if (status === 'foreign') return 'busy';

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

async function inspectExistingDirLock(lockDir: string, shared: boolean, allowTakeover: boolean): Promise<SlotOutcome> {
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

  // Empty directories may belong to an active legacy (#1150) writer or a writer
  // paused right after mkdir. Wait rather than bypassing to another slot.
  if (entries.length === 0) return { status: 'busy' };

  // Check ownership and liveness BEFORE treating extra entries (such as .DS_Store)
  // as evidence of an unrelated directory.
  const owner = await readOwnerFile(path.join(lockDir, 'owner.json'));
  if (typeof owner === 'object' && 'blocked' in owner) return { status: 'blocked', error: owner.blocked };
  if (owner === 'foreign') return { status: 'foreign' };

  if (owner !== 'missing') {
    if (!entries.includes('holder.db')) return { status: 'busy' };
    if (!allowTakeover) {
      const holderStatus = await inspectHolderReadOnly(path.join(lockDir, 'holder.db'));
      if (holderStatus === 'missing') return { status: 'retry' };
      if (holderStatus === 'busy') return { status: 'busy' };
      if (typeof holderStatus === 'object') return { status: 'blocked', error: holderStatus.blocked };
      if (holderStatus === 'foreign') return { status: 'blocked', error: busyError() };
      return { status: 'busy' };
    }
    return tryTakeOverHolder(lockDir, owner, shared);
  }

  // No owner.json: check for an OpenTV holder.db (read-only first so unrelated
  // SQLite databases are never modified or deleted).
  if (entries.includes('holder.db')) {
    const holderPath = path.join(lockDir, 'holder.db');
    const holderStatus = await inspectHolderReadOnly(holderPath);
    if (holderStatus === 'missing') return { status: 'retry' };
    if (holderStatus === 'busy') return { status: 'busy' };
    if (typeof holderStatus === 'object') return { status: 'blocked', error: holderStatus.blocked };
    if (holderStatus === 'foreign') return { status: 'foreign' };
    return allowTakeover ? tryTakeOverHolder(lockDir, 'missing', shared) : { status: 'busy' };
  }

  const initEntry = entries.find(entry => INIT_DB_RE.test(entry));
  if (initEntry) {
    if (!allowTakeover) return { status: 'busy' };
    const cleaned = await tryCleanStaleInitDb(lockDir, initEntry);
    if (typeof cleaned === 'object') return { status: 'blocked', error: cleaned.blocked };
    return cleaned === 'busy' ? { status: 'busy' } : { status: 'retry' };
  }
  if (entries.some(entry => OWNER_TMP_RE.test(entry))) return { status: 'busy' };

  return { status: 'foreign' };
}

// Keep a live fallback slot authoritative even if an earlier slot becomes free:
// while holding mySlot, verify no other OpenTV/empty slot exists. Higher slots
// yield to lower slots to avoid deadlock; lower slots wait for higher slots.
async function confirmSoleSlot(
  parentDir: string,
  baseName: string,
  mySlot: number,
  myLock: HeldLock,
  shared: boolean,
  deadline: number,
): Promise<HeldLock | undefined> {
  try {
    for (;;) {
      const otherSlots = (await listExistingSlotIndices(parentDir, baseName)).filter(slot => slot !== mySlot);
      let waitForHigher = false;
      let blockedError: unknown;

      for (const other of otherSlots) {
        const otherDir = slotPath(parentDir, baseName, other);
        const allowCleanup = other > mySlot;
        const outcome = await inspectExistingDirLock(otherDir, shared, allowCleanup);
        if (outcome.status === 'foreign' || outcome.status === 'retry') continue;
        if (outcome.status === 'acquired') {
          // Recovered and cleaned up a stale higher fallback slot.
          await outcome.lock.release();
          continue;
        }
        if (other < mySlot) {
          await myLock.release();
          if (performance.now() >= deadline) throw outcome.status === 'blocked' ? outcome.error : busyError();
          await delay(POLL_MS);
          return undefined;
        }
        waitForHigher = true;
        if (outcome.status === 'blocked') blockedError = outcome.error;
        break;
      }

      if (!waitForHigher) return myLock;
      if (performance.now() >= deadline) {
        await myLock.release();
        throw blockedError ?? busyError();
      }
      await delay(POLL_MS);
    }
  } catch (error) {
    await myLock.release().catch(() => {
      console.warn('Could not release a local media save lock.');
    });
    throw error;
  }
}

async function acquireLockSlot(target: LockTarget, deadline: number): Promise<HeldLock> {
  const { parentDir, baseName, shared } = target;
  for (;;) {
    // Phase 1: check all existing slots first so a live fallback is never bypassed.
    const existingSlots = await listExistingSlotIndices(parentDir, baseName);
    let restart = false;
    let lastBlocked: unknown;

    for (const slot of existingSlots) {
      const lockDir = slotPath(parentDir, baseName, slot);
      const outcome = await inspectExistingDirLock(lockDir, shared, true);
      if (outcome.status === 'foreign') continue;
      if (outcome.status === 'acquired') {
        const confirmed = await confirmSoleSlot(parentDir, baseName, slot, outcome.lock, shared, deadline);
        if (confirmed) return confirmed;
        restart = true;
        break;
      }
      if (outcome.status === 'blocked') lastBlocked = outcome.error;
      if (outcome.status === 'busy' || outcome.status === 'blocked') {
        if (performance.now() >= deadline) {
          throw outcome.status === 'blocked' ? outcome.error : busyError();
        }
        await delay(POLL_MS);
      }
      restart = true;
      break;
    }
    if (restart) continue;

    // Phase 2: create the lowest free slot (skipping only verified unrelated entries).
    let created: { slot: number; lock: HeldLock } | undefined;
    let sawConflict = false;
    for (let slot = 0; slot < MAX_CANDIDATES; slot++) {
      const lockDir = slotPath(parentDir, baseName, slot);
      const attempt = await tryCreateNewDirLock(lockDir, shared);
      if (attempt.status === 'acquired') {
        created = { slot, lock: attempt.lock };
        break;
      }
      if (attempt.status === 'retry') {
        sawConflict = true;
        break;
      }
      const check = await inspectExistingDirLock(lockDir, shared, false);
      if (check.status === 'foreign') continue;
      if (check.status === 'blocked') lastBlocked = check.error;
      sawConflict = true;
      break;
    }

    if (created) {
      const confirmed = await confirmSoleSlot(parentDir, baseName, created.slot, created.lock, shared, deadline);
      if (confirmed) return confirmed;
      continue;
    }
    if (sawConflict) {
      if (performance.now() >= deadline) throw lastBlocked ?? busyError();
      await delay(POLL_MS);
      continue;
    }
    throw Object.assign(new Error('Could not acquire a local media save lock in the destination directory.'), { code: 'EEXIST' });
  }
}

async function collectLockTargets(dirs: Set<string>, targets: string[]): Promise<LockTarget[]> {
  const byPrimary = new Map<string, LockTarget>();
  const tempRoot = tmpdir();
  const add = (parentDir: string, baseName: string, shared: boolean) => {
    const primaryPath = path.join(parentDir, baseName);
    if (!byPrimary.has(primaryPath)) byPrimary.set(primaryPath, { primaryPath, parentDir, baseName, shared });
  };

  for (const dir of dirs) {
    const dirInfo = await lstat(dir);
    add(tempRoot, `.opentv-media-${dirInfo.dev}-${dirInfo.ino}.lock`, true);
    try {
      await access(dir, constants.W_OK);
      add(dir, '.opentv-media.lock', false);
    } catch (error) {
      if (!isPermError(error)) throw error;
    }
  }

  // Hard links can expose the same writable file in independent directories.
  for (const target of targets) {
    const info = await existingStat(target);
    if (info?.isFile() && info.nlink > 1) {
      add(tempRoot, `.opentv-media-${info.dev}-${info.ino}.lock`, true);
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
          const osLock = await acquireLockSlot(lockTarget, deadline);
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
    if (needExpand && performance.now() >= deadline) throw busyError();
  }
}
