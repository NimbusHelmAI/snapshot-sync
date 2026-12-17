import express, { Request, Response } from 'express';
import fs, { existsSync, readdirSync } from 'fs';
import { execFileSync } from 'child_process';
import path, { join } from 'path';
import cors from 'cors';
import {
  checkDelete,
  checkBackupDelete,
  localParentOf,
  planDelete,
  sourceItem,
  backupItem,
  BackupExport,
  LocalExport,
  syncChain,
  hasBackupCopy,
} from './deleteCheck';
import { randomUUID } from 'crypto';

const app = express();
const PORT = Number(process.env.PORT || 3001);
import * as nodeFs from 'fs';
import * as nodePath from 'path';
import * as yaml from 'js-yaml';

// Settings live in config.yml at the project root. Backup path order:
// config.yml, then the BACKUP_DISK environment variable, then the old default.
const SETTINGS_FILE = process.env.CONFIG_FILE || nodePath.resolve(__dirname, '../../config.yml');

interface Settings {
  backupDisk?: string;
}

function readSettings(): Settings {
  try {
    if (!nodeFs.existsSync(SETTINGS_FILE)) return {};
    return (yaml.load(nodeFs.readFileSync(SETTINGS_FILE, 'utf8')) as Settings) || {};
  } catch (err) {
    console.error('Could not read config.yml:', err);
    return {};
  }
}

// A path counts as mounted only if its device differs from its parent folder's.
function isMountPoint(p: string): boolean {
  try {
    return nodeFs.statSync(p).dev !== nodeFs.statSync(nodePath.dirname(p)).dev;
  } catch {
    return false;
  }
}

function writeSettings(settings: Settings): void {
  nodeFs.writeFileSync(SETTINGS_FILE, yaml.dump(settings));
}

let BACKUP_DISK: string =
  readSettings().backupDisk || process.env.BACKUP_DISK || '';
// The startup value comes from config.yml or the environment, which are not checked the
// way PUT /api/settings checks them. A relative path is refused here and treated as unset.
if (BACKUP_DISK && !nodePath.isAbsolute(BACKUP_DISK)) {
  console.error(`Ignoring backup path "${BACKUP_DISK}": it must be an absolute path`);
  BACKUP_DISK = '';
}

// ---------------------------------------------------------------------------
// Network exposure
//
// This process reads any file in any snapshot -- for local snapshots as root,
// via sudo -- and has no authentication. Every home snapshot contains ~/.ssh.
// It must therefore be reachable only from this machine.
//
// Until 2026-09-21 it listened on all interfaces with `Access-Control-Allow-
// Origin: *`, and Fedora Workstation's default firewall zone opens every TCP
// port above 1024, so the preview endpoint was reachable from the local
// network.
//
// Three layers, because each covers a gap the others leave:
//   HOST          -- bind loopback, so nothing off-machine can connect at all
//   CORS_ORIGINS  -- stop other web pages in the user's browser from reading
//                    responses from this API
//   ALLOWED_HOSTS -- refuse requests whose Host header is not this machine,
//                    which is what defeats DNS rebinding: a hostile page that
//                    points its own domain at 127.0.0.1 is same-origin as far
//                    as the browser is concerned, so CORS alone cannot help
//
// Docker overrides HOST to 0.0.0.0 inside the container and publishes the port
// on the host's loopback only; see docker-compose.yml.
// ---------------------------------------------------------------------------
const HOST = process.env.HOST || '127.0.0.1';

const CORS_ORIGINS = (process.env.CORS_ORIGINS || 'http://localhost:3000,http://127.0.0.1:3000')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const ALLOWED_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  ...(process.env.ALLOWED_HOSTS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
]);

/**
 * Synced snapshots live under <disk>/snapshots/<config>/<id>, with snapper's
 * metadata alongside each one as <id>.info.xml.
 *
 * The namespace exists because the backup disk also holds unrelated
 * directories at its root — <disk>/src, for one, contains a flat copy of the
 * source tree that the sync script never wrote. Keeping synced snapshots in
 * their own subtree stops the two being confused for each other.
 */
const BACKUP_SUBDIR = 'snapshots';

/** True when a requested path refers to the external backup disk. */
function isBackupPath(queryPath: string): boolean {
  return queryPath === BACKUP_DISK || queryPath.includes('Backup');
}

/** Directory holding one config's synced snapshots on a backup disk. */
function backupConfigDir(diskRoot: string, config: string): string {
  return path.join(diskRoot, BACKUP_SUBDIR, config);
}

/** Leftover folders already logged ("<config path>/<id>"), so each is logged once. */
const loggedLeftovers = new Set<string>();

/**
 * When the newest result in dir was last written, in ms since the epoch, skipping
 * dry runs; 0 when the folder is missing, empty or unreadable. Used to tell whether a sync or delete
 * finished after the link exports were written.
 */
function newestFileTime(dir: string): number {
  if (!dir) return 0;
  try {
    let newest = 0;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(dir, name);
      try {
        const mtime = fs.statSync(file).mtimeMs;
        if (mtime <= newest) continue;
        // A sync dry run (the sync dialog's preview) changes nothing on the disks.
        if (JSON.parse(fs.readFileSync(file, 'utf8')).dryRun === true) continue;
        newest = mtime;
      } catch {
        // removed while listing, or not finished being written
      }
    }
    return newest;
  } catch {
    return 0;
  }
}

/**
 * The local snapshot id the next sync of config sends incrementally from, or null.
 * btrfs_snapshot_sync.sh records it on the backup disk as a local path, e.g.
 * /.snapshots/2351/snapshot. The host delete script reads the same file again.
 */
