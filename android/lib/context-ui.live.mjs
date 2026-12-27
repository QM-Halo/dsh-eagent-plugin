import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CdpSession } from './cdp-bridge.js';
import { createOwnedPage, closeOwnedPage } from './web-page-lifecycle.js';

const assets = path.join(process.env.LOCALAPPDATA, 'Programs/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai/dsh-web-frontend/dist/assets');
const entryName = fs.readdirSync(assets).find(name => /^index-.*\.js$/.test(name));
const entry = fs.readFileSync(path.join(assets, entryName), 'utf8');
const boot = entry.lastIndexOf('const Gs=globalThis.dshDesktopBoot');
assert.ok(boot > 0);
const runtime = entry.slice(0, boot) + '\nexport { YZ as libraries };';
const client = fs.readFileSync(new URL('../../../bundles/dsh-eagent-ui/client.js', import.meta.url), 'utf8');
const html = `<!doctype html><html lang="zh"><meta charset="utf-8"><title>EAgent 上下文界面验证</title>
<style>body{font:14px system-ui;margin:0;background:#f7f8fa;color:#263346}main{max-width:780px;margin:100px auto;background:white;border:1px solid #ddd;border-radius:18px;padding:24px}textarea{box-sizing:border-box;width:100%;height:130px;border:0;resize:none} [data-composer-dock]{display:flex;justify-content:flex-end;gap:12px;margin-top:12px}.native-meter{display:inline-flex;align-items:center}</style>
<main><p>网页上下文 · 界面验证</p><textarea placeholder="发送消息或创建任务"></textarea><div data-composer-dock><div id="plugin"></div><span class="native-meter"><button aria-label="上下文已用 14%"><svg width="14" height="14"><circle cx="7" cy="7" r="5"/></svg>14%</button></span></div></main>
<script type="module">
import { libraries } from '/runtime.js';
const libs=libraries();
window.fixture={agentId:'first',provider:'eagent',context:{chars:45000,pendingChars:0,charLimit:90000,turns:5,turnLimit:10,phase:'idle',hasPage:true,lastRotation:null,responseCharsPerSecond:36.8,cacheHitRate:null}};
window.fetch=async url=>new Response(JSON.stringify(String(url).includes('/agent/context')?{ok:true,agentId:fixture.agentId,context:fixture.context}:{ok:true,cdp:true}),{headers:{'content-type':'application/json'}});
window.__ModuleLoader__={load:definition=>{window.plugin=definition.factory(name=>libs[name]);}};
await import('/client.js');
const ctx={sessions:{list:{getSnapshot:()=>({byId:{[fixture.agentId]:{id:fixture.agentId}}})},binding:()=>({session:{projections:{faceOf:()=>({getSnapshot:()=>({next:{provider:fixture.provider}})})}}})},uiWorkspace:{selection:{getSnapshot:()=>({sessionId:fixture.agentId})}},locale:{register:()=>{},bind:()=>value=>value},effect:callback=>callback(),inject:(names,callback)=>callback(ctx),slots:{inject:(name,callback)=>callback(),register:()=>{}}};
plugin.apply(ctx);
libs['react-dom/client'].createRoot(document.getElementById('plugin')).render(libs.react.createElement(plugin.EAgentContext));
</script></html>`;
const server = http.createServer((request, response) => {
  const filename = new URL(request.url, 'http://localhost').pathname;
  if (filename === '/') { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end(html); }
  else if (filename === '/runtime.js' || filename === '/client.js') { response.setHeader('content-type', 'text/javascript; charset=utf-8'); response.end(filename === '/runtime.js' ? runtime : client); }
  else if (/^\/vendor-[\w-]+\.js$/.test(filename)) { response.setHeader('content-type', 'text/javascript; charset=utf-8'); response.end(fs.readFileSync(path.join(assets, filename.slice(1)))); }
  else { response.statusCode = 404; response.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let page;
let session;
try {
  page = await createOwnedPage(9222, `http://127.0.0.1:${server.address().port}/`);
  session = await new CdpSession(page.webSocketDebuggerUrl).connect();
  await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await session.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await delay(2500);
  const rendered = await session.evaluate(`({ text: document.body.innerText, replaced: document.querySelectorAll('[data-eagent-context-mount]').length, hidden: document.querySelector('.native-meter:not([data-eagent-context-mount])')?.style.display })`);
  assert.equal(rendered.replaced, 1, JSON.stringify(rendered));
  assert.equal(rendered.hidden, 'none');
  assert.match(rendered.text, /50%/);
  assert.match(rendered.text, /∞ 接续/);
  assert.match(rendered.text, /36.8 字\/s/);
  assert.match(rendered.text, /缓存命中 —/);
  await session.evaluate(`document.querySelector('[aria-label="网页上下文用量"]').click()`);
  await delay(100);
  if (!process.argv.includes('--no-screenshot')) {
    const screenshot = await session.send('Page.captureScreenshot', { format: 'png' });
    const imagePath = path.join(process.env.TEMP, 'eagent-context-ui-verification.png');
    fs.writeFileSync(imagePath, Buffer.from(screenshot.data, 'base64'));
    console.log('SCREENSHOT SAVED;', imagePath);
  }
  console.log('CONTEXT METER POSITION AND METRICS PASS');
  await session.evaluate(`fixture.context={...fixture.context,chars:9000,turns:1,lastRotation:{id:'rotation-one',at:Date.now(),oldPageClosed:true}}`);
  await delay(1800);
  assert.match(await session.evaluate('document.body.innerText'), /已创建新会话.*旧标签页已关闭/s);
  console.log('ROTATION NOTIFICATION PASS');
  await session.evaluate(`fixture.agentId='second';fixture.provider='kilo'`);
  await delay(1800);
  assert.equal(await session.evaluate(`document.querySelectorAll('[data-eagent-context-mount]').length`), 0);
  assert.equal(await session.evaluate(`document.querySelector('.native-meter').style.display`), '');
  console.log('OTHER MODEL NATIVE METER RESTORED PASS');
} finally {
  session?.close();
  if (page) await closeOwnedPage(9222, page.id, { ownedIds: new Set([page.id]), protectedIds: new Set() });
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
