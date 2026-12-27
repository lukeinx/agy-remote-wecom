// 读 agy 会话 transcript（ACP 会话与终端会话共用同一份）：回顾、最终回复、产物。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';

export const brainDir = (dataDir, id) => path.join(dataDir, 'brain', id);
export const transcriptCompactFile = (dataDir, id) => path.join(brainDir(dataDir, id), '.system_generated', 'logs', 'transcript.jsonl');
export const transcriptFile = (dataDir, id) => path.join(brainDir(dataDir, id), '.system_generated', 'logs', 'transcript_full.jsonl');

export function resolveTranscriptFile(dataDir, id, {transcriptPath = ''} = {}) {
  const candidates = [];
  if (transcriptPath) candidates.push(transcriptPath);
  if (dataDir && id) {
    candidates.push(transcriptFile(dataDir, id));
    candidates.push(transcriptCompactFile(dataDir, id));
  }
  return resolveFirstExistingFile(candidates)?.file || transcriptPath || (dataDir && id ? transcriptFile(dataDir, id) : '');
}

function resolveFirstExistingFile(candidates) {
  const seen = new Set();
  for (const file of candidates) {
    if (!file || seen.has(file)) continue;
    seen.add(file);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile()) return {file, stat};
    } catch {}
  }
  return null;
}

function resolveTranscriptUsageFile(dataDir, id, explicitPath = '') {
  const candidates = [];
  if (explicitPath) {
    const dir = path.dirname(explicitPath);
    if (path.basename(explicitPath) === 'transcript_full.jsonl') {
      candidates.push(path.join(dir, 'transcript.jsonl'));
    }
    candidates.push(explicitPath);
  }
  if (dataDir && id) {
    candidates.push(transcriptCompactFile(dataDir, id));
    candidates.push(transcriptFile(dataDir, id));
  }
  return resolveFirstExistingFile(candidates);
}

/**
 * 检查 agy transcript 最近活动与新轮次信号，用于判断终端是否仍在执行上一轮或已接收新输入。
 */
export function inspectTranscriptActivity(
  dataDir,
  id,
  {transcriptPath = '', baselineSteps = null, cache = null, now = Date.now(), activeWindowMs = 120_000} = {},
) {
  const candidates = [];
  if (transcriptPath) candidates.push(transcriptPath);
  if (dataDir && id) {
    candidates.push(transcriptFile(dataDir, id));
    candidates.push(transcriptCompactFile(dataDir, id));
  }
  const hit = resolveFirstExistingFile(candidates);
  if (!hit) {
    return {
      found: false,
      file: '',
      stepCount: 0,
      mtimeMs: 0,
      lastUserIndex: -1,
      hasNewUserInput: false,
      progressed: false,
      lastStep: null,
      lastStepBusy: false,
      isTerminalAnswer: false,
    };
  }
  const steps = cache ? activitySteps(hit, cache) : readSteps(hit.file);
  const mtimeMs = hit.stat.mtimeMs;
  const lastUserIndex = steps.findLastIndex((st) => st?.type === 'USER_INPUT');
  const hasNewUserInput = baselineSteps != null && steps.slice(baselineSteps).some((st) => st?.type === 'USER_INPUT');
  const progressed = baselineSteps != null && steps.length > baselineSteps;
  const lastStep = steps.length ? steps[steps.length - 1] : null;
  const lastStepBusy = Boolean(lastStep) && mtimeMs > 0 && (now - mtimeMs) <= activeWindowMs && (
    lastStep.status !== 'DONE'
    || lastStep.type === 'USER_INPUT'
    || lastStep.type === 'GENERIC'
    || lastStep.type === 'SYSTEM_MESSAGE'
    || (lastStep.type === 'PLANNER_RESPONSE' && Array.isArray(lastStep.tool_calls) && lastStep.tool_calls.length > 0)
  );
  const isTerminalAnswer = Boolean(
    lastStep
    && lastStep.type === 'PLANNER_RESPONSE'
    && lastStep.status === 'DONE'
    && !(Array.isArray(lastStep.tool_calls) && lastStep.tool_calls.length > 0)
    && typeof lastStep.content === 'string'
    && lastStep.content.trim().length > 0,
  );
  return {
    found: true,
    file: hit.file,
    stepCount: steps.length,
    mtimeMs,
    lastUserIndex,
    hasNewUserInput,
    progressed,
    lastStep,
    lastStepBusy,
    isTerminalAnswer,
  };
}

/**
 * 检查 agy transcript 中仍在运行的后台任务，并区分「后台任务等待中（模型已回复但任务未结束）」与「模型执行中」。
 * 即使桌面端在 PreInvocation 前已追加新的 USER_INPUT，仍按「活跃任务之后是否出现终态 PLANNER_RESPONSE」判定。
 */
