const INLINE_PATTERN =
  '(`[^`\\n]+`|\\*\\*[^*\\n]+\\*\\*|__[^_\\n]+__|~~[^~\\n]+~~|\\[[^\\]\\n]+\\]\\((?:https?:\\/\\/|mailto:)[^\\s)]+\\)|\\*[^*\\n]+\\*)';

export function renderMarkdown(source) {
  const fragment = document.createDocumentFragment();
  const lines = String(source ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');

  let paragraph = [];
  let list = null;
  let quote = [];
  let i = 0;

  const flushParagraph = () => {
    if (!paragraph.length) return;
    const p = document.createElement('p');
    paragraph.forEach((line, index) => {
      if (index > 0) p.appendChild(document.createElement('br'));
      appendInline(p, line);
    });
    fragment.appendChild(p);
    paragraph = [];
  };

  const flushList = () => {
    if (!list) return;
    fragment.appendChild(list.el);
    list = null;
  };

  const flushQuote = () => {
    if (!quote.length) return;
    const blockquote = document.createElement('blockquote');
    quote.forEach((line, index) => {
      if (index > 0) blockquote.appendChild(document.createElement('br'));
      appendInline(blockquote, line);
    });
    fragment.appendChild(blockquote);
    quote = [];
  };

  const flushAll = () => {
    flushParagraph();
    flushList();
    flushQuote();
  };

  while (i < lines.length) {
    const line = lines[i];

    if (/^\s*```/.test(line)) {
      flushAll();
      const lang = (line.match(/^\s*```\s*([\w+-]*)/) || [])[1] || '';
      const codeLines = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;

      const wrapper = document.createElement('div');
      wrapper.className = 'code-block';
      if (lang) {
        const label = document.createElement('div');
        label.className = 'code-lang';
        label.textContent = lang;
        wrapper.appendChild(label);
      }
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = codeLines.join('\n');
      pre.appendChild(code);
      wrapper.appendChild(pre);
      fragment.appendChild(wrapper);
      continue;
    }

    if (!line.trim()) {
      flushAll();
      i++;
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushAll();
      const el = document.createElement(`h${heading[1].length}`);
      appendInline(el, heading[2].trim());
      fragment.appendChild(el);
      i++;
      continue;
    }

    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      flushAll();
      fragment.appendChild(document.createElement('hr'));
      i++;
      continue;
    }

    const ul = line.match(/^\s*[-*+]\s+(.+)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (ul || ol) {
      flushParagraph();
      flushQuote();
      const type = ul ? 'ul' : 'ol';
      if (!list || list.type !== type) {
        flushList();
        list = { type, el: document.createElement(type) };
      }
      const li = document.createElement('li');
      appendInline(li, (ul || ol)[1]);
      list.el.appendChild(li);
      i++;
      continue;
    }

    const q = line.match(/^\s*>\s?(.*)$/);
    if (q) {
      flushParagraph();
      flushList();
      quote.push(q[1]);
      i++;
      continue;
    }

    flushList();
    flushQuote();
    paragraph.push(line);
    i++;
  }

  flushAll();
  return fragment;
}

function appendInline(parent, text) {
  const re = new RegExp(INLINE_PATTERN, 'g');
  const str = String(text);
  let lastIndex = 0;
  let match;

  while ((match = re.exec(str)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(str.slice(lastIndex, match.index)));
    }

    const token = match[0];

    if (token.startsWith('`')) {
      const code = document.createElement('code');
      code.textContent = token.slice(1, -1);
      parent.appendChild(code);
    } else if (token.startsWith('**') || token.startsWith('__')) {
      const strong = document.createElement('strong');
      appendInline(strong, token.slice(2, -2));
      parent.appendChild(strong);
    } else if (token.startsWith('~~')) {
      const del = document.createElement('del');
      del.textContent = token.slice(2, -2);
      parent.appendChild(del);
    } else if (token.startsWith('[')) {
      const m = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (m) {
        const a = document.createElement('a');
        let safe = false;
        try {
          const parsed = new URL(m[2], location.href);
          safe = ['http:', 'https:', 'mailto:'].includes(parsed.protocol);
          if (safe) a.href = parsed.href;
        } catch {}
        a.textContent = m[1];
        if (safe) {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        parent.appendChild(a);
      } else {
        parent.appendChild(document.createTextNode(token));
      }
    } else if (token.startsWith('*')) {
      const em = document.createElement('em');
      appendInline(em, token.slice(1, -1));
      parent.appendChild(em);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < str.length) {
    parent.appendChild(document.createTextNode(str.slice(lastIndex)));
  }
}