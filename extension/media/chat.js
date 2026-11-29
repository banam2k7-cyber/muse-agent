'use strict';
const vscode = acquireVsCodeApi();
const $ = id => document.getElementById(id);

let busy = false;
let openingBrowser = false;
let mode = 'agent';
let browserConfig = { timeout_seconds: 180, stable_seconds: 4 };
let savedMessages = [], seenEvents = new Set(), workspace = '';
let lastPrompt = '';
let attachedPaths = [];
let emptyTemplate = null;
let connectionState = { online: false, text: 'Đang kiểm tra kết nối Muse Browser…' };

const saved = vscode.getState?.();
let saveTimer;
const save = () => {
  clearTimeout(saveTimer);
  vscode.setState?.({
    workspace, mode, messages: savedMessages.slice(-150), prompt: $('prompt').value,
    seen: [...seenEvents].slice(-1000), attachedPaths: attachedPaths.slice(0, 5),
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
const renderMarkdown = (container, raw) => window.MuseMarkdown.renderMarkdown(container, raw, openFileRef, applyCodeSnippet);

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
  retryWithPrompt: () => {
    if (busy || !lastPrompt) return;
    $('prompt').value = lastPrompt;
    composer.resizePrompt();
    composer.start();
  },
});

function setBusy(value) {
  busy = value;
  for (const id of ['new', 'history', 'saveConfig', 'probe', 'attach', 'modeTrigger']) $(id).disabled = value;
  if (value) composer.closeModeMenu();
  $('openBrowser').disabled = value || openingBrowser;
  $('stop').hidden = !value;
  $('send').hidden = value;
  $('send').disabled = value || !$('prompt').value.trim();
  if (!value) {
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

for (const id of ['new', 'history', 'probe', 'resume']) $(id).addEventListener('click', () => post(id));
$('stop').addEventListener('click', () => { renderer.expirePendingApprovals(); post('stop'); });
$('refresh').addEventListener('click', () => { renderer.setStatus('Đang kết nối backend…'); post('refresh'); });
$('openBrowser').addEventListener('click', () => {
  if (busy || openingBrowser) return;
  openingBrowser = true;
  $('openBrowser').disabled = true;
  renderer.setStatus('Đang mở trình duyệt Muse…');
  post('openBrowser');
});
$('settings').addEventListener('click', () => { $('configuration').hidden = !$('configuration').hidden; });
$('closeConfig').addEventListener('click', () => { $('configuration').hidden = true; });
$('saveConfig').addEventListener('click', () => {
  const config = { ...browserConfig };
  for (const name of ['url', 'input_selector', 'send_selector', 'response_selector', 'stop_selector']) config[name] = $(name).value.trim();
  post('saveConfig', { config });
});

function recordCompletedStep(tool, ok, result) {
  const errorMsg = ok ? '' : summarizeToolFailure(tool, result);
  const lastSaved = renderer.findRunningSavedStep(tool);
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

const STATE_LABELS = {
  sending: 'Đang gửi Muse…',
  generating: 'Muse đang trả lời…',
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
    case 'context':
      composer.setEditorContext(data);
      break;
    case 'files':
      composer.setFiles(data.files);
      break;
    case 'attached':
      for (const p of (data.paths || [])) if (!attachedPaths.includes(p) && attachedPaths.length < 5) attachedPaths.push(p);
      save();
      composer.renderChips();
      break;
    case 'recovery':
      $('resume').hidden = !data.available;
      if (data.available) { renderer.setStatus('Có tác vụ đã lưu. Bấm Tiếp tục để nối lại.'); $('stop').hidden = false; }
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
      $('openBrowser').disabled = busy;
      $('connection').textContent = 'Online';
      $('connDot').classList.add('online');
      browserConfig = data.browser;
      for (const name of ['url', 'input_selector', 'send_selector', 'response_selector', 'stop_selector']) $(name).value = data.browser[name] || '';
      connectionState = {
        online: true,
        text: data.browser_open ? 'Đã kết nối · Chromium Muse đang mở' : 'Đã kết nối · Bấm biểu tượng trình duyệt để mở Muse',
      };
      syncEmptyConn();
      renderer.setStatus(data.browser_open ? 'Chromium đã mở · Sẵn sàng chat.' : 'Backend sẵn sàng · Bấm Mở trình duyệt Muse để đăng nhập.');
      break;
    case 'user':
      renderer.addUserMessage(data.message);
      break;
    case 'status':
      openingBrowser = false;
      $('openBrowser').disabled = busy;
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
      savedMessages.push({ kind: 'step', tool: data.tool, text: summary, status: 'running', detail: clipStoredDetail(data.args) });
      save();
      renderer.addStep(summary, 'running', data.args, { tool: data.tool });
      break;
    }
    case 'tool_result': {
      const ok = Boolean(data.result?.ok);
      recordCompletedStep(data.tool, ok, data.result);
      save();
      renderer.completeRunningStep(data.tool, ok, data.result);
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
      const row = $('messages').querySelector(`[data-undo-id="${data.id}"]`);
      if (row) {
        row.classList.add('undone');
        const btn = row.querySelector('button');
        if (btn) { btn.textContent = 'Đã hoàn tác'; btn.disabled = true; }
      }
      renderer.setStatus(`Đã hoàn tác ${data.path}.`);
      break;
    }
    case 'final':
      renderer.addAiMessage(data.message);
      renderer.setStatus('Hoàn tất.');
      break;
    case 'error':
      openingBrowser = false;
      $('openBrowser').disabled = busy;
      renderer.addErrorMessage(data.message, data.detail);
      renderer.setStatus('Có lỗi xảy ra.');
      break;
    case 'busy':
      setBusy(data.value);
      break;
    case 'done':
      renderer.expirePendingApprovals();
      setBusy(false);
      break;
    case 'clear':
      renderer.expirePendingApprovals();
      savedMessages = [];
      seenEvents.clear();
      attachedPaths = [];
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
    case 'history':
      savedMessages = [];
      renderer.resetThinking();
      renderer.removeStreaming();
      $('messages').replaceChildren();
      for (const entry of data.events || []) {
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
        }
      }
      renderer.finalizeThinking();
      save();
      if (!data.events?.length) restoreEmptyState();
      else renderer.scrollBottom();
      renderer.setStatus('Đã mở lại lịch sử.');
      break;
  }
});

if (saved) {
  if (saved.prompt) $('prompt').value = saved.prompt;
  if (Array.isArray(saved.attachedPaths)) attachedPaths = saved.attachedPaths.slice(0, 5);
  seenEvents = new Set(saved.seen || []);
  for (const item of saved.messages || []) {
    if (item.kind === 'user') renderer.addUserMessage(item.text, false);
    else if (item.kind === 'ai') renderer.addAiMessage(item.text, false);
    else if (item.kind === 'step') renderer.addStep(item.text, item.status === 'running' ? '' : (item.status || ''), item.detail, { tool: item.tool, errorMsg: item.errorMsg, thought: item.thought, scroll: false });
    else if (item.kind === 'error') renderer.addErrorMessage(item.text, item.detail, false);
  }
  renderer.finalizeThinking();
  if (saved.messages?.length) renderer.scrollBottom();
}
composer.setMode(saved?.mode || 'agent');
composer.resizePrompt();
composer.renderChips();
post('ready', { viewRestored: !!saved?.messages?.length });
