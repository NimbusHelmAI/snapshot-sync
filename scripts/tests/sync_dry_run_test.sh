#!/usr/bin/env bash
#
# sync_dry_run_test.sh
#
# Exercises btrfs_snapshot_sync.sh --dry-run against a fake snapshot tree with
# stubbed btrfs tooling. Covers the decision logic -- snapshot ordering, the
# --max limit, incremental parent selection, orphan recovery, dry-run purity
# and argument handling -- without a btrfs filesystem, root privileges or a
# real transfer.
#
# It cannot test send/receive itself. What it can do is let a change to the
# script be checked in seconds rather than by committing to a multi-hour
# transfer, which is why the bugs it now guards against survived as long as
# they did.
#
#   Usage:  ./scripts/tests/sync_dry_run_test.sh [path to btrfs_snapshot_sync.sh]
#
# Exits non-zero if any check fails.
#
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
W="${HERE}/work"
SCRIPT_SRC="${1:-${HERE}/../btrfs_snapshot_sync.sh}"

if [[ ! -f "$SCRIPT_SRC" ]]; then
  echo "ERROR: script under test not found: $SCRIPT_SRC" >&2
  exit 2
fi

rm -rf "$W"
mkdir -p "$W/bin" "$W/dest"

# --- stub tooling ---------------------------------------------------------

# Deterministic fake UUID per path, so "received" copies can be matched back.
cat > "$W/bin/btrfs" <<'STUB'
#!/usr/bin/env bash
uuid_for() { printf '%s' "$1" | md5sum | cut -c1-32 \
  | sed -E 's/(.{8})(.{4})(.{4})(.{4})(.{12})/\1-\2-\3-\4-\5/'; }

case "$1 $2" in
  "property get")
    # btrfs property get -ts <path> ro
    path="$4"
    if [[ -f "${path}/.notro" ]]; then echo "ro=false"; else echo "ro=true"; fi
    ;;
  "subvolume show")
    path="$3"
    echo "  UUID: $(uuid_for "$path")"
    # A received copy records which source produced it, via a marker file the
    # harness writes. Absent marker == not a received subvolume.
    if [[ -f "${path}/.received_from" ]]; then
      echo "  Received UUID: $(uuid_for "$(cat "${path}/.received_from")")"
    else
      echo "  Received UUID: -"
    fi
    ;;
  *) exit 0 ;;
esac
STUB

cat > "$W/bin/findmnt" <<'STUB'
#!/usr/bin/env bash
echo btrfs
STUB

chmod +x "$W/bin/btrfs" "$W/bin/findmnt"

# --- fake snapper source trees --------------------------------------------

mk_snap() {  # mk_snap <snapshots-root> <id>
  mkdir -p "$1/$2/snapshot"
  printf '<?xml version="1.0"?>\n<snapshot><date>2026-07-%02d 10:00:00</date></snapshot>\n' \
    "$(( (RANDOM % 28) + 1 ))" > "$1/$2/info.xml"
}

for id in 1362 1385 1432 1443 1454 1468 1490 1502; do mk_snap "$W/root-snaps" "$id"; done
for id in 700 712 733 748 754; do mk_snap "$W/home-snaps" "$id"; done
for id in 90 91; do mk_snap "$W/src-snaps" "$id"; done

# --- script under test, with CONFIGS pointed at the fakes -----------------

sed -e "s#\[root\]=\"/.snapshots\"#[root]=\"${W}/root-snaps\"#" \
    -e "s#\[home\]=\"/home/.snapshots\"#[home]=\"${W}/home-snaps\"#" \
    -e "s#\[src\]=\"/home/amitp/src/.snapshots\"#[src]=\"${W}/src-snaps\"#" \
    "$SCRIPT_SRC" > "$W/script.sh"
chmod +x "$W/script.sh"

# The script reads the src folder from SRC_SNAPSHOT_DIR (the sed above no longer
# matches it), so point it at the fake tree here, never at the real snapshots.
run() { SRC_SNAPSHOT_DIR="$W/src-snaps" SYNC_LOCK_FILE="$W/sync.lock" PATH="$W/bin:$PATH" "$W/script.sh" "$@"; }

