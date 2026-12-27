/** 轻量日志：按天落盘 + 控制台。 */

import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';

export function expandHome(p) {
  if (typeof p !== 'string' || p.length === 0) return p;
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homedir(), p.slice(2));
  return p;
}

export function createLog(options = {}) {
  const dir = options.dir === undefined || options.dir === '' ? null : expandHome(options.dir);
  if (dir !== null) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      // 目录建不起来就退化成纯控制台日志，不阻断插件加载。
    }
  }

  const write = (level, message) => {
    const line = `[${new Date().toISOString()}] [${level}] ${message}\n`;
    if (dir !== null) {
      try {
        fs.appendFileSync(path.join(dir, `opencode-${new Date().toISOString().slice(0, 10)}.log`), line, 'utf8');
      } catch {
        // 写盘失败只影响日志，不影响主流程。
      }
    }
    if (level === 'error') console.error(line.trimEnd());
    else if (level === 'warn') console.warn(line.trimEnd());
    else console.log(line.trimEnd());
  };

  return {
    info: (message) => write('info', String(message)),
    warn: (message) => write('warn', String(message)),
    error: (message) => write('error', String(message)),
  };
}