export function inspectBackgroundTasks(dataDir, id, {transcriptPath = '', cache = null} = {}) {
  const empty = {
    found: false,
    activeTaskCount: 0,
    waitingForBgTasks: false,
    taskIds: [],
    lastTaskDesc: '',
    lastTaskStartedAt: 0,
    lastStepMtimeMs: 0,
    lastTaskLogMtimeMs: 0,
  };
  const latestTaskLogMtime = (paths = []) => {
    let latest = 0;
    for (const p of paths) {
      if (!p) continue;
      try {
        const m = fs.statSync(p).mtimeMs;
        if (m > latest) latest = m;
      } catch {}
    }
    return latest;
  };
  const candidates = [];
  if (transcriptPath) candidates.push(transcriptPath);
  if (dataDir && id) {
    candidates.push(transcriptFile(dataDir, id));
    candidates.push(transcriptCompactFile(dataDir, id));
  }
  const hit = resolveFirstExistingFile(candidates);
  if (!hit) return empty;
  const statKey = `${hit.file}:${hit.stat.mtimeMs}:${hit.stat.size}`;
  if (cache && cache.statKey === statKey && cache.result) {
    const lastTaskLogMtimeMs = cache.taskLogPaths?.length ? latestTaskLogMtime(cache.taskLogPaths) : 0;
    return {...cache.result, lastTaskLogMtimeMs};
  }

  const steps = cache ? activitySteps(hit, cache) : readSteps(hit.file);
  const activeTasks = new Map();
  const bgStartRe = /Tool is running as a background task with task id:\s*([^\s\r\n]+)/;
  const bgDescRe = /^Task Description:\s*(.+)$/m;
  const bgLogRe = /^Task logs are available at:\s*file:\/\/([^\s\r\n]+)$/m;
  const bgFinishedRe = /Task id "([^"]+)" finished/g;
  const bgStoppedRe = /All your subagents and background tasks have been stopped/i;

  for (let idx = 0; idx < steps.length; idx += 1) {
    const st = steps[idx];
    if (!st || typeof st !== 'object') continue;
    const content = typeof st.content === 'string' ? st.content : '';
    if (st.type === 'SYSTEM_MESSAGE' && content) {
      if (bgStoppedRe.test(content)) {
        activeTasks.clear();
        continue;
      }
      bgFinishedRe.lastIndex = 0;
      let match;
      while ((match = bgFinishedRe.exec(content)) !== null) {
        activeTasks.delete(match[1]);
      }
      continue;
    }
    const startMatch = content ? bgStartRe.exec(content) : null;
    if (st.status === 'RUNNING' || startMatch) {
      const taskId = startMatch ? startMatch[1] : `step-${st.step_index ?? idx}`;
      const descMatch = content ? bgDescRe.exec(content) : null;
      const desc = descMatch ? descMatch[1].trim().slice(0, 80) : '';
      const logMatch = content ? bgLogRe.exec(content) : null;
      let logPath = '';
      if (logMatch) {
        try { logPath = decodeURIComponent(logMatch[1]); } catch { logPath = logMatch[1]; }
      }
      const startedAt = typeof st.created_at === 'string' ? (Date.parse(st.created_at) || 0) : 0;
      activeTasks.set(taskId, {taskId, desc, index: idx, startedAt, logPath});
    }
  }

  let maxActiveIndex = -1;
  let lastTaskDesc = '';
  let lastTaskStartedAt = 0;
  const taskLogPaths = [];
  for (const task of activeTasks.values()) {
    if (task.logPath) taskLogPaths.push(task.logPath);
    if (task.index >= maxActiveIndex) {
      maxActiveIndex = task.index;
      lastTaskDesc = task.desc;
      lastTaskStartedAt = task.startedAt;
    }
  }

  const waitingForBgTasks = activeTasks.size > 0 && steps.slice(maxActiveIndex + 1).some((st) => (
    st?.type === 'PLANNER_RESPONSE'
    && st?.status === 'DONE'
    && !(Array.isArray(st?.tool_calls) && st.tool_calls.length > 0)
    && typeof st?.content === 'string'
    && st.content.trim().length > 0
  ));

  const lastTaskLogMtimeMs = latestTaskLogMtime(taskLogPaths);
  const result = {
    found: true,
    activeTaskCount: activeTasks.size,
    waitingForBgTasks,
    taskIds: [...activeTasks.keys()],
    lastTaskDesc,
    lastTaskStartedAt,
    lastStepMtimeMs: hit.stat.mtimeMs,
    lastTaskLogMtimeMs,
  };
  if (cache) {
    cache.statKey = statKey;
    cache.taskLogPaths = taskLogPaths;
    cache.result = result;
  }
  return result;
}

