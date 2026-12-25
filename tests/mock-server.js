const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = 8765;
const ROOT = __dirname;
const requests = [];
const pendingOAuth = new Map();
const issuedCodes = new Map();
const validAccountTokens = new Set();
let oauthCounter = 0;
let iframeClickCount = 0;
let customOptionClickCount = 0;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function safeParse(text) {
  try { return JSON.parse(text); } catch { return { raw: String(text) }; }
}

function writeSse(res, events) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*'
  });
  let i = 0;
  const sendNext = () => {
    if (i >= events.length) {
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.write(`data: ${JSON.stringify(events[i++])}\n\n`);
    setTimeout(sendNext, 12);
  };
  sendNext();
}

function sseToolCall(res, id, name, args) {
  writeSse(res, [
    { choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }
  ]);
}

function sseText(res, text) {
  const pieces = [];
  for (let i = 0; i < text.length; i += 24) pieces.push(text.slice(i, i + 24));
  const events = [{ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }];
  for (const piece of pieces) events.push({ choices: [{ index: 0, delta: { content: piece } }] });
  events.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  writeSse(res, events);
}

function extractOpenAIMessageContent(content) {
  if (typeof content === 'string') return { text: content, imageCount: 0, imagePrefix: '' };
  if (Array.isArray(content)) {
    const texts = [];
    let imageCount = 0;
    let imagePrefix = '';
    for (const part of content) {
      if (!part) continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        texts.push(part.text);
      } else if (part.type === 'image_url') {
        imageCount++;
        const url = typeof part.image_url === 'string' ? part.image_url : (part.image_url && part.image_url.url) || '';
        if (!imagePrefix && url) imagePrefix = String(url).slice(0, 48);
      }
    }
    return { text: texts.join('\n'), imageCount, imagePrefix };
  }
  return { text: String(content || ''), imageCount: 0, imagePrefix: '' };
}

function isScreenshotLabel(text) {
  return typeof text === 'string' && (text.startsWith('当前浏览器页面可视区域截图') || text.startsWith('当前浏览器页面截图') || text.startsWith('当前浏览器整屏截图') || text.startsWith('当前页面坐标参考图') || text.startsWith('页面坐标参考图') || text.startsWith('当前截图区域坐标参考图') || text.startsWith('完整可滚动内容拼接截图'));
}

function analyze(body) {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  let lastPromptIdx = -1;
  let lastUserIdx = -1;
  let lastUserParsed = { text: '', imageCount: 0, imagePrefix: '' };
  let userText = '';
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].role !== 'user') continue;
    lastUserIdx = i;
    const parsed = extractOpenAIMessageContent(msgs[i].content);
    lastUserParsed = parsed;
    const screenshotOnly = parsed.imageCount > 0 && isScreenshotLabel(parsed.text);
    if (!screenshotOnly) {
      lastPromptIdx = i;
      if (parsed.text) userText = parsed.text;
    }
  }
  const imageParsed = lastUserIdx >= 0 ? lastUserParsed : { imageCount: 0, imagePrefix: '' };
  const idToName = new Map();
  for (const m of msgs) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) idToName.set(tc.id, tc.function && tc.function.name);
    }
  }
  const toolsAfter = [];
  const startIdx = lastPromptIdx >= 0 ? lastPromptIdx + 1 : lastUserIdx + 1;
  for (let i = startIdx; i < msgs.length; i++) {
    if (msgs[i].role === 'tool') {
      toolsAfter.push({
        name: idToName.get(msgs[i].tool_call_id) || 'unknown',
        result: safeParse(msgs[i].content)
      });
    }
  }
  return {
    userText,
    toolsAfter,
    imageCount: imageParsed.imageCount,
    hasImage: imageParsed.imageCount > 0,
    imagePrefix: imageParsed.imagePrefix,
    toolNames: (Array.isArray(body.tools) ? body.tools : []).map((t) => t.function && t.function.name).filter(Boolean)
  };
}
function platformEnvelope(bizData) {
  return JSON.stringify({
    code: 0,
    msg: '',
    data: { biz_code: 0, biz_msg: '', biz_data: bizData, biz_toast: null },
    toast: null
  });
}

