import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-stall-'));
process.env.AGY_REMOTE_HOME = home;
process.env.AGY_REMOTE_NO_LISTEN = '1';
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
  agyDataDir: home,
  tabTitleEnabled: false,
  stallNotifyMs: 900_000,
}));
fs.writeFileSync(path.join(home, 'naming.json'), JSON.stringify({enabled: false, model: '', source: 'off'}));

const {
  acp,
  transport,
  handleCommand,
  handleCardCallback,
  pickAcpAnswer,
  setAcpWatchTimingForTest,
  targets,
} = await import('../daemon/daemon.mjs');
const {writeNamingPref} = await import('../daemon/naming.mjs');
const {inspectBackgroundTasks, transcriptFile} = await import('../daemon/transcript.mjs');
const {loadConfig, formatConfigJsonc} = await import('../daemon/config.mjs');

writeNamingPref({enabled: false, model: '', source: 'off'});

const sent = [];
transport.send = async (msg) => { sent.push(msg); };

let seq = 0;
let prompt = null;
acp.start = async () => ({});
acp.call = async (method, params) => {
  if (method === 'session/new') return {sessionId: `acp-stall-${++seq}`};
  if (method === 'session/close') return {};
  if (method === 'session/list') return {sessions: []};
  if (method === 'session/prompt') {
    return new Promise((resolve, reject) => {
      prompt = {resolve, reject, sessionId: params.sessionId};
    });
  }
  throw new Error(`Unexpected method ${method}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await sleep(10);
  }
  throw new Error('timed out waiting for condition');
}

function writeTranscript(id, steps, mtimeMs = null) {
  const file = transcriptFile(home, id);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
  if (mtimeMs != null) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(file, sec, sec);
  }
  return file;
}

async function createBgSession(name) {
  await handleCommand(`nb ${home}`);
  await handleCommand(`name ${name}`);
  return `acp-stall-${seq}`;
}

async function startBgTurn(text = '开始长任务') {
  prompt = null;
  const reply = handleCommand(text);
  await until(() => prompt);
  return {reply};
}

test('stallNotifyMs config default, validation, and jsonc serialization', () => {
  assert.equal(loadConfig().stallNotifyMs, 900_000);
  assert.match(formatConfigJsonc({stallNotifyMs: 0}), /"stallNotifyMs": 0/);
  assert.doesNotMatch(formatConfigJsonc({stallNotifyMs: 900_000}), /"stallNotifyMs"/);

  const cfgFile = path.join(home, 'config.json');
  const prev = fs.readFileSync(cfgFile, 'utf8');
  try {
    fs.writeFileSync(cfgFile, JSON.stringify({agyDataDir: home, stallNotifyMs: 500}));
    assert.throws(() => loadConfig(), /stallNotifyMs/);
    fs.writeFileSync(cfgFile, JSON.stringify({agyDataDir: home, stallNotifyMs: 0}));
    assert.equal(loadConfig().stallNotifyMs, 0);
  } finally {
    fs.writeFileSync(cfgFile, prev);
  }
});

test('pickAcpAnswer isolates final segment across tool calls, delayed flush, and background wakeups', async () => {
  assert.equal(
    pickAcpAnswer({
      transcriptAnswer: '最终中文交付总结',
      segmentAnswer: '最终中文交付总结',
      allChunksAnswer: 'I have built Relay.\n\n最终中文交付总结',
    }),
    '最终中文交付总结',
  );
  // Delayed transcript flush: segmentAnswer is fresher than transcriptAnswer
  assert.equal(
    pickAcpAnswer({
      transcriptAnswer: '旧的中间回复',
      segmentAnswer: '新的最终回复',
      allChunksAnswer: '旧的中间回复新的最终回复',
    }),
    '新的最终回复',
  );
  // Background task wakes model without another tool_call: segmentAnswer has interim + final
  assert.equal(
    pickAcpAnswer({
      transcriptAnswer: '最终中文总结',
      segmentAnswer: 'Finishing index pass before verifying.最终中文总结',
      allChunksAnswer: 'Finishing index pass before verifying.最终中文总结',
    }),
    '最终中文总结',
  );
  // Fallback when no segmentChunks arrived
  assert.equal(
    pickAcpAnswer({transcriptAnswer: '仅落盘结果', segmentAnswer: '', allChunksAnswer: ''}),
    '仅落盘结果',
  );
  assert.equal(
    pickAcpAnswer({transcriptAnswer: '', segmentAnswer: '', allChunksAnswer: '无工具兜底'}),
    '无工具兜底',
  );

  // Full ACP multi-step flow: interim progress -> tool_call -> final summary
  const id = await createBgSession('分段回复测试');
  const {reply} = await startBgTurn('开发软件');
  acp.emit('update', id, {
    sessionUpdate: 'agent_message_chunk',
    content: {text: 'I have built and installed /Applications/Relay.app with zero warnings.'},
  });
  acp.emit('update', id, {
    sessionUpdate: 'tool_call',
    name: 'run_command',
  });
  acp.emit('update', id, {
    sessionUpdate: 'agent_message_chunk',
    content: {text: '交付完成：Relay 已安装并运行。'},
  });
  writeTranscript(id, [
    {type: 'USER_INPUT', content: '开发软件'},
    {type: 'PLANNER_RESPONSE', content: 'I have built and installed /Applications/Relay.app with zero warnings.'},
    {type: 'GENERIC', content: 'done'},
    {type: 'PLANNER_RESPONSE', content: '交付完成：Relay 已安装并运行。'},
  ]);
  prompt.resolve({stopReason: 'end_turn'});
  const doneMsg = await reply;
  assert.match(doneMsg, /交付完成：Relay 已安装并运行/);
  assert.doesNotMatch(doneMsg, /I have built and installed/);
});

test('inspectBackgroundTasks extracts task log path and refreshes mtime even on transcript cache hit', () => {
  const id = 'bg-log-cache-1';
  const logFile = path.join(home, 'brain', id, '.system_generated', 'tasks', 'task-84.log');
  fs.mkdirSync(path.dirname(logFile), {recursive: true});
  fs.writeFileSync(logFile, 'step 1\n');
  const t1 = Date.now() - 60_000;
  fs.utimesSync(logFile, t1 / 1000, t1 / 1000);

  const startedIso = '2026-12-26T18:26:27Z';
  const tf = writeTranscript(id, [
    {
      step_index: 84,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: startedIso,
      content: [
        `Tool is running as a background task with task id: ${id}/task-84`,
        'Task Description: open -a /Applications/Relay.app && curl /api/health',
        `Task logs are available at: file://${encodeURI(logFile)}`,
      ].join('\n'),
    },
    {
      step_index: 85,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'Running final live verification.',
    },
  ]);

  const cache = {};
  const first = inspectBackgroundTasks(home, id, {transcriptPath: tf, cache});
  assert.equal(first.activeTaskCount, 1);
  assert.equal(first.waitingForBgTasks, true);
  assert.equal(first.lastTaskDesc, 'open -a /Applications/Relay.app && curl /api/health');
  assert.equal(first.lastTaskStartedAt, Date.parse(startedIso));
  assert.ok(first.lastStepMtimeMs > 0);
  assert.ok(Math.abs(first.lastTaskLogMtimeMs - t1) < 2000);

  // Update task log without touching transcript_full.jsonl (cache hit path)
  const t2 = Date.now() - 1000;
  fs.appendFileSync(logFile, 'step 2\n');
  fs.utimesSync(logFile, t2 / 1000, t2 / 1000);

  const second = inspectBackgroundTasks(home, id, {transcriptPath: tf, cache});
  assert.equal(second.activeTaskCount, 1);
  assert.ok(second.lastTaskLogMtimeMs > first.lastTaskLogMtimeMs);
  assert.ok(Math.abs(second.lastTaskLogMtimeMs - t2) < 2000);
});

