'use strict';
(function () {
  const FILE_REF_RE = /^[A-Za-z0-9_./-]+\.(?:py|ts|tsx|js|jsx|json|css|html|md|sh|ps1|sql|go|rs|java|cpp|c|h)(?::\d+)?$/;
  const NON_FILE_NAMES = new Set([
    'node.js', 'next.js', 'vue.js', 'react.js', 'express.js', 'three.js',
    'nuxt.js', 'nest.js', 'backbone.js', 'angular.js', 'ember.js',
    'bun.sh', 'deno.land', 'docs.rs', 'crates.io',
  ]);

  function makeFileLink(tok, onOpenFile) {
    const [filePath, lineStr] = tok.split(':');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'file-link';
    btn.textContent = tok;
    btn.addEventListener('click', () => onOpenFile(filePath, lineStr ? Number(lineStr) : undefined));
    return btn;
  }

  function renderInline(parent, text, onOpenFile) {
    const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|https?:\/\/[^\s)]+|\b[A-Za-z0-9_./-]+\.(?:py|ts|tsx|js|jsx|json|css|html|md|sh|ps1|sql|go|rs|java|cpp|c|h)(?::\d+)?\b)/g;
    let last = 0, match;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
      const tok = match[0];
      if (tok.startsWith('`') && tok.endsWith('`')) {
        const inner = tok.slice(1, -1);
        if (FILE_REF_RE.test(inner) && !NON_FILE_NAMES.has(inner.split(':')[0].toLowerCase())) {
          parent.append(makeFileLink(inner, onOpenFile));
        } else {
          const code = document.createElement('code');
          code.className = 'inline-code';
          code.textContent = inner;
          parent.append(code);
        }
      } else if (tok.startsWith('**') && tok.endsWith('**')) {
        const strong = document.createElement('strong');
        renderInline(strong, tok.slice(2, -2), onOpenFile);
        parent.append(strong);
      } else if (tok.startsWith('http://') || tok.startsWith('https://') || NON_FILE_NAMES.has(tok.split(':')[0].toLowerCase())) {
        parent.append(document.createTextNode(tok));
      } else {
        parent.append(makeFileLink(tok, onOpenFile));
      }
      last = tokenRe.lastIndex;
    }
    if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
  }

  function buildCodeCard(lang, codeText, onOpenFile, onApplyCode) {
    const card = document.createElement('div');
    card.className = 'code-card';
    const head = document.createElement('div');
    head.className = 'code-head';
    const label = document.createElement('span');
    label.className = 'code-lang';
    label.textContent = lang || 'code';
    const actions = document.createElement('div');
    actions.className = 'code-actions';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'code-btn';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', () => {
      navigator.clipboard?.writeText(codeText).then(() => {
        copyBtn.textContent = 'Đã copy';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
      }).catch(() => {});
    });
    actions.append(copyBtn);
    const cleanLang = lang ? lang.split(':')[0] : '';
    if (lang && FILE_REF_RE.test(lang) && !NON_FILE_NAMES.has(cleanLang.toLowerCase())) {
      const [filePart, linePart] = lang.split(':');
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'code-btn';
      openBtn.textContent = 'Mở';
      openBtn.addEventListener('click', () => onOpenFile(filePart, linePart ? Number(linePart) : undefined));
      actions.append(openBtn);
    }
    if (typeof onApplyCode === 'function') {
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'code-btn code-apply-btn';
      applyBtn.textContent = 'Apply';
      applyBtn.title = 'Đưa yêu cầu áp dụng đoạn code này vào ô nhập';
      applyBtn.addEventListener('click', () => onApplyCode(lang, codeText));
      actions.append(applyBtn);
    }
    head.append(label, actions);
    const pre = document.createElement('pre');
    pre.className = 'code-body';
    const lowerLang = (lang || '').toLowerCase();
    const isDiff = lowerLang === 'diff' || lowerLang === 'patch';
    if (isDiff) {
      const frag = document.createDocumentFragment();
      for (const line of codeText.split('\n')) {
        const span = document.createElement('span');
        if (line.startsWith('+') && !line.startsWith('+++')) span.className = 'diff-add';
        else if (line.startsWith('-') && !line.startsWith('---')) span.className = 'diff-del';
        else span.className = 'diff-ctx';
        span.textContent = line || ' ';
        frag.append(span);
      }
      pre.append(frag);
    } else {
      pre.textContent = codeText;
    }
    card.append(head, pre);
    return card;
  }

  function renderMarkdown(container, raw, onOpenFile, onApplyCode, streaming = false) {
    let text = String(raw || '');
    if (streaming) {
      const fenceCount = (text.match(/^```/gm) || []).length;
      if (fenceCount % 2 === 1) text += '\n```';
    }
    const fenceRe = /```([^\n]*)\n([\s\S]*?)```/g;
    let last = 0, match;
    const renderProse = block => {
      const lines = block.split('\n');
      let listEl = null;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) { listEl = null; continue; }
        const heading = trimmed.match(/^(#{1,3})\s+(.*)$/);
        if (heading) {
          listEl = null;
          const h = document.createElement(heading[1].length <= 2 ? 'h3' : 'h4');
          renderInline(h, heading[2], onOpenFile);
          container.append(h);
          continue;
        }
        const bullet = trimmed.match(/^[-*]\s+(.*)$/);
        if (bullet) {
          if (!listEl || listEl.tagName !== 'UL') { listEl = document.createElement('ul'); container.append(listEl); }
          const li = document.createElement('li');
          renderInline(li, bullet[1], onOpenFile);
          listEl.append(li);
          continue;
        }
        const ordered = trimmed.match(/^\d+\.\s+(.*)$/);
        if (ordered) {
          if (!listEl || listEl.tagName !== 'OL') { listEl = document.createElement('ol'); container.append(listEl); }
          const li = document.createElement('li');
          renderInline(li, ordered[1], onOpenFile);
          listEl.append(li);
          continue;
        }
        listEl = null;
        const p = document.createElement('p');
        renderInline(p, line, onOpenFile);
        container.append(p);
      }
    };
    while ((match = fenceRe.exec(text)) !== null) {
      if (match.index > last) renderProse(text.slice(last, match.index));
      container.append(buildCodeCard(match[1].trim(), match[2].replace(/\n$/, ''), onOpenFile, onApplyCode));
      last = fenceRe.lastIndex;
    }
    if (last < text.length) renderProse(text.slice(last));
  }

  window.MuseMarkdown = { renderMarkdown, buildCodeCard };
})();
