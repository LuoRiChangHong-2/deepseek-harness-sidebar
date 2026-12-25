const fs = require('fs');
const { listTargets, newTab, connectToTarget, sleep } = require('./cdp');

const EXT_ID = (process.env.DSH_EXTENSION_ID || 'flemgalbcahdkjoibpjmlnnapeinonln');
const EXT_URL = `chrome-extension://${EXT_ID}/sidepanel.html`;
const TEST_URL = 'http://127.0.0.1:8765/test-page';
const MOCK = 'http://127.0.0.1:8765';

const failures = [];
function check(cond, name, detail = '') {
  if (cond) {
    console.log(`  PASS  ${name}`);
  } else {
    console.log(`  FAIL  ${name}${detail ? ' :: ' + detail : ''}`);
    failures.push({ name, detail });
  }
}

async function resetMock() {
  await fetch(`${MOCK}/reset`, { method: 'POST' });
}
async function getRequests() {
  return await (await fetch(`${MOCK}/requests`)).json();
}

async function waitFor(cdp, expr, timeout = 15000, interval = 150, label = 'condition') {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try {
      last = await cdp.evaluate(expr);
      if (last) return last;
    } catch (err) {
      last = 'ERR:' + err.message;
    }
    await sleep(interval);
  }
  throw new Error(`Timeout waiting for ${label}: last=${JSON.stringify(last)}`);
}

async function isTabTarget(cdp) {
  return await cdp.evaluate(`(async () => Boolean(await chrome.tabs.getCurrent().catch(() => null)))()`);
}

async function ensureSidePanel(port) {
  async function findPanel() {
    const targets = (await listTargets(port)).filter(t => t.type === 'page' && t.url === EXT_URL);
    for (const t of targets) {
      const conn = await connectToTarget(port, x => x.id === t.id);
      const isTab = await isTabTarget(conn.cdp);
      if (!isTab) return conn.cdp;
      conn.cdp.close();
    }
    return null;
  }

  let panel = await findPanel();
  if (!panel) {
    let extTab = (await listTargets(port)).find(t => t.type === 'page' && t.url === EXT_URL);
    if (!extTab) {
      extTab = await newTab(port, EXT_URL);
      await sleep(1200);
    }
    const conn = await connectToTarget(port, x => x.id === extTab.id);
    await conn.cdp.evaluate(`(async () => {
      const win = await chrome.windows.getCurrent();
      await chrome.sidePanel.open({ windowId: win.id });
      return true;
    })()`);
    await sleep(1800);
    panel = await findPanel();
  }
  if (!panel) throw new Error('Unable to find or open side panel target');
  await panel.send('Page.enable');
  await panel.send('Page.reload');
  await sleep(1200);
  return panel;
}

async function ensureTestPage(port) {
  let target = (await listTargets(port)).find(t => t.type === 'page' && t.url === TEST_URL);
  if (!target) {
    target = await newTab(port, TEST_URL);
    await sleep(1500);
  }
  const { cdp } = await connectToTarget(port, x => x.id === target.id);
  await cdp.send('Page.enable');
  await cdp.send('Page.reload');
  await waitFor(cdp, `document.readyState === 'complete'`, 10000, 100, 'test page load');
  await cdp.send('Page.bringToFront');
  await sleep(600);
  return cdp;
}

async function reloadTestPage(testCdp) {
  await testCdp.send('Page.reload');
  await waitFor(testCdp, `document.readyState === 'complete'`, 10000, 100, 'test page reload');
  await testCdp.evaluate(`window.scrollTo(0, 0)`);
  await testCdp.send('Page.bringToFront');
  await sleep(600);
}

async function openSettingsModal(panel) {
  await panel.evaluate(`(() => { document.getElementById('settingsBtn').click(); return true; })()`);
  await waitFor(panel, `!document.getElementById('settingsModal').classList.contains('hidden')`, 3000, 100, 'settings modal open');
}

