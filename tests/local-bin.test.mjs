import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {
  MANAGED_MARKER,
  isGlobalPackageInstall,
  ensureLocalBinWrapper,
  cleanupLocalBinEntry,
} from '../bin/local-bin.mjs';

test('isGlobalPackageInstall distinguishes global installs from local checkouts and npx caches', () => {
  assert.equal(isGlobalPackageInstall({env: {npm_config_global: 'true'}, packageRoot: '/tmp/any'}), true);
  assert.equal(isGlobalPackageInstall({env: {npm_config_global: 'false'}, packageRoot: '/usr/local/lib/node_modules/agy-remote-wecom'}), false);
  assert.equal(isGlobalPackageInstall({env: {}, packageRoot: '/tmp/work/agy-remote-wecom'}), false);
  assert.equal(isGlobalPackageInstall({env: {}, packageRoot: '/tmp/.npm/_npx/1234/node_modules/agy-remote-wecom'}), false);
  assert.equal(
    isGlobalPackageInstall({env: {}, packageRoot: '/tmp/.nvm/versions/node/v22.22.0/lib/node_modules/agy-remote-wecom'}),
    true,
  );
  assert.equal(
    isGlobalPackageInstall({env: {}, packageRoot: '/opt/homebrew/lib/node_modules/agy-remote-wecom'}),
    true,
  );
  assert.equal(
    isGlobalPackageInstall({env: {}, packageRoot: '/tmp/.bun/install/global/node_modules/agy-remote-wecom'}),
    true,
  );
});

test('ensureLocalBinWrapper skips when ~/.local/bin does not exist without creating it', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-local-bin-missing-'));
  try {
    const res = ensureLocalBinWrapper({
      homeDir,
      nodeBin: process.execPath,
      cliEntry: '/tmp/fake/remote.mjs',
    });
    assert.equal(res.status, 'skipped');
    assert.equal(res.reason, 'missing-local-bin');
    assert.equal(fs.existsSync(path.join(homeDir, '.local')), false);
  } finally {
    fs.rmSync(homeDir, {recursive: true, force: true});
  }
});

test('ensureLocalBinWrapper creates executable wrapper that runs without node on PATH, forwards args, and handles spaces/quotes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-local-bin-exec-'));
  const homeDir = path.join(root, 'home');
  const localBin = path.join(homeDir, '.local', 'bin');
  const weirdDir = path.join(root, "dir with space & 'quote'");
  fs.mkdirSync(localBin, {recursive: true});
  fs.mkdirSync(weirdDir, {recursive: true});

  const cliEntry = path.join(weirdDir, 'remote.mjs');
  fs.writeFileSync(
    cliEntry,
    'console.log(JSON.stringify({argv: process.argv.slice(2), path: process.env.PATH, execPath: process.execPath}));\n',
  );

  try {
    const created = ensureLocalBinWrapper({
      homeDir,
      nodeBin: process.execPath,
      cliEntry,
    });
    assert.equal(created.status, 'created');
    const wrapper = created.targetPath;
    const mode = fs.statSync(wrapper).mode & 0o777;
    assert.equal(mode, 0o755);
    assert.match(fs.readFileSync(wrapper, 'utf8'), new RegExp(MANAGED_MARKER));

    // Simulate nvm lazy-load shell where node dir is absent from PATH
    const stdout = execFileSync(wrapper, ['status', '--flag', 'hello world'], {
      env: {PATH: '/usr/bin:/bin'},
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout);
    assert.deepEqual(parsed.argv, ['status', '--flag', 'hello world']);
    assert.equal(fs.realpathSync(parsed.execPath), fs.realpathSync(process.execPath));
    assert.equal(parsed.path.split(':')[0], path.dirname(process.execPath));

    // Updating existing managed wrapper refreshes paths
    const updated = ensureLocalBinWrapper({
      homeDir,
      nodeBin: process.execPath,
      cliEntry,
    });
    assert.equal(updated.status, 'updated');

    // Missing CLI entry exits 127 with actionable message instead of raw node stack trace
    fs.unlinkSync(cliEntry);
    const missing = spawnSync(wrapper, [], {env: {PATH: '/usr/bin:/bin'}, encoding: 'utf8'});
    assert.equal(missing.status, 127);
    assert.match(missing.stderr, /npm install -g agy-remote-wecom/);

    // cleanup removes managed wrapper cleanly
    const removed = cleanupLocalBinEntry({homeDir, cliEntry});
    assert.equal(removed.removed, true);
    assert.equal(removed.reason, 'managed-wrapper');
    assert.equal(fs.existsSync(wrapper), false);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('ensureLocalBinWrapper and cleanupLocalBinEntry never clobber unmanaged files or foreign symlinks', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-local-bin-safe-'));
  const homeDir = path.join(root, 'home');
  const localBin = path.join(homeDir, '.local', 'bin');
  fs.mkdirSync(localBin, {recursive: true});
  const target = path.join(localBin, 'agy-remote');
  const ownedEntry = path.join(root, 'owned', 'remote.mjs');
  const otherEntry = path.join(root, 'other', 'remote.mjs');

  try {
    // 1. Unmanaged regular file is untouched on install and uninstall
    fs.writeFileSync(target, '#!/bin/sh\necho custom\n', {mode: 0o755});
    const skipFile = ensureLocalBinWrapper({homeDir, nodeBin: process.execPath, cliEntry: ownedEntry});
    assert.equal(skipFile.status, 'skipped');
    assert.equal(skipFile.reason, 'unmanaged-exists');
    assert.equal(fs.readFileSync(target, 'utf8'), '#!/bin/sh\necho custom\n');

    const keepFile = cleanupLocalBinEntry({homeDir, cliEntry: ownedEntry});
    assert.equal(keepFile.removed, false);
    assert.equal(keepFile.reason, 'unmanaged-file');
    assert.equal(fs.existsSync(target), true);
    fs.unlinkSync(target);

    // 2. Existing symlink is never overwritten by wrapper; cleanup only removes owned symlink
    fs.symlinkSync(otherEntry, target);
    const skipLink = ensureLocalBinWrapper({homeDir, nodeBin: process.execPath, cliEntry: ownedEntry});
    assert.equal(skipLink.status, 'skipped');
    assert.equal(skipLink.reason, 'existing-symlink');

    const keepForeign = cleanupLocalBinEntry({homeDir, cliEntry: ownedEntry});
    assert.equal(keepForeign.removed, false);
    assert.equal(keepForeign.reason, 'foreign-symlink');
    assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
    fs.unlinkSync(target);

    fs.symlinkSync(ownedEntry, target);
    const removeOwned = cleanupLocalBinEntry({homeDir, cliEntry: ownedEntry});
    assert.equal(removeOwned.removed, true);
    assert.equal(removeOwned.reason, 'owned-symlink');
    assert.equal(fs.existsSync(target), false);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
