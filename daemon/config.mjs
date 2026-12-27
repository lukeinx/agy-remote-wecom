import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_RUN_DIR = path.join(os.homedir(), '.config', 'agy-remote-wecom');
export const RUN_DIR = process.env.AGY_REMOTE_HOME?.trim() || DEFAULT_RUN_DIR;

/**
 * 解析 agy 数据目录默认值：只有当 AGY_REMOTE_HOME 指向非默认隔离目录（如测试/多实例）时
 * 才把数据隔离到 `<runDir>/agy-data`；LaunchAgent/systemd 传入默认运行目录时仍用 `~/.gemini/antigravity-cli`。
 */
export function defaultAgyDataDir({env = process.env, home = os.homedir(), runDir} = {}) {
  const defaultRunDir = path.join(home, '.config', 'agy-remote-wecom');
  const rawEnvHome = typeof env?.AGY_REMOTE_HOME === 'string' ? env.AGY_REMOTE_HOME.trim() : '';
  const effectiveRunDir = runDir || rawEnvHome || defaultRunDir;
  const isIsolatedRunDir = Boolean(rawEnvHome)
    && path.resolve(rawEnvHome) !== path.resolve(defaultRunDir);
  return isIsolatedRunDir
    ? path.join(effectiveRunDir, 'agy-data')
    : path.join(home, '.gemini', 'antigravity-cli');
}
export const CONFIG_FILE = path.join(RUN_DIR, 'config.json');
export const WELCOME_FILE = 'welcome.json'; // 已发送主动欢迎的标记
export const RESTART_FILE = 'restart.json'; // 待通知的重启标记：优雅退出前写入，下次连上后消费一次
export const RESTART_NOTICE_TTL_MS = 10 * 60 * 1000; // 停止后长期未启动则不再通知
export const BIND_FILE = 'bind.json'; // 待绑定的一次性绑定码
export const BIND_TTL_MS = 10 * 60 * 1000;
export const BIND_MAX_FAILURES = 5;

// 版本唯一来源为 package.json，避免升级后 startService 误判已是新版而跳过重启。
const PACKAGE_JSON = new URL('../package.json', import.meta.url);
export const VERSION = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')).version;

/** 每次现读磁盘：已运行的进程借此发现升级后尚未生效的新版本。 */
export function diskVersion() {
  try { return JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')).version || VERSION; } catch { return VERSION; }
}

export const DEFAULT_TAB_TITLE = {
  enabled: true,
  apiUrl: 'https://api.deepseek.com/chat/completions',
  apiKey: '',
  model: 'deepseek-v4.1-flash',
  thinking: 'off', // 'off' | 'low'
};

export const VALID_TERMINALS = ['auto', 'cmux', 'ghostty', 'iterm', 'wezterm', 'kitty', 'tmux', 'terminal', 'none'];

export const DEFAULTS = {
  botId: '',
  secret: '',
  ownerUserId: '',
  terminal: 'auto',
  defaultDir: '~',
  defaultMode: 'default',
  remoteConfirm: 'ask-then-allow',
  remoteConfirmTimeoutMs: 600000,
  aliases: {home: '~'},
  tabTitle: {...DEFAULT_TAB_TITLE},
  localPort: 18779,
  tmuxSession: 'agy',
  kittySocket: '',
  agyBin: 'agy',
  acpProcessPerSession: true,
  inboxDir: path.join(RUN_DIR, 'inbox'),
  agyDataDir: defaultAgyDataDir(),
  idleCloseMs: 6 * 3600 * 1000,
  stallNotifyMs: 15 * 60 * 1000,
  nameWaitMs: 5000,
  // 兼容旧字段
  tabTitleEnabled: true,
  namingModel: 'deepseek-v4.1-flash',
};

/** 去除 JSONC 中的单行（//）与块级（/* ... *\/）注释，严格跳过字符串字面量内部（如 https://）。 */
export function stripJsonComments(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  let out = '';
  let inString = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += next;
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i += 1;
      if (i < src.length) out += src[i];
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n' || src[i] === '\r') out += src[i];
        i += 1;
      }
      if (i < src.length) i += 1; // skip '/'
      continue;
    }
    out += ch;
  }
  return out;
}