function readIncrementalBase(diskRoot: string, config: string): string | null {
  try {
    const recorded = readTextFile(path.join(backupConfigDir(diskRoot, config), '.last_synced_snapshot'));
    const id = path.basename(path.dirname(recorded.trim().replace(/\/+$/, '')));
    return /^[0-9]+$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** The snapper configs this tool knows about, on either disk. */
const CONFIG_NAMES = ['root', 'home', 'src'] as const;

/** Where snapper keeps one config's snapshots on this machine. */
function localConfigDir(config: string): string {
  if (config === 'root') return '/.snapshots';
  if (config === 'src') return process.env.SRC_SNAPSHOT_DIR || '/home/amitp/src/.snapshots';
  return path.join('/', config, '.snapshots');
}

/**
 * Runs one read-only command under `sudo -n`. -n makes a missing sudoers rule
 * (or an expired login) fail at once instead of blocking the request on a
 * password prompt nobody can answer. stderr is captured, not inherited: the
 * caller decides what a refusal means, and sudo's own message in the server
 * log would only look like a fault.
 */
function sudoRead(args: string[]): string {
  return execFileSync('sudo', ['-n', ...args], {
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Entries of one directory, or null if it does not exist.
 *
 * Read as the server's own user first. snapper can grant that access with an
 * ACL (ALLOW_GROUPS + SYNC_ACL on each config), which gives the server exactly
 * the view its user would have of the live system. Only a permission error
 * falls back to `sudo -n ls`: that covers what an ACL cannot, such as a
 * received snapshot whose contents keep another user's 0700 directory, and
 * machines where the ACL has not been set up yet.
 */
function listDirEntries(dir: string): string[] | null {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (!isPermissionDenied(error)) throw error;
  }
  return sudoRead(['ls', '--', dir]).split('\n').filter((e) => e.length > 0);
}

/**
 * True when a backup entry is a btrfs subvolume. The root directory of every
 * btrfs subvolume has inode 256; a plain folder does not. Only subvolumes are
 * snapshots, so a plain folder on the backup disk must not be listed as one.
 */
const BTRFS_SUBVOLUME_ROOT_INODE = 256;
function isBackupSubvolume(dir: string): boolean {
  try {
    return fs.statSync(dir).ino === BTRFS_SUBVOLUME_ROOT_INODE;
  } catch {
    return false;
  }
}

/** One small text file, read unprivileged first and under `sudo -n cat` on a permission error. */
function readTextFile(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (!isPermissionDenied(error)) throw error;
  }
  return sudoRead(['cat', '--', file]);
}

type ReadError = NodeJS.ErrnoException & { stderr?: Buffer | string };

/** True when a read failed because the path does not exist. `ls` and `cat` report that on stderr, not as an ENOENT code. */
function isMissingError(error: unknown): boolean {
  const e = error as ReadError;
  return e?.code === 'ENOENT' || String(e?.stderr ?? '').includes('No such file or directory');
}

/** One line for the log: the command's own stderr when there is one, else the error message. */
function describeError(error: unknown): string {
  const stderr = String((error as ReadError)?.stderr ?? '').trim();
  return stderr || (error instanceof Error ? error.message : String(error));
}

/**
 * Snapshot ids in one config directory, or null if the directory is missing.
 * Only numeric entries count -- the backup side also holds <id>.info.xml files
 * and the sync script's state file.
 */
function listSnapshotIds(configPath: string, subvolumesOnly = false): string[] | null {
  try {
    const entries = listDirEntries(configPath);
    return entries
      ? entries
          .filter((e) => /^\d+$/.test(e.trim()))
          .map((e) => e.trim())
          .filter((id) => !subvolumesOnly || isBackupSubvolume(path.join(configPath, id)))
      : null;
  } catch (err) {
    // A missing directory is normal (config not set up on this disk) and stays
    // quiet. Anything else -- sudo refusing, a permission error -- must not look
    // the same as "no snapshots", so it is logged before returning null.
    if (!isMissingError(err)) {
      console.error(`Could not list snapshots in ${configPath}: ${describeError(err)}`);
    }
    return null;
  }
}

/**
 * True when a local snapper folder is a leftover: a numbered folder whose
 * snapshot is gone, so it holds only snapper's metadata (info.xml). A delete that
 * stopped partway leaves these. null when the folder cannot be read.
 */
function isLeftoverFolder(dir: string): boolean | null {
  try {
    const entries = listDirEntries(dir);
    return entries === null ? null : !entries.includes('snapshot');
  } catch {
    return null;
  }
}

/** The leftover folders of one local config, by id. */
function localLeftoverIds(config: string): Set<string> {
  const dir = localConfigDir(config);
  const ids = listSnapshotIds(dir) ?? [];
  return new Set(ids.filter((id) => isLeftoverFolder(path.join(dir, id)) === true));
}

/**
 * The ids of an export that are still real snapshots on the local disk. The local
 * export is written hourly, so snapper's cleanup may have removed some since; those
 * must not be offered as part of a chain. When the disk cannot be read, the export
 * is used as it is.
 */
function liveLocalIds(config: string, exported: string[]): string[] {
  const onDisk = listSnapshotIds(localConfigDir(config));
  if (onDisk === null) return exported;
  const present = new Set(onDisk);
  const leftovers = localLeftoverIds(config);
  return exported.filter((id) => present.has(id) && !leftovers.has(id));
}

app.use((req: Request, res: Response, next) => {
  // req.hostname is the Host header with the port stripped.
  if (!ALLOWED_HOSTNAMES.has(req.hostname)) {
    return res.status(403).json({ error: 'Host not allowed' });
  }
  next();
});
app.use(cors({ origin: CORS_ORIGINS }));
app.use(express.json());

// Backup routes need a configured backup path. Without one, refuse instead of
// falling back to a hardcoded disk.
app.use('/api', (req: Request, res: Response, next) => {
  if (req.path.startsWith('/settings')) return next();
  const p = typeof req.query.path === 'string' ? req.query.path : '';
  const wantsBackup = !p || p === BACKUP_DISK || p.includes('Backup');
  if (wantsBackup && !BACKUP_DISK) {
    return res.status(409).json({ error: 'Backup path not set. Set it in Settings.' });
  }
  next();
});

// Health check
app.get('/api/health', (req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// List snapshots - only root and home for now
app.get('/api/snapshots', (req: Request, res: Response) => {
  try {
    const queryPath = req.query.path as string || BACKUP_DISK;
    const configs: Record<string, any[]> = {};
    CONFIG_NAMES.forEach(config => {
      let configPath: string;
      
      // Determine snapshot path based on query
      if (isBackupPath(queryPath)) {
        // Backup: <disk>/snapshots/<config>/
        configPath = backupConfigDir(queryPath, config);
      } else {
        configPath = localConfigDir(config);
      }
      
      const snapshots: any[] = [];
      const leftovers: string[] = [];
      let entries: string[];
      let unreadableDates = 0;
      let firstDateError = '';

      try {
        entries = listDirEntries(configPath) ?? [];
      } catch (e) {
        console.error(`Could not list ${configPath}:`, e instanceof Error ? e.message : e);
        return;
      }
      
      entries.forEach(entry => {
        if (!/^\d+$/.test(entry)) return; // Skip non-numeric
        // On the backup disk a numeric folder is a snapshot only if it is a subvolume.
        if (isBackupPath(queryPath) && !isBackupSubvolume(path.join(configPath, entry))) return;
        
        try {
          const snapshotPath = path.join(configPath, entry);
          // snapper keeps info.xml inside the snapshot directory; the sync
          // script writes it beside the received subvolume instead, because
          // btrfs send/receive does not carry snapper's metadata across.
          const infoXmlPath = isBackupPath(queryPath)
            ? path.join(configPath, `${entry}.info.xml`)
            : path.join(snapshotPath, 'info.xml');
          let date = 'unknown';
          
          try {
            const xmlContent = readTextFile(infoXmlPath);
            const dateMatch = xmlContent.match(/<date>([^<]+)<\/date>/);
            if (dateMatch) date = dateMatch[1].split('T')[0];
          } catch (e) {
            // A snapshot without info.xml is normal (a received one, say). A
            // refused read is not: the date would just show as "unknown" and
            // hide an ACL or sudoers problem.
            if (!isMissingError(e)) {
              unreadableDates++;
              if (!firstDateError) firstDateError = describeError(e);
            }
          }

          if (isBackupPath(queryPath)) {
            const stat = fs.statSync(snapshotPath);
            if (stat.isDirectory()) {
              snapshots.push({ id: entry, config, date });
            }
          } else if (isLeftoverFolder(snapshotPath) === true) {
            // Listed so the UI can show it and offer to remove it, but marked: it
            // holds no snapshot, so it can never be synced or browsed.
            leftovers.push(entry);
            snapshots.push({ id: entry, config, date, ghost: true });
          } else {
            snapshots.push({ id: entry, config, date });
          }
        } catch (e) {}
      });

      // Lists are re-read every minute: log a leftover once, when it first shows up.
      const fresh = leftovers.filter((id) => !loggedLeftovers.has(`${configPath}/${id}`));
      fresh.forEach((id) => loggedLeftovers.add(`${configPath}/${id}`));
      // Forget the ones that are gone, so a new leftover with the same id is logged again.
      for (const key of [...loggedLeftovers]) {
        if (key.startsWith(`${configPath}/`) && !leftovers.includes(key.slice(configPath.length + 1))) {
          loggedLeftovers.delete(key);
        }
      }
      if (fresh.length > 0) {
        console.warn(
          `Leftover folders without a snapshot in ${configPath}: ${fresh.join(', ')} ` +
            '(remove them from the UI: ⋯ → Remove leftover folder)'
        );
      }

      if (unreadableDates > 0) {
        console.error(
          `Could not read info.xml for ${unreadableDates} snapshot(s) in ${configPath}: ${firstDateError}`
        );
      }

      if (snapshots.length > 0) {
        configs[config] = snapshots.sort((a, b) => parseInt(b.id) - parseInt(a.id));
      }
    });
    
    res.json({ path: queryPath, configs });
  } catch (error) {
    const err = error as Error;
    console.error('Error in /api/snapshots:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Parent links for one config on the backup disk, from the JSON that
 * scripts/export_backup_links.sh writes on the host. The API does not run btrfs
 * itself: listing subvolumes needs CAP_SYS_ADMIN, which the container is not given.
 */
const LINKS_DIR = process.env.LINKS_DIR || '';
// Delete requests are queued in DELETE_DIR/requests; the host runs them from DELETE_DIR/results.
const DELETE_DIR = process.env.DELETE_DIR || '';

app.get('/api/backup-chains/:config', (req: Request, res: Response) => {
  const config = req.params.config;
  if (!(CONFIG_NAMES as readonly string[]).includes(config)) {
    return res.status(400).json({ error: `Unknown config: ${config}` });
  }
  const queryPath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!queryPath || !isBackupPath(queryPath)) {
    return res.status(400).json({ error: 'path must be the backup disk' });
  }
  if (!LINKS_DIR) {
    return res.status(503).json({ error: 'LINKS_DIR is not set; links are not exported' });
  }
  if (!isMountPoint(queryPath)) {
    return res.status(503).json({ error: 'Backup disk is not mounted' });
  }
  const file = path.join(LINKS_DIR, `${config}.json`);
  try {
    const data = JSON.parse(readTextFile(file));
    if (data.path !== queryPath) {
      return res.status(409).json({ error: `Links were exported for ${data.path}, not ${queryPath}` });
    }
    res.json({ path: queryPath, config, exportedAt: data.exportedAt, parentOf: data.parentOf ?? {} });
  } catch (error) {
    if (error instanceof ExportFormatError) {
      return res.status(409).json({ error: error.message });
    }
    if (isMissingError(error)) {
      return res.status(404).json({ error: `No exported links for ${config}` });
    }
    const message = describeError(error);
    console.error(`Could not read exported links ${file}: ${message}`);
    res.status(500).json({ error: message });
  }
});

// Read-only delete check. It reads the two exports and never touches a snapshot.
// Refuses when either export is missing, so an absent file never looks like
// "not on source" or "no backup copy".
const DELETE_CHECK_MAX_AGE_MS = 75 * 60 * 1000; // exports run hourly (snapper-tag-links.timer)

/** Thrown when a backup export is from an older script and lacks the tables the checks read. */
class ExportFormatError extends Error {}

/** Reads the backup export, refusing the old format instead of crashing on a missing table. */
function readBackupExport(file: string): BackupExport {
  const data = JSON.parse(readTextFile(file));
  if (!data || typeof data.snapshots !== 'object' || data.snapshots === null
      || typeof data.parentOf !== 'object' || data.parentOf === null) {
    throw new ExportFormatError(
      `${file} is in an old format (no snapshots table). Run the backup links export again: scripts/export_backup_links.sh`
    );
  }
  return data as BackupExport;
}

/**
 * The sync chain of a config (NHA-127): the base of the next sync and the unsynced
 * local snapshots newer than it, which will be sent on top of each other, oldest
 * first. Query: path=<backup disk>. Read-only.
 */
app.get('/api/sync-chain/:config', (req: Request, res: Response) => {
  const config = req.params.config;
  if (!(CONFIG_NAMES as readonly string[]).includes(config)) {
    return res.status(400).json({ error: 'Unknown config' });
  }
  const queryPath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!queryPath || !isBackupPath(queryPath)) {
    return res.status(400).json({ error: 'path must be the backup disk' });
  }
  if (!isMountPoint(queryPath)) {
    return res.status(503).json({ error: 'Backup disk is not mounted' });
  }
  if (!LINKS_DIR) {
    return res.status(503).json({ error: 'LINKS_DIR is not set; links are not exported' });
  }
  let local: LocalExport;
  let backup: BackupExport;
  try {
    local = JSON.parse(readTextFile(path.join(LINKS_DIR, `local-${config}.json`)));
    backup = readBackupExport(path.join(LINKS_DIR, `${config}.json`));
  } catch (error) {
    if (error instanceof ExportFormatError) return res.status(409).json({ error: error.message });
    if (isMissingError(error)) {
      return res.status(404).json({ error: `No exported links for ${config}; run the links export first` });
    }
    return res.status(500).json({ error: describeError(error) });
  }
  const recorded = readIncrementalBase(queryPath, config);
  // A base that is gone locally cannot be sent on top of: the next sync is a full send.
  const base = recorded !== null && local.snapshots[recorded] ? recorded : null;
  const pending = syncChain(liveLocalIds(config, Object.keys(local.snapshots)), (id) => hasBackupCopy(config, id, local, backup), base);
  res.json({ config, base, recordedBase: recorded, pending });
});

// Parent links of the local disk, from the local export (scripts/export_local_links.sh).
app.get('/api/local-chains/:config', (req: Request, res: Response) => {
  const config = req.params.config;
  if (!(CONFIG_NAMES as readonly string[]).includes(config)) {
    return res.status(400).json({ error: `Unknown config: ${config}` });
  }
  if (!LINKS_DIR) {
    return res.status(503).json({ error: 'LINKS_DIR is not set; links are not exported' });
  }
  const file = path.join(LINKS_DIR, `local-${config}.json`);
  try {
    const data: LocalExport = JSON.parse(readTextFile(file));
    res.json({ config, exportedAt: data.exportedAt, parentOf: localParentOf(data) });
  } catch (error) {
    if (error instanceof ExportFormatError) {
      return res.status(409).json({ error: error.message });
    }
    if (isMissingError(error)) {
      return res.status(404).json({ error: `No exported local links for ${config}` });
    }
    const message = describeError(error);
    console.error(`Could not read exported local links ${file}: ${message}`);
    res.status(500).json({ error: message });
  }
});

app.get('/api/delete-check/:config/:id', (req: Request, res: Response) => {
  const config = req.params.config;
  const id = req.params.id;
  if (!(CONFIG_NAMES as readonly string[]).includes(config)) {
    return res.status(400).json({ error: `Unknown config: ${config}` });
  }
  if (!SAFE_SEGMENT.test(id)) {
    return res.status(400).json({ error: 'invalid snapshot id' });
  }
  const queryPath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!queryPath || !isBackupPath(queryPath)) {
    return res.status(400).json({ error: 'path must be the backup disk' });
  }
  if (!LINKS_DIR) {
    return res.status(503).json({ error: 'LINKS_DIR is not set; links are not exported' });
  }
  if (!isMountPoint(queryPath)) {
    return res.status(503).json({ error: 'Backup disk is not mounted; deletion is blocked until it is' });
  }
  try {
    const local: LocalExport = JSON.parse(readTextFile(path.join(LINKS_DIR, `local-${config}.json`)));
    const backup: BackupExport = readBackupExport(path.join(LINKS_DIR, `${config}.json`));
    if (backup.path !== queryPath) {
      return res.status(409).json({ error: `Links were exported for ${backup.path}, not ${queryPath}` });
    }
    const now = Date.now();
    const stale =
      now - Date.parse(local.exportedAt) > DELETE_CHECK_MAX_AGE_MS ||
      now - Date.parse(backup.exportedAt) > DELETE_CHECK_MAX_AGE_MS;
    res.json({
      ...checkDelete(config, id, local, backup),
      localExportedAt: local.exportedAt,
      backupExportedAt: backup.exportedAt,
      stale,
    });
  } catch (error) {
    if (error instanceof ExportFormatError) {
      return res.status(409).json({ error: error.message });
    }
    if (isMissingError(error)) {
      return res.status(404).json({ error: `No exported links for ${config}; run the links export first` });
    }
    const message = describeError(error);
    console.error(`Delete check failed for ${config}/${id}: ${message}`);
    res.status(500).json({ error: message });
  }
});

// The backup side of the delete check: a backup copy, its source snapshots, and what is built on it.
app.get('/api/backup-delete-check/:config/:id', (req: Request, res: Response) => {
  const config = req.params.config;
  const id = req.params.id;
  if (!(CONFIG_NAMES as readonly string[]).includes(config)) {
    return res.status(400).json({ error: `Unknown config: ${config}` });
  }
  if (!SAFE_SEGMENT.test(id)) {
    return res.status(400).json({ error: 'invalid snapshot id' });
  }
  const queryPath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!queryPath || !isBackupPath(queryPath)) {
    return res.status(400).json({ error: 'path must be the backup disk' });
  }
  if (!LINKS_DIR) {
    return res.status(503).json({ error: 'LINKS_DIR is not set; links are not exported' });
  }
  try {
    const local: LocalExport = JSON.parse(readTextFile(path.join(LINKS_DIR, `local-${config}.json`)));
    const backup: BackupExport = readBackupExport(path.join(LINKS_DIR, `${config}.json`));
    if (backup.path !== queryPath) {
      return res.status(409).json({ error: `Links were exported for ${backup.path}, not ${queryPath}` });
    }
    const now = Date.now();
    const stale =
      now - Date.parse(local.exportedAt) > DELETE_CHECK_MAX_AGE_MS ||
      now - Date.parse(backup.exportedAt) > DELETE_CHECK_MAX_AGE_MS;
    return res.json({
      ...checkBackupDelete(config, id, local, backup),
      localExportedAt: local.exportedAt,
      backupExportedAt: backup.exportedAt,
      stale,
    });
  } catch (error) {
    if (error instanceof ExportFormatError) {
      return res.status(409).json({ error: error.message });
    }
    if (isMissingError(error)) {
      return res.status(404).json({ error: `No exported links for ${config}; run the links export first` });
    }
    const message = describeError(error);
    console.error(`Backup delete check failed for ${config}/${id}: ${message}`);
    return res.status(500).json({ error: message });
  }
});

// Delete requests. The API only checks a batch and queues it. The host runs
// scripts/delete_requests.py as root, which checks again from btrfs before it deletes.
const DELETE_BATCH_MAX = 50;
const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Writes one delete request for the host (tmp, then rename) and returns its id. */
function queueDeleteRequest(fields: Record<string, unknown>): string {
  const requestId = randomUUID();
  const requestsDir = path.join(DELETE_DIR, 'requests');
  const file = path.join(requestsDir, `${requestId}.json`);
  fs.mkdirSync(requestsDir, { recursive: true });
  fs.writeFileSync(
    `${file}.tmp`,
    JSON.stringify({ requestId, ...fields, requestedAt: new Date().toISOString() }),
  );
  fs.renameSync(`${file}.tmp`, file);
  return requestId;
}

app.post('/api/delete-requests', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as {
    config?: unknown;
    ids?: unknown;
    path?: unknown;
    side?: unknown;
    confirmOnlyCopy?: unknown;
    confirmBase?: unknown;
    dryRun?: unknown;
    kind?: unknown;
  };
  const config = body.config;
  if (typeof config !== 'string' || !(CONFIG_NAMES as readonly string[]).includes(config)) {
    return res.status(400).json({ error: 'Unknown config' });
  }
  const ids = body.ids;
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > DELETE_BATCH_MAX ||
    !ids.every((id) => typeof id === 'string' && /^[0-9]+$/.test(id))
  ) {
    return res.status(400).json({ error: `Pick 1 to ${DELETE_BATCH_MAX} snapshots by number` });
  }
  const batch = ids as string[];
  if (new Set(batch).size !== batch.length) {
    return res.status(400).json({ error: 'Duplicate snapshot ids' });
  }
  // kind 'leftover': remove local folders whose snapshot is gone. Local disk only,
  // so neither the backup disk nor the links export is needed. The host checks
  // every folder again before it removes anything.
  if (body.kind === 'leftover') {
    if (!DELETE_DIR) return res.status(503).json({ error: 'DELETE_DIR must be set' });
    const leftovers = localLeftoverIds(config);
    const refusedLeftovers = batch
      .filter((id) => !leftovers.has(id))
      .map((id) => ({ id, reason: 'not a leftover folder (it holds a snapshot, or does not exist)' }));
    const allowedLeftovers = batch.filter((id) => leftovers.has(id));
    if (body.dryRun === true) {
      return res.json({
        side: 'source',
        allowed: allowedLeftovers,
        refused: refusedLeftovers,
        onlyCopy: [],
        incrementalBase: null,
      });
    }
    if (refusedLeftovers.length > 0) {
      return res.status(409).json({ error: 'Some folders are not leftovers', refused: refusedLeftovers });
    }
    try {
      return res.status(202).json({
        requestId: queueDeleteRequest({ kind: 'leftover', config, side: 'source', ids: batch }),
      });
    } catch (error) {
      return res.status(500).json({ error: describeError(error) });
    }
  }
  const queryPath = typeof body.path === 'string' ? body.path : '';
  if (!queryPath || !isBackupPath(queryPath)) {
    return res.status(400).json({ error: 'path must be the backup disk' });
  }
  if (!isMountPoint(queryPath)) {
    return res.status(503).json({ error: 'Backup disk is not mounted; deletion is blocked until it is' });
  }
  if (!LINKS_DIR || !DELETE_DIR) {
    return res.status(503).json({ error: 'LINKS_DIR and DELETE_DIR must be set' });
  }
  let local: LocalExport;
  let backup: BackupExport;
  try {
    local = JSON.parse(readTextFile(path.join(LINKS_DIR, `local-${config}.json`)));
    backup = readBackupExport(path.join(LINKS_DIR, `${config}.json`));
  } catch (error) {
    if (error instanceof ExportFormatError) {
      return res.status(409).json({ error: error.message });
    }
    if (isMissingError(error)) {
      return res.status(404).json({ error: `No exported links for ${config}; run the links export first` });
    }
    return res.status(500).json({ error: describeError(error) });
  }
  if (backup.path !== queryPath) {
    return res.status(409).json({ error: `Links were exported for ${backup.path}, not ${queryPath}` });
  }
  const now = Date.now();
  if (
    now - Date.parse(local.exportedAt) > DELETE_CHECK_MAX_AGE_MS ||
    now - Date.parse(backup.exportedAt) > DELETE_CHECK_MAX_AGE_MS
  ) {
    return res.status(409).json({
      error: `The links export is older than ${DELETE_CHECK_MAX_AGE_MS / 60000} minutes; wait for the next export`,
    });
  }
  // side: 'source' deletes from the local disk, 'backup' from the backup disk.
  const side = body.side === 'backup' ? 'backup' : 'source';
  const confirmOnlyCopy = body.confirmOnlyCopy === true;
  const confirmBase = body.confirmBase === true;
  const baseId = side === 'source' ? readIncrementalBase(queryPath, config) : null;
  const items = batch.map((id) =>
    side === 'source'
      ? sourceItem(checkDelete(config, id, local, backup))
      : backupItem(checkBackupDelete(config, id, local, backup)),
  );
  const plan = planDelete(items, side, confirmOnlyCopy, { baseId, confirmBase });
  // The check reads the link exports, not the disks. A sync or delete that finished
  // after they were written is not in them yet, so the plan could say "no copy" for a
  // snapshot that was just sent. Say so instead of showing a plan that may be wrong.
  const listedAt = Math.min(Date.parse(local.exportedAt), Date.parse(backup.exportedAt));
  const lastChange = Math.max(newestFileTime(path.join(SYNC_DIR, 'results')), newestFileTime(path.join(DELETE_DIR, 'results')));
  // The exports stamp their time to the second (22:07:52), the result files to the
  // millisecond (22:07:52.4). A worker refreshes the lists right after writing its
  // result, often within the same second, so compare whole seconds: a list from the
  // same second as the last change was written after it.
  const outOfDate = Math.floor(lastChange / 1000) * 1000 > listedAt;
  // dryRun: the dialog shows the plan before the user confirms. Nothing is queued.
  if (body.dryRun === true) {
    return res.json({
      listedAt: new Date(listedAt).toISOString(),
      lastChangeAt: lastChange > 0 ? new Date(lastChange).toISOString() : null,
      outOfDate,
      side,
      allowed: plan.allowed,
      refused: plan.refused,
      onlyCopy: plan.onlyCopy,
      incrementalBase: plan.incrementalBase,
      // The unsynced snapshots that will be sent on top of the base (NHA-127): syncing
      // them first moves the base on, so this delete needs no full send.
      chain: plan.incrementalBase
        ? syncChain(
            liveLocalIds(config, Object.keys(local.snapshots)),
            (id) => hasBackupCopy(config, id, local, backup),
            plan.incrementalBase,
            batch,
          )
        : [],
    });
  }
  if (plan.refused.length > 0) {
    return res.status(409).json({
      error: 'Some snapshots cannot be deleted',
      refused: plan.refused,
      onlyCopy: plan.onlyCopy,
    });
  }
  const requestId = randomUUID();
  const requestsDir = path.join(DELETE_DIR, 'requests');
  const file = path.join(requestsDir, `${requestId}.json`);
  try {
    fs.mkdirSync(requestsDir, { recursive: true });
    fs.writeFileSync(
      `${file}.tmp`,
      JSON.stringify({
        requestId,
        config,
        side,
        ids: batch,
        confirmOnlyCopy,
        confirmBase,
        path: queryPath,
        requestedAt: new Date().toISOString(),
      }),
    );
    fs.renameSync(`${file}.tmp`, file);
  } catch (error) {
    const message = describeError(error);
    console.error(`Could not write delete request ${file}: ${message}`);
    return res.status(500).json({ error: message });
  }
  return res.status(202).json({ requestId });
});

app.get('/api/delete-requests/:requestId', (req: Request, res: Response) => {
  const requestId = req.params.requestId;
  if (!REQUEST_ID_RE.test(requestId)) {
    return res.status(400).json({ error: 'invalid request id' });
  }
  if (!DELETE_DIR) {
    return res.status(503).json({ error: 'DELETE_DIR is not set' });
  }
  try {
    return res.json(JSON.parse(readTextFile(path.join(DELETE_DIR, 'results', `${requestId}.json`))));
  } catch (error) {
    if (!isMissingError(error)) {
      return res.status(500).json({ error: describeError(error) });
    }
  }
  if (existsSync(path.join(DELETE_DIR, 'requests', `${requestId}.json`))) {
    return res.status(202).json({ status: 'pending' });
  }
  return res.status(404).json({ error: 'No such delete request' });
});

// Sync requests (NHA-93). The API checks a batch against what it can see and
// queues it. The host runs scripts/sync_requests.py as root, which hands the batch
// to btrfs_snapshot_sync.sh; that script checks every snapshot again before it
// sends anything. Only one sync is queued or running at a time.
const SYNC_DIR = process.env.SYNC_DIR || '';
// Large enough for a whole sync chain (the base plus every unsynced snapshot after it).
// Each snapshot after the first is an incremental send on top of the one before it.
const SYNC_BATCH_MAX = 100;

/** Id of the sync request that is queued or running, or null. Its request file stays until the host finishes it. */
function syncInProgress(): string | null {
  try {
    const pending = fs.readdirSync(path.join(SYNC_DIR, 'requests')).filter((n) => n.endsWith('.json'));
    return pending.length > 0 ? pending.sort()[0].replace(/\.json$/, '') : null;
  } catch (error) {
    if (isMissingError(error)) return null;
    throw error;
  }
}

interface SyncProgress {
  config?: string;
  id?: string;
  index?: number;
  total?: number;
  mode?: string;
  estimatedBytes?: number | null;
  startedAt?: number;
  /** Bytes sent so far for this snapshot, from pv; null when pv is not installed. */
  bytesSent: number | null;
}

/** The snapshot a running sync is sending, from the files the sync script rewrites as it goes. */
function readSyncProgress(requestId: string): SyncProgress | null {
  const file = path.join(SYNC_DIR, 'progress', `${requestId}.json`);
  let progress: Record<string, unknown>;
  try {
    progress = JSON.parse(readTextFile(file));
  } catch {
    return null; // not started on a snapshot yet, or between two writes
  }
  let bytesSent: number | null = null;
  try {
    const lines = readTextFile(`${file}.bytes`).trim().split('\n');
    const last = Number(lines[lines.length - 1]);
    bytesSent = Number.isFinite(last) && lines[lines.length - 1] !== '' ? last : null;
  } catch {
    bytesSent = null;
  }
  // bytesFile is a host path; the browser has no use for it.
  const { bytesFile: _hostPath, ...rest } = progress;
  return { ...(rest as Omit<SyncProgress, 'bytesSent'>), bytesSent };
}

app.post('/api/sync-requests', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { config?: unknown; ids?: unknown; path?: unknown; dryRun?: unknown };
  const config = body.config;
  if (typeof config !== 'string' || !(CONFIG_NAMES as readonly string[]).includes(config)) {
    return res.status(400).json({ error: 'Unknown config' });
  }
  const ids = body.ids;
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > SYNC_BATCH_MAX ||
    !ids.every((id) => typeof id === 'string' && /^[0-9]+$/.test(id))
  ) {
    return res.status(400).json({ error: `Pick 1 to ${SYNC_BATCH_MAX} snapshots by number` });
  }
  const batch = ids as string[];
  if (new Set(batch).size !== batch.length) {
    return res.status(400).json({ error: 'Duplicate snapshot ids' });
  }
  const queryPath = typeof body.path === 'string' ? body.path : '';
  if (!queryPath || !isBackupPath(queryPath)) {
    return res.status(400).json({ error: 'path must be the backup disk' });
  }
  if (!isMountPoint(queryPath)) {
    return res.status(503).json({ error: 'Backup disk is not mounted; syncing is blocked until it is' });
  }
  if (!SYNC_DIR) {
    return res.status(503).json({ error: 'SYNC_DIR is not set' });
  }

  // Oldest first, so each snapshot can be sent as an incremental off the one before it.
  const ordered = [...batch].sort((a, b) => Number(a) - Number(b));
  const localIds = new Set(listSnapshotIds(localConfigDir(config)) ?? []);
  const leftovers = localLeftoverIds(config);
  const backupDir = backupConfigDir(queryPath, config);
  const refused: { id: string; reason: string }[] = [];
  // Already on the backup disk: nothing to send, and nothing wrong with the selection
  // (e.g. the base at the start of a selected sync chain). Skipped, not refused.
  const skipped: string[] = [];
  // No longer on the local disk (snapper's cleanup removed it after the list was read):
  // nothing to send and nothing to decide. Skipped too; a chain carries on without it.
  const gone: string[] = [];
  for (const id of ordered) {
    if (!localIds.has(id)) gone.push(id);
    else if (leftovers.has(id)) refused.push({ id, reason: 'leftover folder: the snapshot inside is gone' });
    else if (existsSync(path.join(backupDir, id))) skipped.push(id);
  }
  const refusedIds = new Set(refused.map((r) => r.id));
  const allowed = ordered.filter((id) => !refusedIds.has(id) && !skipped.includes(id) && !gone.includes(id));

  let busy: string | null;
  try {
    busy = syncInProgress();
  } catch (error) {
    return res.status(500).json({ error: describeError(error) });
  }
  // dryRun: the dialog shows the plan before the user confirms. Nothing is queued.
  if (body.dryRun === true) {
    return res.json({ allowed, refused, skipped, gone, busy: busy !== null });
  }
  if (busy) {
    return res.status(409).json({ error: 'A sync is already queued or running; wait for it to finish', requestId: busy });
  }
  if (refused.length > 0) {
    return res.status(409).json({ error: 'Some snapshots cannot be synced', refused });
  }
  if (allowed.length === 0) {
    return res.status(409).json({ error: 'Nothing to send: the selected snapshots are already on the backup disk or no longer on the local disk', skipped, gone });
  }

  const requestId = randomUUID();
  const requestsDir = path.join(SYNC_DIR, 'requests');
  const file = path.join(requestsDir, `${requestId}.json`);
  try {
    fs.mkdirSync(requestsDir, { recursive: true });
    fs.writeFileSync(
      `${file}.tmp`,
      JSON.stringify({ requestId, config, ids: allowed, path: queryPath, requestedAt: new Date().toISOString() }),
    );
    fs.renameSync(`${file}.tmp`, file);
  } catch (error) {
    const message = describeError(error);
    console.error(`Could not write sync request ${file}: ${message}`);
    return res.status(500).json({ error: message });
  }
  return res.status(202).json({ requestId });
});

/** The sync that is queued or running, if any, so the UI can show it after a reload. Registered before /:requestId. */
app.get('/api/sync-requests/current', (_req: Request, res: Response) => {
  if (!SYNC_DIR) return res.json({ requestId: null });
  try {
    return res.json({ requestId: syncInProgress() });
  } catch (error) {
    return res.status(500).json({ error: describeError(error) });
  }
});

/** The sync script's report names: sync_report_YYYYmmdd_HHMMSS[_dryrun].md, under <backup disk>/reports. */
const SYNC_REPORT_RE = /^sync_report_[0-9]{8}_[0-9]{6}(_dryrun)?\.md$/;
const SYNC_LOG_TAIL_LINES = 200;

/**
 * The report of a finished sync, and the tail of its run log. The report path in
 * the result is a host path; only its file name is used, and it is read from the
 * reports folder of the backup disk, so the result file cannot point anywhere else.
 */
app.get('/api/sync-requests/:requestId/report', (req: Request, res: Response) => {
  const requestId = req.params.requestId;
  if (!REQUEST_ID_RE.test(requestId)) {
    return res.status(400).json({ error: 'invalid request id' });
  }
  if (!SYNC_DIR) {
    return res.status(503).json({ error: 'SYNC_DIR is not set' });
  }
  let result: { report?: unknown; path?: unknown };
  try {
    result = JSON.parse(readTextFile(path.join(SYNC_DIR, 'results', `${requestId}.json`)));
  } catch (error) {
    if (isMissingError(error)) return res.status(404).json({ error: 'No such sync request' });
    return res.status(500).json({ error: describeError(error) });
  }

  let report: string | null = null;
  let reportPath: string | null = null;
  let reportError: string | null = null;
  const name = typeof result.report === 'string' ? path.basename(result.report) : '';
  if (name && SYNC_REPORT_RE.test(name)) {
    // The disk the sync wrote to, as the request named it; the API already checked it was the backup disk.
    const disk = typeof result.path === 'string' && isBackupPath(result.path) ? result.path : BACKUP_DISK;
    reportPath = path.join(disk, 'reports', name);
    try {
      report = readTextFile(reportPath);
    } catch (error) {
      reportError = isMissingError(error) ? 'the report file is gone' : describeError(error);
    }
  } else {
    reportError = 'this sync wrote no report';
  }

  let log: string | null = null;
  try {
    const lines = readTextFile(path.join(SYNC_DIR, 'results', `${requestId}.log`)).split('\n');
    log = lines.slice(-SYNC_LOG_TAIL_LINES).join('\n');
  } catch {
    log = null;
  }
  return res.json({ reportPath, report, reportError, log });
});

app.get('/api/sync-requests/:requestId', (req: Request, res: Response) => {
  const requestId = req.params.requestId;
  if (!REQUEST_ID_RE.test(requestId)) {
    return res.status(400).json({ error: 'invalid request id' });
  }
  if (!SYNC_DIR) {
    return res.status(503).json({ error: 'SYNC_DIR is not set' });
  }
  try {
    const result = JSON.parse(readTextFile(path.join(SYNC_DIR, 'results', `${requestId}.json`)));
    if (result && result.status === 'running') {
      result.progress = readSyncProgress(requestId);
    }
    return res.json(result);
  } catch (error) {
    if (!isMissingError(error)) {
      return res.status(500).json({ error: describeError(error) });
    }
  }
  if (existsSync(path.join(SYNC_DIR, 'requests', `${requestId}.json`))) {
    return res.status(202).json({ status: 'pending' });
  }
  return res.status(404).json({ error: 'No such sync request' });
});

// Get snapshot details
app.get('/api/snapshots/:config/:id', (req: Request, res: Response) => {
  try {
    const { config, id } = req.params as { config: string; id: string };

    // Same guard the browse and file endpoints use. Without it, a config of
    // "../../etc" walks straight out of the backup disk via path.join.
    if (!SAFE_SEGMENT.test(config) || !SAFE_SEGMENT.test(id)) {
      return res.status(400).json({ error: 'invalid config or snapshot id' });
    }

    const configDir = backupConfigDir(BACKUP_DISK, config);
    const snapPath = path.join(configDir, id);
    const infoXmlPath = path.join(configDir, `${id}.info.xml`);

    if (!fs.existsSync(snapPath) || !fs.existsSync(infoXmlPath)) {
      return res.status(404).json({ error: 'snapshot not found' });
    }
    
    const details: any = {
      config,
      id,
      path: snapPath,
    };
    
    // Read metadata from info.xml
    try {
      const xml = fs.readFileSync(infoXmlPath, 'utf8');
      const dateMatch = xml.match(/<date>(.*?)<\/date>/);
      const descMatch = xml.match(/<description>(.*?)<\/description>/);
      if (dateMatch) details.date = dateMatch[1];
      if (descMatch) details.description = descMatch[1];
    } catch (e) {}
    
    res.json(details);
  } catch (error) {
    const err = error as Error;
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Browse snapshot filesystem
// ---------------------------------------------------------------------------

type BrowseItemType = 'directory' | 'file' | 'symlink' | 'other';

interface BrowseItem {
  name: string;
  type: BrowseItemType;
  owner: string;
  group: string;
  size: number;
  modified: string;
  permissions: string;
  target?: string;
}

/**
 * Matches one entry of `ls -lA --time-style=long-iso`:
 *   drwxr-xr-x 2 root root 4096 2026-09-17 21:19 name
 * Groups: permissions, owner, group, size, date, time, name.
 * Device nodes print "major, minor" where the size goes and so do not match;
 * they are skipped rather than reported with a bogus size.
 */
const LS_ENTRY =
  /^(\S+)\s+\d+\s+(\S+)\s+(\S+)\s+(\d+)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+(.+)$/;

function typeFromPermissions(permissions: string): BrowseItemType {
  switch (permissions[0]) {
    case 'd':
      return 'directory';
    case 'l':
      return 'symlink';
    case '-':
      return 'file';
    default:
      return 'other';
  }
}

function parseLsOutput(output: string): BrowseItem[] {
  const items: BrowseItem[] = [];

  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('total ')) continue;

    const match = LS_ENTRY.exec(trimmed);
    if (!match) continue;

    const [, permissions, owner, group, size, date, time, rawName] = match;
    const type = typeFromPermissions(permissions);

    let name = rawName;
    let target: string | undefined;

    if (type === 'symlink') {
      const arrow = rawName.indexOf(' -> ');
      if (arrow !== -1) {
        name = rawName.slice(0, arrow);
        target = rawName.slice(arrow + 4);
      }
    }

    items.push({
      name,
      type,
      owner,
      group,
      size: Number(size),
      modified: `${date}T${time}:00`,
      permissions: permissions.slice(1, 10),
      ...(target !== undefined ? { target } : {}),
    });
  }

  return items;
}

/**
 * Lists a directory with `ls -lA`, under sudo for root-owned snapshot trees.
 * Arguments are passed as an array rather than a shell string, so a crafted
 * path cannot break out into a shell command. `--` stops a path that begins
 * with a dash being read as an option.
 */
function listDirectory(targetPath: string, useSudo: boolean): BrowseItem[] {
  const lsArgs = ['-lA', '--time-style=long-iso', '--', targetPath];

  const output = useSudo
    ? execFileSync('sudo', ['-n', 'ls', ...lsArgs], { encoding: 'utf8', timeout: 15_000 })
    : execFileSync('ls', lsArgs, { encoding: 'utf8', timeout: 15_000 });

  return parseLsOutput(output);
}

/**
 * Resolves a caller-supplied subPath against the snapshot root. Returns null
 * if it escapes that root (via `..`, an absolute path, or a NUL byte).
 */
function resolveSubPath(basePath: string, subPath: string): string | null {
  const resolvedBase = path.resolve(basePath);
  if (!subPath) return resolvedBase;
  if (subPath.includes('\0')) return null;

  const resolved = path.resolve(resolvedBase, subPath);
  const escapes =
    resolved !== resolvedBase && !resolved.startsWith(resolvedBase + path.sep);

  return escapes ? null : resolved;
}

/**
 * Resolves every symlink in `p`. Local snapshot trees are root-owned (0750),
 * so resolving inside them needs the same privilege as listing them does.
 * `-n` so a missing sudoers entry fails immediately rather than waiting on a
 * password prompt that will never be answered.
 */
function realPathOf(p: string, useSudo: boolean): string {
  if (useSudo) {
    return execFileSync('sudo', ['-n', 'realpath', '-e', '--', p], {
      encoding: 'utf8',
      timeout: 15_000,
    }).trim();
  }
  return fs.realpathSync(p);
}

type Contained =
  | { ok: true; path: string }
  | { ok: false; status: number; error: string };

/**
 * Decides where a request may actually read, after symlinks.
 *
 * resolveSubPath() compares paths as strings and never touches the
 * filesystem, so it cannot see symlinks. A link inside a snapshot pointing at
 * an absolute path passes it untouched, and `sudo cat` then follows the link
 * as root: `ln -s /etc/shadow ~/x`, wait for the next hourly snapshot, and the
 * preview endpoint returns the live /etc/shadow. Absolute links are also
 * common in root snapshots anyway, where following one silently shows the
 * live host's file instead of the snapshot's.
 *
 * So resolve both the snapshot root and the target, and require the resolved
 * target to lie inside the resolved root. Resolving the root as well is what
 * keeps symlinked snapshots working: snapshots/home/747 -> ../../home/747
 * resolves to the real subvolume, and its contents resolve beneath that.
 *
 * The caller must hand the returned, already-resolved path to ls/cat rather
 * than the original, so nothing is resolved a second time. It also means ls
 * is never given a symlink as its argument, which is why browsing into a
 * symlinked snapshot needs no `ls -H`.
 */
function containedPath(basePath: string, subPath: string, useSudo: boolean): Contained {
  const lexical = resolveSubPath(basePath, subPath);
  if (lexical === null) {
    return { ok: false, status: 403, error: 'Access denied' };
  }

  let realBase: string;
  let realTarget: string;
  try {
    realBase = realPathOf(basePath, useSudo);
    realTarget = realPathOf(lexical, useSudo);
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { message: string };
    if (err.code === 'ENOENT' || /No such file or directory/i.test(err.message)) {
      return { ok: false, status: 404, error: 'Path not found' };
    }
    if (err.code === 'EACCES' || /Permission denied/i.test(err.message)) {
      return { ok: false, status: 403, error: 'Permission denied' };
    }
    if (/a password is required|not allowed|a terminal is required/i.test(err.message)) {
      console.error('sudo refused realpath: sudoers needs a NOPASSWD rule for /usr/bin/realpath');
      return { ok: false, status: 500, error: 'Server is not permitted to resolve snapshot paths' };
    }
    console.error(`realpath failed for ${lexical}:`, err.message);
    return { ok: false, status: 500, error: 'Could not resolve path' };
  }

  const inside = realTarget === realBase || realTarget.startsWith(realBase + path.sep);
  if (!inside) {
    console.warn(`Refused ${lexical}: resolves to ${realTarget}, outside ${realBase}`);
    return { ok: false, status: 403, error: 'Access denied' };
  }

  return { ok: true, path: realTarget };
}

/** True for a permission failure from fs, from ls/cat/realpath, or from containedPath. */
function isPermissionDenied(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException & { message?: string };
  return err?.code === 'EACCES' || /Permission denied/i.test(err?.message ?? '');
}

/**
 * Picks the privilege a snapshot read runs with: the server's own user first,
 * on both disks, and `sudo -n` only after a permission error.
 *
 * With snapper's ACL in place (ALLOW_GROUPS + SYNC_ACL) the local snapshot
 * trees are readable by the server's user directly, so nothing needs root.
 * What an ACL cannot cover still falls through to sudo: btrfs receive
 * preserves ownership and modes, so a received home snapshot keeps
 * /home/gitlab-runner at 0700 owned by gitlab-runner, exactly as on the
 * source. The same applies on a machine where the ACL is not set up yet.
 *
 * `op` must throw on permission failure (see isPermissionDenied) rather than
 * returning an error value, or the retry cannot see it.
 */
function withSnapshotPrivilege<T>(op: (useSudo: boolean) => T): T {
  try {
    return op(false);
  } catch (error) {
    if (!isPermissionDenied(error)) throw error;
    return op(true);
  }
}

/** containedPath, but throwing on permission failure so withSnapshotPrivilege can retry. */
function containedOrThrow(basePath: string, subPath: string, useSudo: boolean): Contained {
  const contained = containedPath(basePath, subPath, useSudo);
  if (!contained.ok && contained.error === 'Permission denied') {
    const err: NodeJS.ErrnoException = new Error('Permission denied');
    err.code = 'EACCES';
    throw err;
  }
  return contained;
}

function snapshotBasePath(queryPath: string, config: string, id: string): string {
  if (isBackupPath(queryPath)) return path.join(backupConfigDir(queryPath, config), id);
  return path.join(localConfigDir(config), id);
}

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

app.get('/api/snapshots/:config/:id/browse', (req: Request, res: Response) => {
  const { config, id } = req.params as { config: string; id: string };

  // Both land in a filesystem path, so constrain them to safe segments.
  if (!SAFE_SEGMENT.test(config) || !SAFE_SEGMENT.test(id)) {
    return res.status(400).json({ error: 'Invalid config or snapshot id' });
  }

  const queryPath = (req.query.path as string) || BACKUP_DISK;
  const subPath = (req.query.subPath as string) || '';

  const basePath = snapshotBasePath(queryPath, config, id);
  let targetPath = basePath;

  try {
    const result = withSnapshotPrivilege((useSudo) => {
      const contained = containedOrThrow(basePath, subPath, useSudo);
      if (!contained.ok) return contained;
      targetPath = contained.path;
      return { ok: true as const, items: listDirectory(contained.path, useSudo) };
    });
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    const items = result.items;

    items.sort((a, b) => {
      const aDir = a.type === 'directory';
      const bDir = b.type === 'directory';
      if (aDir !== bDir) return aDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    const parent = subPath ? path.posix.dirname(subPath) : null;

    res.json({
      items,
      currentPath: subPath,
      parentPath: parent === '.' ? '' : parent,
    });
  } catch (error) {
    const err = error as Error;
    console.error(`Browse failed for ${targetPath}:`, err.message);

    if (/No such file or directory/i.test(err.message)) {
      return res.status(404).json({ error: 'Path not found' });
    }
    if (/Permission denied|not allowed/i.test(err.message)) {
      return res.status(403).json({ error: 'Permission denied' });
    }
    res.status(500).json({ error: 'Browse failed' });
  }
});


// ---------------------------------------------------------------------------
// Read one file inside a snapshot, for preview
// ---------------------------------------------------------------------------

/** Text is capped lower than images: it all has to fit on screen anyway. */
const MAX_TEXT_BYTES = 1024 * 1024; // 1 MB
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
const READ_CAP = MAX_IMAGE_BYTES;

/**
 * Image formats recognised by magic bytes rather than by extension, so a
 * mislabelled file is still classified correctly. SVG is deliberately absent:
 * it is XML, so it is served down the text path instead of being handed to an
 * <img> tag.
 */
const IMAGE_SIGNATURES: ReadonlyArray<{ mime: string; test: (b: Buffer) => boolean }> = [
  { mime: 'image/png', test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/jpeg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/gif', test: (b) => b.subarray(0, 6).toString('latin1') === 'GIF87a' || b.subarray(0, 6).toString('latin1') === 'GIF89a' },
  { mime: 'image/webp', test: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
  { mime: 'image/bmp', test: (b) => b[0] === 0x42 && b[1] === 0x4d },
];

function detectImageMime(buffer: Buffer): string | null {
  if (buffer.length < 12) return null;
  for (const sig of IMAGE_SIGNATURES) {
    if (sig.test(buffer)) return sig.mime;
  }
  return null;
}

/**
 * Treats a buffer as text if its first 8 KiB carry no NUL byte and decode as
 * valid UTF-8. This catches source, config and log files regardless of
 * extension, and rejects binaries without needing a format list.
 */
function looksLikeText(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 8192);
  if (sample.includes(0)) return false;

  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(sample);
  return !decoded.includes('�');
}

function readFileCapped(targetPath: string, useSudo: boolean): Buffer {
  if (useSudo) {
    return execFileSync('sudo', ['-n', 'cat', '--', targetPath], {
      maxBuffer: READ_CAP + 1024,
      timeout: 15_000,
    });
  }

  // Readable directly: check the size before pulling it into memory, so a
  // huge file is refused rather than buffered.
  const stat = fs.statSync(targetPath);
  if (stat.isDirectory()) {
    const err: NodeJS.ErrnoException = new Error('Is a directory');
    err.code = 'EISDIR';
    throw err;
  }
  if (stat.size > READ_CAP) {
    const err: NodeJS.ErrnoException = new Error('File exceeds preview limit');
    err.code = 'ENOBUFS';
    throw err;
  }
  return fs.readFileSync(targetPath);
}

app.get('/api/snapshots/:config/:id/file', (req: Request, res: Response) => {
  const { config, id } = req.params as { config: string; id: string };

  if (!SAFE_SEGMENT.test(config) || !SAFE_SEGMENT.test(id)) {
    return res.status(400).json({ error: 'Invalid config or snapshot id' });
  }

  const queryPath = (req.query.path as string) || BACKUP_DISK;
  const subPath = (req.query.subPath as string) || '';

  if (!subPath) {
    return res.status(400).json({ error: 'subPath is required' });
  }

  const basePath = snapshotBasePath(queryPath, config, id);
  let targetPath = basePath;

  const name = path.posix.basename(subPath);

  try {
    const result = withSnapshotPrivilege((useSudo) => {
      const contained = containedOrThrow(basePath, subPath, useSudo);
      if (!contained.ok) return contained;
      targetPath = contained.path;
      return { ok: true as const, buffer: readFileCapped(contained.path, useSudo) };
    });
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    const buffer = result.buffer;

    const imageMime = detectImageMime(buffer);
    if (imageMime) {
      if (buffer.length > MAX_IMAGE_BYTES) {
        return res.json({
          kind: 'unsupported',
          name,
          reason: `Image is ${formatBytes(buffer.length)}; preview is limited to ${formatBytes(MAX_IMAGE_BYTES)}.`,
        });
      }
      return res.json({
        kind: 'image',
        name,
        mimeType: imageMime,
        dataUrl: `data:${imageMime};base64,${buffer.toString('base64')}`,
        size: buffer.length,
      });
    }

    if (looksLikeText(buffer)) {
      const truncated = buffer.length > MAX_TEXT_BYTES;
      return res.json({
        kind: 'text',
        name,
        content: buffer.subarray(0, MAX_TEXT_BYTES).toString('utf8'),
        truncated,
        size: buffer.length,
      });
    }

    return res.json({
      kind: 'unsupported',
      name,
      reason: 'This file is not text or a supported image format, so it cannot be displayed.',
    });
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { message: string };
    console.error(`File read failed for ${targetPath}:`, err.message);

    if (err.code === 'ENOBUFS' || /maxBuffer/i.test(err.message)) {
      return res.json({
        kind: 'unsupported',
        name,
        reason: `File is larger than the ${formatBytes(READ_CAP)} preview limit.`,
      });
    }
    if (/No such file or directory/i.test(err.message) || err.code === 'ENOENT') {
      return res.status(404).json({ error: 'File not found' });
    }
    if (/Permission denied|not allowed|a password is required/i.test(err.message) || err.code === 'EACCES') {
      return res.status(403).json({ error: 'Permission denied' });
    }
    if (/Is a directory/i.test(err.message) || err.code === 'EISDIR') {
      return res.status(400).json({ error: 'Not a file' });
    }
    res.status(500).json({ error: 'Could not read file' });
  }
});

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}




// List available configs
//
// Each disk is listed from its own snapshot directories. This used to map
// the local path '/' onto the backup disk, so the Local panel showed the
// backup's configs and snapshot counts -- and showed nothing at all while the
// backup disk was unmounted.
app.get('/api/settings', (_req: Request, res: Response) => {
  res.json({ backupDisk: BACKUP_DISK });
});

app.put('/api/settings', (req: Request, res: Response) => {
  const backupDisk = typeof req.body?.backupDisk === 'string' ? req.body.backupDisk.trim() : '';
  if (!nodePath.isAbsolute(backupDisk) || !isMountPoint(backupDisk)) {
    return res.status(400).json({ error: 'backupDisk must be an existing absolute path' });
  }
  writeSettings({ ...readSettings(), backupDisk });
  BACKUP_DISK = backupDisk;
  res.json({ backupDisk });
});

app.get('/api/configs', (req: Request, res: Response) => {
  const queryPath = (req.query.path as string) || '/';
  const local = !isBackupPath(queryPath);
  const configs: { name: string; path: string; snapshotCount: number }[] = [];

  for (const config of CONFIG_NAMES) {
    const configPath = local ? localConfigDir(config) : backupConfigDir(queryPath, config);
    const ids = listSnapshotIds(configPath, !local);
    if (ids !== null) {
      configs.push({ name: config, path: config, snapshotCount: ids.length });
    }
  }

  // mounted is false when nothing is mounted at the backup path: the folder is then empty.
  res.json({ configs, mounted: local || isMountPoint(queryPath) });
});

app.listen(PORT, HOST, () => {
  console.log(`Snapshot Sync API listening on http://${HOST}:${PORT}`);
  console.log(`Backup disk: ${BACKUP_DISK}`);
  console.log('Configs enabled: root, home, src');
});

export default app;