async function saveProviderViaUI(panel, type, cfg = {}) {
  await openSettingsModal(panel);
  const payload = {
    type,
    apiBase: cfg.apiBase ?? '',
    apiKey: cfg.apiKey ?? '',
    model: cfg.model ?? '',
    extraHeaders: cfg.extraHeaders ?? '',
    systemPrompt: cfg.systemPrompt ?? ''
  };
  await panel.evaluate(`(() => {
    const sel = document.getElementById('providerSelect');
    sel.value = ${JSON.stringify(payload.type)};
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('apiBaseInput').value = ${JSON.stringify(payload.apiBase)};
    document.getElementById('apiKeyInput').value = ${JSON.stringify(payload.apiKey)};
    document.getElementById('modelInput').value = ${JSON.stringify(payload.model)};
    document.getElementById('maxStepsInput').value = '8';
    document.getElementById('extraHeadersInput').value = ${JSON.stringify(payload.extraHeaders)};
    document.getElementById('systemPromptInput').value = ${JSON.stringify(payload.systemPrompt)};
    document.getElementById('settingsForm').requestSubmit();
    return true;
  })()`);
  await sleep(500);
  await waitFor(panel, `document.getElementById('settingsModal').classList.contains('hidden') || !document.getElementById('settingsError').classList.contains('hidden')`, 12000, 150, `save ${type}`);
  return await panel.evaluate(`(async () => ({
    modalHidden: document.getElementById('settingsModal').classList.contains('hidden'),
    error: document.getElementById('settingsError').classList.contains('hidden') ? '' : document.getElementById('settingsError').textContent,
    storage: await chrome.storage.local.get(null)
  }))()`);
}

async function configureViaUI(panel) {
  const res = await saveProviderViaUI(panel, 'deepseek', {
    apiBase: 'http://127.0.0.1:8765/v1',
    apiKey: 'test-deepseek-key',
    model: 'deepseek-chat'
  });
  await sleep(200);
  const ui = await panel.evaluate(`({
    connectionText: document.getElementById('connectionText').textContent,
    bannerHidden: document.getElementById('configBanner').classList.contains('hidden')
  })`);
  return {
    settings: res.storage.dsh_providers?.deepseek,
    auth: res.storage.dsh_auth,
    activeProvider: res.storage.dsh_active_provider,
    modalHidden: res.modalHidden,
    error: res.error,
    bannerHidden: ui.bannerHidden,
    connectionText: ui.connectionText
  };
}
async function setMode(panel, mode) {
  await panel.evaluate(`(() => { document.querySelector('[data-mode="${mode}"]').click(); return true; })()`);
  await sleep(200);
  return await panel.evaluate(`({
    active: document.querySelector('.perm-btn.active')?.dataset.mode || null,
    current: document.getElementById('permissionCurrent')?.textContent || '',
    hint: document.getElementById('permissionHint')?.textContent || ''
  })`);
}

async function newChat(panel) {
  await panel.evaluate(`(() => { document.getElementById('newChatBtn').click(); return true; })()`);
  await sleep(250);
}

async function sendPromptAndWait(panel, prompt) {
  const before = await panel.evaluate(`document.querySelectorAll('.msg-assistant:not(.hidden)').length`);
  await panel.evaluate(`(() => {
    const input = document.getElementById('promptInput');
    input.value = ${JSON.stringify(prompt)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('sendBtn').click();
    return true;
  })()`);
  await waitFor(panel, `(() => {
    const assistantCount = document.querySelectorAll('.msg-assistant:not(.hidden)').length;
    const errors = document.querySelectorAll('.error-card').length;
    return (assistantCount > ${before} || errors > 0) &&
      !document.getElementById('promptInput').disabled &&
      !document.querySelector('.tool-state.running');
  })()`, 25000, 150, `response for ${prompt}`);
  await sleep(400);
  return await panel.evaluate(`(() => ({
    assistantTexts: [...document.querySelectorAll('.msg-assistant:not(.hidden) .assistant-body')].map(e => e.innerText.trim()).filter(Boolean),
    tools: [...document.querySelectorAll('.tool-card')].map(c => ({
      title: c.querySelector('.tool-title')?.textContent || '',
      state: c.querySelector('.tool-state')?.textContent || '',
      meta: c.querySelector('.tool-meta')?.textContent || '',
      detail: c.querySelector('pre')?.textContent || ''
    })),
    errors: [...document.querySelectorAll('.error-card')].map(e => e.innerText.trim()),
    notices: [...document.querySelectorAll('.notice')].map(e => e.innerText.trim()),
    permission: document.getElementById('permissionCurrent')?.textContent || ''
  }))()`);
}

