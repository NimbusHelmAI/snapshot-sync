#!/usr/bin/env bash
# Tests scripts/sync_requests.py with a fake sync script in a temp folder. Needs no
# btrfs and no root. Each case starts from empty request, result and progress folders.
set -euo pipefail

for tool in python3; do
  command -v "$tool" >/dev/null || { echo "missing $tool: install it to run this test" >&2; exit 1; }
done

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/disk"
export FAKE_T="$T"

# Fake btrfs_snapshot_sync.sh. It records its arguments, copies the worker's
# result file as it looked during the run, writes a progress file, and then
# behaves as $FAKE_MODE says:
#   ok        every id verified, exit 0
#   partial   the first id ok, the rest failed, exit 1
#   refused   the list refused, exit 1
#   noresult  exits 1 without a result file, like a sync that finds the lock held
cat > "$T/fake-sync.sh" <<'FAKE'
#!/usr/bin/env bash
set -eu
printf '%s\n' "$@" > "$FAKE_T/args.txt"
cat "$FAKE_T"/results/*.json > "$FAKE_T/seen-during-run.txt" 2>/dev/null || true
progress="" result="" ids=""
while [ $# -gt 0 ]; do
  case "$1" in
    --progress-file) progress="$2"; shift ;;
    --result-file) result="$2"; shift ;;
    --ids) ids="$2"; shift ;;
  esac
  shift
done
echo '{"id": "x"}' > "$progress"; echo 12345 > "$progress.bytes"
echo "fake sync running for $ids"
entries="" first=1 sent=0 failed=0
IFS=, read -r -a list <<< "$ids"
for id in "${list[@]}"; do
  status=ok
  case "${FAKE_MODE:-ok}" in
    partial) [ "$first" -eq 1 ] || status=failed ;;
  esac
  [ "$status" = ok ] && sent=$((sent+1)) || failed=$((failed+1))
  [ "$first" -eq 1 ] || entries="$entries,"
  entries="$entries{\"id\": \"$id\", \"status\": \"$status\", \"mode\": \"full\", \"seconds\": 3}"
  first=0
done
case "${FAKE_MODE:-ok}" in
  ok)
    printf '{"dryRun": false, "sent": %d, "failed": 0, "error": null, "report": "/r.md", "results": [%s]}\n' "$sent" "$entries" > "$result"
    exit 0 ;;
  partial)
    printf '{"dryRun": false, "sent": %d, "failed": %d, "error": null, "report": "/r.md", "results": [%s]}\n' "$sent" "$failed" "$entries" > "$result"
    exit 1 ;;
  refused)
    printf '{"dryRun": false, "sent": 0, "failed": 0, "error": "refused: 12: already on the backup disk", "report": "/r.md", "results": []}\n' > "$result"
    echo "ERROR: refused: 12: already on the backup disk" >&2
    exit 1 ;;
  noresult)
    echo "ERROR: another sync is already running (lock: /run/lock/btrfs_snapshot_sync.lock)." >&2
    exit 1 ;;
esac
FAKE
chmod +x "$T/fake-sync.sh"

fresh() { rm -rf "$T/requests" "$T/results" "$T/progress" "$T/args.txt" "$T/seen-during-run.txt"; mkdir -p "$T/requests"; }

# Writes one request and prints its id: submit <comma-ids> [extra JSON fields].
submit() {
  python3 - "$T" "$1" "${2:-}" <<'PY'
import json, os, sys, uuid
t, ids, extra = sys.argv[1], sys.argv[2], sys.argv[3]
rid = str(uuid.uuid4())
req = {"requestId": rid, "config": "root", "ids": ids.split(","),
       "path": os.path.join(t, "disk"), "requestedAt": "2026-11-29T00:00:00Z"}
if extra:
    req.update(json.loads(extra))
with open(os.path.join(t, "requests", rid + ".json"), "w", encoding="utf-8") as f:
    json.dump(req, f)
print(rid)
PY
}

# Writes a raw request file under a fixed id: raw <json>
RAW_ID="11111111-2222-3333-4444-555555555555"
raw() { printf '%s' "$1" > "$T/requests/$RAW_ID.json"; }

run_host() {
  BACKUP_DISK="$T/disk" FAKE_MODE="${FAKE_MODE:-ok}" \
    python3 "$ROOT/scripts/sync_requests.py" --test --sync-dir "$T" --sync-script "$T/fake-sync.sh" \
    > "$T/host.out" 2>&1 || true
}
# The host exits 1 on a failed or invalid request; the checks below decide pass or fail.

# Checks one result file: expect <rid> <python expression over r>...
expect() {
  python3 - "$T" "$@" <<'PY'
import json, os, sys
t, rid, checks = sys.argv[1], sys.argv[2], sys.argv[3:]
p = os.path.join(t, "results", rid + ".json")
assert os.path.isfile(p), f"no result for {rid}"
r = json.load(open(p, encoding="utf-8"))
for c in checks:
    assert eval(c, {"r": r}), f"failed: {c}\nresult: {json.dumps(r, indent=1)}"
PY
}

pass() { echo "  ok  $1"; }

# 1. A valid request runs the sync script with exactly these arguments.
fresh; rid=$(submit 11,12)
FAKE_MODE=ok run_host
test "$(cat "$T/args.txt")" = "--only
root
--ids
11,12
--quick-verify
--progress-file
$T/progress/$rid.json
--result-file
$T/progress/$rid.result.json
$T/disk"
pass "1: the sync script gets --only, --ids in order, --quick-verify and the two files"
expect "$rid" 'r["status"] == "done"' 'r["sent"] == 2' 'r["failed"] == 0' 'r["exitCode"] == 0' \
  '[x["id"] for x in r["results"]] == ["11", "12"]' 'r["error"] is None' 'r["report"] == "/r.md"'
pass "1: the result says done, with both ids"
test ! -e "$T/requests/$rid.json"; test ! -e "$T/progress/$rid.json"
test ! -e "$T/progress/$rid.json.bytes"; test ! -e "$T/progress/$rid.result.json"
pass "1: the request and the progress files are removed afterwards"
grep -q "fake sync running for 11,12" "$T/results/$rid.log"
pass "1: the sync script's output is kept in results/<id>.log"
grep -q '"status": "running"' "$T/seen-during-run.txt"
pass "1: while it ran, the result said running"

# 2. dryRun passes --dry-run.
fresh; rid=$(submit 11 '{"dryRun": true}')
FAKE_MODE=ok run_host
grep -qx -- "--dry-run" "$T/args.txt"
expect "$rid" 'r["dryRun"] is True' 'r["status"] == "done"'
pass "2: dryRun passes --dry-run"

# 3. A list the sync script refuses is reported as refused, with its reason.
fresh; rid=$(submit 11,12)
FAKE_MODE=refused run_host
expect "$rid" 'r["status"] == "refused"' 'r["error"] == "refused: 12: already on the backup disk"' 'r["sent"] == 0'
pass "3: a refused list is reported as refused, with the reason"

# 4. One verified, one failed: partial.
fresh; rid=$(submit 11,12)
FAKE_MODE=partial run_host
expect "$rid" 'r["status"] == "partial"' 'r["sent"] == 1' 'r["failed"] == 1'
pass "4: one verified and one failed is partial"

# 5. The sync script stops without a result (the lock is held): failed, with its message.
fresh; rid=$(submit 11)
FAKE_MODE=noresult run_host
expect "$rid" 'r["status"] == "failed"' '"another sync is already running" in r["error"]' 'r["exitCode"] == 1'
test ! -e "$T/requests/$rid.json"
pass "5: no result from the sync script is a failure that carries its last output"

# 6. A request cut off by a reboot is marked failed, not run again.
fresh; rid=$(submit 11)
mkdir -p "$T/results"
printf '{"requestId": "%s", "status": "running", "startedAt": "2026-11-29T00:00:00+00:00"}' "$rid" > "$T/results/$rid.json"
FAKE_MODE=ok run_host
test ! -e "$T/args.txt"
expect "$rid" 'r["status"] == "failed"' 'r["error"].startswith("interrupted")'
test ! -e "$T/requests/$rid.json"
pass "6: an interrupted request is marked failed and never re-run"

# 7. Requests that do not check out are set aside as .invalid; the sync script never runs.
D="$T/disk"
TOO_MANY="$(seq -s, 1 101 | sed 's/[0-9][0-9]*/"&"/g')"  # one more than BATCH_MAX
for bad in \
  '{"requestId":"'$RAW_ID'","config":"bogus","ids":["11"],"path":"'$D'"}' \
  '{"requestId":"'$RAW_ID'","config":"root","ids":["11","11"],"path":"'$D'"}' \
  '{"requestId":"'$RAW_ID'","config":"root","ids":["11;rm"],"path":"'$D'"}' \
  '{"requestId":"'$RAW_ID'","config":"root","ids":[],"path":"'$D'"}' \
  '{"requestId":"'$RAW_ID'","config":"root","ids":['"$TOO_MANY"'],"path":"'$D'"}' \
  '{"requestId":"'$RAW_ID'","config":"root","ids":["11"],"path":"/somewhere/else"}' \
  '{"requestId":"'$RAW_ID'","config":"root","ids":["11"],"path":"relative"}' \
  '{"requestId":"'$RAW_ID'","config":"root","ids":["11"],"path":"'$D'","dryRun":"yes"}' \
  '{"requestId":"99999999-2222-3333-4444-555555555555","config":"root","ids":["11"],"path":"'$D'"}' \
  'not json'
