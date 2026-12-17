/**
 * SnapshotComparison Component
 * 
 * Split-screen UI for comparing snapshots between local disk and backup.
 * Left panel: Local Root filesystem
 * Right panel: External Backup disk
 * Center: Bidirectional sync buttons
 */

import React, { useState, useEffect, useRef } from 'react';
import { loadConfigStatus, loadSnapshots, loadCurrentSync, loadSyncResult, loadBackupPath, saveBackupPath, loadBackupLinks, loadLocalLinks, loadSyncChain } from '../utils/snapshotApi';
import { browseSnapshot, previewFile, formatSize, formatModified } from '../utils/snapshotApi';
import type { BrowseItem, BrowseTarget, FilePreview } from '../types';
import styles from './SnapshotComparison.module.css';
import { SnapshotsTable } from './SnapshotsTable';
import { SnapshotActionMenu } from './SnapshotActionMenu';
import type { MenuItem } from './SnapshotActionMenu';
import { chainOf } from '../utils/snapshotChains';
import { DeleteDialog } from './DeleteDialog';
import { SyncDialog } from './SyncDialog';
import type { DeleteKind, DeleteResult, DeleteSide, SyncChain, SyncResult } from '../utils/snapshotApi';

/** Shown on Restore and on ←, which are still inert (NHA-93 covers only local → backup). */
const SYNC_DISABLED_HINT =
  'Not implemented yet — restoring from the backup disk is tracked separately from NHA-93';

/**
 * What the sync dialog shows: a new batch of selected local snapshots to send, or
 * (with requestId) a sync already queued or running on the host.
 */
interface SyncTarget {
  config?: string;
  ids?: string[];
  requestId?: string;
  backupLabel: string;
  backupPath: string;
}

/** How often the page checks the host for a queued or running sync. */
const SYNC_WATCH_MS = 5000;

/**
 * Separator inside state keys. NUL rather than something readable like '::'
 * because NUL is the one character that cannot appear in a Linux path or a
 * snapper config name, so a key can never be ambiguous; '/mnt/a::b' is a
 * legal path. Named so that it doesn't show up as a bare ^@ in diffs.
 */
const KEY_SEP = '\u0000';

/**
 * Identifies one config on one disk.
 *
 * Both panels can show a config of the same name -- `home` exists locally and
 * on the backup disk -- so state keyed by config name alone is shared between
 * them. It was: whichever panel expanded `home` first fetched its snapshot
 * list, and the other panel displayed that same list, so a backup-only id such
 * as 747 appeared under the local disk and could not be browsed there.
 *
 * Keyed by the disk's path rather than by which side of the screen it sits
 * on, so the key follows the disk through Swap and through a changed path in
 * Settings. NUL cannot occur in a path or a config name, so it cannot collide.
 */
const configKey = (diskPath: string, config: string) => `${diskPath}${KEY_SEP}${config}`;

/** Identifies one snapshot of one config on one disk. See configKey. */
const snapshotKey = (diskPath: string, config: string, id: string) =>
  `${configKey(diskPath, config)}${KEY_SEP}${id}`;

/** Leading glyph for each kind of directory entry in the browse modal. */
const ENTRY_ICON: Record<BrowseItem['type'], string> = {
  directory: '📁',
  file: '📄',
  symlink: '🔗',
  other: '⚙️',
};

interface SnapperConfig {
  name: string;
  path: string;
  snapshotCount: number;
  lastBackup?: string;
}

interface DiskSide {
  label: string;
  path: string;
  configs: SnapperConfig[];
  type: 'local' | 'external';
  /** False when the backup disk is not mounted. Always true for the local disk. */
  mounted: boolean;
}

/** The open delete dialog: which snapshots, on which disk, and which side they are on. */
interface DeleteTarget {
  side: DeleteSide;
  diskLabel: string;
  /**
   * The backup disk the check compares against. The API always takes the backup
   * disk's path; `side` says which disk the snapshots are deleted from.
   */
  diskPath: string;
  /** The disk whose list shows the snapshots: deselected and re-read after the delete. */
  listPath: string;
  config: string;
  ids: string[];
  /** 'leftover' removes local folders whose snapshot is gone. */
  kind?: DeleteKind;
}

/** How often the open snapshot lists are re-read, to catch snapper's own changes. */
const LIST_REFRESH_MS = 60_000;
/** Links behind the list are read again after this long, at most LINKS_RETRY_MAX times. */
const LINKS_RETRY_MS = 3000;
const LINKS_RETRY_MAX = 5;

/** The open row menu: which snapshot it is for, and where to draw it. */
interface SnapshotMenu {
  diskPath: string;
  diskType: DiskSide['type'];
  config: string;
  snapshotId: string;
  x: number;
  y: number;
}

interface AppSettings {
  localPath: string;
  externalPath: string;
}
const settingsKey = 'snapshot-comparison-settings';

const defaultSettings: AppSettings = {
  localPath: '/',
  externalPath: '',
};

