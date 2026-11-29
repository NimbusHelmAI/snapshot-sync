#!/usr/bin/env bash
# Checks that this host can run queued snapshot syncs (NHA-93), and installs or
# repairs the sync units when it cannot. start-dev.sh runs it; it is also safe to
# run by hand. Run it as your own user: it calls sudo only when something must change.
#
# It checks that:
#   - the units are installed, and snapshot-sync.path is enabled and listening;
#   - the service runs the installed worker, for this backup disk and sync folder;
#   - the installed sync_requests.py, btrfs_snapshot_sync.sh and
#     generate_snapshot_link.sh are identical to the ones in this checkout.
# Units that are missing or wrong are reinstalled with scripts/install_sync_units.sh.
# Host scripts that only differ are replaced after a yes, because the checkout being
# started may hold an experimental version.
#
# Usage: scripts/ensure_sync_units.sh [--backup-disk <path>] [--sync-dir <path>]
#                                     [--src-snapshot-dir <path>] [--yes]
#   --yes   replace differing host scripts without asking
# Exit status: 0 when syncs can run, 1 when they cannot.
set -euo pipefail

BACKUP_DISK="/mnt/Backup"
SYNC_DIR="/var/lib/snapshot-sync/sync"
SRC_SNAPSHOT_DIR="/home/amitp/src/.snapshots"
ASSUME_YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --backup-disk) BACKUP_DISK="${2:?--backup-disk needs a path}"; shift 2 ;;
    --sync-dir) SYNC_DIR="${2:?--sync-dir needs a path}"; shift 2 ;;
    --src-snapshot-dir) SRC_SNAPSHOT_DIR="${2:?--src-snapshot-dir needs a path}"; shift 2 ;;
    --yes) ASSUME_YES=1; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

REPO="$(cd "$(dirname "$0")/.." && pwd)"
FILES=(sync_requests.py btrfs_snapshot_sync.sh generate_snapshot_link.sh)
# UNIT_DIR and LIB_DIR can be overridden for tests only. The installer always uses
# the real locations.
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
LIB_DIR="${LIB_DIR:-/usr/local/lib/snapshot-sync}"

PROBLEMS=()
check() {
  PROBLEMS=()
  local service="$UNIT_DIR/snapshot-sync.service"
  local path_unit="$UNIT_DIR/snapshot-sync.path"
  local f
  if [ ! -f "$service" ] || [ ! -f "$path_unit" ]; then
    PROBLEMS+=("the sync units are not installed")
    return 0
  fi
  grep -qxF "ExecStart=/usr/bin/python3 $LIB_DIR/sync_requests.py --sync-dir $SYNC_DIR" "$service" \
    || PROBLEMS+=("the service does not run $LIB_DIR/sync_requests.py with --sync-dir $SYNC_DIR")
  grep -qxF "Environment=BACKUP_DISK=$BACKUP_DISK" "$service" \
    || PROBLEMS+=("the service is not set up for the backup disk $BACKUP_DISK")
  grep -qxF "Environment=SRC_SNAPSHOT_DIR=$SRC_SNAPSHOT_DIR" "$service" \
    || PROBLEMS+=("the service is not set up for the src snapshots in $SRC_SNAPSHOT_DIR")
  grep -qxF "PathChanged=$SYNC_DIR/requests" "$path_unit" \
    || PROBLEMS+=("the path unit does not watch $SYNC_DIR/requests")
  for f in "${FILES[@]}"; do
    [ -f "$LIB_DIR/$f" ] || PROBLEMS+=("the host script $LIB_DIR/$f is missing")
  done
  if [ ! -d "$SYNC_DIR/requests" ] || [ ! -d "$SYNC_DIR/results" ] || [ ! -d "$SYNC_DIR/progress" ]; then
    PROBLEMS+=("the folders under $SYNC_DIR are missing")
  fi
  systemctl is-enabled --quiet snapshot-sync.path 2>/dev/null \
    || PROBLEMS+=("snapshot-sync.path is not enabled")
  systemctl is-active --quiet snapshot-sync.path 2>/dev/null \
    || PROBLEMS+=("snapshot-sync.path is not listening")
  return 0
}

# Names of the host scripts that differ from this checkout.
differing() {
  local f
  for f in "${FILES[@]}"; do
    cmp -s "$REPO/scripts/$f" "$LIB_DIR/$f" || echo "$f"
  done
}

install_units() {
  echo "   running: sudo scripts/install_sync_units.sh (sudo may ask for your password)"
  sudo "$REPO/scripts/install_sync_units.sh" --backup-disk "$BACKUP_DISK" \
    --sync-dir "$SYNC_DIR" --src-snapshot-dir "$SRC_SNAPSHOT_DIR"
}

# Installs, then checks again. Syncs can run only if the second check is clean.
install_and_verify() {
  if ! install_units; then
    echo "❌ snapshot sync: the installer failed" >&2
    return 1
  fi
  check
  local diff
  diff="$(differing)"
  if [ ${#PROBLEMS[@]} -gt 0 ] || [ -n "$diff" ]; then
    echo "❌ snapshot sync: still not ready after the install:" >&2
    [ ${#PROBLEMS[@]} -eq 0 ] || printf '   - %s\n' "${PROBLEMS[@]}" >&2
    [ -z "$diff" ] || echo "   - host copies differ from the checkout: $(echo "$diff" | tr '\n' ' ')" >&2
    return 1
  fi
  echo "✅ snapshot sync: units installed and listening, host scripts up to date"
}

for f in "${FILES[@]}"; do
  [ -f "$REPO/scripts/$f" ] || { echo "❌ snapshot sync: $REPO/scripts/$f is missing" >&2; exit 1; }
done

check
if [ ${#PROBLEMS[@]} -gt 0 ]; then
  echo "⚠️  snapshot sync is not ready on this host:"
  printf '   - %s\n' "${PROBLEMS[@]}"
  install_and_verify || exit 1
  exit 0
fi

DIFF="$(differing)"
if [ -n "$DIFF" ]; then
  echo "⚠️  snapshot sync: host scripts differ from this checkout: $(echo "$DIFF" | tr '\n' ' ')"
  answer="n"
  if [ "$ASSUME_YES" = 1 ]; then
    answer="y"
  elif [ -t 0 ]; then
    read -r -p "   Replace the host scripts with the ones in this checkout? [y/N] " answer || answer="n"
  fi
  case "$answer" in
    y|Y|yes|YES) install_and_verify || exit 1 ;;
    *) echo "   keeping the installed host scripts; syncs run those versions" ;;
  esac
  exit 0
fi

echo "✅ snapshot sync: units installed and listening, host scripts up to date"