test('buildStatus surfaces waiting background task description and silent duration for ACP', async () => {
  setAcpWatchTimingForTest({pollMs: 60_000, stallNotifyMs: 0, silentStatusMs: 120_000});
  try {
    const id = await createBgSession('状态可见性测试');
    const {reply} = await startBgTurn('运行校验脚本');
    const t = targets.get(id);
    const oldMs = Date.now() - 10 * 60_000;
    t.currentRun.startedAt = oldMs;
    t.currentRun.lastUpdateAt = oldMs;
    t.currentRun.tool = 'run_command';

    const tf = writeTranscript(id, [
      {
        step_index: 10,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(oldMs).toISOString(),
        content: [
          `Tool is running as a background task with task id: ${id}/task-10`,
          'Task Description: open -a /Applications/Relay.app && npm test',
        ].join('\n'),
      },
      {
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Waiting for verification command.',
      },
    ], oldMs);
    t.transcriptPath = tf;

    const status = await handleCommand('状态');
    assert.match(status, /⏳ 等待后台任务/);
    assert.match(status, /open -a \/Applications\/Relay\.app && npm test/);
    assert.match(status, /已 \d+分\d+秒 无新输出/);

    prompt.resolve({stopReason: 'end_turn'});
    await reply;
  } finally {
    setAcpWatchTimingForTest(null);
  }
});