function lastAssistant(ui) {
  return ui.assistantTexts.length ? ui.assistantTexts[ui.assistantTexts.length - 1] : '';
}

async function pageState(testCdp) {
  return await testCdp.evaluate(`({
    scrollY: Math.round(window.scrollY),
    maxScrollY: Math.max(0, document.documentElement.scrollHeight - window.innerHeight),
    clickCount: window.__clickCount || 0,
    clickResult: document.getElementById('clickResult')?.textContent || '',
    inputValue: document.getElementById('nameInput')?.value || '',
    formResult: document.getElementById('formResult')?.textContent || ''
  })`);
}
function toolStates(ui) {
  return ui.tools.map(t => `${t.title}:${t.state}:${t.meta}`).join(' | ');
}

async function runReadSummary(port, panel, testCdp) {
  console.log('\n[1] 只读模式读取页面');
  await resetMock();
  await reloadTestPage(testCdp);
  await newChat(panel);
  const mode = await setMode(panel, 'read');
  check(mode.active === 'read', '权限按钮切到仅读取', JSON.stringify(mode));
  const ui = await sendPromptAndWait(panel, '总结当前页面');
  const text = lastAssistant(ui);
  check(text.includes('DeepSeek Harness 测试页面'), '回复包含页面标题', text.slice(0, 200));
  check(text.includes('关键字 alpha-harness-2026：已找到'), '回复包含页面正文关键字', text.slice(0, 200));
  const readCard = ui.tools.find(t => t.title === '读取页面');
  check(Boolean(readCard) && readCard.state === '完成', '读取页面工具执行成功', toolStates(ui));
  const reqs = await getRequests();
  const firstTools = reqs[0]?.toolNames || [];
  check(JSON.stringify(firstTools) === JSON.stringify(['read_page', 'find_elements', 'web_search', 'fetch_url']), '只读模式下发页面只读工具和联网工具', JSON.stringify(firstTools));
  check(reqs.length >= 2, '完成多轮工具调用', `requests=${reqs.length}`);
  const ps = await pageState(testCdp);
  check(ps.scrollY === 0, '只读模式未滚动页面', JSON.stringify(ps));
}

async function runReadGate(port, panel, testCdp) {
  console.log('\n[2] 只读模式下强制执行滚动应被拒绝');
  await resetMock();
  await reloadTestPage(testCdp);
  await newChat(panel);
  await setMode(panel, 'read');
  const ui = await sendPromptAndWait(panel, '强制滚动测试');
  const text = lastAssistant(ui);
  check(text.includes('禁止滚动页面'), '模型返回权限拒绝信息', text.slice(0, 240));
  const scrollCard = ui.tools.find(t => t.title === '滚动页面');
  check(Boolean(scrollCard) && scrollCard.state === '失败', '滚动工具显示失败', toolStates(ui));
  check(scrollCard && scrollCard.detail.includes('PERMISSION_DENIED'), '工具结果包含 PERMISSION_DENIED', scrollCard ? scrollCard.detail.slice(0, 300) : 'no card');
  const ps = await pageState(testCdp);
  check(ps.scrollY === 0, '页面没有被实际滚动', JSON.stringify(ps));
}

