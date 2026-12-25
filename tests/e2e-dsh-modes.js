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
async function waitFor(cdp, expr, timeout = 20000, interval = 150, label = 'condition') {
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
async function resetMock() { await fetch(`${MOCK}/reset`, { method: 'POST' }); }
async function requests() { return await (await fetch(`${MOCK}/requests`)).json(); }
async function submitInput(panel, text) {
  await panel.evaluate(`(() => {
    const input = document.getElementById('promptInput');
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('sendBtn').click();
    return true;
  })()`);
}
async function newChat(panel) {
  await panel.evaluate(`(() => { document.getElementById('newChatBtn').click(); return true; })()`);
  await sleep(250);
}
async function openSettings(panel) {
  await panel.evaluate(`(() => { document.getElementById('settingsBtn').click(); return true; })()`);
  await waitFor(panel, `!document.getElementById('settingsModal').classList.contains('hidden')`, 3000, 100, 'settings open');
}
async function saveSettings(panel) {
  await panel.evaluate(`(() => { document.getElementById('saveSettingsBtn').click(); return true; })()`);
  await waitFor(panel, `document.getElementById('settingsModal').classList.contains('hidden')`, 4000, 100, 'settings saved');
}
async function waitAssistantContains(panel, text, timeout = 30000) {
  await waitFor(panel, `(() => !document.getElementById('promptInput').disabled && [...document.querySelectorAll('.msg-assistant:not(.hidden) .assistant-body')].some(e => e.innerText.includes(${JSON.stringify(text)})))()`, timeout, 200, `assistant contains ${text}`);
}
(async () => {
  const port = Number(process.argv[2] || 9333);
  const browser = process.argv[3] || `port-${port}`;
  const shotPath = process.argv[4] || null;
  console.log(`\n=== DSH Modes (plan / goal / todo / unlimited steps) E2E: ${browser} ===`);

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
  await waitFor(panel, `document.getElementById('pageTitle')?.textContent?.includes('DeepSeek Harness 测试页面')`, 10000, 150, 'test page active');

  console.log('\n[1] 单轮工具步数不设上限');
  await openSettings(panel);
  const maxAttr = await panel.evaluate(`({ max: document.getElementById('maxStepsInput').max, value: document.getElementById('maxStepsInput').value })`);
  check(maxAttr.max === '', '高级选项中最大步数输入框未设置 max 上限', JSON.stringify(maxAttr));
  await panel.evaluate(`(() => { document.getElementById('maxStepsInput').value = '200'; return true; })()`);
  await saveSettings(panel);
  const saved200 = await panel.evaluate(`(async () => (await chrome.storage.local.get('dsh_providers')).dsh_providers.deepseek.maxSteps)()`);
  check(saved200 === 200, 'maxSteps=200 可正常保存而不被截断', String(saved200));
  await openSettings(panel);
  await panel.evaluate(`(() => { document.getElementById('maxStepsInput').value = '20'; return true; })()`);
  await saveSettings(panel);

  await newChat(panel);
  await panel.evaluate(`(() => { document.querySelector('[data-mode="read"]').click(); return true; })()`);
  await resetMock();
  await submitInput(panel, '多步上限测试');
  await waitAssistantContains(panel, '多步完成 14 步', 30000);
  const multiUi = await panel.evaluate(`({ toolCards: document.querySelectorAll('.tool-card').length, notices: [...document.querySelectorAll('.notice')].map(e => e.innerText) })`);
  const multiReqs = await requests();
  check(multiUi.toolCards === 14, '单轮可执行 14 次工具调用（超过旧上限 12）', JSON.stringify(multiUi));
  check(multiReqs.length === 15, '14 次工具调用后模型收到结果并完成最终回答', `requests=${multiReqs.length}`);
  check(!multiUi.notices.some(n => n.includes('最大工具调用步数')), '未触发步数上限提示', JSON.stringify(multiUi.notices));

  console.log('\n[2] 计划模式：/plan -> 继续规划 -> 批准并执行');
  await newChat(panel);
  await resetMock();
  await submitInput(panel, '/plan 计划模式测试');
  await waitFor(panel, `document.querySelectorAll('.plan-card').length >= 1`, 15000, 150, 'first plan card');
  const planInitial = await panel.evaluate(`({
    activeRunMode: document.querySelector('.run-mode-btn.active')?.dataset.runMode,
    cardCount: document.querySelectorAll('.plan-card').length,
    body: document.querySelector('.plan-card .plan-body')?.innerText || ''
  })`);
  check(planInitial.activeRunMode === 'plan', '发送 /plan 后进入计划模式', JSON.stringify(planInitial));
  check(planInitial.cardCount === 1 && planInitial.body.includes('测试计划'), 'exit_plan_mode 渲染计划审阅卡片', JSON.stringify(planInitial));
  const planReqs1 = await requests();
  check(planReqs1[0]?.toolNames?.includes('exit_plan_mode'), '计划模式向模型下发 exit_plan_mode 工具', JSON.stringify(planReqs1[0]?.toolNames));
  await panel.evaluate(`(() => {
    const card = document.querySelectorAll('.plan-card')[0];
    const feedback = card.querySelector('.plan-feedback');
    feedback.value = '请补充验证步骤';
    feedback.dispatchEvent(new Event('input', { bubbles: true }));
    card.querySelector('[data-plan-action="keep"]').click();
    return true;
  })()`);
  await waitFor(panel, `document.querySelectorAll('.plan-card').length >= 2`, 15000, 150, 'second plan card');
  const planSecond = await panel.evaluate(`document.querySelectorAll('.plan-card')[1]?.querySelector('.plan-body')?.innerText || ''`);
  check(planSecond.includes('修订计划'), '继续规划后模型提交修订计划', planSecond);
  await panel.evaluate(`(() => { document.querySelectorAll('.plan-card')[1].querySelector('[data-plan-action="approve"]').click(); return true; })()`);
  await waitAssistantContains(panel, '计划已批准并执行完成。', 20000);
  const planDone = await panel.evaluate(`({
    activeRunMode: document.querySelector('.run-mode-btn.active')?.dataset.runMode,
    status: document.querySelectorAll('.plan-card')[1]?.querySelector('.plan-status')?.textContent || '',
    planCards: document.querySelectorAll('.plan-card').length
  })`);
  check(planDone.activeRunMode === 'default', '批准计划后自动退出计划模式', JSON.stringify(planDone));
  check(planDone.status.includes('已批准'), '计划卡片状态更新为已批准', JSON.stringify(planDone));
  const planReqs = await requests();
  check(planReqs.length === 3, '计划模式共完成 3 次模型请求', `requests=${planReqs.length}`);
  check(!planReqs[2]?.toolNames?.includes('exit_plan_mode'), '批准后不再下发 exit_plan_mode', JSON.stringify(planReqs[2]?.toolNames));

  console.log('\n[3] 待办 todo_write 与 /plan off');
  await newChat(panel);
  await submitInput(panel, '/plan');
  await sleep(350);
  const planCmd = await panel.evaluate(`({ active: document.querySelector('.run-mode-btn.active')?.dataset.runMode, hint: document.getElementById('runModeHint').textContent })`);
  check(planCmd.active === 'plan' && planCmd.hint.includes('计划模式'), '/plan 命令进入计划模式', JSON.stringify(planCmd));
  await resetMock();
  await submitInput(panel, '待办测试');
  await waitAssistantContains(panel, '待办已更新。', 20000);
  const todoUi = await panel.evaluate(`(async () => ({
    hidden: document.getElementById('todoBar').classList.contains('hidden'),
    summary: document.getElementById('todoSummary').textContent,
    items: [...document.querySelectorAll('.todo-item')].map(e => e.innerText.trim()),
    stored: (await chrome.storage.local.get('dsh_todos')).dsh_todos
  }))()`);
  check(todoUi.hidden === false && todoUi.items.length === 3, 'todo_write 在 composer 上方显示待办列表', JSON.stringify(todoUi));
  check(todoUi.summary.includes('1/3'), '待办汇总显示完成数量', todoUi.summary);
  check(Array.isArray(todoUi.stored) && todoUi.stored.length === 3, '待办列表已持久化', JSON.stringify(todoUi.stored));
  const todoReqs = await requests();
  check(todoReqs[0]?.toolNames?.includes('todo_write'), '计划模式下下发 todo_write 工具', JSON.stringify(todoReqs[0]?.toolNames));
  await submitInput(panel, '/plan off');
  await sleep(350);
  const afterPlanOff = await panel.evaluate(`document.querySelector('.run-mode-btn.active')?.dataset.runMode`);
  check(afterPlanOff === 'default', '/plan off 退出计划模式', String(afterPlanOff));

  console.log('\n[4] 目标模式：/goal 命令、自动目标轮次、get_goal / update_goal');
  await newChat(panel);
  await resetMock();
  await submitInput(panel, '/goal 完成页面测试目标');
  await waitAssistantContains(panel, '目标已完成，自动续行结束。', 30000);
  const goalUi = await panel.evaluate(`(async () => ({
    runMode: document.querySelector('.run-mode-btn.active')?.dataset.runMode,
    goalBarHidden: document.getElementById('goalBar').classList.contains('hidden'),
    objective: document.getElementById('goalObjectiveText').textContent,
    meta: document.getElementById('goalMeta').textContent,
    goal: (await chrome.storage.local.get('dsh_goal')).dsh_goal,
    tools: [...document.querySelectorAll('.tool-title')].map(e => e.textContent)
  }))()`);
  check(goalUi.runMode === 'goal' && goalUi.goalBarHidden === false, '/goal 进入目标模式并显示目标栏', JSON.stringify({ runMode: goalUi.runMode, hidden: goalUi.goalBarHidden }));
  check(goalUi.goal?.phase === 'complete', '目标在自动轮次中通过 update_goal complete 完成', JSON.stringify(goalUi.goal));
  check(goalUi.goal?.roundsStarted === 1 && goalUi.goal?.maxGoalRounds === 8, '自动目标轮次计数与默认上限正确', JSON.stringify({ r: goalUi.goal?.roundsStarted, m: goalUi.goal?.maxGoalRounds }));
  check(goalUi.meta.includes('已完成') && goalUi.meta.includes('1/8'), '目标栏显示完成状态和轮次', goalUi.meta);
  check(goalUi.tools.includes('读取目标') && goalUi.tools.includes('更新目标'), '目标轮次调用了 get_goal 与 update_goal', JSON.stringify(goalUi.tools));
  const goalReqs = await requests();
  check(goalReqs.length === 3 && goalReqs[0].userText.includes('<goal_round>'), '目标模式自动推送 <goal_round> 提示', JSON.stringify(goalReqs.map(r => (r.userText || '').slice(0, 30))));
  check(goalReqs[0].toolNames.includes('get_goal') && goalReqs[0].toolNames.includes('update_goal'), '目标模式下发目标工具', JSON.stringify(goalReqs[0].toolNames));

  console.log('\n[5] 模型 create_goal 工具 + 自动续行');
  await newChat(panel);
  await panel.evaluate(`(() => { document.querySelector('[data-run-mode="goal"]').click(); return true; })()`);
  await sleep(250);
  const goalEmptyUi = await panel.evaluate(`({ visible: !document.getElementById('goalEmpty').classList.contains('hidden'), active: document.querySelector('.run-mode-btn.active')?.dataset.runMode })`);
  check(goalEmptyUi.visible && goalEmptyUi.active === 'goal', '切换到目标模式但无目标时显示目标输入栏', JSON.stringify(goalEmptyUi));
  await resetMock();
  await submitInput(panel, '目标模式测试');
  await waitAssistantContains(panel, '目标已完成，自动续行结束。', 30000);
  const created = await panel.evaluate(`(async () => ({
    goal: (await chrome.storage.local.get('dsh_goal')).dsh_goal,
    tools: [...document.querySelectorAll('.tool-title')].map(e => e.textContent)
  }))()`);
  check(created.goal?.phase === 'complete', '模型 create_goal 创建的目标自动推进并完成', JSON.stringify(created.goal));
  check(created.tools.includes('创建目标') && created.tools.includes('读取目标') && created.tools.includes('更新目标'), '模型调用了 create_goal / get_goal / update_goal', JSON.stringify(created.tools));
  const createReqs = await requests();
  check(createReqs.some(r => (r.toolNames || []).includes('create_goal')), '目标模式请求包含 create_goal 工具', JSON.stringify(createReqs.map(r => r.toolNames)));

  console.log('\n[6] 目标状态持久化与 /goal clear');
  await panel.send('Page.reload');
  await sleep(1300);
  await page.send('Page.bringToFront');
  await waitFor(panel, `document.getElementById('pageTitle')?.textContent?.includes('DeepSeek Harness 测试页面')`, 8000, 150, 'panel reloaded');
  const restored = await panel.evaluate(`(async () => ({
    runMode: document.querySelector('.run-mode-btn.active')?.dataset.runMode,
    goalBarHidden: document.getElementById('goalBar').classList.contains('hidden'),
    objective: document.getElementById('goalObjectiveText').textContent,
    meta: document.getElementById('goalMeta').textContent,
    goal: (await chrome.storage.local.get('dsh_goal')).dsh_goal
  }))()`);
  check(restored.goal?.phase === 'complete' && restored.objective === '完成页面测试目标', '重新打开侧边栏后仍保留目标状态', JSON.stringify({ phase: restored.goal?.phase, objective: restored.objective }));
  check(restored.runMode === 'goal' && restored.goalBarHidden === false && restored.meta.includes('已完成'), '恢复目标模式并显示已完成目标栏', JSON.stringify({ runMode: restored.runMode, meta: restored.meta }));
  await submitInput(panel, '/goal clear');
  await sleep(450);
  const cleared = await panel.evaluate(`(async () => ({
    goal: (await chrome.storage.local.get('dsh_goal')).dsh_goal,
    emptyVisible: !document.getElementById('goalEmpty').classList.contains('hidden')
  }))()`);
  check(cleared.goal === null && cleared.emptyVisible, '/goal clear 清除目标并恢复目标输入栏', JSON.stringify(cleared));

  const exceptions = panel.events.filter(e => e.method === 'Runtime.exceptionThrown');
  check(exceptions.length === 0, 'DSH 模式流程无未捕获异常', exceptions.map(e => e.params?.exceptionDetails?.text || '').join('; '));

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
  console.log(`\n${browser}: ALL DSH MODES CHECKS PASSED`);
  process.exit(0);
})().catch(err => { console.error('\nDSH MODES E2E ERROR:', err.stack || err); process.exit(1); });