pass=0; fail=0
check() {  # check <description> <expected-substring> <file>
  if grep -qF -- "$2" "$3"; then
    echo "  PASS  $1"; pass=$((pass+1))
  else
    echo "  FAIL  $1"; echo "        expected to find: $2"; fail=$((fail+1))
  fi
}
check_absent() {
  if grep -qF -- "$2" "$3"; then
    echo "  FAIL  $1"; echo "        did not expect: $2"; fail=$((fail+1))
  else
    echo "  PASS  $1"; pass=$((pass+1))
  fi
}
latest_report() { ls -1t "$W/dest/reports"/*.md | head -1; }

# ==========================================================================
echo "TEST 1: dry run against an empty destination"
# ==========================================================================
run --dry-run "$W/dest" >"$W/t1.out" 2>&1 || { echo "  script exited $?"; cat "$W/t1.out"; }
R=$(latest_report)
check "report marked as dry run"            "**DRY RUN**"              "$R"
check "oldest root snapshot planned first"  "**1362**: would send"     "$R"
check "first send is full"                  "would send (full)"        "$R"
check "later sends are incremental"         "would send (incremental)" "$R"
check "default limit is 5 per config"               "**1454**: would send"     "$R"
check_absent "does not plan a 6th snapshot" "**1468**: would send"     "$R"
stray=()
for entry in "$W/dest"/*; do
  [[ -e "$entry" ]] || continue
  [[ "$(basename "$entry")" == "reports" ]] && continue
  stray+=("$(basename "$entry")")
done
if [[ ${#stray[@]} -eq 0 ]]; then
  echo "  PASS  destination untouched apart from reports"; pass=$((pass+1))
else
  echo "  FAIL  dry run created: ${stray[*]}"; fail=$((fail+1))
fi

est=$(grep -c "estimated size" "$W/t1.out" || true)
if [[ "$est" -eq 3 ]]; then
  echo "  PASS  size estimated only for the 3 full sends (one per config)"; pass=$((pass+1))
else
  echo "  FAIL  expected 3 size estimates (full sends only), found $est"; fail=$((fail+1))
fi
check "incremental sends show no percentage" "size of the delta is not known" "$W/t1.out"

# ==========================================================================
echo
echo "TEST 2: orphan that matches a local snapshot is adopted"
# ==========================================================================
mkdir -p "$W/dest/snapshots/home/snapshot"
echo "$W/home-snaps/733/snapshot" > "$W/dest/snapshots/home/snapshot/.received_from"
run --dry-run "$W/dest" >"$W/t2.out" 2>&1 || true
R=$(latest_report)
check "orphan identified and adopted as 733" "recovered an orphaned landing subvolume as **733**" "$R"
if [[ -d "$W/dest/snapshots/home/snapshot" ]]; then
  echo "  PASS  dry run did not actually move the orphan"; pass=$((pass+1))
else
  echo "  FAIL  dry run moved the orphan"; fail=$((fail+1))
fi

# ==========================================================================
echo
echo "TEST 3: unidentifiable orphan is quarantined, not deleted"
# ==========================================================================
rm -rf "$W/dest/snapshots/home/snapshot"
mkdir -p "$W/dest/snapshots/home/snapshot"   # no .received_from == interrupted
run --dry-run "$W/dest" >"$W/t3.out" 2>&1 || true
R=$(latest_report)
check "unmatched orphan quarantined" "could not be identified and was moved to" "$R"

# ==========================================================================
echo
echo "TEST 4: stale recorded parent falls back to a full send"
# ==========================================================================
rm -rf "$W/dest/snapshots/home/snapshot"
mkdir -p "$W/dest/snapshots/root"
echo "$W/root-snaps/9999/snapshot" > "$W/dest/snapshots/root/.last_synced_snapshot"
run --dry-run "$W/dest" >"$W/t4.out" 2>&1 || true
R=$(latest_report)
check "pruned parent detected" "no longer exists locally; sending in full" "$R"

# ==========================================================================
echo
echo "TEST 5: argument handling"
# ==========================================================================
if run --nonsense "$W/dest" >"$W/t5.out" 2>&1; then
  echo "  FAIL  unknown option was accepted"; fail=$((fail+1))
else
  echo "  PASS  unknown option rejected"; pass=$((pass+1))
fi
if run --help >"$W/t5b.out" 2>&1 && grep -q "dry-run" "$W/t5b.out"; then
  echo "  PASS  --help works without a destination"; pass=$((pass+1))
else
  echo "  FAIL  --help broken"; fail=$((fail+1))
fi

# ==========================================================================
echo
echo "TEST 6: only one sync at a time"
# ==========================================================================
( exec 9>"$W/sync.lock"; flock -n 9; sleep 4 ) &
HOLDER=$!
sleep 1
if run --dry-run "$W/dest" >"$W/t6.out" 2>&1; then
  echo "  FAIL  second run was allowed while the lock was held"; fail=$((fail+1))
else
  check "second run refused while the lock is held" "another sync is already running" "$W/t6.out"
fi
wait "$HOLDER" 2>/dev/null || true
if run --dry-run "$W/dest" >"$W/t6b.out" 2>&1; then
  echo "  PASS  lock released once the first run ended"; pass=$((pass+1))
else
  echo "  FAIL  lock still held after the first run ended"; cat "$W/t6b.out"; fail=$((fail+1))
fi

# ==========================================================================
echo
echo "TEST 7: --quick-verify"
# ==========================================================================
if run --dry-run --quick-verify "$W/dest" >"$W/t7.out" 2>&1; then
  echo "  PASS  --quick-verify accepted"; pass=$((pass+1))
else
  echo "  FAIL  --quick-verify rejected"; cat "$W/t7.out"; fail=$((fail+1))
fi
check "--help documents --quick-verify" "--quick-verify" "$W/t5b.out"

# ==========================================================================
echo
echo "TEST 8: --max limits the run"
# ==========================================================================
rm -rf "$W/dest"; mkdir -p "$W/dest"
run --dry-run --max 2 "$W/dest" >"$W/t8.out" 2>&1 || { echo "  script exited $?"; cat "$W/t8.out"; }
R=$(latest_report)
check        "plan says up to 2, oldest first"  "up to 2 snapshot(s) per config, oldest first" "$R"
check        "root: first snapshot planned"     "**1362**: would send"   "$R"
check        "root: second snapshot planned"    "**1385**: would send"   "$R"
check_absent "root: third snapshot not planned" "**1432**: would send"   "$R"
run --dry-run --max=1 "$W/dest" >"$W/t8b.out" 2>&1 || true
R=$(latest_report)
check_absent "--max=1 form: second snapshot not planned" "**1385**: would send" "$R"
for bad in 0 -1 abc 2.5; do
  if run --dry-run --max "$bad" "$W/dest" >"$W/t8c.out" 2>&1; then
    echo "  FAIL  --max $bad was accepted"; fail=$((fail+1))
  else
    echo "  PASS  --max $bad rejected"; pass=$((pass+1))
  fi
done
if run --dry-run "$W/dest" --max >"$W/t8d.out" 2>&1; then
  echo "  FAIL  --max without a value was accepted"; fail=$((fail+1))
else
  echo "  PASS  --max without a value rejected"; pass=$((pass+1))
fi

# ==========================================================================
echo
echo "TEST 9: --newest-first sends the newest in full, then chains backwards"
# ==========================================================================
rm -rf "$W/dest"; mkdir -p "$W/dest"
run --dry-run --newest-first --max 3 "$W/dest" >"$W/t9.out" 2>&1 || { echo "  script exited $?"; cat "$W/t9.out"; }
R=$(latest_report)
check        "plan says newest first"            "up to 3 snapshot(s) per config, newest first" "$R"
check        "root: newest planned, in full"     "**1502**: would send (full)"        "$R"
check        "root: next older is incremental"   "**1490**: would send (incremental)" "$R"
check        "root: third is incremental"        "**1468**: would send (incremental)" "$R"
check_absent "root: oldest not planned"          "**1362**: would send"               "$R"
check        "home: newest planned, in full"     "**754**: would send (full)"         "$R"
# order within the report: newest before the older ones it chains from
first=$(grep -n '\*\*1502\*\*: would send' "$R" | head -1 | cut -d: -f1)
second=$(grep -n '\*\*1490\*\*: would send' "$R" | head -1 | cut -d: -f1)
if [[ -n "$first" && -n "$second" && "$first" -lt "$second" ]]; then
  echo "  PASS  newest is planned before the older snapshots"; pass=$((pass+1))
else
  echo "  FAIL  planning order is wrong (1502 at line ${first:-?}, 1490 at line ${second:-?})"; fail=$((fail+1))
fi

# ==========================================================================
echo
echo "TEST 10: --only restricts the run to one config"
# ==========================================================================
rm -rf "$W/dest"; mkdir -p "$W/dest"
run --dry-run --newest-first --max 1 --only src "$W/dest" >"$W/t10.out" 2>&1 || { echo "  script exited $?"; cat "$W/t10.out"; }
R=$(latest_report)
check        "report says src only"              "Configs: src only."                 "$R"
check        "src was planned"                   "## Config: src"                     "$R"
check_absent "root was skipped"                  "## Config: root"                    "$R"
check_absent "home was skipped"                  "## Config: home"                    "$R"
rm -rf "$W/dest"; mkdir -p "$W/dest"
run --dry-run --max 1 --only=root --only=src "$W/dest" >"$W/t10b.out" 2>&1 || true
R=$(latest_report)
check        "two --only: root planned"          "## Config: root"                    "$R"
check        "two --only: src planned"           "## Config: src"                     "$R"
check_absent "two --only: home skipped"          "## Config: home"                    "$R"
if run --dry-run --only nosuch "$W/dest" >"$W/t10c.out" 2>&1; then
  echo "  FAIL  unknown --only name was accepted"; fail=$((fail+1))
else
  echo "  PASS  unknown --only name rejected"; pass=$((pass+1))
fi
check        "error lists the known configs"     "known:"                             "$W/t10c.out"
if run --dry-run "$W/dest" --only >"$W/t10d.out" 2>&1; then
  echo "  FAIL  --only without a value was accepted"; fail=$((fail+1))
else
  echo "  PASS  --only without a value rejected"; pass=$((pass+1))
fi

# ==========================================================================
echo
echo "TEST 11: sizes are shown in GiB from 1 GiB up"
# ==========================================================================
# Pull the helper out of the script and exercise it directly.
eval "$(sed -n '/^human_bytes()/,/^}/p' "$W/script.sh")"
hb_check() {  # hb_check <bytes> <expected>
  got=$(human_bytes "$1")
  if [[ "$got" == "$2" ]]; then
    echo "  PASS  $1 bytes -> $2"; pass=$((pass+1))
  else
    echo "  FAIL  $1 bytes -> '$got', expected '$2'"; fail=$((fail+1))
  fi
}
hb_check 0              "0 MiB"
hb_check 524288000      "500 MiB"
hb_check 1073741823     "1023 MiB"
hb_check 1073741824     "1.0 GiB"
hb_check 1665138688     "1.6 GiB"
hb_check 39124738048    "36.4 GiB"
hb_check 289910292480   "270.0 GiB"

# ==========================================================================
echo
echo "TEST 12: --ids sends exactly the listed snapshots, in the given order"
# ==========================================================================
rm -rf "$W/dest"; mkdir -p "$W/dest"
run --dry-run --only root --ids 1443,1385 --progress-file "$W/p12.json" --result-file "$W/r12.json" \
  "$W/dest" >"$W/t12.out" 2>&1 || { echo "  script exited $?"; cat "$W/t12.out"; }
R=$(latest_report)
check        "plan names the listed snapshots"   "Plan: snapshots 1443 1385 only, in that order." "$R"
check        "1443 planned, in full"             "**1443**: would send (full)"        "$R"
check        "1385 planned, incremental"         "**1385**: would send (incremental)" "$R"
check_absent "unlisted 1362 not planned"         "**1362**: would send"               "$R"
check_absent "unlisted 1454 not planned"         "**1454**: would send"               "$R"
first=$(grep -n '\*\*1443\*\*: would send' "$R" | head -1 | cut -d: -f1)
second=$(grep -n '\*\*1385\*\*: would send' "$R" | head -1 | cut -d: -f1)
if [[ -n "$first" && -n "$second" && "$first" -lt "$second" ]]; then
  echo "  PASS  listed order is kept"; pass=$((pass+1))
else
  echo "  FAIL  order not kept (1443 at line ${first:-?}, 1385 at line ${second:-?})"; fail=$((fail+1))
fi
check "result file: dry run"          '"dryRun": true'  "$W/r12.json"
check "result file: no error"         '"error": null'   "$W/r12.json"
check "result file: 1443 full"        '{"id": "1443", "status": "would-send", "mode": "full", "seconds": 0}' "$W/r12.json"
check "result file: 1385 incremental" '{"id": "1385", "status": "would-send", "mode": "incremental", "seconds": 0}' "$W/r12.json"
check "progress file: last snapshot"  '"id": "1385", "index": 2, "total": 2' "$W/p12.json"
if python3 -c 'import json, sys; [json.load(open(p)) for p in sys.argv[1:]]' "$W/r12.json" "$W/p12.json" 2>/dev/null; then
  echo "  PASS  result and progress files are valid JSON"; pass=$((pass+1))
else
  echo "  FAIL  result or progress file is not valid JSON"; fail=$((fail+1))
fi

# ==========================================================================
echo
echo "TEST 13: --ids refuses the whole list when an id does not exist"
# ==========================================================================
rm -rf "$W/dest"; mkdir -p "$W/dest"
if run --dry-run --only root --ids 1385,4242 --result-file "$W/r13.json" "$W/dest" >"$W/t13.out" 2>&1; then
  echo "  FAIL  a missing snapshot id was accepted"; fail=$((fail+1))
else
  echo "  PASS  a missing snapshot id is refused"; pass=$((pass+1))
fi
check        "error names the missing id"          "4242: no such local snapshot" "$W/t13.out"
R=$(latest_report)
check        "report says nothing was sent"        "refused, nothing was sent"    "$R"
check_absent "the valid id was not planned either" "**1385**: would send"         "$R"
check        "result file carries the refusal"     '"error": "refused: 4242: no such local snapshot"' "$W/r13.json"

# ==========================================================================
echo
echo "TEST 14: --ids refuses a snapshot already on the backup disk"
# ==========================================================================
rm -rf "$W/dest"; mkdir -p "$W/dest/snapshots/root/1385"
if run --dry-run --only root --ids 1385 "$W/dest" >"$W/t14.out" 2>&1; then
  echo "  FAIL  a snapshot already on the backup disk was accepted"; fail=$((fail+1))
else
  echo "  PASS  a snapshot already on the backup disk is refused"; pass=$((pass+1))
fi
check "error says it is already there" "1385: already on the backup disk" "$W/t14.out"

# ==========================================================================
echo
echo "TEST 15: --ids refuses a snapshot that is not read-only"
# ==========================================================================
rm -rf "$W/dest"; mkdir -p "$W/dest"
touch "$W/root-snaps/1432/snapshot/.notro"
if run --dry-run --only root --ids 1432 "$W/dest" >"$W/t15.out" 2>&1; then
  echo "  FAIL  a writable snapshot was accepted"; fail=$((fail+1))
else
  echo "  PASS  a writable snapshot is refused"; pass=$((pass+1))
fi
check "error says it is not read-only" "1432: not a read-only snapshot" "$W/t15.out"
rm -f "$W/root-snaps/1432/snapshot/.notro"

# ==========================================================================
echo
echo "TEST 16: --ids argument handling"
# ==========================================================================
rm -rf "$W/dest"; mkdir -p "$W/dest"
bad_args() {  # bad_args <description> <args...>
  local d="$1"; shift
  if run --dry-run "$@" "$W/dest" >"$W/t16.out" 2>&1; then
    echo "  FAIL  $d was accepted"; fail=$((fail+1))
  else
    echo "  PASS  $d rejected"; pass=$((pass+1))
  fi
}
bad_args "--ids without --only"       --ids 1385
bad_args "--ids with two --only"      --only root --only src --ids 1385
bad_args "--ids with --max"           --only root --max 2 --ids 1385
bad_args "--ids with --newest-first"  --only root --newest-first --ids 1385
bad_args "--ids with a non-number"    --only root --ids 1385,abc
bad_args "--ids with an empty item"   --only root --ids 1385,,1443
bad_args "--ids listing an id twice"  --only root --ids 1385,1385
if run --dry-run "$W/dest" --ids >"$W/t16b.out" 2>&1; then
  echo "  FAIL  --ids without a value was accepted"; fail=$((fail+1))
else
  echo "  PASS  --ids without a value rejected"; pass=$((pass+1))
fi
check "--help documents --ids"           "--ids"           "$W/t5b.out"
check "--help documents --result-file"   "--result-file"   "$W/t5b.out"
check "--help documents --progress-file" "--progress-file" "$W/t5b.out"

# ==========================================================================
echo
echo "TEST 17: latest and by-date links point at the snapshot"
# ==========================================================================
LS="${HERE}/../generate_snapshot_link.sh"
L="$W/links"
link_is() {  # link_is <description> <link> <expected target>
  local got; got=$(readlink "$2" 2>/dev/null || echo "<missing>")
  if [[ "$got" == "$3" ]]; then
    echo "  PASS  $1"; pass=$((pass+1))
  else
    echo "  FAIL  $1: '$got', expected '$3'"; fail=$((fail+1))
  fi
}
xml() { printf '<snapshot><date>2026-11-28 18:00:39</date></snapshot>\n' > "$1"; }

# A backup copy whose contents hold a folder named 'snapshot' (as src does).
rm -rf "$L"; mkdir -p "$L/b/2583/snapshot"; xml "$L/b/2583.info.xml"
bash "$LS" "$L/b" 2583 >"$W/t17a.out" 2>&1 || cat "$W/t17a.out"
link_is "backup copy with a 'snapshot' folder: latest"  "$L/b/latest" "2583"
link_is "backup copy with a 'snapshot' folder: by-date" "$L/b/by-date/2026-11-28_18-00-39_2583" "../2583"

# --layout backup, even without an info.xml to hint at it.
rm -rf "$L"; mkdir -p "$L/b/2583/snapshot"
bash "$LS" --layout backup "$L/b" 2583 >"$W/t17b.out" 2>&1 || cat "$W/t17b.out"
link_is "--layout backup: latest" "$L/b/latest" "2583"

# A live snapper tree still links <id>/snapshot.
rm -rf "$L"; mkdir -p "$L/s/90/snapshot"; xml "$L/s/90/info.xml"
bash "$LS" "$L/s" 90 >"$W/t17c.out" 2>&1 || cat "$W/t17c.out"
link_is "snapper tree: latest"  "$L/s/latest" "90/snapshot"
link_is "snapper tree: by-date" "$L/s/by-date/2026-11-28_18-00-39_90" "../90/snapshot"

# Repair: wrong links from the earlier mis-detection are replaced, not kept.
rm -rf "$L"; mkdir -p "$L/b/2583/snapshot" "$L/b/by-date"; xml "$L/b/2583.info.xml"
ln -s "2583/snapshot" "$L/b/latest"
ln -s "../2583/snapshot" "$L/b/by-date/2026-11-28_18-00-39_2583"
ln -s "../2583/snapshot" "$L/b/by-date/old-name_2583"
bash "$LS" --layout backup "$L/b" 2583 >"$W/t17d.out" 2>&1 || cat "$W/t17d.out"
link_is "repair: latest"  "$L/b/latest" "2583"
link_is "repair: by-date" "$L/b/by-date/2026-11-28_18-00-39_2583" "../2583"
if [[ -L "$L/b/by-date/old-name_2583" ]]; then
  echo "  FAIL  repair: the old wrong by-date link was kept"; fail=$((fail+1))
else
  echo "  PASS  repair: the old wrong by-date link was removed"; pass=$((pass+1))
fi

if bash "$LS" --layout sideways "$L/b" 2583 >"$W/t17e.out" 2>&1; then
  echo "  FAIL  --layout with a bad value was accepted"; fail=$((fail+1))
else
  echo "  PASS  --layout with a bad value rejected"; pass=$((pass+1))
fi
check "the sync script asks for the backup layout" '"$SYMLINK_SCRIPT" --layout backup' "$W/script.sh"

echo
echo "=================================="
echo "passed: $pass   failed: $fail"
echo "=================================="
[[ "$fail" -eq 0 ]]
