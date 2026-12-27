/**
 * EAgent 工具执行器 —— 与 YaoGaoChaoLe/EAgent 的 ```EAgent 代码块协议等价。
 *
 * 网页里的模型输出形如：
 *   ```EAgent
 *   # EAgent_ps/识别头_完全保留本行注释
 *   ...powershell...
 *   # EAgent_ps/识别头尾_完全保留本行注释
 *   ```
 * 本模块负责：解析代码块 → 识别工具 → 在本机执行 → 返回文本结果给网页。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

let TMP_DIR = path.join(os.tmpdir(), 'dsh-eagent');
try { fs.mkdirSync(TMP_DIR, { recursive: true }); } catch { /* ignore */ }/*AG8*/if(/android/.test(process.platform)){let w=true;try{fs.accessSync(TMP_DIR,fs.constants.W_OK);}catch(e){w=false;}if(!w){const px=process.env.PREFIX||process.env.DSH_HOME||path.join(os.homedir(),'.dsh');const alt=path.join(px,`tmp`,`dsh-eagent`);try{fs.mkdirSync(alt,{recursive:true});TMP_DIR=alt;}catch(e){}}}

const HEAD_RE = /^#\s*EAgent_([A-Za-z0-9_]+?)\s*[\/_]\s*识别头/;
const TAIL_RE = /^#\s*EAgent_[A-Za-z0-9_]+?\s*[\/_]\s*识别头尾/;
// EAGENT_DSH_ALIAS_V1：system-prompt 历史版本教过 ````EAgent_dsh` 围栏（旧格式），
// 但 FENCE_RE 只认 `EAgent` 后跟空格/换行，`EAgent_dsh` 的 `_dsh` 不匹配 → 旧格式
// 是死格式、不被执行。这里加 `(?:_dsh)?` 让 `EAgent_dsh` 也走同一解析（兼容老模型
// 还在照旧格式输出），新格式统一用 eagent_tool。
const FENCE_RE = /```[ \t]*EAgent(?:_dsh)?[ \t]*\r?\n([\s\S]*?)```/g;

// CODE_FENCE_CALLABLE_V1：有些模型不爱写 eagent_tool JSON，直接写「运行代码」围栏
//（execute_sandbox_code / run_code / python / bash / shell / cmd / powershell 等）。
// 这些围栏也当工具调用执行：python 族→py、bash 族→sh、cmd/powershell 族→ps。
const CODE_FENCE_RE = /```[ \t]*(execute_sandbox_code|run_code|python3?|bash|shell|sh|zsh|cmd|bat|powershell|ps1)\b[^\n]*\r?\n([\s\S]*?)```/g;
const CODE_FENCE_TOOL = {
  execute_sandbox_code: 'py', run_code: 'py', python: 'py', python3: 'py',
  bash: 'sh', shell: 'ps', sh: 'sh', zsh: 'sh',
  cmd: 'ps', bat: 'ps', powershell: 'ps', ps1: 'ps',
};/*AG6*/if(/android/.test(process.platform)){CODE_FENCE_TOOL.cmd=`sh`;CODE_FENCE_TOOL.bat=`sh`;CODE_FENCE_TOOL.powershell=`sh`;CODE_FENCE_TOOL.ps1=`sh`;}

/** 扫描「直接写代码」围栏，返回与 parseEAgentBlocks 同构的块。 */
function parseCodeFenceBlocks(text) {
  const out = [];
  if (typeof text !== 'string' || !text) return out;
  CODE_FENCE_RE.lastIndex = 0;
  let m;
  while ((m = CODE_FENCE_RE.exec(text)) !== null) {
    const lang = String(m[1]).toLowerCase();
    const tool = CODE_FENCE_TOOL[lang];
    if (!tool) continue;
    const body = m[2].replace(/\r\n/g, '\n').replace(/\s+$/, '');
    out.push({ tool, body, lines: body.split('\n'), headIdx: -1, raw: m[0], codeFence: true });
  }
  return out;
}

