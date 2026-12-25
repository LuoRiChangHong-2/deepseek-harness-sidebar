const fs = require('fs');
const { listTargets, newTab, connectToTarget, sleep } = require('./cdp');
const EXT_ID = (process.env.DSH_EXTENSION_ID || 'flemgalbcahdkjoibpjmlnnapeinonln');
const EXT_URL = `chrome-extension://${EXT_ID}/sidepanel.html`;
const TEST_URL = 'http://127.0.0.1:8765/cross-frame-page';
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
  await waitFor(cdp, `document.readyState === 'complete'`, 10000, 100, 'iframe test page load');
  await cdp.send('Page.bringToFront');
  await sleep(900);
  return cdp;
}
async function newChat(panel) {
  await panel.evaluate(`(() => { document.getElementById('newChatBtn').click(); return true; })()`);
  await sleep(200);
}
async function setMode(panel, mode) {
  await panel.evaluate(`(() => { document.querySelector('[data-mode="${mode}"]').click(); return true; })()`);
  await sleep(150);
}
async function sendPromptAndWait(panel, prompt, timeout = 60000) {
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
    errors: [...document.querySelectorAll('.error-card')].map(e => e.innerText.trim())
  }))()`);
}
async function resetMock() { await fetch(`${MOCK}/reset`, { method: 'POST' }); }
async function requests() { return await (await fetch(`${MOCK}/requests`)).json(); }
async function iframeClickCount() { return (await (await fetch(`${MOCK}/iframe-click-count`)).json()).count; }
async function customClickCount() { return (await (await fetch(`${MOCK}/custom-option-click-count`)).json()).count; }

(async () => {
  const port = Number(process.argv[2] || 9333);
  const browser = process.argv[3] || `port-${port}`;
  const shotPath = process.argv[4] || null;
  console.log(`\n=== Cross-origin iframe E2E: ${browser} (CDP ${port}) ===`);

  const panel = await ensurePanel(port);
  const page = await ensurePage(port);
  await panel.evaluate(`chrome.storage.local.clear()`);
  const provider = {
    type: 'deepseek', name: 'DeepSeek API Key',
    apiBase: 'http://127.0.0.1:8765/v1', apiKey: 'test-deepseek-key',
    model: 'deepseek-chat', systemPrompt: '', maxSteps: 8, extraHeaders: ''
  };
  const auth = { provider: 'deepseek', loggedIn: true, method: 'api_key', loginAt: Date.now(), hint: 'test...-key', verified: true };
  await panel.evaluate(`chrome.storage.local.set(${JSON.stringify({ dsh_providers: { deepseek: provider }, dsh_active_provider: 'deepseek', dsh_auth: auth })})`);
  await panel.send('Page.reload');
  await sleep(1300);
  await page.send('Page.bringToFront');
  await waitFor(panel, `document.getElementById('pageTitle')?.textContent?.includes('DeepSeek Harness 跨域 iframe 测试页')`, 10000, 150, 'cross-frame page active');

  console.log('\n[1] 读取跨域 iframe 内的题目文本');
  await resetMock();
  await newChat(panel);
  await setMode(panel, 'read');
  const readUi = await sendPromptAndWait(panel, 'iframe读取测试');
  const readText = readUi.assistantTexts[readUi.assistantTexts.length - 1] || '';
  check(readText.includes('关键字 iframe-secret-2026=已找到'), 'read_page 聚合了跨域 iframe 正文关键字', readText);
  check(readText.includes('问题文本=已找到'), 'read_page 读取到 iframe 内题目文本', readText);
  check(readText.includes('iframeFrames=true'), 'read_page frames 列表包含可访问 iframe', readText);
  const readCard = readUi.tools.find(t => t.title === '读取页面');
  check(Boolean(readCard) && readCard.state === '完成', 'iframe 读取工具执行成功', JSON.stringify(readUi.tools));
  check(readUi.errors.length === 0, 'iframe 读取无错误卡片', JSON.stringify(readUi.errors));

  console.log('\n[2] 查找并点击跨域 iframe 内的按钮');
  await resetMock();
  await newChat(panel);
  await setMode(panel, 'interact');
  const clickUi = await sendPromptAndWait(panel, 'iframe点击测试');
  const clickText = clickUi.assistantTexts[clickUi.assistantTexts.length - 1] || '';
  check(clickText.includes('跨域 iframe 点击结果：ok=true'), 'click_element 成功定位并点击 iframe 内元素', clickText);
  check(clickText.includes('提交 iframe 答案'), '点击结果包含 iframe 元素标签', clickText);
  check(clickText.includes('frameId=2') || !clickText.includes('frameId=0'), '点击目标为 iframe frame', clickText);
  const findCard = clickUi.tools.find(t => t.title === '查找元素');
  const clickCard = clickUi.tools.find(t => t.title === '点击页面');
  check(Boolean(findCard) && findCard.state === '完成', '跨 frame find_elements 成功', JSON.stringify(clickUi.tools));
  check(Boolean(clickCard) && clickCard.state === '完成', '跨 frame click_element 成功', JSON.stringify(clickUi.tools));
  const clickCount = await iframeClickCount();
  check(clickCount === 1, 'iframe 内按钮真实点击回调已触发', `count=${clickCount}`);

  console.log('\n[3] 自动选择并滚动跨域 iframe 内容');
  await resetMock();
  await newChat(panel);
  await setMode(panel, 'scroll');
  const scrollUi = await sendPromptAndWait(panel, 'iframe滚动测试');
  const scrollText = scrollUi.assistantTexts[scrollUi.assistantTexts.length - 1] || '';
  check(scrollText.includes('跨域 iframe 滚动结果：ok=true'), 'scroll_page 自动滚动 iframe 成功', scrollText);
  check(scrollText.includes('atBottom=true') && scrollText.includes('bottomText=true'), 'iframe 内容滚动到底部并读到末尾文本', scrollText);
  check(!scrollText.includes('frameId=0'), '自动滚动选择了 iframe 而非顶层页面', scrollText);
  const scrollCard = scrollUi.tools.find(t => t.title === '滚动页面');
  check(Boolean(scrollCard) && scrollCard.state === '完成', '跨 frame 滚动工具成功', JSON.stringify(scrollUi.tools));
  const scrollReqs = (await requests()).filter(r => r.toolNames && r.toolNames.includes('scroll_page'));
  check(scrollReqs.length >= 2, '滚动流程完成多轮工具调用', `requests=${scrollReqs.length}`);

  console.log('\n[4] 查找并点击 iframe 内自定义可点击 div（cursor:pointer）');
  await resetMock();
  await newChat(panel);
  await setMode(panel, 'interact');
  const customUi = await sendPromptAndWait(panel, 'iframe自定义点击测试');
  const customText = customUi.assistantTexts[customUi.assistantTexts.length - 1] || '';
  check(customText.includes('跨域 iframe 自定义点击结果：ok=true'), 'click_element 成功点击自定义可点击 div', customText);
  check(customText.includes('findRole=clickable') && customText.includes('自定义选项 B'), 'find_elements 识别 cursor:pointer 自定义选项', customText);
  const customCount = await customClickCount();
  check(customCount === 1, 'iframe 自定义选项点击回调已触发', `count=${customCount}`);
  console.log('\n[5] 自定义单选选项（div.option-item）通过 role=radio 查找与点击');
  await resetMock();
  await newChat(panel);
  await setMode(panel, 'interact');
  const radioUi = await sendPromptAndWait(panel, '单选查找测试');
  const radioText = radioUi.assistantTexts[radioUi.assistantTexts.length - 1] || '';
  const radioCount = Number((radioText.match(/count=(\d+)/) || [,'0'])[1]);
  check(radioCount >= 3, 'find_elements(role=radio) 回退识别自定义选项 div', radioText);
  check(radioText.includes('firstRole=clickable') && radioText.includes('inferred=true'), '自定义单选选项返回可点击引用', radioText);
  check(/firstRef=f\d+:e\d+/.test(radioText), '单选选项引用带 iframe frame 前缀', radioText);
  check(radioUi.errors.length === 0, 'role=radio 查找无错误卡片', JSON.stringify(radioUi.errors));

  await resetMock();
  await newChat(panel);
  await setMode(panel, 'interact');
  const radioClickUi = await sendPromptAndWait(panel, '单选点击测试');
  const radioClickText = radioClickUi.assistantTexts[radioClickUi.assistantTexts.length - 1] || '';
  check(radioClickText.includes('单选点击结果：ok=true'), '通过 role=radio 查找到的自定义选项可点击', radioClickText);
  check(radioClickText.includes('A. 坚持中国共产党领导'), '点击目标为第一个单选选项', radioClickText);
  const radioClickCount = await iframeClickCount();
  check(radioClickCount === 1, '自定义单选选项点击回调已触发', `count=${radioClickCount}`);
  const exceptions = panel.events.filter(e => e.method === 'Runtime.exceptionThrown');
  check(exceptions.length === 0, '跨域 iframe 测试无未捕获异常', exceptions.map(e => e.params?.exceptionDetails?.text || '').join('; '));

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
  console.log(`\n${browser}: ALL CROSS-ORIGIN IFRAME CHECKS PASSED`);
  process.exit(0);
})().catch(err => { console.error('\nIFRAME E2E ERROR:', err.stack || err); process.exit(1); });