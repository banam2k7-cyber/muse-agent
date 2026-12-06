'use strict';
const vscode = acquireVsCodeApi();
const $ = id => document.getElementById(id);

let busy = false;
let recoveryAvailable = false;
let openingBrowser = false;
let checkingQuota = false;
let wakingVm = false;
let mode = 'agent';
let browserConfig = { timeout_seconds: 180, stable_seconds: 4 };
let savedMessages = [], seenEvents = new Set(), workspace = '';
let lastPrompt = '';
let attachedPaths = [];
let attachedImages = [];
let emptyTemplate = null;
let connectionState = { online: false, text: 'Đang kiểm tra kết nối Muse Browser…' };
let updateState = { status: 'idle' };
let pendingStepContinue = false;
let workflowState = null;
let pendingWorkflowRevise = false;
let sessionUsage = { prompt: 0, completion: 0, total: 0, turns: 0, lastMs: 0 };
let lastQuota = null;

const saved = vscode.getState?.();
let saveTimer;
const save = () => {
  clearTimeout(saveTimer);
  if (savedMessages.length > 80) savedMessages = savedMessages.slice(-80);
  if (seenEvents.size > 400) seenEvents = new Set([...seenEvents].slice(-200));
  vscode.setState?.({
    workspace, mode, messages: savedMessages, prompt: $('prompt').value,
    seen: [...seenEvents], attachedPaths: attachedPaths.slice(0, 5),
    sessionUsage, lastQuota, workflowState,
  });
};
const saveDebounced = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 250);
};
let draftTimer;
const saveDraft = () => {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => post('draft', { prompt: $('prompt').value, provider: 'browser' }), 250);
};
const post = (type, extra = {}) => vscode.postMessage({ type, ...extra });
const openFileRef = (filePath, line) => post('openFile', { path: filePath, line });

let composer;
const applyCodeSnippet = (lang, codeText) => {
  if (busy) return;
  const target = (lang && /[./]/.test(lang) && !lang.includes(' ')) ? ` vào ${lang}` : '';
  const snippet = String(codeText || '').trim();
  const preview = snippet.length > 1800 ? snippet.slice(0, 1800) + '\n…' : snippet;
  $('prompt').value = `Áp dụng đoạn code sau${target}:\n\`\`\`${lang || ''}\n${preview}\n\`\`\``;
  composer.resizePrompt();
  save();
  saveDraft();
  $('prompt').focus();
};

const buildCodeCard = (lang, codeText) => window.MuseMarkdown.buildCodeCard(lang, codeText, openFileRef);
const renderMarkdown = (container, raw, streaming = false) => window.MuseMarkdown.renderMarkdown(container, raw, openFileRef, streaming ? null : applyCodeSnippet, streaming);

const { makeSvg, clipStoredDetail, mergeStoredDetail, summarizeToolCall, summarizeToolFailure, createRenderer } = window.MuseRender;
const renderer = createRenderer({
  $,
  getBusy: () => busy,
  getSavedMessages: () => savedMessages,
  getLastPrompt: () => lastPrompt,
  setLastPrompt: value => { lastPrompt = value; },
  save,
  post,
  renderMarkdown,
  buildCodeCard,
  retryWithPrompt: targetPrompt => {
    const promptToRun = targetPrompt || lastPrompt;
    if (busy || !promptToRun) return;
    const currentMode = mode;
    const isWf = currentMode === 'workflow' || /^\/workflow\b/i.test(promptToRun);
    const wfKind = isWf
      ? ((workflowState && (workflowState.phase === 'execute' || workflowState.phase === 'verify')) ? 'execute' : 'plan')
      : undefined;
    lastPrompt = promptToRun;
    post('start', {
      prompt: promptToRun,
      provider: 'browser',
      mode: isWf ? 'agent' : (currentMode === 'turbo' ? 'agent' : currentMode),
      autoApprove: !isWf && currentMode === 'turbo',
      ...(wfKind ? { workflow: wfKind } : {}),
      includeSelection: true,
      includeDiagnostics: true,
      attachedPaths: attachedPaths.slice(0, 5),
    });
    setBusy(true);
  },
  continueFromStepLimit: () => {
    if (busy) return;
    const currentMode = mode;
    pendingStepContinue = true;
    const inWfExec = workflowState && (workflowState.phase === 'execute' || workflowState.phase === 'verify');
    const wfKind = inWfExec ? 'execute' : ((currentMode === 'workflow' || workflowState?.phase === 'plan') ? 'plan' : undefined);
    post('start', {
      prompt: 'Tiếp tục hoàn thành yêu cầu trên từ bước vừa tạm dừng.',
      provider: 'browser',
      mode: (wfKind || currentMode === 'turbo') ? 'agent' : currentMode,
      autoApprove: wfKind === 'plan' ? false : currentMode === 'turbo',
      ...(wfKind ? { workflow: wfKind } : {}),
      includeSelection: false,
      includeDiagnostics: true,
      attachedPaths: [],
      isContinue: true,
    });
    setBusy(true);
  },
  approveWorkflowPlan: autoApprove => {
    if (busy) return;
    post('start', {
      prompt: 'Thực thi kế hoạch đã duyệt.',
      provider: 'browser',
      mode: 'agent',
      autoApprove: Boolean(autoApprove),
      workflow: 'execute',
      includeSelection: false,
      includeDiagnostics: true,
      attachedPaths: [],
    });
    setBusy(true);
  },
  reviseWorkflowPlan: () => {
    if (busy) return;
    pendingWorkflowRevise = true;
    renderer.setStatus('Nhập điều chỉnh cho kế hoạch rồi bấm Enter…');
    $('prompt').focus();
  },
});

