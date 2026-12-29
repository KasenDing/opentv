import { constants, type Stats } from 'node:fs';
import { chmod, chown } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { assertActiveLibrary } from '../projects/library-scope.ts';
import { copyFile, lstat, mkdtemp, open, readdir, rename, rm, rmdir, unlink, writeFile } from '../projects/project-files.ts';

export const OWNER_KIND = 'opentv-media-lock';
export const OWNER_TABLE = 'opentv_media_lock';
export const INIT_DB_RE = /^\.init-(?:(\d+)-)?[0-9a-f-]+\.db$/i;

const SQLITE_BUSY = 5;
const SQLITE_READONLY = 8;
const SQLITE_READONLY_RECOVERY = 776;
const SQLITE_POSIX_MAX_PATH = 500;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const MAX_OWNER_FILE_BYTES = 4096;
const OPEN_READ_NOFOLLOW = process.platform === 'win32'
  ? constants.O_RDONLY
  : constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

export type LockOwner = { token: string; pid: number; holder?: string };
export type LockAccessPolicy = { dirMode: number; fileMode: number; gid?: number };
export type HolderInspectResult = 'opentv' | 'opentv-uncommitted' | 'foreign' | 'busy' | 'missing' | { blocked: unknown };

const PRIVATE_ACCESS: LockAccessPolicy = { dirMode: 0o700, fileMode: 0o600 };

export function sqliteUri(file: string, query: string): string {
  return `${pathToFileURL(path.resolve(file)).href}?${query}`;
}

export function exceedsSqlitePathLimit(filePath: string): boolean {
  return process.platform !== 'win32' && Buffer.byteLength(`${filePath}-journal`, 'utf8') >= SQLITE_POSIX_MAX_PATH;
}

export function shortHolderRoot(): string {
  const root = tmpdir();
  if (process.platform !== 'win32' && Buffer.byteLength(root, 'utf8') >= 380) return '/tmp';
  return root;
}

export function externalHolderDirName(lockDirStat: Stats): string {
  return `.opentv-media-h-${lockDirStat.dev}-${lockDirStat.ino}.lock`;
}

export function isValidExternalHolderPath(holderPath: string, lockDirStat: Stats): boolean {
  if (!path.isAbsolute(holderPath) || exceedsSqlitePathLimit(holderPath)) return false;
  return (
    path.basename(holderPath) === 'holder.db' &&
    path.basename(path.dirname(holderPath)) === externalHolderDirName(lockDirStat)
  );
}

export function busyError() {
  return Object.assign(
    new Error('Another save is still writing to this destination. Wait for it to finish and retry.'),
    { code: 'EBUSY' },
  );
}

export function foreignLockError(lockPath: string) {
  return Object.assign(
    new Error(`An unrelated file or directory occupies ${path.basename(lockPath)}. Move or remove it and retry saving.`),
    { code: 'EEXIST' },
  );
}

export function isSqliteBusy(error: unknown) {
  return typeof error === 'object' && error !== null && (error as { errcode?: number }).errcode === SQLITE_BUSY;
}

function isSqliteReadonlyRecovery(error: unknown) {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { errcode?: number }).errcode;
  return code === SQLITE_READONLY_RECOVERY || code === SQLITE_READONLY;
}

export function isNotFound(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export function isPermError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EACCES' || code === 'EPERM';
}

export function isProcessDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export function isIncidentalMetadataEntry(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === '.ds_store' || lower === 'thumbs.db' || lower === 'desktop.ini' || name.startsWith('._');
}

