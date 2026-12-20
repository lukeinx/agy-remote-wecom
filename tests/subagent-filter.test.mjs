import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-subagent-'));
process.env.AGY_REMOTE_HOME = home;
process.env.AGY_REMOTE_NO_LISTEN = '1';

const parentSid = '1e88cf35-c951-410a-8ddc-fd592735ec85';
const staleSubSid = '0e42eb6c-8633-44d1-808e-2ae29c5445ed';
const subMetaSid = '377f3030-92f5-4b2a-87bf-3552f6a0afe0';
const subRaceSid = '445eb4fc-871d-4835-8caf-0f6833376614';

function writeTranscript(sid, items) {
  const file = path.join(home, 'brain', sid, '.system_generated', 'logs', 'transcript_full.jsonl');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, items.map((x) => JSON.stringify(x)).join('\n') + '\n');
  return file;
}

function writeSubagentMeta(parentId, subId) {
  const file = path.join(home, 'brain', parentId, '.system_generated', 'subagents', `${subId}.json`);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify({
    conversationId: subId,
    subagentDescriptor: {typeName: 'image-generator', role: 'Body Front View Generator'},
    state: 'SUBAGENT_STATE_ALIVE',
    spawnStepIndex: 42,
    workspaceUris: [`file://${home}`],
  }));
  return file;
}

// 预置环境与一条残留的 subagent state.json 脏记录，验证 daemon 启动恢复阶段会自动清理
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
  agyDataDir: home,
  tabTitleEnabled: false,
  remoteConfirm: 'ask-then-allow',
}));
writeTranscript(parentSid, [
  {type: 'USER_INPUT', content: '<USER_REQUEST>\n评估哈兰德模型\n</USER_REQUEST>'},
  {type: 'PLANNER_RESPONSE', content: '正在生成视图。'},
]);
writeSubagentMeta(parentSid, staleSubSid);
fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({
  tuiSessions: [
    {
      sessionId: parentSid,
      pid: process.pid,
      cwd: home,
      firstInput: '评估哈兰德模型',
      loc: {tty: '/dev/ttys001'},
      lastActivity: Date.now(),
      updatedAt: Date.now(),
    },
    {
      sessionId: staleSubSid,
      pid: process.pid,
      cwd: home,
      firstInput: '',
      loc: {tty: '/dev/ttys001'},
      lastActivity: Date.now(),
      updatedAt: Date.now(),
    },
  ],
}));

const {
  acp,
  transport,
  handleCommand,
  handleHookEvent,
} = await import('../daemon/daemon.mjs');
const {writeNamingPref} = await import('../daemon/naming.mjs');
const {isSubagentSession} = await import('../daemon/transcript.mjs');
writeNamingPref({enabled: false, model: '', source: 'off'});

acp.start = async () => ({});
acp.call = async (method) => {
  if (method === 'session/list') {
    return {
      sessions: [
        {sessionId: parentSid, cwd: home, title: '哈兰德3D打印模型评估', updatedAt: new Date().toISOString()},
        {sessionId: subMetaSid, cwd: home, title: '', updatedAt: new Date().toISOString()},
      ],
    };
  }
  return {};
};

const sent = [];
transport.send = async (payload) => { sent.push(payload); };
const popSent = () => sent.splice(0, sent.length);

test('startup recovery prunes stale subagent entries from state.json', () => {
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
  const ids = (saved.tuiSessions || []).map((s) => s.sessionId);
  assert.deepEqual(ids, [parentSid]);
});

