#!/usr/bin/env bash
# Installs the snapshot sync units (NHA-93) and creates the request, result and
# progress folders. It copies sync_requests.py, btrfs_snapshot_sync.sh and
# generate_snapshot_link.sh to /usr/local/lib/snapshot-sync, and the service runs
# those copies, so the host does not depend on this checkout.
# Run on the host, as root, from the repo. Re-running it is safe, and it is how
# the host scripts are updated after any of the three changes.
#
# Usage: sudo ./scripts/install_sync_units.sh [--backup-disk <path>] [--sync-dir <path>]
#                                              [--src-snapshot-dir <path>]
# Defaults: backup disk /mnt/Backup, sync folder /var/lib/snapshot-sync/sync,
#           src snapshots /home/amitp/src/.snapshots.
set -euo pipefail

BACKUP_DISK="/mnt/Backup"
SYNC_DIR="/var/lib/snapshot-sync/sync"
SRC_SNAPSHOT_DIR="/home/amitp/src/.snapshots"
while [ $# -gt 0 ]; do
  case "$1" in
    --backup-disk) BACKUP_DISK="${2:?--backup-disk needs a path}"; shift 2 ;;
    --sync-dir) SYNC_DIR="${2:?--sync-dir needs a path}"; shift 2 ;;
    --src-snapshot-dir) SRC_SNAPSHOT_DIR="${2:?--src-snapshot-dir needs a path}"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "run as root, for example with sudo" >&2
  exit 1
fi
for p in "$BACKUP_DISK" "$SYNC_DIR" "$SRC_SNAPSHOT_DIR"; do
  case "$p" in /*) ;; *) echo "paths must be absolute: $p" >&2; exit 2 ;; esac
done

REPO="$(cd "$(dirname "$0")/.." && pwd)"
UNITS="$REPO/scripts/systemd"
LIB_DIR="/usr/local/lib/snapshot-sync"

# The API container writes requests; the worker writes results and progress.
mkdir -p "$SYNC_DIR/requests" "$SYNC_DIR/results" "$SYNC_DIR/progress"
chmod 0755 "$SYNC_DIR" "$SYNC_DIR/results" "$SYNC_DIR/progress"

# The service runs root-owned copies, never files in a checkout: a checkout can be
# deleted or switched to another branch, and its owner can edit it. The three
# files sit together because the worker and the sync script find each other by
# their own location.
install -d -o root -g root -m 0755 "$LIB_DIR"
for f in sync_requests.py btrfs_snapshot_sync.sh generate_snapshot_link.sh; do
  install -o root -g root -m 0755 "$REPO/scripts/$f" "$LIB_DIR/$f"
done

fill() {
  sed -e "s#@LIB@#$LIB_DIR#g" -e "s#@BACKUP_DISK@#$BACKUP_DISK#g" \
      -e "s#@SYNC_DIR@#$SYNC_DIR#g" -e "s#@SRC_SNAPSHOT_DIR@#$SRC_SNAPSHOT_DIR#g" "$1"
}
fill "$UNITS/snapshot-sync.service" > /etc/systemd/system/snapshot-sync.service
fill "$UNITS/snapshot-sync.path" > /etc/systemd/system/snapshot-sync.path
chmod 0644 /etc/systemd/system/snapshot-sync.service /etc/systemd/system/snapshot-sync.path

systemctl daemon-reload
systemctl enable --now snapshot-sync.path
echo "installed: snapshot-sync.path is watching $SYNC_DIR/requests"
echo "backup disk: $BACKUP_DISK"
echo "host scripts: $LIB_DIR (copied from $REPO)"
command -v pv >/dev/null || echo "note: pv is not installed, so the UI shows no byte count (sudo dnf install pv)"