/** 去除对象/数组末尾允许的尾随逗号（仅处理字符串外部）。 */
export function stripTrailingCommas(text) {
  const src = String(text ?? '');
  let out = '';
  let inString = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += src[i + 1];
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < src.length && /\s/.test(src[j])) j += 1;
      if (src[j] === '}' || src[j] === ']') continue;
    }
    out += ch;
  }
  return out;
}

/** 判断文本中在字符串外部是否包含 JSONC 注释（避免把 "https://" 误判为注释）。 */
export function hasJsonComments(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  let inString = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (inString) {
      if (ch === '\\' && i + 1 < src.length) i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '/' && (next === '/' || next === '*')) return true;
  }
  return false;
}

/** 解析 JSON / JSONC（支持 //、/* *\/ 注释与尾随逗号）。 */
export function parseJsonc(text) {
  return JSON.parse(stripTrailingCommas(stripJsonComments(text)));
}

function indentMultilineJson(value, baseIndent) {
  const raw = JSON.stringify(value, null, 2);
  return raw.split('\n').map((line, idx) => (idx === 0 ? line : `${baseIndent}${line}`)).join('\n');
}

function formatObjectEntries(entries, indent = '  ') {
  const prepared = entries.map((entry, i) => {
    const comma = i < entries.length - 1 ? ',' : '';
    if (entry.rawLines) return {entry, comma, rawLines: entry.rawLines};
    const base = `${indent}${JSON.stringify(entry.key)}: ${indentMultilineJson(entry.value, indent)}${comma}`;
    const singleLine = !base.includes('\n');
    return {entry, comma, base, singleLine};
  });

  // 同一分段内的单行行尾注释按列对齐（忽略超长行，避免把整段注释推太远）
  const alignCols = new Array(prepared.length).fill(0);
  let start = 0;
  while (start < prepared.length) {
    let end = start + 1;
    while (end < prepared.length && !prepared[end].entry.beforeBlank) end += 1;
    let col = 0;
    for (let i = start; i < end; i += 1) {
      const p = prepared[i];
      if (p.singleLine && p.entry.inlineComment && p.base.length <= 44) {
        col = Math.max(col, p.base.length);
      }
    }
    for (let i = start; i < end; i += 1) alignCols[i] = col;
    start = end;
  }

  const lines = [];
  for (let i = 0; i < prepared.length; i += 1) {
    const p = prepared[i];
    if (p.entry.beforeBlank && lines.length) lines.push('');
    for (const c of p.entry.comments || []) lines.push(`${indent}// ${c}`);
    if (p.rawLines) {
      for (let j = 0; j < p.rawLines.length; j += 1) {
        const suffix = j === p.rawLines.length - 1 ? p.comma : '';
        lines.push(`${indent}${p.rawLines[j]}${suffix}`);
      }
    } else if (p.singleLine && p.entry.inlineComment) {
      const pad = alignCols[i] > p.base.length ? ' '.repeat(alignCols[i] - p.base.length + 2) : '  ';
      lines.push(`${p.base}${pad}// ${p.entry.inlineComment}`);
    } else {
      lines.push(p.base);
    }
  }
  return lines;
}

/**
 * 将配置对象渲染为紧凑易读的 JSONC 配置文件（方案 B：行尾短注释 + 按需落盘非默认高级项）。
 * 传入 `{includeDefaults: true}` 可输出含全部可选字段的完整参考模板（用于 config.example.json）。
 */