test('isSubagentSession distinguishes subagent transcripts from normal user sessions', () => {
  const normalHookSid = 'normal-with-hook-sysmsg';
  const normalTp = writeTranscript(normalHookSid, [
    {type: 'SYSTEM_MESSAGE', content: 'Workspace environment initialized.'},
    {type: 'USER_INPUT', content: '<USER_REQUEST>\n你好\n</USER_REQUEST>'},
    {type: 'PLANNER_RESPONSE', content: '你好！'},
  ]);
  assert.equal(isSubagentSession(home, normalHookSid, {transcriptPath: normalTp}), false);

  const subOnlyTranscriptSid = 'aaaa1111-2222-3333-4444-555566667777';
  const subTp = writeTranscript(subOnlyTranscriptSid, [
    {
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T13:45:08Z sender=${parentSid} priority=MESSAGE_PRIORITY_HIGH content=Generate front view\n</SYSTEM_MESSAGE>`,
    },
    {type: 'PLANNER_RESPONSE', content: 'Image generated.'},
  ]);
  assert.equal(isSubagentSession(home, subOnlyTranscriptSid, {transcriptPath: subTp, scanBrain: false}), true);
  assert.equal(isSubagentSession(home, staleSubSid, {candidateParentIds: [parentSid], scanBrain: false}), true);
});

test('subagent registered under parent subagents dir is ignored across all hooks without pushing or detaching parent', async () => {
  await handleCommand('remote');
  popSent();

  writeSubagentMeta(parentSid, subMetaSid);
  const subTp = writeTranscript(subMetaSid, [
    {
      type: 'SYSTEM_MESSAGE',
      content: `[Message] timestamp=2026-12-16T13:45:08Z sender=${parentSid} priority=MESSAGE_PRIORITY_HIGH content=Generate front view`,
    },
    {type: 'PLANNER_RESPONSE', content: 'Done.'},
  ]);

  const common = {
    conversationId: subMetaSid,
    cwd: home,
    pid: process.pid,
    loc: {tty: '/dev/ttys001'},
    transcriptPath: subTp,
  };

  assert.deepEqual(await handleHookEvent({...common, hookEventName: 'SessionStart'}), {});
  assert.deepEqual(await handleHookEvent({...common, hookEventName: 'PreInvocation', invocationNum: 0}), {});
  assert.deepEqual(await handleHookEvent({
    ...common,
    hookEventName: 'PreToolUse',
    toolCall: {name: 'run_command', args: {CommandLine: 'echo hi'}},
  }), {decision: 'ask'});
  assert.deepEqual(await handleHookEvent({
    ...common,
    hookEventName: 'Stop',
    fullyIdle: true,
    terminationReason: 'NO_TOOL_CALL',
  }), {});

  assert.deepEqual(popSent(), []);

  const saved = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
  const tui = saved.tuiSessions || [];
  assert.equal(tui.length, 1);
  assert.equal(tui[0].sessionId, parentSid);

  const lsCard = await handleCommand('ls');
  const texts = (lsCard?.card?.options || []).map((o) => o.text);
  assert.ok(!texts.some((t) => t.includes(subMetaSid) || t.includes('新会话')));
  assert.ok(texts.some((t) => t.includes('哈兰德3D打印模型评估')));
});

test('subagent detected via transcript fallback at PreInvocation/Stop purges leaked target and skips push', async () => {
  popSent();
  // 模拟 SessionStart 时 subagents/*.json 和 transcript 尚未落盘的极端竞态
  const startRes = await handleHookEvent({
    hookEventName: 'SessionStart',
    conversationId: subRaceSid,
    cwd: home,
    pid: process.pid,
    loc: {tty: '/dev/ttys001'},
  });
  assert.deepEqual(startRes, {});

  const subTp = writeTranscript(subRaceSid, [
    {
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T13:46:58Z sender=${parentSid} priority=MESSAGE_PRIORITY_HIGH content=Generate back view\n</SYSTEM_MESSAGE>`,
    },
    {type: 'PLANNER_RESPONSE', content: 'Image generated and reported to parent.'},
  ]);

  assert.deepEqual(await handleHookEvent({
    hookEventName: 'PreInvocation',
    conversationId: subRaceSid,
    cwd: home,
    pid: process.pid,
    loc: {tty: '/dev/ttys001'},
    transcriptPath: subTp,
    invocationNum: 0,
  }), {});
  assert.deepEqual(await handleHookEvent({
    hookEventName: 'Stop',
    conversationId: subRaceSid,
    cwd: home,
    pid: process.pid,
    loc: {tty: '/dev/ttys001'},
    transcriptPath: subTp,
    fullyIdle: true,
  }), {});

  assert.deepEqual(popSent(), []);

  const saved = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
  assert.ok(!(saved.tuiSessions || []).some((s) => s.sessionId === subRaceSid));
});

test('normal empty SessionStart followed by user input works normally', async () => {
  popSent();
  const normalSid = '9999aaaa-bbbb-cccc-dddd-eeeeffff0001';
  assert.deepEqual(await handleHookEvent({
    hookEventName: 'SessionStart',
    conversationId: normalSid,
    cwd: home,
    pid: process.pid,
    loc: {tty: '/dev/ttys002'},
  }), {});

  const normalTp = writeTranscript(normalSid, [
    {type: 'USER_INPUT', content: '<USER_REQUEST>\n你好\n</USER_REQUEST>'},
    {type: 'PLANNER_RESPONSE', content: '你好！有什么可以帮你的？'},
  ]);

  await handleHookEvent({
    hookEventName: 'PreInvocation',
    conversationId: normalSid,
    cwd: home,
    pid: process.pid,
    loc: {tty: '/dev/ttys002'},
    lastUserInput: '你好',
    transcriptPath: normalTp,
    invocationNum: 0,
  });
  await handleHookEvent({
    hookEventName: 'Stop',
    conversationId: normalSid,
    cwd: home,
    pid: process.pid,
    loc: {tty: '/dev/ttys002'},
    transcriptPath: normalTp,
    fullyIdle: true,
  });

  const pushed = popSent().filter((m) => typeof m === 'string');
  assert.equal(pushed.length, 1);
  assert.match(pushed[0], /你好！有什么可以帮你的？/);
});

test.after(() => fs.rmSync(home, {recursive: true, force: true}));
