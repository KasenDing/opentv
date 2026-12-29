import { constants, type Stats } from 'node:fs';
import { chmod, chown } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertActiveLibrary } from '../projects/library-scope.ts';
import { lstat, open, readdir, rename, rmdir, unlink, writeFile } from '../projects/project-files.ts';

export const OWNER_KIND = 'opentv-media-lock';
export const OWNER_TABLE = 'opentv_media_lock';
export const INIT_DB_RE = /^\.init-(?:(\d+)-)?[0-9a-f-]+\.db$/i;
export const INIT_JOURNAL_RE = /^\.init-(?:(\d+)-)?[0-9a-f-]+\.db-journal$/i;
export const OWNER_TMP_RE = /^owner\.(?:(\d+)\.)?[0-9a-f-]+\.tmp$/i;

const SQLITE_BUSY = 5;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const OWNER_PREFIX = `{"kind":"${OWNER_KIND}"`;
const MAX_OWNER_FILE_BYTES = 4096;
const OPEN_READ_NOFOLLOW = process.platform === 'win32'
  ? constants.O_RDONLY
  : constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

export type LockOwner = { token: string; pid: number };
export type LockAccessPolicy = { dirMode: number; fileMode: number; gid?: number };

const PRIVATE_ACCESS: LockAccessPolicy = { dirMode: 0o700, fileMode: 0o600 };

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

export function isOpenTvHolderDb(db: DatabaseSync): boolean {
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

export function hasNonOpenTvTables(file: string): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>;
    return tables.some(table => table.name !== OWNER_TABLE);
  } catch {
    // fail-open: an uninitialized or unreadable init file cannot be verified as a user database here.
    return false;
  } finally {
    db?.close();
  }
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

export async function inspectHolderReadOnly(holderPath: string): Promise<'opentv' | 'foreign' | 'busy' | 'missing' | { blocked: unknown }> {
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

export function tryExclusiveSqlite(file: string): { ok: true; db: DatabaseSync } | { ok: false; busy: boolean; error: unknown } {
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

export async function writeOwnerFile(lockDir: string, token: string, accessPolicy: LockAccessPolicy) {
  const tmpPath = path.join(lockDir, `owner.${process.pid}.${token}.tmp`);
  const ownerPath = path.join(lockDir, 'owner.json');
  const payload = JSON.stringify({ kind: OWNER_KIND, version: 1, pid: process.pid, token });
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
    // fail-open: invalid JSON means the file does not carry a valid OpenTV owner marker.
    return 'foreign';
  }
}

export async function isOpenTvOwnerTmp(filePath: string, allowPartialPrefix: boolean): Promise<boolean> {
  const info = await existingStat(filePath);
  if (!info || !info.isFile() || info.nlink !== 1) return false;
  const content = await readRegularPrefix(filePath, MAX_OWNER_FILE_BYTES, true);
  if (!Buffer.isBuffer(content)) return false;
  const text = content.toString('utf8');
  return text.length === 0 || text.startsWith(OWNER_PREFIX) || (allowPartialPrefix && OWNER_PREFIX.startsWith(text));
}

export async function cleanAbandonedOwnerTmps(lockDir: string) {
  let entries: string[];
  try {
    entries = await readdir(lockDir);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  for (const entry of entries) {
    if (!OWNER_TMP_RE.test(entry)) continue;
    const tmpPath = path.join(lockDir, entry);
    if (await isOpenTvOwnerTmp(tmpPath, true)) {
      await bestEffort(() => unlinkIfPresent(tmpPath));
    }
  }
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

export async function hasUnexpectedEntries(lockDir: string): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir(lockDir);
  } catch (error) {
    if (isNotFound(error)) return false;
    return true;
  }
  return entries.some(entry => entry !== 'holder.db' && entry !== 'holder.db-journal');
}

export async function unlinkOwnOwnerFile(ownerPath: string, token: string) {
  const current = await readOwnerFile(ownerPath);
  if (typeof current === 'object' && 'token' in current && current.token === token) {
    await unlinkIfPresent(ownerPath);
  }
}
