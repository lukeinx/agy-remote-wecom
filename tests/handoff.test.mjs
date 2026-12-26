import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-handoff-'));
process.env.AGY_REMOTE_HOME = home;
process.env.AGY_REMOTE_NO_LISTEN = '1';
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({agyDataDir: home, tabTitleEnabled: false}));
fs.writeFileSync(path.join(home, 'naming.json'), JSON.stringify({enabled: false, model: '', source: 'off'}));

const {
  ACP_STATE_FILE,
  acp,
  transport,
  handleCommand,
  handleHookEvent,
  handleAttachEvent,
  writeAcpState,
  setDesktopNotifier,
} = await import('../daemon/daemon.mjs');
const {writeNamingPref} = await import('../daemon/naming.mjs');
const {inspectBackgroundTasks} = await import('../daemon/transcript.mjs');
writeNamingPref({enabled: false, model: '', source: 'off'});

transport.send = async () => {};
const calls = [];
const notifications = [];
setDesktopNotifier((title, body) => notifications.push({title, body}));

let seq = 0;
let prompt = null;
acp.start = async () => ({});
acp.call = async (method, params) => {
  calls.push({method, params});
  if (method === 'session/new') return {sessionId: `bg-${++seq}`};
  if (method === 'session/close') return {};
  if (method === 'session/list') return {sessions: []};
  if (method === 'session/prompt') {
    return new Promise((resolve, reject) => {
      prompt = {resolve, reject, sessionId: params.sessionId};
    });
  }
  throw new Error(`Unexpected method ${method}`);
};

const tick = () => new Promise((r) => setImmediate(r));
async function until(fn, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out waiting for condition');
}

function readAcpState() {
  return JSON.parse(fs.readFileSync(ACP_STATE_FILE, 'utf8'));
}

async function createBgSession() {
  await handleCommand(`nb ${home}`);
  await handleCommand(`name 后台${seq}`);
  return `bg-${seq}`;
}

async function startBgTurn(text = '执行后台任务') {
  prompt = null;
  const reply = handleCommand(text);
  await until(() => prompt);
  return {reply};
}

test('idle ACP attach immediately closes ACP, promotes to TUI, and clears acp-state entry', async () => {
  const id = await createBgSession();
  const stateBefore = readAcpState();
  assert.equal(stateBefore.sessions[id]?.status, 'idle');

  const closeStart = calls.length;
  const res = await handleAttachEvent({
    conversationId: id,
    pid: process.pid,
    loc: {tty: '/dev/ttys099'},
    cwd: home,
  });
  assert.deepEqual(res, {ok: true, action: 'handed_off', busy: false});
  assert.ok(calls.slice(closeStart).some((c) => c.method === 'session/close' && c.params.sessionId === id));
  const stateAfter = readAcpState();
  assert.equal(stateAfter.sessions[id], undefined);
  assert.match(await handleCommand('model'), /请在当前终端切换/);
});

test('busy ACP attach waits, auto-hands-off on completion with desktop notify, and clears on refresh', async () => {
  notifications.length = 0;
  const id = await createBgSession();
  const {reply} = await startBgTurn('跑长任务');

  const busyState = readAcpState();
  assert.equal(busyState.sessions[id]?.status, 'busy');
  assert.ok(busyState.sessions[id]?.startedAt > 0);

  acp.emit('update', id, {sessionUpdate: 'tool_call', name: 'run_command'});
  assert.equal(readAcpState().sessions[id]?.tool, 'run_command');

  const closeStart = calls.length;
  const waiting = await handleAttachEvent({
    conversationId: id,
    pid: process.pid,
    loc: {tty: '/dev/ttys098'},
    cwd: home,
    totalTokens: 1200,
  });
  assert.equal(waiting.ok, true);
  assert.equal(waiting.action, 'waiting');
  assert.equal(waiting.busy, true);
  assert.equal(waiting.tool, 'run_command');
  assert.equal(calls.slice(closeStart).some((c) => c.method === 'session/close'), false);
  assert.equal(readAcpState().sessions[id]?.waitingPid, process.pid);

  prompt.resolve({stopReason: 'end_turn'});
  await reply;
  await until(() => readAcpState().sessions[id]?.status === 'done');

  assert.ok(calls.slice(closeStart).some((c) => c.method === 'session/close' && c.params.sessionId === id));
  const doneState = readAcpState();
  assert.equal(doneState.sessions[id]?.status, 'done');
  assert.equal(doneState.sessions[id]?.snapshotTokens, 1200);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].title, /已完成/);
  assert.match(notifications[0].body, /\/resume/);

  const cleared = await handleAttachEvent({
    conversationId: id,
    pid: process.pid,
    totalTokens: 2500,
  });
  assert.deepEqual(cleared, {ok: true, action: 'cleared'});
  assert.equal(readAcpState().sessions[id], undefined);
});