/**
 * 从 agy transcript 读取最新上下文占用 token 数与最近模型名。
 * 公式与 agy acp usage_update.used 对齐：最新一条含 token 字段的 PLANNER_RESPONSE 的
 * input_tokens + cache_read_tokens + output_tokens。
 * 若最新为 CHECKPOINT（刚压缩且尚未产生新的 PLANNER_RESPONSE），返回 afterCheckpoint=true、usedTokens=null。
 */
export function readContextUsage(dataDir, id, {transcriptPath = '', cache = null} = {}) {
  const hit = resolveTranscriptUsageFile(dataDir, id, transcriptPath);
  if (!hit) {
    return {
      found: false,
      file: '',
      mtimeMs: 0,
      statKey: '',
      hasSteps: false,
      hasTurns: false,
      afterCheckpoint: false,
      usedTokens: null,
      model: '',
    };
  }
  const statKey = `${hit.file}:${hit.stat.mtimeMs}:${hit.stat.size}`;
  if (cache && cache.statKey === statKey && cache.result) return cache.result;

  const steps = cache ? activitySteps(hit, cache) : readSteps(hit.file);
  let hasTurns = false;
  let afterCheckpoint = false;
  let usedTokens = null;
  let model = '';

  for (const st of steps) {
    if (!st || typeof st !== 'object') continue;
    if (typeof st.model === 'string' && st.model.trim()) {
      model = st.model.trim();
    }
    if (st.type === 'USER_INPUT') {
      hasTurns = true;
      continue;
    }
    if (st.type === 'CHECKPOINT') {
      afterCheckpoint = true;
      usedTokens = null;
      continue;
    }
    if (st.type === 'PLANNER_RESPONSE') {
      hasTurns = true;
      const hasTok = ['input_tokens', 'cache_read_tokens', 'output_tokens']
        .some((k) => typeof st[k] === 'number' && Number.isFinite(st[k]));
      if (hasTok) {
        usedTokens = (Number(st.input_tokens) || 0)
          + (Number(st.cache_read_tokens) || 0)
          + (Number(st.output_tokens) || 0);
        afterCheckpoint = false;
      }
    }
  }

  if (!hasTurns && !afterCheckpoint && usedTokens == null) {
    usedTokens = 0;
  }

  const result = {
    found: true,
    file: hit.file,
    mtimeMs: hit.stat.mtimeMs,
    statKey,
    hasSteps: steps.length > 0,
    hasTurns,
    afterCheckpoint,
    usedTokens,
    model,
  };
  if (cache) {
    cache.statKey = statKey;
    cache.result = result;
  }
  return result;
}