export function parseEncodedPid(entry: string, pattern: RegExp): number | undefined {
  const match = pattern.exec(entry);
  if (!match?.[1]) return undefined;
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function canAssignGroup(gid: number): boolean {
  if (process.platform === 'win32') return false;
  if (process.geteuid?.() === 0) return true;
  if (process.getgid?.() === gid || process.getegid?.() === gid) return true;
  return process.getgroups?.().includes(gid) ?? false;
}

// Never make shared locks world-writable. Restrict permissions to the owner, or
// to the destination's group when the destination itself is group-writable and
// the current user belongs to that group.
export function resolveAccessFromStat(info: Stats): LockAccessPolicy {
  if (process.platform === 'win32') return PRIVATE_ACCESS;
  if ((info.mode & 0o020) !== 0 && canAssignGroup(info.gid)) {
    return { dirMode: 0o770, fileMode: 0o660, gid: info.gid };
  }
  return PRIVATE_ACCESS;
}

export function resolveAccessFromTargetStats(stats: Stats[]): LockAccessPolicy {
  if (process.platform === 'win32' || stats.length === 0) return PRIVATE_ACCESS;
  const first = resolveAccessFromStat(stats[0]);
  if (first.gid === undefined) return PRIVATE_ACCESS;
  for (let i = 1; i < stats.length; i++) {
    if (resolveAccessFromStat(stats[i]).gid !== first.gid) return PRIVATE_ACCESS;
  }
  return first;
}

export async function applyLockAccess(target: string, accessPolicy: LockAccessPolicy, isDir: boolean) {
  if (process.platform === 'win32') return;
  assertActiveLibrary();
  const privateMode = isDir ? 0o700 : 0o600;
  if (accessPolicy.gid !== undefined) {
    try {
      await chown(target, -1, accessPolicy.gid);
      await chmod(target, isDir ? accessPolicy.dirMode : accessPolicy.fileMode);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!isPermError(error) && !['ENOTSUP', 'EOPNOTSUPP', 'EINVAL'].includes(code)) throw error;
    }
  }
  await chmod(target, privateMode);
}