function setBusy(value) {
  busy = Boolean(value);
  for (const id of ['new', 'history', 'saveConfig', 'probe', 'attach', 'attachImage', 'modeTrigger', 'resume']) {
    if ($(id)) $(id).disabled = busy;
  }
  $('checkQuota').disabled = busy || checkingQuota;
  $('wakeVm').disabled = busy || wakingVm;
  for (const btn of document.querySelectorAll('.retry-btn')) btn.disabled = busy;
  for (const btn of document.querySelectorAll('.step-limit-card:not(.resolved) .continue-step-btn')) btn.disabled = busy;
  for (const btn of document.querySelectorAll('.workflow-plan-card:not(.resolved) button')) btn.disabled = busy;
  for (const btn of ($('updateBanner')?.querySelectorAll('.update-install-btn') || [])) btn.disabled = busy;
  if (busy) composer.closeModeMenu();
  $('openBrowser').disabled = openingBrowser;
  const showStop = busy || recoveryAvailable;
  $('stop').hidden = !showStop;
  $('send').hidden = showStop;
  $('send').disabled = busy || (!$('prompt').value.trim() && !attachedImages.length);
  if (!busy) {
    renderer.removeStreaming();
    renderer.finalizeThinking();
  }
}

composer = window.MuseComposer.createComposer({
  $,
  makeSvg,
  getBusy: () => busy,
  setBusy,
  getMode: () => mode,
  setModeState: next => { mode = next; },
  getAttachedPaths: () => attachedPaths,
  setAttachedPaths: next => { attachedPaths = next; },
  getAttachedImages: () => attachedImages,
  setAttachedImages: next => { attachedImages = next; },
  consumeWorkflowRevise: () => {
    const val = pendingWorkflowRevise;
    pendingWorkflowRevise = false;
    return val;
  },
  save,
  saveDebounced,
  saveDraft,
  post,
  setStatus: renderer.setStatus,
  setLastPrompt: value => { lastPrompt = value; },
  expirePendingApprovals: renderer.expirePendingApprovals,
});

function syncEmptyConn() {
  const dot = $('emptyConnDot');
  const txt = $('emptyConnText');
  if (dot) dot.classList.toggle('online', connectionState.online);
  if (txt) txt.textContent = connectionState.text;
}

function bindSuggestions(scope = document) {
  for (const card of scope.querySelectorAll('.suggestion-card')) {
    card.addEventListener('click', () => {
      if (busy) return;
      $('prompt').value = card.dataset.prompt || '';
      composer.resizePrompt();
      $('prompt').focus();
    });
  }
}

function restoreEmptyState() {
  if (!emptyTemplate) return;
  const clone = emptyTemplate.cloneNode(true);
  $('messages').replaceChildren(clone);
  bindSuggestions(clone);
  syncEmptyConn();
}

emptyTemplate = $('messages').querySelector('.empty-state')?.cloneNode(true) || null;
bindSuggestions(document);

function makeUpdateBtn(label, className, onClick, disabled = false) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'update-btn ' + className;
  btn.textContent = label;
  btn.disabled = Boolean(disabled);
  btn.addEventListener('click', onClick);
  return btn;
}

