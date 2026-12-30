import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect } from '@playwright/test';
import { launchCaptureBrowser } from '../dist/capture/browser.js';
import { RhoService } from '../dist/server.js';
import { RhoClient } from '../dist/client.js';
import { BrowserClient } from '../dist/browser.js';

const answer = String.raw`### 临界时刻

- **动作阶段**：当 $r\in(r_c,1)$ 时，门已开始转动。
- **“开门”定义取临界起点**：取首次离零时刻 $\sigma^*$ 而非正开度时刻 $t^*$，则仅保证弱先后 $\tau^*\le\sigma^*$，允许临界点同时起动（$\tau^*=\sigma^*$）。

---

### 风险

- **物理离散化**：若采样周期 $\Delta t > t^*-\tau^*$，两个动作可能落入同一帧。
- **弹性形变**：选取 $\theta>0$，使 $\alpha > \theta_{\text{play}}$。
- **状态转换**：$S_0\to S_1\to S_2$。

$$
\begin{aligned}
\bar{x} &= \frac{1}{n}\sum_{i=1}^{n} x_i \\
s &= \sqrt{\frac{1}{n-1}\sum_{i=1}^{n}(x_i-\bar{x})^2}
\end{aligned}
$$`;

const edgeCases = [
  '### 公式检查',
  '保留原文：$\\frac{1}{$。下一项仍可显示：\\(\\sigma^\\*\\)。',
  '示例代码 `$x$`，价格 $5 到 $10。',
  '\\begin{align*}\na &= b + c \\\\\nd &= e - f\n\\end{align*}',
  '\\[\n' + Array.from({ length: 18 }, (_, i) => `x_{${i}}`).join(' + ') + '\n\\]',
].join('\n\n');

// Stop the local ACP peer partway through an exponent. No provider, user
// data or timer race is involved in inspecting the unfinished message.
const peer = `
import fs from 'node:fs';
import { createInterface } from 'node:readline';
const send = v => console.log(JSON.stringify({ jsonrpc: '2.0', ...v }));
let turn = 0;
createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line), reply = result => send({ id: r.id, result });
  if (r.method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: {} });
  if (r.method === 'session/new') return reply({ sessionId: 'math' });
  if (r.method !== 'session/prompt') return;
  turn++;
  const chunk = text => send({ method: 'session/update', params: { sessionId: 'math',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId: 'math' + turn } } });
  if (turn > 1) { chunk(${JSON.stringify(edgeCases)}); return reply({ stopReason: 'end_turn' }); }
  const answer = ${JSON.stringify(answer)};
  const split = answer.indexOf('^*') + 1;
  chunk(answer.slice(0, split));
  const timer = setInterval(() => {
    if (!fs.existsSync(process.argv[2])) return;
    clearInterval(timer);
    chunk(answer.slice(split)); reply({ stopReason: 'end_turn' });
  }, 50);
});`;

test('chat typesets streamed formulas and saved history without changing the original answer', { timeout: 60000 }, async t => {
  const { browser } = await launchCaptureBrowser();
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-math-'));
  const file = path.join(root, 'peer.mjs'), finish = path.join(root, 'finish');
  await fs.writeFile(file, peer);
  await fs.mkdir(path.join(root, 'study'));
  const service = await new RhoService({
    root, stateDir: path.join(root, '.state'), webRoot: process.env.RHO_TEST_WEB_ROOT || undefined,
    coreBinary: '/missing', rscript: '/missing', example: false, port: 0, agentBackend: 'codex-acp',
    codexAcp: { command: { file: process.execPath, args: [file, finish] } },
  }).start();
  t.after(async () => {
    await browser.close();
    await service.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const admin = new RhoClient({ url: service.url, token: service.adminToken });
  const { id: projectId } = await admin.call('project.open', { path: 'study' });
  const person = new BrowserClient({ url: service.url });
  const { conversation } = await person.call('conversation.start', {
    projectId, changeId: 'math', text: '如何判断 $t^*$？$skill 和 `$x$` 保持原样。',
  });
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 1160 }, deviceScaleFactor: 1.5 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('response', r => { if (r.status() >= 400 && /KaTeX|markdown-math/i.test(r.url())) errors.push(r.url()); });
  const message = page.locator('.conversation .turn-text-block .turn-text').last();
  const capture = async name => {
    if (!process.env.RHO_MATH_CAPTURE) return;
    await message.screenshot({ animations: 'disabled', path: path.join(process.env.RHO_MATH_CAPTURE, name + '.png') });
  };
  await page.goto(`${service.url}/#project=${projectId}&page=studio&conversation=${conversation.conversationId}&panel=agent`);
  await expect(message).toContainText('$\\sigma^', { timeout: 15000 });
  await expect(message.locator('.katex')).toHaveCount(1);
  await expect(page.locator('.conversation [data-user-text] .katex')).toHaveCount(1);
  await fs.writeFile(finish, '');
  await expect(message.locator('.katex')).toHaveCount(10);
  await expect(message.locator('.katex-display')).toHaveCount(1);
  await expect(message.locator('annotation')).toContainText(['\\sigma^*', 't^*', '\\tau^*\\le\\sigma^*', 'S_0\\to S_1\\to S_2']);
  await expect(message.locator('em, .katex-error')).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
  assert.ok(await page.evaluate(() => [...document.fonts].some(f => f.family === 'KaTeX_Math' && f.status === 'loaded')));
  const resize = page.locator('.panel-resizer').first();
  for (let i = 0; i < 9; i++) await resize.press('ArrowLeft');
  await capture('chat');
  await page.evaluate(() => { navigator.clipboard.writeText = async text => { window.copied = text; }; });
  await page.locator('.conversation .turn-foot-actions .copy-button').first().click();
  assert.equal(await page.evaluate(() => window.copied), answer);
  await page.evaluate(() => localStorage.setItem('rho.theme.v1', JSON.stringify({ mode: 'dark', preset: 'obsidian' })));
  await page.reload();
  await expect(message.locator('.katex')).toHaveCount(10, { timeout: 15000 });
  await expect(page.locator('html')).toHaveAttribute('data-rho-scheme', 'dark');
  for (let i = 0; i < 13; i++) await resize.press('ArrowRight');
  await page.evaluate(() => document.fonts.ready);
  await capture('narrow');
  assert.ok(await message.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await person.call('conversation.send', { projectId, conversationId: conversation.conversationId, changeId: 'edge', text: '公式检查' });
  await expect(message).toContainText('$\\frac{1}{$', { timeout: 10000 });
  await expect(message.locator('.katex')).toHaveCount(3);
  await expect(message.locator('code')).toHaveText('$x$');
  await expect(message).toContainText('$5 到 $10');
  await capture('edge');
  assert.ok(await message.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  const long = message.locator('.md-math-display').last();
  assert.ok(await long.evaluate(el => {
    el.scrollLeft = el.scrollWidth;
    return el.scrollLeft > 0 && el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
  }));
  assert.deepEqual(errors, []);
});
