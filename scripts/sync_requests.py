#!/usr/bin/env python3
"""Runs the snapshot syncs that the dev API queues in SYNC_DIR/requests.

Runs as root on the host, from snapshot-sync.service, each time a request file
appears. A request names one config and the local snapshots to send to the
backup disk, in order. This script checks the request, then runs
btrfs_snapshot_sync.sh with --only, --ids, --progress-file and --result-file, so
the transfer, its checks and its verification are the ones the command-line sync
already uses.

While a request runs:
  SYNC_DIR/results/<requestId>.json   {"status": "running", ...}
  SYNC_DIR/progress/<requestId>.json  the snapshot being sent (from the sync script)
  SYNC_DIR/progress/<requestId>.json.bytes  bytes sent so far (pv -n), last line counts
  SYNC_DIR/results/<requestId>.log    the sync script's output

When it ends, results/<requestId>.json holds the outcome (done, partial, refused
or failed), the progress files are removed, and the request file is removed.

A request whose result still says "running" when this script starts was cut off
by a reboot or a stopped service. It is marked failed, not run again: btrfs send
cannot resume, and a re-run would refuse the snapshots that did arrive.

Usage: sudo python3 scripts/sync_requests.py [--sync-dir DIR]

--test exists for the tests only: it skips the root, mount and filesystem UUID
checks so the tests can run with a fake sync script. The service must never pass it.
"""

import argparse
import datetime
import fcntl
import json
import os
import re
import subprocess
import shlex
import sys

CONFIG_NAMES = ("root", "home", "src")
BATCH_MAX = 100  # a whole sync chain; must match SYNC_BATCH_MAX in backend/src/server.ts
ID_RE = re.compile(r"^[0-9]+$")
REQUEST_ID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
LOG_TAIL_LINES = 15

EXPECTED_FS_UUID = os.environ.get("BACKUP_FS_UUID", "ed405612-516a-4542-b1a9-61bf1414931b")


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def load_request(path, name, backup_disk):
    """Reads and checks one request file. Raises ValueError if it is not a valid request."""
    with open(path, encoding="utf-8") as f:
        req = json.load(f)
    if not isinstance(req, dict):
        raise ValueError("not a JSON object")
    rid = req.get("requestId")
    if not isinstance(rid, str) or not REQUEST_ID_RE.match(rid) or name != f"{rid}.json":
        raise ValueError("requestId does not match the file name")
    if req.get("config") not in CONFIG_NAMES:
        raise ValueError("unknown config")
    ids = req.get("ids")
    if (not isinstance(ids, list) or not 1 <= len(ids) <= BATCH_MAX
            or not all(isinstance(i, str) and ID_RE.match(i) for i in ids)
            or len(set(ids)) != len(ids)):
        raise ValueError(f"ids must be 1 to {BATCH_MAX} unique snapshot numbers")
    disk = req.get("path")
    if not isinstance(disk, str) or not os.path.isabs(disk):
        raise ValueError("path must be an absolute backup disk path")
    if os.path.realpath(disk) != os.path.realpath(backup_disk):
        raise ValueError(f"path is not the configured backup disk {backup_disk}")
    if not isinstance(req.get("dryRun", False), bool):
        raise ValueError("dryRun must be true or false")
    return req


def disk_has_expected_uuid(disk):
    """True when the filesystem mounted at disk is the backup disk, by filesystem UUID."""
    found = subprocess.run(["findmnt", "-no", "UUID", "--target", disk],
                           capture_output=True, text=True, check=False)
    return found.returncode == 0 and found.stdout.strip() == EXPECTED_FS_UUID