function base64Url(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function writeAnthropicSse(res, events) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive'
  });
  let i = 0;
  const next = () => {
    if (i >= events.length) { res.end(); return; }
    const ev = events[i++];
    res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    setTimeout(next, 8);
  };
  next();
}

function anthropicToolEvents(id, name, args) {
  const argsJson = JSON.stringify(args || {});
  return [
    { type: 'message_start', message: { id: 'msg_mock', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: argsJson } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } },
    { type: 'message_stop' }
  ];
}

function anthropicTextEvents(text, thinking) {
  const events = [
    { type: 'message_start', message: { id: 'msg_mock', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } }
  ];
  let blockIndex = 0;
  if (thinking) {
    events.push({ type: 'content_block_start', index: blockIndex, content_block: { type: 'thinking', thinking: '' } });
    events.push({ type: 'content_block_delta', index: blockIndex, delta: { type: 'thinking_delta', thinking } });
    events.push({ type: 'content_block_stop', index: blockIndex });
    blockIndex++;
  }
  events.push({ type: 'content_block_start', index: blockIndex, content_block: { type: 'text', text: '' } });
  for (let i = 0; i < text.length; i += 24) {
    events.push({ type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text: text.slice(i, i + 24) } });
  }
  events.push({ type: 'content_block_stop', index: blockIndex });
  events.push({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 30 } });
  events.push({ type: 'message_stop' });
  return events;
}
function analyzeAnthropic(body) {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const toolNames = (Array.isArray(body.tools) ? body.tools : []).map(t => t.name).filter(Boolean);
  let userText = '';
  let imageCount = 0;
  let imagePrefix = '';
  const toolResults = [];
  const toolUseNames = new Map();

  for (const m of msgs) {
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b && b.type === 'tool_use' && b.id) toolUseNames.set(b.id, b.name);
      }
    }
  }
  for (const m of msgs) {
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b && b.type === 'text' && typeof b.text === 'string' && b.text.trim() && !isScreenshotLabel(b.text)) userText = b.text;
      if (b && b.type === 'image') {
        imageCount++;
        const mediaType = (b.source && b.source.media_type) || '';
        const dataPrefix = b.source && typeof b.source.data === 'string' ? b.source.data.slice(0, 16) : '';
        if (!imagePrefix) imagePrefix = `data:${mediaType};base64,${dataPrefix}`;
      }
      if (b && b.type === 'tool_result') {
        const textPart = Array.isArray(b.content)
          ? (b.content.find(x => x && x.type === 'text')?.text || '')
          : '';
        toolResults.push({
          name: toolUseNames.get(b.tool_use_id) || 'unknown',
          result: safeParse(textPart)
        });
      }
    }
  }
  return { userText, toolNames, toolResults, imageCount, hasImage: imageCount > 0, imagePrefix };
}