export async function existingStat(file: string): Promise<Stats | undefined> {
  try {
    return await lstat(file);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

export async function unlinkIfPresent(file: string) {
  try {
    await unlink(file);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

export async function rmdirIfEmpty(dir: string) {
  try {
    await rmdir(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!['ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes(code ?? '')) throw error;
  }
}

export async function bestEffort(work: () => Promise<unknown>) {
  try {
    await work();
  } catch {
    // fail-open: best-effort lock cleanup must not mask the primary failure or block recovery.
  }
}

export function closeDb(db: DatabaseSync) {
  try {
    db.exec('ROLLBACK');
  } catch {
    // fail-open: closing the handle releases any remaining OS lock even without an open transaction.
  }
  db.close();
}

export function sameFile(a: Stats, b: Stats | undefined): b is Stats {
  return Boolean(b && a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs);
}

export function readOpenTvHolderRow(db: DatabaseSync): LockOwner | undefined {
  const tables = db.prepare("SELECT type, name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>;
  if (tables.length !== 1 || tables[0]?.name !== OWNER_TABLE) return undefined;
  const rows = db.prepare(`SELECT kind, version, token, pid FROM ${OWNER_TABLE}`).all() as Array<Record<string, unknown>>;
  if (rows.length !== 1) return undefined;
  const row = rows[0];
  if (
    row.kind === OWNER_KIND &&
    row.version === 1 &&
    typeof row.token === 'string' &&
    row.token.length > 0 &&
    typeof row.pid === 'number' &&
    Number.isInteger(row.pid) &&
    row.pid > 0
  ) {
    return { token: row.token, pid: row.pid };
  }
  return undefined;
}

export function isOpenTvHolderDb(db: DatabaseSync): boolean {
  return readOpenTvHolderRow(db) !== undefined;
}

async function readRegularPrefix(
  file: string,
  maxBytes: number,
  rejectLarger: boolean,
): Promise<Buffer | 'missing' | 'not-regular' | 'too-large' | { blocked: unknown }> {
  // Use lstat first so dangling symlinks are never misclassified as missing files.
  const info = await existingStat(file);
  if (!info) return 'missing';
  if (!info.isFile()) return 'not-regular';
  if (rejectLarger && info.size > maxBytes) return 'too-large';

  let handle;
  try {
    handle = await open(file, OPEN_READ_NOFOLLOW);
  } catch (error) {
    if (isNotFound(error)) return 'missing';
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'EISDIR') return 'not-regular';
    return { blocked: error };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return 'not-regular';
    if (rejectLarger && stat.size > maxBytes) return 'too-large';
    const limit = Math.min(stat.size, maxBytes);
    if (limit === 0) return Buffer.alloc(0);
    const buf = Buffer.allocUnsafe(limit);
    let offset = 0;
    while (offset < limit) {
      const { bytesRead } = await handle.read(buf, offset, limit - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buf.subarray(0, offset);
  } catch (error) {
    return { blocked: error };
  } finally {
    await handle.close();
  }
}

export async function readSqliteDeleteHeader(file: string): Promise<'sqlite-delete' | 'not-sqlite' | 'missing' | { blocked: unknown }> {
  const header = await readRegularPrefix(file, 20, false);
  if (header === 'missing') return 'missing';
  if (header === 'not-regular' || header === 'too-large') return 'not-sqlite';
  if (!Buffer.isBuffer(header)) return header;
  if (header.length < 20 || !header.subarray(0, 16).equals(SQLITE_MAGIC) || header[18] !== 1 || header[19] !== 1) {
    return 'not-sqlite';
  }
  return 'sqlite-delete';
}

// Inspect a hot-journal SQLite database on a disposable temp copy so an
// unrelated database and its rollback journal are never mutated by a single byte.
async function inspectHotJournalCopy(dbPath: string, journalPath: string): Promise<'opentv' | 'opentv-uncommitted' | 'foreign' | 'missing' | { blocked: unknown }> {
  const probeDir = await mkdtemp(path.join(shortHolderRoot(), '.opentv-probe-'));
  try {
    const probeDb = path.join(probeDir, 'probe.db');
    const probeJournal = `${probeDb}-journal`;
    try {
      await copyFile(dbPath, probeDb);
      await copyFile(journalPath, probeJournal);
    } catch (error) {
      if (isNotFound(error)) return 'missing';
      return { blocked: error };
    }

    let copyDb: DatabaseSync | undefined;
    let rolledBackEmpty = false;
    try {
      copyDb = new DatabaseSync(sqliteUri(probeDb, 'mode=rw'));
      if (isOpenTvHolderDb(copyDb)) return 'opentv';
      const tables = copyDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      rolledBackEmpty = tables.length === 0;
    } catch {
      // fail-open: corrupt or unreadable hot-journal copy is treated as unverified/foreign.
      return 'foreign';
    } finally {
      copyDb?.close();
    }

    if (!rolledBackEmpty) return 'foreign';

    // A crash mid-COMMIT during initial schema creation rolls the copy back to
    // zero tables; verify the uncommitted main pages contain solely OpenTV's table.
    const immDbPath = path.join(probeDir, 'imm.db');
    try {
      await copyFile(dbPath, immDbPath);
    } catch (error) {
      if (isNotFound(error)) return 'missing';
      return { blocked: error };
    }
    let immDb: DatabaseSync | undefined;
    try {
      immDb = new DatabaseSync(sqliteUri(immDbPath, 'immutable=1'), { readOnly: true });
      return isOpenTvHolderDb(immDb) ? 'opentv-uncommitted' : 'foreign';
    } catch {
      // fail-open: unparseable uncommitted pages cannot establish OpenTV ownership.
      return 'foreign';
    } finally {
      immDb?.close();
    }
  } finally {
    await bestEffort(() => rm(probeDir, { recursive: true, force: true }));
  }
}

export async function inspectHolderReadOnly(holderPath: string): Promise<HolderInspectResult> {
  if (exceedsSqlitePathLimit(holderPath)) return 'foreign';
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
    if (isSqliteReadonlyRecovery(error)) {
      const journalPath = `${holderPath}-journal`;
      if ((await existingStat(journalPath))?.isFile()) {
        return inspectHotJournalCopy(holderPath, journalPath);
      }
    }
    if (!(await existingStat(holderPath))) return 'missing';
    return { blocked: error };
  } finally {
    db?.close();
  }
}

// Use SQLite URI mode=rw (without SQLITE_OPEN_CREATE) so concurrent recovery
// can never recreate a zero-byte holder.db after another writer unlinks it.
export function tryExclusiveSqliteNoCreate(file: string): { ok: true; db: DatabaseSync } | { ok: false; busy: boolean; error: unknown } {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(sqliteUri(file, 'mode=rw'));
    db.exec('BEGIN EXCLUSIVE');
    return { ok: true, db };
  } catch (error) {
    if (db) closeDb(db);
    return { ok: false, busy: isSqliteBusy(error), error };
  }
}

export async function writeOwnerFile(lockDir: string, token: string, accessPolicy: LockAccessPolicy, holder?: string) {
  const tmpPath = path.join(lockDir, `owner.${process.pid}.${token}.tmp`);
  const ownerPath = path.join(lockDir, 'owner.json');
  const payload = JSON.stringify(
    holder
      ? { kind: OWNER_KIND, version: 1, pid: process.pid, token, holder }
      : { kind: OWNER_KIND, version: 1, pid: process.pid, token },
  );
  try {
    await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await applyLockAccess(tmpPath, accessPolicy, false);
    await rename(tmpPath, ownerPath);
  } catch (error) {
    await bestEffort(() => unlinkIfPresent(tmpPath));
    throw error;
  }
}

export async function readOwnerFile(ownerPath: string): Promise<LockOwner | 'missing' | 'foreign' | { blocked: unknown }> {
  const content = await readRegularPrefix(ownerPath, MAX_OWNER_FILE_BYTES, true);
  if (content === 'missing') return 'missing';
  if (content === 'not-regular' || content === 'too-large') return 'foreign';
  if (!Buffer.isBuffer(content)) return content;

  try {
    const parsed = JSON.parse(content.toString('utf8')) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.kind === OWNER_KIND &&
      parsed.version === 1 &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0 &&
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      (parsed.holder === undefined || (typeof parsed.holder === 'string' && parsed.holder.length > 0))
    ) {
      const keys = Object.keys(parsed);
      const allowed = parsed.holder === undefined ? 4 : 5;
      if (keys.length === allowed) {
        return parsed.holder === undefined
          ? { token: parsed.token, pid: parsed.pid }
          : { token: parsed.token, pid: parsed.pid, holder: parsed.holder };
      }
    }
    return 'foreign';
  } catch {
    // fail-open: invalid JSON means the file does not carry a valid OpenTV owner marker.
    return 'foreign';
  }
}

// Only unlink a temp marker whose exact (pid, token) matches a verified OpenTV holder.
export async function unlinkVerifiedOwnerTmp(lockDir: string, pid: number, token: string) {
  const tmpPath = path.join(lockDir, `owner.${pid}.${token}.tmp`);
  const info = await existingStat(tmpPath);
  if (!info || !info.isFile() || info.nlink !== 1) return;
  await bestEffort(() => unlinkIfPresent(tmpPath));
}

export async function canRemoveLockDir(lockDir: string): Promise<boolean> {
  if (process.platform === 'win32') return true;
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

export async function hasUnexpectedEntries(lockDir: string, allowed: ReadonlySet<string>): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir(lockDir);
  } catch (error) {
    if (isNotFound(error)) return false;
    return true;
  }
  return entries.some(entry => !allowed.has(entry));
}

export async function unlinkOwnOwnerFile(ownerPath: string, token: string) {
  const current = await readOwnerFile(ownerPath);
  if (typeof current === 'object' && 'token' in current && current.token === token) {
    await unlinkIfPresent(ownerPath);
  }
}
