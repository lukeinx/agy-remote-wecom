// 管理 ~/.local/bin/agy-remote 轻量启动器：解决 nvm 懒加载等场景下 npm 全局 bin 不在 PATH 导致的 command not found。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MANAGED_MARKER = '# managed-by: agy-remote-wecom';

const GLOBAL_ROOT_RE = /(?:^|\/)(?:lib\/node_modules|\.nvm\/versions\/node\/[^/]+\/lib\/node_modules|\.fnm\/node-versions\/[^/]+\/installation\/lib\/node_modules|\.volta\/tools\/image\/packages|\.asdf\/installs\/nodejs\/[^/]+\/lib\/node_modules|\.local\/share\/pnpm\/global\/[^/]+\/node_modules|\.bun\/install\/global\/node_modules)\/agy-remote-wecom$/;

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function isGlobalPackageInstall({
  env = process.env,
  packageRoot = '',
} = {}) {
  const flag = String(env?.npm_config_global || '').trim().toLowerCase();
  if (flag === 'true' || flag === '1') return true;
  if (flag === 'false' || flag === '0') return false;
  if (!packageRoot) return false;
  const normalized = path.resolve(packageRoot).replace(/\\/g, '/');
  return GLOBAL_ROOT_RE.test(normalized);
}

export function renderLocalBinWrapper({nodeBin, cliEntry}) {
  const quotedNode = shellQuote(nodeBin);
  const quotedCli = shellQuote(cliEntry);
  return [
    '#!/bin/sh',
    MANAGED_MARKER,
    `NODE_BIN=${quotedNode}`,
    `CLI_ENTRY=${quotedCli}`,
    'if [ ! -f "$CLI_ENTRY" ]; then',
    '  echo "agy-remote-wecom 未安装或路径已变更，请重新运行 npm install -g agy-remote-wecom，或删除 $0" >&2',
    '  exit 127',
    'fi',
    'if [ -x "$NODE_BIN" ]; then',
    '  NODE_DIR=$(dirname "$NODE_BIN")',
    '  case ":$PATH:" in',
    '    *:"$NODE_DIR":*) ;;',
    '    *) PATH="$NODE_DIR:$PATH"; export PATH ;;',
    '  esac',
    '  exec "$NODE_BIN" "$CLI_ENTRY" "$@"',
    'fi',
    'exec node "$CLI_ENTRY" "$@"',
    '',
  ].join('\n');
}

function isManagedWrapperFile(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return content.includes(MANAGED_MARKER);
  } catch {
    return false;
  }
}

export function ensureLocalBinWrapper({
  homeDir = os.homedir(),
  nodeBin = process.execPath,
  cliEntry,
  platform = process.platform,
  binName = 'agy-remote',
} = {}) {
  if (platform === 'win32') return {status: 'skipped', reason: 'unsupported-platform'};
  if (!cliEntry) return {status: 'skipped', reason: 'missing-cli-entry'};

  const localBinDir = path.join(homeDir, '.local', 'bin');
  try {
    if (!fs.statSync(localBinDir).isDirectory()) {
      return {status: 'skipped', reason: 'missing-local-bin'};
    }
  } catch {
    return {status: 'skipped', reason: 'missing-local-bin'};
  }

  const targetPath = path.join(localBinDir, binName);
  let existed = false;
  try {
    const stat = fs.lstatSync(targetPath);
    existed = true;
    if (stat.isSymbolicLink()) {
      return {status: 'skipped', reason: 'existing-symlink', targetPath};
    }
    if (!stat.isFile() || !isManagedWrapperFile(targetPath)) {
      return {status: 'skipped', reason: 'unmanaged-exists', targetPath};
    }
  } catch (e) {
    if (e?.code !== 'ENOENT') {
      return {status: 'skipped', reason: 'stat-failed', targetPath};
    }
  }

  const content = renderLocalBinWrapper({nodeBin, cliEntry});
  fs.writeFileSync(targetPath, content, {mode: 0o755});
  fs.chmodSync(targetPath, 0o755);
  return {status: existed ? 'updated' : 'created', targetPath};
}

export function cleanupLocalBinEntry({
  homeDir = os.homedir(),
  cliEntry,
  binName = 'agy-remote',
} = {}) {
  const targetPath = path.join(homeDir, '.local', 'bin', binName);
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      if (!cliEntry) return {removed: false, reason: 'unmanaged-symlink', targetPath};
      const resolved = path.resolve(path.dirname(targetPath), fs.readlinkSync(targetPath));
      if (resolved === path.resolve(cliEntry)) {
        fs.unlinkSync(targetPath);
        return {removed: true, reason: 'owned-symlink', targetPath};
      }
      return {removed: false, reason: 'foreign-symlink', targetPath};
    }
    if (stat.isFile() && isManagedWrapperFile(targetPath)) {
      fs.unlinkSync(targetPath);
      return {removed: true, reason: 'managed-wrapper', targetPath};
    }
    return {removed: false, reason: 'unmanaged-file', targetPath};
  } catch (e) {
    if (e?.code === 'ENOENT') return {removed: false, reason: 'not-found', targetPath};
    return {removed: false, reason: 'error', targetPath};
  }
}