function anthropicResultFor(info, name) {
  return info.toolResults.find(item => item.name === name);
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
    });
    res.end();
    return;
  }

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/test-page')) {
    const html = fs.readFileSync(path.join(ROOT, 'test-page.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/cross-frame-page') {
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>DeepSeek Harness 跨域 iframe 测试页</title>
<style>html,body{margin:0;height:100%;overflow:hidden;font-family:system-ui,sans-serif}.top{padding:12px 16px;height:86px;box-sizing:border-box}iframe{display:block;width:calc(100% - 32px);height:280px;margin:0 16px;border:2px solid #4d6bfe;border-radius:8px}</style></head>
<body><div class="top"><h1>跨域 iframe 外层页面</h1><p>主页面文本：main-frame-marker-2026</p></div>
<iframe id="examFrame" title="iframe 题目区域" src="http://127.0.0.1:8766/iframe-content"></iframe></body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/iframe-click') {
    iframeClickCount++;
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/custom-option-click') {
    customOptionClickCount++;
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/custom-option-click-count') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ count: customOptionClickCount }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/iframe-click-count') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ count: iframeClickCount }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/requests') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(requests, null, 2));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/reset') {
    requests.length = 0;
    iframeClickCount = 0;
    customOptionClickCount = 0;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end('{"ok":true}');
    return;
  }

  if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
    const auth = String(req.headers.authorization || '');
    const accountToken = String(req.headers['x-dsh-auth-token'] || '');
    const bearerValid = auth === 'Bearer test-deepseek-key' || auth === 'Bearer other-api-key';
    const accountValid = Boolean(accountToken && validAccountTokens.has(accountToken));
    if (!bearerValid && !accountValid) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ error: { message: 'Invalid credentials' } }));
      return;
    }
    const data = accountValid
      ? [
          { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', max_output_tokens: 32768, api_capabilities: { anthropic_messages: {} } },
          { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', max_output_tokens: 32768, api_capabilities: { anthropic_messages: {} } }
        ]
      : [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }];
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ object: 'list', data }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/auth-api/v0/dsh/auth_init') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      const redirectOk = /^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/oauth\/callback$/.test(String(body.redirect_uri || ''));
      if (!body.code_challenge || body.code_challenge_method !== 'S256' || !body.state || !redirectOk) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ code: 400, msg: 'bad request' }));
        return;
      }
      const authorizeId = `auth_${++oauthCounter}_${crypto.randomBytes(8).toString('hex')}`;
      pendingOAuth.set(authorizeId, {
        codeChallenge: String(body.code_challenge),
        state: String(body.state),
        redirectUri: String(body.redirect_uri),
        locale: body.locale || 'zh_CN',
        loginSource: body.login_source || 'web'
      });
      const authorizeUrl = `http://127.0.0.1:${PORT}/dsh/authorize?authorize_id=${encodeURIComponent(authorizeId)}`;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(platformEnvelope({ authorize_url: authorizeUrl, authorize_id: authorizeId, expires_in: 600 }));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, msg: 'bad request' }));
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/dsh/authorize') {
    const authorizeId = url.searchParams.get('authorize_id') || '';
    const attempt = pendingOAuth.get(authorizeId);
    if (!attempt) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h1>Authorize session not found</h1>');
      return;
    }
    const code = `code_${crypto.randomBytes(12).toString('hex')}`;
    issuedCodes.set(code, { ...attempt, authorizeId });
    pendingOAuth.delete(authorizeId);
    const target = new URL(attempt.redirectUri);
    target.searchParams.set('code', code);
    target.searchParams.set('state', attempt.state);
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>DeepSeek 账号授权</title></head><body><h2>模拟 DeepSeek 账号授权</h2><p>正在返回 DeepSeek Harness 侧边栏…</p><script>setTimeout(()=>{location.href=${JSON.stringify(target.href)}},250);</script></body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/auth-api/v0/dsh/auth_exchange') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      const codeData = issuedCodes.get(body.code);
      const verifier = String(body.code_verifier || '');
      const computed = verifier ? base64Url(crypto.createHash('sha256').update(verifier).digest()) : '';
      if (!codeData || codeData.redirectUri !== body.redirect_uri || computed !== codeData.codeChallenge || !body.device_id || !body.device_model) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ code: 400, msg: 'invalid exchange' }));
        return;
      }
      issuedCodes.delete(body.code);
      const token = `mock-account-token-${crypto.randomBytes(12).toString('hex')}`;
      validAccountTokens.add(token);
      const user = {
        id: 'mock-user-1',
        email: 'mock@example.com',
        mobile: '138****0000',
        id_profile: { name: '测试用户', picture: null }
      };
      const authorizedUrl = `http://127.0.0.1:${PORT}/dsh/authorized?login_source=${encodeURIComponent(codeData.loginSource || 'web')}`;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(platformEnvelope({ token, authorized_url: authorizedUrl, user }));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, msg: 'invalid exchange' }));
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/auth-api/v0/dsh/auth_cancel') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      pendingOAuth.delete(body.authorize_id);
      for (const [code, data] of issuedCodes) {
        if (data.authorizeId === body.authorize_id) issuedCodes.delete(code);
      }
    } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(platformEnvelope({}));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/dsh/authorized') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><html><head><meta charset="utf-8"><title>DeepSeek 账号已授权</title></head><body><h2>DeepSeek 账号授权成功</h2><p>可以关闭此窗口并返回侧边栏。</p></body></html>');
    return;
  }
  if (req.method === 'GET' && url.pathname === '/auth-api/v0/users/current') {
    const token = String(req.headers['x-dsh-auth-token'] || '');
    if (!validAccountTokens.has(token)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 40003, msg: 'unauthorized' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(platformEnvelope({
      id: 'mock-user-1',
      email: 'mock@example.com',
      mobile: '138****0000',
      id_profile: { name: '测试用户', picture: null }
    }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/auth-api/v0/users/logout') {
    const token = String(req.headers['x-dsh-auth-token'] || '');
    validAccountTokens.delete(token);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(platformEnvelope({}));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/anthropic/v1/messages') {
    try {
      const token = String(req.headers['x-dsh-auth-token'] || '');
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      const info = analyzeAnthropic(body);
      requests.push({
        time: new Date().toISOString(),
        kind: 'anthropic',
        model: body.model,
        stream: body.stream,
        authPresent: Boolean(req.headers.authorization),
        accountAuthPresent: Boolean(token),
        accountTokenValid: validAccountTokens.has(token),
        imageCount: info.imageCount,
        hasImage: info.hasImage,
        imagePrefix: info.imagePrefix,
        toolNames: info.toolNames,
        userText: info.userText,
        roles: (body.messages || []).map(m => m.role),
        toolResults: info.toolResults.map(t => ({ name: t.name, ok: t.result && t.result.ok }))
      });

      if (!validAccountTokens.has(token)) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'Invalid account token' } }));
        return;
      }

      const text = info.userText;

      if (text.includes('账号截图测试')) {
        return writeAnthropicSse(res, anthropicTextEvents(`账号截图结果：hasImage=${info.hasImage} imageCount=${info.imageCount} imagePrefix=${info.imagePrefix} tools=${info.toolNames.join(',')}`));
      }
      if (text.includes('总结')) {
        const readRes = anthropicResultFor(info, 'read_page');
        if (!readRes) {
          return writeAnthropicSse(res, anthropicToolEvents('toolu_read_1', 'read_page', { max_chars: 12000 }));
        }
        const page = (readRes.result && readRes.result.page) || {};
        const pageText = (readRes.result && readRes.result.text) || '';
        const snippet = pageText.slice(0, 80).replace(/\n/g, ' ');
        return writeAnthropicSse(res, anthropicTextEvents(
          `（账号通道）页面标题：${page.title || '未知'}\n\n关键字 alpha-harness-2026：${pageText.includes('alpha-harness-2026') ? '已找到' : '未找到'}\n\n正文片段：${snippet}`,
          '已通过 DeepSeek 账号读取页面内容。'
        ));
      }

      if (text.includes('滚动')) {
        const scrollRes = anthropicResultFor(info, 'scroll_page');
        if (!scrollRes) {
          return writeAnthropicSse(res, anthropicToolEvents('toolu_scroll_1', 'scroll_page', { direction: 'bottom' }));
        }
        const r = scrollRes.result || {};
        return writeAnthropicSse(res, anthropicTextEvents(`滚动结果：ok=${r.ok} scrollY=${r.scrollY} maxScrollY=${r.maxScrollY} atBottom=${r.atBottom}`));
      }

      if (text.includes('点击')) {
        const findRes = anthropicResultFor(info, 'find_elements');
        const clickRes = anthropicResultFor(info, 'click_element');
        if (!findRes) {
          return writeAnthropicSse(res, anthropicToolEvents('toolu_find_1', 'find_elements', { query: '点击我' }));
        }
        if (!clickRes) {
          const ref = findRes.result && findRes.result.elements && findRes.result.elements[0] && findRes.result.elements[0].ref;
          return writeAnthropicSse(res, anthropicToolEvents('toolu_click_1', 'click_element', { ref, reason: '测试点击' }));
        }
        const r = clickRes.result || {};
        return writeAnthropicSse(res, anthropicTextEvents(`点击结果：ok=${r.ok} label=${(r.element && r.element.label) || ''} note=${r.note || r.error || ''}`));
      }

      if (text.includes('输入')) {
        const findRes = anthropicResultFor(info, 'find_elements');
        const fillRes = anthropicResultFor(info, 'fill_element');
        if (!findRes) {
          return writeAnthropicSse(res, anthropicToolEvents('toolu_find_input_1', 'find_elements', { query: '测试输入框' }));
        }
        if (!fillRes) {
          const ref = findRes.result && findRes.result.elements && findRes.result.elements[0] && findRes.result.elements[0].ref;
          return writeAnthropicSse(res, anthropicToolEvents('toolu_fill_1', 'fill_element', { ref, text: '测试输入内容-2026' }));
        }
        const r = fillRes.result || {};
        return writeAnthropicSse(res, anthropicTextEvents(`输入结果：ok=${r.ok} filledLength=${r.filledLength} error=${r.error || ''}`));
      }

      return writeAnthropicSse(res, anthropicTextEvents(`账号接口已收到：${text}\n当前可用工具：${info.toolNames.join(', ')}`));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: err.message } }));
    }
    return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      const info = analyze(body);
      requests.push({
        time: new Date().toISOString(),
        model: body.model,
        stream: body.stream,
        authPresent: Boolean(req.headers.authorization),
        imageCount: info.imageCount,
        hasImage: info.hasImage,
        imagePrefix: info.imagePrefix,
        toolNames: info.toolNames,
        userText: info.userText,
        roles: (body.messages || []).map((m) => m.role),
        toolsAfter: info.toolsAfter.map((t) => ({ name: t.name, ok: t.result && t.result.ok }))
      });

      const text = info.userText;

      if (text.includes('<goal_round>')) {
        const getRes = info.toolsAfter.find((t) => t.name === 'get_goal');
        const updRes = info.toolsAfter.find((t) => t.name === 'update_goal');
        if (!getRes) return sseToolCall(res, 'call_goal_get', 'get_goal', {});
        if (!updRes) {
          const goal = getRes.result && getRes.result.goal;
          return sseToolCall(res, 'call_goal_complete', 'update_goal', {
            goal_id: goal && goal.id,
            revision: goal && goal.revision,
            action: 'complete'
          });
        }
        return sseText(res, '目标已完成，自动续行结束。');
      }

      if (text.includes('计划模式测试')) {
        const planResults = info.toolsAfter.filter((t) => t.name === 'exit_plan_mode');
        if (!planResults.length) {
          return sseToolCall(res, 'call_plan_1', 'exit_plan_mode', { plan: '# 测试计划\n\n1. 读取当前页面。\n2. 汇总结果。' });
        }
        const last = planResults[planResults.length - 1] && planResults[planResults.length - 1].result || {};
        if (last.approved === true) {
          return sseText(res, '计划已批准并执行完成。');
        }
        if (planResults.length === 1) {
          return sseToolCall(res, 'call_plan_2', 'exit_plan_mode', { plan: '# 修订计划\n\n1. 读取当前页面。\n2. 核对结果。\n3. 汇总并输出验证步骤。' });
        }
        return sseText(res, '计划已修订并提交。');
      }

      if (text.includes('目标模式测试')) {
        const createRes = info.toolsAfter.find((t) => t.name === 'create_goal');
        if (!createRes) return sseToolCall(res, 'call_goal_create', 'create_goal', { objective: '完成页面测试目标', max_goal_rounds: 2 });
        return sseText(res, '目标已创建，等待自动继续。');
      }

      if (text.includes('待办测试')) {
        const todoRes = info.toolsAfter.find((t) => t.name === 'todo_write');
        if (!todoRes) {
          return sseToolCall(res, 'call_todo', 'todo_write', {
            todos: [
              { content: '读取当前页面', status: 'completed' },
              { content: '整理答案', status: 'in_progress' },
              { content: '输出结论', status: 'pending' }
            ]
          });
        }
        return sseText(res, '待办已更新。');
      }
      if (text.includes('多步上限测试')) {
        const n = info.toolsAfter.length;
        if (n < 14) return sseToolCall(res, `call_multi_${n}`, 'find_elements', { query: `step-${n}` });
        return sseText(res, `多步完成 ${n} 步`);
      }
      if (text.includes('单选查找测试')) {
        const findRes = info.toolsAfter.find((t) => t.name === 'find_elements');
        if (!findRes) return sseToolCall(res, 'call_radio_find', 'find_elements', { role: 'radio' });
        const r = findRes.result || {};
        const first = Array.isArray(r.elements) ? r.elements[0] : null;
        return sseText(res, `单选查找结果：count=${r.count || 0} firstRole=${(first && first.role) || ''} firstRef=${(first && first.ref) || ''} inferred=${first && first.inferred ? 'true' : 'false'} hint=${r.hint || ''}`);
      }

      if (text.includes('单选点击测试')) {
        const findRes = info.toolsAfter.find((t) => t.name === 'find_elements');
        const clickRes = info.toolsAfter.find((t) => t.name === 'click_element');
        if (!findRes) return sseToolCall(res, 'call_radio_find2', 'find_elements', { role: 'radio' });
        if (!clickRes) {
          const first = findRes.result && Array.isArray(findRes.result.elements) ? findRes.result.elements[0] : null;
          return sseToolCall(res, 'call_radio_click', 'click_element', { ref: first && first.ref, reason: '测试自定义单选选项点击' });
        }
        const r = clickRes.result || {};
        return sseText(res, `单选点击结果：ok=${r.ok} frameId=${r.frameId || 0} label=${(r.element && r.element.label) || ''} note=${r.note || r.error || ''}`);
      }
      if (text.includes('截图查看测试')) {
        return sseText(res, `截图查看结果：hasImage=${info.hasImage} imageCount=${info.imageCount} imagePrefix=${info.imagePrefix} toolNames=${info.toolNames.join(',')}`);
      }

      if (text.includes('截图点击测试')) {
        const findRes = info.toolsAfter.find((t) => t.name === 'find_elements');
        const clickRes = info.toolsAfter.find((t) => t.name === 'click_element');
        if (!findRes) return sseToolCall(res, 'call_shot_find', 'find_elements', { query: '点击我' });
        if (!clickRes) {
          const ref = findRes.result && findRes.result.elements && findRes.result.elements[0] && findRes.result.elements[0].ref;
          return sseToolCall(res, 'call_shot_click', 'click_element', { ref, reason: '截图模式点击测试' });
        }
        const r = clickRes.result || {};
        return sseText(res, `截图点击结果：ok=${r.ok} label=${(r.element && r.element.label) || ''} hasImage=${info.hasImage} imageCount=${info.imageCount}`);
      }

      if (text.includes('iframe读取')) {
        const readRes = info.toolsAfter.find((t) => t.name === 'read_page');
        if (!readRes) return sseToolCall(res, 'call_iframe_read', 'read_page', { max_chars: 12000 });
        const r = readRes.result || {};
        const pageText = r.text || '';
        const frames = Array.isArray(r.frames) ? r.frames : [];
        const hasIframeFrame = frames.some((f) => f.frameId !== 0 && f.accessible !== false);
        return sseText(res, `跨域 iframe 读取结果：关键字 iframe-secret-2026=${pageText.includes('iframe-secret-2026') ? '已找到' : '未找到'}；问题文本=${pageText.includes('中国式现代化的本质要求') ? '已找到' : '未找到'}；iframeFrames=${hasIframeFrame}；frames=${frames.map((f) => f.frameId + ':' + (f.error ? 'ERR' : 'OK')).join(',')}`);
      }

      if (text.includes('iframe自定义点击')) {
        const findRes = info.toolsAfter.find((t) => t.name === 'find_elements');
        const clickRes = info.toolsAfter.find((t) => t.name === 'click_element');
        if (!findRes) return sseToolCall(res, 'call_custom_find', 'find_elements', { query: '自定义选项 B' });
        if (!clickRes) {
          const el = findRes.result && findRes.result.elements && findRes.result.elements[0];
          return sseToolCall(res, 'call_custom_click', 'click_element', { ref: el && el.ref, reason: '自定义选项测试' });
        }
        const r = clickRes.result || {};
        const found = findRes.result && findRes.result.elements && findRes.result.elements[0] || {};
        return sseText(res, `跨域 iframe 自定义点击结果：ok=${r.ok} findRole=${found.role || ''} label=${found.label || ''} frameId=${r.frameId || 0}`);
      }

      if (text.includes('iframe点击')) {
        const findRes = info.toolsAfter.find((t) => t.name === 'find_elements');
        const clickRes = info.toolsAfter.find((t) => t.name === 'click_element');
        if (!findRes) return sseToolCall(res, 'call_iframe_find', 'find_elements', { query: '提交 iframe 答案' });
        if (!clickRes) {
          const ref = findRes.result && findRes.result.elements && findRes.result.elements[0] && findRes.result.elements[0].ref;
          return sseToolCall(res, 'call_iframe_click', 'click_element', { ref, reason: '测试 iframe 点击' });
        }
        const r = clickRes.result || {};
        return sseText(res, `跨域 iframe 点击结果：ok=${r.ok} frameId=${r.frameId || 0} label=${(r.element && r.element.label) || ''} note=${r.note || r.error || ''}`);
      }

      if (text.includes('iframe滚动')) {
        const scrollRes = info.toolsAfter.find((t) => t.name === 'scroll_page');
        if (!scrollRes) return sseToolCall(res, 'call_iframe_scroll', 'scroll_page', { direction: 'bottom' });
        const r = scrollRes.result || {};
        return sseText(res, `跨域 iframe 滚动结果：ok=${r.ok} frameId=${r.frameId || 0} scrollY=${r.scrollY ?? 0} maxScrollY=${r.maxScrollY ?? 0} atBottom=${r.atBottom} bottomText=${(r.viewportText || '').includes('iframe-bottom-2026')}`);
      }
      if (text.includes('强制滚动测试')) {
        const scrollRes = info.toolsAfter.find((t) => t.name === 'scroll_page');
        if (!scrollRes) return sseToolCall(res, 'call_force_scroll', 'scroll_page', { direction: 'down' });
        const msg = scrollRes.result && scrollRes.result.ok === false
          ? scrollRes.result.error
          : '滚动成功';
        return sseText(res, `强制滚动测试结果：${msg}`);
      }

      if (text.includes('总结')) {
        const readRes = info.toolsAfter.find((t) => t.name === 'read_page');
        if (!readRes) return sseToolCall(res, 'call_read', 'read_page', { max_chars: 12000 });
        const page = (readRes.result && readRes.result.page) || {};
        const pageText = (readRes.result && readRes.result.text) || '';
        const snippet = pageText.slice(0, 80).replace(/\n/g, ' ');
        return sseText(res, `页面标题：${page.title || '(未知)'}\n\n关键字 alpha-harness-2026：${pageText.includes('alpha-harness-2026') ? '已找到' : '未找到'}\n\n正文片段：${snippet}`);
      }

      if (text.includes('滚动')) {
        const scrollRes = info.toolsAfter.find((t) => t.name === 'scroll_page');
        if (!scrollRes) return sseToolCall(res, 'call_scroll', 'scroll_page', { direction: 'bottom' });
        const r = scrollRes.result || {};
        return sseText(res, `滚动结果：ok=${r.ok} scrollY=${r.scrollY} maxScrollY=${r.maxScrollY} atBottom=${r.atBottom}`);
      }

      if (text.includes('点击')) {
        const findRes = info.toolsAfter.find((t) => t.name === 'find_elements');
        const clickRes = info.toolsAfter.find((t) => t.name === 'click_element');
        if (!findRes) return sseToolCall(res, 'call_find', 'find_elements', { query: '点击我' });
        if (!clickRes) {
          const ref = findRes.result && findRes.result.elements && findRes.result.elements[0] && findRes.result.elements[0].ref;
          return sseToolCall(res, 'call_click', 'click_element', { ref, reason: '测试点击' });
        }
        const r = clickRes.result || {};
        return sseText(res, `点击结果：ok=${r.ok} label=${(r.element && r.element.label) || ''} note=${r.note || r.error || ''}`);
      }

      if (text.includes('输入')) {
        const findRes = info.toolsAfter.find((t) => t.name === 'find_elements');
        const fillRes = info.toolsAfter.find((t) => t.name === 'fill_element');
        if (!findRes) return sseToolCall(res, 'call_find_input', 'find_elements', { query: '测试输入框' });
        if (!fillRes) {
          const ref = findRes.result && findRes.result.elements && findRes.result.elements[0] && findRes.result.elements[0].ref;
          return sseToolCall(res, 'call_fill', 'fill_element', { ref, text: '测试输入内容-2026' });
        }
        const r = fillRes.result || {};
        return sseText(res, `输入结果：ok=${r.ok} filledLength=${r.filledLength} error=${r.error || ''}`);
      }

      return sseText(res, `已收到：${text}\n当前可用工具：${info.toolNames.join(', ')}`);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: err.message } }));
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Mock DeepSeek Harness server listening on http://127.0.0.1:${PORT}`);
});
const iframeServer = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT + 1}`);
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/iframe-content')) {
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>iframe 题目区域</title>
<style>body{margin:0;font-family:system-ui,sans-serif;padding:16px}#content{min-height:1250px}button{padding:8px 14px;font-size:14px}</style></head>
<body><div id="content">
<h2>iframe 内题目</h2>
<p>问题：中国式现代化的本质要求是什么？</p>
<p>选项 A：坚持中国共产党领导；选项 B：坚持中国特色社会主义；选项 C：实现高质量发展</p>
<p>关键字 iframe-secret-2026</p>
<div class="option-list">
<div class="option-item" id="iframeOptionA" style="cursor:pointer;padding:6px 8px;border:1px solid #888;margin:4px 0;max-width:360px">A. 坚持中国共产党领导</div>
<div class="option-item" id="iframeOptionB" style="cursor:pointer;padding:6px 8px;border:1px solid #888;margin:4px 0;max-width:360px">B. 坚持中国特色社会主义</div>
<div class="option-item" id="iframeOptionC" style="cursor:pointer;padding:6px 8px;border:1px solid #888;margin:4px 0;max-width:360px">C. 实现高质量发展</div>
</div>
<button id="iframeActionBtn" type="button">提交 iframe 答案</button>
<div id="iframeClickResult">未点击</div>
<div id="customOption" style="cursor:pointer;padding:8px;border:1px solid #888;margin-top:8px;max-width:320px">自定义选项 B：坚持中国特色社会主义</div>
<div id="customClickResult">未点击自定义选项</div>
<div style="height:900px"></div>
<p id="iframeBottom">iframe 底部内容 iframe-bottom-2026</p>
</div>
<script>
document.getElementById('iframeActionBtn').addEventListener('click', () => {
  document.getElementById('iframeClickResult').textContent = 'iframe-click-ok-2026';
  new Image().src = 'http://127.0.0.1:8765/iframe-click?t=' + Date.now();
});
document.getElementById('customOption').addEventListener('click', () => {
  document.getElementById('customClickResult').textContent = 'custom-option-clicked-2026';
  new Image().src = 'http://127.0.0.1:8765/custom-option-click?t=' + Date.now();
});
document.querySelectorAll('.option-item').forEach((el) => {
  el.addEventListener('click', () => {
    document.getElementById('customClickResult').textContent = 'option-clicked-2026';
    new Image().src = 'http://127.0.0.1:8765/iframe-click?t=' + Date.now();
  });
});
</script></body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});
iframeServer.listen(PORT + 1, '127.0.0.1', () => {
  console.log(`Mock cross-origin iframe server listening on http://127.0.0.1:${PORT + 1}`);
});