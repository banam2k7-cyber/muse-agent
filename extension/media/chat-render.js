'use strict';
(function () {
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function makeSvg(size, paths, cls = '') {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (cls) svg.setAttribute('class', cls);
    for (const spec of paths) {
      const el = document.createElementNS(SVG_NS, spec.tag || 'path');
      for (const [k, v] of Object.entries(spec)) {
        if (k !== 'tag') el.setAttribute(k, String(v));
      }
      svg.append(el);
    }
    return svg;
  }

  function makeStepIcon(status) {
    if (status === 'ok') return makeSvg(13, [{ d: 'M3.2 8.4 6.5 11.6 12.8 4.6' }]);
    if (status === 'fail') return makeSvg(13, [{ d: 'M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8' }]);
    if (status === 'running') {
      return makeSvg(13, [
        { tag: 'circle', cx: 8, cy: 8, r: 5.5, 'stroke-opacity': '0.25' },
        { d: 'M13.5 8a5.5 5.5 0 0 0-5.5-5.5' },
      ], 'step-spinner');
    }
    return makeSvg(12, [{ tag: 'circle', cx: 8, cy: 8, r: 2.5, fill: 'currentColor', stroke: 'none' }]);
  }

  function serializeDetail(detail, maxLen = 24000) {
    if (detail === undefined || detail === null || detail === '') return '';
    let text;
    if (typeof detail === 'string') {
      text = detail;
    } else {
      try { text = JSON.stringify(detail, null, 2); }
      catch { text = String(detail); }
    }
    return text.length > maxLen ? text.slice(0, maxLen) + '\n… (đã rút gọn)' : text;
  }

  function clipStoredDetail(detail) {
    const s = serializeDetail(detail, 3500);
    return s || undefined;
  }

  function mergeStoredDetail(prevDetail, result) {
    const resText = serializeDetail(result, 2400);
    if (!prevDetail) return resText || undefined;
    const prevText = typeof prevDetail === 'string' ? prevDetail : serializeDetail(prevDetail, 1200);
    return clipStoredDetail(`Input:\n${prevText}\n\nResult:\n${resText}`);
  }

  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function summarizeToolCall(tool, message, args) {
    const rawMsg = String(message || '').trim();
    const cleanMsg = (tool && rawMsg)
      ? rawMsg.replace(new RegExp(`^${escapeRegExp(tool)}\\s*[:—-]\\s*`, 'i'), '').trim()
      : rawMsg;
    if (cleanMsg) return cleanMsg;
    const a = (args && typeof args === 'object') ? args : {};
    if (tool === 'run_command' && a.command) {
      const cmd = String(a.command).replace(/\s+/g, ' ').trim();
      return `Chạy lệnh: ${cmd.length > 56 ? cmd.slice(0, 56) + '…' : cmd}`;
    }
    if (tool === 'read_file' && a.path) return `Đọc ${a.path}`;
    if (tool === 'edit_file' && a.path) return `Sửa ${a.path}`;
    if (tool === 'write_file' && a.path) return `Ghi ${a.path}`;
    if (tool === 'list_files') return `Liệt kê ${a.path || 'workspace'}`;
    if ((tool === 'search' || tool === 'search_files') && a.query) return `Tìm kiếm "${a.query}"`;
    return tool || 'Thực thi công cụ';
  }

  function summarizeToolFailure(tool, result) {
    if (!result) return `${tool || 'Bước này'} thất bại.`;
    if (typeof result === 'string') return result.split('\n')[0].trim().slice(0, 120) || 'Thực thi thất bại.';
    if (result.error) return String(result.error).split('\n')[0].trim().slice(0, 140);
    const out = String(result.output || '').trim();
    if (out) {
      const firstLine = out.split('\n').map(s => s.trim()).find(Boolean) || '';
      const notFound = firstLine.match(/:\s*([^\s:]+):\s*not found/i);
      if (notFound) return `Không tìm thấy lệnh "${notFound[1]}" trên hệ thống.`;
      return firstLine.slice(0, 140);
    }
    if (result.timed_out) return 'Lệnh quá thời gian chờ.';
    if (result.cancelled) return 'Lệnh đã bị hủy.';
    if (typeof result.exit_code === 'number' && result.exit_code !== 0) return `Lệnh thất bại (mã lỗi ${result.exit_code}).`;
    return `${tool || 'Bước này'} thất bại.`;
  }

  function makeDetailExpander(detail, label = 'Chi tiết') {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'step-detail-toggle';
    toggle.setAttribute('aria-expanded', 'false');
    const lbl = document.createElement('span');
    lbl.textContent = label;
    const chev = document.createElement('span');
    chev.className = 'step-detail-chevron';
    chev.append(makeSvg(10, [{ d: 'M6 3.5 10.5 8 6 12.5' }]));
    toggle.append(lbl, chev);

    const pre = document.createElement('pre');
    pre.className = 'step-detail';
    pre.hidden = true;
    pre.textContent = serializeDetail(detail, 24000);

    toggle.addEventListener('click', () => {
      const nextOpen = pre.hidden;
      pre.hidden = !nextOpen;
      toggle.classList.toggle('open', nextOpen);
      toggle.setAttribute('aria-expanded', String(nextOpen));
    });
    return { toggle, pre };
  }

  function createRenderer(ctx) {
    const { $, getBusy, getSavedMessages, getLastPrompt, setLastPrompt, save, post, renderMarkdown, buildCodeCard, retryWithPrompt, continueFromStepLimit, approveWorkflowPlan, reviseWorkflowPlan } = ctx;
    let activeThinking = null;
    let streamingEl = null;
    let lastStreamPreview = '';
    let pendingStreamPreview = '';
    let lastStreamRenderAt = 0;
    let streamRenderTimer = null;

    function clearEmpty() {
      const empty = $('messages').querySelector('.empty-state');
      if (empty) empty.remove();
    }

    function scrollBottom(force = false) {
      const box = $('messages');
      if (force || (box.scrollHeight - box.scrollTop - box.clientHeight <= 48)) {
        box.scrollTop = box.scrollHeight;
      }
    }

    function pruneOldDomTurns() {
      const box = $('messages');
      while (box.children.length > 160) {
        const first = box.firstElementChild;
        if (!first || first === streamingEl || (activeThinking && first === activeThinking.el) || first.matches('.approval-card:not(.resolved)')) break;
        first.remove();
      }
    }

    function setStatus(text) {
      const msg = String(text || '');
      const el = $('statusLine');
      el.textContent = msg;
      el.title = msg;
      const ann = $('liveAnnouncer');
      if (ann && msg) ann.textContent = msg;
    }

    function removeStreaming() {
      clearTimeout(streamRenderTimer);
      streamRenderTimer = null;
      lastStreamPreview = '';
      pendingStreamPreview = '';
      lastStreamRenderAt = 0;
      if (streamingEl) { streamingEl.remove(); streamingEl = null; }
    }

    function renderStreamingPreview(cleanPreview) {
      if (!streamingEl) return;
      lastStreamPreview = cleanPreview;
      pendingStreamPreview = '';
      lastStreamRenderAt = Date.now();
      streamingEl.replaceChildren();
      const live = document.createElement('div');
      live.className = 'stream-preview';
      renderMarkdown(live, cleanPreview, true);
      const cursor = document.createElement('span');
      cursor.className = 'stream-cursor';
      const lastBlock = live.lastElementChild;
      if (lastBlock && (lastBlock.tagName === 'P' || lastBlock.tagName === 'LI')) lastBlock.append(cursor);
      else live.append(cursor);
      streamingEl.append(live);
      scrollBottom();
    }

    function showStreaming(text, preview = '') {
      clearEmpty();
      if (!streamingEl) {
        streamingEl = document.createElement('div');
        streamingEl.className = 'msg msg-ai';
        $('messages').append(streamingEl);
      }
      const cleanPreview = String(preview || '').trim();
      if (cleanPreview) {
        if (cleanPreview === lastStreamPreview) {
          pendingStreamPreview = '';
          return;
        }
        pendingStreamPreview = cleanPreview;
        const elapsed = Date.now() - lastStreamRenderAt;
        if (elapsed >= 120 || lastStreamRenderAt === 0) {
          clearTimeout(streamRenderTimer);
          streamRenderTimer = null;
          renderStreamingPreview(pendingStreamPreview);
        } else if (!streamRenderTimer) {
          streamRenderTimer = setTimeout(() => {
            streamRenderTimer = null;
            if (streamingEl && pendingStreamPreview && pendingStreamPreview !== lastStreamPreview) {
              renderStreamingPreview(pendingStreamPreview);
            }
          }, 120 - elapsed);
        }
        return;
      }
      if (streamingEl.querySelector('.stream-preview')) return;
      let line = streamingEl.querySelector('.stream-line');
      if (!line) {
        streamingEl.replaceChildren();
        line = document.createElement('p');
        line.className = 'stream-line';
        const dot = document.createElement('span');
        dot.className = 'thinking-dot';
        dot.setAttribute('aria-hidden', 'true');
        const span = document.createElement('span');
        span.className = 'stream-text';
        const cursor = document.createElement('span');
        cursor.className = 'stream-cursor';
        line.append(dot, span, cursor);
        streamingEl.append(line);
      }
      line.querySelector('.stream-text').textContent = text;
      scrollBottom();
    }

    function updateThinkingSummary(box) {
      if (!box) return;
      const busy = getBusy();
      box.label.textContent = busy
        ? `Đang xử lý (${box.count} bước)…`
        : `Tiến trình (${box.count} bước)`;
      box.dot.hidden = !busy;
    }

    function ensureThinking() {
      clearEmpty();
      if (!activeThinking) {
        const details = document.createElement('details');
        details.className = 'thinking-box';
        const summary = document.createElement('summary');
        const chevron = document.createElement('span');
        chevron.className = 'thinking-chevron';
        chevron.append(makeSvg(11, [{ d: 'M6 3.5 10.5 8 6 12.5' }]));
        const dot = document.createElement('span');
        dot.className = 'thinking-dot';
        dot.hidden = !getBusy();
        dot.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.textContent = 'Đang suy nghĩ…';
        summary.append(chevron, dot, label);
        const list = document.createElement('div');
        list.className = 'thinking-list';
        details.append(summary, list);
        $('messages').append(details);
        activeThinking = { el: details, summary, label, dot, list, count: 0, steps: [] };
      }
      return activeThinking;
    }

    function findRunningStep(box, tool, callId = null) {
      if (!box?.steps?.length) return null;
      if (callId) {
        for (let i = 0; i < box.steps.length; i++) {
          const s = box.steps[i];
          if (s.status === 'running' && s.callId === callId) return s;
        }
      }
      for (let i = 0; i < box.steps.length; i++) {
        const s = box.steps[i];
        if (s.status === 'running' && (!tool || s.tool === tool)) return s;
      }
      return null;
    }

    function findRunningSavedStep(tool, callId = null) {
      const savedMessages = getSavedMessages();
      let startIdx = savedMessages.length;
      for (let i = savedMessages.length - 1; i >= 0; i--) {
        if (savedMessages[i].kind === 'user' || savedMessages[i].kind === 'ai') break;
        startIdx = i;
      }
      if (callId) {
        for (let i = startIdx; i < savedMessages.length; i++) {
          const item = savedMessages[i];
          if (item.kind === 'step' && item.status === 'running' && item.callId === callId) return item;
        }
      }
      for (let i = startIdx; i < savedMessages.length; i++) {
        const item = savedMessages[i];
        if (item.kind === 'step' && item.status === 'running' && (!tool || item.tool === tool)) return item;
      }
      return null;
    }

    function buildStepErrorCard(errorMsg, promptText) {
      const errCard = document.createElement('div');
      errCard.className = 'step-error-card';
      const msgEl = document.createElement('span');
      msgEl.className = 'step-error-msg';
      msgEl.textContent = errorMsg;
      errCard.append(msgEl);
      const targetPrompt = promptText || getLastPrompt();
      if (targetPrompt) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn-secondary step-retry-btn retry-btn';
        retry.textContent = 'Thử lại';
        retry.disabled = getBusy();
        retry.addEventListener('click', () => retryWithPrompt(targetPrompt));
        errCard.append(retry);
      }
      return errCard;
    }

    function attachStepDetail(handle, detail) {
      const text = serializeDetail(detail, 24000);
      if (!text) return;
      if (handle.detailPre) {
        handle.detailPre.textContent = text;
        return;
      }
      const { toggle, pre } = makeDetailExpander(text);
      handle.row.append(toggle);
      handle.item.append(pre);
      handle.detailToggle = toggle;
      handle.detailPre = pre;
    }

    function addStep(text, status = '', detail, meta = {}) {
      const box = ensureThinking();
      box.count++;
      updateThinkingSummary(box);

      const item = document.createElement('div');
      const kindClass = status || (meta.thought ? 'thought' : '');
      item.className = 'step-item' + (kindClass ? ' ' + kindClass : '');

      const row = document.createElement('div');
      row.className = 'step-row';
      const iconWrap = document.createElement('span');
      iconWrap.className = 'step-icon';
      iconWrap.append(makeStepIcon(status));
      const label = document.createElement('span');
      label.className = 'step-text';
      label.textContent = text;
      label.title = text;
      row.append(iconWrap, label);
      item.append(row);

      let errCard = null;
      if (status === 'fail' && meta.errorMsg) {
        errCard = buildStepErrorCard(meta.errorMsg);
        item.append(errCard);
      }

      const handle = { item, row, iconWrap, label, errCard, detailToggle: null, detailPre: null, tool: meta.tool || null, callId: meta.callId || null, status, detail };
      if (detail !== undefined && detail !== null && detail !== '') {
        attachStepDetail(handle, detail);
      }

      box.list.append(item);
      box.steps.push(handle);
      if (meta.scroll !== false) scrollBottom();
      return handle;
    }

    function completeRunningStep(tool, ok, result, { scroll = true, callId = null } = {}) {
      const box = activeThinking;
      const target = findRunningStep(box, tool, callId);
      const errorMsg = ok ? '' : summarizeToolFailure(tool, result);
      if (target) {
        target.status = ok ? 'ok' : 'fail';
        target.item.className = 'step-item ' + target.status;
        target.iconWrap.replaceChildren(makeStepIcon(target.status));
        if (!ok) {
          if (target.errCard) target.errCard.remove();
          target.errCard = buildStepErrorCard(errorMsg, getLastPrompt());
          if (target.detailPre) target.item.insertBefore(target.errCard, target.detailPre);
          else target.item.append(target.errCard);
        }
        const combined = target.detail !== undefined
          ? { input: target.detail, result }
          : result;
        attachStepDetail(target, combined);
        if (scroll) scrollBottom();
        return true;
      }
      const summary = ok ? `${tool || 'Công cụ'} hoàn tất` : `${tool || 'Công cụ'} thất bại`;
      addStep(summary, ok ? 'ok' : 'fail', result, { tool, callId, errorMsg, scroll });
      return false;
    }

    function finalizeThinking() {
      if (activeThinking) {
        for (const s of activeThinking.steps) {
          if (s.status === 'running') {
            s.status = '';
            s.item.className = 'step-item';
            s.iconWrap.replaceChildren(makeStepIcon(''));
          }
        }
        activeThinking.label.textContent = `Tiến trình (${activeThinking.count} bước)`;
        activeThinking.dot.hidden = true;
        activeThinking = null;
      }
    }

    function resetThinking() {
      activeThinking = null;
    }

    function resolveStepLimitCards(noteText = '') {
      let changed = false;
      for (const card of $('messages').querySelectorAll('.step-limit-card:not(.resolved)')) {
        card.classList.add('resolved');
        const actions = card.querySelector('.step-limit-actions');
        if (actions) {
          actions.replaceChildren();
          if (noteText) {
            const note = document.createElement('span');
            note.className = 'step-limit-note';
            note.textContent = noteText;
            actions.append(note);
          }
        }
        changed = true;
      }
      const savedMessages = getSavedMessages();
      for (const item of savedMessages) {
        if (item && item.kind === 'step_limit' && !item.resolved) {
          item.resolved = true;
          if (noteText) item.note = noteText;
          changed = true;
        }
      }
      if (changed) save();
    }

    function resolveWorkflowPlanCards(noteText = 'Đã duyệt.') {
      let changed = false;
      for (const card of $('messages').querySelectorAll('.workflow-plan-card:not(.resolved)')) {
        card.classList.add('resolved');
        const actions = card.querySelector('.workflow-plan-actions');
        if (actions) {
          actions.replaceChildren();
          if (noteText) {
            const note = document.createElement('span');
            note.className = 'workflow-plan-note';
            note.textContent = noteText;
            actions.append(note);
          }
        }
        changed = true;
      }
      const savedMessages = getSavedMessages();
      for (const item of savedMessages) {
        if (item && item.kind === 'workflow_plan' && !item.resolved) {
          item.resolved = true;
          if (noteText) item.note = noteText;
          changed = true;
        }
      }
      if (changed) save();
    }

    function addWorkflowPlanCard(wf, persist = true, opts = {}) {
      clearEmpty();
      removeStreaming();
      finalizeThinking();
      resolveWorkflowPlanCards('');
      const plan = wf?.plan || {};
      const steps = Array.isArray(plan.steps) ? plan.steps : [];
      const resolved = Boolean(opts.resolved || (wf?.phase && !['plan', 'awaiting_approval'].includes(wf.phase)));
      const noteText = opts.note || (wf?.phase === 'completed' ? 'Đã hoàn thành.' : 'Đã duyệt.');
      if (persist) {
        getSavedMessages().push({ kind: 'workflow_plan', workflow: wf, resolved, ...(resolved ? { note: noteText } : {}) });
        save();
      }
      const card = document.createElement('article');
      card.className = 'workflow-plan-card' + (resolved ? ' resolved' : '');

      const head = document.createElement('div');
      head.className = 'workflow-plan-head';
      const title = document.createElement('span');
      title.textContent = `Kế hoạch thực hiện · ${steps.length} bước`;
      head.append(title);
      card.append(head);

      const planText = plan.raw_markdown || steps.map((s, i) => `${i + 1}. ${s.title || ''}`).join('\n');
      if (planText) {
        const body = document.createElement('div');
        body.className = 'workflow-plan-body';
        renderMarkdown(body, planText);
        card.append(body);
      }

      const actions = document.createElement('div');
      actions.className = 'workflow-plan-actions';
      if (resolved) {
        const note = document.createElement('span');
        note.className = 'workflow-plan-note';
        note.textContent = noteText;
        actions.append(note);
      } else {
        const execBtn = document.createElement('button');
        execBtn.type = 'button';
        execBtn.className = 'btn-primary workflow-approve-btn';
        execBtn.textContent = 'Duyệt & Thực thi';
        execBtn.disabled = getBusy();
        execBtn.addEventListener('click', () => {
          if (getBusy()) return;
          resolveWorkflowPlanCards('Đã duyệt (Agent).');
          approveWorkflowPlan?.(false);
        });

        const turboBtn = document.createElement('button');
        turboBtn.type = 'button';
        turboBtn.className = 'btn-secondary workflow-turbo-btn';
        turboBtn.textContent = 'Thực thi (Turbo)';
        turboBtn.disabled = getBusy();
        turboBtn.addEventListener('click', () => {
          if (getBusy()) return;
          resolveWorkflowPlanCards('Đã duyệt (Turbo).');
          approveWorkflowPlan?.(true);
        });

        const reviseBtn = document.createElement('button');
        reviseBtn.type = 'button';
        reviseBtn.className = 'btn-ghost workflow-revise-btn';
        reviseBtn.textContent = 'Chỉnh kế hoạch';
        reviseBtn.disabled = getBusy();
        reviseBtn.addEventListener('click', () => {
          if (getBusy()) return;
          reviseWorkflowPlan?.();
        });

        actions.append(execBtn, turboBtn, reviseBtn);
      }
      card.append(actions);
      $('messages').append(card);
      pruneOldDomTurns();
      if (persist) scrollBottom();
    }

    function addUserMessage(text, persist = true, stepLimitNote = 'Đã tiếp tục.') {
      clearEmpty();
      finalizeThinking();
      removeStreaming();
      if (persist) {
        resolveStepLimitCards(stepLimitNote);
        resolveWorkflowPlanCards('Đã thay đổi yêu cầu.');
      }
      if (text) setLastPrompt(text);
      if (persist) { getSavedMessages().push({ kind: 'user', text }); save(); }
      const wrap = document.createElement('article');
      wrap.className = 'msg msg-user';
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      bubble.textContent = text || '';
      wrap.append(bubble);
      $('messages').append(wrap);
      pruneOldDomTurns();
      if (persist) scrollBottom(true);
    }

    function addAiMessage(text, persist = true) {
      clearEmpty();
      removeStreaming();
      finalizeThinking();
      if (persist) { getSavedMessages().push({ kind: 'ai', text }); save(); }
      const wrap = document.createElement('article');
      wrap.className = 'msg msg-ai';
      renderMarkdown(wrap, text || '');
      $('messages').append(wrap);
      pruneOldDomTurns();
      if (persist) scrollBottom();
    }

    function addErrorMessage(text, detail, persist = true, savedPrompt = null) {
      clearEmpty();
      removeStreaming();
      const promptSnapshot = savedPrompt ?? getLastPrompt();
      if (persist) { getSavedMessages().push({ kind: 'error', text, detail: clipStoredDetail(detail), prompt: promptSnapshot }); save(); }
      const card = document.createElement('article');
      card.className = 'error-inline';
      const left = document.createElement('div');
      left.className = 'error-text';
      const msg = document.createElement('span');
      msg.textContent = text || 'Đã xảy ra lỗi.';
      left.append(msg);
      if (detail) {
        const { toggle, pre } = makeDetailExpander(detail);
        left.append(toggle, pre);
      }
      card.append(left);
      if (promptSnapshot) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn-secondary retry-btn';
        retry.textContent = 'Thử lại';
        retry.disabled = getBusy();
        retry.addEventListener('click', () => retryWithPrompt(promptSnapshot));
        card.append(retry);
      }
      $('messages').append(card);
      pruneOldDomTurns();
      if (persist) scrollBottom();
    }

    function addStepLimitCard(data, persist = true) {
      clearEmpty();
      removeStreaming();
      finalizeThinking();
      const steps = typeof data?.steps === 'number' && data.steps > 0 ? data.steps : null;
      const text = data?.message || data?.text || 'Đã tạm dừng ở giới hạn bước. Kiểm tra thay đổi rồi bấm Tiếp tục nếu muốn chạy tiếp.';
      const resolved = Boolean(data?.resolved);
      const resolvedNote = data?.note || 'Đã tiếp tục.';
      if (persist) {
        getSavedMessages().push({ kind: 'step_limit', steps, mode: data?.mode || null, text, resolved, ...(data?.note ? { note: data.note } : {}) });
        save();
      }
      const card = document.createElement('article');
      card.className = 'step-limit-card' + (resolved ? ' resolved' : '');

      const body = document.createElement('div');
      body.className = 'step-limit-body';
      const icon = document.createElement('span');
      icon.className = 'step-limit-icon';
      icon.append(makeSvg(14, [
        { tag: 'circle', cx: 8, cy: 8, r: 6 },
        { d: 'M6.5 5.5v5M9.5 5.5v5' },
      ]));
      const textWrap = document.createElement('div');
      textWrap.className = 'step-limit-text';
      const title = document.createElement('div');
      title.className = 'step-limit-title';
      title.textContent = steps ? `Tạm dừng sau ${steps} bước` : 'Tạm dừng ở giới hạn bước';
      const msg = document.createElement('div');
      msg.className = 'step-limit-msg';
      msg.textContent = text;
      textWrap.append(title, msg);
      body.append(icon, textWrap);

      const actions = document.createElement('div');
      actions.className = 'step-limit-actions';
      if (resolved) {
        const note = document.createElement('span');
        note.className = 'step-limit-note';
        note.textContent = resolvedNote;
        actions.append(note);
      } else {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-primary continue-step-btn';
        btn.textContent = 'Tiếp tục';
        btn.disabled = getBusy();
        btn.addEventListener('click', () => {
          if (getBusy()) return;
          btn.disabled = true;
          continueFromStepLimit?.();
        });
        actions.append(btn);
      }

      card.append(body, actions);
      $('messages').append(card);
      pruneOldDomTurns();
      if (persist) scrollBottom();
    }

    function addApprovalCard(data) {
      clearEmpty();
      removeStreaming();
      const card = document.createElement('div');
      card.className = 'approval-card';
      const title = document.createElement('div');
      title.className = 'approval-title';
      const titleText = document.createElement('span');
      titleText.textContent = data.kind === 'write'
        ? (data.created ? `Tạo file mới: ${data.path}` : `Sửa file: ${data.path}`)
        : 'Chạy lệnh terminal';
      title.append(titleText);
      if (data.kind === 'write') {
        const diffBtn = document.createElement('button');
        diffBtn.type = 'button';
        diffBtn.className = 'btn-ghost';
        diffBtn.textContent = 'Xem Diff';
        diffBtn.addEventListener('click', () => post('openDiff', { diffId: data.id }));
        title.append(diffBtn);
      }
      card.append(title);
      if (data.kind === 'write' && data.preview) {
        card.append(buildCodeCard('diff', data.preview));
      } else if (data.kind === 'command') {
        card.append(buildCodeCard('shell', data.command));
        const sub = document.createElement('div');
        sub.className = 'approval-sub';
        sub.textContent = `Thư mục: ${data.cwd} · Giới hạn: ${data.timeout}s`;
        card.append(sub);
      }
      if (data.warning) {
        const warn = document.createElement('div');
        warn.className = 'approval-warn';
        warn.textContent = data.warning;
        card.append(warn);
      }
      const actions = document.createElement('div');
      actions.className = 'approval-actions';
      const resolveCard = (approved, autoApproveRun = false) => {
        post('approval_response', { approvalId: data.id, approved, ...(autoApproveRun ? { autoApproveRun: true } : {}) });
        card.classList.add('resolved');
        actions.replaceChildren();
        const note = document.createElement('span');
        note.className = 'step-text';
        note.textContent = approved ? (autoApproveRun ? 'Đã chấp nhận · Bật Turbo lượt này.' : 'Đã chấp nhận.') : 'Đã từ chối.';
        actions.append(note);
      };
      const acceptBtn = document.createElement('button');
      acceptBtn.type = 'button';
      acceptBtn.className = data.warning ? 'btn-danger' : 'btn-primary';
      acceptBtn.textContent = data.kind === 'write' ? 'Chấp nhận' : 'Chạy lệnh';
      acceptBtn.addEventListener('click', () => resolveCard(true));
      const rejectBtn = document.createElement('button');
      rejectBtn.type = 'button';
      rejectBtn.className = 'btn-secondary';
      rejectBtn.textContent = 'Từ chối';
      rejectBtn.addEventListener('click', () => resolveCard(false));
      actions.append(acceptBtn, rejectBtn);
      if (!data.warning) {
        const turboBtn = document.createElement('button');
        turboBtn.type = 'button';
        turboBtn.className = 'btn-ghost';
        turboBtn.textContent = 'Tự duyệt lượt này';
        turboBtn.title = 'Chấp nhận bước này và tự động duyệt các bước an toàn còn lại trong lượt chạy này';
        turboBtn.addEventListener('click', () => resolveCard(true, true));
        actions.append(turboBtn);
      }
      card.append(actions);
      $('messages').append(card);
      scrollBottom();
    }

    function expirePendingApprovals() {
      for (const card of $('messages').querySelectorAll('.approval-card:not(.resolved)')) {
        card.classList.add('resolved');
        const actions = card.querySelector('.approval-actions');
        if (actions) {
          actions.replaceChildren();
          const note = document.createElement('span');
          note.className = 'step-text';
          note.textContent = 'Đã hủy.';
          actions.append(note);
        }
      }
    }

    function addCheckpointRow(data) {
      const row = document.createElement('div');
      row.className = 'checkpoint-row';
      row.dataset.undoId = data.id;
      const label = document.createElement('span');
      label.textContent = (data.created ? 'Đã tạo ' : 'Đã lưu ') + data.path;
      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className = 'btn-ghost';
      undoBtn.textContent = 'Hoàn tác';
      undoBtn.addEventListener('click', () => {
        undoBtn.disabled = true;
        post('undo', { undoId: data.id });
      });
      row.append(label, undoBtn);
      $('messages').append(row);
      scrollBottom();
    }

    return {
      clearEmpty,
      scrollBottom,
      setStatus,
      removeStreaming,
      showStreaming,
      addStep,
      completeRunningStep,
      finalizeThinking,
      resetThinking,
      findRunningSavedStep,
      addUserMessage,
      addAiMessage,
      addErrorMessage,
      addStepLimitCard,
      resolveStepLimitCards,
      addWorkflowPlanCard,
      resolveWorkflowPlanCards,
      addApprovalCard,
      expirePendingApprovals,
      addCheckpointRow,
    };
  }

  window.MuseRender = {
    makeSvg,
    clipStoredDetail,
    mergeStoredDetail,
    summarizeToolCall,
    summarizeToolFailure,
    createRenderer,
  };
})();
