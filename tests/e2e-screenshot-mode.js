const fs = require('fs');
const { listTargets, newTab, connectToTarget, sleep } = require('./cdp');
const EXT_ID = (process.env.DSH_EXTENSION_ID || 'flemgalbcahdkjoibpjmlnnapeinonln');
const EXT_URL = `chrome-extension://${EXT_ID}/sidepanel.html`;
const TEST_URL = 'http://127.0.0.1:8765/test-page';
const MOCK = 'http://127.0.0.1:8765';
const failures = [];
function check(cond, name, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else { console.log(`  FAIL  ${name}${detail ? ' :: ' + detail : ''}`); failures.push({ name, detail }); }
}
async function waitFor(cdp, expr, timeout = 15000, interval = 150, label = 'condition') {
  const start = Date.now(); let last;
  while (Date.now() - start < timeout) {
    try { last = await cdp.evaluate(expr); if (last) return last; } catch (err) { last = 'ERR:' + err.message; }
    await sleep(interval);
  }
  throw new Error(`Timeout waiting for ${label}: last=${JSON.stringify(last)}`);
}
async function findPanelTarget(port) {
  const targets = (await listTargets(port)).filter(t => t.type === 'page' && t.url === EXT_URL);
  for (const t of targets) {
    const conn = await connectToTarget(port, x => x.id === t.id);
    const isTab = await conn.cdp.evaluate(`(async () => Boolean(await chrome.tabs.getCurrent().catch(() => null)))()`);
    if (!isTab) return conn.cdp;
    conn.cdp.close();
  }
  return null;
}
async function ensurePanel(port) {
  let panel = await findPanelTarget(port);
  if (!panel) {
    let extTab = (await listTargets(port)).find(t => t.type === 'page' && t.url === EXT_URL);
    if (!extTab) { extTab = await newTab(port, EXT_URL); await sleep(1200); }
    const conn = await connectToTarget(port, x => x.id === extTab.id);
    await conn.cdp.evaluate(`(async () => { const win = await chrome.windows.getCurrent(); await chrome.sidePanel.open({ windowId: win.id }); return true; })()`);
    await sleep(1800);
    panel = await findPanelTarget(port);
  }
  if (!panel) throw new Error('side panel not found');
  await panel.send('Page.enable');
  return panel;
}
async function ensurePage(port) {
  let target = (await listTargets(port)).find(t => t.type === 'page' && t.url === TEST_URL);
  if (!target) { target = await newTab(port, TEST_URL); await sleep(1500); }
  const { cdp } = await connectToTarget(port, x => x.id === target.id);
  await cdp.send('Page.enable');
  await cdp.send('Page.reload');
  await waitFor(cdp, `document.readyState === 'complete'`, 10000, 100, 'test page load');
  await cdp.send('Page.bringToFront');
  await sleep(700);
  return cdp;
}
async function newChat(panel) {
  await panel.evaluate(`(() => { document.getElementById('newChatBtn').click(); return true; })()`);
  await sleep(200);
}
async function sendPromptAndWait(panel, prompt, timeout = 30000) {
  const before = await panel.evaluate(`document.querySelectorAll('.msg-assistant:not(.hidden)').length`);
  await panel.evaluate(`(() => {
    const input = document.getElementById('promptInput');
    input.value = ${JSON.stringify(prompt)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('sendBtn').click();
    return true;
  })()`);
  await waitFor(panel, `(() => {
    const n = document.querySelectorAll('.msg-assistant:not(.hidden)').length;
    const e = document.querySelectorAll('.error-card').length;
    return (n > ${before} || e > 0) && !document.getElementById('promptInput').disabled && !document.querySelector('.tool-state.running');
  })()`, timeout, 200, `response for ${prompt}`);
  await sleep(400);
  return await panel.evaluate(`(() => ({
    assistantTexts: [...document.querySelectorAll('.msg-assistant:not(.hidden) .assistant-body')].map(e => e.innerText.trim()).filter(Boolean),
    tools: [...document.querySelectorAll('.tool-card')].map(c => ({
      title: c.querySelector('.tool-title')?.textContent || '',
      state: c.querySelector('.tool-state')?.textContent || '',
      meta: c.querySelector('.tool-meta')?.textContent || ''
    })),
    errors: [...document.querySelectorAll('.error-card')].map(e => e.innerText.trim()),
    notices: [...document.querySelectorAll('.notice')].map(e => e.innerText.trim())
  }))()`);
}
async function resetMock() { await fetch(`${MOCK}/reset`, { method: 'POST' }); }
async function requests() { return await (await fetch(`${MOCK}/requests`)).json(); }