function renderUpdateBanner(state) {
  updateState = state && typeof state === 'object' ? state : { status: 'idle' };
  const banner = $('updateBanner');
  if (!banner) return;
  const status = updateState.status || 'idle';
  if (status === 'idle') {
    banner.hidden = true;
    banner.removeAttribute('data-state');
    banner.replaceChildren();
    return;
  }

  banner.hidden = false;
  banner.dataset.state = status;

  const textWrap = document.createElement('div');
  textWrap.className = 'update-banner-text';
  const titleEl = document.createElement('div');
  titleEl.className = 'update-banner-title';
  const subEl = document.createElement('div');
  subEl.className = 'update-banner-sub';
  textWrap.appendChild(titleEl);
  textWrap.appendChild(subEl);

  const actions = document.createElement('div');
  actions.className = 'update-banner-actions';

  if (status === 'checking') {
    titleEl.textContent = 'Đang kiểm tra bản mới…';
    subEl.remove();
    banner.replaceChildren(textWrap);
    return;
  }

  if (status === 'available' && updateState.release) {
    titleEl.textContent = `Có bản mới v${updateState.release.version}`;
    subEl.textContent = `Hiện tại: v${updateState.currentVersion || ''}`;
    const installBtn = makeUpdateBtn('Cập nhật ngay', 'update-btn-primary update-install-btn', () => post('updateInstall'), busy);
    const notesBtn = makeUpdateBtn('Xem thay đổi', 'update-btn-secondary', () => post('updateOpenRelease'));
    const dismissBtn = makeUpdateBtn('Bỏ qua', 'update-btn-secondary', () => post('updateDismiss'));
    actions.append(installBtn, notesBtn, dismissBtn);
    banner.replaceChildren(textWrap, actions);
    return;
  }

  if (status === 'downloading' && updateState.release) {
    const pct = typeof updateState.percent === 'number' ? ` (${updateState.percent}%)` : '';
    const stageText = updateState.stage === 'verifying'
      ? 'Đang kiểm tra SHA-256…'
      : updateState.stage === 'installing'
        ? 'Đang cài đặt vào VS Code…'
        : `Đang tải Muse Agent v${updateState.release.version}${pct}…`;
    titleEl.textContent = stageText;
    subEl.textContent = updateState.release.vsixName || '';
    const progress = document.createElement('progress');
    progress.className = 'update-progress';
    if (updateState.stage === 'downloading' && typeof updateState.percent === 'number') {
      progress.max = 100;
      progress.value = updateState.percent;
    }
    banner.replaceChildren(textWrap, progress);
    return;
  }

  if (status === 'installed' && updateState.release) {
    titleEl.textContent = `Đã cài Muse Agent v${updateState.release.version}`;
    subEl.textContent = 'Tải lại cửa sổ để áp dụng phiên bản mới.';
    const reloadBtn = makeUpdateBtn('Tải lại ngay', 'update-btn-primary', () => post('updateReload'));
    const laterBtn = makeUpdateBtn('Để sau', 'update-btn-secondary', () => post('updateDismiss'));
    actions.append(reloadBtn, laterBtn);
    banner.replaceChildren(textWrap, actions);
    return;
  }

  if (status === 'error') {
    titleEl.textContent = 'Cập nhật thất bại';
    subEl.textContent = updateState.message || 'Không thể tải hoặc cài đặt bản cập nhật.';
    const openBtn = makeUpdateBtn('Mở GitHub Releases', 'update-btn-primary', () => post('updateOpenRelease'));
    actions.appendChild(openBtn);
    if (updateState.release) {
      actions.appendChild(makeUpdateBtn('Thử lại', 'update-btn-secondary update-install-btn', () => post('updateInstall'), busy));
    }
    actions.appendChild(makeUpdateBtn('Đóng', 'update-btn-secondary', () => post('updateDismiss')));
    banner.replaceChildren(textWrap, actions);
    return;
  }

  banner.hidden = true;
}

