import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {serviceBackend, unitFile, plist, isSystemdNoBus, SERVICE_FILE, SYSTEMD_UNIT, LABEL} from '../daemon/service.mjs';
import {notifyDesktop} from '../daemon/wecom.mjs';

test('serviceBackend maps darwin to launchd and linux to systemd', () => {
  assert.equal(serviceBackend('darwin'), 'launchd');
  assert.equal(serviceBackend('linux'), 'systemd');
  assert.equal(serviceBackend('win32'), null);
  assert.equal(serviceBackend('freebsd'), null);
});

test('SERVICE_FILE follows the current platform', () => {
  if (process.platform === 'linux') {
    assert.equal(path.basename(SERVICE_FILE), SYSTEMD_UNIT);
    assert.ok(SERVICE_FILE.includes(path.join('systemd', 'user')), SERVICE_FILE);
  } else if (process.platform === 'darwin') {
    assert.equal(path.basename(SERVICE_FILE), `${LABEL}.plist`);
  }
});

test('systemd unit starts the daemon node entry with restarted service and install target', () => {
  const unit = unitFile({
    node: '/usr/bin/node',
    packageRoot: '/opt/agy',
    runDir: '/home/u/.config/agy-remote-wecom',
    envPath: '/usr/bin:/bin',
    extraEnv: {DEEPSEEK_API_KEY: 'sk-test'},
  });
  assert.match(unit, /^\[Unit\]/);
  assert.match(unit, /^\[Service\]$/m);
  assert.match(unit, /^\[Install\]$/m);
  assert.match(unit, /^ExecStart="\/usr\/bin\/node" "\/opt\/agy\/daemon\/daemon\.mjs"$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^RestartSec=10$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
  assert.match(unit, /^Environment="PATH=\/usr\/bin:\/bin"$/m);
  assert.match(unit, /^Environment="AGY_REMOTE_HOME=\/home\/u\/\.config\/agy-remote-wecom"$/m);
  assert.match(unit, /^Environment="DEEPSEEK_API_KEY=sk-test"$/m);
  assert.match(unit, /^StandardOutput=append:\/home\/u\/\.config\/agy-remote-wecom\/service\.log$/m);
  assert.match(unit, /^StandardError=append:\/home\/u\/\.config\/agy-remote-wecom\/service\.log$/m);
});

test('systemd unit escapes specifiers, quotes and backslashes in values', () => {
  const unit = unitFile({
    node: '/usr/bin/node',
    packageRoot: '/opt/agy',
    runDir: '/tmp/run',
    envPath: '/usr/bin',
    extraEnv: {WEIRD: 'a"b%c\\d'},
  });
  assert.ok(unit.includes('Environment="WEIRD=a\\"b%%c\\\\d"'), unit);
});

test('systemd unit matches the launchd plist env contract for empty and null values', () => {
  const unit = unitFile({node: '/n', packageRoot: '/p', runDir: '/r', envPath: '/bin', extraEnv: {EMPTY: '', NULLY: null}});
  // plist() 保留空字符串、丢弃 null/undefined，systemd unit 保持一致。
  assert.ok(unit.includes('Environment="EMPTY="'), unit);
  assert.ok(!unit.includes('NULLY'));
});

test('launchd plist still renders the same env contract as before', () => {
  const xml = plist({node: '/usr/bin/node', packageRoot: '/opt/agy', runDir: '/r', envPath: '/bin', extraEnv: {K: 'v'}});
  assert.match(xml, /<key>AGY_REMOTE_HOME<\/key><string>\/r<\/string>/);
  assert.match(xml, /<key>K<\/key><string>v<\/string>/);
  assert.match(xml, /<key>KeepAlive<\/key><true\/>/);
});

test('unitFile defaults to the current process paths without throwing', () => {
  const unit = unitFile({extraEnv: {}});
  assert.match(unit, /^ExecStart="/m);
  assert.ok(unit.includes(path.join('daemon', 'daemon.mjs')));
  assert.ok(unit.includes(os.homedir()) || unit.includes('.config'));
});

test('systemd unit escapes $ in ExecStart while preserving $ in Environment', () => {
  const unit = unitFile({
    node: '/opt/$node/bin/node',
    packageRoot: '/opt/agy$dir',
    runDir: '/tmp/run',
    envPath: '/usr/bin',
    extraEnv: {TOKEN: 'a$b'},
  });
  assert.ok(unit.includes('ExecStart="/opt/$$node/bin/node" "/opt/agy$$dir/daemon/daemon.mjs"'), unit);
  assert.ok(unit.includes('Environment="TOKEN=a$b"'), unit);
});

test('systemd unit escapes newlines and specifiers to prevent INI injection and omits system Wants', () => {
  const unit = unitFile({
    node: '/usr/bin/node',
    packageRoot: '/opt/agy',
    runDir: '/tmp/run%u\nInjected=1',
    envPath: '/usr/bin',
    extraEnv: {MULTI: 'line1\nExecStart=/bin/evil\r\nline2'},
  });
  assert.ok(!unit.includes('Wants=network-online.target'), unit);
  assert.ok(!unit.includes('\nInjected=1'), unit);
  assert.ok(!unit.includes('\nExecStart=/bin/evil'), unit);
  assert.ok(unit.includes('Environment="MULTI=line1\\nExecStart=/bin/evil\\r\\nline2"'), unit);
  assert.match(unit, /^StandardOutput=append:\/tmp\/run%%uInjected=1\/service\.log$/m);
  assert.match(unit, /^StandardError=append:\/tmp\/run%%uInjected=1\/service\.log$/m);
});

test('notifyDesktop passes -- option terminator on Linux and uses osascript on Darwin', () => {
  const calls = [];
  const fakeExec = (bin, args, opts) => calls.push({bin, args, opts});
  notifyDesktop('-u critical', 'body text', 'linux', fakeExec);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, 'notify-send');
  assert.deepEqual(calls[0].args, ['--app-name=agy-remote-wecom', '--', '-u critical', 'body text']);

  notifyDesktop('Done', 'ok', 'darwin', fakeExec);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].bin, 'osascript');
  assert.equal(calls[1].args[2], '--');
});

test('isSystemdNoBus detects missing bus/systemctl errors without false positives', () => {
  assert.equal(isSystemdNoBus({code: 'ENOENT'}, ''), true);
  assert.equal(isSystemdNoBus({}, 'Failed to connect to bus: No medium found'), true);
  assert.equal(isSystemdNoBus({}, 'Failed to connect to user scope bus'), true);
  assert.equal(isSystemdNoBus({}, 'Unit agy-remote-wecom.service is masked.'), false);
});
