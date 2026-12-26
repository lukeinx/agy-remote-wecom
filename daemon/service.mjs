import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {RUN_DIR, loadConfig, ensureToken, validateCredentials, VERSION} from './config.mjs';
const exec = promisify(execFile);
export const LABEL = 'dev.agy-remote-wecom.daemon';
/** systemd 用户级 unit 名（Linux）。 */
export const SYSTEMD_UNIT = 'agy-remote-wecom.service';
const domain = () => `gui/${process.getuid()}`;
/** macOS launchd 的登录自启文件。 */
export const LAUNCHD_FILE = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
/** Linux systemd 的用户 unit 目录（遵循 XDG_CONFIG_HOME）。 */
export const SYSTEMD_FILE = path.join(
  process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
  'systemd', 'user', SYSTEMD_UNIT,
);
/** 当前平台实际使用的服务定义文件。 */
export const SERVICE_FILE = process.platform === 'linux' ? SYSTEMD_FILE : LAUNCHD_FILE;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const xml = s => String(s).replace(/[<>&"']/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&apos;'}[c]));

/** 平台对应的服务管理器；不支持的平台返回 null。 */
export function serviceBackend(platform = process.platform) {
  if (platform === 'darwin') return 'launchd';
  if (platform === 'linux') return 'systemd';
  return null;
}

export function namingEnvVars(cfg = null, env = process.env) {
  const out = {};
  let resolvedCfg = cfg;
  if (!resolvedCfg) {
    try { resolvedCfg = loadConfig(); } catch { resolvedCfg = {}; }
  }
  const names = new Set(['DEEPSEEK_API_KEY']);
  const rawKey = String(resolvedCfg?.tabTitle?.apiKey || '').trim();
  if (rawKey.startsWith('$') && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawKey.slice(1))) {
    names.add(rawKey.slice(1));
  }
  for (const name of names) {
    const val = String(env?.[name] || '').trim();
    if (val) out[name] = val;
  }
  return out;
}

export function plist({node = process.execPath, packageRoot = root, runDir = RUN_DIR, envPath = process.env.PATH || '', extraEnv = namingEnvVars()} = {}) {
  const envEntries = {PATH: envPath, AGY_REMOTE_HOME: runDir, ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {})};
  const envXml = Object.entries(envEntries)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(path.join(packageRoot, 'daemon', 'daemon.mjs'))}</string></array>
<key>EnvironmentVariables</key><dict>${envXml}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
<key>StandardOutPath</key><string>${xml(path.join(runDir, 'service.log'))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(runDir, 'service.log'))}</string>
</dict></plist>\n`;
}

// systemd 的 quoting：值里 % 是 specifier，必须写成 %%；引号、反斜杠与换行符需要转义。
// ExecStart= 参数内还会展开 $VAR/${VAR}（Environment= 不会），需额外将 $ 转义为 $$。
const unitEscape = s => String(s)
  .replace(/\\/g, '\\\\')
  .replace(/"/g, '\\"')
  .replace(/\r/g, '\\r')
  .replace(/\n/g, '\\n')
  .replace(/%/g, '%%');
const unitQuote = s => `"${unitEscape(s)}"`;
const unitExecQuote = s => `"${unitEscape(s).replace(/\$/g, '$$$')}"`;
const unitEnv = (key, value) => `Environment=${unitQuote(`${key}=${value}`)}`;
const unitPath = s => String(s).replace(/[\r\n]/g, '').replace(/%/g, '%%');

/**
 * 生成 systemd 用户 unit（Linux）。
 * 与 launchd plist 对齐：登录后自启、崩溃自动拉起（Restart=always）、日志写同一文件。
 */
export function unitFile({node = process.execPath, packageRoot = root, runDir = RUN_DIR, envPath = process.env.PATH || '', extraEnv = namingEnvVars()} = {}) {
  const daemon = path.join(packageRoot, 'daemon', 'daemon.mjs');
  const envEntries = {PATH: envPath, AGY_REMOTE_HOME: runDir, ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {})};
  const envLines = Object.entries(envEntries)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => unitEnv(k, v))
    .join('\n');
  const logFile = unitPath(path.join(runDir, 'service.log'));
  return `[Unit]
Description=Agy Remote WeCom bridge
Documentation=https://github.com/lukeinx/agy-remote-wecom
After=network-online.target
# 与 launchd 的 KeepAlive 对齐：连续崩溃不进入 start-limit 冷却，由 RestartSec 控制节奏。
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=${unitExecQuote(node)} ${unitExecQuote(daemon)}
${envLines}
Restart=always
RestartSec=10
StandardOutput=append:${logFile}
StandardError=append:${logFile}

[Install]
WantedBy=default.target
`;
}

export async function scheduleUpgrade(cancel = false) {
  const cfg = loadConfig();
  const token = fs.readFileSync(path.join(RUN_DIR, '.token'), 'utf8').trim();
  const res = await fetch(`http://127.0.0.1:${cfg.localPort}/upgrade${cancel ? '?cancel' : ''}`, {
    method: 'POST', headers: {'x-agy-token': token}, signal: AbortSignal.timeout(3000)});
  if (!res.ok) throw new Error('当前服务不支持空闲切换，请在空闲时先重启一次。');
  return (await res.json()).reply;
}

