import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-resume-title-'));
const annDir = path.join(home, 'annotations');
fs.mkdirSync(annDir, {recursive: true});
process.env.AGY_REMOTE_HOME = home;
process.env.AGY_REMOTE_NO_LISTEN = '1';
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
  agyDataDir: home,
  tabTitle: {enabled: false, model: '', thinking: 'off'},
}));

const {
  transport,
  handleHookEvent,
  handleAttachEvent,
  targets,
} = await import('../daemon/daemon.mjs');
const {
  readAnnotationTitle,
  syncSummaryDbTitle,
  saveTitleEntry,
} = await import('../daemon/naming.mjs');

transport.send = async () => {};

test('readAnnotationTitle parses plain and escaped titles', () => {
  const sid1 = 'ann-plain';
  fs.writeFileSync(path.join(annDir, `${sid1}.pbtxt`), 'title:"中文会话标题"\nplan_execute:true\n');
  assert.equal(readAnnotationTitle(home, sid1), '中文会话标题');

  const sid2 = 'ann-escaped';
  fs.writeFileSync(path.join(annDir, `${sid2}.pbtxt`), 'title:"带\\"引号\\"与\\\\反斜杠"\n');
  assert.equal(readAnnotationTitle(home, sid2), '带"引号"与\\反斜杠');

  assert.equal(readAnnotationTitle(home, 'non-existent-id'), '');
});

test('syncSummaryDbTitle calls ConversationService/UpdateConversation and updates pbtxt', async () => {
  const sid = 'sync-ls-1';
  fs.writeFileSync(path.join(annDir, `${sid}.pbtxt`), 'title:"Old Auto Summary"\nplan_execute:true\n');

  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({url, init});
    return {ok: true, json: async () => ({})};
  };

  syncSummaryDbTitle(home, sid, '新中文标题', {
    lsAddress: '127.0.0.1:56917',
    csrfToken: 'csrf-token-123',
    fetchImpl: mockFetch,
  });

  await new Promise((r) => setImmediate(r));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:56917/product.v1.ConversationService/UpdateConversation');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Connect-Protocol-Version'], '1');
  assert.equal(calls[0].init.headers['x-antigravity-csrf-token'], 'csrf-token-123');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    conversationId: sid,
    annotations: {title: '新中文标题'},
  });
  assert.equal(readAnnotationTitle(home, sid), '新中文标题');
});

test('handleAttachEvent with syncTab promotes resumed session, repairs pbtxt, and demotes previous tui on same terminal', async () => {
  const oldSid = 'old-tab-session';
  const resumeSid = 'resumed-history-session';
  const fallbackSid = 'fallback-ann-only';

  await handleHookEvent({
    conversationId: oldSid,
    hookEventName: 'SessionStart',
    cwd: home,
    pid: process.pid,
    loc: {tty: '/dev/ttys999'},
  });
  assert.equal(targets.get(oldSid)?.kind, 'tui');

  saveTitleEntry(resumeSid, '照片转3D打印最佳实践', 'auto');
  fs.writeFileSync(path.join(annDir, `${resumeSid}.pbtxt`), 'title:"Photo to 3D Printing Pipeline Best Practices"\n');

  const res1 = await handleAttachEvent({
    conversationId: resumeSid,
    pid: process.pid,
    loc: {tty: '/dev/ttys999'},
    cwd: home,
    syncTab: true,
    lsAddress: '127.0.0.1:59999',
    csrfToken: 'tok-abc',
  });

  assert.deepEqual(res1, {
    ok: true,
    action: 'attached',
    title: '照片转3D打印最佳实践',
  });
  assert.equal(targets.get(resumeSid)?.kind, 'tui');
  assert.equal(targets.get(resumeSid)?.customName, '照片转3D打印最佳实践');
  assert.equal(targets.get(resumeSid)?.lsAddress, '127.0.0.1:59999');
  assert.equal(targets.get(resumeSid)?.csrfToken, 'tok-abc');
  assert.equal(readAnnotationTitle(home, resumeSid), '照片转3D打印最佳实践');

  assert.equal(targets.get(oldSid)?.kind, 'history');
  assert.equal(targets.get(oldSid)?.pid, 0);

  fs.writeFileSync(path.join(annDir, `${fallbackSid}.pbtxt`), 'title:"仅Pbtxt里的标题"\n');
  const res2 = await handleAttachEvent({
    conversationId: fallbackSid,
    pid: process.pid,
    loc: {tty: '/dev/ttys999'},
    cwd: home,
    syncTab: true,
  });

  assert.deepEqual(res2, {
    ok: true,
    action: 'attached',
    title: '仅Pbtxt里的标题',
  });
  assert.equal(targets.get(fallbackSid)?.name, '仅Pbtxt里的标题');
  assert.equal(targets.get(fallbackSid)?.customName, '');
  assert.equal(targets.get(resumeSid)?.kind, 'history');
});