test('queued messages drain in ACP before auto-handoff completes', async () => {
  notifications.length = 0;
  const id = await createBgSession();
  const {reply: firstReply} = await startBgTurn('第一轮');

  await handleAttachEvent({
    conversationId: id,
    pid: process.pid,
    loc: {tty: '/dev/ttys097'},
    cwd: home,
    totalTokens: 500,
  });
  const queuedReply = await handleCommand('排队第二轮');
  assert.match(queuedReply, /已排队/);

  const closeStart = calls.length;
  const firstPrompt = prompt;
  prompt = null;
  firstPrompt.resolve({stopReason: 'end_turn'});
  await firstReply;
  await until(() => prompt);

  assert.equal(calls.slice(closeStart).some((c) => c.method === 'session/close'), false);
  assert.equal(readAcpState().sessions[id]?.status, 'busy');
  assert.equal(notifications.length, 0);

  prompt.resolve({stopReason: 'end_turn'});
  await until(() => readAcpState().sessions[id]?.status === 'done');
  assert.ok(calls.slice(closeStart).some((c) => c.method === 'session/close' && c.params.sessionId === id));
  assert.equal(notifications.length, 1);

  const explicitClear = await handleAttachEvent({conversationId: id, refreshed: true});
  assert.deepEqual(explicitClear, {ok: true, action: 'cleared'});
  assert.equal(readAcpState().sessions[id], undefined);
});

test('PreInvocation on busy ACP shows rich elapsed/tool hint and registers pendingHandoff', async () => {
  notifications.length = 0;
  const id = await createBgSession();
  const {reply} = await startBgTurn('测试提示');
  acp.emit('update', id, {sessionUpdate: 'tool_call', name: 'write_file'});

  const blocked = await handleHookEvent({
    conversationId: id,
    hookEventName: 'PreInvocation',
    cwd: home,
    pid: process.pid,
    loc: {tty: '/dev/ttys096'},
  });
  assert.equal(blocked.terminationBehavior, 'terminate');
  const md = blocked.injectSteps[0].errorMessage.userMessage;
  assert.match(md, /仍在后台执行/);
  assert.match(md, /已运行/);
  assert.match(md, /write_file/);
  assert.match(md, /\/resume/);
  assert.equal(readAcpState().sessions[id]?.waitingPid, process.pid);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].title, /仍在后台运行/);

  prompt.resolve({stopReason: 'end_turn'});
  await reply;
  await until(() => readAcpState().sessions[id]?.status === 'done');
  assert.equal(notifications.length, 2);
  assert.match(notifications[1].title, /已完成/);
  await tick();
});

