import { constants, type Stats } from 'node:fs';
import { access, chmod, chown } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { assertActiveLibrary } from '../projects/library-scope.ts';
import { copyFile, lstat, mkdtemp, open, readdir, realpath, rename, rm, rmdir, stat, unlink, writeFile } from '../projects/project-files.ts';

export const OWNER_KIND = 'opentv-media-lock';
export const OWNER_TABLE = 'opentv_media_lock';
export const INIT_DB_RE = /^\.init-(?:(\d+)-)?[0-9a-f-]+\.db$/i;
export const SHORT_OWNER_TMP_NAMES = [
  '.t', '.u', '.v', '.w', '.x', '.y', '.z',
  '.0', '.1', '.2', '.3', '.4', '.5', '.6', '.7', '.8', '.9',
] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SQLITE_BUSY = 5;
const SQLITE_READONLY = 8;
const SQLITE_READONLY_RECOVERY = 776;
const SQLITE_POSIX_MAX_PATH = 500;
const POSIX_PATH_MAX_BYTES = process.platform === 'darwin' ? 1023 : 4095;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const SQLITE_JOURNAL_MAGIC = Buffer.from('d9d505f920a163d7', 'hex');
const ZERO_JOURNAL_MAGIC = Buffer.alloc(8);
const MAX_OWNER_FILE_BYTES = 4096;
const OPEN_READ_NOFOLLOW = process.platform === 'win32'
  ? constants.O_RDONLY
  : constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

export type LockOwner = { token: string; pid: number; holder?: string };
export type LockAccessPolicy = { dirMode: number; fileMode: number; gid?: number };
export type JournalInspectResult = 'missing' | 'sqlite-hot-journal' | 'sqlite-zeroed-journal' | 'foreign' | { blocked: unknown };
export type HolderInspectResult = 'opentv' | 'opentv-uncommitted' | 'foreign' | 'foreign-journal' | 'busy' | 'missing' | { blocked: unknown };

export class MediaLockConflictError extends Error {
  readonly code = 'EEXIST';
  constructor(lockPath: string) {
    super(`Could not save local media because an unrelated file or folder exists at ${path.basename(lockPath)}. Move or rename it, then retry saving.`);
  }
}

const PRIVATE_ACCESS: LockAccessPolicy = { dirMode: 0o700, fileMode: 0o600 };

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function shortStageName(token: string): string {
  return `.otv-${token.slice(0, 6)}`;
}

export function sqliteUri(file: string, query: string): string {
  return `${pathToFileURL(path.resolve(file)).href}?${query}`;
}

export function exceedsSqlitePathLimit(filePath: string): boolean {
  return process.platform !== 'win32' && Buffer.byteLength(`${filePath}-journal`, 'utf8') >= SQLITE_POSIX_MAX_PATH;
}

export function exceedsPosixPathBudget(filePath: string): boolean {
  return process.platform !== 'win32' && Buffer.byteLength(filePath, 'utf8') > POSIX_PATH_MAX_BYTES;
}

export function ownerFileName(lockDir: string): 'owner.json' | 'o' {
  if (exceedsPosixPathBudget(path.join(lockDir, 'owner.json'))) return 'o';
  return 'owner.json';
}

export function ownerTmpCandidates(lockDir: string, pid: number, token: string): string[] {
  const full = `owner.${pid}.${token}.tmp`;
  if (!exceedsPosixPathBudget(path.join(lockDir, full))) return [full];
  const short = `.o${token.slice(0, 6)}`;
  if (!exceedsPosixPathBudget(path.join(lockDir, short))) return [short];
  return [...SHORT_OWNER_TMP_NAMES];
}

export function ownerTmpName(lockDir: string, pid: number, token: string): string {
  return ownerTmpCandidates(lockDir, pid, token)[0];
}

async function resolveWritableDirectory(dir: string): Promise<{ dir?: string; error?: unknown }> {
  try {
    const resolved = await realpath(dir);
    const info = await stat(resolved);
    if (!info.isDirectory()) {
      return { error: Object.assign(new Error(`Temporary path is not a directory: ${dir}`), { code: 'ENOTDIR' }) };
    }
    await access(resolved, constants.W_OK | constants.X_OK);
    return { dir: resolved };
  } catch (error) {
    return { error };
  }
}