export function formatConfigJsonc(raw = {}, {includeDefaults = false} = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const aliases = src.aliases ?? src.dirAliases ?? DEFAULTS.aliases;
  const rawTab = src.tabTitle && typeof src.tabTitle === 'object' && !Array.isArray(src.tabTitle) ? src.tabTitle : null;
  const tabEnabled = typeof rawTab?.enabled === 'boolean'
    ? rawTab.enabled
    : typeof src.tabTitleEnabled === 'boolean'
      ? src.tabTitleEnabled
      : DEFAULT_TAB_TITLE.enabled;
  const tabApiUrl = rawTab?.apiUrl ?? DEFAULT_TAB_TITLE.apiUrl;
  const tabApiKey = rawTab && Object.hasOwn(rawTab, 'apiKey') ? rawTab.apiKey : '$DEEPSEEK_API_KEY';
  const tabModel = rawTab?.model ?? src.namingModel ?? DEFAULT_TAB_TITLE.model;
  const tabThinking = rawTab?.thinking === 'low' ? 'low' : 'off';

  const tabKnownKeys = new Set(['enabled', 'apiUrl', 'apiKey', 'model', 'thinking']);
  const tabEntries = [
    {key: 'enabled', value: tabEnabled},
    {key: 'apiUrl', value: tabApiUrl},
    {key: 'apiKey', value: tabApiKey, inlineComment: '支持 "$环境变量名"，留空回退本地提取'},
    {key: 'model', value: tabModel},
    {key: 'thinking', value: tabThinking, inlineComment: 'off | low'},
  ];
  if (rawTab) {
    for (const [k, v] of Object.entries(rawTab)) {
      if (!tabKnownKeys.has(k) && v !== undefined) tabEntries.push({key: k, value: v});
    }
  }

  const remoteConfirmTimeoutMs = src.remoteConfirmTimeoutMs ?? DEFAULTS.remoteConfirmTimeoutMs;
  const localPort = src.localPort ?? DEFAULTS.localPort;
  const agyBin = (typeof src.agyBin === 'string' && src.agyBin.trim()) ? src.agyBin.trim() : DEFAULTS.agyBin;
  const acpProcessPerSession = typeof src.acpProcessPerSession === 'boolean'
    ? src.acpProcessPerSession
    : DEFAULTS.acpProcessPerSession;
  const tmuxSession = src.tmuxSession ?? DEFAULTS.tmuxSession;
  const kittySocket = src.kittySocket ?? DEFAULTS.kittySocket;
  const nameWaitMs = src.nameWaitMs ?? DEFAULTS.nameWaitMs;
  const idleCloseMs = src.idleCloseMs ?? DEFAULTS.idleCloseMs;
  const stallNotifyMs = src.stallNotifyMs ?? DEFAULTS.stallNotifyMs;

  const entries = [
    // 1. 企微机器人与主人绑定
    {
      key: 'botId',
      value: src.botId ?? DEFAULTS.botId,
      comments: ['企微机器人（工作台 → 智能机器人 → API 模式 → 长连接）'],
    },
    {
      key: 'secret',
      value: src.secret ?? DEFAULTS.secret,
    },
    {
      key: 'ownerUserId',
      value: src.ownerUserId ?? DEFAULTS.ownerUserId,
      inlineComment: '留空则通过 agy-remote bind 绑定',
    },

    // 2. 会话与权限
    {
      beforeBlank: true,
      key: 'terminal',
      value: src.terminal ?? DEFAULTS.terminal,
      inlineComment: 'auto | cmux | ghostty | iterm | wezterm | kitty | tmux | terminal | none',
    },
    {
      key: 'defaultDir',
      value: src.defaultDir ?? DEFAULTS.defaultDir,
    },
    {
      key: 'defaultMode',
      value: src.defaultMode ?? DEFAULTS.defaultMode,
      inlineComment: 'default | accept-edits | auto | plan',
    },
    {
      key: 'remoteConfirm',
      value: src.remoteConfirm ?? DEFAULTS.remoteConfirm,
      inlineComment: 'ask-then-allow | ask | allow',
    },
  ];

  if (includeDefaults || remoteConfirmTimeoutMs !== DEFAULTS.remoteConfirmTimeoutMs) {
    entries.push({
      key: 'remoteConfirmTimeoutMs',
      value: remoteConfirmTimeoutMs,
      inlineComment: '确认卡片超时（毫秒，默认 10 分钟）',
    });
  }

  // 3. 目录别名
  entries.push({
    beforeBlank: true,
    key: 'aliases',
    value: aliases,
  });

  // 4. 会话自动命名（常用配置，默认展示方便直接修改模型与接口）
  entries.push({
    beforeBlank: true,
    rawLines: [
      '"tabTitle": {',
      ...formatObjectEntries(tabEntries, '  '),
      '}',
    ],
    comments: ['会话自动命名'],
  });

  // 5. 高级设置（仅在完整模板或偏离默认值时落盘）
  const advancedEntries = [];
  if (includeDefaults || localPort !== DEFAULTS.localPort) {
    advancedEntries.push({key: 'localPort', value: localPort, inlineComment: '本机端口（需重启）'});
  }
  if (includeDefaults || agyBin !== DEFAULTS.agyBin) {
    advancedEntries.push({key: 'agyBin', value: agyBin});
  }
  if (includeDefaults || acpProcessPerSession !== DEFAULTS.acpProcessPerSession) {
    advancedEntries.push({key: 'acpProcessPerSession', value: acpProcessPerSession, inlineComment: '后台会话独立进程（需重启）'});
  }
  if (includeDefaults || tmuxSession !== DEFAULTS.tmuxSession) {
    advancedEntries.push({key: 'tmuxSession', value: tmuxSession});
  }
  if (includeDefaults || Boolean(kittySocket)) {
    advancedEntries.push({key: 'kittySocket', value: kittySocket, inlineComment: '如 "unix:/tmp/mykitty"'});
  }
  if (includeDefaults || nameWaitMs !== DEFAULTS.nameWaitMs) {
    advancedEntries.push({key: 'nameWaitMs', value: nameWaitMs});
  }
  if (includeDefaults || idleCloseMs !== DEFAULTS.idleCloseMs) {
    advancedEntries.push({key: 'idleCloseMs', value: idleCloseMs, inlineComment: '后台会话空闲关闭（毫秒，默认 6 小时）'});
  }
  if (includeDefaults || stallNotifyMs !== DEFAULTS.stallNotifyMs) {
    advancedEntries.push({key: 'stallNotifyMs', value: stallNotifyMs, inlineComment: '后台任务无进展提醒（毫秒，默认 15 分钟，0 关闭）'});
  }
  if (typeof src.agyDataDir === 'string' && src.agyDataDir.trim() && src.agyDataDir !== DEFAULTS.agyDataDir) {
    advancedEntries.push({key: 'agyDataDir', value: src.agyDataDir});
  }
  if (typeof src.inboxDir === 'string' && src.inboxDir.trim() && src.inboxDir !== DEFAULTS.inboxDir) {
    advancedEntries.push({key: 'inboxDir', value: src.inboxDir});
  }
  if (typeof src.wsUrl === 'string' && src.wsUrl.trim()) {
    advancedEntries.push({key: 'wsUrl', value: src.wsUrl, inlineComment: '仅调试，需重启'});
  }
  if (advancedEntries.length) {
    advancedEntries[0].beforeBlank = true;
    if (includeDefaults) advancedEntries[0].comments = ['高级设置（按需配置，平时可省略）'];
    entries.push(...advancedEntries);
  }

  const knownKeys = new Set([
    'botId', 'secret', 'ownerUserId',
    'terminal', 'defaultDir', 'defaultMode',
    'remoteConfirm', 'remoteConfirmTimeoutMs',
    'aliases', 'dirAliases',
    'tabTitle', 'tabTitleEnabled', 'namingModel',
    'localPort', 'agyBin', 'acpProcessPerSession', 'tmuxSession', 'kittySocket', 'nameWaitMs', 'idleCloseMs', 'stallNotifyMs',
    'agyDataDir', 'inboxDir', 'wsUrl',
  ]);
  let addedCustomHeader = false;
  for (const [k, v] of Object.entries(src)) {
    if (knownKeys.has(k) || v === undefined) continue;
    entries.push({
      beforeBlank: !addedCustomHeader,
      key: k,
      value: v,
    });
    addedCustomHeader = true;
  }

  return [
    '// Agy Remote WeCom 配置（支持 // 注释；保存即热生效，修改 botId / secret / localPort 需执行 agy-remote restart）',
    '{',
    ...formatObjectEntries(entries, '  '),
    '}',
    '',
  ].join('\n');
}

function writeConfigAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  const tmp = file + '.' + crypto.randomUUID();
  try {
    fs.writeFileSync(tmp, content, {mode: 0o600, flag: 'wx'});
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, {force: true});
  }
}

export function loadConfig() {
  let user = {};
  try {
    user = parseJsonc(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`遥控配置无效，请检查 config.json（${e.message}）`);
  }
  if (!user || typeof user !== 'object' || Array.isArray(user)) {
    throw new Error('遥控配置无效：config.json 根节点必须是 JSON 对象');
  }
  const rawAliases = user.aliases ?? user.dirAliases ?? DEFAULTS.aliases;
  const rawTabTitle = user.tabTitle && typeof user.tabTitle === 'object' ? user.tabTitle : {};
  const enabled = typeof rawTabTitle.enabled === 'boolean'
    ? rawTabTitle.enabled
    : typeof user.tabTitleEnabled === 'boolean'
      ? user.tabTitleEnabled
      : DEFAULTS.tabTitle.enabled;
  const model = rawTabTitle.model || user.namingModel || DEFAULTS.tabTitle.model;
  const tabTitle = {
    ...DEFAULT_TAB_TITLE,
    ...rawTabTitle,
    enabled,
    model,
    thinking: rawTabTitle.thinking === 'low' ? 'low' : 'off',
  };

  const cfg = {
    ...DEFAULTS,
    ...user,
    agyBin: (typeof user.agyBin === 'string' && user.agyBin.trim()) ? user.agyBin.trim() : DEFAULTS.agyBin,
    acpProcessPerSession: typeof user.acpProcessPerSession === 'boolean' ? user.acpProcessPerSession : DEFAULTS.acpProcessPerSession,
    agyDataDir: (typeof user.agyDataDir === 'string' && user.agyDataDir.trim()) ? user.agyDataDir.trim() : DEFAULTS.agyDataDir,
    aliases: rawAliases,
    dirAliases: rawAliases,
    tabTitle,
    tabTitleEnabled: tabTitle.enabled,
    namingModel: tabTitle.model,
  };

  if (cfg.wsUrl) {
    const endpoint = new URL(cfg.wsUrl);
    if (
      endpoint.protocol !== 'wss:' &&
      !(endpoint.protocol === 'ws:' && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname))
    ) {
      throw new Error('wsUrl 必须使用 wss（本机测试服务除外）');
    }
  }
  if (process.env.AGY_REMOTE_PORT) cfg.localPort = Number(process.env.AGY_REMOTE_PORT);
  if (!Number.isInteger(cfg.localPort) || cfg.localPort < 1024 || cfg.localPort > 65535) {
    throw new Error('localPort 无效（需为 1024–65535 整数）');
  }
  if (!VALID_TERMINALS.includes(String(cfg.terminal || 'auto').toLowerCase())) {
    throw new Error(`terminal 无效（可选：${VALID_TERMINALS.join(' / ')}）`);
  }
  if (!cfg.aliases || typeof cfg.aliases !== 'object' || Array.isArray(cfg.aliases) || Object.values(cfg.aliases).some((v) => typeof v !== 'string')) {
    throw new Error('aliases 无效');
  }
  if (!['default', 'accept-edits', 'auto', 'plan'].includes(cfg.defaultMode)) {
    throw new Error('defaultMode 只能是 default、accept-edits、auto 或 plan');
  }
  if (!['ask-then-allow', 'ask', 'allow'].includes(cfg.remoteConfirm)) {
    throw new Error('remoteConfirm 只能是 ask-then-allow、ask 或 allow');
  }
  if (!Number.isFinite(cfg.remoteConfirmTimeoutMs) || cfg.remoteConfirmTimeoutMs < 1000 || cfg.remoteConfirmTimeoutMs > 86400000) {
    throw new Error('remoteConfirmTimeoutMs 需在 1000–86400000 毫秒之间');
  }
  if (!Number.isFinite(cfg.stallNotifyMs) || (cfg.stallNotifyMs !== 0 && (cfg.stallNotifyMs < 1000 || cfg.stallNotifyMs > 86400000))) {
    throw new Error('stallNotifyMs 需为 0 或 1000–86400000 毫秒');
  }
  return cfg;
}

