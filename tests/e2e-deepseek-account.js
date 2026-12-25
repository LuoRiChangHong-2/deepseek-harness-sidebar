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
async function resetMock() { await fetch(`${MOCK}/reset`, { method: 'POST' }); }
async function getRequests() { return await (await fetch(`${MOCK}/requests`)).json(); }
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
async function ensureTestPage(port) {
  let target = (await listTargets(port)).find(t => t.type === 'page' && t.url === TEST_URL);
  if (!target) { target = await newTab(port, TEST_URL); await sleep(1500); }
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
  await testCdp.send('Page.bringToFront');
  await sleep(600);
}
async function reloadPanel(panel, testCdp) {
  await panel.send('Page.reload');
  await sleep(1300);
  await testCdp.send('Page.bringToFront');
  await sleep(400);
  await waitFor(panel, `document.getElementById('pageTitle')?.textContent?.includes('DeepSeek Harness 测试页面')`, 8000, 150, 'side panel ready');
}
async function openSettings(panel) {
  const isOpen = await panel.evaluate(`!document.getElementById('settingsModal').classList.contains('hidden')`);
  if (!isOpen) {
    await panel.evaluate(`(() => { document.getElementById('settingsBtn').click(); return true; })()`);
    await waitFor(panel, `!document.getElementById('settingsModal').classList.contains('hidden')`, 3000, 100, 'settings modal open');
  }
}
async function closeSettings(panel) {
  const isOpen = await panel.evaluate(`!document.getElementById('settingsModal').classList.contains('hidden')`);
  if (isOpen) {
    await panel.evaluate(`(() => { document.getElementById('cancelSettingsBtn').click(); return true; })()`);
    await sleep(200);
  }
}
async function newChat(panel) {
  await panel.evaluate(`(() => { document.getElementById('newChatBtn').click(); return true; })()`);
  await sleep(200);
}
async function setMode(panel, mode) {
  await panel.evaluate(`(() => { document.querySelector('[data-mode="${mode}"]').click(); return true; })()`);
  await sleep(150);
}
async function pageState(testCdp) {
  return await testCdp.evaluate(`({
    scrollY: Math.round(window.scrollY),
    clickCount: window.__clickCount || 0,
    clickResult: document.getElementById('clickResult')?.textContent || '',
    inputValue: document.getElementById('nameInput')?.value || ''
  })`);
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
    reasoningTexts: [...document.querySelectorAll('.reasoning:not(.hidden) .reasoning-body')].map(e => (e.textContent || '').trim()).filter(Boolean),
    tools: [...document.querySelectorAll('.tool-card')].map(c => ({
      title: c.querySelector('.tool-title')?.textContent || '',
      state: c.querySelector('.tool-state')?.textContent || '',
      meta: c.querySelector('.tool-meta')?.textContent || ''
    })),
    errors: [...document.querySelectorAll('.error-card')].map(e => e.innerText.trim()),
    notices: [...document.querySelectorAll('.notice')].map(e => e.innerText.trim())
  }))()`);
}
(async () => {
  const port = Number(process.argv[2] || 9333);
  const browser = process.argv[3] || `port-${port}`;
  const shotPath = process.argv[4] || null;
  console.log(`\n=== DeepSeek Account (Harness OAuth) E2E: ${browser} (CDP ${port}) ===`);

  const panel = await ensurePanel(port);
  const testCdp = await ensureTestPage(port);
  await testCdp.send('Page.bringToFront');
  await sleep(300);
  await panel.evaluate(`chrome.storage.local.clear()`);
  await reloadPanel(panel, testCdp);

  // Default state
  console.log('\n[1] 默认显示 DeepSeek 账号登录入口');
  const defaultUi = await panel.evaluate(`({
    connectionText: document.getElementById('connectionText').textContent,
    bannerHidden: document.getElementById('configBanner').classList.contains('hidden')
  })`);
  check(defaultUi.connectionText.includes('DeepSeek 账号未登录'), '默认连接栏提示 DeepSeek 账号未登录', JSON.stringify(defaultUi));
  check(defaultUi.bannerHidden === false, '未登录时显示登录提示条', JSON.stringify(defaultUi));

  await openSettings(panel);
  const modalInitial = await panel.evaluate(`({
    provider: document.getElementById('providerSelect').value,
    loginVisible: !document.getElementById('accountLoginBtn').classList.contains('hidden'),
    apiBaseHidden: document.getElementById('apiBaseField').classList.contains('hidden'),
    apiKeyHidden: document.getElementById('apiKeyField').classList.contains('hidden'),
    accountFieldsHidden: document.getElementById('accountBaseFields').classList.contains('hidden'),
    accountTitle: document.getElementById('accountTitle').textContent
  })`);
  check(modalInitial.provider === 'deepseek-account', '默认选中 DeepSeek 账号（Harness 授权）', JSON.stringify(modalInitial));
  check(modalInitial.loginVisible === true && modalInitial.apiBaseHidden === true && modalInitial.apiKeyHidden === true, '账号模式显示登录按钮且隐藏 API Key 输入', JSON.stringify(modalInitial));
  check(modalInitial.accountFieldsHidden === false, '账号高级字段可用于测试配置', JSON.stringify(modalInitial));

  // Login via mock Harness OAuth PKCE flow
  console.log('\n[2] 通过 Harness 同款浏览器授权流程登录');
  await panel.evaluate(`(() => {
    document.getElementById('accountPlatformBaseInput').value = 'http://127.0.0.1:8765';
    document.getElementById('accountInferenceBaseInput').value = 'http://127.0.0.1:8765/anthropic';
    document.getElementById('modelInput').value = 'deepseek-flash';
    document.getElementById('reasoningEffortInput').value = 'high';
    document.getElementById('accountLoginBtn').click();
    return true;
  })()`);
  await waitFor(panel, `(async () => {
    const stored = await chrome.storage.local.get('dsh_deepseek_account');
    return Boolean(stored.dsh_deepseek_account && stored.dsh_deepseek_account.loggedIn && stored.dsh_deepseek_account.token);
  })()`, 25000, 250, 'DeepSeek account logged in');
  await sleep(700);

  const loginState = await panel.evaluate(`(async () => {
    const stored = await chrome.storage.local.get(null);
    return {
      account: stored.dsh_deepseek_account,
      provider: stored.dsh_providers && stored.dsh_providers['deepseek-account'],
      activeProvider: stored.dsh_active_provider,
      accountTitle: document.getElementById('accountTitle').textContent,
      accountSub: document.getElementById('accountSub').textContent,
      logoutHidden: document.getElementById('logoutBtn').classList.contains('hidden'),
      loginHidden: document.getElementById('accountLoginBtn').classList.contains('hidden'),
      model: document.getElementById('modelInput').value
    };
  })()`);
  check(loginState.account?.loggedIn === true, 'OAuth 回调与 auth_exchange 成功写入账号登录状态', JSON.stringify({ loggedIn: loginState.account?.loggedIn }));
  check(String(loginState.account?.token || '').startsWith('mock-account-token-'), '登录 token 已保存到本机', 'token missing');
  check(loginState.account?.issuer === 'http://127.0.0.1:8765', '登录 issuer 与 Platform 地址一致', String(loginState.account?.issuer));
  check(loginState.account?.user?.name === '测试用户', '账号资料已拉取并保存', JSON.stringify(loginState.account?.user));
  check(Array.isArray(loginState.account?.models) && loginState.account.models.some(m => m.id === 'deepseek-flash'), '账号模型列表已拉取', JSON.stringify(loginState.account?.models));
  check(loginState.activeProvider === 'deepseek-account', '当前连接切到 DeepSeek 账号', String(loginState.activeProvider));
  check(loginState.provider?.platformBase === 'http://127.0.0.1:8765' && loginState.provider?.inferenceBase === 'http://127.0.0.1:8765/anthropic', '账号平台与推理地址已保存', JSON.stringify(loginState.provider));
  check(loginState.model === 'deepseek-flash', '账号模型已保存', String(loginState.model));
  check(loginState.accountTitle.includes('已登录：测试用户') && loginState.accountSub.includes('登录状态已保存'), '设置页账号卡片显示已登录信息', JSON.stringify({ title: loginState.accountTitle, sub: loginState.accountSub }));
  check(loginState.logoutHidden === false && loginState.loginHidden === true, '登录后显示退出登录按钮', JSON.stringify({ logoutHidden: loginState.logoutHidden, loginHidden: loginState.loginHidden }));

  await closeSettings(panel);
  const loggedInUi = await panel.evaluate(`({
    connectionText: document.getElementById('connectionText').textContent,
    bannerHidden: document.getElementById('configBanner').classList.contains('hidden')
  })`);
  check(loggedInUi.connectionText.includes('DeepSeek 账号：测试用户') && loggedInUi.bannerHidden === true, '连接栏显示账号已登录且登录提示条隐藏', JSON.stringify(loggedInUi));

  // Reopen side panel (page reload) keeps login
  console.log('\n[3] 重新打开侧边栏仍保持登录');
  await reloadPanel(panel, testCdp);
  const persisted = await panel.evaluate(`(async () => {
    const stored = await chrome.storage.local.get('dsh_deepseek_account');
    return { text: document.getElementById('connectionText').textContent, bannerHidden: document.getElementById('configBanner').classList.contains('hidden'), auth: stored.dsh_deepseek_account };
  })()`);
  check(persisted.text.includes('DeepSeek 账号：测试用户') && persisted.auth?.loggedIn === true, '刷新/重新打开侧边栏后保持登录', JSON.stringify({ text: persisted.text, loggedIn: persisted.auth?.loggedIn }));

  // Account chat through Anthropic Messages API with tool_use/tool_result
  console.log('\n[4] DeepSeek 账号对话 + Anthropic Messages 工具调用');
  await resetMock();
  await reloadTestPage(testCdp);
  await newChat(panel);
  await setMode(panel, 'read');
  const readUi = await sendPromptAndWait(panel, '总结当前页面');
  const readText = readUi.assistantTexts[readUi.assistantTexts.length - 1] || '';
  check(readText.includes('（账号通道）页面标题：DeepSeek Harness 测试页面'), '账号通道返回页面总结', readText.slice(0, 220));
  check(readText.includes('关键字 alpha-harness-2026：已找到'), '账号通道读取到页面正文关键字', readText.slice(0, 220));
  check(readUi.reasoningTexts.some(t => t.includes('已通过 DeepSeek 账号读取页面内容')), '账号流式 thinking 内容正确渲染', JSON.stringify(readUi.reasoningTexts));
  const readCard = readUi.tools.find(t => t.title === '读取页面');
  check(Boolean(readCard) && readCard.state === '完成', '读取页面工具通过账号通道执行成功', JSON.stringify(readUi.tools));
  const readReqs = (await getRequests()).filter(r => r.kind === 'anthropic');
  check(readReqs.length >= 2, '账号通道完成多轮工具调用', `requests=${readReqs.length}`);
  check(readReqs.every(r => r.accountAuthPresent === true && r.authPresent === false), '账号请求使用 x-dsh-auth-token 且不带 Bearer', JSON.stringify(readReqs.map(r => ({ a: r.authPresent, x: r.accountAuthPresent }))));
  check(readReqs.every(r => r.model === 'deepseek-flash'), '账号请求使用 deepseek-flash 模型', JSON.stringify(readReqs.map(r => r.model)));
  const lastReadReq = readReqs[readReqs.length - 1];
  check(Array.isArray(lastReadReq.toolResults) && lastReadReq.toolResults.some(t => t.name === 'read_page' && t.ok === true), 'tool_result 正确回传给账号模型', JSON.stringify(lastReadReq.toolResults));
  check(readUi.errors.length === 0, '账号对话无错误卡片', JSON.stringify(readUi.errors));
  console.log('\n[5] 账号通道下多步工具调用（点击按钮）');
  await resetMock();
  await reloadTestPage(testCdp);
  await newChat(panel);
  await setMode(panel, 'interact');
  const clickUi = await sendPromptAndWait(panel, '点击按钮');
  const clickText = clickUi.assistantTexts[clickUi.assistantTexts.length - 1] || '';
  check(clickText.includes('点击结果：ok=true'), '账号通道点击请求返回成功', clickText.slice(0, 220));
  check(clickText.includes('点击我执行测试'), '账号通道回复包含按钮标签', clickText.slice(0, 220));
  const findCard = clickUi.tools.find(t => t.title === '查找元素');
  const clickCard = clickUi.tools.find(t => t.title === '点击页面');
  check(Boolean(findCard) && findCard.state === '完成', '账号通道查找元素成功', JSON.stringify(clickUi.tools));
  check(Boolean(clickCard) && clickCard.state === '完成', '账号通道点击工具成功', JSON.stringify(clickUi.tools));
  const clickState = await pageState(testCdp);
  check(clickState.clickCount === 1 && clickState.clickResult.includes('click-ok-2026'), '测试页按钮被实际点击', JSON.stringify(clickState));
  const clickReqs = (await getRequests()).filter(r => r.kind === 'anthropic');
  check(clickReqs.length >= 3 && clickReqs.every(r => r.accountAuthPresent === true && r.authPresent === false), '账号通道多步请求全部携带账号 token', `requests=${clickReqs.length}`);
  const lastClickReq = clickReqs[clickReqs.length - 1];
  check(Array.isArray(lastClickReq.toolResults) && lastClickReq.toolResults.some(t => t.name === 'find_elements') && lastClickReq.toolResults.some(t => t.name === 'click_element'), '多个 tool_result 正确回传', JSON.stringify(lastClickReq.toolResults));

  console.log('\n[5b] 账号通道截图查看+点击（Anthropic image block）');
  await resetMock();
  await newChat(panel);
  await panel.evaluate(`(() => { try { chrome.desktopCapture.chooseDesktopMedia = (sources, cb) => { setTimeout(() => cb(''), 0); return 1; }; } catch {} return true; })()`);
  await setMode(panel, 'screenshot');
  const shotUi = await sendPromptAndWait(panel, '账号截图测试');
  const shotText = shotUi.assistantTexts[shotUi.assistantTexts.length - 1] || '';
  check(shotText.includes('账号截图结果：hasImage=true'), 'Anthropic 请求附带 base64 截图', shotText);
  check(shotText.includes('imagePrefix=data:image/jpeg;base64,'), 'Anthropic image block 使用 JPEG 数据', shotText);
  check(shotText.includes('tools=') && !shotText.includes('read_page'), '截图模式不下发 read_page 工具', shotText);
  check(shotUi.errors.length === 0, '账号截图模式无错误卡片', JSON.stringify(shotUi.errors));
  const shotReqs = (await getRequests()).filter(r => r.kind === 'anthropic');
  check(shotReqs.length >= 1 && shotReqs.every(r => r.accountAuthPresent === true && r.hasImage === true && r.imageCount >= 1), '账号截图请求全部携带 token 与图片', JSON.stringify(shotReqs.map(r => ({ hasImage: r.hasImage, imageCount: r.imageCount, auth: r.accountAuthPresent }))));
  check(shotReqs.every(r => !r.toolNames.includes('read_page')), '账号截图请求工具列表不含 read_page', JSON.stringify(shotReqs.map(r => r.toolNames)));
  console.log('\n[6] 退出账号登录并持久化未登录状态');
  await openSettings(panel);
  await panel.evaluate(`(() => { document.getElementById('logoutBtn').click(); return true; })()`);
  await sleep(900);
  const logoutState = await panel.evaluate(`(async () => {
    const stored = await chrome.storage.local.get('dsh_deepseek_account');
    return {
      auth: stored.dsh_deepseek_account,
      accountTitle: document.getElementById('accountTitle').textContent,
      loginHidden: document.getElementById('accountLoginBtn').classList.contains('hidden'),
      logoutHidden: document.getElementById('logoutBtn').classList.contains('hidden')
    };
  })()`);
  check(logoutState.auth?.loggedIn === false && logoutState.auth?.token === '', '退出登录清除本地账号 token', JSON.stringify({ loggedIn: logoutState.auth?.loggedIn, tokenEmpty: !logoutState.auth?.token }));
  check(logoutState.accountTitle.includes('未登录') && logoutState.loginHidden === false && logoutState.logoutHidden === true, '设置页账号卡片恢复未登录', JSON.stringify(logoutState));
  await closeSettings(panel);
  const logoutUi = await panel.evaluate(`({ text: document.getElementById('connectionText').textContent, bannerHidden: document.getElementById('configBanner').classList.contains('hidden') })`);
  check(logoutUi.text.includes('未登录') && logoutUi.bannerHidden === false, '连接栏和提示条恢复未登录', JSON.stringify(logoutUi));

  await reloadPanel(panel, testCdp);
  const logoutPersisted = await panel.evaluate(`(async () => {
    const stored = await chrome.storage.local.get('dsh_deepseek_account');
    return { text: document.getElementById('connectionText').textContent, loggedIn: stored.dsh_deepseek_account?.loggedIn };
  })()`);
  check(logoutPersisted.loggedIn === false && logoutPersisted.text.includes('未登录'), '重新打开侧边栏后仍未登录', JSON.stringify(logoutPersisted));

  await resetMock();
  await panel.evaluate(`(() => {
    const input = document.getElementById('promptInput');
    input.value = '总结当前页面';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('sendBtn').click();
    return true;
  })()`);
  await sleep(600);
  const blocked = await panel.evaluate(`({
    modalHidden: document.getElementById('settingsModal').classList.contains('hidden'),
    error: document.getElementById('settingsError').textContent
  })`);
  const blockedReqs = await getRequests();
  check(blocked.modalHidden === false && blocked.error.includes('尚未登录'), '未登录发送时打开登录设置并提示', JSON.stringify(blocked));
  check(blockedReqs.filter(r => r.kind === 'anthropic').length === 0, '未登录时不会发起账号推理请求', `requests=${blockedReqs.length}`);
  await closeSettings(panel);
  await panel.evaluate(`(() => { document.getElementById('promptInput').value = ''; return true; })()`);

  console.log('\n[7] 重新登录，准备跨浏览器重启持久化验证');
  await openSettings(panel);
  await panel.evaluate(`(() => {
    document.getElementById('providerSelect').value = 'deepseek-account';
    document.getElementById('providerSelect').dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('accountPlatformBaseInput').value = 'http://127.0.0.1:8765';
    document.getElementById('accountInferenceBaseInput').value = 'http://127.0.0.1:8765/anthropic';
    document.getElementById('modelInput').value = 'deepseek-flash';
    document.getElementById('reasoningEffortInput').value = 'high';
    document.getElementById('accountLoginBtn').click();
    return true;
  })()`);
  await waitFor(panel, `(async () => {
    const stored = await chrome.storage.local.get('dsh_deepseek_account');
    return Boolean(stored.dsh_deepseek_account && stored.dsh_deepseek_account.loggedIn && stored.dsh_deepseek_account.token);
  })()`, 25000, 250, 'DeepSeek account re-login');
  await sleep(700);
  const reloginState = await panel.evaluate(`(async () => ({
    auth: (await chrome.storage.local.get('dsh_deepseek_account')).dsh_deepseek_account,
    title: document.getElementById('accountTitle').textContent
  }))()`);
  check(reloginState.auth?.loggedIn === true && reloginState.title.includes('已登录：测试用户'), '重新登录 DeepSeek 账号成功', JSON.stringify({ loggedIn: reloginState.auth?.loggedIn, title: reloginState.title }));

  const exceptions = panel.events.filter(e => e.method === 'Runtime.exceptionThrown');
  check(exceptions.length === 0, '账号登录与对话流程无未捕获异常', exceptions.map(e => e.params?.exceptionDetails?.text || '').join('; '));

  if (shotPath) {
    await sleep(300);
    const shot = await panel.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log('screenshot saved:', shotPath);
  }

  testCdp.close();
  panel.close();
  if (failures.length) {
    console.log(`\n${browser}: FAILED (${failures.length})`);
    for (const f of failures) console.log(` - ${f.name}${f.detail ? ': ' + f.detail : ''}`);
    process.exit(1);
  }
  console.log(`\n${browser}: ALL DEEPSEEK ACCOUNT CHECKS PASSED`);
  process.exit(0);
})().catch(err => { console.error('\nACCOUNT OAuth E2E ERROR:', err.stack || err); process.exit(1); });