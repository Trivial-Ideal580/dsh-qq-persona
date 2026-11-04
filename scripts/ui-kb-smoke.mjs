/**
 * 真实浏览器里的知识库上传测试：
 * 启动无头 Edge → 打开工作台 #kb → 选中知识库 → 用 CDP 塞入 PDF + 坏文件
 * → 断言结果面板逐条显示成功/失败，并截图。
 *
 *   node scripts/ui-kb-smoke.mjs --url http://127.0.0.1:7794
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TMP = join(ROOT, '.tmp', 'ui-kb');
const PORT = 9333;
const EDGE =
  process.env.EDGE_PATH ??
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const args = process.argv.slice(2);
const urlIndex = args.indexOf('--url');
const URL_BASE = urlIndex >= 0 ? args[urlIndex + 1] : 'http://127.0.0.1:7794';
const PDF = join(TMP, 'sample.pdf');
const BAD = join(TMP, 'bad.bin');

mkdirSync(TMP, { recursive: true });
writeFileSync(
  PDF,
  Buffer.from(
    `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj
4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
5 0 obj << /Length 44 >>
stream
BT /F1 12 Tf 20 100 Td (Hello PDF) Tj ET
endstream
endobj
trailer << /Root 1 0 R >>
%%EOF`,
    'latin1',
  ),
);
writeFileSync(BAD, Buffer.from([0, 1, 2, 3, 255]));

const edge = spawn(
  EDGE,
  [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${join(TMP, 'edge-profile')}`,
    '--window-size=1440,1200',
    `${URL_BASE}/#kb`,
  ],
  { stdio: 'ignore', windowsHide: true },
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findTarget() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await response.json();
      const page = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      // 还没起来
    }
    await sleep(250);
  }
  throw new Error('连不上 Edge 调试端口');
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const pending = new Map();
    let nextId = 1;

    socket.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          const id = nextId++;
          return new Promise((res, rej) => {
            pending.set(id, { res, rej });
            socket.send(JSON.stringify({ id, method, params }));
          });
        },
        close: () => socket.close(),
      });
    });
    socket.addEventListener('message', (event) => {
      const data = JSON.parse(event.data);
      const item = pending.get(data.id);
      if (!item) return;
      pending.delete(data.id);
      if (data.error) item.rej(new Error(data.error.message));
      else item.res(data.result);
    });
    socket.addEventListener('error', reject);
  });
}

const cdpUrl = await findTarget();
const cdp = await connect(cdpUrl);
console.log('✔ 连上无头浏览器');

async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  return result.result?.value;
}

for (let attempt = 0; attempt < 40; attempt += 1) {
  const count = await evaluate("document.querySelectorAll('#kb-list .persona-item').length");
  if (count > 0) break;
  await sleep(250);
}
await evaluate("document.querySelector('#kb-list .persona-item').click()");
await sleep(600);

const document = await cdp.send('DOM.getDocument', { depth: -1 });
const inputNode = await cdp.send('DOM.querySelector', {
  nodeId: document.root.nodeId,
  selector: '#kb-file',
});
if (!inputNode.nodeId) throw new Error('找不到 #kb-file');
await cdp.send('DOM.setFileInputFiles', { nodeId: inputNode.nodeId, files: [PDF, BAD] });
console.log('✔ 已向文件选择框塞入 PDF + 坏文件');

let text = '';
for (let attempt = 0; attempt < 40; attempt += 1) {
  text = await evaluate("document.querySelector('#kb-results')?.innerText ?? ''");
  if (text.includes('本次导入')) break;
  await sleep(250);
}
console.log('--- 结果面板 ---');
console.log(text);

if (!/成功 1 个/.test(text)) throw new Error('没有显示成功 1 个');
if (!/失败 1 个/.test(text)) throw new Error('没有显示失败 1 个');
if (!/Hello PDF/.test(text)) {
  // 结果面板不展示正文，用文件列表确认
  const files = await evaluate("document.querySelector('#kb-files')?.innerText ?? ''");
  if (!files.includes('sample.pdf')) throw new Error('文件列表里没有 sample.pdf');
}

const screenshot = await cdp.send('Page.captureScreenshot', { format: 'png' });
writeFileSync(join(TMP, 'kb-upload.png'), Buffer.from(screenshot.data, 'base64'));
console.log('✔ 成功/失败逐条提示正常，截图已保存');

cdp.close();
edge.kill();
await sleep(300);
console.log('\n知识库 UI 冒烟测试通过。');
process.exit(0);