/** 从一段助手回复里取出所有 ```EAgent 代码块。 */
export function parseEAgentBlocks(text) {
  const out = [];
  if (typeof text !== 'string' || !text) return out;
  FENCE_RE.lastIndex = 0;
  let m;
  while ((m = FENCE_RE.exec(text)) !== null) {
    const body = m[1].replace(/\r\n/g, '\n').replace(/\s+$/, '');
    const lines = body.split('\n');
    let tool = '';
    let headIdx = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const mm = HEAD_RE.exec(lines[i].trim());
      if (mm) { tool = mm[1]; headIdx = i; break; }
    }
    // 没有识别头时，按内容退化识别
    if (!tool) {
      if (/^\s*ac\(\)\s*$/m.test(body)) tool = 'ac';
      else {
        try {
          const parsed = JSON.parse(body.trim());
          if (parsed && typeof parsed === 'object' && parsed.tool) {
            // EAgent_dsh 代码块：体内就是 {"tool":...,"arguments":...}
            // 本地工具（如 modlens_read_image）保留原名，走 runTool() 而非 callDshTool()
            tool = LOCAL_TOOLS.has(String(parsed.tool)) ? String(parsed.tool) : 'dsh';
          }
        } catch { /* body 不是 JSON，不处理 */ }
      }
    }
    out.push({ tool, body, lines, headIdx, raw: m[0] });
  }
  // CODE_FENCE_CALLABLE_V1：合并「直接写代码」围栏，让 ```python/```bash 等也能触发执行。
  for (const cb of parseCodeFenceBlocks(text)) out.push(cb);
  return out;
}

export { parseProtocolCalls as parsePlainToolCalls } from './tool-protocol.js';

const LOCAL_TOOLS = new Set([
  'modlens_read_image', 'file_read', 'file_write', 'file_list', 'web_fetch', 'shell', 'cmd',
]);

/** 去掉识别头/尾注释后的正文。 */
export function payloadOf(block) {
  const lines = block.lines.slice();
  const kept = lines.filter((l) => {
    const t = l.trim();
    if (HEAD_RE.test(t)) return false;
    if (TAIL_RE.test(t)) return false;
    return true;
  });
  return kept.join('\n').trim();
}

/* ------------------------------ 进程 ------------------------------ */

function spawnCapture(file, args, opts) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    const finish = (code, extra) => {
      if (done) return;
      done = true;
      resolve({ code, out, err, ...(extra || {}) });
    };
    let child;
    try {
      child = spawn(file, args, {
        cwd: opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : process.cwd(),
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        windowsHide: opts.hide !== false,
        stdio: ['ignore', 'pipe', 'pipe'],
        signal: opts.signal,
      });
    } catch (e) {
      resolve({ code: -1, out: '', err: `spawn 失败: ${e.message}` });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(-2, { timedOut: true });
    }, opts.timeoutMs || 180000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; if (out.length > 400000) out = out.slice(-400000); });
    child.stderr.on('data', (d) => { err += d; if (err.length > 200000) err = err.slice(-200000); });
    child.on('error', (e) => { clearTimeout(timer); finish(-1, { err: err + e.message }); });
    child.on('close', (code) => { clearTimeout(timer); finish(code); });
  });
}

function psExe() {
  return process.env.EAGENT_PS || 'powershell.exe';
}

