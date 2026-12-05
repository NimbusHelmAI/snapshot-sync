#!/usr/bin/env bash
#
# generate_snapshot_link.sh — create/update the 'latest' and 'by-date'
# symlinks for one snapshot, on EITHER:
#   - a live snapper source tree, e.g. /.snapshots/<id>/snapshot, or
#   - a transferred snapshot on the Backup disk, e.g. <cfg_dest_root>/<id>
# The layout is auto-detected from what's actually on disk, unless --layout
# says which one it is.
#
# Usage:
#   generate_snapshot_link.sh [--layout source|backup] <snapshots_root> <snapshot_id> [info_xml_path]
#
# --layout backup  <root>/<id> is the snapshot (a copy on the backup disk).
# --layout source  <root>/<id>/snapshot is the snapshot (a live snapper tree).
# Callers that know which they are writing should say so: the snapshot's own
# contents can hold a folder named 'snapshot' (src does), which fools a guess
# based on <id>/snapshot alone.
#
# Examples:
#   # Live root-SSD snapper snapshot (layout: <root>/<id>/snapshot):
#   generate_snapshot_link.sh /.snapshots 439
#
#   # Transferred snapshot on the Backup disk (layout: <root>/<id>):
#   generate_snapshot_link.sh /run/media/amitp/Backup/home 439
#
# [info_xml_path]   optional explicit path to the snapper info.xml; if
#                    omitted, it's inferred based on the detected layout.
#
set -euo pipefail

USAGE="Usage: $0 [--layout source|backup] <snapshots_root> <snapshot_id> [info_xml_path]"
WANT_LAYOUT=""
case "${1:-}" in
  --layout)   WANT_LAYOUT="${2:-}"; shift 2 || true ;;
  --layout=*) WANT_LAYOUT="${1#--layout=}"; shift ;;
esac
case "$WANT_LAYOUT" in
  ""|source|backup) ;;
  *) echo "ERROR: --layout must be 'source' or 'backup', got '${WANT_LAYOUT}'" >&2; exit 2 ;;
esac

CFG_DEST_ROOT="${1:?${USAGE}}"
SNAP_ID="${2:?${USAGE}}"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }
die() { echo "ERROR: $*" >&2; exit 1; }

[[ -d "$CFG_DEST_ROOT" ]] || die "'${CFG_DEST_ROOT}' does not exist."
[[ "$SNAP_ID" =~ ^[0-9]+$ ]] || die "'${SNAP_ID}' is not a valid numeric snapshot id."

# Layouts:
#   Live snapper source:  <root>/<id>/snapshot    (+ <root>/<id>/info.xml)
#   Backup destination:   <root>/<id>             (+ <root>/<id>.info.xml)
#
# Without --layout, decide from what is on disk. <id> is the snapshot itself when
# an <id>.info.xml sits next to it, or when <id> is a subvolume (the top of every
# btrfs subvolume has inode 256; in a snapper tree <id> is a plain folder). Only
# otherwise does <id>/snapshot count, because the snapshot's own contents may
# hold a folder of that name.
src_root="${CFG_DEST_ROOT}/${SNAP_ID}"
if [[ -z "$WANT_LAYOUT" ]]; then
  if [[ -d "$src_root" ]] && { [[ -f "${src_root}.info.xml" ]] || [[ "$(stat -c %i "$src_root")" == "256" ]]; }; then
    WANT_LAYOUT="backup"
  elif [[ -d "${src_root}/snapshot" ]]; then
    WANT_LAYOUT="source"
  elif [[ -d "$src_root" ]]; then
    WANT_LAYOUT="backup"
  fi
fi

if [[ "$WANT_LAYOUT" == "source" && -d "${src_root}/snapshot" ]]; then
  LAYOUT="source"
  SNAP_TARGET_REL="${SNAP_ID}/snapshot"
  DEFAULT_INFO_XML="${CFG_DEST_ROOT}/${SNAP_ID}/info.xml"
elif [[ "$WANT_LAYOUT" == "backup" && -d "$src_root" ]]; then
  LAYOUT="destination"
  SNAP_TARGET_REL="${SNAP_ID}"
  DEFAULT_INFO_XML="${CFG_DEST_ROOT}/${SNAP_ID}.info.xml"
else
  die "no ${WANT_LAYOUT:-snapshot} layout for id ${SNAP_ID} under '${CFG_DEST_ROOT}' — nothing to link."
fi

INFO_XML="${3:-$DEFAULT_INFO_XML}"
log "detected layout: ${LAYOUT} (target: ${SNAP_TARGET_REL})"

slugify_date() {
  echo "$1" | tr ' :' '_-'
}

# --- latest ---
latest_link="${CFG_DEST_ROOT}/latest"
ln -sfn "$SNAP_TARGET_REL" "$latest_link"
log "latest -> ${SNAP_TARGET_REL}"

# --- by-date ---
by_date_dir="${CFG_DEST_ROOT}/by-date"
mkdir -p "$by_date_dir"

date_raw=""
if [[ -f "$INFO_XML" ]]; then
  date_raw=$(sed -n 's:.*<date>\(.*\)</date>.*:\1:p' "$INFO_XML" | head -1)
else
  log "NOTE: no info.xml found at '${INFO_XML}' — using 'unknown-date' in the link name."
fi

if [[ -n "$date_raw" ]]; then
  slug=$(slugify_date "$date_raw")
else
  slug="unknown-date"
fi
link_name="${slug}_${SNAP_ID}"

# Remove any by-date link already pointing at this id, in either layout's form,
# so a re-run replaces it -- including a wrong link from an earlier mis-detection.
find "$by_date_dir" -maxdepth 1 -type l \( -lname "../${SNAP_ID}" -o -lname "../${SNAP_ID}/snapshot" \) -delete 2>/dev/null || true
ln -sfn "../${SNAP_TARGET_REL}" "${by_date_dir}/${link_name}"
log "by-date/${link_name} -> ../${SNAP_TARGET_REL}"