def write_json_atomic(path, doc):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(doc, f, indent=1, sort_keys=True)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def log_tail(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            lines = f.read().splitlines()
    except OSError:
        return ""
    return "\n".join(lines[-LOG_TAIL_LINES:])


def remove_quietly(*paths):
    for p in paths:
        try:
            os.unlink(p)
        except FileNotFoundError:
            pass


def status_of(exit_code, script_result):
    """done / partial / refused / failed, from the sync script's exit code and result file."""
    if script_result is None:
        return "failed"
    error = script_result.get("error") or ""
    sent = script_result.get("sent", 0)
    failed = script_result.get("failed", 0)
    if error.startswith("refused"):
        return "refused"
    if exit_code == 0 and failed == 0 and not error:
        return "done"
    if sent > 0 and failed > 0:
        return "partial"
    return "failed"


def run_request(req, ctx, paths):
    """Runs one checked request. Returns the final result document."""
    base = {
        "requestId": req["requestId"],
        "config": req["config"],
        "ids": req["ids"],
        "path": req["path"],
        "dryRun": req.get("dryRun", False),
        "startedAt": paths["startedAt"],
        "log": paths["log"],
    }

    def failed(error):
        return {**base, "status": "failed", "results": [], "sent": 0, "failed": 0,
                "error": error, "report": None, "exitCode": None, "finishedAt": now_iso()}

    disk = req["path"]
    if not ctx.test and not os.path.ismount(disk):
        return failed(f"{disk} is not mounted")
    if not ctx.test and not disk_has_expected_uuid(disk):
        return failed(f"{disk} is not the backup filesystem (UUID check)")

    cmd = [ctx.sync_script, "--only", req["config"], "--ids", ",".join(req["ids"]),
           "--quick-verify", "--progress-file", paths["progress"],
           "--result-file", paths["scriptResult"]]
    if req.get("dryRun"):
        cmd.append("--dry-run")
    cmd.append(disk)

    with open(paths["log"], "w", encoding="utf-8") as logf:
        exit_code = subprocess.run(cmd, stdout=logf, stderr=subprocess.STDOUT,
                                   stdin=subprocess.DEVNULL, check=False).returncode

    script_result = read_json(paths["scriptResult"])
    if script_result is None:
        tail = log_tail(paths["log"])
        doc = failed(f"the sync script exited {exit_code} without a result: {tail}".strip())
        doc["exitCode"] = exit_code
        return doc
    return {**base,
            "status": status_of(exit_code, script_result),
            "results": script_result.get("results", []),
            "sent": script_result.get("sent", 0),
            "failed": script_result.get("failed", 0),
            "error": script_result.get("error"),
            "report": script_result.get("report"),
            "exitCode": exit_code,
            "finishedAt": now_iso()}


def refresh_links(cmd):
    """Re-export the disk lists the UI's checks read, after a run changed a disk.

    Without this the delete preview reads lists up to an hour old and can say "no
    copy" for a snapshot that was just sent. A failure is logged, never fatal: the
    hourly export still runs, and the UI shows the lists as out of date meanwhile.
    """
    if not cmd:
        return
    try:
        subprocess.run(cmd, check=True, capture_output=True, text=True, timeout=600)
        print("links export refreshed")
    except (OSError, subprocess.SubprocessError) as error:
        detail = getattr(error, "stderr", "") or str(error)
        print(f"links export refresh failed: {detail.strip()}", file=sys.stderr)


def links_export_cmd(test):
    """The command that re-exports the disk lists: LINKS_EXPORT_CMD if set (tests), else
    `systemctl start` on the units the hourly snapper-tag-links job runs after itself:
    the backup lists and the local lists (LINKS_EXPORT_UNITS overrides, space-separated).
    None in test mode without LINKS_EXPORT_CMD."""
    custom = os.environ.get("LINKS_EXPORT_CMD")
    if custom:
        return shlex.split(custom)
    if test:
        return None
    units = os.environ.get("LINKS_EXPORT_UNITS",
                           "snapshot-links-export.service snapshot-links-local-export.service").split()
    return ["systemctl", "start", *units]


class Context:
    def __init__(self, sync_script, test):
        self.sync_script = sync_script
        self.test = test


def main():
    here = os.path.dirname(os.path.realpath(__file__))
    parser = argparse.ArgumentParser(description="Run queued snapshot syncs (root, host only).")
    parser.add_argument("--sync-dir", default=os.environ.get("SYNC_DIR", "/var/lib/snapshot-sync/sync"))
    parser.add_argument("--sync-script",
                        default=os.environ.get("SYNC_SCRIPT", os.path.join(here, "btrfs_snapshot_sync.sh")))
    parser.add_argument("--test", action="store_true", help="tests only: skip the root, mount and UUID checks")
    args = parser.parse_args()

    if not args.test and os.geteuid() != 0:
        print("run as root, for example with sudo", file=sys.stderr)
        return 1

    requests_dir = os.path.join(args.sync_dir, "requests")
    results_dir = os.path.join(args.sync_dir, "results")
    progress_dir = os.path.join(args.sync_dir, "progress")
    for d in (requests_dir, results_dir, progress_dir):
        os.makedirs(d, exist_ok=True)

    # One run at a time. A second run waits here, then finds any requests left behind.
    # The sync script also holds its own lock, which keeps out a command-line sync.
    lock = open(os.path.join(args.sync_dir, ".lock"), "w")
    fcntl.flock(lock, fcntl.LOCK_EX)

    backup_disk = os.environ.get("BACKUP_DISK", "/mnt/Backup")
    ctx = Context(args.sync_script, args.test)

    failures = 0
    changed = False
    for name in sorted(os.listdir(requests_dir)):
        if not name.endswith(".json"):
            continue  # a .tmp file is still being written by the API
        path = os.path.join(requests_dir, name)
        try:
            req = load_request(path, name, backup_disk)
        except (OSError, ValueError) as error:
            print(f"invalid request {path}: {error}", file=sys.stderr)
            os.replace(path, path + ".invalid")  # kept for a look, never run
            failures += 1
            continue

        rid = req["requestId"]
        result_path = os.path.join(results_dir, f"{rid}.json")
        paths = {
            "progress": os.path.join(progress_dir, f"{rid}.json"),
            "scriptResult": os.path.join(progress_dir, f"{rid}.result.json"),
            "log": os.path.join(results_dir, f"{rid}.log"),
            "startedAt": now_iso(),
        }

        previous = read_json(result_path)
        if previous is not None and previous.get("status") == "running":
            # Cut off by a reboot or a stopped service. Never re-run.
            result = {**previous, "status": "failed", "finishedAt": now_iso(),
                      "error": "interrupted: the sync service stopped while this ran; "
                               "check the backup disk before sending again"}
        else:
            write_json_atomic(result_path, {
                "requestId": rid, "config": req["config"], "ids": req["ids"],
                "path": req["path"], "dryRun": req.get("dryRun", False),
                "status": "running", "startedAt": paths["startedAt"],
                "progress": paths["progress"], "log": paths["log"]})
            try:
                result = run_request(req, ctx, paths)
            except OSError as error:
                result = {"requestId": rid, "config": req["config"], "ids": req["ids"],
                          "path": req["path"], "dryRun": req.get("dryRun", False),
                          "status": "failed", "results": [], "sent": 0, "failed": 0,
                          "error": str(error), "report": None, "exitCode": None,
                          "startedAt": paths["startedAt"], "log": paths["log"],
                          "finishedAt": now_iso()}

        write_json_atomic(result_path, result)
        remove_quietly(paths["progress"], paths["progress"] + ".bytes", paths["scriptResult"])
        os.unlink(path)
        print(f"{result['status']}  {rid}  config={req['config']} ids={req['ids']}")
        if result["status"] in ("failed", "partial"):
            failures += 1
        if not req.get("dryRun", False) and result.get("sent", 0):
            changed = True
    if changed:
        refresh_links(links_export_cmd(args.test))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