async function runScrollMode(port, panel, testCdp) {
  console.log('\n[3] 仅滚动模式滚动到底部');
  await resetMock();
  await reloadTestPage(testCdp);
  await newChat(panel);
  const mode = await setMode(panel, 'scroll');
  check(mode.active === 'scroll', '权限按钮切到仅滚动', JSON.stringify(mode));
  const ui = await sendPromptAndWait(panel, '滚动到底部');
  const text = lastAssistant(ui);
  check(text.includes('滚动结果：ok=true'), '回复确认滚动成功', text.slice(0, 240));
  check(text.includes('atBottom=true'), '回复确认到达底部', text.slice(0, 240));
  const scrollCard = ui.tools.find(t => t.title === '滚动页面');
  check(Boolean(scrollCard) && scrollCard.state === '完成', '滚动工具执行成功', toolStates(ui));
  const ps = await pageState(testCdp);
  check(ps.scrollY > 0 && ps.scrollY >= ps.maxScrollY - 5, '测试页实际滚动到底部', JSON.stringify(ps));
  const reqs = await getRequests();
  const tools = reqs[0]?.toolNames || [];
  check(tools.includes('scroll_page'), '仅滚动模式下发 scroll_page', JSON.stringify(tools));
  check(!tools.includes('click_element') && !tools.includes('fill_element'), '仅滚动模式不下发点击/输入工具', JSON.stringify(tools));
}
async function runScrollClickDenied(port, panel, testCdp) {
  console.log('\n[4] 仅滚动模式下点击应被拒绝');
  await resetMock();
  await reloadTestPage(testCdp);
  await newChat(panel);
  await setMode(panel, 'scroll');
  const ui = await sendPromptAndWait(panel, '点击按钮');
  const text = lastAssistant(ui);
  check(text.includes('点击结果：ok=false'), '模型收到点击失败结果', text.slice(0, 260));
  check(text.includes('权限不足'), '回复包含权限不足说明', text.slice(0, 260));
  const clickCard = ui.tools.find(t => t.title === '点击页面');
  check(Boolean(clickCard) && clickCard.state === '失败', '点击工具显示失败', toolStates(ui));
  const ps = await pageState(testCdp);
  check(ps.clickCount === 0, '页面按钮未被点击', JSON.stringify(ps));
  check(ps.clickResult === '按钮尚未点击。', '页面点击结果未变化', ps.clickResult);
}

async function runInteractClick(port, panel, testCdp) {
  console.log('\n[5] 可点击模式下点击页面按钮');
  await resetMock();
  await reloadTestPage(testCdp);
  await newChat(panel);
  const mode = await setMode(panel, 'interact');
  check(mode.active === 'interact', '权限按钮切到可点击', JSON.stringify(mode));
  const ui = await sendPromptAndWait(panel, '点击按钮');
  const text = lastAssistant(ui);
  check(text.includes('点击结果：ok=true'), '模型收到点击成功结果', text.slice(0, 260));
  check(text.includes('点击我执行测试'), '回复包含按钮标签', text.slice(0, 260));
  const findCard = ui.tools.find(t => t.title === '查找元素');
  const clickCard = ui.tools.find(t => t.title === '点击页面');
  check(Boolean(findCard) && findCard.state === '完成', '查找元素工具成功', toolStates(ui));
  check(Boolean(clickCard) && clickCard.state === '完成', '点击工具成功', toolStates(ui));
  const ps = await pageState(testCdp);
  check(ps.clickCount === 1, '页面按钮被点击一次', JSON.stringify(ps));
  check(ps.clickResult.includes('click-ok-2026'), '页面点击回调已执行', ps.clickResult);
  const reqs = await getRequests();
  const tools = reqs[0]?.toolNames || [];
  check(['read_page','find_elements','scroll_page','click_element','fill_element'].every(n => tools.includes(n)), '可点击模式下发全部工具', JSON.stringify(tools));
}

async function runInteractFill(port, panel, testCdp) {
  console.log('\n[6] 可点击模式下填写输入框');
  await resetMock();
  await reloadTestPage(testCdp);
  await newChat(panel);
  await setMode(panel, 'interact');
  const ui = await sendPromptAndWait(panel, '输入测试');
  const text = lastAssistant(ui);
  check(text.includes('输入结果：ok=true'), '模型收到输入成功结果', text.slice(0, 260));
  check(text.includes('filledLength=11'), '回复包含输入长度', text.slice(0, 260));
  const fillCard = ui.tools.find(t => t.title === '输入内容');
  check(Boolean(fillCard) && fillCard.state === '完成', '输入工具成功', toolStates(ui));
  const ps = await pageState(testCdp);
  check(ps.inputValue === '测试输入内容-2026', '测试页输入框值正确', JSON.stringify(ps));
  check(ui.errors.length === 0, '无界面错误卡片', JSON.stringify(ui.errors));
}