test('PreInvocation on busy ACP auto-queues desktop lastUserInput, drains it in ACP, then hands off', async () => {
  notifications.length = 0;
  const id = await createBgSession();
  const {reply} = await startBgTurn('先跑主任务');

  const rawInput = '<USER_REQUEST>\n不要清理凭证\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-25T10:40:58+08:00.\n</ADDITIONAL_METADATA>';
  const blocked = await handleHookEvent({
    conversationId: id,
    hookEventName: 'PreInvocation',
    invocationNum: 0,
    lastUserInput: rawInput,
    cwd: home,
    pid: process.pid,
    loc: {tty: '/dev/ttys095'},
  });
  assert.equal(blocked.terminationBehavior, 'terminate');
  assert.match(blocked.injectSteps[0].errorMessage.userMessage, /已自动加入队列/);
  assert.equal(readAcpState().sessions[id]?.queuedCount, 1);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].title, /已加入后台队列/);

  // Duplicate PreInvocation with same lastUserInput must not enqueue twice
  await handleHookEvent({
    conversationId: id,
    hookEventName: 'PreInvocation',
    invocationNum: 0,
    lastUserInput: rawInput,
    cwd: home,
    pid: process.pid,
    loc: {tty: '/dev/ttys095'},
  });
  assert.equal(readAcpState().sessions[id]?.queuedCount, 1);

  const closeStart = calls.length;
  const firstPrompt = prompt;
  prompt = null;
  firstPrompt.resolve({stopReason: 'end_turn'});
  await reply;
  await until(() => prompt);

  assert.equal(calls.slice(closeStart).some((c) => c.method === 'session/close'), false);
  const queuedPromptCall = calls.slice(closeStart).find((c) => c.method === 'session/prompt' && c.params.sessionId === id);
  assert.ok(queuedPromptCall, 'queued desktop message must be sent to ACP before handoff');
  assert.deepEqual(queuedPromptCall.params.prompt, [{type: 'text', text: '不要清理凭证'}]);

  prompt.resolve({stopReason: 'end_turn'});
  await until(() => readAcpState().sessions[id]?.status === 'done');
  assert.ok(calls.slice(closeStart).some((c) => c.method === 'session/close' && c.params.sessionId === id));
  await tick();
});

test('detects waitingForBgTasks when transcript has RUNNING task followed by terminal PLANNER_RESPONSE and desktop USER_INPUT', async () => {
  notifications.length = 0;
  const id = await createBgSession();
  const {reply} = await startBgTurn('扫码下载');

  const tf = path.join(home, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
  fs.mkdirSync(path.dirname(tf), {recursive: true});
  const baseSteps = [
    {
      step_index: 99,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${id}/task-99\nTask Description: python3 bili_qr_dl.py poll_batch`,
    },
    {
      step_index: 100,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: '请扫码确认登录。',
    },
    {
      step_index: 101,
      type: 'USER_INPUT',
      status: 'DONE',
      content: '<USER_REQUEST>\n不要清理凭证\n</USER_REQUEST>',
    },
  ];
  fs.writeFileSync(tf, baseSteps.map((s) => JSON.stringify(s)).join('\n') + '\n');

  const blocked = await handleHookEvent({
    conversationId: id,
    hookEventName: 'PreInvocation',
    invocationNum: 0,
    lastUserInput: '不要清理凭证',
    transcriptPath: tf,
    cwd: home,
    pid: process.pid,
    loc: {tty: '/dev/ttys094'},
  });
  assert.equal(blocked.terminationBehavior, 'terminate');
  assert.match(blocked.injectSteps[0].errorMessage.userMessage, /后台等待任务完成/);
  const busyState = readAcpState().sessions[id];
  assert.equal(busyState?.bgTaskWaiting, true);
  assert.equal(busyState?.bgTaskCount, 1);

  fs.appendFileSync(tf, JSON.stringify({
    step_index: 102,
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    content: `Task id "${id}/task-99" finished with result:\nCommand exited with code 0.`,
  }) + '\n');
  const cleared = inspectBackgroundTasks(home, id, {transcriptPath: tf});
  assert.equal(cleared.activeTaskCount, 0);
  assert.equal(cleared.waitingForBgTasks, false);

  prompt.resolve({stopReason: 'end_turn'});
  await reply;
  await until(() => prompt);
  prompt.resolve({stopReason: 'end_turn'});
  await until(() => readAcpState().sessions[id]?.status === 'done');
  await tick();
});

test('writeAcpState({clear: true}) clears sessions on shutdown', () => {
  writeAcpState({clear: true});
  const state = readAcpState();
  assert.deepEqual(state.sessions, {});
});

test.after(() => fs.rmSync(home, {recursive: true, force: true}));