for (const id of ['new', 'history', 'probe', 'resume']) $(id).addEventListener('click', () => post(id));
$('checkQuota').addEventListener('click', () => {
  if (busy || checkingQuota) return;
  checkingQuota = true;
  $('checkQuota').disabled = true;
  renderer.setStatus('Đang đọc hạn mức Muse…');
  post('quota');
});
$('wakeVm').addEventListener('click', () => {
  if (busy || wakingVm) return;
  wakingVm = true;
  $('wakeVm').disabled = true;
  renderer.setStatus('Đang kiểm tra phiên & Cloud VM Muse…');
  post('wake');
});
$('checkUpdate').addEventListener('click', () => post('updateCheck'));
$('stop').addEventListener('click', () => { renderer.expirePendingApprovals(); post('stop'); });
$('refresh').addEventListener('click', () => { renderer.setStatus('Đang kết nối backend…'); post('refresh'); });
$('openBrowser').addEventListener('click', () => {
  if (openingBrowser) return;
  openingBrowser = true;
  $('openBrowser').disabled = true;
  if (!busy) renderer.setStatus('Đang mở trình duyệt Muse…');
  post('openBrowser');
});
$('settings').addEventListener('click', () => {
  const nextHidden = !$('configuration').hidden;
  $('configuration').hidden = nextHidden;
  $('settings').setAttribute('aria-expanded', String(!nextHidden));
});
$('closeConfig').addEventListener('click', () => {
  $('configuration').hidden = true;
  $('settings').setAttribute('aria-expanded', 'false');
});
$('saveConfig').addEventListener('click', () => {
  const config = { ...browserConfig };
  for (const name of ['url', 'input_selector', 'send_selector', 'response_selector', 'stop_selector']) config[name] = $(name).value.trim();
  if ($('headless')) config.headless = Boolean($('headless').checked);
  const maxStepsInput = $('max_steps');
  let maxSteps = 0;
  if (maxStepsInput) {
    const parsed = Number.parseInt(String(maxStepsInput.value || '').trim(), 10);
    maxSteps = Number.isFinite(parsed) && parsed > 0 ? Math.min(50, parsed) : 0;
    maxStepsInput.value = String(maxSteps);
  }
  post('saveConfig', { config, maxSteps });
});

function recordCompletedStep(tool, ok, result, callId = null) {
  const errorMsg = ok ? '' : summarizeToolFailure(tool, result);
  const lastSaved = renderer.findRunningSavedStep(tool, callId);
  if (lastSaved) {
    lastSaved.status = ok ? 'ok' : 'fail';
    lastSaved.errorMsg = errorMsg;
    lastSaved.detail = mergeStoredDetail(lastSaved.detail, result);
  } else {
    savedMessages.push({
      kind: 'step',
      tool,
      text: ok ? `${tool || 'Công cụ'} hoàn tất` : `${tool || 'Công cụ'} thất bại`,
      status: ok ? 'ok' : 'fail',
      errorMsg,
      detail: clipStoredDetail(result),
    });
  }
}

function formatCompactTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k';
  return String(Math.round(n));
}

function renderUsageBadge() {
  const el = $('usageBadge');
  if (!el) return;
  if (!sessionUsage.total) {
    el.hidden = true;
    el.textContent = '';
    el.title = '';
    return;
  }
  el.hidden = false;
  el.textContent = `~${formatCompactTokens(sessionUsage.total)} tok`;
  const sec = sessionUsage.lastMs ? ` · Gần nhất: ${(sessionUsage.lastMs / 1000).toFixed(1)}s` : '';
  el.title = `Ước lượng phiên (${sessionUsage.turns} lượt): ~${sessionUsage.prompt} prompt + ~${sessionUsage.completion} trả lời = ~${sessionUsage.total} tokens${sec}`;
}

function renderQuotaBadge(quota) {
  const el = $('quotaBadge');
  if (!el) return;
  if (!quota || !quota.found || typeof quota.weekly_used_pct !== 'number') {
    el.hidden = true;
    el.textContent = '';
    el.title = '';
    el.classList.remove('warn');
    return;
  }
  el.hidden = false;
  el.textContent = `Quota ${quota.weekly_used_pct}%`;
  el.classList.toggle('warn', quota.weekly_used_pct >= 90);
  const parts = [];
  if (quota.plan) parts.push(quota.plan);
  parts.push(`Tuần: ${quota.weekly_used_pct}% đã dùng`);
  if (quota.weekly_reset) parts.push(`Reset: ${quota.weekly_reset}`);
  if (quota.extra_left) parts.push(`Bổ sung: ${quota.extra_left}`);
  el.title = parts.join(' · ');
}

const WORKFLOW_PHASE_LABELS = {
  plan: 'Plan',
  awaiting_approval: 'Chờ duyệt',
  execute: 'Execute',
  verify: 'Verify',
  completed: 'Xong',
};