// Resolve a usable temporary root for inode and external SQLite locks. Follow
// symlinks (such as macOS /tmp -> /private/tmp or a symlinked TMPDIR) and verify
// the resolved target is a writable directory; fall back to /tmp on POSIX when
// TMPDIR is missing, points to a non-directory, or exceeds SQLite's path budget.
export async function resolveTempLockRoot(
  preferSharedSystemTmp = false,
  systemTmpDir = '/tmp',
): Promise<{ root?: string; error?: unknown }> {
  if (preferSharedSystemTmp && process.platform !== 'win32') {
    const systemTmp = await resolveWritableDirectory(systemTmpDir);
    if (systemTmp.dir && Buffer.byteLength(systemTmp.dir, 'utf8') < 380) {
      return { root: systemTmp.dir };
    }
  }

  const configured = tmpdir();
  const configuredRes = await resolveWritableDirectory(configured);
  let configuredError = configuredRes.error;
  if (configuredRes.dir) {
    if (process.platform === 'win32' || Buffer.byteLength(configuredRes.dir, 'utf8') < 380) {
      return { root: configuredRes.dir };
    }
    configuredError = Object.assign(new Error(`Temporary path is too long: ${configuredRes.dir}`), { code: 'ENAMETOOLONG' });
  }

  if (process.platform !== 'win32') {
    const systemTmp = await resolveWritableDirectory(systemTmpDir);
    if (systemTmp.dir && Buffer.byteLength(systemTmp.dir, 'utf8') < 380) {
      return { root: systemTmp.dir };
    }
  }
  return { root: undefined, error: configuredError };
}

export function externalHolderDirName(stat: Stats): string {
  return `.opentv-media-h-${stat.dev}-${stat.ino}.lock`;
}

export function isValidExternalHolderPath(holderPath: string, lockDirStat: Stats, parentDirStat?: Stats): boolean {
  if (!path.isAbsolute(holderPath) || exceedsSqlitePathLimit(holderPath)) return false;
  if (path.basename(holderPath) !== 'holder.db') return false;
  const dirName = path.basename(path.dirname(holderPath));
  if (dirName === externalHolderDirName(lockDirStat)) return true;
  return Boolean(parentDirStat && dirName === externalHolderDirName(parentDirStat));
}

export function assertContainedPath(dir: string, target: string): string {
  const resolvedDir = path.resolve(dir);
  const resolvedTarget = path.resolve(target);
  if (path.dirname(resolvedTarget) !== resolvedDir) {
    throw new Error('Lock cleanup path escaped the lock directory.');
  }
  return resolvedTarget;
}

export function busyError() {
  return Object.assign(
    new Error('Another save is still writing to this destination. Wait for it to finish and retry.'),
    { code: 'EBUSY' },
  );
}