// 每轮独立缓存。未变化时只 stat；重写时校验完整前缀，末行不完整留到下次再解析。
function activitySteps({file, stat}, cache) {
  const stamp = [file, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
  if (stamp === cache.stamp) return cache.steps;
  let bytes;
  try { bytes = fs.readFileSync(file); } catch { return []; }
  const append = cache.file === file && bytes.subarray(0, cache.offset).equals(cache.prefix);
  const start = append ? cache.offset : 0;
  const steps = append ? cache.steps.slice(0, cache.complete) : [];
  const offset = bytes.lastIndexOf(10) + 1;
  const parse = line => { if (line.trim()) { try { steps.push(JSON.parse(line)); } catch {} } };
  for (const line of bytes.toString('utf8', start, offset).split('\n')) parse(line);
  const complete = steps.length;
  parse(bytes.toString('utf8', offset));
  Object.assign(cache, {stamp, file, offset, prefix: bytes.subarray(0, offset), complete, steps});
  return steps;
}

export function readSteps(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

/** 取 <USER_REQUEST> 里的正文；没有标签就去掉附加元数据后返回 */
export function userText(content) {
  const s = String(content || '');
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (m) return m[1].trim();
  return s
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '')
    .replace(/<SKILL>[\s\S]*$/i, '')
    .trim();
}

/** 拆成轮次：[{question, answer, steps}] */
export function turns(steps) {
  const out = [];
  let cur = null;
  for (const st of steps) {
    if (st.type === 'USER_INPUT') {
      cur = {question: userText(st.content), answer: '', steps: [st]};
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    cur.steps.push(st);
    if (st.type === 'PLANNER_RESPONSE' && typeof st.content === 'string' && st.content.trim()) cur.answer = st.content.trim();
  }
  return out;
}

/** 最近一轮的最终回复（最后一段非空 PLANNER_RESPONSE 文本） */
export function lastAnswer(steps) {
  const t = turns(steps);
  return t.length ? t[t.length - 1] : null;
}

export const ART_EXT = new Set([
  // 文档与表格
  '.html', '.htm', '.md', '.pdf', '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.csv', '.epub', '.ics',
  // 图片
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.heic',
  // 音视频
  '.mp4', '.mov', '.webm', '.mp3', '.wav', '.m4a',
  // 打包与 3D 模型
  '.zip', '.stl', '.3mf', '.glb',
]);
const WRITE_TOOLS = /^(write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|create_file)$/;
const READ_ONLY_TOOLS = /^(read_file|view_file|view_file_outline|view_code_item|list_dir|find_by_name|grep_search|grep|glob|ls|search_web|read_url_content)$/i;
const PATH_KEYS = ['Path', 'TargetFile', 'AbsolutePath', 'FilePath', 'path', 'file_path'];
const SKIP_DIR_SEG = new Set(['node_modules', '__pycache__', 'scratch']);

function gitTracked(file) {
  try {
    execFileSync('git', ['-C', path.dirname(file), 'ls-files', '--error-unmatch', path.basename(file)], {stdio: 'ignore', timeout: 3000});
    return true;
  } catch { return false; }
}

/**
 * 本会话产物：write/edit 写过的文件 + 回复里 file:// 链接过且由非只读工具在本会话生成/处理的新文件 + brain 产物目录下的文件。
 * 过滤：限定扩展名、存在且非空、排除用户输入原件、排除旧文件误引用、非 git 跟踪、非隐藏/临时/缓存目录（agy 产物目录除外）。
 */
export function artifacts(steps, {artifactDir = '', home = os.homedir()} = {}) {
  const touched = new Set();
  const linked = new Set();
  const userInputMedia = new Set();
  const userInputTexts = [];
  let sessionStartMs = null;

  for (const st of steps) {
    if (typeof st.created_at === 'string') {
      const ts = Date.parse(st.created_at);
      if (Number.isFinite(ts) && (sessionStartMs === null || ts < sessionStartMs)) sessionStartMs = ts;
    }
    if (st.type === 'USER_INPUT') {
      if (typeof st.content === 'string' && st.content) userInputTexts.push(st.content);
      for (const m of st.media || []) {
        if (typeof m?.uri === 'string' && m.uri.startsWith('/')) userInputMedia.add(path.resolve(m.uri));
      }
      continue;
    }
    for (const call of st.tool_calls || []) {
      if (!WRITE_TOOLS.test(call?.name || '')) continue;
      const args = call?.args || {};
      for (const k of PATH_KEYS) if (typeof args[k] === 'string' && args[k].startsWith('/')) {
        touched.add(path.resolve(args[k]));
      }
    }
    if (st.type === 'PLANNER_RESPONSE' && typeof st.content === 'string') {
      for (const m of st.content.matchAll(/file:\/\/(\/[^)\s#>"']+)/g)) {
        try { linked.add(path.resolve(decodeURIComponent(m[1]))); } catch {}
      }
    }
  }

  const cand = new Set(touched);
  // 链接给出的文件：需本会话写入过，或由非只读工具（如命令/子代理）实际产出，避免把仅 read_file 的文件当产物
  for (const f of linked) if (touched.has(f) || stepsMentionProduction(steps, f, home)) cand.add(f);

  const normArtDir = artifactDir ? path.resolve(artifactDir) : '';
  if (normArtDir) {
    try {
      for (const name of fs.readdirSync(normArtDir)) {
        const f = path.join(normArtDir, name);
        if (fs.statSync(f).isFile()) cand.add(f);
      }
    } catch {}
  }

  const out = [];
  for (const f of cand) {
    if (!ART_EXT.has(path.extname(f).toLowerCase())) continue;
    let st; try { st = fs.statSync(f); } catch { continue; }
    if (!st.isFile() || st.size === 0) continue;
    const inArtDir = Boolean(normArtDir && f.startsWith(normArtDir + path.sep) && !f.slice(normArtDir.length + 1).includes(path.sep));
    const isWritten = touched.has(f);
    if (!isWritten && !inArtDir) {
      // 用户发来的输入附件 / 提问里提到的原文件不视为产出
      if (userInputMedia.has(f) || userInputTexts.some((txt) => txt.includes(f))) continue;
      // 仅靠回复链接命中时，文件必须在本会话启动后被创建或修改，防止把历史文档/旧图片误判为新产物
      if (sessionStartMs !== null && st.mtimeMs < sessionStartMs - 5000) continue;
    }
    if (!inArtDir) {
      const inHome = Boolean(home && f.startsWith(home + path.sep));
      if (!inHome && /^\/(tmp|private\/var|var\/folders)\//.test(f)) continue;
      const rel = inHome ? f.slice(home.length + 1) : f;
      if (rel.startsWith('Library/Caches/')) continue;
      if (rel.split(path.sep).slice(0, -1).some((seg) => seg.startsWith('.') || SKIP_DIR_SEG.has(seg))) continue;
      if (gitTracked(f)) continue;
    }
    out.push({file: f, name: path.basename(f), bytes: st.size, mtimeMs: st.mtimeMs});
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function stepsMentionProduction(steps, f, home) {
  const needles = [f];
  if (home && f.startsWith(home + path.sep)) needles.push('~' + f.slice(home.length));
  const base = path.basename(f);
  if (base.length >= 5) needles.push(base);
  const hit = (text) => typeof text === 'string' && needles.some((n) => text.includes(n));
  let lastHadProducer = false;
  for (const st of steps) {
    if (st.type === 'USER_INPUT') { lastHadProducer = false; continue; }
    if (Array.isArray(st.tool_calls) && st.tool_calls.length) {
      const producers = st.tool_calls.filter((c) => !READ_ONLY_TOOLS.test(c?.name || ''));
      lastHadProducer = producers.length > 0;
      if (producers.some((c) => hit(JSON.stringify(c.args || {})))) return true;
      continue;
    }
    if (lastHadProducer && st.type !== 'PLANNER_RESPONSE' && hit(st.content)) return true;
  }
  return false;
}

const SUBAGENT_MSG_RE = /\[Message\]\s+timestamp=\S+\s+sender=([0-9a-f-]{8,})\b/i;

function readHeadSteps(file, maxBytes = 16_384, maxSteps = 8) {
  let fd;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0) return [];
    const readLen = Math.min(stat.size, maxBytes);
    const buf = Buffer.allocUnsafe(readLen);
    fd = fs.openSync(file, 'r');
    const n = fs.readSync(fd, buf, 0, readLen, 0);
    fs.closeSync(fd);
    fd = undefined;
    const chunk = buf.toString('utf8', 0, n);
    const lines = chunk.split('\n');
    // 若未读到文件末尾，丢弃最后可能截断的半行；若首行即超限，则回退读完整文件前几行
    if (n < stat.size) lines.pop();
    const out = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
        if (out.length >= maxSteps) break;
      } catch {}
    }
    if (!out.length && n < stat.size) {
      for (const st of readSteps(file)) {
        out.push(st);
        if (out.length >= maxSteps) break;
      }
    }
    return out;
  } catch {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    return [];
  }
}

/**
 * 判断会话是否为 agy 派生的 subagent 会话：
 * 1. 存在任意已知或 brain 下父会话 `.system_generated/subagents/<id>.json` 注册文件；
 * 2. 兜底：transcript 无 USER_INPUT 且首条步骤为跨会话 `[Message] timestamp=... sender=<parentId>` SYSTEM_MESSAGE。
 */
export function isSubagentSession(dataDir, id, {transcriptPath = '', candidateParentIds = [], scanBrain = true} = {}) {
  if (!id) return false;
  const checkedParents = new Set([id]);
  const hasSubagentMeta = (parentId) => {
    if (!dataDir || !parentId || checkedParents.has(parentId)) return false;
    checkedParents.add(parentId);
    try {
      return fs.existsSync(path.join(brainDir(dataDir, parentId), '.system_generated', 'subagents', `${id}.json`));
    } catch {
      return false;
    }
  };

  for (const parentId of candidateParentIds) {
    if (hasSubagentMeta(parentId)) return true;
  }
  if (scanBrain && dataDir) {
    try {
      for (const entry of fs.readdirSync(path.join(dataDir, 'brain'), {withFileTypes: true})) {
        if (!entry.isDirectory()) continue;
        if (hasSubagentMeta(entry.name)) return true;
      }
    } catch {}
  }

  const hit = resolveFirstExistingFile([
    transcriptPath,
    ...(dataDir ? [transcriptFile(dataDir, id), transcriptCompactFile(dataDir, id)] : []),
  ]);
  if (!hit) return false;
  const head = readHeadSteps(hit.file);
  if (!head.length) return false;
  if (head.some((st) => st?.type === 'USER_INPUT')) return false;
  const first = head[0];
  if (first?.type === 'SYSTEM_MESSAGE' && typeof first.content === 'string') {
    const m = SUBAGENT_MSG_RE.exec(first.content);
    if (m && m[1] !== id) return true;
  }
  return false;
}
