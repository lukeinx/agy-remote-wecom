import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {EventEmitter} from 'node:events';
import {AcpClient, configOf} from '../daemon/acp.mjs';
import {userText, turns, lastAnswer, artifacts} from '../daemon/transcript.mjs';
import {injectKind} from '../daemon/terminals.mjs';
import {splitMarkdown, disabledSelectionCard, selectedIds, messageParts} from '../daemon/wecom.mjs';

test('transcript parsing extracts user request, turns, and artifacts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tr-'));
  const artDir = path.join(tmp, 'brain');
  fs.mkdirSync(artDir, {recursive: true});
  const reportFile = path.join(artDir, 'report.md');
  fs.writeFileSync(reportFile, '# Report\n');

  const steps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n帮我写个报告\n</USER_REQUEST>\n<ADDITIONAL_METADATA>...</ADDITIONAL_METADATA>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      content: '',
      tool_calls: [{name: 'write_file', args: {Path: reportFile, Content: '# Report'}}],
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      content: `已完成报告：[report.md](file://${reportFile})`,
    },
  ];

  assert.equal(userText(steps[0].content), '帮我写个报告');
  const allTurns = turns(steps);
  assert.equal(allTurns.length, 1);
  assert.equal(allTurns[0].question, '帮我写个报告');
  assert.match(allTurns[0].answer, /已完成报告/);
  assert.equal(lastAnswer(steps).question, '帮我写个报告');

  const arts = artifacts(steps, {artifactDir: artDir, home: tmp});
  assert.equal(arts.length, 1);
  assert.equal(arts[0].name, 'report.md');
  fs.rmSync(tmp, {recursive: true, force: true});
});

test('artifacts expand media/archive formats while preventing read-only, input, old, and scratch false positives', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-art-fp-'));
  const artDir = path.join(tmp, 'brain');
  const outDir = path.join(tmp, 'exports');
  const scratchDir = path.join(tmp, 'scratch');
  const nmDir = path.join(tmp, 'node_modules', 'pkg');
  for (const d of [artDir, outDir, scratchDir, nmDir]) fs.mkdirSync(d, {recursive: true});

  const now = Date.now();
  const sessionStartIso = new Date(now - 2000).toISOString();
  const oldTime = new Date(now - 3600_000);

  // Valid newly generated artifacts
  const outJpg = path.join(outDir, 'final-photo.jpg');
  const outMp4 = path.join(outDir, 'demo-clip.mp4');
  const outCsv = path.join(outDir, 'summary.csv');
  const brainWebp = path.join(artDir, 'render.webp');
  fs.writeFileSync(outJpg, 'jpg-bytes');
  fs.writeFileSync(outMp4, 'mp4-bytes');
  fs.writeFileSync(outCsv, 'a,b\n1,2\n');
  fs.writeFileSync(brainWebp, 'webp-bytes');

  // False-positive traps:
  const readOnlyPdf = path.join(outDir, 'spec-read-only.pdf');
  const userInputJpg = path.join(outDir, 'user-upload.jpg');
  const oldInspectedZip = path.join(outDir, 'old-archive.zip');
  const scratchJpg = path.join(scratchDir, 'debug-crop.jpg');
  const nmMd = path.join(nmDir, 'README.md');
  const configJson = path.join(outDir, 'config.json');
  const emptyPng = path.join(outDir, 'empty.png');
  for (const f of [readOnlyPdf, userInputJpg, oldInspectedZip, scratchJpg, nmMd, configJson]) {
    fs.writeFileSync(f, 'non-empty');
  }
  fs.writeFileSync(emptyPng, '');
  fs.utimesSync(oldInspectedZip, oldTime, oldTime);

  const steps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      created_at: sessionStartIso,
      content: `<USER_REQUEST>帮我修图 ${userInputJpg}</USER_REQUEST>`,
      media: [{mime_type: 'image/jpeg', uri: userInputJpg}],
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: sessionStartIso,
      content: '',
      tool_calls: [
        {name: 'read_file', args: {Path: readOnlyPdf}},
        {name: 'read_file', args: {Path: nmMd}},
      ],
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now).toISOString(),
      content: '',
      tool_calls: [
        {
          name: 'run_command',
          args: {CommandLine: `python3 edit.py ${userInputJpg} ${oldInspectedZip} ${scratchJpg} && touch ${outJpg} ${outMp4} ${configJson} ${emptyPng}`},
        },
        {name: 'write_file', args: {Path: outCsv, Content: 'a,b\n1,2\n'}},
      ],
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now).toISOString(),
      content: [
        `成片：[final-photo.jpg](file://${outJpg})`,
        `视频：[demo-clip.mp4](file://${outMp4})`,
        `读取参考：[spec-read-only.pdf](file://${readOnlyPdf})`,
        `原图：[user-upload.jpg](file://${userInputJpg})`,
        `旧包：[old-archive.zip](file://${oldInspectedZip})`,
        `中间图：[debug-crop.jpg](file://${scratchJpg})`,
        `配置：[config.json](file://${configJson})`,
        `空图：[empty.png](file://${emptyPng})`,
      ].join('\n'),
    },
  ];

  const arts = artifacts(steps, {artifactDir: artDir, home: tmp});
  const names = arts.map((a) => a.name).sort();
  assert.deepEqual(names, ['demo-clip.mp4', 'final-photo.jpg', 'render.webp', 'summary.csv']);
  fs.rmSync(tmp, {recursive: true, force: true});
});