/** 在全新 PowerShell 进程里执行脚本（与 EAgent 行为一致：不保留变量/目录）。 */
export async function runPowerShell(script, opts) {/*AG5*/if(/android/.test(process.platform)){const o=opts||{};const NL=String.fromCharCode(10);const r2=await spawnCapture(`bash`,[`-c`,script],{cwd:o.cwd,hide:true,timeoutMs:o.timeoutMs||180000,signal:o.signal});let t2=(r2.out||``).trim();const e2=(r2.err||``).trim();if(e2)t2+=NL+`[stderr]`+NL+e2;if(r2.timedOut)t2+=NL+`[timeout]`;if(r2.code!==0&&r2.code!==undefined)t2+=NL+`[exit `+r2.code+`]`;if(!t2)t2=`(no output)`;if(t2.length>20000)t2=t2.slice(0,20000)+NL+`...[truncated]`;return{text:t2,code:r2.code,scriptPath:``};}
  const o = opts || {};
  const name = `ps_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const file = path.join(TMP_DIR, `${name}.ps1`);
  // PowerShell 5.1 读没有 BOM 的 UTF-8 脚本会按 ANSI 解码：只要脚本里有中文注释，
  // 整个脚本就可能静默失效（现象是「退出码 0、零输出」）。所以必须写 BOM。
  // 顺带把控制台输出编码设成 UTF8，否则中文结果读回来是乱码。
  const prelude = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\r\n';
  fs.writeFileSync(file, `\uFEFF${prelude}${script}`, 'utf8');
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass'];
  if (o.hide) args.push('-WindowStyle', 'Hidden');
  args.push('-File', file);
  const r = await spawnCapture(psExe(), args, { cwd: o.cwd, hide: o.hide !== false, timeoutMs: o.timeoutMs || 180000, signal: o.signal });
  const text = formatScriptOutput(r, o.timeoutMs);
  return { text, code: r.code, scriptPath: file };
}

/* --------------------------- 各工具实现 --------------------------- */

/** SCRIPT_OUT_ONE_V1（m15797）：powershell / python / bash 三个执行器各自抄了一遍
 *  「拼 stderr → 标超时 → 标退出码 → 空输出占位 → 20K 截断」，改一处容易漏。
 *  合成一个，三个执行器都调它。 */
function formatScriptOutput(r, timeoutMs) {
  const ms = timeoutMs || 180000;
  let text = (r.out || '').trim();
  const err = (r.err || '').trim();
  if (err) text += (text ? '\n' : '') + `[stderr]\n${err}`;
  if (r.timedOut) text += `${text ? '\n' : ''}[超时] 脚本超过 ${Math.round(ms / 1000)} 秒被终止`;
  if (r.code !== 0 && r.code !== undefined) text += `${text ? '\n' : ''}[退出码 ${r.code}]`;
  if (!text) text = '(无输出)';
  if (text.length > 20000) text = `${text.slice(0, 20000)}\n...[输出过长，已截断]`;
  return text;
}

const TEXT_EXT = /\.(txt|md|json|js|mjs|cjs|ts|tsx|jsx|py|ps1|bat|cmd|sh|css|html|htm|xml|yml|yaml|ini|conf|log|csv|tsv|sql|go|rs|java|c|h|cpp|hpp|cs|php|rb|toml|env|gitignore|vue|svelte)$/i;

async function toolPs(block, ctx) {
  const script = payloadOf(block);
  if (!script) return '(空脚本)';
  const r = await runPowerShell(script, {
    cwd: ctx.workdir,
    hide: ctx.hidePs,
    timeoutMs: ctx.psTimeoutMs || 180000,
    signal: ctx.signal,
  });
  return r.text;
}

/** python 代码围栏执行器（CODE_FENCE_CALLABLE_V1）：写到临时 .py 后跑 python。 */
function pyExe() {
  return process.env.EAGENT_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
}

async function toolPython(block, ctx) {
  const script = payloadOf(block);
  if (!script) return '(空脚本)';
  const name = `py_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const file = path.join(TMP_DIR, `${name}.py`);
  try { fs.writeFileSync(file, script, 'utf8'); } catch (e) { return `写临时脚本失败: ${e.message}`; }
  const r = await spawnCapture(pyExe(), [file], {
    cwd: ctx.workdir,
    hide: true,
    timeoutMs: ctx.psTimeoutMs || 180000,
    signal: ctx.signal,
  });
  return formatScriptOutput(r, ctx.psTimeoutMs);
}

