const fs = require('fs');
const { listTargets, newTab, connectToTarget, sleep } = require('./cdp');

const EXT_ID = (process.env.DSH_EXTENSION_ID || 'flemgalbcahdkjoibpjmlnnapeinonln');
const EXT_URL = `chrome-extension://${EXT_ID}/sidepanel.html`;
const TEST_URL = 'http://127.0.0.1:8765/test-page';
const MOCK = 'http://127.0.0.1:8765';

const failures = [];
function check(cond, name, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.log(`  FAIL  ${name}${detail ? ' :: ' + detail : ''}`);
    failures.push({ name, detail });
  }
}

async function resetMock() { await fetch(`${MOCK}/reset`, { method: 'POST' }); }
async function getRequests() { return await (await fetch(`${MOCK}/requests`)).json(); }

async function waitFor(cdp, expr, timeout = 15000, interval = 150, label = 'condition') {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try {
      last = await cdp.evaluate(expr);
      if (last) return last;
    } catch (err) { last = 'ERR:' + err.message; }
    await sleep(interval);
  }
  throw new Error(`Timeout waiting for ${label}: last=${JSON.stringify(last)}`);
}

async function ensurePanel(port) {
  async function findPanel() {
    const targets = (await listTargets(port)).filter(t => t.type === 'page' && t.url === EXT_URL);
    for (const t of targets) {
      const conn = await connectToTarget(port, x => x.id === t.id);
      const isTab = await conn.cdp.evaluate(`(async () => Boolean(await chrome.tabs.getCurrent().catch(() => null)))()`);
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
    await conn.cdp.evaluate(`(async () => { const win = await chrome.windows.getCurrent(); await chrome.sidePanel.open({ windowId: win.id }); return true; })()`);
    await sleep(1800);
    panel = await findPanel();
  }
  if (!panel) throw new Error('Unable to open side panel');
  await panel.send('Page.enable');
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

async function reloadPanel(panel, testCdp) {
  await panel.send('Page.reload');
  await sleep(1200);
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

async function saveProvider(panel, type, cfg = {}) {
  await openSettings(panel);
  const payload = {
    type,
    apiBase: cfg.apiBase ?? '',
    apiKey: cfg.apiKey ?? '',
    model: cfg.model ?? ''
  };
  await panel.evaluate(`(() => {
    const sel = document.getElementById('providerSelect');
    sel.value = ${JSON.stringify(payload.type)};
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('apiBaseInput').value = ${JSON.stringify(payload.apiBase)};
    document.getElementById('apiKeyInput').value = ${JSON.stringify(payload.apiKey)};
    document.getElementById('modelInput').value = ${JSON.stringify(payload.model)};
    document.getElementById('settingsForm').requestSubmit();
    return true;
  })()`);
  await sleep(500);
  await waitFor(panel, `document.getElementById('settingsModal').classList.contains('hidden') || !document.getElementById('settingsError').classList.contains('hidden')`, 12000, 150, `save ${type}`);
  return await panel.evaluate(`(async () => ({
    modalHidden: document.getElementById('settingsModal').classList.contains('hidden'),
    error: document.getElementById('settingsError').classList.contains('hidden') ? '' : document.getElementById('settingsError').textContent,
    storage: await chrome.storage.local.get(null),
    connectionText: document.getElementById('connectionText').textContent,
    bannerHidden: document.getElementById('configBanner').classList.contains('hidden')
  }))()`);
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
    const n = document.querySelectorAll('.msg-assistant:not(.hidden)').length;
    const e = document.querySelectorAll('.error-card').length;
    return (n > ${before} || e > 0) && !document.getElementById('promptInput').disabled && !document.querySelector('.tool-state.running');
  })()`, 25000, 150, `response for ${prompt}`);
  await sleep(350);
  return await panel.evaluate(`(() => {
    const texts = [...document.querySelectorAll('.msg-assistant:not(.hidden) .assistant-body')].map(e => e.innerText.trim()).filter(Boolean);
    return { last: texts[texts.length - 1] || '', errors: [...document.querySelectorAll('.error-card')].map(e => e.innerText.trim()) };
  })()`);
}

async function newChat(panel) {
  await panel.evaluate(`(() => { document.getElementById('newChatBtn').click(); return true; })()`);
  await sleep(200);
}

async function setMode(panel, mode) {
  await panel.evaluate(`(() => { document.querySelector('[data-mode="${mode}"]').click(); return true; })()`);
  await sleep(150);
}
(async () => {
  const port = Number(process.argv[2] || 9333);
  const browser = process.argv[3] || `port-${port}`;
  const shotPath = process.argv[4] || null;
  console.log(`\n=== DeepSeek Account & Multi-API E2E: ${browser} (CDP ${port}) ===`);

  const panel = await ensurePanel(port);
  const testCdp = await ensureTestPage(port);
  await testCdp.send('Page.bringToFront');
  await sleep(300);
  await panel.evaluate(`chrome.storage.local.clear()`);
  await reloadPanel(panel, testCdp);

  // 1. DeepSeek 账号登录
  console.log('\n[1] DeepSeek 账号登录');
  const login = await saveProvider(panel, 'deepseek', {
    apiBase: 'http://127.0.0.1:8765/v1',
    apiKey: 'test-deepseek-key',
    model: 'deepseek-chat'
  });
  check(login.modalHidden === true && !login.error, 'DeepSeek 登录保存成功', JSON.stringify({ modalHidden: login.modalHidden, error: login.error }));
  check(login.storage.dsh_auth?.loggedIn === true && login.storage.dsh_auth?.verified === true, '登录状态写入本机且在线验证成功', JSON.stringify(login.storage.dsh_auth));
  check(login.storage.dsh_providers?.deepseek?.apiKey === 'test-deepseek-key', 'API Key 已保存在本机', 'key mismatch');
  check(login.connectionText.includes('DeepSeek API Key 已保存'), '连接栏显示 DeepSeek API Key 已保存', login.connectionText);
  check(login.bannerHidden === true, '登录后不显示登录提示条', String(login.bannerHidden));

  // 2. 错误 API Key 被拒绝
  console.log('\n[2] 错误 API Key 登录应被拒绝');
  await openSettings(panel);
  await panel.evaluate(`(() => {
    document.getElementById('providerSelect').value = 'deepseek';
    document.getElementById('providerSelect').dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('apiBaseInput').value = 'http://127.0.0.1:8765/v1';
    document.getElementById('apiKeyInput').value = 'wrong-key';
    document.getElementById('settingsForm').requestSubmit();
    return true;
  })()`);
  await waitFor(panel, `!document.getElementById('settingsError').classList.contains('hidden')`, 10000, 150, 'invalid key error');
  const invalidState = await panel.evaluate(`(async () => ({
    error: document.getElementById('settingsError').textContent,
    modalHidden: document.getElementById('settingsModal').classList.contains('hidden'),
    storage: await chrome.storage.local.get(null)
  }))()`);
  check(invalidState.modalHidden === false, '错误 Key 时设置弹窗保持打开', JSON.stringify(invalidState));
  check(invalidState.error.includes('无效'), '错误 Key 显示无效提示', invalidState.error);
  check(invalidState.storage.dsh_providers?.deepseek?.apiKey === 'test-deepseek-key' && invalidState.storage.dsh_auth?.loggedIn === true, '错误 Key 未覆盖原登录状态', JSON.stringify({ key: invalidState.storage.dsh_providers?.deepseek?.apiKey, auth: invalidState.storage.dsh_auth }));
  await closeSettings(panel);

  // 3. 接入其他 OpenAI 兼容 API
  console.log('\n[3] 接入其他 OpenAI 兼容 API');
  const customSave = await saveProvider(panel, 'custom', {
    apiBase: 'http://127.0.0.1:8765/v1',
    apiKey: 'other-api-key',
    model: 'gpt-4o-mini'
  });
  check(customSave.modalHidden === true && !customSave.error, '其他 API 保存成功', JSON.stringify({ modalHidden: customSave.modalHidden, error: customSave.error }));
  check(customSave.storage.dsh_active_provider === 'custom', '当前连接切换为其他 API', String(customSave.storage.dsh_active_provider));
  check(customSave.storage.dsh_providers?.deepseek?.apiKey === 'test-deepseek-key' && customSave.storage.dsh_auth?.loggedIn === true, '切换其他 API 后 DeepSeek 登录仍保留', 'deepseek auth lost');
  check(customSave.connectionText.includes('其他 API'), '连接栏显示其他 API', customSave.connectionText);

  await resetMock();
  await newChat(panel);
  await setMode(panel, 'read');
  const customRes = await sendPromptAndWait(panel, '总结当前页面');
  check(customRes.last.includes('DeepSeek Harness 测试页面'), '其他 API 能读取并回答页面内容', customRes.last.slice(0, 200));
  const customReqs = await getRequests();
  const customReq = customReqs[customReqs.length - 1];
  check(customReq?.model === 'gpt-4o-mini', '请求使用自定义模型 gpt-4o-mini', JSON.stringify(customReq));
  check(customReq?.authPresent === true, '请求携带其他 API 的 Authorization', JSON.stringify(customReq));
  check(Array.isArray(customReq?.toolNames) && customReq.toolNames.includes('read_page'), '其他 API 同样支持工具调用', JSON.stringify(customReq?.toolNames));
  check(customRes.errors.length === 0, '其他 API 对话无错误卡片', JSON.stringify(customRes.errors));
  // 4. 切回 DeepSeek 无需重新输入 Key
  console.log('\n[4] 切回 DeepSeek 账号无需重新登录');
  await openSettings(panel);
  await panel.evaluate(`(() => {
    const sel = document.getElementById('providerSelect');
    sel.value = 'deepseek';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await sleep(250);
  const switchBackForm = await panel.evaluate(`({
    apiKey: document.getElementById('apiKeyInput').value,
    accountTitle: document.getElementById('accountTitle').textContent,
    logoutHidden: document.getElementById('logoutBtn').classList.contains('hidden')
  })`);
  check(switchBackForm.apiKey === 'test-deepseek-key', '切回 DeepSeek 自动带出已保存 Key', switchBackForm.apiKey ? 'has key' : 'empty');
  check(switchBackForm.accountTitle.includes('API Key 已保存'), '账号卡片显示 API Key 已保存', switchBackForm.accountTitle);
  check(switchBackForm.logoutHidden === false, '已登录时显示退出登录按钮', String(switchBackForm.logoutHidden));
  await panel.evaluate(`(() => { document.getElementById('settingsForm').requestSubmit(); return true; })()`);
  await waitFor(panel, `document.getElementById('settingsModal').classList.contains('hidden')`, 8000, 150, 'switch back saved');
  await sleep(200);
  const backState = await panel.evaluate(`(async () => ({ storage: await chrome.storage.local.get(null), connectionText: document.getElementById('connectionText').textContent }))()`);
  check(backState.storage.dsh_active_provider === 'deepseek', '当前连接切回 DeepSeek', String(backState.storage.dsh_active_provider));
  check(backState.storage.dsh_auth?.loggedIn === true && backState.connectionText.includes('DeepSeek API Key 已保存'), '切回后保持 DeepSeek API Key 登录', JSON.stringify({ auth: backState.storage.dsh_auth, text: backState.connectionText }));

  // 5. 退出登录并验证持久化清除
  console.log('\n[5] 退出 DeepSeek 登录并持久化');
  await openSettings(panel);
  await panel.evaluate(`(() => { document.getElementById('logoutBtn').click(); return true; })()`);
  await sleep(600);
  const loggedOut = await panel.evaluate(`(async () => ({
    storage: await chrome.storage.local.get(null),
    accountTitle: document.getElementById('accountTitle').textContent,
    logoutHidden: document.getElementById('logoutBtn').classList.contains('hidden'),
    modalHidden: document.getElementById('settingsModal').classList.contains('hidden')
  }))()`);
  check(loggedOut.storage.dsh_providers?.deepseek?.apiKey === '', '退出登录清除 DeepSeek API Key', JSON.stringify({ key: loggedOut.storage.dsh_providers?.deepseek?.apiKey }));
  check(loggedOut.storage.dsh_auth?.loggedIn === false, '退出登录写入未登录状态', JSON.stringify(loggedOut.storage.dsh_auth));
  check(loggedOut.accountTitle.includes('未配置') && loggedOut.logoutHidden === true, '账号卡片显示 API Key 未配置', JSON.stringify({ title: loggedOut.accountTitle, logoutHidden: loggedOut.logoutHidden }));
  await closeSettings(panel);
  const afterLogoutUi = await panel.evaluate(`({ text: document.getElementById('connectionText').textContent, bannerHidden: document.getElementById('configBanner').classList.contains('hidden') })`);
  check(afterLogoutUi.text.includes('未配置') && afterLogoutUi.bannerHidden === false, '连接栏与提示条提示 API Key 未配置', JSON.stringify(afterLogoutUi));

  await reloadPanel(panel, testCdp);
  const loggedOutReloaded = await panel.evaluate(`(async () => ({ text: document.getElementById('connectionText').textContent, bannerHidden: document.getElementById('configBanner').classList.contains('hidden'), auth: (await chrome.storage.local.get('dsh_auth')).dsh_auth }))()`);
  check(loggedOutReloaded.text.includes('未配置') && loggedOutReloaded.auth?.loggedIn === false, '重新打开侧边栏后仍为未登录', JSON.stringify(loggedOutReloaded));

  // 未登录时发送应被拦截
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
    error: document.getElementById('settingsError').textContent,
    requests: null
  })`);
  const blockedReqs = await getRequests();
  check(blocked.modalHidden === false && blocked.error.includes('尚未登录'), '未登录发送时打开登录设置并提示', JSON.stringify({ modalHidden: blocked.modalHidden, error: blocked.error }));
  check(blockedReqs.length === 0, '未登录时不会向 API 发起请求', `requests=${blockedReqs.length}`);
  await closeSettings(panel);
  await panel.evaluate(`(() => { document.getElementById('promptInput').value = ''; return true; })()`);

  // 6. DeepSeek 退出后，其他 API 仍可独立使用
  console.log('\n[6] DeepSeek 退出后其他 API 仍可独立使用');
  const customNoKey = await saveProvider(panel, 'custom', {
    apiBase: 'http://127.0.0.1:8765/v1',
    apiKey: '',
    model: 'gpt-4o-mini'
  });
  check(customNoKey.modalHidden === true && !customNoKey.error, '无 Key 的其他 API 保存成功', JSON.stringify({ modalHidden: customNoKey.modalHidden, error: customNoKey.error }));
  check(customNoKey.storage.dsh_active_provider === 'custom', '当前连接为其他 API', String(customNoKey.storage.dsh_active_provider));
  await resetMock();
  await newChat(panel);
  await setMode(panel, 'read');
  const postLogoutRes = await sendPromptAndWait(panel, '总结当前页面');
  check(postLogoutRes.last.includes('DeepSeek Harness 测试页面'), 'DeepSeek 未登录时其他 API 仍能回答', postLogoutRes.last.slice(0, 200));
  const postLogoutReqs = await getRequests();
  const lastReq = postLogoutReqs[postLogoutReqs.length - 1];
  check(lastReq?.model === 'gpt-4o-mini' && lastReq?.authPresent === false, '无 Key 其他 API 请求未携带 Authorization', JSON.stringify(lastReq));

  // 7. 重新登录 DeepSeek，供跨浏览器重启持久化测试
  console.log('\n[7] 重新登录 DeepSeek（准备跨重启持久化测试）');
  const relogin = await saveProvider(panel, 'deepseek', {
    apiBase: 'http://127.0.0.1:8765/v1',
    apiKey: 'test-deepseek-key',
    model: 'deepseek-chat'
  });
  check(relogin.modalHidden === true && relogin.storage.dsh_auth?.loggedIn === true, '重新登录 DeepSeek 成功', JSON.stringify({ modalHidden: relogin.modalHidden, error: relogin.error, auth: relogin.storage.dsh_auth }));
  check(relogin.storage.dsh_active_provider === 'deepseek' && relogin.connectionText.includes('DeepSeek API Key 已保存'), '当前连接为 DeepSeek 且显示 API Key 已保存', relogin.connectionText);

  // 8. 深色主题检查
  console.log('\n[8] DeepSeek 风格深色主题');
  const theme = await panel.evaluate(`(() => {
    const bodyStyle = getComputedStyle(document.body);
    const composer = getComputedStyle(document.querySelector('.composer'));
    const brand = getComputedStyle(document.querySelector('.brand-mark'));
    return {
      bodyBg: bodyStyle.backgroundColor,
      bodyImage: bodyStyle.backgroundImage,
      composerBg: composer.backgroundColor,
      brandBg: brand.backgroundImage,
      accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()
    };
  })()`);
  check(theme.bodyBg === 'rgb(7, 9, 15)' && theme.composerBg === 'rgb(15, 20, 32)', '界面为黑底深色主题', JSON.stringify(theme));
  check(theme.accent === '#4d6bfe' && theme.brandBg.includes('91, 118, 255'), '使用 DeepSeek 蓝色主色', JSON.stringify({ accent: theme.accent, brandBg: theme.brandBg }));

  const exceptions = panel.events.filter(e => e.method === 'Runtime.exceptionThrown');
  check(exceptions.length === 0, '账号与多 API 流程无未捕获异常', exceptions.map(e => e.params?.exceptionDetails?.text || '').join('; '));

  if (shotPath) {
    await openSettings(panel);
    await sleep(300);
    const shot = await panel.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log('settings screenshot saved:', shotPath);
    await closeSettings(panel);
  }

  testCdp.close();
  panel.close();

  if (failures.length) {
    console.log(`\n${browser}: FAILED (${failures.length})`);
    for (const f of failures) console.log(` - ${f.name}${f.detail ? ': ' + f.detail : ''}`);
    process.exit(1);
  } else {
    console.log(`\n${browser}: ALL ACCOUNT & API CHECKS PASSED`);
    process.exit(0);
  }
})().catch(err => {
  console.error('\nACCOUNT E2E ERROR:', err.stack || err);
  process.exit(1);
});