do
  fresh; raw "$bad"
  FAKE_MODE=ok run_host
  test -e "$T/requests/$RAW_ID.json.invalid" || { echo "  not set aside: $bad"; exit 1; }
  test ! -e "$T/args.txt" || { echo "  ran the sync script for: $bad"; exit 1; }
  test ! -e "$T/results/$RAW_ID.json" || { echo "  wrote a result for: $bad"; exit 1; }
done
pass "7: invalid requests (config, ids, path, dryRun, id/name mismatch, not JSON) are set aside"

# 15. After a run that sent something, the disk lists the UI checks are re-exported;
#     after a dry run or a refused list they are not (nothing changed on the disks).
fresh; printf '#!/usr/bin/env bash\necho exported >> "%s/exports.log"\n' "$T" > "$T/fake-export"; chmod +x "$T/fake-export"
rm -f "$T/exports.log"; rid=$(submit 11)
LINKS_EXPORT_CMD="$T/fake-export" FAKE_MODE=ok run_host
test "$(cat "$T/exports.log" 2>/dev/null)" = "exported"
pass "15: a run that sent snapshots re-exports the disk lists once"
fresh; printf '#!/usr/bin/env bash\necho exported >> "%s/exports.log"\n' "$T" > "$T/fake-export"; chmod +x "$T/fake-export"
rm -f "$T/exports.log"; rid=$(submit 11 '{"dryRun": true}')
LINKS_EXPORT_CMD="$T/fake-export" FAKE_MODE=ok run_host
test ! -e "$T/exports.log"
fresh; printf '#!/usr/bin/env bash\necho exported >> "%s/exports.log"\n' "$T" > "$T/fake-export"; chmod +x "$T/fake-export"
rm -f "$T/exports.log"; rid=$(submit 11,12)
LINKS_EXPORT_CMD="$T/fake-export" FAKE_MODE=refused run_host
test ! -e "$T/exports.log"
pass "15: a dry run or a refused list does not re-export"
# A failing export is logged, not fatal: the result is still written as done.
fresh; rid=$(submit 11)
LINKS_EXPORT_CMD="false" FAKE_MODE=ok run_host
expect "$rid" 'r["status"] == "done"'
grep -q "links export refresh failed" "$T/host.out"
pass "15: a failing re-export is logged and the run still counts as done"

echo "sync-requests: all cases passed"