function renderWorkflowBar(wf) {
  const bar = $('workflowBar');
  if (!bar) return;
  if (!wf || typeof wf !== 'object') {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  bar.hidden = false;
  const left = document.createElement('div');
  left.className = 'workflow-bar-left';
  const pill = document.createElement('span');
  pill.className = 'workflow-phase-pill';
  pill.textContent = WORKFLOW_PHASE_LABELS[wf.phase] || wf.phase || 'Workflow';
  const goal = document.createElement('span');
  goal.className = 'workflow-bar-goal';
  goal.textContent = wf.plan?.summary || wf.goal || '';
  left.append(pill, goal);

  const steps = Array.isArray(wf.plan?.steps) ? wf.plan.steps : [];
  const doneCount = steps.filter(s => s.status === 'done').length;
  const count = document.createElement('span');
  count.className = 'workflow-bar-count';
  count.textContent = steps.length ? `${doneCount}/${steps.length} bước` : '';
  bar.replaceChildren(left, count);
}

const STATE_LABELS = {
  sending: 'Đang gửi Muse…',
  generating: 'Muse đang trả lời…',
  verifying: 'Đang kiểm chứng thay đổi (Verify)…',
  vm_waking: 'Đang đánh thức Cloud VM Muse…',
  quota_exceeded: 'Đã chạm hạn mức sử dụng Muse',
  awaiting_approval: 'Chờ bạn duyệt thao tác…',
  executing_tool: 'Đang chạy công cụ…',
  reconnecting: 'Đang nối lại…',
  paused: 'Tạm dừng · đợi kết nối',
  login_required: 'Cần đăng nhập Muse',
  needs_reconciliation: 'Cần kiểm tra kết quả',
  completed: 'Hoàn tất.',
  cancelled: 'Đã dừng.',
  failed: 'Tác vụ lỗi.',
};

window.addEventListener('message', event => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.seq) {
    const key = data.run_id + ':' + data.seq;
    if (seenEvents.has(key)) return;
    seenEvents.add(key);
    saveDebounced();
  }
  switch (data.type) {
    case 'draft':
      if (!$('prompt').value && data.prompt) { $('prompt').value = data.prompt; composer.resizePrompt(); }
      break;
    case 'restore_prompt':
      if (!$('prompt').value && data.prompt) { $('prompt').value = data.prompt; composer.resizePrompt(); }
      if (!attachedImages.length && Array.isArray(data.attachedImages) && data.attachedImages.length) {
        attachedImages = data.attachedImages.slice(0, 4);
        composer.renderChips();
        composer.resizePrompt();
      }
      break;
    case 'context':
      composer.setEditorContext(data);
      break;
    case 'files':
      composer.setFiles(data.files);
      break;
    case 'attached': {
      let capped = false;
      for (const p of (data.paths || [])) {
        if (!attachedPaths.includes(p)) {
          if (attachedPaths.length < 5) attachedPaths.push(p);
          else capped = true;
        }
      }
      if (capped) renderer.setStatus('Tối đa 5 file đính kèm cùng lúc.');
      save();
      composer.renderChips();
      break;
    }
    case 'attached_images': {
      let capped = false;
      for (const img of (data.images || [])) {
        if (!img || !img.data_b64) continue;
        if (attachedImages.length < 4) attachedImages.push(img);
        else capped = true;
      }
      if (capped) renderer.setStatus('Tối đa 4 ảnh đính kèm cùng lúc.');
      composer.renderChips();
      composer.resizePrompt();
      break;
    }
    case 'recovery':
      recoveryAvailable = Boolean(data.available);
      $('resume').hidden = !recoveryAvailable;
      if (recoveryAvailable) renderer.setStatus('Có tác vụ đã lưu. Bấm Tiếp tục để nối lại.');
      setBusy(busy);
      break;
    case 'connection':
      $('connection').textContent = data.state === 'connected' ? 'Online' : 'Đang nối lại';
      $('connDot').classList.toggle('online', data.state === 'connected');
      connectionState = {
        online: data.state === 'connected',
        text: data.state === 'connected' ? 'Muse Browser đang kết nối · Sẵn sàng' : (data.message || 'Đang nối lại…'),
      };
      syncEmptyConn();
      renderer.setStatus(data.message);
      break;
    case 'state': {
      const msg = data.message || STATE_LABELS[data.state] || data.state;
      renderer.setStatus(msg);
      if (data.state === 'generating' || data.state === 'sending') renderer.showStreaming(msg);
      break;
    }
    case 'progress':
      renderer.setStatus('Muse đang trả lời · ' + data.characters + ' ký tự');
      renderer.showStreaming('Đang nhận phản hồi từ Muse (' + data.characters + ' ký tự)…', data.preview || '');
      break;
    case 'workspace':
      workspace = data.path;
      $('workspace').textContent = data.path;
      $('workspace').title = data.path || '';
      $('workspace').hidden = !data.path;
      save();
      break;
    case 'backend':
      openingBrowser = false;
      checkingQuota = false;
      wakingVm = false;
      $('openBrowser').disabled = false;
      $('checkQuota').disabled = busy;
      $('wakeVm').disabled = busy;
      $('connection').textContent = 'Online';
      $('connDot').classList.add('online');
      if (data.browser && typeof data.browser === 'object') {
        browserConfig = data.browser;
        for (const name of ['url', 'input_selector', 'send_selector', 'response_selector', 'stop_selector']) $(name).value = data.browser[name] || '';
        if ($('headless')) $('headless').checked = Boolean(data.browser.headless);
      }
      const headlessNote = data.browser?.headless ? ' (Headless)' : '';
      connectionState = {
        online: true,
        text: data.browser_open ? `Đã kết nối · Chromium Muse đang mở${headlessNote}` : 'Đã kết nối · Bấm biểu tượng trình duyệt để mở Muse',
      };
      syncEmptyConn();
      if (data.quota?.found) {
        lastQuota = data.quota;
        renderQuotaBadge(data.quota);
        saveDebounced();
      }
      if (!busy) {
        renderer.setStatus(data.browser_open ? `Chromium đã mở${headlessNote} · Sẵn sàng chat.` : 'Backend sẵn sàng · Bấm Mở trình duyệt Muse để đăng nhập.');
      }
      break;
    case 'user': {
      const stepNote = pendingStepContinue ? 'Đã tiếp tục.' : 'Đã bỏ qua.';
      pendingStepContinue = false;
      renderer.addUserMessage(data.message, true, stepNote);
      break;
    }
    case 'status':
      renderer.setStatus(data.message);
      break;
    case 'thought':
      if (data.text) {
        savedMessages.push({ kind: 'step', text: data.text, thought: true });
        save();
        renderer.addStep(data.text, '', undefined, { thought: true });
      }
      break;
    case 'tool_call': {
      renderer.removeStreaming();
      const summary = summarizeToolCall(data.tool, data.message, data.args);
      savedMessages.push({ kind: 'step', tool: data.tool, callId: data.id || null, text: summary, status: 'running', detail: clipStoredDetail(data.args) });
      save();
      renderer.addStep(summary, 'running', data.args, { tool: data.tool, callId: data.id || null });
      break;
    }
    case 'tool_result': {
      const ok = Boolean(data.result?.ok);
      recordCompletedStep(data.tool, ok, data.result, data.id || null);
      save();
      renderer.completeRunningStep(data.tool, ok, data.result, { callId: data.id || null });
      break;
    }
    case 'approval_request':
      renderer.addApprovalCard(data);
      break;
    case 'checkpoint':
      if (data.created) composer.invalidateFiles();
      renderer.addCheckpointRow(data);
      break;
    case 'undone': {
      const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(String(data.id || '')) : String(data.id || '');
      const row = $('messages').querySelector(`[data-undo-id="${safeId}"]`);
      if (row) {
        row.classList.add('undone');
        const btn = row.querySelector('button');
        if (btn) { btn.textContent = 'Đã hoàn tác'; btn.disabled = true; }
      }
      renderer.setStatus(`Đã hoàn tác ${data.path}.`);
      break;
    }
    case 'undo_failed': {
      const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(String(data.id || '')) : String(data.id || '');
      const row = $('messages').querySelector(`[data-undo-id="${safeId}"]`);
      if (row && !row.classList.contains('undone')) {
        const btn = row.querySelector('button');
        if (btn) btn.disabled = false;
      }
      break;
    }
    case 'final':
      renderer.addAiMessage(data.message);
      renderer.setStatus('Hoàn tất.');
      break;
    case 'step_limit':
      renderer.addStepLimitCard(data);
      renderer.setStatus(data.steps ? `Đã tạm dừng sau ${data.steps} bước.` : 'Đã tạm dừng ở giới hạn bước.');
      break;
    case 'workflow_state':
      workflowState = data.workflow || null;
      renderWorkflowBar(workflowState);
      saveDebounced();
      break;
    case 'workflow_plan':
      workflowState = data.workflow || workflowState;
      renderWorkflowBar(workflowState);
      renderer.addWorkflowPlanCard(data.workflow);
      renderer.setStatus('Đã tạo kế hoạch. Bấm Duyệt & Thực thi để chạy.');
      break;
    case 'settings':
      if (typeof data.maxSteps === 'number' && $('max_steps')) {
        $('max_steps').value = String(data.maxSteps);
      }
      break;
    case 'error':
      pendingStepContinue = false;
      openingBrowser = false;
      checkingQuota = false;
      wakingVm = false;
      $('openBrowser').disabled = false;
      $('checkQuota').disabled = busy;
      $('wakeVm').disabled = busy;
      renderer.addErrorMessage(data.message, data.detail);
      renderer.setStatus('Có lỗi xảy ra.');
      break;
    case 'busy':
      setBusy(data.value);
      break;
    case 'done':
      pendingStepContinue = false;
      checkingQuota = false;
      wakingVm = false;
      renderer.expirePendingApprovals();
      recoveryAvailable = false;
      $('resume').hidden = true;
      setBusy(false);
      break;
    case 'clear':
      pendingStepContinue = false;
      renderer.expirePendingApprovals();
      recoveryAvailable = false;
      $('resume').hidden = true;
      savedMessages = [];
      seenEvents.clear();
      attachedPaths = [];
      attachedImages = [];
      workflowState = null;
      pendingWorkflowRevise = false;
      renderWorkflowBar(null);
      sessionUsage = { prompt: 0, completion: 0, total: 0, turns: 0, lastMs: 0 };
      renderUsageBadge();
      renderer.resetThinking();
      renderer.removeStreaming();
      save();
      composer.renderChips();
      restoreEmptyState();
      renderer.setStatus('Chat mới.');
      break;
    case 'probe':
      $('probeResult').textContent = JSON.stringify(data.counts, null, 2) + '\n' + data.message;
      break;
    case 'telemetry':
      if (typeof data.est_total_tokens === 'number') {
        sessionUsage.prompt += Number(data.est_prompt_tokens || 0);
        sessionUsage.completion += Number(data.est_completion_tokens || 0);
        sessionUsage.total += Number(data.est_total_tokens || 0);
        sessionUsage.turns += 1;
        sessionUsage.lastMs = Number(data.total_ms || 0);
        renderUsageBadge();
        saveDebounced();
      }
      break;
    case 'quota': {
      checkingQuota = false;
      $('checkQuota').disabled = busy;
      lastQuota = data?.found ? data : lastQuota;
      renderQuotaBadge(data);
      saveDebounced();
      const lines = [];
      if (data.plan) lines.push(`Gói: ${data.plan}`);
      if (typeof data.weekly_used_pct === 'number') lines.push(`Hạn mức tuần: ${data.weekly_used_pct}% đã dùng`);
      if (data.weekly_reset) lines.push(`Reset: ${data.weekly_reset}`);
      if (data.extra_left) lines.push(`Token bổ sung: ${data.extra_left}`);
      $('probeResult').textContent = lines.length ? lines.join('\n') : JSON.stringify(data, null, 2);
      renderer.setStatus(typeof data.weekly_used_pct === 'number' ? `Hạn mức Muse: ${data.weekly_used_pct}% đã dùng.` : 'Đã đọc hạn mức Muse.');
      break;
    }
    case 'session_check': {
      wakingVm = false;
      $('wakeVm').disabled = busy;
      const vmState = data.vm_state || (data.supported === false ? 'Không hỗ trợ trên URL này' : 'Không rõ');
      const lines = [
        `Hỗ trợ: ${data.supported ? 'Có' : 'Không'}`,
        `Trạng thái: ${data.status || (data.ok ? 'OK' : 'Lỗi')}`,
        `VM: ${vmState}`,
        ...(data.wake_requested ? ['Đã gửi lệnh đánh thức Cloud VM.'] : []),
      ];
      $('probeResult').textContent = lines.join('\n');
      let msg;
      if (data.wake_requested) msg = 'Đã gửi lệnh đánh thức Cloud VM Muse.';
      else if (data.supported === false) msg = 'URL hiện tại không có /api/session của Muse.';
      else if (data.ok) msg = `Phiên Muse sẵn sàng (VM: ${vmState}).`;
      else msg = `Phiên Muse chưa sẵn sàng (${data.status || 'không xác định'}).`;
      renderer.setStatus(msg);
      break;
    }
    case 'update':
      renderUpdateBanner(data);
      break;
    case 'history':
      savedMessages = [];
      workflowState = data.session?.workflow_state || null;
      renderWorkflowBar(workflowState);
      sessionUsage = { prompt: 0, completion: 0, total: 0, turns: 0, lastMs: 0 };
      renderUsageBadge();
      renderer.resetThinking();
      renderer.removeStreaming();
      $('messages').replaceChildren();
      const historyEvents = data.events || [];
      for (let i = 0; i < historyEvents.length; i++) {
        const entry = historyEvents[i];
        if (entry.role === 'user') {
          savedMessages.push({ kind: 'user', text: entry.data.prompt });
          renderer.addUserMessage(entry.data.prompt, false);
        } else if (entry.role === 'assistant' && entry.data.type === 'tool') {
          const summary = summarizeToolCall(entry.data.tool, entry.data.message, entry.data.args);
          savedMessages.push({ kind: 'step', tool: entry.data.tool, text: summary, status: 'running', detail: clipStoredDetail(entry.data.args) });
          renderer.addStep(summary, 'running', entry.data.args, { tool: entry.data.tool, scroll: false });
        } else if (entry.role === 'assistant' && entry.data.type === 'tools' && Array.isArray(entry.data.calls)) {
          for (const spec of entry.data.calls) {
            const summary = summarizeToolCall(spec.tool, spec.message || entry.data.message, spec.args);
            savedMessages.push({ kind: 'step', tool: spec.tool, text: summary, status: 'running', detail: clipStoredDetail(spec.args) });
            renderer.addStep(summary, 'running', spec.args, { tool: spec.tool, scroll: false });
          }
        } else if (entry.role === 'assistant') {
          savedMessages.push({ kind: 'ai', text: entry.data.message });
          renderer.addAiMessage(entry.data.message, false);
        } else if (entry.role === 'tool') {
          const ok = Boolean(entry.data.ok);
          recordCompletedStep(entry.data.tool, ok, entry.data);
          renderer.completeRunningStep(entry.data.tool, ok, entry.data, { scroll: false });
        } else if (entry.role === 'system' && entry.data?.kind === 'step_limit') {
          const isLatest = i === historyEvents.length - 1;
          const cardData = { steps: entry.data.steps, mode: entry.data.mode, message: entry.data.message, resolved: !isLatest };
          savedMessages.push({ kind: 'step_limit', steps: cardData.steps, mode: cardData.mode, text: cardData.message, resolved: cardData.resolved });
          renderer.addStepLimitCard(cardData, false);
        } else if (entry.role === 'system' && entry.data?.kind === 'workflow_plan') {
          const wf = entry.data.workflow;
          const resolved = Boolean(workflowState && workflowState.phase !== 'awaiting_approval' && workflowState.phase !== 'plan');
          savedMessages.push({ kind: 'workflow_plan', workflow: wf, resolved });
          renderer.addWorkflowPlanCard(wf, false, { resolved });
        }
      }
      renderer.finalizeThinking();
      save();
      if (!data.events?.length) restoreEmptyState();
      else renderer.scrollBottom(true);
      renderer.setStatus('Đã mở lại lịch sử.');
      break;
  }
});