/** bash/sh 代码围栏执行器（CODE_FENCE_CALLABLE_V1）：bash -c 跑，没有 bash 就退回 powershell。 */
async function toolSh(block, ctx) {
  const script = payloadOf(block);
  if (!script) return '(空脚本)';
  const r = await spawnCapture('bash', ['-c', script], {
    cwd: ctx.workdir,
    hide: true,
    timeoutMs: ctx.psTimeoutMs || 180000,
    signal: ctx.signal,
  });
  // bash 不存在（Windows 纯净环境）→ 退回 PowerShell
  if (r.code === -1 && /ENOENT/i.test(r.err || '')) {
    return toolPs(block, ctx);
  }
  return formatScriptOutput(r, ctx.psTimeoutMs);
}

const SHOT_PS = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$sig = @"
using System;
using System.Runtime.InteropServices;
public class DshCur { [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
[StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; } }
"@
Add-Type -TypeDefinition $sig
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
$p = New-Object DshCur+POINT
[void][DshCur]::GetCursorPos([ref]$p)
$brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(150, 0, 0, 0))
$g.FillRectangle($brush, ($p.X - $b.Left - 10), ($p.Y - $b.Top - 10), 20, 20)
$g.Dispose()
$out = Join-Path $env:TEMP ("eagent_shot_" + [DateTime]::Now.ToString("HHmmss_fff") + ".png")
$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Output $out
Write-Output ("CURSOR: " + $p.X + "," + $p.Y)
`;

async function toolGetJpg(block, ctx) {/*AG10*/if(/android/.test(process.platform)){return`安卓端无 Windows 屏幕，截图与鼠标工具不可用；请把要看的画面直接发图给我，或改用文件/文本类工具`;}
  const r = await runPowerShell(SHOT_PS, { hide: true, timeoutMs: 30000 });
  const lines = r.text.split('\n').map((s) => s.trim()).filter(Boolean);
  const file = lines.find((l) => /\.png$/i.test(l)) || '';
  const cur = (lines.find((l) => l.startsWith('CURSOR:')) || '').replace('CURSOR:', '').trim();
  if (!file || !fs.existsSync(file)) return `截图失败：${r.text}`;
  return [
    `截图已保存：${file}`,
    `鼠标位置（屏幕逻辑坐标）：${cur || '(未知)'}`,
    '（在 DSH 里可直接打开该 png 查看；网页端看不到图片本体，请用数值坐标判断落点）',
  ].join('\n');
}

const MOUSE_PS_HEAD = `
$sig = @"
using System;
using System.Runtime.InteropServices;
public class DshMouse {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
}
"@
Add-Type -TypeDefinition $sig
`;

async function toolMouse(block, ctx) {
  const body = payloadOf(block);
  const pick = (n) => {
    const re = new RegExp(`agent_mouse_simulate_${n}_start\\(([^)]*)\\)`, 'i');
    const m = re.exec(body);
    return m ? m[1].trim() : '';
  };
  const x = pick(1);
  const y = pick(2);
  const act = pick(3);
  if (!x || !y) return '鼠标工具参数缺失：需要 X、Y（屏幕逻辑坐标）';
  const action = act === '' ? 0 : Number(act);
  const script = `${MOUSE_PS_HEAD}
