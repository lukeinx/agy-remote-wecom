#!/usr/bin/env node
// Linux 环境自检：确认 systemd 用户实例、agy、Node 版本与生成的 unit 是否符合预期。
// 用法：node scripts/check-linux.mjs
import {execFileSync} from 'node:child_process';
import {serviceBackend, unitFile, SERVICE_FILE, SYSTEMD_UNIT} from '../daemon/service.mjs';

const rows = [];
const add = (name, ok, detail) => rows.push({name, ok, detail});
const run = (bin, args) => {
  try {return {ok: true, out: execFileSync(bin, args, {encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe']}).trim()};}
  catch (e) {return {ok: false, out: String(e?.stderr || e?.message || '').trim().split('\n')[0]};}
};

const node = process.versions.node;
add('平台', process.platform === 'linux', `${process.platform} (${process.arch})`);
add('Node.js ≥ 22', Number(node.split('.')[0]) >= 22, `v${node}`);
add('服务管理器', serviceBackend() === 'systemd', String(serviceBackend()));

const sys = run('systemctl', ['--user', 'show-environment']);
add('systemd 用户实例', sys.ok, sys.ok ? '可用' : sys.out || '不可用（容器环境请用 agy-remote run）');
add('linger（未登录常驻）', true, '可选：loginctl enable-linger $USER');

const agy = run('agy', ['--version']);
add('Antigravity CLI (agy)', agy.ok, agy.ok ? agy.out : '未安装：curl -fsSL https://antigravity.google/cli/install.sh | bash');

const unit = unitFile();
add('unit 可生成', unit.includes('[Service]') && unit.includes('ExecStart='), SERVICE_FILE);

for (const r of rows) console.log(`${r.ok ? '✔' : '✖'} ${r.name}：${r.detail}`);
const failed = rows.filter(r => !r.ok);
if (failed.length) {
  console.log(`\n${failed.length} 项需要处理。systemd 不可用时用 \`agy-remote run\` 前台常驻。`);
  process.exitCode = 1;
} else {
  console.log(`\n环境就绪：\`agy-remote start\` 会写 ${SERVICE_FILE} 并 enable --now ${SYSTEMD_UNIT}。`);
}
