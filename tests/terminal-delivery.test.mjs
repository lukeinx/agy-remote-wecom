import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-terminal-'));
const commandLog = path.join(home, 'commands.jsonl');
const failFlag = path.join(home, 'fail');
fs.mkdirSync(path.join(home, 'bin'));
fs.writeFileSync(path.join(home, 'bin', 'tmux'), `#!${process.execPath}\nimport fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(commandLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nprocess.exit(fs.existsSync(${JSON.stringify(failFlag)}) ? 1 : 0);\n`, {mode: 0o755});
process.env.PATH = path.join(home, 'bin') + path.delimiter + process.env.PATH;
process.env.AGY_REMOTE_HOME = home;
process.env.AGY_REMOTE_NO_LISTEN = '1';
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({agyDataDir: home, tabTitleEnabled: false}));
const {handleCommand, handleHookEvent, buildLsCard, acp, transport, setTerminalWatchTimingForTest} = await import('../daemon/daemon.mjs');
const {writeNamingPref} = await import('../daemon/naming.mjs');
writeNamingPref({enabled: false, model: '', source: 'off'});
const sent = [];
transport.send = async (msg) => {sent.push(msg);};
acp.start = async () => {throw new Error('must not start ACP for terminal delivery');};
acp.call = async () => {throw new Error('must not call ACP for terminal delivery');};
const events = (id, event) => handleHookEvent({conversationId: id, hookEventName: event, cwd: home, pid: process.pid, loc: {tmuxPane: '%test-only'}});
const commands = () => fs.existsSync(commandLog) ? fs.readFileSync(commandLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
async function waitFor(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('fake terminal did not receive expected command');
}
async function select(id) {
  await events(id, 'SessionStart');
  buildLsCard([{sessionId: id, label: () => id}]);
  await handleCommand('select 1');
  await handleCommand(`name ${id}`);
}

test('messages arriving before terminal acknowledgment queue instead of injecting concurrently', async () => {
  await select('terminal-delivery');
  const first = handleCommand('first message');
  await waitFor(() => commands().some((c) => c.at(-1) === 'Enter'));
  const queued = await handleCommand('second message');
  assert.match(queued, /已排队/);
  assert.equal(commands().filter((c) => c.includes('-l')).length, 1);
  await events('terminal-delivery', 'PreInvocation');
  await events('terminal-delivery', 'Stop');
  assert.match(await first, /无文本输出/);
  await waitFor(() => commands().filter((c) => c.at(-1) === 'Enter').length === 2);
  await events('terminal-delivery', 'PreInvocation');
  await events('terminal-delivery', 'Stop');
  assert.ok(sent.some((m) => typeof m === 'string' && /任务完成/.test(m)));
});

test('terminal injection failure keeps attachments unaccepted and never starts ACP', async () => {
  await select('terminal-failure');
  fs.writeFileSync(failFlag, '1');
  const ack = {media: false};
  const status = await handleCommand('status');
  const reply = await handleCommand('try this', [{path: '/tmp/test-input.txt'}], ack, {quote: status.split('\n')[0]});
  assert.match(reply, /终端投递失败/);
  assert.equal(ack.media, false);
  fs.unlinkSync(failFlag);
});

test('active prior turn in transcript defers acceptance timeout until PreInvocation arrives', async () => {
  setTerminalWatchTimingForTest({acceptTimeoutMs: 60, pollMs: 15, busyGraceMs: 600, settleQuietMs: 40});
  try {
    sent.length = 0;
    const sid = 'terminal-prior-active';
    const tp = path.join(home, 'brain', sid, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(tp), {recursive: true});
    fs.writeFileSync(tp, [
      {type: 'USER_INPUT', status: 'DONE', content: '上一轮任务'},
      {type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{name: 'run_command'}]},
    ].map((x) => JSON.stringify(x)).join('\n') + '\n');
    await handleHookEvent({conversationId: sid, hookEventName: 'SessionStart', cwd: home, pid: process.pid, loc: {tmuxPane: '%test-only'}, transcriptPath: tp});
    buildLsCard([{sessionId: sid, label: () => sid}]);
    await handleCommand('select 1');

    const p = handleCommand('新消息等待排队');
    await waitFor(() => commands().some((c) => c.includes('新消息等待排队')));
    // Wait past acceptTimeoutMs (60ms) while keeping transcript mtime fresh
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(sent.some((m) => typeof m === 'string' && /终端未确认收到消息/.test(m)), false);

    // Prior turn finishes and new turn starts via PreInvocation + Stop
    fs.appendFileSync(tp, JSON.stringify({type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n新消息等待排队\n</USER_REQUEST>'}) + '\n');
    await handleHookEvent({conversationId: sid, hookEventName: 'PreInvocation', cwd: home, pid: process.pid, loc: {tmuxPane: '%test-only'}, transcriptPath: tp});
    fs.appendFileSync(tp, JSON.stringify({type: 'PLANNER_RESPONSE', status: 'DONE', content: '排队轮次已完成'}) + '\n');
    await handleHookEvent({conversationId: sid, hookEventName: 'Stop', cwd: home, pid: process.pid, loc: {tmuxPane: '%test-only'}, transcriptPath: tp});

    const reply = await p;
    assert.match(reply, /排队轮次已完成/);
    assert.equal(sent.some((m) => typeof m === 'string' && /终端未确认收到消息/.test(m)), false);
  } finally {
    setTerminalWatchTimingForTest(null);
  }
});

test('new USER_INPUT in transcript without hooks promotes run and settles on quiet terminal answer', async () => {
  setTerminalWatchTimingForTest({acceptTimeoutMs: 60, pollMs: 15, busyGraceMs: 600, settleQuietMs: 40});
  try {
    sent.length = 0;
    const sid = 'terminal-transcript-fallback';
    const tp = path.join(home, 'brain', sid, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(tp), {recursive: true});
    fs.writeFileSync(tp, JSON.stringify({type: 'USER_INPUT', status: 'DONE', content: '旧问题'}) + '\n');
    await handleHookEvent({conversationId: sid, hookEventName: 'SessionStart', cwd: home, pid: process.pid, loc: {tmuxPane: '%test-only'}, transcriptPath: tp});
    buildLsCard([{sessionId: sid, label: () => sid}]);
    await handleCommand('select 1');

    const p = handleCommand('无hook回传测试');
    await waitFor(() => commands().some((c) => c.includes('无hook回传测试')));
    // No PreInvocation hook arrives; agy writes new USER_INPUT and later final PLANNER_RESPONSE
    fs.appendFileSync(tp, JSON.stringify({type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n无hook回传测试\n</USER_REQUEST>'}) + '\n');
    await new Promise((r) => setTimeout(r, 40));
    fs.appendFileSync(tp, JSON.stringify({type: 'PLANNER_RESPONSE', status: 'DONE', content: '兜底回传成功'}) + '\n');

    const reply = await p;
    assert.match(reply, /兜底回传成功/);
    assert.equal(sent.some((m) => typeof m === 'string' && /终端未确认收到消息/.test(m)), false);
  } finally {
    setTerminalWatchTimingForTest(null);
  }
});

test('silent terminal with no hook and no transcript activity reports unconfirmed failure', async () => {
  setTerminalWatchTimingForTest({acceptTimeoutMs: 50, pollMs: 15, busyGraceMs: 300, settleQuietMs: 30});
  try {
    sent.length = 0;
    await select('terminal-silent');
    const reply = await handleCommand('无人响应');
    assert.match(reply, /终端未确认收到消息/);
  } finally {
    setTerminalWatchTimingForTest(null);
  }
});

test.after(() => fs.rmSync(home, {recursive: true, force: true}));

test('transcript activity cache handles partial UTF-8, append, rewrite and truncate', async () => {
  const {inspectTranscriptActivity} = await import('../daemon/transcript.mjs');
  const transcriptPath = path.join(home, 'activity.jsonl');
  const cache = {};
  const read = () => inspectTranscriptActivity(home, 'test', {transcriptPath, cache, baselineSteps: 0});
  const user = JSON.stringify({type:'USER_INPUT', content:'输入'}) + '\n';
  const answer = Buffer.from(JSON.stringify({type:'PLANNER_RESPONSE', status:'DONE', content:'结论'}));
  fs.writeFileSync(transcriptPath, user);
  fs.appendFileSync(transcriptPath, answer.subarray(0,-4));
  assert.equal(read().stepCount, 1);
  fs.appendFileSync(transcriptPath, answer.subarray(-4));
  assert.equal(read().isTerminalAnswer, true);
  assert.equal(read().stepCount, 2);
  fs.writeFileSync(transcriptPath, JSON.stringify({type:'SYSTEM_MESSAGE',content:'x'.repeat(220)}) + '\n');
  assert.equal(read().hasNewUserInput, false);
  fs.truncateSync(transcriptPath);
  assert.equal(read().stepCount, 0);
});