test('AcpClient handles initialize, session/update, and session/request_permission', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const fakeProc = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    kill() { this.emit('exit', 0, null); },
  });

  stdin.setEncoding('utf8');
  let inBuf = '';
  stdin.on('data', (chunk) => {
    inBuf += chunk;
    let i;
    while ((i = inBuf.indexOf('\n')) >= 0) {
      const line = inBuf.slice(0, i).trim();
      inBuf = inBuf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        stdout.write(JSON.stringify({jsonrpc: '2.0', id: msg.id, result: {protocolVersion: 1}}) + '\n');
      } else if (msg.method === 'session/new') {
        stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-1',
            configOptions: [{id: 'model', currentValue: 'gemini-4-argon', options: [{value: 'gemini-4-argon', name: 'Argon'}]}],
          },
        }) + '\n');
        // Push an update and a permission request
        stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {sessionId: 'sess-1', update: {sessionUpdate: 'session_info_update', title: '测试标题'}},
        }) + '\n');
        stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'session/request_permission',
          params: {sessionId: 'sess-1', options: [{optionId: 'allow_once', kind: 'allow_once', name: 'Allow once'}]},
        }) + '\n');
      }
    }
  });

  const client = new AcpClient({spawnFn: () => fakeProc});
  const updates = [];
  let permOutcome = null;
  stdin.on('data', (chunk) => {
    for (const l of chunk.split('\n').filter(Boolean)) {
      const m = JSON.parse(l);
      if (m.id === 99 && m.result) permOutcome = m.result.outcome;
    }
  });
  client.on('update', (sid, u) => updates.push({sid, u}));
  client.on('permission', (params, respond) => {
    respond({outcome: 'selected', optionId: params.options[0].optionId});
  });

  await client.start();
  const s = await client.call('session/new', {cwd: '/tmp', mcpServers: []});
  assert.equal(s.sessionId, 'sess-1');
  assert.equal(configOf(s.configOptions, 'model').currentValue, 'gemini-4-argon');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].u.title, '测试标题');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(permOutcome, {outcome: 'selected', optionId: 'allow_once'});
  client.stop();
});

test('terminal injectKind detection', () => {
  assert.equal(injectKind({tmuxPane: '%1'}, 'linux'), 'tmux');
  assert.equal(injectKind({weztermPane: '2'}, 'linux'), 'wezterm');
  assert.equal(injectKind({kittyWindow: '3'}, 'linux'), 'kitty');
  assert.equal(injectKind({tty: '/dev/ttys001', termProgram: 'ghostty'}, 'darwin'), 'ghostty');
  assert.equal(injectKind({tty: '/dev/pts/1', termProgram: 'ghostty'}, 'linux'), null);
  assert.equal(injectKind({tty: '/dev/ttys001', termProgram: 'ghostty', cmuxSurface: 's1'}, 'darwin'), 'cmux');
  assert.equal(injectKind({tty: '/dev/ttys002', termProgram: 'iTerm.app'}, 'darwin'), 'iterm');
  assert.equal(injectKind({tty: '/dev/pts/2', termProgram: 'iTerm.app'}, 'linux'), null);
  assert.equal(injectKind({tty: '/dev/ttys003', termProgram: 'Apple_Terminal'}, 'darwin'), null);
});

test('wecom helpers: splitMarkdown, messageParts, disabledSelectionCard', () => {
  const parts = splitMarkdown('a'.repeat(25000), 20000);
  assert.equal(parts.length, 2);
  const mp = messageParts({
    msgtype: 'mixed',
    mixed: {msg_item: [{msgtype: 'text', text: {content: 'hello'}}, {msgtype: 'image', image: {url: 'https://a/b'}}]},
  });
  assert.equal(mp.text, 'hello');
  assert.equal(mp.media.length, 1);
  const locked = disabledSelectionCard({template_card_event: {task_id: 't1', selected_items: [{option_ids: ['o1']}]}}, null);
  assert.equal(locked.checkbox.disable, true);
  assert.deepEqual(selectedIds({template_card_event: {selected_items: [{option_ids: ['o1']}]}}), ['o1']);
});
