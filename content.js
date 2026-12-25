(() => {
  if (window.__DSH_CONTENT_LOADED__) return;
  window.__DSH_CONTENT_LOADED__ = true;

  const MAX_ELEMENTS = 120;
  const elementRegistry = new Map();
  const elementIdByNode = new WeakMap();
  let nextElementId = 1;

  const INTERACTIVE_SELECTOR = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    'summary',
    '[role="button"]',
    '[role="link"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="option"]',
    '[role="textbox"]',
    '[role="combobox"]',
    '[contenteditable="true"]',
    '[onclick]',
    '[tabindex]:not([tabindex="-1"])'
  ].join(',');

  function cleanText(value, max = 200) {
    const text = String(value == null ? '' : value)
      .replace(/\s+/g, ' ')
      .trim();
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
  }

  function clampInt(value, min, max, fallback) {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.hidden) return false;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    const style = getComputedStyle(el);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.visibility === 'collapse'
    ) {
      return false;
    }
    if (parseFloat(style.opacity || '1') === 0) return false;
    return true;
  }

  function isInViewport(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  }

  function accessibleName(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return cleanText(aria, 160);

    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const label = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || '')
        .join(' ');
      if (cleanText(label)) return cleanText(label, 160);
    }

    const tag = el.tagName.toLowerCase();

    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'submit' || type === 'button' || type === 'reset') {
        return cleanText(el.value || el.getAttribute('title') || type, 160);
      }
      if (type === 'image') {
        return cleanText(el.getAttribute('alt') || 'image', 160);
      }
      const labels = el.labels
        ? Array.from(el.labels).map((l) => l.innerText || l.textContent || '').join(' ')
        : '';
      if (cleanText(labels)) return cleanText(labels, 160);
      return cleanText(
        el.getAttribute('placeholder') ||
          el.getAttribute('title') ||
          el.getAttribute('name') ||
          '',
        160
      );
    }

    if (tag === 'textarea' || tag === 'select') {
      const labels = el.labels
        ? Array.from(el.labels).map((l) => l.innerText || l.textContent || '').join(' ')
        : '';
      if (cleanText(labels)) return cleanText(labels, 160);
      return cleanText(
        el.getAttribute('placeholder') ||
          el.getAttribute('title') ||
          el.getAttribute('name') ||
          '',
        160
      );
    }

    const text = el.innerText || el.textContent || '';
    if (cleanText(text)) return cleanText(text, 160);
    return cleanText(
      el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('name') || '',
      160
    );
  }

  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;

    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'summary') return 'button';

    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      return 'textbox';
    }

    if (el.isContentEditable) return 'textbox';
    return tag;
  }

  function registerElement(el) {
    if (elementRegistry.size > 1200) {
      for (const [ref, node] of elementRegistry) {
        if (!node.isConnected) elementRegistry.delete(ref);
      }
    }

    if (elementIdByNode.has(el)) {
      const ref = elementIdByNode.get(el);
      elementRegistry.set(ref, el);
      return ref;
    }

    const ref = `e${nextElementId++}`;
    elementIdByNode.set(el, ref);
    elementRegistry.set(ref, el);
    return ref;
  }

  function describeElement(el) {
    const ref = registerElement(el);
    const tag = el.tagName.toLowerCase();
    const info = {
      ref,
      tag,
      role: roleOf(el),
      label: accessibleName(el) || '(无标签)',
      inViewport: isInViewport(el)
    };

    if (tag === 'a') {
      const href = el.getAttribute('href');
      if (href) info.href = cleanText(el.href || href, 240);
    }

    if (tag === 'input') {
      info.inputType = (el.getAttribute('type') || 'text').toLowerCase();
      if (info.inputType === 'password') info.sensitive = true;
    }

    if (el.disabled || el.getAttribute('aria-disabled') === 'true') info.disabled = true;
    if (el.getAttribute('target') === '_blank') info.opensNewTab = true;

    return info;
  }

  function elementLine(info) {
    const parts = [`[${info.ref}]`, info.role, `"${info.label}"`];
    if (info.inputType) parts.push(`(${info.inputType})`);
    if (info.href) parts.push(`-> ${info.href}`);
    if (info.disabled) parts.push('[disabled]');
    if (!info.inViewport) parts.push('[offscreen]');
    return parts.join(' ');
  }

  function visibleInteractiveElements(limit = MAX_ELEMENTS) {
    if (limit <= 0) return [];

    const nodes = Array.from(document.querySelectorAll(INTERACTIVE_SELECTOR));
    const seen = new Set();
    const items = [];

    for (const el of nodes) {
      if (seen.has(el) || !isVisible(el)) continue;
      seen.add(el);
      const rect = el.getBoundingClientRect();
      items.push({
        el,
        inViewport: isInViewport(el),
        order: items.length,
        distance: Math.abs(rect.top + rect.height / 2 - innerHeight / 2)
      });
    }

    items.sort((a, b) => {
      if (a.inViewport !== b.inViewport) return a.inViewport ? -1 : 1;
      if (a.inViewport && b.inViewport) return a.order - b.order;
      return a.distance - b.distance;
    });

    return items.slice(0, limit).map((item) => describeElement(item.el));
  }

  function headingOutline() {
    return Array.from(document.querySelectorAll('h1,h2,h3'))
      .filter(isVisible)
      .map((h) => ({
        level: Number(h.tagName.slice(1)),
        text: cleanText(h.innerText || h.textContent, 160)
      }))
      .filter((h) => h.text)
      .slice(0, 30);
  }

  function normalizeBlockText(text) {
    return String(text || '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter((line, i, arr) => line.length > 0 || (i > 0 && arr[i - 1].length > 0))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function mainText() {
    const candidates = [
      document.querySelector('main'),
      document.querySelector('article'),
      document.querySelector('[role="main"]')
    ].filter(Boolean);

    let best = '';
    for (const node of candidates) {
      const text = normalizeBlockText(node.innerText || node.textContent || '');
      if (text.length > best.length) best = text;
    }
    return best;
  }

  function extractSelection() {
    try {
      return cleanText(String(window.getSelection()?.toString() || ''), 2000);
    } catch {
      return '';
    }
  }
  function pageMetadata() {
    const scrolling = document.scrollingElement || document.documentElement;
    const scrollY = Math.round(window.scrollY || scrolling.scrollTop || 0);
    const scrollHeight = Math.max(scrolling.scrollHeight || 0, document.body?.scrollHeight || 0);
    const maxScrollY = Math.max(0, scrollHeight - window.innerHeight);
    return {
      title: cleanText(document.title, 200) || location.hostname,
      url: location.href,
      host: location.hostname,
      lang: document.documentElement.lang || '',
      description: cleanText(document.querySelector('meta[name="description"]')?.getAttribute('content') || '', 300),
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollY, scrollHeight, maxScrollY,
      atTop: scrollY <= 2,
      atBottom: scrollY >= maxScrollY - 2
    };
  }

  function readPage(args = {}) {
    const maxChars = clampInt(args.max_chars, 2000, 30000, 12000);
    const bodyText = normalizeBlockText(document.body?.innerText || '');
    const main = mainText();
    let text = bodyText;
    let textSource = 'body';
    if (main && main.length >= 300 && bodyText.length > main.length * 2.2 && main.length <= maxChars) {
      text = main;
      textSource = 'main';
    }
    const fullLength = text.length;
    let truncated = false;
    let returnedText = text;
    if (text.length > maxChars) {
      truncated = true;
      returnedText = text.slice(0, maxChars).trimEnd() + `\n\n…（正文已截断，共 ${fullLength} 字符，当前显示前 ${maxChars} 字符）`;
    }
    return {
      ok: true,
      page: pageMetadata(),
      selection: extractSelection(),
      headings: headingOutline(),
      text: returnedText,
      textLength: fullLength,
      textTruncated: truncated,
      textSource,
      interactive: args.include_elements === false ? [] : visibleInteractiveElements(MAX_ELEMENTS),
      note: '内容来自当前 frame 的 DOM；扩展会在侧边栏聚合可访问的跨域 iframe 内容。不包含封闭 Shadow DOM。'
    };
  }

  function visibleText(maxChars = 4000) {
    const chunks = [];
    let length = 0;
    let visited = 0;
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        const tag = parent.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return NodeFilter.FILTER_REJECT;
        if (!isVisible(parent)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let node;
    while ((node = walker.nextNode()) && visited < 1500) {
      visited++;
      const value = cleanText(node.nodeValue, 400);
      if (!value) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth) continue;
      chunks.push(value);
      length += value.length + 1;
      if (length >= maxChars) break;
    }
    let text = chunks.join('\n');
    if (text.length > maxChars) text = text.slice(0, maxChars) + '…';
    return text;
  }
  function getScrollTarget() {
    const scrolling = document.scrollingElement || document.documentElement;
    if (scrolling && scrolling.scrollHeight - scrolling.clientHeight > 20) return scrolling;
    let best = null;
    let bestArea = 0;
    const all = document.querySelectorAll('div,main,section,article,[role="main"],[role="feed"],[role="log"]');
    const limit = Math.min(all.length, 1500);
    for (let i = 0; i < limit; i++) {
      const el = all[i];
      if (el === document.body || el === document.documentElement) continue;
      const style = getComputedStyle(el);
      if (!/(auto|scroll)/.test(style.overflowY)) continue;
      if (el.scrollHeight - el.clientHeight < 20) continue;
      const r = el.getBoundingClientRect();
      const w = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
      const h = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      const area = w * h;
      if (area > bestArea) { best = el; bestArea = area; }
    }
    return best || scrolling;
  }
  async function scrollPage(args = {}, mode) {
    if (mode === 'read') {
      return { ok: false, code: 'PERMISSION_DENIED', error: '当前权限为"不滚动直接读取"，禁止滚动页面。' };
    }
    const direction = ['up', 'down', 'top', 'bottom'].includes(args.direction) ? args.direction : 'down';
    const target = getScrollTarget();
    const isWindow = target === document.scrollingElement || target === document.documentElement || target === document.body;
    const scrollEl = isWindow ? document.scrollingElement || document.documentElement : target;
    const viewportH = isWindow ? window.innerHeight : target.clientHeight;
    const current = isWindow ? Math.round(window.scrollY) : Math.round(target.scrollTop);
    const max = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    const amount = clampInt(args.amount, 40, Math.max(600, viewportH * 4), Math.round(viewportH * 0.8));
    let desired = current;
    if (direction === 'top') desired = 0;
    else if (direction === 'bottom') desired = max;
    else if (direction === 'up') desired = Math.max(0, current - amount);
    else desired = Math.min(max, current + amount);
    const moved = Math.abs(desired - current) > 1;
    if (isWindow) window.scrollTo(0, desired);
    else target.scrollTop = desired;
    await sleep(moved ? 300 : 60);
    const after = isWindow ? Math.round(window.scrollY) : Math.round(target.scrollTop);
    return {
      ok: true, direction, moved, scrollY: after, maxScrollY: Math.round(max),
      atTop: after <= 2, atBottom: after >= max - 2,
      scrollContainer: isWindow ? 'window' : `${target.tagName.toLowerCase()}${target.id ? '#' + target.id : ''}`,
      viewportText: visibleText(3500),
      interactive: visibleInteractiveElements(60),
      page: pageMetadata()
    };
  }
  function inspectScroll() {
    const target = getScrollTarget();
    const isWindow = target === document.scrollingElement || target === document.documentElement || target === document.body;
    const scrollEl = isWindow ? document.scrollingElement || document.documentElement : target;
    const viewportH = isWindow ? window.innerHeight : target.clientHeight;
    const current = isWindow ? Math.round(window.scrollY) : Math.round(target.scrollTop);
    const max = Math.max(0, (scrollEl.scrollHeight || 0) - (scrollEl.clientHeight || 0));
    return {
      ok: true,
      scrollable: max > 20,
      isWindow,
      current,
      max,
      viewportHeight: viewportH,
      scrollContainer: isWindow ? 'window' : `${target.tagName.toLowerCase()}${target.id ? '#' + target.id : ''}`,
      page: pageMetadata()
    };
  }
  function captureLayout() {
    const target = getScrollTarget();
    const isWindow = target === document.scrollingElement || target === document.documentElement || target === document.body;
    const scrollEl = isWindow ? document.scrollingElement || document.documentElement : target;
    let rect = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
    if (!isWindow) {
      const r = target.getBoundingClientRect();
      rect = { x: r.left, y: r.top, width: r.width, height: r.height };
    }
    const iframes = Array.from(document.querySelectorAll('iframe')).map((frame, index) => {
      const r = frame.getBoundingClientRect();
      let resolvedSrc = '';
      try { resolvedSrc = frame.src || ''; } catch {}
      let padLeft = 0, padRight = 0, padTop = 0, padBottom = 0;
      try {
        const st = getComputedStyle(frame);
        padLeft = parseFloat(st.paddingLeft) || 0;
        padRight = parseFloat(st.paddingRight) || 0;
        padTop = parseFloat(st.paddingTop) || 0;
        padBottom = parseFloat(st.paddingBottom) || 0;
      } catch {}
      const clientW = frame.clientWidth || r.width;
      const clientH = frame.clientHeight || r.height;
      return {
        index,
        src: frame.getAttribute('src') || '',
        resolvedSrc,
        title: frame.getAttribute('title') || '',
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
        contentRect: {
          x: r.left + (frame.clientLeft || 0) + padLeft,
          y: r.top + (frame.clientTop || 0) + padTop,
          width: Math.max(0, clientW - padLeft - padRight),
          height: Math.max(0, clientH - padTop - padBottom)
        }
      };
    });
    const clientHeight = isWindow ? window.innerHeight : target.clientHeight;
    const scrollHeight = scrollEl.scrollHeight || 0;
    return {
      ok: true,
      viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 },
      scroll: {
        scrollable: Math.max(0, scrollHeight - clientHeight) > 20,
        isWindow,
        scrollTop: isWindow ? window.scrollY : target.scrollTop,
        scrollHeight,
        clientHeight,
        maxScroll: Math.max(0, scrollHeight - clientHeight),
        rect
      },
      iframes,
      page: pageMetadata()
    };
  }

  function setScrollTop(args = {}) {
    const target = getScrollTarget();
    const isWindow = target === document.scrollingElement || target === document.documentElement || target === document.body;
    const scrollEl = isWindow ? document.scrollingElement || document.documentElement : target;
    const clientHeight = isWindow ? window.innerHeight : target.clientHeight;
    const max = Math.max(0, (scrollEl.scrollHeight || 0) - clientHeight);
    const y = Math.max(0, Math.min(Number(args.y) || 0, max));
    if (isWindow) window.scrollTo(0, y);
    else target.scrollTop = y;
    return {
      ok: true,
      y: isWindow ? Math.round(window.scrollY) : Math.round(target.scrollTop),
      max
    };
  }
  function resolveSelectorElement(rawSelector) {
    let spec = String(rawSelector || '').trim();
    let nth = 0;
    const nthMatch = spec.match(/^(.*?)\s*>>\s*nth=(-?\d+)\s*$/i);
    if (nthMatch) {
      nth = Number.parseInt(nthMatch[2], 10) || 0;
      spec = nthMatch[1].trim();
    }
    let text = '';
    const direct = spec.match(/^text\s*=\s*([\s\S]+)$/i);
    if (direct) {
      text = direct[1].trim().replace(/^["']|["']$/g, '');
      spec = '';
    } else {
      const hasText = spec.match(/^(.*?):has-text\(([\s\S]*)\)$/i);
      if (hasText) {
        spec = hasText[1].trim();
        const inner = hasText[2].trim();
        const quoted = inner.match(/^["']([\s\S]*)["']$/);
        text = quoted ? quoted[1] : inner;
      }
    }
    if (text) {
      const needle = cleanText(text, 200).toLowerCase();
      const matches = [];
      const nodes = document.querySelectorAll('a,button,label,li,div,span,p,td,th,section,article,[role],[tabindex],input');
      const max = Math.min(nodes.length, 4000);
      for (let i = 0; i < max; i++) {
        const el = nodes[i];
        if (!isVisible(el)) continue;
        if (el.querySelectorAll('*').length > 30) continue;
        const label = cleanText(el.innerText || el.textContent || el.value || el.getAttribute('aria-label') || '', 200);
        if (!label || !label.toLowerCase().includes(needle)) continue;
        matches.push(el);
      }
      let pool = matches.filter((el) => !matches.some((other) => other !== el && el.contains(other)));
      if (!pool.length) pool = matches;
      if (spec && pool.length) {
        let cssMatches = null;
        try { cssMatches = Array.from(document.querySelectorAll(spec)); } catch {}
        if (cssMatches) {
          const filtered = pool.filter((el) => cssMatches.some((candidate) => candidate === el || candidate.contains(el)));
          if (filtered.length) pool = filtered;
        }
      }
      if (!pool.length) throw new Error('未找到匹配文本的元素。');
      const index = nth < 0 ? pool.length + nth : nth;
      return pool[index >= 0 && index < pool.length ? index : 0];
    }
    if (!spec) throw new Error('CSS 选择器无效。');
    let matches;
    try {
      matches = Array.from(document.querySelectorAll(spec));
    } catch {
      throw new Error('CSS 选择器无效。selector 仅支持标准 CSS、text=文字 或 :has-text("文字")；建议先用 find_elements 获取 ref。');
    }
    if (!matches.length) throw new Error('未找到匹配 CSS 选择器的元素。');
    const index = nth < 0 ? matches.length + nth : nth;
    return matches[index >= 0 && index < matches.length ? index : 0];
  }

  function resolveElement(args = {}) {
    if (args.ref) {
      const ref = String(args.ref).trim().replace(/^\[|\]$/g, '');
      const el = elementRegistry.get(ref);
      if (!el) throw new Error(`找不到元素 ${ref}，请先调用 read_page 或 find_elements 获取最新引用。`);
      if (!el.isConnected) throw new Error(`元素 ${ref} 已从页面移除，请重新读取页面。`);
      return el;
    }
    if (args.selector) {
      return resolveSelectorElement(args.selector);
    }
    throw new Error('必须提供 ref 或 selector。');
  }
  function findLikelyClickableElements(seen, limit = 80, query = '') {
    const preferred = [];
    const others = [];
    const nodes = document.querySelectorAll('div, li, span, label, td, p, section, article');
    const maxScan = Math.min(nodes.length, 3000);
    const maxCollect = Math.max(limit * 3, 80);
    for (let i = 0; i < maxScan; i++) {
      if (preferred.length + others.length >= maxCollect) break;
      const el = nodes[i];
      if (seen.has(el) || !isVisible(el)) continue;
      if (el.querySelectorAll('*').length > 24) continue;
      const interactiveDesc = el.querySelector(INTERACTIVE_SELECTOR);
      if (interactiveDesc && isVisible(interactiveDesc)) continue;
      let style;
      try { style = getComputedStyle(el); } catch { continue; }
      const cls = typeof el.className === 'string' ? el.className : (el.getAttribute('class') || '');
      const looksLikeChoice = /(option|radio|choice|answer|select|item|question)/i.test(cls);
      if (style.cursor !== 'pointer' && !looksLikeChoice) continue;
      const text = cleanText(el.innerText || el.textContent || '', 200);
      if (!text) continue;
      if (query && !text.toLowerCase().includes(query)) continue;
      seen.add(el);
      if (looksLikeChoice) preferred.push(el);
      else others.push(el);
    }
    const all = preferred.concat(others);
    const candidateSet = new Set(all);
    const leafCandidates = all.filter((el) => {
      for (const other of candidateSet) {
        if (other !== el && el.contains(other)) return false;
      }
      return true;
    });
    return leafCandidates.slice(0, limit);
  }

  function findElements(args = {}) {
    const query = cleanText(args.query || '', 200).toLowerCase();
    const roleFilter = cleanText(args.role || '', 60).toLowerCase();
    const limit = clampInt(args.limit, 1, 50, 20);
    const clickableRoleFilters = ['radio', 'checkbox', 'button', 'option', 'tab', 'menuitem', 'link', 'clickable'];
    const nodes = Array.from(document.querySelectorAll(INTERACTIVE_SELECTOR));
    const seenNodes = new Set(nodes);
    const fallbackNodes = new Set();
    if (query || clickableRoleFilters.includes(roleFilter)) {
      const extras = findLikelyClickableElements(seenNodes, Math.min(120, Math.max(limit * 4, 40)), query);
      for (const el of extras) {
        nodes.push(el);
        fallbackNodes.add(el);
      }
    }
    const results = [];
    for (const el of nodes) {
      if (!isVisible(el)) continue;
      const tag = el.tagName.toLowerCase();
      const isFallback = fallbackNodes.has(el);
      let role = roleOf(el);
      if (isFallback || (['div', 'li', 'span', 'label', 'td', 'p', 'section', 'article'].includes(tag) && getComputedStyle(el).cursor === 'pointer')) {
        role = 'clickable';
      }
      if (roleFilter && role.toLowerCase() !== roleFilter) {
        if (!(isFallback && clickableRoleFilters.includes(roleFilter))) continue;
      }
      const label = accessibleName(el);
      const href = tag === 'a' && el.href ? cleanText(el.href, 240) : '';
      const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
      const haystack = `${label} ${href} ${role} ${el.tagName}`.toLowerCase();
      if (query && !haystack.includes(query) && !isFallback) continue;
      results.push({
        ref: registerElement(el),
        tag,
        role,
        label: label || '(无标签)',
        ...(href ? { href } : {}),
        ...(inputType ? { inputType } : {}),
        ...(isFallback ? { inferred: true } : {})
      });
      if (results.length >= limit) break;
    }
    let hint = '';
    if (!results.length) {
      hint = query
        ? '未找到匹配元素。可尝试减少关键词、去掉 role 过滤，或先调用 read_page 查看页面文本。'
        : roleFilter
          ? `未找到 role=${roleFilter} 的元素。该页面可能使用自定义可点击组件，可改用 query 按可见文字查找，或先调用 read_page 查看页面内容。`
          : '未找到可交互元素。可尝试调用 read_page 查看页面内容。';
    }
    return {
      ok: true,
      count: results.length,
      query,
      elements: results,
      lines: results.map(elementLine),
      ...(hint ? { hint } : {})
    };
  }
  async function prepareClick(args = {}, mode) {
    if (mode !== 'interact' && mode !== 'screenshot') {
      return { ok: false, code: 'PERMISSION_DENIED', error: '权限不足：当前权限不允许点击页面元素。需要切换为"页面读取+点击"或"截图查看+点击"权限。' };
    }
    let el;
    try {
      el = resolveElement(args);
    } catch (err) {
      return { ok: false, code: 'CONTENT_ERROR', error: err?.message || String(err) };
    }
    if (!isVisible(el)) return { ok: false, code: 'NOT_VISIBLE', error: '目标元素当前不可见。' };
    const disabled = el.disabled || el.getAttribute('aria-disabled') === 'true';
    if (disabled) return { ok: false, code: 'DISABLED', error: '目标元素处于禁用状态。' };
    const info = describeElement(el);
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' }); } catch {}
    await sleep(160);
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return { ok: false, code: 'NOT_VISIBLE', error: '目标元素当前不可见。' };
    return {
      ok: true,
      action: 'prepare_click',
      element: info,
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      page: pageMetadata()
    };
  }
  async function clickElement(args = {}, mode) {
    if (mode !== 'interact' && mode !== 'screenshot') {
      return { ok: false, code: 'PERMISSION_DENIED', error: '权限不足：当前权限不允许点击页面元素。需要切换为"页面读取+点击"或"截图查看+点击"权限。' };
    }
    const el = resolveElement(args);
    if (!isVisible(el)) return { ok: false, code: 'NOT_VISIBLE', error: '目标元素当前不可见。' };
    const disabled = el.disabled || el.getAttribute('aria-disabled') === 'true';
    if (disabled) return { ok: false, code: 'DISABLED', error: '目标元素处于禁用状态。' };
    const info = describeElement(el);
    const href = el.tagName.toLowerCase() === 'a' ? el.href : '';
    const beforeUrl = location.href;
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' }); } catch {}
    await sleep(120);
    const previousOutline = el.style.outline;
    const previousOutlineOffset = el.style.outlineOffset;
    try {
      el.style.outline = '3px solid #4d6bfe';
      el.style.outlineOffset = '2px';
      try { el.focus?.({ preventScroll: true }); } catch {}
      try {
        const rect = el.getBoundingClientRect();
        const base = {
          bubbles: true,
          cancelable: true,
          view: window,
          button: 0,
          clientX: Math.round(rect.left + rect.width / 2),
          clientY: Math.round(rect.top + rect.height / 2)
        };
        if (typeof PointerEvent === 'function') {
          el.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        }
        el.dispatchEvent(new MouseEvent('mousedown', base));
        if (typeof PointerEvent === 'function') {
          el.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        }
        el.dispatchEvent(new MouseEvent('mouseup', base));
      } catch {}
      el.click();
    } catch (err) {
      return { ok: false, code: 'CLICK_FAILED', error: `点击失败：${err?.message || err}` };
    }
    setTimeout(() => {
      try { el.style.outline = previousOutline; el.style.outlineOffset = previousOutlineOffset; } catch {}
    }, 1500);
    await sleep(350);
    return {
      ok: true,
      action: 'click',
      element: info,
      ...(href ? { href } : {}),
      urlChanged: location.href !== beforeUrl,
      page: pageMetadata(),
      viewportText: visibleText(2000),
      note: info.opensNewTab ? '该链接会在新标签页打开。' : '已触发点击。'
    };
  }
  function setNativeValue(el, text) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      if (descriptor?.set) descriptor.set.call(el, text);
      else el.value = text;
      return;
    }
    if (el.isContentEditable) { el.textContent = text; return; }
    if (tag === 'select') {
      const option = Array.from(el.options).find((o) => o.value === text || o.textContent.trim() === text);
      if (!option) throw new Error('下拉框中找不到该选项。');
      el.value = option.value;
      return;
    }
    throw new Error('目标元素不是可输入元素。');
  }

  async function fillElement(args = {}, mode) {
    if (mode !== 'interact' && mode !== 'screenshot') {
      return { ok: false, code: 'PERMISSION_DENIED', error: '权限不足：当前权限不允许输入或操作页面元素。需要切换为"页面读取+点击"或"截图查看+点击"权限。' };
    }
    const el = resolveElement(args);
    if (!isVisible(el)) return { ok: false, code: 'NOT_VISIBLE', error: '目标输入元素当前不可见。' };
    if (el.disabled || el.readOnly) return { ok: false, code: 'DISABLED', error: '目标元素处于禁用或只读状态。' };
    const text = String(args.text ?? '');
    const info = describeElement(el);
    try {
      try { el.focus?.(); } catch {}
      setNativeValue(el, text);
      if (el.isContentEditable) {
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      } else {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      if (args.submit) {
        const form = el.form || el.closest('form');
        if (form && typeof form.requestSubmit === 'function') form.requestSubmit();
        else {
          for (const type of ['keydown', 'keypress', 'keyup']) {
            el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
          }
        }
      }
    } catch (err) {
      return { ok: false, code: 'FILL_FAILED', error: `输入失败：${err?.message || err}` };
    }
    await sleep(args.submit ? 500 : 150);
    return {
      ok: true, action: 'fill', element: info, filledLength: text.length,
      sensitive: Boolean(info.sensitive), submitted: Boolean(args.submit), page: pageMetadata()
    };
  }
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== 'DSH_ACTION') return;
    const mode = message.mode || 'read';
    (async () => {
      try {
        switch (message.action) {
          case 'ping':
            return { ok: true, href: location.href, title: document.title };
          case 'read_page':
            return readPage(message.args || {});
          case 'find_elements':
            return findElements(message.args || {});
          case 'scroll_page':
            return await scrollPage(message.args || {}, mode);
          case 'inspect_scroll':
            return inspectScroll();
          case 'capture_layout':
            return captureLayout();
          case 'set_scroll_top':
            return setScrollTop(message.args || {});
          case 'prepare_click':
            return await prepareClick(message.args || {}, mode);
          case 'click_element':
            return await clickElement(message.args || {}, mode);
          case 'fill_element':
            return await fillElement(message.args || {}, mode);
          default:
            return { ok: false, error: `未知操作：${message.action}` };
        }
      } catch (err) {
        return { ok: false, code: 'CONTENT_ERROR', error: err?.message || String(err) };
      }
    })().then(sendResponse);
    return true;
  });
})();