/**
 * SWALLOW_TRACE_V1（m15797）：全项目有 140 多处 `} catch {}`，都是「失败也别影响主流程」
 * 的有意静默。问题不在静默本身，而在于出问题时**一点痕迹都没有** ——
 * 比如面板白屏、某条出口永远不亮，日志里什么都看不到。
 *
 * 这里给这类 catch 一个统一出口：
 *   - 默认什么都不做（零副作用、零 IO），行为与 `catch {}` 完全一致；
 *   - 设 `DSH_EAGENT_DEBUG=1` 时，把异常追加到 /tmp/eagent-swallowed.log。
 *
 * 只在排查现场才开，不要长期打开（里面有 URL、路径，可能带敏感信息）。
 */
import fs from 'node:fs';

const DEBUG = /^(1|true|yes|on)$/i.test(String(process.env.DSH_EAGENT_DEBUG || ''));
const LOG_PATH = '/tmp/eagent-swallowed.log';
let broken = false;

/** 吞掉一个异常。where 用来定位（文件:函数 或 功能名）。 */
export function swallow(e, where = '') {
  if (!DEBUG || broken) return;
  try {
    const msg = e && (e.stack || e.message) ? String(e.stack || e.message) : String(e);
    fs.appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${where} :: ${msg.split('\n')[0]}\n`, 'utf8');
  } catch { broken = true; /* 连日志都写不了就别写了，避免死循环 */ }
}
