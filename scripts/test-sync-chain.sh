#!/usr/bin/env bash
# Tests the sync chain computation (NHA-127) in backend/src/deleteCheck.ts:
# which unsynced local snapshots are sent on top of the base of the next sync.
# Compiles deleteCheck.ts with the backend's TypeScript into a temp dir and runs
# plain Node assertions. Needs backend/node_modules (npm install in backend/).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
(cd "$ROOT/backend" && npx tsc src/deleteCheck.ts --outDir "$T" --module commonjs --target es2019 --skipLibCheck)
node - "$T/deleteCheck.js" <<'JS'
const { syncChain } = require(process.argv[2]);
const assert = require('assert');
let n = 0;
const check = (name, got, want) => { assert.deepStrictEqual(got, want, name); n++; console.log('  PASS  ' + name); };
const onBackup = (ids) => (id) => ids.includes(id);
const local = ['2351', '2360', '2371', '2372', '2373', '2380'];

check('newer unsynced snapshots, oldest first; base not included',
  syncChain(local, onBackup(['2351', '2371']), '2371'), ['2372', '2373', '2380']);
check('a newer snapshot already on the backup is not pending',
  syncChain(local, onBackup(['2371', '2373']), '2371'), ['2372', '2380']);
check('older unsynced snapshots are not in the chain',
  syncChain(local, onBackup(['2371']), '2371'), ['2372', '2373', '2380']);
check('snapshots being deleted are left out',
  syncChain(local, onBackup(['2371']), '2371', ['2372']), ['2373', '2380']);
check('no base recorded: no chain',
  syncChain(local, onBackup([]), null), []);
check('nothing newer: empty',
  syncChain(local, onBackup(['2371']), '2380'), []);
check('numeric order, not text order (10000 after 2371)',
  syncChain(['900', '2371', '10000', '9999'], onBackup(['2371']), '2371'), ['9999', '10000']);
check('a non-numeric base gives no chain',
  syncChain(local, onBackup([]), 'abc'), []);
console.log(`sync-chain: all ${n} cases passed`);
JS