export const SnapshotComparison: React.FC = () => {
  const [settings, setSettings] = useState<AppSettings>(() => {
    const saved = localStorage.getItem(settingsKey);
    return saved ? JSON.parse(saved) : defaultSettings;
  });

  const [left, setLeft] = useState<DiskSide>({
    label: 'Local Root',
    path: settings.localPath,
    configs: [],
    type: 'local',
    mounted: true,
  });

  const [right, setRight] = useState<DiskSide>({
    label: 'External Backup',
    path: settings.externalPath,
    configs: [],
    type: 'external',
    mounted: true,
  });

  const [selectedConfigs, setSelectedConfigs] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedConfigs, setExpandedConfigs] = useState<Set<string>>(new Set());
  const [loadedSnapshots, setLoadedSnapshots] = useState<Record<string, any[]>>({});
  // The latest lists, for the periodic refresh to compare against without re-arming its timer.
  const loadedRef = useRef(loadedSnapshots);
  loadedRef.current = loadedSnapshots;
  const [selectedSnapshots, setSelectedSnapshots] = useState<Set<string>>(new Set());
  const [selectedConfigLeft, setSelectedConfigLeft] = useState<string | null>(null);
  const [selectedConfigRight, setSelectedConfigRight] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  // Browse modal. `browseTarget` non-null means the modal is open.
  const [browseTarget, setBrowseTarget] = useState<BrowseTarget | null>(null);
  const [browseItems, setBrowseItems] = useState<BrowseItem[]>([]);
  const [browsePath, setBrowsePath] = useState('');
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);

  // Parent links per backup config, keyed by configKey: { snapshotId: parentId | null }.
  const [parentLinks, setParentLinks] = useState<Record<string, Record<string, string | null>>>({});
  // Re-reads of links that were behind the list: how many so far, and the pending timer.
  const linkRetries = useRef<Record<string, number>>({});
  const linkRetryTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  // The open row menu (⋯ or right-click). Null means closed.
  const [menu, setMenu] = useState<SnapshotMenu | null>(null);
  // The sync chain of the config the open menu is on (local disk only), NHA-127.
  const [menuChain, setMenuChain] = useState<SyncChain | 'loading' | { error: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [syncTarget, setSyncTarget] = useState<SyncTarget | null>(null);
  // The sync queued or running on the host, if any. Lets the page show a sync
  // whose dialog was closed, or that started before a reload.
  const [activeSync, setActiveSync] = useState<string | null>(null);

  // File preview, layered over the browse list. Null means nothing is open.
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const saveSettings = (newSettings: AppSettings) => {
    setSettings(newSettings);
    localStorage.setItem(settingsKey, JSON.stringify(newSettings));
  };

  const refreshConfigs = async () => {
    setLoading(true);
    try {
      // allSettled, not all: one disk failing must not blank the other panel.
      const [leftResult, rightResult] = await Promise.allSettled([
        loadConfigStatus(left.path),
        loadConfigStatus(right.path),
      ]);
      setLeft((prev) => ({
        ...prev,
        configs: leftResult.status === 'fulfilled' ? leftResult.value.configs : [],
        mounted: leftResult.status === 'fulfilled' ? leftResult.value.mounted : prev.mounted,
      }));
      setRight((prev) => ({
        ...prev,
        configs: rightResult.status === 'fulfilled' ? rightResult.value.configs : [],
        mounted: rightResult.status === 'fulfilled' ? rightResult.value.mounted : prev.mounted,
      }));
      const failed: string[] = [];
      for (const [disk, result] of [
        [left, leftResult],
        [right, rightResult],
      ] as const) {
        if (result.status === 'rejected') {
          console.error(`Failed to load configs for ${disk.label} (${disk.path}):`, result.reason);
          failed.push(disk.label);
        }
      }
      setError(failed.length ? `Could not load configs for ${failed.join(' and ')}` : null);
    } finally {
      setLoading(false);
    }
  };

  // The backup path comes from the server. The effect below refreshes the configs.
  useEffect(() => {
    loadBackupPath()
      .then((backupDisk) => {
        if (!backupDisk) return;
        setRight((prev) => ({ ...prev, path: backupDisk }));
        setSettings((prev) => ({ ...prev, externalPath: backupDisk }));
      })
      .catch((err) => console.error('Could not load backup path:', err));
  }, []);

  useEffect(() => {
    refreshConfigs();
  }, [left.path, right.path]);

  const handleSwap = () => {
    const temp = left;
    setLeft(right);
    setRight(temp);
  };

  const handleSettingsSave = async (newSettings: AppSettings) => {
    try {
      await saveBackupPath(newSettings.externalPath);
    } catch (err) {
      setError(`Could not save backup path: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    saveSettings(newSettings);
    setLeft((prev) => ({ ...prev, path: newSettings.localPath }));
    setRight((prev) => ({ ...prev, path: newSettings.externalPath }));
    setShowSettings(false);
  };

  const toggleConfig = (configName: string) => {
    const newSelected = new Set(selectedConfigs);
    if (newSelected.has(configName)) {
      newSelected.delete(configName);
    } else {
      newSelected.add(configName);
    }
    setSelectedConfigs(newSelected);
  };

  /**
   * Expands or collapses one config on one disk, fetching its snapshots from
   * that disk's own path.
   *
   * The path used to be hardcoded -- left fetched from '/', right from the
   * backup disk -- regardless of Settings and of Swap, so after a Swap the left
   * panel was labelled as the backup disk while fetching from '/'.
   *
   * Expansion is applied immediately and the list refetched on every expand:
   * snapper adds snapshots hourly, so a list cached for the life of the page
   * goes stale. A previously loaded list stays on screen while the refetch
   * runs, rather than blanking.
   */
  const toggleExpanded = async (
    configName: string,
    diskSide: 'left' | 'right',
    diskPath: string
  ) => {
    const key = configKey(diskPath, configName);
    const expanding = !expandedConfigs.has(key);

    // Functional update: the fetch below awaits, and deriving the new set from
    // a value captured before the await would undo any expand or collapse the
    // user made in the meantime.
    setExpandedConfigs((prev) => {
      const next = new Set(prev);
      if (expanding) next.add(key);
      else next.delete(key);
      return next;
    });

    if (!expanding) return;

    if (diskSide === 'left') {
      setSelectedConfigLeft(configName);
      if (!selectedConfigRight) {
        setSelectedConfigRight(configName);
      }
    } else {
      setSelectedConfigRight(configName);
    }

    try {
      setLoading(true);
      const snapshots = await loadSnapshots(configName, diskPath);
      setLoadedSnapshots((prev) => ({ ...prev, [key]: snapshots }));
      // The list changed, so the links read for it may be stale too.
      setParentLinks((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    } catch (err) {
      console.error(`Failed to load snapshots for ${configName} on ${diskPath}:`, err);
      setError(`Failed to load snapshots for ${configName} on ${diskPath}`);
    } finally {
      setLoading(false);
    }
  };

  // Parent links are read once per expanded config: from the backup disk for the
  // external disk, from the local export for the local disk. The
  // reload in toggleExpanded drops them, so they are read again after a change.
  // The links come from an export the host rewrites right after a sync, which can land
  // a moment after the list is re-read: links that lack a listed snapshot are behind,
  // so they are read again a few seconds later (up to LINKS_RETRY_MAX times).
  useEffect(() => {
    for (const disk of [left, right]) {
      if (disk.type === 'external' && !disk.mounted) continue;
      for (const cfg of disk.configs) {
        const key = configKey(disk.path, cfg.name);
        if (!expandedConfigs.has(key)) continue;
        const have = parentLinks[key];
        if (have) {
          const listed = (loadedSnapshots[key] ?? []).filter((sn: any) => !sn.ghost).map((sn: any) => sn.id);
          const behind = listed.some((id: string) => !(id in have));
          if (!behind) {
            linkRetries.current[key] = 0;
          } else if (!linkRetryTimers.current[key] && (linkRetries.current[key] ?? 0) < LINKS_RETRY_MAX) {
            linkRetries.current[key] = (linkRetries.current[key] ?? 0) + 1;
            linkRetryTimers.current[key] = setTimeout(() => {
              delete linkRetryTimers.current[key];
              setParentLinks((prev) => {
                const next = { ...prev };
                delete next[key];
                return next;
              });
            }, LINKS_RETRY_MS);
          }
          continue;
        }
        const read =
          disk.type === 'external'
            ? loadBackupLinks(cfg.name, disk.path)
            : loadLocalLinks(cfg.name, disk.path);
        read
          .then((parentOf) => setParentLinks((prev) => ({ ...prev, [key]: parentOf })))
          .catch((err) => console.error(`Could not read links for ${cfg.name} on ${disk.path}:`, err));
      }
    }
  }, [expandedConfigs, parentLinks, loadedSnapshots, left, right]);

  // Clear pending link re-reads when the page goes away.
  useEffect(
    () => () => {
      Object.values(linkRetryTimers.current).forEach((t) => clearTimeout(t));
    },
    [],
  );

  /** Adds snapshots to the selection of one config on one disk. Never removes any. */
  const selectSnapshots = (diskPath: string, configName: string, ids: string[]) => {
    setSelectedSnapshots((prev) => {
      const next = new Set(prev);
      ids.forEach((id) => next.add(snapshotKey(diskPath, configName, id)));
      return next;
    });
  };

  /** Clears the selection of one config on one disk. */
  const clearSelection = (diskPath: string, configName: string) => {
    const prefix = configKey(diskPath, configName) + KEY_SEP;
    setSelectedSnapshots((prev) => {
      const next = new Set(prev);
      Array.from(prev).forEach((k) => {
        if (k.startsWith(prefix)) next.delete(k);
      });
      return next;
    });
  };

  // When a menu opens on a local snapshot, read that config's sync chain (NHA-127).
  useEffect(() => {
    if (!menu || menu.diskType !== 'local') {
      setMenuChain(null);
      return;
    }
    const backup = left.type === 'external' ? left : right.type === 'external' ? right : null;
    if (!backup) {
      setMenuChain({ error: 'Show the backup disk on the other side to see the sync chain.' });
      return;
    }
    let alive = true;
    setMenuChain('loading');
    loadSyncChain(menu.config, backup.path)
      .then((chain) => alive && setMenuChain(chain))
      .catch((error) => alive && setMenuChain({ error: error instanceof Error ? error.message : String(error) }));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu?.diskPath, menu?.config, menu?.snapshotId, menu?.diskType]);

  /** Opens the delete dialog for the selected snapshots of one config on one disk. */
  const openDelete = (disk: DiskSide, configName: string, ids: string[]) => {
    const local = disk.type === 'local';
    setDeleteTarget({
      side: local ? 'source' : 'backup',
      diskLabel: disk.label,
      // A local delete is checked against the backup disk shown on the other side
      // (empty when none is shown; the dialog then says so).
      diskPath: local ? backupDisk?.path ?? '' : disk.path,
      listPath: disk.path,
      config: configName,
      ids,
    });
  };

  /** Removes snapshots from the selection of one config on one disk. */
  const deselectSnapshots = (diskPath: string, configName: string, ids: string[]) => {
    setSelectedSnapshots((prev) => {
      const next = new Set(prev);
      ids.forEach((id) => next.delete(snapshotKey(diskPath, configName, id)));
      return next;
    });
  };

  /** Reloads one config's snapshot list on one disk after a delete. */
  const reloadSnapshots = async (diskPath: string, configName: string) => {
    const key = configKey(diskPath, configName);
    try {
      const snapshots = await loadSnapshots(configName, diskPath);
      setLoadedSnapshots((prev) => ({ ...prev, [key]: snapshots }));
      setParentLinks((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    } catch (err) {
      console.error(`Failed to reload snapshots for ${configName} on ${diskPath}:`, err);
      setError(`Failed to reload snapshots for ${configName} on ${diskPath}`);
    }
  };

  /** After a delete: drop the deleted ids from the selection and reload the lists. */
  const handleDeleteDone = (result: DeleteResult) => {
    // Refresh the list the snapshots were picked from (for a local delete that is not
    // result.path, which is the backup disk the check compared against).
    const diskPath = deleteTarget?.listPath ?? result.path;
    if (!diskPath) return;
    deselectSnapshots(diskPath, result.config, result.deleted);
    reloadSnapshots(diskPath, result.config);
    refreshConfigs();
  };

  // Re-read the open lists now and then. Snapper adds and removes snapshots on its
  // own schedule, and snapshots can be deleted from a terminal; without this the
  // page shows them until a reload, and a sync of a removed one is refused.
  // A selection whose snapshot is gone (or is a leftover) is dropped.
  useEffect(() => {
    const timer = setInterval(async () => {
      for (const key of expandedConfigs) {
        const sep = key.lastIndexOf(KEY_SEP);
        const diskPath = key.slice(0, sep);
        const configName = key.slice(sep + 1);
        let fresh: any[];
        try {
          fresh = await loadSnapshots(configName, diskPath);
        } catch {
          continue; // the next round tries again; a passing error is not worth a banner
        }
        const signature = (list: any[]) => list.map((sn) => `${sn.id}${sn.ghost ? 'g' : ''}`).join(',');
        if (signature(loadedRef.current[key] ?? []) === signature(fresh)) continue;
        setLoadedSnapshots((prev) => ({ ...prev, [key]: fresh }));
        setParentLinks((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
        const keep = new Set(fresh.filter((sn) => !sn.ghost).map((sn) => snapshotKey(diskPath, configName, sn.id)));
        const prefix = key + KEY_SEP;
        setSelectedSnapshots((prev) => {
          const next = new Set([...prev].filter((k) => !k.startsWith(prefix) || keep.has(k)));
          return next.size === prev.size ? prev : next;
        });
      }
    }, LIST_REFRESH_MS);
    return () => clearInterval(timer);
  }, [expandedConfigs]);

  const toggleSnapshot = (diskPath: string, configName: string, snapshotId: string) => {
    const key = snapshotKey(diskPath, configName, snapshotId);
    setSelectedSnapshots((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  /** Opens the row menu for one snapshot, at the ⋯ button or right-click position. */
  const openMenu = (
    diskPath: string,
    diskType: DiskSide['type'],
    config: string,
    snapshotId: string,
    x: number,
    y: number
  ) => setMenu({ diskPath, diskType, config, snapshotId, x, y });

  // Sync goes one way only: from the local disk to the backup disk, whichever side each is on.
  const localDisk = left.type === 'local' ? left : right.type === 'local' ? right : null;
  const backupDisk = left.type === 'external' ? left : right.type === 'external' ? right : null;

  /** The local selection, grouped by config: { config: [ids] }. */
  const localSelection = (): Record<string, string[]> => {
    const byConfig: Record<string, string[]> = {};
    if (!localDisk) return byConfig;
    const prefix = localDisk.path + KEY_SEP;
    selectedSnapshots.forEach((k) => {
      if (!k.startsWith(prefix)) return;
      const [config, id] = k.slice(prefix.length).split(KEY_SEP);
      (byConfig[config] ||= []).push(id);
    });
    return byConfig;
  };

  /** Why the sync button is off, or null when it can open the dialog. */
  const syncBlockedReason = (): string | null => {
    if (!localDisk || !backupDisk) return 'Needs a local disk and a backup disk';
    if (!backupDisk.mounted) return `The backup disk is not mounted at ${backupDisk.path}`;
    if (activeSync) return 'A sync is already running; wait for it to finish';
    const configs = Object.keys(localSelection());
    if (configs.length === 0) return 'Select local snapshots to send to the backup disk';
    if (configs.length > 1) {
      return `Selected in ${configs.join(' and ')}: sync one config at a time (Clear the others)`;
    }
    return null;
  };

  /** Opens the sync dialog for the selected local snapshots of one config. */
  const openSync = (configName?: string, ids?: string[]) => {
    if (!backupDisk) return;
    let config = configName;
    let chosen = ids;
    if (!config || !chosen) {
      const entries = Object.entries(localSelection());
      if (entries.length !== 1) return;
      [config, chosen] = entries[0];
    }
    setSyncTarget({
      config,
      ids: [...chosen].sort((a, b) => Number(a) - Number(b)),
      backupLabel: backupDisk.label,
      backupPath: backupDisk.path,
    });
  };

  // Watch the host for a queued or running sync. When one ends while its dialog is
  // closed, apply its result here, as the dialog would have.
  const handleSyncDoneRef = useRef<(result: SyncResult) => void>(() => undefined);
  useEffect(() => {
    let alive = true;
    let last: string | null = null;
    const check = async () => {
      let current: string | null;
      try {
        current = await loadCurrentSync();
      } catch {
        return; // the API is restarting, or sync is not set up; try again next time
      }
      if (!alive) return;
      if (last && current !== last) {
        try {
          const result = await loadSyncResult(last);
          if (alive && result.status !== 'pending' && result.status !== 'running') {
            handleSyncDoneRef.current(result);
          }
        } catch {
          // the result is gone or unreadable; the next reload shows the lists as they are
        }
      }
      last = current;
      setActiveSync(current);
    };
    check();
    const timer = setInterval(check, SYNC_WATCH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  /** Opens the sync dialog on the sync that is queued or running on the host. */
  const showActiveSync = () => {
    if (!activeSync || !backupDisk) return;
    setSyncTarget({ requestId: activeSync, backupLabel: backupDisk.label, backupPath: backupDisk.path });
  };

  /** After a sync: deselect what reached the backup disk and reload both lists. */
  const handleSyncDone = (result: SyncResult) => {
    const config = result.config ?? syncTarget?.config;
    const backupPath = result.path ?? syncTarget?.backupPath;
    if (!config || !backupPath) return;
    const sent = (result.results ?? []).filter((r) => r.status === 'ok').map((r) => r.id);
    if (localDisk && sent.length > 0) deselectSnapshots(localDisk.path, config, sent);
    reloadSnapshots(backupPath, config);
    refreshConfigs();
  };
  handleSyncDoneRef.current = handleSyncDone;

  /**
   * Loads one directory of a snapshot into the browse modal.
   * `subPath` is relative to the snapshot root; '' is the root itself.
   */
  const loadBrowsePath = async (target: BrowseTarget, subPath: string) => {
    setBrowseLoading(true);
    setBrowseError(null);
    closePreview();
    try {
      const data = await browseSnapshot(target, subPath);
      setBrowseItems(data.items);
      setBrowsePath(data.currentPath);
    } catch (err) {
      setBrowseError(err instanceof Error ? err.message : 'Browse failed');
      setBrowseItems([]);
    } finally {
      setBrowseLoading(false);
    }
  };

  const handleBrowse = async (config: string, snapshotId: string, diskPath: string) => {
    const target: BrowseTarget = { config, snapshotId, diskPath };
    setBrowseTarget(target);
    setBrowsePath('');
    await loadBrowsePath(target, '');
  };

  /**
   * Directories are descended into; anything else is opened in the preview
   * pane, which reports for itself when a file cannot be displayed.
   */
  const handleBrowseEnter = (item: BrowseItem) => {
    if (!browseTarget) return;

    const next = browsePath ? `${browsePath}/${item.name}` : item.name;

    if (item.type === 'directory') {
      void loadBrowsePath(browseTarget, next);
      return;
    }
    void openPreview(browseTarget, next);
  };

  const openPreview = async (target: BrowseTarget, subPath: string) => {
    setPreviewLoading(true);
    setPreviewError(null);
    setPreview(null);
    try {
      setPreview(await previewFile(target, subPath));
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : 'Could not read file');
    } finally {
      setPreviewLoading(false);
    }
  };

  const closePreview = () => {
    setPreview(null);
    setPreviewError(null);
    setPreviewLoading(false);
  };

  /** Jumps to a breadcrumb segment. `depth` of 0 is the snapshot root. */
  const handleBrowseCrumb = (depth: number) => {
    if (!browseTarget) return;
    const next = browsePath.split('/').filter(Boolean).slice(0, depth).join('/');
    if (next === browsePath) return;
    void loadBrowsePath(browseTarget, next);
  };

  const closeBrowse = () => {
    setBrowseTarget(null);
    setBrowseItems([]);
    setBrowsePath('');
    setBrowseError(null);
    closePreview();
  };

  const handleRestore = (config: string, snapshotId: string) => {
    console.log(`[handleRestore] config=${config}, id=${snapshotId}`);

  };

  return (
    <div className={styles.container}>
      <header className={styles.header}>
        <h1>📸 Snapshot Comparison & Sync</h1>
        <div className={styles.headerControls}>
          <button
            onClick={handleSwap}
            className={styles.swapBtn}
            title="Swap left and right"
          >
            ⇄ Swap Sides
          </button>
          <button
            onClick={() => setShowSettings(!showSettings)}
            className={styles.settingsBtn}
          >
            ⚙️ Settings
          </button>
        </div>
      </header>

      {showSettings && (
        <SettingsPanel
          settings={settings}
          onSave={handleSettingsSave}
          onClose={() => setShowSettings(false)}
        />
      )}

      {error && <div className={styles.error}>{error}</div>}

      {browseTarget && (
        <div className={styles.modal} onClick={closeBrowse}>
          <div className={styles.modalContent} onClick={(e) => e.stopPropagation()}>
            <div className={styles.modalHeader}>
              <h2>📂 {browseTarget.config} · snapshot {browseTarget.snapshotId}</h2>
              <button onClick={closeBrowse} title="Close">✕</button>
            </div>

            <nav className={styles.breadcrumb} aria-label="Snapshot path">
              <button
                className={styles.crumb}
                onClick={() => handleBrowseCrumb(0)}
                disabled={browsePath === ''}
                aria-current={browsePath === '' ? 'page' : undefined}
              >
                root
              </button>
              {browsePath
                .split('/')
                .filter(Boolean)
                .map((segment, index, segments) => (
                  <React.Fragment key={`${segment}-${index}`}>
                    <span className={styles.crumbSep}>/</span>
                    <button
                      className={styles.crumb}
                      onClick={() => handleBrowseCrumb(index + 1)}
                      disabled={index === segments.length - 1}
                      aria-current={index === segments.length - 1 ? 'page' : undefined}
                    >
                      {segment}
                    </button>
                  </React.Fragment>
                ))}
            </nav>

            {(previewLoading || previewError || preview) && (
              <div className={styles.preview}>
                <div className={styles.previewHeader}>
                  <strong className={styles.previewName}>
                    {preview?.name ?? 'Preview'}
                  </strong>
                  <button onClick={closePreview} title="Close preview">✕</button>
                </div>

                <div className={styles.previewBody}>
                  {previewLoading && <p className={styles.browseNotice}>Reading file…</p>}

                  {!previewLoading && previewError && (
                    <p className={styles.browseError}>{previewError}</p>
                  )}

                  {!previewLoading && preview?.kind === 'text' && (
                    <>
                      <pre className={styles.previewText}>{preview.content}</pre>
                      {preview.truncated && (
                        <p className={styles.browseNotice}>
                          Showing the first 1 MB of {formatSize(preview.size)}.
                        </p>
                      )}
                    </>
                  )}

                  {!previewLoading && preview?.kind === 'image' && (
                    <img
                      className={styles.previewImage}
                      src={preview.dataUrl}
                      alt={preview.name}
                    />
                  )}

                  {!previewLoading && preview?.kind === 'unsupported' && (
                    <p className={styles.browseNotice}>{preview.reason}</p>
                  )}
                </div>
              </div>
            )}

            <div className={styles.browseItems}>
              {browseLoading && <p className={styles.browseNotice}>Loading…</p>}

              {!browseLoading && browseError && (
                <p className={styles.browseError}>{browseError}</p>
              )}

              {!browseLoading && !browseError && browseItems.length === 0 && (
                <p className={styles.browseNotice}>This directory is empty.</p>
              )}

              {!browseLoading &&
                !browseError &&
                browseItems.map((item) => {
                  const isDirectory = item.type === 'directory';
                  return (
                    <div
                      key={item.name}
                      className={`${styles.browseItem} ${
                        isDirectory ? styles.browseItemDir : styles.browseItemFile
                      }`}
                      onClick={() => handleBrowseEnter(item)}
                      role="button"
                      tabIndex={0}
                      title={isDirectory ? 'Open folder' : 'Preview file'}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleBrowseEnter(item);
                        }
                      }}
                    >
                      <span className={styles.browseName}>
                        {ENTRY_ICON[item.type]} {item.name}
                        {item.target && (
                          <span className={styles.symlinkTarget}> → {item.target}</span>
                        )}
                      </span>
                      <span className={styles.browseMeta}>
                        {item.owner}
                        <span className={styles.metaSep}>|</span>
                        {isDirectory ? '—' : formatSize(item.size)}
                        <span className={styles.metaSep}>|</span>
                        {formatModified(item.modified)}
                      </span>
                    </div>
                  );
                })}
            </div>
          </div>
        </div>
      )}

      <div className={styles.splitView}>
        <DiskPanel
          disk={left}
          diskSide="left"
          selectedConfigs={selectedConfigs}
          onToggleConfig={toggleConfig}
          expandedConfigs={expandedConfigs}
          onToggleExpanded={toggleExpanded}
          loadedSnapshots={loadedSnapshots}
          selectedSnapshots={selectedSnapshots}
          onToggleSnapshot={toggleSnapshot}
          selectedConfig={selectedConfigLeft}
          onConfigSelect={setSelectedConfigLeft}
          onBrowse={handleBrowse}
          onRestore={handleRestore}
          onOpenMenu={openMenu}
          onClearSelection={clearSelection}
          onDelete={openDelete}
          onSync={backupDisk?.mounted ? openSync : undefined}
          parentLinks={parentLinks}
        />

        {/*
          → sends the selected local snapshots to the backup disk (NHA-93). It points
          from the local panel to the backup panel, so its direction follows a swap.
          ← (restore from the backup disk) is not implemented yet and stays inert.
        */}
        {(() => {
          const blocked = syncBlockedReason();
          const toRight = left.type === 'local';
          const syncBtn = (
            <button
              className={toRight ? styles.syncRightBtn : styles.syncLeftBtn}
              disabled={blocked !== null}
              onClick={() => openSync()}
              title={blocked ?? 'Send the selected local snapshots to the backup disk'}
            >
              {toRight ? '→' : '←'}
            </button>
          );
          const restoreBtn = (
            <button
              className={toRight ? styles.syncLeftBtn : styles.syncRightBtn}
              disabled
              title={SYNC_DISABLED_HINT}
            >
              {toRight ? '←' : '→'}
            </button>
          );
          return (
            <div className={styles.center}>
              {toRight ? syncBtn : restoreBtn}
              {toRight ? restoreBtn : syncBtn}
              <p className={styles.pendingNote}>{blocked ?? 'Ready to sync'}</p>
            </div>
          );
        })()}

        <DiskPanel
          disk={right}
          diskSide="right"
          selectedConfigs={selectedConfigs}
          onToggleConfig={toggleConfig}
          expandedConfigs={expandedConfigs}
          onToggleExpanded={toggleExpanded}
          loadedSnapshots={loadedSnapshots}
          selectedSnapshots={selectedSnapshots}
          onToggleSnapshot={toggleSnapshot}
          selectedConfig={selectedConfigRight}
          onConfigSelect={setSelectedConfigRight}
          onBrowse={handleBrowse}
          onRestore={handleRestore}
          onOpenMenu={openMenu}
          onClearSelection={clearSelection}
          onDelete={openDelete}
          onSync={backupDisk?.mounted ? openSync : undefined}
          parentLinks={parentLinks}
        />
      </div>

      {deleteTarget && (
        <DeleteDialog
          side={deleteTarget.side}
          diskLabel={deleteTarget.diskLabel}
          diskPath={deleteTarget.diskPath}
          config={deleteTarget.config}
          ids={deleteTarget.ids}
          kind={deleteTarget.kind}
          onClose={() => setDeleteTarget(null)}
          onDone={handleDeleteDone}
          onSyncFirst={
            deleteTarget.side === 'source' && deleteTarget.kind !== 'leftover'
              ? (ids) => {
                  const cfg = deleteTarget.config;
                  setDeleteTarget(null);
                  openSync(cfg, ids);
                }
              : undefined
          }
        />
      )}
      {syncTarget && (
        <SyncDialog
          config={syncTarget.config}
          ids={syncTarget.ids}
          requestId={syncTarget.requestId}
          backupLabel={syncTarget.backupLabel}
          backupPath={syncTarget.backupPath}
          onDeselect={(ids) => localDisk && syncTarget.config && deselectSnapshots(localDisk.path, syncTarget.config, ids)}
          onClose={() => setSyncTarget(null)}
          onDone={handleSyncDone}
        />
      )}
      {menu && (() => {
        const links = parentLinks[configKey(menu.diskPath, menu.config)];
        const row = (loadedSnapshots[configKey(menu.diskPath, menu.config)] ?? []).find(
          (sn: any) => sn.id === menu.snapshotId
        );
        if (row?.ghost) {
          // A leftover folder holds no snapshot: removing it is the only action.
          const disk = menu.diskPath === left.path ? left : right;
          return (
            <SnapshotActionMenu
              x={menu.x}
              y={menu.y}
              heading={`👻 ${menu.snapshotId} (leftover)`}
              items={[
                {
                  label: 'Remove leftover folder…',
                  onSelect: () =>
                    setDeleteTarget({
                      side: 'source',
                      diskLabel: disk.label,
                      diskPath: menu.diskPath,
                      listPath: menu.diskPath,
                      config: menu.config,
                      ids: [menu.snapshotId],
                      kind: 'leftover',
                    }),
                },
              ]}
              onClose={() => setMenu(null)}
            />
          );
        }
        const items: MenuItem[] = [
          {
            label: 'Browse',
            onSelect: () => handleBrowse(menu.config, menu.snapshotId, menu.diskPath),
          },
        ];
        if (menu.diskType === 'local') {
          // On the local disk the chain that matters is the sync chain (NHA-127): the base
          // of the next sync and the unsynced snapshots that will be sent on top of it.
          const sc = menuChain;
          if (sc === null || sc === 'loading') {
            items.push({ label: 'Select chain (…)', disabled: true, onSelect: () => undefined });
          } else if ('error' in sc) {
            items.push({ label: 'Select chain', disabled: true, title: sc.error, onSelect: () => undefined });
          } else {
            const whole = sc.base ? [sc.base, ...sc.pending] : sc.pending;
            const inChain = whole.includes(menu.snapshotId);
            const chain = inChain ? whole : [menu.snapshotId];
            items.push({
              label: `Select chain (${chain.length})`,
              title: inChain
                ? `The base of the next sync${sc.base ? ` (${sc.base})` : ''} and the unsynced snapshots that will be ` +
                  'sent on top of it, oldest first. Sync them together.'
                : `${menu.snapshotId} is not in the pending sync chain` +
                  (sc.base ? ` (it starts at ${sc.base})` : '') + '; nothing waits on it.',
              onSelect: () => selectSnapshots(menu.diskPath, menu.config, chain),
            });
          }
        } else {
          const chain = links ? chainOf(menu.snapshotId, links) : [];
          items.push({
            label: links ? `Select chain (${chain.length})` : 'Select chain',
            disabled: !links,
            title: links ? undefined : 'Links for this disk are not available yet. Run the links export, then reload.',
            onSelect: () => selectSnapshots(menu.diskPath, menu.config, chain),
          });
        }
        return (
          <SnapshotActionMenu
            x={menu.x}
            y={menu.y}
            heading={`📸 ${menu.snapshotId}`}
            items={items}
            onClose={() => setMenu(null)}
          />
        );
      })()}

      <div className={styles.status}>
        <span>{selectedConfigs.size} config(s) selected</span>
        {loading && <span>Refreshing…</span>}
        {activeSync && !syncTarget && (
          <span style={{ marginLeft: 16 }}>
            ⟳ A sync to the backup disk is running{' '}
            <button className={styles.actionBtn} onClick={showActiveSync} disabled={!backupDisk}>
              Show
            </button>
          </span>
        )}
      </div>
    </div>
  );
};

interface DiskPanelProps {
  disk: DiskSide;
  diskSide: 'left' | 'right';
  selectedConfigs: Set<string>;
  onToggleConfig: (name: string) => void;
  expandedConfigs: Set<string>;
  onToggleExpanded: (
    configName: string,
    diskSide: 'left' | 'right',
    diskPath: string
  ) => Promise<void>;
  /** Keyed by configKey(diskPath, config). */
  loadedSnapshots: Record<string, any[]>;
  /** Holds snapshotKey(diskPath, config, id) values. */
  selectedSnapshots: Set<string>;
  onToggleSnapshot: (diskPath: string, configName: string, snapshotId: string) => void;
  selectedConfig: string | null;
  onConfigSelect: (configName: string) => void;
  onBrowse: (config: string, snapshotId: string, diskPath: string) => Promise<void>;
  onRestore: (config: string, snapshotId: string) => void;
  onOpenMenu: (
    diskPath: string,
    diskType: DiskSide['type'],
    config: string,
    snapshotId: string,
    x: number,
    y: number
  ) => void;
  onClearSelection: (diskPath: string, configName: string) => void;
  /** Opens the delete dialog for the selected ids of one config on this disk. */
  onDelete: (disk: DiskSide, configName: string, ids: string[]) => void;
  /** Parent links per config, keyed by configKey(diskPath, config): how each backup copy arrived. */
  parentLinks: Record<string, Record<string, string | null>>;
  /** Opens the sync dialog for the selected ids of one local config; unset when sync is off. */
  onSync?: (configName: string, ids: string[]) => void;
}

const DiskPanel: React.FC<DiskPanelProps> = ({
  disk,
  diskSide,
  selectedConfigs,
  onToggleConfig,
  expandedConfigs,
  onToggleExpanded,
  loadedSnapshots,
  selectedSnapshots,
  onToggleSnapshot,
  onBrowse,
  onRestore,
  onOpenMenu,
  onClearSelection,
  onDelete,
  onSync,
  parentLinks,
  // selectedConfig and onConfigSelect - TODO: implement config override UI
}) => {
  const icon = disk.type === 'local' ? '💾' : '💿';

  return (
    <div className={styles.panel}>
      <h2>
        {icon} {disk.label}
      </h2>
      <div className={styles.diskPath}>{disk.path}</div>

      <div className={styles.configList}>
        {disk.configs.map((cfg) => {
          const cKey = configKey(disk.path, cfg.name);
          const isExpanded = expandedConfigs.has(cKey);
          const snapshots = loadedSnapshots[cKey];
          // This panel's own selections for this config, as snapshot ids.
          // Matching on the full key prefix rather than startsWith(cfg.name),
          // which also matched other panels and any config whose name merely
          // begins with this one.
          const selectedPrefix = cKey + KEY_SEP;
          const selectedIds = Array.from(selectedSnapshots)
            .filter((k) => k.startsWith(selectedPrefix))
            .map((k) => k.slice(selectedPrefix.length));

          return (
          <div key={cfg.name}>
            <div className={styles.configItem}>
              <input
                type="checkbox"
                checked={selectedConfigs.has(cfg.name)}
                onChange={() => onToggleConfig(cfg.name)}
              />
              <div className={styles.configInfo}>
                <div className={styles.configName}>{cfg.name}</div>
                <div className={styles.configMeta}>
                  📷 {cfg.snapshotCount} snapshots
                  {cfg.lastBackup && ` • ${cfg.lastBackup}`}
                </div>
              </div>
              <button
                className={styles.expandButton}
                onClick={() => onToggleExpanded(cfg.name, diskSide, disk.path)}
                title={isExpanded ? 'Collapse' : 'Expand'}
              >
                {isExpanded ? '▼' : '▶'}
              </button>
            </div>
            {isExpanded && (
              <div className={styles.snapshotList}>
                {selectedIds.length > 0 && (
                  <div className={styles.selectionBar}>
                    <span>{selectedIds.length} selected</span>
                    <button className={styles.actionBtn} onClick={() => onClearSelection(disk.path, cfg.name)}>
                      Clear
                    </button>
                    <button
                      className={styles.actionBtn}
                      onClick={() => onDelete(disk, cfg.name, selectedIds)}
                      title={
                        disk.type === 'local'
                          ? 'Delete the selected snapshots from this disk (with snapper). Checked first: ' +
                            'a snapshot with no backup, or the one the next sync builds on, needs your confirmation.'
                          : 'Delete the selected snapshots from this disk'
                      }
                    >
                      Delete…
                    </button>
                    {disk.type === 'local' && onSync && (
                      <button
                        className={styles.actionBtn}
                        onClick={() => onSync(cfg.name, selectedIds)}
                        title="Send the selected snapshots to the backup disk"
                      >
                        Sync to backup…
                      </button>
                    )}
                  </div>
                )}
                {snapshots ? (
                  snapshots.length > 0 ? (
                    <SnapshotsTable
                      snapshots={snapshots}
                      selectedIds={new Set(selectedIds)}
                      onSelectChange={(snapId, selected) => {
                        const key = snapshotKey(disk.path, cfg.name, snapId);
                        // Toggle only when the row's state actually changes.
                        if (selected !== selectedSnapshots.has(key)) {
                          onToggleSnapshot(disk.path, cfg.name, snapId);
                        }
                      }}
                      onContextMenu={(snapId, x, y) =>
                        onOpenMenu(disk.path, disk.type, cfg.name, snapId, x, y)
                      }
                      receivedFrom={disk.type !== 'local' ? parentLinks[configKey(disk.path, cfg.name)] : undefined}
                    />
                  ) : (
                    <p className={styles.snapshotPlaceholder}>No snapshots found</p>
                  )
                ) : (
                  <p className={styles.snapshotPlaceholder}>Loading snapshots...</p>
                )}
              </div>
            )}
            {isExpanded && selectedIds.length > 0 && (
              <div className={styles.selectedSnapshotInfo}>
                <p className={styles.selectedLabel}>Selected Snapshots:</p>
                {selectedIds.map((snapId) => (
                  <div key={snapId} className={styles.selectedSnapshot}>
                    <span className={styles.snapshotId}>📸 {snapId}</span>
                    <div className={styles.actionButtons}>
                      {/* Restore from the backup disk is not implemented yet. */}
                      <button
                        className={styles.actionBtn}
                        onClick={() => onBrowse(cfg.name, snapId, disk.path)}
                      >
                        Browse
                      </button>
                      <button
                        className={styles.actionBtn}
                        disabled
                        title={SYNC_DISABLED_HINT}
                        onClick={() => onRestore(cfg.name, snapId)}
                      >
                        Restore
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          );
        })}
        {disk.configs.length === 0 && disk.type === 'external' && !disk.mounted && (
          <div role="alert" className={styles.empty}>
            <p>
              The backup disk is not mounted at {disk.path}. Backup copies cannot be
              checked, so deleting is blocked.
            </p>
            <p>
              Mount the disk, then refresh the links:
              <br />
              <code>sudo mount {disk.path}</code>
              <br />
              <code>sudo ./scripts/export_backup_links.sh {disk.path} /var/lib/snapshot-sync/links</code>
            </p>
          </div>
        )}
        {disk.configs.length === 0 && (disk.type !== 'external' || disk.mounted) && (
          <p className={styles.empty}>No configs found</p>
        )}
      </div>
    </div>
  );
};

interface SettingsPanelProps {
  settings: AppSettings;
  onSave: (settings: AppSettings) => void;
  onClose: () => void;
}

const SettingsPanel: React.FC<SettingsPanelProps> = ({
  settings,
  onSave,
  onClose,
}) => {
  const [localPath, setLocalPath] = useState(settings.localPath);
  const [externalPath, setExternalPath] = useState(settings.externalPath);

  return (
    <div className={styles.settingsPanel}>
      <h3>Default Paths</h3>
      <div className={styles.settingsForm}>
        <div className={styles.settingField}>
          <label>Local Root Path:</label>
          <input
            type="text"
            value={localPath}
            onChange={(e) => setLocalPath(e.target.value)}
            placeholder="/"
          />
        </div>
        <div className={styles.settingField}>
          <label>External Backup Path:</label>
          <input
            type="text"
            value={externalPath}
            onChange={(e) => setExternalPath(e.target.value)}
            placeholder="/mnt/Backup"
          />
        </div>
        <div className={styles.settingsActions}>
          <button onClick={() => onSave({ localPath, externalPath })} className={styles.saveBtn}>
            Save
          </button>
          <button onClick={onClose} className={styles.cancelBtn}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
};

export default SnapshotComparison;