if (saved) {
  if (saved.workspace) workspace = saved.workspace;
  if (saved.prompt) $('prompt').value = saved.prompt;
  if (Array.isArray(saved.attachedPaths)) attachedPaths = saved.attachedPaths.slice(0, 5);
  if (saved.sessionUsage && typeof saved.sessionUsage === 'object') {
    sessionUsage = {
      prompt: Number(saved.sessionUsage.prompt || 0),
      completion: Number(saved.sessionUsage.completion || 0),
      total: Number(saved.sessionUsage.total || 0),
      turns: Number(saved.sessionUsage.turns || 0),
      lastMs: Number(saved.sessionUsage.lastMs || 0),
    };
    renderUsageBadge();
  }
  if (saved.lastQuota && saved.lastQuota.found) {
    lastQuota = saved.lastQuota;
    renderQuotaBadge(lastQuota);
  }
  if (saved.workflowState && typeof saved.workflowState === 'object') {
    workflowState = saved.workflowState;
    renderWorkflowBar(workflowState);
  }
  seenEvents = new Set(saved.seen || []);
  if (Array.isArray(saved.messages)) savedMessages = saved.messages.slice(-80);
  for (const item of savedMessages) {
    if (item.kind === 'user') renderer.addUserMessage(item.text, false);
    else if (item.kind === 'ai') renderer.addAiMessage(item.text, false);
    else if (item.kind === 'step') renderer.addStep(item.text, item.status === 'running' ? '' : (item.status || ''), item.detail, { tool: item.tool, callId: item.callId || null, errorMsg: item.errorMsg, thought: item.thought, scroll: false });
    else if (item.kind === 'error') renderer.addErrorMessage(item.text, item.detail, false, item.prompt || null);
    else if (item.kind === 'step_limit') renderer.addStepLimitCard({ steps: item.steps, mode: item.mode, message: item.text, resolved: item.resolved, note: item.note }, false);
    else if (item.kind === 'workflow_plan') renderer.addWorkflowPlanCard(item.workflow, false, { resolved: item.resolved, note: item.note });
  }
  renderer.finalizeThinking();
  if (savedMessages.length) renderer.scrollBottom(true);
}
composer.setMode(saved?.mode || 'agent', { persist: false });
composer.resizePrompt();
composer.renderChips();
post('ready', { viewRestored: !!saved?.messages?.length });