export function foreignLockError(lockPath: string) {
  return new MediaLockConflictError(lockPath);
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

export async function unlinkInDir(dir: string, name: string) {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) return;
  const target = assertContainedPath(dir, path.join(dir, name));
  if (exceedsPosixPathBudget(target)) return;
  await unlinkIfPresent(target);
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
    isValidUuid(row.token) &&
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

function isValidPowerOfTwo(value: number): boolean {
  return value >= 512 && value <= 65_536 && (value & (value - 1)) === 0;
}

// Verify read-only with O_NOFOLLOW that a -journal file carries a genuine SQLite
// rollback journal header (either hot magic or sector-aligned zeroed commit
// header with valid sectorSize/pageSize/dbSize) before letting SQLite touch it.
export async function inspectJournalFile(journalPath: string): Promise<JournalInspectResult> {
  const info = await existingStat(journalPath);
  if (!info) return 'missing';
  if (!info.isFile()) return 'foreign';

  const header = await readRegularPrefix(journalPath, 28, false);
  if (header === 'missing') return 'missing';
  if (header === 'not-regular' || header === 'too-large') return 'foreign';
  if (!Buffer.isBuffer(header)) return header;
  if (header.length < 28) return 'foreign';

  const magic = header.subarray(0, 8);
  const isHotMagic = magic.equals(SQLITE_JOURNAL_MAGIC);
  const isZeroMagic = magic.equals(ZERO_JOURNAL_MAGIC);
  if (!isHotMagic && !isZeroMagic) return 'foreign';

  const pageCount = header.readInt32BE(8);
  const sectorSize = header.readUInt32BE(20);
  const pageSize = header.readUInt32BE(24);
  if (pageCount < -1 || !isValidPowerOfTwo(sectorSize) || !isValidPowerOfTwo(pageSize) || info.size < sectorSize) {
    return 'foreign';
  }
  if (isHotMagic) return 'sqlite-hot-journal';

  const dbSize = header.readUInt32BE(16);
  const recordSize = 4 + pageSize + 4;
  if (dbSize === 0 || (info.size - sectorSize) % recordSize !== 0) return 'foreign';
  return 'sqlite-zeroed-journal';
}

// Inspect a verified SQLite hot-journal DB on a disposable temp copy so an
// unrelated database and its rollback journal are never mutated by a single byte.
async function inspectHotJournalCopy(
  dbPath: string,
  journalPath: string,
): Promise<'opentv' | 'opentv-uncommitted' | 'foreign' | 'missing' | { blocked: unknown }> {
  const { root } = await resolveTempLockRoot(false);
  if (!root) return 'foreign';
  const probeDir = await mkdtemp(path.join(root, '.opentv-probe-'));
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

  const journalPath = `${holderPath}-journal`;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(holderPath, { readOnly: true });
    if (!isOpenTvHolderDb(db)) return 'foreign';
  } catch (error) {
    if (isSqliteBusy(error)) return 'busy';
    if (isSqliteReadonlyRecovery(error)) {
      const journal = await inspectJournalFile(journalPath);
      if (journal === 'foreign') return 'foreign-journal';
      if (typeof journal === 'object') return journal;
      if (journal === 'sqlite-hot-journal') return inspectHotJournalCopy(holderPath, journalPath);
    }
    if (!(await existingStat(holderPath))) return 'missing';
    return { blocked: error };
  } finally {
    db?.close();
  }

  // Reject unrelated journals (such as 30-byte zero-filled files) before any RW
  // open, while allowing genuine SQLite zeroed-header commit journals to recover.
  const journal = await inspectJournalFile(journalPath);
  if (journal === 'foreign') return 'foreign-journal';
  if (typeof journal === 'object') return journal;
  return 'opentv';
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

export async function writeOwnerFileDirect(
  lockDir: string,
  token: string,
  accessPolicy: LockAccessPolicy,
  holder?: string,
  fileName: 'owner.json' | 'o' = ownerFileName(lockDir),
) {
  if (!isValidUuid(token)) throw new Error('Invalid lock token.');
  const ownerPath = assertContainedPath(lockDir, path.join(lockDir, fileName));
  const payload = JSON.stringify(
    holder
      ? { kind: OWNER_KIND, version: 1, pid: process.pid, token, holder }
      : { kind: OWNER_KIND, version: 1, pid: process.pid, token },
  );
  await writeFile(ownerPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  await applyLockAccess(ownerPath, accessPolicy, false);
}

export async function writeOwnerFile(lockDir: string, token: string, accessPolicy: LockAccessPolicy, holder?: string) {
  if (!isValidUuid(token)) throw new Error('Invalid lock token.');
  const fileName = ownerFileName(lockDir);
  const ownerPath = assertContainedPath(lockDir, path.join(lockDir, fileName));
  const payload = JSON.stringify(
    holder
      ? { kind: OWNER_KIND, version: 1, pid: process.pid, token, holder }
      : { kind: OWNER_KIND, version: 1, pid: process.pid, token },
  );
  const candidates = ownerTmpCandidates(lockDir, process.pid, token);
  for (const tmpName of candidates) {
    const tmpPath = assertContainedPath(lockDir, path.join(lockDir, tmpName));
    let createdTmp = false;
    try {
      let handle;
      try {
        handle = await open(tmpPath, 'wx', 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      createdTmp = true;
      try {
        await handle.writeFile(payload, 'utf8');
      } finally {
        await handle.close();
      }
      await applyLockAccess(tmpPath, accessPolicy, false);
      await rename(tmpPath, ownerPath);
      return;
    } catch (error) {
      if (createdTmp) await bestEffort(() => unlinkInDir(lockDir, tmpName));
      throw error;
    }
  }
  throw foreignLockError(lockDir);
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
      isValidUuid(parsed.token) &&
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

// Only unlink a temp marker inside lockDir whose exact (pid, token) matches a
// verified OpenTV holder UUID, skipping candidate names that exceed PATH_MAX.
export async function unlinkVerifiedOwnerTmp(lockDir: string, pid: number, token: string) {
  if (!isValidUuid(token) || !Number.isInteger(pid) || pid <= 0) return;

  const fullPath = assertContainedPath(lockDir, path.join(lockDir, `owner.${pid}.${token}.tmp`));
  if (!exceedsPosixPathBudget(fullPath)) {
    const fullInfo = await existingStat(fullPath);
    if (fullInfo?.isFile() && fullInfo.nlink === 1) {
      await bestEffort(() => unlinkIfPresent(fullPath));
    }
  }

  for (const shortName of [`.o${token.slice(0, 6)}`, `o.${token.slice(0, 8)}.t`, ...SHORT_OWNER_TMP_NAMES]) {
    const shortPath = assertContainedPath(lockDir, path.join(lockDir, shortName));
    if (exceedsPosixPathBudget(shortPath)) continue;
    const shortInfo = await existingStat(shortPath);
    if (shortInfo?.isFile() && shortInfo.nlink === 1) {
      const parsed = await readOwnerFile(shortPath);
      if (typeof parsed === 'object' && 'token' in parsed && parsed.token === token && parsed.pid === pid) {
        await bestEffort(() => unlinkIfPresent(shortPath));
      }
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

export async function unlinkOwnOwnerFile(lockDir: string, token: string) {
  if (!isValidUuid(token)) return;
  const ownerPath = assertContainedPath(lockDir, path.join(lockDir, ownerFileName(lockDir)));
  if (exceedsPosixPathBudget(ownerPath)) return;
  const current = await readOwnerFile(ownerPath);
  if (typeof current === 'object' && 'token' in current && current.token === token) {
    await unlinkIfPresent(ownerPath);
  }
}