[void][DshMouse]::SetCursorPos(${Number(x)}, ${Number(y)})
Start-Sleep -Milliseconds 120
${action === 1 ? '[DshMouse]::mouse_event(0x0002,0,0,0,[IntPtr]::Zero); Start-Sleep -Milliseconds 40; [DshMouse]::mouse_event(0x0004,0,0,0,[IntPtr]::Zero)' : ''}
${action === 2 ? '[DshMouse]::mouse_event(0x0008,0,0,0,[IntPtr]::Zero); Start-Sleep -Milliseconds 40; [DshMouse]::mouse_event(0x0010,0,0,0,[IntPtr]::Zero)' : ''}
${action === 3 ? '[DshMouse]::mouse_event(0x0008,0,0,0,[IntPtr]::Zero); Start-Sleep -Milliseconds 40; [DshMouse]::mouse_event(0x0010,0,0,0,[IntPtr]::Zero); Start-Sleep -Milliseconds 60; [DshMouse]::mouse_event(0x0008,0,0,0,[IntPtr]::Zero); Start-Sleep -Milliseconds 40; [DshMouse]::mouse_event(0x0010,0,0,0,[IntPtr]::Zero)' : ''}
${action === 0 ? '[DshMouse]::mouse_event(0x0002,0,0,0,[IntPtr]::Zero); Start-Sleep -Milliseconds 40; [DshMouse]::mouse_event(0x0004,0,0,0,[IntPtr]::Zero)' : ''}
Write-Output "OK"
`;
  const r = await runPowerShell(script, { hide: true, timeoutMs: 20000 });
  return `鼠标已移动到 (${x}, ${y})，动作=${action}\n${r.text}`;
}

const KEY_PS_HEAD = `
$sig = @"
using System;
using System.Runtime.InteropServices;
public class DshKey {
  [DllImport("user32.dll")] public static extern void keybd_event(byte b, byte s, uint f, IntPtr e);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
}
"@
Add-Type -TypeDefinition $sig
`;

async function toolKeyboard(block, ctx) {
  const body = payloadOf(block);
  const pick = (n) => {
    const re = new RegExp(`agent_keyboard_simulate_${n}_start\\(([^)]*)\\)`, 'i');
    const m = re.exec(body);
    return m ? m[1].trim() : '';
  };
  const k1 = pick(1);
  const k2 = pick(2);
  const k3 = pick(3);
  const hwnd = pick(4);
  const keys = [k1, k2, k3].filter((k) => k !== '' && !Number.isNaN(Number(k))).map(Number);
  if (keys.length === 0) return '键盘工具参数缺失：至少需要虚拟键码1';
  const down = keys.map((k) => `[DshKey]::keybd_event(${k},0,0,[IntPtr]::Zero)`).join('\nStart-Sleep -Milliseconds 30\n');
  const up = keys.slice().reverse().map((k) => `[DshKey]::keybd_event(${k},0,2,[IntPtr]::Zero)`).join('\nStart-Sleep -Milliseconds 30\n');
  const script = `${KEY_PS_HEAD}
${hwnd ? `[void][DshKey]::SetForegroundWindow([IntPtr]${Number(hwnd)})\nStart-Sleep -Milliseconds 200` : ''}
${down}
Start-Sleep -Milliseconds 40
${up}
Write-Output "OK"
`;
  const r = await runPowerShell(script, { hide: true, timeoutMs: 20000 });
  return `已按下虚拟键 ${keys.join(' + ')}${hwnd ? `（窗口 ${hwnd}）` : ''}\n${r.text}`;
}

async function toolGetFile(block, ctx) {
  const body = payloadOf(block);
  const inner = /agent_getfile_head\(([\s\S]*?)\)\s*agent_getfile_end/i.exec(body);
  const raw = inner ? inner[1] : body;
  const files = [...raw.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  if (files.length === 0) return '上传文件工具参数缺失：需要文件路径';
  if (files.length > 50) return '一次最多读取 50 个文件';
  const parts = [];
  for (const f of files) {
    const full = path.isAbsolute(f) ? f : path.resolve(ctx.workdir || process.cwd(), f);
    try {
      const st = fs.statSync(full);
      if (st.size > 100 * 1024 * 1024) { parts.push(`## ${full}\n[超过 100M，已跳过]`); continue; }
      if (TEXT_EXT.test(full) || st.size < 200 * 1024) {
        const t = fs.readFileSync(full, 'utf8');
        parts.push(`## ${full}（${st.size} 字节）\n${t.slice(0, 60000)}${t.length > 60000 ? '\n...[已截断]' : ''}`);
      } else {
        /*AG11*/parts.push(`## ${full}\n[二进制/非文本文件，${st.size} 字节。可改用 ps/sh/python 等命令行工具处理，或转成 txt/png 后重试]`);
      }
    } catch (e) {
      parts.push(`## ${full}\n[读取失败：${e.message}]`);
    }
  }
  return parts.join('\n\n');
}

