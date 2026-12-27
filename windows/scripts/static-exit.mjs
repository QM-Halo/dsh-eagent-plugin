#!/usr/bin/env node
// 静态出口登记工具：把外部 socks（例如 ssh -L 转发进来的远端 usque）加进池子。
//
// 用法：
//   node scripts/static-exit.mjs ls
//   node scripts/static-exit.mjs add 28150 校园服务器 "ssh -L 28150:127.0.0.1:29080"
//   node scripts/static-exit.mjs rm 28150
//   node scripts/static-exit.mjs ping 28150
import process from 'node:process';
import {
  readStaticExits, addStaticExit, removeStaticExit, pingStaticExit,
} from '../lib/warp-egress.js';

const [cmd, ...args] = process.argv.slice(2);

const usage = () => {
  console.log(`用法:
  ls
  add <port> [label] [note]
  rm <port>
  ping <port>`);
};

if (!cmd || cmd === 'ls' || cmd === 'list') {
  const list = readStaticExits();
  if (!list.length) console.log('（还没有登记静态出口）');
  else for (const x of list) console.log(`${x.port}\t${x.label || '-'}\t${x.note || ''}`);
} else if (cmd === 'add') {
  const port = Number(args[0]);
  const r = addStaticExit(port, args[1] || '', args[2] || '');
  if (!r.ok) { console.log('失败：' + r.error); process.exit(1); }
  console.log(`已登记 ${port}`);
  console.log('探活：' + ((await pingStaticExit(port)) ? '在听' : '不通（隧道没连？）'));
} else if (cmd === 'rm' || cmd === 'remove') {
  const port = Number(args[0]);
  console.log(removeStaticExit(port) ? `已移除 ${port}` : `没有 ${port} 这条登记`);
} else if (cmd === 'ping') {
  const port = Number(args[0]);
  console.log((await pingStaticExit(port)) ? `${port} 在听` : `${port} 不通`);
} else {
  usage();
}