export async function health() {
  const cfg = loadConfig();
  let token;
  try {token = fs.readFileSync(path.join(RUN_DIR, '.token'), 'utf8').trim();} catch {return null;}
  try {
    const response = await fetch(`http://127.0.0.1:${cfg.localPort}/health`, {
      headers: {'x-agy-token': token}, signal: AbortSignal.timeout(1500)});
    if (!response.ok) return null;
    const value = await response.json();
    return value.service === 'agy-remote-wecom' ? value : null;
  } catch {return null;}
}

function requireBackend(platform = process.platform) {
  const backend = serviceBackend(platform);
  if (!backend) {
    throw new Error(`自动服务管理暂不支持 ${platform}；请用 \`agy-remote run\` 前台运行（可配合 tmux/screen 常驻）。`);
  }
  return backend;
}

/** 判断 systemctl 错误是否属于「无 systemd 用户总线 / systemctl 不可用」。 */
export function isSystemdNoBus(err, raw = String(err?.stderr || err?.stdout || err?.message || '').trim()) {
  return err?.code === 'ENOENT'
    || /Failed to connect to (the )?(user )?(scope )?bus|No such file or directory.*systemctl|systemctl: command not found/i.test(raw);
}

/** 调用 `systemctl --user`；失败时把「没有用户会话总线」翻译成可操作提示。 */
async function systemctl(args, {timeout = 15_000, allowFail = false} = {}) {
  try {
    const {stdout} = await exec('systemctl', ['--user', ...args], {timeout});
    return String(stdout || '');
  } catch (e) {
    const raw = String(e?.stderr || e?.stdout || e?.message || '').trim();
    if (allowFail) return '';
    if (isSystemdNoBus(e, raw)) {
      throw new Error(
        `无法连接 systemd 用户实例（${raw.split('\n')[0] || 'systemctl 不可用'}）。\n`
        + '   容器或没有 systemd 用户会话的环境不支持自动后台服务：请改用 `agy-remote run` 前台常驻，'
        + '或在 `loginctl enable-linger $USER` 之后重试。',
      );
    }
    throw new Error(`systemctl --user ${args.join(' ')} 失败：${raw}`);
  }
}

async function assertIdle() {
  const h = await health();
  if (h?.targets?.some(t => t.busy)) throw new Error('仍有任务运行，请等任务结束或先中断，再维护后台服务。');
}

export async function stopService({force = false} = {}) {
  const backend = requireBackend();
  if (!force) await assertIdle();
  if (backend === 'systemd') {
    let disableErr = null;
    try {
      await systemctl(['disable', '--now', SYSTEMD_UNIT]);
    } catch (e) {
      disableErr = e;
    }
    // 如果是别的原因（权限/依赖）导致没停下来，必须明确报错，而不是假装已停止。
    const active = (await systemctl(['is-active', SYSTEMD_UNIT], {allowFail: true})).trim();
    if (active === 'active' || active === 'activating' || active === 'reloading') {
      throw new Error(`无法停止后台服务（systemctl 报告 ${active}），请检查 \`systemctl --user status ${SYSTEMD_UNIT}\``);
    }
    if (disableErr && (await health())) throw disableErr;
    return;
  }
  try {await exec('launchctl', ['bootout', `${domain()}/${LABEL}`], {timeout: 15000});}
  catch (e) {
    // Already absent is fine; an installed service that cannot stop must be reported.
    try {await exec('launchctl', ['print', `${domain()}/${LABEL}`], {timeout: 3000});}
    catch {return;}
    throw new Error('无法停止后台服务，请检查 launchctl 状态');
  }
}

export async function startService() {
  const backend = requireBackend();
  const cfg = loadConfig(); validateCredentials(cfg); ensureToken();
  const h = await health();
  if (h?.version === VERSION) return h;
  await assertIdle();
  await stopService({force: true});
  fs.mkdirSync(path.dirname(SERVICE_FILE), {recursive: true});
  if (backend === 'systemd') {
    fs.writeFileSync(SERVICE_FILE, unitFile(), {mode: 0o600});
    fs.chmodSync(SERVICE_FILE, 0o600);
    await systemctl(['daemon-reload']);
    await systemctl(['enable', '--now', SYSTEMD_UNIT]);
  } else {
    fs.writeFileSync(SERVICE_FILE, plist(), {mode: 0o600});
    fs.chmodSync(SERVICE_FILE, 0o600);
    await exec('plutil', ['-lint', SERVICE_FILE], {timeout: 3000});
    await exec('launchctl', ['bootstrap', domain(), SERVICE_FILE], {timeout: 15000});
  }
  for (let i = 0; i < 20; i++) {
    const ready = await health(); if (ready) return ready;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`服务未就绪，请检查 ${path.join(RUN_DIR, 'service.log')}（端口可能被占用）`);
}

export async function restartService({force = false} = {}) {await stopService({force}); return startService();}

export async function uninstallService() {
  await stopService();
  fs.rmSync(SERVICE_FILE, {force: true});
  if (requireBackend() === 'systemd') await systemctl(['daemon-reload'], {allowFail: true});
  return '后台服务与登录自启动已移除；配置和凭证保留在本机。';
}