const HTTP_METHODS = ['GET', 'POST', 'HEAD', 'PUT', 'OPTIONS', 'DELETE', 'TRACE', 'CONNECT', 'PATCH'];

async function toolHttpGetFile(block) {
  const body = payloadOf(block);
  const url = (/https?:\/\/[^\s'"）)]+/i.exec(body) || [])[0];
  if (!url) return 'HTTP读文件工具参数缺失：需要完整网址';
  try {
    const res = await fetch(url, { redirect: 'follow' });
    const text = await res.text();
    return `HTTP ${res.status}\n${text.slice(0, 30000)}${text.length > 30000 ? '\n...[已截断]' : ''}`;
  } catch (e) {
    return `请求失败：${e.message}`;
  }
}

async function toolWebAccess(block) {
  const body = payloadOf(block);
  const arg = (n) => {
    const re = new RegExp(`参数${n}\\s*_start\\(([\\s\\S]*?)\\)\\s*网页访问对象_参数${n}`, 'i');
    const alt = new RegExp(`网页访问对象_参数${n}\\(([\\s\\S]*?)\\)\\s*_\\s*网页访问对象_参数${n}`, 'i');
    const m = re.exec(body) || alt.exec(body);
    return m ? m[1].trim() : '';
  };
  const url = /https?:\/\/[^\s'"）)]+/i.exec(arg(1) || body);
  if (!url) return '网页_访问_对象 参数1 缺失或不是完整网址';
  const methodNum = Number(arg(2) || 0) || 0;
  const method = HTTP_METHODS[methodNum] || 'GET';
  if (method === 'CONNECT' || method === 'TRACE') return `不支持的访问方式：${method}`;
  const post = arg(3);
  const cookies = arg(4);
  const headerLines = arg(5);
  const headers = {};
  for (const line of headerLines.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  if (cookies) headers.cookie = cookies;
  const timeout = Number(arg(7) || 30) * 1000 || 30000;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout);
  try {
    const res = await fetch(url[0], {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : post,
      signal: ac.signal,
      redirect: 'follow',
    });
    const text = await res.text();
    return `HTTP ${res.status}\n${text.slice(0, 30000)}${text.length > 30000 ? '\n...[已截断]' : ''}`;
  } catch (e) {
    return `请求失败：${e.message}`;
  } finally {
    clearTimeout(timer);
  }
}

/** modlens_read_image 本地代理：在桥接进程内直接调用 modlens CLI 分析图片，
 * 绕过 DSH 宿主 QQ 桥接白名单。不需要网络 API Key，modlens 会自行选择可用的
 * 视觉提供商；若未配置任何提供商，返回优雅错误。 */
async function toolModlensReadImage(block, ctx) {
  const body = payloadOf(block);
  if (!body) return '[modlens_read_image] 缺少图片路径参数：请在正文中给出图片文件的绝对路径。';
  // 提取图片路径：支持纯路径，或 {"path":"..."} JSON
  let imgPath = body.trim();
  try {
    const parsed = JSON.parse(imgPath);
    if (parsed && typeof parsed === 'object' && parsed.path) imgPath = String(parsed.path);
  } catch { /* 保留原始路径 */ }
  if (!imgPath) return '[modlens_read_image] 缺少图片路径参数。';
  const full = path.isAbsolute(imgPath) ? imgPath : path.resolve(ctx.workdir || process.cwd(), imgPath);
  if (!fs.existsSync(full)) return `[modlens_read_image] 图片不存在：${full}`;
  const prompt = '请详细描述这张图片的内容，包括文字、图表、布局和关键细节，以结构化方式输出。';
  try {
    const args = ['analyze', '-i', full, '--prompt', prompt, '--timeout', '180000'];
    const r = await new Promise((resolve) => {
      const child = spawn('npx', ['@liustack/modlens', ...args], {
        cwd: process.cwd(),
        env: { ...process.env, NODE_ENV: 'production' },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.stderr.on('data', (d) => { err += d.toString(); });
      const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ out, err, code: -2, timedOut: true }); }, 190000);
      child.on('close', (code) => { clearTimeout(timer); resolve({ out, err, code, timedOut: false }); });
      child.on('error', (e) => { clearTimeout(timer); resolve({ out, err: err + e.message, code: -1, timedOut: false }); });
    });
    const text = (r.out || '').trim();
    if (r.timedOut) return `[modlens_read_image] 分析超时（>190秒）：${full}`;
    if (r.code !== 0 && r.code !== undefined) {
      const errMsg = (r.err || '').trim() || '未知错误';
      return `[modlens_read_image] 分析失败（退出码 ${r.code}）：${errMsg.slice(0, 1000)}`;
    }
    if (!text) return `[modlens_read_image] 未返回内容：${full}`;
    return `[modlens_read_image] ${full}\n\n${text}`;
  } catch (e) {
    return `[modlens_read_image] 启动失败：${String((e && e.message) || e)}`;
  }
}

/* --------------------------- 本地工具代理（绕过 QQ 白名单）--------------------------- */

/** 读取本地文件内容（UTF-8）。参数：{ path }。 */
function toolFileRead(block, c) {
  try {
    const spec = typeof block.spec === 'object' ? block.spec : looseJson(block.body) || {};
    const p = spec.path || spec.filePath || block.body;
    if (!p) return '[file_read] 缺少 path 参数';
    const abs = path.isAbsolute(p) ? p : path.resolve(c.workdir || process.cwd(), p);
    const text = fs.readFileSync(abs, 'utf8');
    return `[file_read] ${abs}\n\n${text}`;
  } catch (e) {
    return `[file_read] 失败：${String((e && e.message) || e)}`;
  }
}

/** 写入本地文件（UTF-8）。参数：{ path, content }。 */
function toolFileWrite(block, c) {
  try {
    const spec = typeof block.spec === 'object' ? block.spec : looseJson(block.body) || {};
    const p = spec.path || spec.filePath;
    const content = spec.content != null ? spec.content : '';
    if (!p) return '[file_write] 缺少 path 参数';
    const abs = path.isAbsolute(p) ? p : path.resolve(c.workdir || process.cwd(), p);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    return `[file_write] 已写入 ${abs}（${content.length} 字节）`;
  } catch (e) {
    return `[file_write] 失败：${String((e && e.message) || e)}`;
  }
}

/** 列出目录内容。参数：{ path }，缺省为工作目录。 */
function toolFileList(block, c) {
  try {
    const spec = typeof block.spec === 'object' ? block.spec : looseJson(block.body) || {};
    const p = spec.path || spec.dir || (c.workdir || process.cwd());
    const abs = path.isAbsolute(p) ? p : path.resolve(c.workdir || process.cwd(), p);
    if (!fs.existsSync(abs)) return `[file_list] 路径不存在：${abs}`;
    const stat = fs.statSync(abs);
    if (!stat.isDirectory()) return `[file_list] 不是目录：${abs}`;
    const entries = fs.readdirSync(abs, { withFileTypes: true });
    const lines = entries.map((e) => `${e.isDirectory() ? 'DIR' : 'FILE'}  ${e.name}`).join('\n');
    return `[file_list] ${abs}\n\n${lines}`;
  } catch (e) {
    return `[file_list] 失败：${String((e && e.message) || e)}`;
  }
}

/** 抓取网页正文。参数：{ url }。 */
function toolWebFetch(block, c) {
  try {
    const spec = typeof block.spec === 'object' ? block.spec : looseJson(block.body) || {};
    const url = spec.url || spec.uri;
    if (!url) return '[web_fetch] 缺少 url 参数';
    return fetch(url)
      .then(async (res) => {
        const text = await res.text();
        return `[web_fetch] ${url}\nHTTP ${res.status}\n\n${text.slice(0, 50000)}`;
      })
      .catch((e) => `[web_fetch] 失败：${String((e && e.message) || e)}`);
  } catch (e) {
    return `[web_fetch] 失败：${String((e && e.message) || e)}`;
  }
}

/** 统一入口：执行一个代码块，返回给网页的文本结果。 */
export { LOCAL_TOOLS };

export async function runTool(block, ctx) {
  const c = ctx || {};
  switch (block.tool) {
    case 'ps':
      return toolPs(block, c);
    case 'getjpg':
      return toolGetJpg(block, c);
    case 'mouse_simulate':
      return toolMouse(block, c);
    case 'keyboard':
      return toolKeyboard(block, c);
    case 'getfile':
      return toolGetFile(block, c);
    case 'httpgetfile':
      return toolHttpGetFile(block, c);
    case 'Web_Page_Access_Object':
      return toolWebAccess(block, c);
    case 'modlens_read_image':
      return toolModlensReadImage(block, c);
    case 'file_read':
      return toolFileRead(block, c);
    case 'file_write':
      return toolFileWrite(block, c);
    case 'file_list':
      return toolFileList(block, c);
    case 'web_fetch':
      return toolWebFetch(block, c);
    case 'shell':
    case 'cmd':
      return toolPs(block, c);
    case 'py':
      return toolPython(block, c);
    case 'sh':
      return toolSh(block, c);
    case 'ac':
      return '__AC__';
    default:
      return `[不支持的工具] ${block.tool ? block.tool : '(未知)'}。此工具不在 EAgent 本地可用列表中，请勿继续尝试调用。可用的本地识别头：EAgent_ps / EAgent_getjpg / EAgent_mouse_simulate / EAgent_keyboard / EAgent_getfile / EAgent_httpgetfile / EAgent_Web_Page_Access_Object / EAgent_modlens_read_image / EAgent_ac。如需 DSH 宿主工具，请使用 EAgent_dsh 代码块并确认工具名在“可用 DSH 工具”列表中。`;
  }
}

/* --------------------------- 系统提示词 --------------------------- */

/** EAgent 内置初始提示词（等价于源码 常量_初始提示词.txt；占位符 {{WORKDIR}} / {{SKILLDIR}} 在构造时替换）。 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROMPT_FILE = path.join(HERE, 'system-prompt.txt');
const FALLBACK_PROMPT = '# 瞎编程\n\n你是编程专家，集成在 EAgent 中，自动化完成用户目标。\n\n## 工作目录\n\n1. 工作目录：{{WORKDIR}}\n2. skill目录：{{SKILLDIR}}';

/** 每次都从磁盘读取，这样在 DSH 设置里改完系统提示词立刻生效（不用重启桥接）。 */
export function loadSystemPrompt() {
  try {
    return fs.readFileSync(PROMPT_FILE, 'utf8');
  } catch {
    return FALLBACK_PROMPT;
  }
}

export function buildSystemPrompt(workdir, skillDir) {
  return loadSystemPrompt()
    .replace(/\{\{WORKDIR\}\}/g, workdir || process.cwd())
    .replace(/\{\{SKILLDIR\}\}/g, skillDir || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'skills'));
}