(async () => {
  const port = Number(process.argv[2] || 9333);
  const browser = process.argv[3] || `port-${port}`;
  const shotPath = process.argv[4] || null;
  console.log(`\n=== Screenshot Mode E2E: ${browser} (CDP ${port}) ===`);

  const panel = await ensurePanel(port);
  const page = await ensurePage(port);
  await panel.evaluate(`chrome.storage.local.clear()`);
  const provider = {
    type: 'deepseek', name: 'DeepSeek API Key',
    apiBase: 'http://127.0.0.1:8765/v1', apiKey: 'test-deepseek-key',
    model: 'deepseek-vl-test', systemPrompt: '', maxSteps: 8, extraHeaders: ''
  };
  const auth = { provider: 'deepseek', loggedIn: true, method: 'api_key', loginAt: Date.now(), hint: 'test...-key', verified: true };
  await panel.evaluate(`chrome.storage.local.set(${JSON.stringify({ dsh_providers: { deepseek: provider }, dsh_active_provider: 'deepseek', dsh_auth: auth })})`);
  await panel.send('Page.reload');
  await sleep(1300);
  await page.send('Page.bringToFront');
  await waitFor(panel, `document.getElementById('pageTitle')?.textContent?.includes('DeepSeek Harness 测试页面')`, 10000, 150, 'test page active');

  await panel.evaluate(`(() => { try { chrome.desktopCapture.chooseDesktopMedia = (sources, cb) => { setTimeout(() => cb(''), 0); return 1; }; } catch {} return true; })()`);
  console.log('\n[1] 权限按钮与截图模式切换');
  const perms = await panel.evaluate(`[...document.querySelectorAll('#permissionSwitch [data-mode]')].map(b => ({ mode: b.dataset.mode, label: b.textContent.trim() }))`);
  check(perms.length === 4, '页面权限包含 4 个模式', JSON.stringify(perms));
  check(perms.some(p => p.mode === 'interact' && p.label.includes('页面读取+点击')), '原可点击模式改名为 页面读取+点击', JSON.stringify(perms));
  check(perms.some(p => p.mode === 'screenshot' && p.label.includes('截图查看+点击')), '新增 截图查看+点击 模式', JSON.stringify(perms));
  await panel.evaluate(`(() => { document.querySelector('[data-mode="screenshot"]').click(); return true; })()`);
  await sleep(250);
  const modeUi = await panel.evaluate(`({
    current: document.getElementById('permissionCurrent').textContent,
    hint: document.getElementById('permissionHint').textContent,
    activeMode: document.querySelector('#permissionSwitch .perm-btn.active')?.dataset.mode,
    contextHint: document.getElementById('contextHint').textContent
  })`);
  check(modeUi.current === '截图查看+点击' && modeUi.activeMode === 'screenshot', '截图查看+点击模式已激活', JSON.stringify(modeUi));
  check(modeUi.hint.includes('截图') && modeUi.contextHint.includes('截图'), '界面提示说明截图查看能力', JSON.stringify(modeUi));

  console.log('\n[2] 截图自动附加到模型请求');
  await resetMock();
  await newChat(panel);
  const viewUi = await sendPromptAndWait(panel, '截图查看测试');
  const viewText = viewUi.assistantTexts[viewUi.assistantTexts.length - 1] || '';
  check(viewText.includes('截图查看结果：hasImage=true'), '模型请求中已附带页面截图', viewText);
  check(viewText.includes('imagePrefix=data:image/jpeg;base64,'), '截图以 JPEG data URL 发送', viewText);
  check(viewText.includes('toolNames=') && !viewText.includes('read_page'), '截图模式不下发 read_page 工具', viewText);
  check(viewUi.errors.length === 0, '截图查看无错误卡片', JSON.stringify(viewUi.errors));
  const viewReqs = await requests();
  check(viewReqs.length >= 1 && viewReqs[0].hasImage === true && viewReqs[0].imageCount >= 1, 'mock 记录到截图图片内容', JSON.stringify(viewReqs.map(r => ({ hasImage: r.hasImage, imageCount: r.imageCount }))));

  console.log('\n[3] 截图模式下查找并点击页面元素');
  await resetMock();
  await newChat(panel);
  const clickUi = await sendPromptAndWait(panel, '截图点击测试');
  const clickText = clickUi.assistantTexts[clickUi.assistantTexts.length - 1] || '';
  check(clickText.includes('截图点击结果：ok=true'), '截图模式下点击元素成功', clickText);
  check(clickText.includes('点击我执行测试'), '点击返回目标按钮标签', clickText);
  const findCard = clickUi.tools.find(t => t.title === '查找元素');
  const clickCard = clickUi.tools.find(t => t.title === '点击页面');
  check(Boolean(findCard) && findCard.state === '完成', '截图模式 find_elements 成功', JSON.stringify(clickUi.tools));
  check(Boolean(clickCard) && clickCard.state === '完成', '截图模式 click_element 成功', JSON.stringify(clickUi.tools));
  const clickCount = await page.evaluate(`window.__clickCount || 0`);
  check(clickCount === 1, '测试页按钮被实际点击', `clickCount=${clickCount}`);
  const clickReqs = await requests();
  check(clickReqs.length >= 3, '截图模式完成多步工具调用', `requests=${clickReqs.length}`);
  check(clickReqs.every(r => r.hasImage === true && r.imageCount >= 1), '每一步模型请求都附带最新截图', JSON.stringify(clickReqs.map(r => ({ hasImage: r.hasImage, imageCount: r.imageCount }))));
  check(clickReqs.every(r => !r.toolNames.includes('read_page')), '截图模式各步均不下发 read_page', JSON.stringify(clickReqs.map(r => r.toolNames)));

  const exceptions = panel.events.filter(e => e.method === 'Runtime.exceptionThrown');
  check(exceptions.length === 0, '截图模式测试无未捕获异常', exceptions.map(e => e.params?.exceptionDetails?.text || '').join('; '));

  if (shotPath) {
    await sleep(300);
    const shot = await panel.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log('screenshot saved:', shotPath);
  }

  page.close();
  panel.close();
  if (failures.length) {
    console.log(`\n${browser}: FAILED (${failures.length})`);
    for (const f of failures) console.log(` - ${f.name}${f.detail ? ': ' + f.detail : ''}`);
    process.exit(1);
  }
  console.log(`\n${browser}: ALL SCREENSHOT MODE CHECKS PASSED`);
  process.exit(0);
})().catch(err => { console.error('\nSCREENSHOT E2E ERROR:', err.stack || err); process.exit(1); });