(async () => {
  const port = Number(process.argv[2] || 9333);
  const browser = process.argv[3] || `port-${port}`;
  const shotPath = process.argv[4] || null;
  console.log(`\n=== DeepSeek Harness Sidebar E2E: ${browser} (CDP ${port}) ===`);

  const panel = await ensureSidePanel(port);
  const testCdp = await ensureTestPage(port);
  await testCdp.send('Page.bringToFront');
  await sleep(300);
  await panel.evaluate(`chrome.storage.local.clear()`);
  await panel.send('Page.reload');
  await sleep(1300);
  await testCdp.send('Page.bringToFront');
  await sleep(400);
  await waitFor(panel, `document.getElementById('pageTitle')?.textContent?.includes('DeepSeek Harness 测试页面')`, 8000, 150, 'side panel active tab');

  const cfg = await configureViaUI(panel);
  check(cfg.modalHidden === true && !cfg.error, 'DeepSeek 账号登录表单保存成功', JSON.stringify({ modalHidden: cfg.modalHidden, error: cfg.error }));
  check(cfg.settings?.apiBase === 'http://127.0.0.1:8765/v1', '设置界面保存 DeepSeek 连接地址', JSON.stringify(cfg.settings));
  check(cfg.auth?.loggedIn === true && cfg.auth?.verified === true, 'DeepSeek 账号登录成功并写入本机存储', JSON.stringify(cfg.auth));
  check(cfg.bannerHidden === true, '登录后连接提示条隐藏', String(cfg.bannerHidden));
  check(cfg.connectionText.includes('DeepSeek API Key 已保存'), '连接栏显示 DeepSeek API Key 已保存', cfg.connectionText);

  await panel.send('Page.reload');
  await sleep(1200);
  await testCdp.send('Page.bringToFront');
  await sleep(400);
  await waitFor(panel, `document.getElementById('pageTitle')?.textContent?.includes('DeepSeek Harness 测试页面')`, 8000, 150, 'side panel after reload');
  const persistedUi = await panel.evaluate(`(async () => ({
    connectionText: document.getElementById('connectionText').textContent,
    bannerHidden: document.getElementById('configBanner').classList.contains('hidden'),
    auth: (await chrome.storage.local.get('dsh_auth')).dsh_auth
  }))()`);
  check(persistedUi.connectionText.includes('DeepSeek API Key 已保存'), '重新打开侧边栏后显示 API Key 已保存', persistedUi.connectionText);
  check(persistedUi.bannerHidden === true && persistedUi.auth?.loggedIn === true, '重新打开侧边栏后仍保持登录状态', JSON.stringify(persistedUi));

  const layout = await panel.evaluate(`(() => {
    const composer = document.querySelector('.composer-wrap').getBoundingClientRect();
    const chat = document.querySelector('.chat').getBoundingClientRect();
    return {
      innerHeight,
      composerTop: Math.round(composer.top),
      composerBottom: Math.round(composer.bottom),
      chatBottom: Math.round(chat.bottom)
    };
  })()`);
  check(Math.abs(layout.composerBottom - layout.innerHeight) <= 2 && layout.chatBottom <= layout.composerTop + 1, '侧边栏底部输入区布局固定', JSON.stringify(layout));

  panel.events.length = 0;
  await runReadSummary(port, panel, testCdp);
  await runReadGate(port, panel, testCdp);
  await runScrollMode(port, panel, testCdp);
  await runScrollClickDenied(port, panel, testCdp);
  await runInteractClick(port, panel, testCdp);
  await runInteractFill(port, panel, testCdp);

  const exceptions = panel.events.filter(e => e.method === 'Runtime.exceptionThrown');
  check(exceptions.length === 0, '侧边栏运行期间无未捕获异常', exceptions.map(e => e.params?.exceptionDetails?.text || '').join('; '));

  if (shotPath) {
    await sleep(400);
    const shot = await panel.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log('screenshot saved:', shotPath);
  }

  testCdp.close();
  panel.close();

  if (failures.length) {
    console.log(`\n${browser}: FAILED (${failures.length})`);
    for (const f of failures) console.log(` - ${f.name}${f.detail ? ': ' + f.detail : ''}`);
    process.exitCode = 1;
  } else {
    console.log(`\n${browser}: ALL CHECKS PASSED`);
  }
})().catch(err => {
  console.error('\nE2E ERROR:', err.stack || err);
  process.exit(1);
});