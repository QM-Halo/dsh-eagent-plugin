import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { swallow } from './swallow.js';
const extensions = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };

export function validateImages(images = []) {
  if (!Array.isArray(images) || images.length > 10) throw new Error('每轮最多上传 10 张图片');
  let bytes = 0;
  return images.map((image, index) => {
    const extension = extensions[image?.mimeType];
    if (!extension || typeof image.data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) throw new Error('图片格式或编码无效');
    const data = Buffer.from(image.data, 'base64');
    bytes += data.length;
    if (!data.length || data.length > 20 * 1024 * 1024 || bytes > 50 * 1024 * 1024) throw new Error('图片超过网页上传限制');
    const stem = path.parse(String(image.name || 'image').replace(/[^a-zA-Z0-9._-]/g, '_')).name.slice(0, 60) || 'image';
    return { name: `dsh-${index + 1}-${stem}${extension}`, data };
  });
}

// 不锚定 textarea（豆包等站点用 contenteditable，没有 textarea），直接从 file input 往上爬。
export function probeExpression(names) {
  return `(() => {
    const names = ${JSON.stringify(names)};
    const inputs = [...document.querySelectorAll('input[type="file"]')];
    if (!inputs.length) return { inputFound: false, levels: [] };
    const input = inputs.find(el => el.offsetParent !== null) || inputs[inputs.length - 1];
    const levels = [];
    let node = input;
    for (let depth = 0; node && depth < 10; depth++) {
      const text = node.innerText || '';
      const imgs = [...node.querySelectorAll('img')];
      const busyEls = [...node.querySelectorAll('[role="progressbar"],[aria-busy="true"],.ds-loading,.semi-spin')];
      const visible = el => {
        if (!el.getClientRects().length) return false;
        for (let a = el; a; a = a.parentElement) {
          const st = getComputedStyle(a);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        }
        return true;
      };
      levels.push({
        imgs: imgs.length,
        hasName: names.every(n => text.includes(n) || imgs.some(im => im.alt === n)),
        busy: busyEls.some(visible),
        text: depth === 0 ? '' : text.replace(/\\s+/g, ' ').slice(-300),
      });
      node = node.parentElement;
    }
    const deepText = levels.map(l => l.text).join(' ');
    const error = deepText.match(/上传失败|解析失败|文件过大|不支持此|upload failed|file too large/i)?.[0] || '';
    return { inputFound: true, levels, error };
  })()`;
}

export async function uploadImages(session, images, { shouldAbort = () => false, timeoutMs = 25000, onProgress = () => {} } = {}) {
  const files = validateImages(images);
  if (!files.length) return { uploaded: 0, skipped: true };
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'eagent-images-'));
  try {
    if (shouldAbort()) throw new Error('图片上传已取消');
    const paths = await Promise.all(files.map(async file => {
      const target = path.join(directory, file.name);
      await fs.writeFile(target, file.data, { mode: 0o600 });
      return target;
    }));
    const names = files.map(file => file.name);

    let baseline = [];
    try {
      const before = await session.evaluate(probeExpression(names));
      if (before?.inputFound) baseline = (before.levels || []).map(l => Number(l.imgs) || 0);
    } catch (e) { swallow(e, 'lib/image-upload.js:74'); }

    await session.send('DOM.enable');
    const document = await session.send('DOM.getDocument');
    const input = await session.send('DOM.querySelector', { nodeId: document.root.nodeId, selector: 'input[type="file"]' });
    if (!input.nodeId) {
      onProgress({ type: 'image-upload', count: files.length, status: 'unsupported' });
      return { uploaded: 0, skipped: true, reason: '网页未提供图片上传入口' };
    }
    await session.send('DOM.setFileInputFiles', { nodeId: input.nodeId, files: paths });

    const deadline = Date.now() + timeoutMs;
    let readySince = 0;
    while (Date.now() < deadline) {
      if (shouldAbort()) throw new Error('图片上传已取消');
      const state = await session.evaluate(probeExpression(names));
      if (state?.error) {
        onProgress({ type: 'image-upload', count: files.length, status: 'failed', reason: state.error });
        return { uploaded: 0, skipped: true, reason: state.error };
      }
      const levels = state?.levels || [];
      const present = levels.some((l, i) => l.hasName || Number(l.imgs) > (baseline[i] ?? Number(l.imgs)));
      const busy = levels.slice(0, 4).some(l => l.busy);
      if (present && !busy) {
        readySince ||= Date.now();
        if (Date.now() - readySince >= 800) {
          onProgress({ type: 'image-upload', count: files.length, status: 'ready' });
          return { uploaded: files.length, skipped: false };
        }
      } else readySince = 0;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    onProgress({ type: 'image-upload', count: files.length, status: 'timeout' });
    return { uploaded: 0, skipped: true, reason: '上传确认超时' };
  } finally {
    // EBUSY_GUARD_V1：Windows 上 Chromium 还攥着刚挂上去的图片句柄，
    // fs.rm 会抛 EBUSY 把整轮对话直接打死。这里退让重试几次，仍失败就留着让系统清理。
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await fs.rm(directory, { recursive: true, force: true });
        break;
      } catch (err) {
        const code = String((err && err.code) || '');
        if (attempt === 5) {
          try { onProgress({ type: 'image-upload', status: 'cleanup-pending', reason: code }); } catch (e) { swallow(e, 'lib/image-upload.js:118'); }
          break;
        }
        if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY') break;
        await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)));
      }
    }
  }
}