const validField = (v) => typeof v === 'string' && v.trim() && !/[\r\n\0]/.test(v);

export function validateCredentials(cfg) {
  if (![cfg.botId, cfg.secret].every(validField)) throw new Error('需要 botId、secret；请运行 agy-remote setup 或编辑 config.json');
  if (cfg.ownerUserId && !validField(cfg.ownerUserId)) throw new Error('ownerUserId 无效；请检查 config.json');
}

/** 生成 6 位绑定码并写入运行目录（600），返回明文供电脑端展示。 */
export function createBindCode(dir = RUN_DIR, now = Date.now()) {
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const file = path.join(dir, BIND_FILE);
  const tmp = file + '.' + crypto.randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify({code, expiresAt: now + BIND_TTL_MS, failures: 0}), {mode: 0o600, flag: 'wx'});
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, {force: true});
  }
  return code;
}

/** 原子更新 config.json（保留用户已有字段并维持分段注释排版）。 */
export function updateConfigFile(patch) {
  let current = {};
  try {
    current = parseJsonc(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const merged = {...current, ...patch};
  if (merged.aliases && 'dirAliases' in merged) delete merged.dirAliases;
  writeConfigAtomic(CONFIG_FILE, formatConfigJsonc(merged));
  return merged;
}

export function saveConfig(cfg) {
  validateCredentials(cfg);
  const clean = {...cfg};
  if (clean.aliases && 'dirAliases' in clean) delete clean.dirAliases;
  writeConfigAtomic(CONFIG_FILE, formatConfigJsonc(clean));
  ensureToken();
}

/** 只改磁盘上的 ownerUserId，避免把环境变量覆盖或默认值写回配置。 */
export function saveOwner(userid) {
  let user = {};
  try { user = parseJsonc(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  saveConfig({...user, ownerUserId: userid});
}

/** 首次安装时若 config.json 不存在，预生成带分段与中文注释的默认配置表（0600），方便用户直接打开编辑。 */
export function ensureDefaultConfigFile(file = CONFIG_FILE) {
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  try {
    fs.writeFileSync(file, formatConfigJsonc(), {mode: 0o600, flag: 'wx'});
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  return file;
}

/**
 * 打开编辑器前的准备：
 * - 不存在则生成带分段与注释的模板；
 * - 已存在但为旧版无注释纯 JSON 时，自动无损升级为分段+注释格式；
 * - 已带注释或语法有误时保持原样不动（方便用户直接修改或排错）。
 */
export function ensureConfigFileForEdit(file = CONFIG_FILE) {
  if (!fs.existsSync(file)) {
    ensureDefaultConfigFile(file);
    return {file, created: true, migrated: false};
  }
  const raw = fs.readFileSync(file, 'utf8');
  if (hasJsonComments(raw)) {
    return {file, created: false, migrated: false};
  }
  try {
    const parsed = parseJsonc(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      writeConfigAtomic(file, formatConfigJsonc(parsed));
      return {file, created: false, migrated: true};
    }
  } catch (e) {
    return {file, created: false, migrated: false, parseError: e.message};
  }
  return {file, created: false, migrated: false};
}

export function ensureToken() {
  fs.mkdirSync(RUN_DIR, {recursive: true, mode: 0o700});
  const file = path.join(RUN_DIR, '.token');
  try { fs.writeFileSync(file, crypto.randomBytes(32).toString('base64url'), {flag: 'wx', mode: 0o600}); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
  return fs.readFileSync(file, 'utf8').trim();
}

/** 读取电脑端 agy 自身的 settings.json（如 toolPermission: "always-proceed" 与 permissions.allow）。 */
export function readAgySettings(agyDataDir = DEFAULTS.agyDataDir) {
  if (!agyDataDir) return {};
  try {
    return JSON.parse(fs.readFileSync(path.join(agyDataDir, 'settings.json'), 'utf8'));
  } catch {
    return {};
  }
}

/** 判断电脑端 agy 的 settings.json 是否已将该工具调用设为自动放行（免确认）。 */
export function isToolAutoAllowedByAgy(agyDataDir = DEFAULTS.agyDataDir, toolCall = {}) {
  const settings = readAgySettings(agyDataDir);
  if (settings.toolPermission === 'always-proceed') return true;
  const allowList = Array.isArray(settings.permissions?.allow) ? settings.permissions.allow : [];
  if (toolCall?.name === 'run_command' && allowList.length) {
    const cmdLine = String(toolCall.args?.CommandLine || toolCall.rawInput?.CommandLine || '').trim();
    if (cmdLine && !/[;&|`$><\n]/.test(cmdLine)) {
      const bin = cmdLine.split(/\s+/)[0];
      if (bin && allowList.includes(`command(${bin})`)) return true;
    }
  }
  return false;
}
