'use strict';
// Real Muse acceptance in a dedicated temporary workspace; no user project files.
const fs = require('node:fs/promises');
const path = require('node:path');
const { connectAgent } = require('./dev-paths.cjs').loadExtension('client');
const { WorkspaceTools } = require('./dev-paths.cjs').loadExtension('tools');
const { ToolJournal } = require('./dev-paths.cjs').loadExtension('journal');

(async () => {
  const base = 'http://127.0.0.1:8766';
  const token = (await fs.readFile(path.join(process.env.LOCALAPPDATA, 'MuseAgent/auth-token'), 'utf8')).trim();
  const root = path.join(require('./dev-paths.cjs').artifacts, 'test-workspace/acceptance-' + Date.now());
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, 'fixture.js'), 'console.log("ACCEPTANCE_NODE_OK");\n// ACCEPTANCE_MARKER\n');
  let allowedFile;
  const tools = new WorkspaceTools(root, {
    confirmWrite: async change => change.path === allowedFile && change.after === 'console.log("ACCEPTANCE_NODE_OK");\n',
    confirmCommand: async action => action.command === 'node fixture.js',
  });
  const journal = new ToolJournal(path.join(root, '.test-journal'), tools);
  const summary = { workspace: root, version: require('../extension/package.json').version, trials: [], metrics: [] };
  const count = Number(process.env.MUSE_ACCEPTANCE_COUNT || 30);
  const sessions = new Map();
  for (let i = 0; i < count; i++) {
    const category = i < 5 ? 'smoke' : ['read', 'search', 'list', 'command', 'write'][(i-5)%5];
    allowedFile = 'accepted-' + i + '.js';
    const instructions = {
      smoke: 'For this small coding connectivity check, confirm that JavaScript commonly uses the .js file extension. No file/command action is needed. Use a final JSON response and message exactly ACCEPTANCE_SMOKE_OK.',
      read: 'Use LOCAL read_file for fixture.js, then final confirming ACCEPTANCE_MARKER only after actual tool result. No other tools.',
      search: 'Use LOCAL search with query ACCEPTANCE_MARKER and path ., then final reporting the actual match. No other tools.',
      list: 'Use LOCAL list_files path ., then final mentioning fixture.js from actual results. No other tools.',
      command: 'Use LOCAL run_command, command node fixture.js, cwd ., timeout_seconds 15; then final reporting actual exit code and ACCEPTANCE_NODE_OK. No other commands/tools.',
      write: 'Use LOCAL write_file to create ONLY ' + allowedFile + ' with expected_sha256 null and exact content console.log("ACCEPTANCE_NODE_OK"); followed by newline; then final based on actual result. No other tools.',
    };
    let failure, final, session, state, runId;
    const calls = [], timings = [], began = Date.now();
    const connection = connectAgent(base, token, {
      provider: 'browser', workspace: root, session_id: sessions.get(category), max_steps: 4,
      prompt: 'Please help with this coding check in my temporary local VS Code folder. Check number ' + (i+1) + '. Use the JSON response format supplied by my editor. ' + instructions[category],
    }, {
      journal,
      onEvent: event => {
        if (event.type === 'session') session = event.session_id;
        if (event.type === 'attached') runId = event.run_id;
        if (event.type === 'tool_call') calls.push({ id: event.id, tool: event.tool });
        if (event.type === 'tool_result' && !event.result.ok) failure = event.result.error || 'tool failed';
        if (event.type === 'telemetry') timings.push(event);
        if (event.type === 'final') final = event.message;
        if (event.type === 'error') failure = event.message;
        if (event.type === 'done') state = event.state;
      },
      onError: error => { failure = error.message; },
    });
    const watchdog = setTimeout(() => connection.stop(), 300000);
    await connection.done; clearTimeout(watchdog);
    if (session && state === 'completed') sessions.set(category, session);
    const expected = { read: 'read_file', search: 'search', list: 'list_files', command: 'run_command', write: 'write_file' }[category];
    const passed = !failure && !!final && state === 'completed' && (!expected || calls.some(c => c.tool === expected));
    const trial = { index: i+1, category, passed, run_id: runId, elapsed_ms: Date.now()-began, calls, ...(failure ? { failure } : {}) };
    summary.trials.push(trial); summary.metrics.push(...timings);
    await fs.writeFile(path.join(require('./dev-paths.cjs').artifacts, 'transport-acceptance.json'), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(trial));
    // A systemic failure or expired login stops the batch instead of hammering the website.
    if (!passed && (i < 5 || summary.trials.slice(-2).every(t => !t.passed))) break;
  }
  const percentile = (values, p) => values.sort((a,b) => a-b)[Math.max(0, Math.ceil(values.length*p)-1)];
  summary.passed = summary.trials.filter(t => t.passed).length;
  summary.total = summary.trials.length;
  summary.duplicate_tool_ids = summary.trials.reduce((n,t) => n + t.calls.length-new Set(t.calls.map(c=>c.id)).size, 0);
  summary.latency = Object.fromEntries(['submit_ack_ms','model_ms','settle_ms','total_ms'].map(key=>[key,{p50:percentile(summary.metrics.map(m=>m[key]),.5),p95:percentile(summary.metrics.map(m=>m[key]),.95)}]));
  await fs.writeFile(path.join(require('./dev-paths.cjs').artifacts, 'transport-acceptance.json'), JSON.stringify(summary, null, 2));
  console.log('ACCEPTANCE_SUMMARY: ' + JSON.stringify({ passed: summary.passed, total: summary.total, duplicate_tool_ids: summary.duplicate_tool_ids, latency: summary.latency }));
  if (summary.passed !== summary.total || summary.total !== count) process.exitCode = 1;
})().catch(error => { console.error(error.message); process.exitCode = 1; });