test('ACP stall alert fires once, skips active task log and pending permission, and resets after progress', async () => {
  sent.length = 0;
  setAcpWatchTimingForTest({pollMs: 25, stallNotifyMs: 120, silentStatusMs: 60});
  try {
    const id = await createBgSession('卡顿提醒测试');
    const {reply} = await startBgTurn('执行耗时任务');
    const t = targets.get(id);
    t.currentRun.asyncPushed = true;
    t.currentRun.tool = 'run_command';

    const logFile = path.join(home, 'brain', id, '.system_generated', 'tasks', 'task-1.log');
    fs.mkdirSync(path.dirname(logFile), {recursive: true});
    fs.writeFileSync(logFile, 'init\n');

    const oldMs = Date.now() - 500;
    const tf = writeTranscript(id, [
      {
        step_index: 1,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(oldMs).toISOString(),
        content: [
          `Tool is running as a background task with task id: ${id}/task-1`,
          'Task Description: relay live verification',
          `Task logs are available at: file://${encodeURI(logFile)}`,
        ].join('\n'),
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Running verification.',
      },
    ], oldMs);
    t.transcriptPath = tf;

    // 1. Active task log prevents false stall alert
    const freshTimer = setInterval(() => {
      const nowSec = Date.now() / 1000;
      try { fs.utimesSync(logFile, nowSec, nowSec); } catch {}
    }, 30);
    freshTimer.unref?.();
    await sleep(180);
    clearInterval(freshTimer);
    assert.equal(sent.filter((m) => typeof m === 'string' && m.includes('任务长时间无进展')).length, 0);

    // 2. Once task log goes stale, stall alert fires exactly once
    fs.utimesSync(logFile, oldMs / 1000, oldMs / 1000);
    t.currentRun.lastUpdateAt = oldMs;
    await until(() => sent.some((m) => typeof m === 'string' && m.includes('任务长时间无进展')));
    await sleep(150);
    const alertsAfterFirst = sent.filter((m) => typeof m === 'string' && m.includes('任务长时间无进展'));
    assert.equal(alertsAfterFirst.length, 1);
    assert.match(alertsAfterFirst[0], /relay live verification/);
    assert.match(alertsAfterFirst[0], /无新输出/);

    // 3. Real ACP progress resets stall alert so a subsequent stall notifies again
    acp.emit('update', id, {sessionUpdate: 'tool_call_update', status: 'in_progress'});
    assert.equal(t.currentRun.stallNotifiedAt, 0);
    fs.utimesSync(logFile, (Date.now() - 500) / 1000, (Date.now() - 500) / 1000);
    t.currentRun.lastUpdateAt = Date.now() - 500;
    await until(() => sent.filter((m) => typeof m === 'string' && m.includes('任务长时间无进展')).length === 2);

    // 4. Pending permission card suppresses stall alert
    let permCard = null;
    acp.emit('permission', {
      sessionId: id,
      toolCall: {name: 'run_command', args: {CommandLine: 'echo hi'}},
      options: [{optionId: 'allow', kind: 'allow_once', name: '允许'}],
    }, () => {});
    permCard = sent.findLast((m) => m?.card)?.card;
    assert.ok(permCard);
    acp.emit('update', id, {sessionUpdate: 'tool_call_update', status: 'in_progress'});
    fs.utimesSync(logFile, (Date.now() - 500) / 1000, (Date.now() - 500) / 1000);
    t.currentRun.lastUpdateAt = Date.now() - 500;
    await sleep(180);
    assert.equal(sent.filter((m) => typeof m === 'string' && m.includes('任务长时间无进展')).length, 2);

    await handleCardCallback({taskId: permCard.task_id, optionId: permCard.options[0].id});
    prompt.resolve({stopReason: 'end_turn'});
    await reply;
  } finally {
    setAcpWatchTimingForTest(null);
  }
});

test.after(() => fs.rmSync(home, {recursive: true, force: true}));
