const { listTargets, newTab, connectToTarget, sleep } = require('./cdp');
const EXT_ID = (process.env.DSH_EXTENSION_ID || 'flemgalbcahdkjoibpjmlnnapeinonln');
const EXT_URL = `chrome-extension://${EXT_ID}/sidepanel.html`;

async function findPanel(port) {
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
  let panel = await findPanel(port);
  if (panel) return panel;
  let extTab = (await listTargets(port)).find(t => t.type === 'page' && t.url === EXT_URL);
  if (!extTab) {
    extTab = await newTab(port, EXT_URL);
    await sleep(1500);
  }
  const conn = await connectToTarget(port, x => x.id === extTab.id);
  await conn.cdp.evaluate(`(async () => {
    const win = await chrome.windows.getCurrent();
    await chrome.sidePanel.open({ windowId: win.id });
    return true;
  })()`);
  await sleep(2000);
  panel = await findPanel(port);
  if (!panel) throw new Error('side panel target not found');
  return panel;
}

async function readState(panel) {
  await waitFor(panel, `document.readyState === 'complete' && document.getElementById('connectionText') && !document.getElementById('connectionText').textContent.includes('正在加载')`, 8000, 150, 'panel ready');
  return await panel.evaluate(`(async () => {
    const stored = await chrome.storage.local.get(null);
    return {
      connectionText: document.getElementById('connectionText').textContent,
      connectionAction: document.getElementById('connectionAction').textContent,
      bannerHidden: document.getElementById('configBanner').classList.contains('hidden'),
      activeProvider: stored.dsh_active_provider || null,
      auth: stored.dsh_auth || null,
      deepseekKey: stored.dsh_providers?.deepseek?.apiKey || '',
      deepseekBase: stored.dsh_providers?.deepseek?.apiBase || '',
      customModel: stored.dsh_providers?.custom?.model || ''
    };
  })()`);
}

async function waitFor(cdp, expr, timeout = 10000, interval = 150, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (await cdp.evaluate(expr)) return true; } catch {}
    await sleep(interval);
  }
  throw new Error('timeout waiting for ' + label);
}

(async () => {
  const port = Number(process.argv[2]);
  const action = process.argv[3];
  const panel = await ensurePanel(port);
  await sleep(500);

  if (action === 'verify-logged-in') {
    const st = await readState(panel);
    const ok = st.auth && st.auth.loggedIn === true && st.deepseekKey === 'test-deepseek-key' &&
      st.connectionText.includes('DeepSeek 账号已登录') && st.bannerHidden === true &&
      st.activeProvider === 'deepseek' && st.customModel === 'gpt-4o-mini';
    console.log(JSON.stringify({ port, action, ok, state: st }, null, 2));
    panel.close();
    process.exit(ok ? 0 : 1);
  }

  if (action === 'logout') {
    await panel.evaluate(`(() => { document.getElementById('settingsBtn').click(); return true; })()`);
    await waitFor(panel, `!document.getElementById('settingsModal').classList.contains('hidden')`, 3000, 100, 'settings modal');
    await panel.evaluate(`(() => { document.getElementById('logoutBtn').click(); return true; })()`);
    await sleep(700);
    const st = await readState(panel);
    await panel.evaluate(`(() => { document.getElementById('cancelSettingsBtn').click(); return true; })()`);
    const ok = st.auth && st.auth.loggedIn === false && st.deepseekKey === '' && st.connectionText.includes('DeepSeek 账号未登录');
    console.log(JSON.stringify({ port, action, ok, state: st }, null, 2));
    panel.close();
    process.exit(ok ? 0 : 1);
  }

  if (action === 'verify-logged-out') {
    const st = await readState(panel);
    const ok = st.auth && st.auth.loggedIn === false && st.deepseekKey === '' &&
      st.connectionText.includes('DeepSeek 账号未登录') && st.bannerHidden === false &&
      st.activeProvider === 'deepseek';
    console.log(JSON.stringify({ port, action, ok, state: st }, null, 2));
    panel.close();
    process.exit(ok ? 0 : 1);
  }

  console.log('unknown action');
  panel.close();
  process.exit(2);
})().catch(err => { console.error('persistence helper error:', err.stack || err); process.exit(1); });