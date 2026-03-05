const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');
const TelegramBot = require('node-telegram-bot-api');

const ROUTE_REGEX = /^\/(codex|claude|gemini)(?:@\w+)?\b/i;
const PLAN_REGEX = /^\/plan(?:@\w+)?\b/i;
const DEFAULT_WORKDIR = '~';
const DEFAULT_EXEC_TIMEOUT_MS = 300000;
const DEFAULT_STATUS_HEARTBEAT_SEC = 4;
const TYPING_INTERVAL_MS = parsePositiveInt(process.env.STATUS_HEARTBEAT_SEC, DEFAULT_STATUS_HEARTBEAT_SEC) * 1000;
const DEFAULT_FIREBASE_BIN = 'firebase';
const DEFAULT_CHAT_STATE_MAX_AGE_DAYS = 30;
const CHAT_STATE_PERSIST_VERSION = 1;
const CHAT_STATE_FLUSH_DEBOUNCE_MS = 500;
const PROJECT_REGISTRY_VERSION = 1;
const SESSION_META_CACHE_TTL_MS = 20000;
const DEFAULT_NO_OUTPUT_RETRY_THRESHOLD_MS = 25000;
const DEFAULT_MAX_NO_OUTPUT_RETRIES = 1;
const DEPLOY_HINT_REGEX = /(preprod|预生产|staging|部署|deploy|hosting:channel:deploy|deploy:frontend:preprod)/i;
const SHOW_KEYBOARD_HINT_ONCE = String(process.env.SHOW_KEYBOARD_HINT_ONCE || '0').trim().toLowerCase() === '1';
const ROUTER_CHOICE_INJECTION_MODE = normalizeChoiceInjectionMode(process.env.ROUTER_CHOICE_INJECTION_MODE || 'on');
const STATUS_PREVIEW_MODE = normalizeStatusPreviewMode(process.env.STATUS_PREVIEW_MODE || 'summary');
const PLAN_ON_LABEL = 'Plan:🟢';
const PLAN_OFF_LABEL = 'Plan:⚪️';
const MODEL_BUTTON_PREFIX = '⚙️';
const REASONING_BUTTON_PREFIX = '🧠';
const REASONING_LEVELS = ['low', 'medium', 'high'];
const CODEX_MODELS = [
  'gpt-5.3-codex',
  'gpt-5.2-codex',
  'gpt-5.1-codex-max',
  'gpt-5.2',
  'gpt-5.1-codex-mini'
];
const DEFAULT_CODEX_MODEL = 'gpt-5.3-codex';
const CALLBACK_MODEL_PREFIX = 'ui_model';
const CALLBACK_REASONING_PREFIX = 'ui_reasoning';
const CALLBACK_RESUME_PREFIX = 'ui_resume';
const CALLBACK_TASK_PREFIX = 'task';
const commandAvailabilityCache = new Map();
const latestAttachmentByChat = new Map();
const chatStateByChat = new Map();
const pendingChoiceByChat = new Map();
const awaitingCustomChoiceByChat = new Map();
const runningTaskByChat = new Map();
const pendingResumeSessionsByChat = new Map();
let persistChatStatePath = '';
let persistChatStateTimer = null;
let persistChatStateInFlight = Promise.resolve();
let sessionMetaCache = { atMs: 0, index: new Map() };

function parsePositiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    return fallback;
  }
  return Math.floor(n);
}

function normalizeChoiceInjectionMode(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'on' || v === 'off' || v === 'auto') {
    return v;
  }
  return 'off';
}

function normalizeStatusPreviewMode(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'raw' || v === 'summary') {
    return v;
  }
  return 'summary';
}

function normalizeProjectKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function resolveProjectsRegistryPath(workdir) {
  const fromEnv = String(process.env.CHAT_PROJECTS_REGISTRY_PATH || '').trim();
  if (fromEnv) {
    return path.resolve(expandHomePath(fromEnv));
  }
  return path.resolve(expandHomePath(workdir), 'state', 'projects_registry.json');
}

function buildDefaultProjects(workdir) {
  const defaults = [];
  const pushProject = (name, absPath) => {
    const p = path.resolve(absPath);
    const key = normalizeProjectKey(name || path.basename(p));
    if (!key) return;
    if (defaults.some((item) => item.key === key || item.absPath === p)) {
      return;
    }
    defaults.push({ key, name: name || path.basename(p), absPath: p, enabled: true });
  };
  pushProject(path.basename(workdir), workdir);
  pushProject(path.basename(__dirname), __dirname);
  return defaults;
}

function normalizeProjectItem(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const absPath = typeof raw.absPath === 'string' ? path.resolve(raw.absPath.trim()) : '';
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : path.basename(absPath);
  const key = normalizeProjectKey(raw.key || name);
  if (!key || !absPath) {
    return null;
  }
  return {
    key,
    name,
    absPath,
    enabled: raw.enabled !== false
  };
}

async function loadProjectsRegistry(filePath, workdir) {
  const defaults = buildDefaultProjects(workdir);
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed && parsed.projects) ? parsed.projects : [];
    const out = [];
    for (const item of items) {
      const normalized = normalizeProjectItem(item);
      if (!normalized) continue;
      if (out.some((x) => x.key === normalized.key || x.absPath === normalized.absPath)) continue;
      out.push(normalized);
    }
    for (const d of defaults) {
      if (!out.some((x) => x.key === d.key || x.absPath === d.absPath)) {
        out.push(d);
      }
    }
    return out;
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      console.error(`[router] failed to load projects registry: ${err.message}`);
    }
    return defaults;
  }
}

async function saveProjectsRegistry(filePath, projects) {
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.tmp`;
  await fsp.mkdir(dir, { recursive: true });
  const payload = {
    version: PROJECT_REGISTRY_VERSION,
    updatedAt: new Date().toISOString(),
    projects
  };
  await fsp.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await fsp.rename(tmpPath, filePath);
}

function findProjectByKeyOrPath(projects, raw) {
  const token = String(raw || '').trim();
  if (!token) return null;
  const normalizedKey = normalizeProjectKey(token);
  const byKey = projects.find((p) => p.key === normalizedKey || normalizeProjectKey(p.name) === normalizedKey);
  if (byKey) return byKey;
  if (path.isAbsolute(token)) {
    const p = path.resolve(token);
    return projects.find((proj) => proj.absPath === p) || null;
  }
  return null;
}

function resolveChatProject(chatState, projects, defaultWorkdir) {
  const enabled = projects.filter((p) => p.enabled !== false);
  if (enabled.length === 0) {
    return {
      key: normalizeProjectKey(path.basename(defaultWorkdir)) || 'default',
      name: path.basename(defaultWorkdir),
      absPath: path.resolve(defaultWorkdir),
      enabled: true
    };
  }
  const currentKey = normalizeProjectKey(chatState.currentProjectKey || '');
  const exact = enabled.find((p) => p.key === currentKey);
  if (exact) {
    return exact;
  }
  const byPath = enabled.find((p) => p.absPath === path.resolve(defaultWorkdir));
  return byPath || enabled[0];
}

async function listFilesRecursively(dir, out = []) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await listFilesRecursively(full, out);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
  return out;
}

async function parseSessionMetaFromFile(filePath) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const firstLines = raw.split(/\r?\n/).slice(0, 8);
    for (const line of firstLines) {
      if (!line.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed && parsed.type === 'session_meta' && parsed.payload && parsed.payload.id) {
        const sessionId = String(parsed.payload.id || '').trim();
        const cwd = String(parsed.payload.cwd || '').trim();
        const tsRaw = String(parsed.payload.timestamp || parsed.timestamp || '').trim();
        const ts = tsRaw ? Date.parse(tsRaw) : 0;
        if (sessionId && cwd) {
          return { sessionId, cwd: path.resolve(cwd), ts: Number.isFinite(ts) ? ts : 0 };
        }
      }
    }
  } catch {
    // Ignore malformed session files.
  }
  return null;
}

async function loadSessionMetaIndex() {
  const now = Date.now();
  if (now - sessionMetaCache.atMs < SESSION_META_CACHE_TTL_MS && sessionMetaCache.index.size > 0) {
    return sessionMetaCache.index;
  }
  const sessionsRoot = path.resolve(resolveCodexHome(), 'sessions');
  const files = await listFilesRecursively(sessionsRoot, []);
  const index = new Map();
  for (const filePath of files) {
    const meta = await parseSessionMetaFromFile(filePath);
    if (!meta) continue;
    const prev = index.get(meta.sessionId);
    if (!prev || (meta.ts || 0) > (prev.ts || 0)) {
      index.set(meta.sessionId, meta);
    }
  }
  sessionMetaCache = { atMs: now, index };
  return index;
}

function createDefaultChatState() {
  const choiceInjectionEnabled = ROUTER_CHOICE_INJECTION_MODE === 'on';
  return {
    model: DEFAULT_CODEX_MODEL,
    reasoningEffort: 'medium',
    resume: null,
    planArmedForNext: false,
    planPinned: false,
    keyboardShown: false,
    choiceInjectionEnabled,
    currentProjectKey: ''
  };
}

function normalizeResumeState(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  if (raw.last === true) {
    return { last: true };
  }
  if (typeof raw.sessionId === 'string' && raw.sessionId.trim()) {
    return { sessionId: raw.sessionId.trim() };
  }
  return null;
}

function normalizeChatState(raw) {
  const base = createDefaultChatState();
  if (!raw || typeof raw !== 'object') {
    return base;
  }

  if (typeof raw.model === 'string' && CODEX_MODELS.includes(raw.model.trim())) {
    base.model = raw.model.trim();
  }
  if (typeof raw.reasoningEffort === 'string' && REASONING_LEVELS.includes(raw.reasoningEffort.trim())) {
    base.reasoningEffort = raw.reasoningEffort.trim();
  }
  base.resume = normalizeResumeState(raw.resume);
  base.planPinned = Boolean(raw.planPinned);
  base.planArmedForNext = Boolean(raw.planArmedForNext);
  base.keyboardShown = Boolean(raw.keyboardShown);
  if (typeof raw.choiceInjectionEnabled === 'boolean') {
    base.choiceInjectionEnabled = raw.choiceInjectionEnabled;
  }
  if (typeof raw.currentProjectKey === 'string' && raw.currentProjectKey.trim()) {
    base.currentProjectKey = normalizeProjectKey(raw.currentProjectKey);
  }
  return base;
}

function resolveChatStatePersistPath(workdir) {
  const fromEnv = String(process.env.CHAT_STATE_PERSIST_PATH || '').trim();
  if (fromEnv) {
    return path.resolve(expandHomePath(fromEnv));
  }
  return path.resolve(expandHomePath(workdir), 'state', 'chat_state.json');
}

function expandHomePath(value) {
  const raw = String(value || '').trim();
  if (!raw) {
    return raw;
  }
  if (raw === '~') {
    return os.homedir();
  }
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

function parseUpdatedAtMs(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return 0;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

async function loadPersistedChatState(filePath, maxAgeDays) {
  if (!filePath) {
    return;
  }
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const records = parsed && typeof parsed === 'object' && parsed.chatStates && typeof parsed.chatStates === 'object'
      ? parsed.chatStates
      : {};
    const now = Date.now();
    const maxAgeMs = Math.max(1, maxAgeDays) * 24 * 60 * 60 * 1000;
    let restored = 0;
    for (const [chatIdKey, payload] of Object.entries(records)) {
      const chatId = Number(chatIdKey);
      if (!Number.isFinite(chatId)) {
        continue;
      }
      if (!payload || typeof payload !== 'object') {
        continue;
      }
      const updatedAtMs = parseUpdatedAtMs(payload.updatedAt);
      if (!updatedAtMs || now - updatedAtMs > maxAgeMs) {
        continue;
      }
      chatStateByChat.set(chatId, normalizeChatState(payload));
      restored += 1;
    }
    if (restored > 0) {
      console.log(`[router] restored ${restored} persisted chat state(s) from ${filePath}`);
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return;
    }
    console.error(`[router] failed to load persisted chat state: ${err.message}`);
  }
}

function buildPersistedChatStateSnapshot() {
  const chatStates = {};
  const nowIso = new Date().toISOString();
  for (const [chatId, state] of chatStateByChat.entries()) {
    const normalized = normalizeChatState(state);
    chatStates[String(chatId)] = {
      model: normalized.model,
      reasoningEffort: normalized.reasoningEffort,
      resume: normalized.resume,
      planPinned: normalized.planPinned,
      choiceInjectionEnabled: normalized.choiceInjectionEnabled,
      currentProjectKey: normalized.currentProjectKey,
      updatedAt: nowIso
    };
  }
  return {
    version: CHAT_STATE_PERSIST_VERSION,
    updatedAt: nowIso,
    chatStates
  };
}

async function flushPersistedChatState(filePath) {
  if (!filePath) {
    return;
  }
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.tmp`;
  await fsp.mkdir(dir, { recursive: true });
  const snapshot = buildPersistedChatStateSnapshot();
  await fsp.writeFile(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  await fsp.rename(tmpPath, filePath);
}

function schedulePersistedChatState(filePath) {
  if (!filePath) {
    return;
  }
  if (persistChatStateTimer) {
    clearTimeout(persistChatStateTimer);
  }
  persistChatStateTimer = setTimeout(() => {
    persistChatStateTimer = null;
    persistChatStateInFlight = persistChatStateInFlight
      .then(() => flushPersistedChatState(filePath))
      .catch((err) => {
        console.error(`[router] failed to persist chat state: ${err.message}`);
      });
  }, CHAT_STATE_FLUSH_DEBOUNCE_MS);
}

function markChatStateDirty(chatId) {
  if (!Number.isFinite(chatId)) {
    return;
  }
  const existing = chatStateByChat.get(chatId);
  if (!existing) {
    return;
  }
  chatStateByChat.set(chatId, normalizeChatState(existing));
  schedulePersistedChatState(persistChatStatePath);
}

function nowStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return [
    d.getFullYear(),
    pad(d.getMonth() + 1),
    pad(d.getDate())
  ].join('') + '_' + [pad(d.getHours()), pad(d.getMinutes()), pad(d.getSeconds())].join('');
}

function stripAnsi(input) {
  return input.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1B[@-_]/g, '');
}

function removeTransportNoise(input) {
  const lines = input.split(/\r?\n/);
  const filtered = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return true;
    }
    if (/^Reconnecting\.\.\.\s+\d+\/\d+\s+\(stream disconnected before completion: failed to send websocket request: Connection closed normally\)$/.test(trimmed)) {
      return false;
    }
    if (/^warning:\s+Falling back from WebSockets to HTTPS transport\./i.test(trimmed)) {
      return false;
    }
    return true;
  });
  return filtered.join('\n');
}

function extractCodexFinalAnswer(input) {
  const normalized = input.replace(/\r\n/g, '\n');
  const matches = [...normalized.matchAll(/(?:^|\n)codex\s*\n/g)];
  if (matches.length === 0) {
    return '';
  }
  const last = matches[matches.length - 1];
  let answer = normalized.slice(last.index + last[0].length).trim();
  // Codex CLI sometimes appends usage stats and may repeat the same final text.
  // Keep only the content before the usage footer.
  const usageFooterMatch = answer.match(/\n+tokens used\s*\n[0-9,]+\s*\n/i);
  if (usageFooterMatch && typeof usageFooterMatch.index === 'number') {
    answer = answer.slice(0, usageFooterMatch.index).trim();
  }
  return answer;
}

function stripChoiceProtocolTemplate(text) {
  if (!text) {
    return '';
  }
  let out = String(text);
  const fullTemplate = /When you need user selection, append this block at the end exactly once and stop:\s*<router-choice>\s*question:\s*<short question>\s*-\s*<option 1>\s*-\s*<option 2>\s*-\s*<option 3 optional>\s*<\/router-choice>\s*Keep options short and mutually exclusive\.?/ig;
  out = out.replace(fullTemplate, '').trim();
  out = out.replace(/^When you need user selection, append this block at the end exactly once and stop:\s*$/gim, '').trim();
  out = out.replace(/^Keep options short and mutually exclusive\.?\s*$/gim, '').trim();
  return out;
}

function stripUsageFooter(answer) {
  let out = String(answer || '').trim();
  const usageFooterMatch = out.match(/\n+tokens used\s*\n[0-9,]+\s*\n/i);
  if (usageFooterMatch && typeof usageFooterMatch.index === 'number') {
    out = out.slice(0, usageFooterMatch.index).trim();
  }
  return out;
}

function summarizeUnifiedDiffs(text) {
  const raw = String(text || '');
  if (!raw.trim()) {
    return '';
  }

  const diffMarker = raw.match(/(^|\n)diff --git /m);
  const fileUpdateMarker = raw.match(/(^|\n)file update:\s*$/im);
  if (!diffMarker && !fileUpdateMarker) {
    return raw.trim();
  }

  const cutCandidates = [];
  if (diffMarker && typeof diffMarker.index === 'number') {
    cutCandidates.push(diffMarker.index + diffMarker[1].length);
  }
  if (fileUpdateMarker && typeof fileUpdateMarker.index === 'number') {
    cutCandidates.push(fileUpdateMarker.index + fileUpdateMarker[1].length);
  }
  const cutAt = cutCandidates.length > 0 ? Math.min(...cutCandidates) : -1;
  const head = cutAt >= 0 ? raw.slice(0, cutAt).trim() : raw.trim();

  const statsByFile = new Map();
  let currentFile = '';
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const diffStart = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (diffStart) {
      currentFile = (diffStart[2] || diffStart[1] || '').trim();
      if (currentFile && !statsByFile.has(currentFile)) {
        statsByFile.set(currentFile, { add: 0, del: 0 });
      }
      continue;
    }
    if (!currentFile) {
      continue;
    }
    if (line.startsWith('+++') || line.startsWith('---')) {
      continue;
    }
    if (line.startsWith('+')) {
      const item = statsByFile.get(currentFile);
      if (item) item.add += 1;
      continue;
    }
    if (line.startsWith('-')) {
      const item = statsByFile.get(currentFile);
      if (item) item.del += 1;
    }
  }

  const summaryLines = ['变更摘要：'];
  if (statsByFile.size === 0) {
    summaryLines.push('- 检测到代码补丁，已省略详细 diff。');
  } else {
    summaryLines.push(`- 修改文件数：${statsByFile.size}`);
    for (const [file, stat] of statsByFile.entries()) {
      summaryLines.push(`- ${file} (+${stat.add}/-${stat.del})`);
    }
  }

  if (!head) {
    return summaryLines.join('\n').trim();
  }
  return `${head}\n\n${summaryLines.join('\n')}`.trim();
}

function extractAssistantFallback(input) {
  const normalized = String(input || '').replace(/\r\n/g, '\n');
  const markers = [...normalized.matchAll(/(?:^|\n)(?:thinking|codex)\s*\n/g)];
  if (markers.length === 0) {
    return '';
  }
  const last = markers[markers.length - 1];
  const after = normalized.slice(last.index + last[0].length).trim();
  return stripUsageFooter(after);
}

function buildPreview(provider, rawOutput) {
  const cleaned = removeTransportNoise(stripAnsi(rawOutput)).trim();
  if (!cleaned) {
    return '(no output)';
  }

  if (provider === 'codex') {
    const finalAnswer = extractCodexFinalAnswer(cleaned);
    if (finalAnswer) {
      const sanitized = stripChoiceProtocolTemplate(stripUsageFooter(finalAnswer)).trim();
      return sanitized || '(no output)';
    }
    const fallback = extractAssistantFallback(cleaned);
    const sanitizedFallback = stripChoiceProtocolTemplate(fallback).trim();
    return sanitizedFallback || '(no output)';
  }

  return cleaned.split(/\r?\n/).slice(0, 40).join('\n') || '(no output)';
}

function detectProgressPhase(rawOutput, elapsedSec, silentSec) {
  const tail = String(rawOutput || '').slice(-4000);
  if (silentSec >= 45) {
    return 'waiting for model output';
  }
  if (elapsedSec >= 20 && silentSec >= 20 && /OpenAI Codex v|mcp startup|Reconnecting/i.test(tail)) {
    return 'waiting for model output';
  }
  if (!tail.trim()) {
    return 'waiting for first output';
  }
  if (/error:|deploy failed|任务未正常完成|failed to/i.test(tail)) {
    return 'encountered issues';
  }
  if (/exec\b|succeeded in|exited \d+ in|preview deploy|smoke/i.test(tail)) {
    return 'executing commands';
  }
  if (/thinking/i.test(tail)) {
    return 'reasoning';
  }
  if (/OpenAI Codex v|mcp startup|Reconnecting/i.test(tail)) {
    return 'starting';
  }
  if (/codex\s*\n/i.test(tail)) {
    return 'preparing response';
  }
  return 'processing';
}

function buildPhaseNarrative(phase, elapsedSec, silentSec) {
  if (phase === 'waiting for first output') {
    return '已提交请求，正在等待模型开始响应。';
  }
  if (phase === 'waiting for model output') {
    if (silentSec >= 180) {
      return '已等待较久，可能处于远端排队或网络重连；仍在持续等待模型返回。';
    }
    if (silentSec >= 120) {
      return '模型长时间未返回新内容，当前仍在等待；可继续等待或发送 /stop。';
    }
    if (silentSec >= 60) {
      return '模型仍在思考中，尚未输出新文本。';
    }
    return '模型正在思考中，暂未产出新的可展示文本。';
  }
  if (phase === 'starting') {
    return '正在启动会话并初始化上下文。';
  }
  if (phase === 'reasoning') {
    return '正在分析你的请求并规划解决步骤。';
  }
  if (phase === 'executing commands') {
    return '正在执行命令与检查结果。';
  }
  if (phase === 'preparing response') {
    return '正在整理最终答复内容。';
  }
  if (phase === 'encountered issues') {
    return '执行过程中遇到问题，正在重试或收敛错误信息。';
  }
  if (elapsedSec >= 90 && silentSec >= 60) {
    return '任务仍在进行，当前没有新的终端输出。';
  }
  return '任务进行中。';
}

function summarizeRecentProgress(rawOutput, phase, silentSec) {
  const text = String(rawOutput || '');
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-160);
  const notes = [];

  const pushNote = (note) => {
    if (!note) return;
    if (!notes.includes(note)) {
      notes.push(note);
    }
  };

  for (const line of lines) {
    if (/mcp startup:/i.test(line)) pushNote('已完成环境初始化。');
    if (/Reconnecting|Falling back from WebSockets/i.test(line)) pushNote('连接出现波动，已自动重连/降级传输。');
    if (/thinking/i.test(line)) pushNote('正在分析问题并规划步骤。');
    if (/\bexec\b/i.test(line)) pushNote('已进入命令执行阶段并收集结果。');
    if (/succeeded in|exited \d+ in/i.test(line)) pushNote('阶段性执行已完成，正在继续推进。');
    if (/timed out after/i.test(line)) pushNote('任务已触发超时终止。');
  }

  if (notes.length === 0) {
    if (phase === 'waiting for model output' && silentSec >= 60) {
      return '当前主要在等待模型返回。';
    }
    return '暂无新的阶段性进展。';
  }
  return notes.slice(-2).join(' ');
}

function buildExecutionHeader(model, reasoning) {
  const modelText = String(model || '').trim() || 'unknown';
  const reasoningText = String(reasoning || '').trim() || 'n/a';
  return `配置：模型 ${modelText} | 推理 ${reasoningText}`;
}

function buildSummaryLiveStatus(provider, startedAtMs, rawOutput, lastOutputAtMs, executionHeader = '') {
  const elapsedSec = Math.floor((Date.now() - startedAtMs) / 1000);
  const silentSec = Math.floor((Date.now() - (lastOutputAtMs || startedAtMs)) / 1000);
  const phase = detectProgressPhase(rawOutput, elapsedSec, silentSec);
  const narrative = buildPhaseNarrative(phase, elapsedSec, silentSec);
  const progress = summarizeRecentProgress(rawOutput, phase, silentSec);
  const lines = [
    `任务进行中（${elapsedSec}s）`,
    '',
    `阶段：${phase}`,
    `说明：${narrative}`,
    `进展：${progress}`,
    `最近输出：${silentSec}s 前`
  ];
  if (executionHeader) {
    lines.unshift('', executionHeader);
  }
  return lines.join('\n');
}

function buildLiveStatus(provider, startedAtMs, rawOutput, mode, lastOutputAtMs, executionHeader = '') {
  if (mode === 'raw') {
    const elapsedSec = Math.floor((Date.now() - startedAtMs) / 1000);
    const preview = buildPreview(provider, rawOutput).slice(0, 1400);
    const lines = [
      `任务进行中（${elapsedSec}s）`,
      '',
      '最新可展示文本：',
      preview || '（暂无可展示文本）'
    ];
    if (executionHeader) {
      lines.unshift('', executionHeader);
    }
    return lines.join('\n');
  }
  return buildSummaryLiveStatus(provider, startedAtMs, rawOutput, lastOutputAtMs, executionHeader);
}

async function safeEditMessage(bot, chatId, messageId, text, extra = {}) {
  try {
    const payload = {
      chat_id: chatId,
      message_id: messageId
    };
    if (extra.reply_markup) {
      payload.reply_markup = extra.reply_markup;
    }
    await Promise.race([
      bot.editMessageText(text, payload),
      new Promise((_, reject) => setTimeout(() => reject(new Error('edit timeout')), 1800))
    ]);
    return { ok: true, notModified: false, message: '' };
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    if (/message is not modified/i.test(message)) {
      return { ok: true, notModified: true, message };
    }
    return { ok: false, notModified: false, message };
  }
}

function parseRouteAndPrompt(raw, defaultProvider) {
  const text = (raw || '').trim();
  if (!text) {
    return { provider: defaultProvider, prompt: '' };
  }

  const match = text.match(ROUTE_REGEX);
  if (!match || match.index !== 0) {
    return { provider: defaultProvider, prompt: text };
  }

  const provider = match[1].toLowerCase();
  const prompt = text.slice(match[0].length).trim();
  return { provider, prompt };
}

function parseControlCommand(raw) {
  const text = (raw || '').trim();
  if (!text.startsWith('/')) {
    return null;
  }

  const match = text.match(/^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/);
  if (!match) {
    return null;
  }

  let command = match[1].toLowerCase();
  if (command === 'reusme') {
    command = 'resume';
  }
  const rest = (match[2] || '').trim();
  if (!['plan', 'default', 'new', 'model', 'resume', 'stop', 'choice', 'project'].includes(command)) {
    return null;
  }
  return { command, rest };
}

function parseResumeInput(rest) {
  const text = (rest || '').trim();
  if (!text) {
    return { resumeState: { last: true }, prompt: '' };
  }

  const [firstToken, ...others] = text.split(/\s+/);
  const resumeState = (firstToken === '--last' || firstToken.toLowerCase() === 'last')
    ? { last: true }
    : { sessionId: firstToken };
  return { resumeState, prompt: others.join(' ').trim() };
}

function resolveCodexHome() {
  const fromEnv = String(process.env.CODEX_HOME || '').trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  return path.resolve(process.env.HOME || '', '.codex');
}

function formatShortTime(tsSeconds) {
  if (!Number.isFinite(tsSeconds) || tsSeconds <= 0) {
    return '--:--';
  }
  try {
    const d = new Date(tsSeconds * 1000);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${mi}`;
  } catch {
    return '--:--';
  }
}

function cleanResumeLabelText(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) {
    return '(empty)';
  }
  return text.length > 44 ? `${text.slice(0, 44)}...` : text;
}

async function loadRecentResumeCandidates(limit = 8, cwdFilter = '') {
  const codexHome = resolveCodexHome();
  const historyPath = path.resolve(codexHome, 'history.jsonl');
  try {
    const sessionMetaIndex = await loadSessionMetaIndex();
    const normalizedCwdFilter = cwdFilter ? path.resolve(cwdFilter) : '';
    const raw = await fsp.readFile(historyPath, 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const latestBySession = new Map();
    for (const line of lines) {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const sessionId = String(parsed && parsed.session_id ? parsed.session_id : '').trim();
      const text = String(parsed && parsed.text ? parsed.text : '').trim();
      const ts = Number(parsed && parsed.ts ? parsed.ts : 0);
      if (!sessionId || !text || !Number.isFinite(ts) || ts <= 0) {
        continue;
      }
      if (normalizedCwdFilter) {
        const meta = sessionMetaIndex.get(sessionId);
        if (!meta || path.resolve(meta.cwd) !== normalizedCwdFilter) {
          continue;
        }
      }
      const prev = latestBySession.get(sessionId);
      if (!prev || ts > prev.ts) {
        latestBySession.set(sessionId, { sessionId, ts, text });
      }
    }
    return [...latestBySession.values()]
      .sort((a, b) => b.ts - a.ts)
      .slice(0, Math.max(1, limit));
  } catch {
    return [];
  }
}

function getChatState(chatId) {
  if (!chatStateByChat.has(chatId)) {
    chatStateByChat.set(chatId, createDefaultChatState());
  }
  return chatStateByChat.get(chatId);
}

function getPlanToggleLabel(chatState) {
  return chatState.planPinned ? PLAN_ON_LABEL : PLAN_OFF_LABEL;
}

function getModelButtonLabel(chatState) {
  const current = (chatState.model || DEFAULT_CODEX_MODEL).trim();
  const shortMap = {
    'gpt-5.3-codex': '5.3-codex',
    'gpt-5.2-codex': '5.2-codex',
    'gpt-5.1-codex-max': '5.1-max',
    'gpt-5.2': '5.2',
    'gpt-5.1-codex-mini': '5.1-mini'
  };
  const short = shortMap[current] || (current.length > 10 ? `${current.slice(0, 10)}..` : current);
  return `${MODEL_BUTTON_PREFIX}${short}`;
}

function getReasoningButtonLabel(chatState) {
  const level = chatState.reasoningEffort || 'medium';
  const labelMap = { low: 'Low', medium: 'Medium', high: 'High' };
  const label = labelMap[level] || 'Medium';
  return `${REASONING_BUTTON_PREFIX}${label}`;
}

function buildPersistentKeyboard(chatState) {
  return {
    keyboard: [[
      { text: getPlanToggleLabel(chatState) },
      { text: getModelButtonLabel(chatState) },
      { text: getReasoningButtonLabel(chatState) }
    ]],
    resize_keyboard: true,
    is_persistent: true
  };
}

async function sendMessageWithKeyboard(bot, chatId, chatState, text, options = {}) {
  const merged = { ...options };
  if (!merged.reply_markup) {
    merged.reply_markup = buildPersistentKeyboard(chatState);
  }
  return bot.sendMessage(chatId, text, merged);
}

function isPlanToggleButtonText(text) {
  const trimmed = (text || '').trim();
  return trimmed === PLAN_ON_LABEL
    || trimmed === PLAN_OFF_LABEL
    || trimmed === '🧭Plan:ON'
    || trimmed === '🧭Plan:OFF'
    || trimmed === '🧭ON'
    || trimmed === '🧭OFF'
    || trimmed === '📝ON'
    || trimmed === '📝OFF'
    || trimmed === '🧭'
    || trimmed === '📝'
    || trimmed === 'Plan:⚪️';
}

function isModelButtonText(text) {
  const trimmed = (text || '').trim();
  return trimmed.startsWith(MODEL_BUTTON_PREFIX) || trimmed.startsWith('🧠Model');
}

function isReasoningButtonText(text) {
  const trimmed = (text || '').trim();
  return trimmed.startsWith(REASONING_BUTTON_PREFIX) || trimmed.startsWith('⚙️Eff');
}

async function sendModelSelector(bot, chatId) {
  const chatState = getChatState(chatId);
  const rows = CODEX_MODELS.map((model) => [{
    text: `${chatState.model === model ? '✅ ' : ''}${model}`,
    callback_data: `${CALLBACK_MODEL_PREFIX}|preset|${model}`
  }]);
  await bot.sendMessage(chatId, '请选择模型：', {
    reply_markup: {
      inline_keyboard: rows
    }
  });
}

async function sendReasoningSelector(bot, chatId, chatState) {
  const rows = REASONING_LEVELS.map((level) => [{
    text: `${chatState.reasoningEffort === level ? '✅ ' : ''}${level}`,
    callback_data: `${CALLBACK_REASONING_PREFIX}|${level}`
  }]);
  await bot.sendMessage(chatId, '请选择 reasoning effort：', {
    reply_markup: {
      inline_keyboard: rows
    }
  });
}

async function sendResumeSelector(bot, chatId, options) {
  const rows = options.map((item) => {
    const label = `${formatShortTime(item.ts)} ${cleanResumeLabelText(item.text)}`;
    return [{
      text: label.slice(0, 60),
      callback_data: `${CALLBACK_RESUME_PREFIX}|${item.sessionId}`
    }];
  });
  await bot.sendMessage(chatId, '请选择要恢复的会话：', {
    reply_markup: {
      inline_keyboard: rows
    }
  });
}

function formatProjectListText(projects, currentKey) {
  const enabled = projects.filter((p) => p.enabled !== false);
  if (enabled.length === 0) {
    return '当前没有可用项目。';
  }
  const lines = ['可用项目：'];
  enabled.forEach((p, idx) => {
    const mark = p.key === currentKey ? '✅' : '•';
    lines.push(`${mark} ${idx + 1}. ${p.name} (${p.key})`);
    lines.push(`   ${p.absPath}`);
  });
  return lines.join('\n');
}

function buildTelegramCommands() {
  return [
    { command: 'plan', description: '下一条启用 Plan 模式（仅规划）' },
    { command: 'new', description: '新会话并清空当前 resume' },
    { command: 'resume', description: '恢复会话（支持列表或 sessionId）' },
    { command: 'model', description: '查看或设置当前模型' },
    { command: 'project', description: '查看/切换项目（影响 workdir）' }
  ];
}

async function registerTelegramCommands(bot, allowedUserId) {
  const commands = buildTelegramCommands();
  const scopedTargets = [
    null,
    { scope: { type: 'all_private_chats' } },
    { scope: { type: 'all_group_chats' } },
    { scope: { type: 'all_chat_administrators' } }
  ];
  if (Number.isFinite(allowedUserId)) {
    scopedTargets.push({ scope: { type: 'chat', chat_id: allowedUserId } });
    scopedTargets.push({ scope: { type: 'chat_member', chat_id: allowedUserId, user_id: allowedUserId } });
  }

  for (const target of scopedTargets) {
    try {
      if (target) {
        await bot.deleteMyCommands(target);
      } else {
        await bot.deleteMyCommands();
      }
    } catch (_) {
      // Ignore missing scope or unsupported scope errors.
    }
  }

  for (const target of scopedTargets) {
    try {
      if (target) {
        await bot.setMyCommands(commands, target);
      } else {
        await bot.setMyCommands(commands);
      }
    } catch (err) {
      const scopeLabel = target && target.scope ? target.scope.type : 'default';
      console.error(`[router] failed to set ${scopeLabel} commands: ${err.message}`);
    }
  }
}

function buildStopInlineKeyboard(taskId) {
  return {
    inline_keyboard: [[{
      text: '🟥 停止任务',
      callback_data: `${CALLBACK_TASK_PREFIX}|stop|${taskId}`
    }]]
  };
}

function stopRunningTask(chatId, reason = 'stopped by user') {
  const running = runningTaskByChat.get(chatId);
  if (!running) {
    return false;
  }
  try {
    if (typeof running.stop === 'function') {
      running.stop(reason);
      return true;
    }
    if (running.child) {
      running.child.kill('SIGTERM');
      setTimeout(() => {
        try {
          running.child.kill('SIGKILL');
        } catch (_) {
          // ignore
        }
      }, 3000);
      return true;
    }
  } catch (_) {
    return false;
  }
  return false;
}

function parseCommandAndPrompt(raw, defaultProvider) {
  let text = (raw || '').trim();
  let mode = 'default';
  let provider = defaultProvider;

  while (text) {
    const planMatch = text.match(PLAN_REGEX);
    if (planMatch && planMatch.index === 0) {
      mode = 'plan';
      text = text.slice(planMatch[0].length).trim();
      continue;
    }

    const routeMatch = text.match(ROUTE_REGEX);
    if (routeMatch && routeMatch.index === 0) {
      provider = routeMatch[1].toLowerCase();
      text = text.slice(routeMatch[0].length).trim();
      continue;
    }

    break;
  }

  return { mode, provider, prompt: text };
}

function shouldInjectChoiceProtocol(chatState, prompt) {
  if (ROUTER_CHOICE_INJECTION_MODE === 'on') {
    return true;
  }
  if (chatState && typeof chatState.choiceInjectionEnabled === 'boolean') {
    return chatState.choiceInjectionEnabled;
  }
  if (ROUTER_CHOICE_INJECTION_MODE === 'auto') {
    return /^\s*\/choice\b/i.test(String(prompt || ''));
  }
  return false;
}

function buildPromptByMode(mode, prompt, injectChoiceProtocol = false) {
  const choiceProtocol = [
    'When you need user selection, append this block at the end exactly once and stop:',
    '<router-choice>',
    'question: <short question>',
    '- <option 1>',
    '- <option 2>',
    '- <option 3 optional>',
    '</router-choice>',
    'Keep options short and mutually exclusive.'
  ].join('\n');

  const choicePrefix = injectChoiceProtocol ? `${choiceProtocol}\n\n` : '';
  if (mode !== 'plan') {
    return `${choicePrefix}${prompt}`;
  }

  const planPrefix = [
    'You are in Plan mode.',
    'Do not edit files or run commands.',
    'Provide a concise step-by-step plan first and wait for user confirmation before implementation.',
    ''
  ].join('\n');
  return `${planPrefix}\n${choicePrefix}${prompt}`;
}

function parseRouterChoiceBlock(text) {
  const match = text.match(/<router-choice>\s*([\s\S]*?)\s*<\/router-choice>/i);
  if (!match) {
    return { cleanedText: text.trim(), choice: null };
  }

  const fullBlock = match[0];
  const inner = match[1] || '';
  const lines = inner.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  let question = '请选择一个选项：';
  const options = [];
  for (const line of lines) {
    if (/^question\s*:/i.test(line)) {
      question = line.replace(/^question\s*:/i, '').trim() || question;
      continue;
    }
    const option = line.replace(/^[-*\d.)\s]+/, '').trim();
    if (option) {
      options.push(option);
    }
  }

  const deduped = [...new Set(options)].slice(0, 3);
  const cleanedText = text.replace(fullBlock, '').trim();
  if (deduped.length === 0) {
    return { cleanedText: cleanedText || text.trim(), choice: null };
  }

  return {
    cleanedText: cleanedText || question,
    choice: {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      question,
      options: deduped
    }
  };
}

async function sendChoiceKeyboard(bot, chatId, choice) {
  const rows = choice.options.map((label, idx) => [{
    text: label.slice(0, 60),
    callback_data: `choice|${choice.id}|${idx}`
  }]);
  rows.push([{
    text: '✍️ 自定义输入',
    callback_data: `choice|${choice.id}|custom`
  }]);

  await bot.sendMessage(chatId, `请选择：${choice.question}`, {
    reply_markup: {
      inline_keyboard: rows
    }
  });
}

function ensureDirs(workdir) {
  const inboxDir = path.resolve(workdir, 'inbox');
  const runsDir = path.resolve(workdir, 'runs');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  return { inboxDir, runsDir };
}

function checkCommandAvailable(cmd) {
  if (commandAvailabilityCache.has(cmd)) {
    return Promise.resolve(commandAvailabilityCache.get(cmd));
  }

  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-lc', `command -v ${cmd}`], {
      stdio: 'ignore'
    });

    child.on('close', (code) => {
      const ok = code === 0;
      commandAvailabilityCache.set(cmd, ok);
      resolve(ok);
    });

    child.on('error', () => {
      commandAvailabilityCache.set(cmd, false);
      resolve(false);
    });
  });
}

function getFirebaseCommand() {
  const cmd = String(process.env.FIREBASE_BIN || DEFAULT_FIREBASE_BIN).trim();
  return cmd || DEFAULT_FIREBASE_BIN;
}

function isTruthyEnv(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

function isDeployPrompt(text) {
  return DEPLOY_HINT_REGEX.test(String(text || ''));
}

function checkCommandRunnable(cmd, args = ['--version']) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      stdio: 'ignore',
      env: process.env
    });

    child.on('close', (code) => {
      resolve({ ok: code === 0, code: code ?? 1, error: null });
    });

    child.on('error', (error) => {
      resolve({ ok: false, code: 1, error });
    });
  });
}

async function resolveProviderExecutable(provider) {
  if (provider === 'codex') {
    if (await checkCommandAvailable('codex')) {
      return { cmd: 'codex', args: ['exec', '--color', 'never', '--progress-cursor'] };
    }
    return {
      error: 'Codex CLI not found. Install `codex` and ensure it is in PATH.'
    };
  }

  if (provider === 'claude') {
    if (await checkCommandAvailable('claude')) {
      return { cmd: 'claude', args: ['--print'] };
    }
    if (await checkCommandAvailable('claude-code')) {
      return { cmd: 'claude-code', args: ['--print'] };
    }
    return {
      error: 'Claude CLI not found. Install `claude` or `claude-code` and ensure it is in PATH.'
    };
  }

  if (provider === 'gemini') {
    if (await checkCommandAvailable('gemini')) {
      return { cmd: 'gemini', args: [] };
    }
    if (await checkCommandAvailable('gemini-cli')) {
      return { cmd: 'gemini-cli', args: [] };
    }
    return {
      error: 'Gemini CLI not found. Install `gemini` or `gemini-cli` and ensure it is in PATH.'
    };
  }

  return { error: `Unknown provider: ${provider}` };
}

function downloadToFile(url, outputPath) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(outputPath);

    const request = https.get(url, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        out.close();
        fs.unlink(outputPath, () => {
          downloadToFile(res.headers.location, outputPath).then(resolve).catch(reject);
        });
        return;
      }

      if (res.statusCode !== 200) {
        out.close();
        fs.unlink(outputPath, () => reject(new Error(`Download failed: HTTP ${res.statusCode}`)));
        return;
      }

      res.pipe(out);
      out.on('finish', () => {
        out.close();
        resolve(outputPath);
      });
    });

    request.on('error', (err) => {
      out.close();
      fs.unlink(outputPath, () => reject(err));
    });

    out.on('error', (err) => {
      request.destroy(err);
      fs.unlink(outputPath, () => reject(err));
    });
  });
}

async function downloadHighestResPhoto(bot, token, photos, inboxDir) {
  const sorted = [...photos].sort((a, b) => (a.file_size || 0) - (b.file_size || 0));
  const highest = sorted[sorted.length - 1];
  const file = await bot.getFile(highest.file_id);

  const filePath = file.file_path || '';
  const ext = path.extname(filePath) || '.jpg';
  const filename = `${Date.now()}${ext}`;
  const absPath = path.resolve(inboxDir, filename);
  const url = `https://api.telegram.org/file/bot${token}/${filePath}`;

  await downloadToFile(url, absPath);
  return absPath;
}

async function runProvider({
  provider,
  prompt,
  chatId,
  bot,
  workdir,
  runsDir,
  _retryAttempt = 0,
  _resolvedPrompt = ''
}) {
  if (runningTaskByChat.has(chatId)) {
    const chatStateBusy = getChatState(chatId);
    await sendMessageWithKeyboard(
      bot,
      chatId,
      chatStateBusy,
      '当前已有任务在运行，请点击“🟥 停止任务”或发送 /stop。'
    );
    return;
  }
  const chatState = getChatState(chatId);

  if (provider === 'codex' && isDeployPrompt(prompt)) {
    const enableRealDeploy = isTruthyEnv(process.env.ENABLE_REAL_DEPLOY_FROM_BOT || '1');
    const deployMode = String(process.env.BOT_DEPLOY_MODE || 'execute').trim().toLowerCase();
    const firebaseCmd = getFirebaseCommand();

    if (!enableRealDeploy || deployMode === 'suggest') {
      const suggestText = [
        '检测到你在请求部署，但当前 bot 配置为“仅建议，不执行”。',
        `BOT_DEPLOY_MODE=${deployMode || 'suggest'}, ENABLE_REAL_DEPLOY_FROM_BOT=${enableRealDeploy ? '1' : '0'}`,
        '',
        '请在终端执行：',
        `cd ${workdir}`,
        `FIREBASE_BIN="${firebaseCmd}" npm run deploy:frontend:preprod:smoke`
      ].join('\n');
      await sendMessageWithKeyboard(bot, chatId, chatState, suggestText);
      return;
    }

    const firebaseHealth = await checkCommandRunnable(firebaseCmd, ['--version']);
    if (!firebaseHealth.ok) {
      const reason = firebaseHealth.error ? firebaseHealth.error.message : `exit code ${firebaseHealth.code}`;
      const diagnostic = [
        '部署前检查失败：当前 bot 环境不可用 firebase CLI。',
        `firebase cmd: ${firebaseCmd}`,
        `原因: ${reason}`,
        `PATH: ${process.env.PATH || ''}`,
        '',
        '修复后可重试，或先在终端执行：',
        `cd ${workdir}`,
        `FIREBASE_BIN="${firebaseCmd}" npm run deploy:frontend:preprod:smoke`
      ].join('\n');
      await sendMessageWithKeyboard(bot, chatId, chatState, diagnostic);
      return;
    }
  }

  const resolved = await resolveProviderExecutable(provider);
  if (resolved.error) {
    await sendMessageWithKeyboard(bot, chatId, chatState, resolved.error);
    return;
  }

  let finalPrompt = _resolvedPrompt || prompt;
  let usedAttachment = false;
  if (!_resolvedPrompt) {
    const latestAttachment = latestAttachmentByChat.get(chatId);
    if (latestAttachment) {
      finalPrompt = `${prompt}\n\nAttached file(s):\n- ${latestAttachment}`;
      usedAttachment = true;
    }
  }

  const argv = [...(resolved.args || [])];
  let executionModel = provider;
  let executionReasoning = 'n/a';
  if (provider === 'codex') {
    const effectiveModel = CODEX_MODELS.includes(chatState.model)
      ? chatState.model
      : DEFAULT_CODEX_MODEL;
    chatState.model = effectiveModel;
    const reasoningEffort = REASONING_LEVELS.includes(chatState.reasoningEffort)
      ? chatState.reasoningEffort
      : 'medium';
    executionModel = effectiveModel;
    executionReasoning = reasoningEffort;
    if (chatState.resume) {
      argv.push('resume');
      argv.push('--model', effectiveModel);
      argv.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
      if (chatState.resume.last) {
        argv.push('--last');
      } else if (chatState.resume.sessionId) {
        argv.push(chatState.resume.sessionId);
      }
    } else {
      argv.push('--model', effectiveModel);
      argv.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
    }
  }
  argv.push(finalPrompt);
  const taskId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const stopReplyMarkup = buildStopInlineKeyboard(taskId);
  const startedAtMs = Date.now();
  let lastOutputAtMs = startedAtMs;
  let statusMessageId = null;
  let lastStatusText = '';
  let lastStatusFallbackAtMs = 0;
  const noOutputRetryThresholdMs = parsePositiveInt(
    process.env.NO_OUTPUT_RETRY_THRESHOLD_MS,
    DEFAULT_NO_OUTPUT_RETRY_THRESHOLD_MS
  );
  const maxNoOutputRetries = parsePositiveInt(
    process.env.MAX_NO_OUTPUT_RETRIES,
    DEFAULT_MAX_NO_OUTPUT_RETRIES
  );
  const isRetryAttempt = _retryAttempt > 0;
  const executionHeader = buildExecutionHeader(executionModel, executionReasoning);

  try {
    const queuedText = isRetryAttempt
      ? `检测到长时间无输出，正在自动重试（${_retryAttempt}/${maxNoOutputRetries}）...`
      : '任务已开始，正在初始化...';
    const firstReply = `${executionHeader}\n\n${queuedText}`;
    const statusMessage = await bot.sendMessage(chatId, firstReply, {
      reply_markup: stopReplyMarkup
    });
    if (statusMessage && Number.isFinite(statusMessage.message_id)) {
      statusMessageId = statusMessage.message_id;
      lastStatusText = firstReply;
    }
  } catch (_) {
    // Ignore failures; final result will still be sent.
  }

  const child = spawn(resolved.cmd, argv, {
    cwd: workdir,
    env: process.env
  });
  if (usedAttachment && Number.isFinite(child.pid)) {
    latestAttachmentByChat.delete(chatId);
  }

  let combinedRaw = '';
  let timedOut = false;
  let stoppedByUser = false;
  let stopReason = '';
  let noOutputRetryTriggered = false;
  let progressBusy = false;
  let timeoutHandle = null;
  let noOutputWatchdog = null;
  let finalized = false;
  const typingTimer = setInterval(async () => {
    if (progressBusy) {
      return;
    }
    progressBusy = true;
    try {
      if (statusMessageId !== null) {
        const nextStatusText = buildLiveStatus(
          provider,
          startedAtMs,
          combinedRaw,
          STATUS_PREVIEW_MODE,
          lastOutputAtMs,
          executionHeader
        );
        if (nextStatusText !== lastStatusText) {
          const edited = await safeEditMessage(bot, chatId, statusMessageId, nextStatusText, {
            reply_markup: stopReplyMarkup
          });
          if (edited.ok) {
            lastStatusText = nextStatusText;
          } else if (Date.now() - lastStatusFallbackAtMs > 30000) {
            lastStatusFallbackAtMs = Date.now();
            try {
              const replacement = await bot.sendMessage(chatId, nextStatusText, {
                reply_markup: stopReplyMarkup
              });
              if (replacement && Number.isFinite(replacement.message_id)) {
                statusMessageId = replacement.message_id;
                lastStatusText = nextStatusText;
              }
            } catch (_) {
              // Ignore fallback send failures and retry on next heartbeat.
            }
          }
        }
      }
      // Best-effort typing indicator; do not block status refresh on this call.
      Promise.race([
        bot.sendChatAction(chatId, 'typing'),
        new Promise((resolve) => setTimeout(resolve, 1200))
      ]).catch(() => {
        // Ignore typing failures/timeouts.
      });
    } finally {
      progressBusy = false;
    }
  }, TYPING_INTERVAL_MS);

  const execTimeoutMs = Number(process.env.EXEC_TIMEOUT_MS) || DEFAULT_EXEC_TIMEOUT_MS;
  timeoutHandle = setTimeout(() => {
    timedOut = true;
    combinedRaw += `\n[router] timed out after ${execTimeoutMs}ms; terminating process.\n`;
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 5000);
  }, execTimeoutMs);
  noOutputWatchdog = setInterval(async () => {
    if (timedOut || stoppedByUser || noOutputRetryTriggered) {
      return;
    }
    if (_retryAttempt >= maxNoOutputRetries) {
      return;
    }
    if (Date.now() - lastOutputAtMs < noOutputRetryThresholdMs) {
      return;
    }
    noOutputRetryTriggered = true;
    combinedRaw += `\n[router] no output for ${noOutputRetryThresholdMs}ms; triggering auto retry ${_retryAttempt + 1}/${maxNoOutputRetries}.\n`;
    if (statusMessageId !== null) {
      const retryNotice = `检测到长时间无输出，准备自动重试（${_retryAttempt + 1}/${maxNoOutputRetries}）...`;
      const retryText = `${executionHeader}\n\n${retryNotice}`;
      const edited = await safeEditMessage(bot, chatId, statusMessageId, retryText, {
        reply_markup: stopReplyMarkup
      });
      if (edited.ok) {
        lastStatusText = retryText;
      }
    }
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 3000);
  }, 1000);
  runningTaskByChat.set(chatId, {
    taskId,
    child,
    stop: (reason = 'stopped by user') => {
      stoppedByUser = true;
      stopReason = reason;
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      if (noOutputWatchdog) {
        clearInterval(noOutputWatchdog);
      }
      clearInterval(typingTimer);
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 3000);
    }
  });

  child.stdout.on('data', (chunk) => {
    combinedRaw += chunk.toString();
    lastOutputAtMs = Date.now();
  });

  child.stderr.on('data', (chunk) => {
    combinedRaw += chunk.toString();
    lastOutputAtMs = Date.now();
  });

  child.on('error', async (err) => {
    if (finalized) {
      return;
    }
    finalized = true;
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
    if (noOutputWatchdog) {
      clearInterval(noOutputWatchdog);
    }
    clearInterval(typingTimer);
    runningTaskByChat.delete(chatId);
    const message = `Failed to start ${resolved.cmd}: ${err.message}`;
    const edited = statusMessageId !== null
      ? await safeEditMessage(bot, chatId, statusMessageId, message)
      : { ok: false };
    if (!edited.ok) {
      await sendMessageWithKeyboard(bot, chatId, chatState, message);
    }
  });

  child.on('close', async (code) => {
    if (finalized) {
      return;
    }
    finalized = true;
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
    if (noOutputWatchdog) {
      clearInterval(noOutputWatchdog);
    }
    clearInterval(typingTimer);
    runningTaskByChat.delete(chatId);
    if (noOutputRetryTriggered && !stoppedByUser && _retryAttempt < maxNoOutputRetries) {
      await runProvider({
        provider,
        prompt,
        chatId,
        bot,
        workdir,
        runsDir,
        _retryAttempt: _retryAttempt + 1,
        _resolvedPrompt: finalPrompt
      });
      return;
    }
    try {
      const ts = nowStamp();
      const outputPath = path.resolve(runsDir, `${ts}_${provider}.md`);
      await fsp.writeFile(outputPath, combinedRaw, 'utf8');

      const previewText = buildPreview(provider, combinedRaw);
      const parsedChoice = provider === 'codex'
        ? parseRouterChoiceBlock(previewText)
        : { cleanedText: previewText, choice: null };
      const finalPreview = parsedChoice.cleanedText || '(no output)';
      const compactPreview = summarizeUnifiedDiffs(finalPreview);
      const exitCodeText = timedOut
        ? `timed out after ${execTimeoutMs}ms`
        : `${code === null ? 'null' : code}`;
      const safeBodyRaw = compactPreview.replace(/```/g, "'''").trim().slice(0, 3900) || '(no output)';
      const safeBody = (timedOut && safeBodyRaw === '(no output)')
        ? '任务超时，模型尚未产出可展示内容。'
        : safeBodyRaw;
      const isSuccess = !timedOut && code === 0;
      const finalReply = isSuccess
        ? safeBody
        : [
          `任务未正常完成（exit: ${stoppedByUser ? stopReason : exitCodeText}）`,
          `output file: ${outputPath}`,
          '',
          safeBody
        ].join('\n').slice(0, 3900);
      const edited = statusMessageId !== null
        ? await safeEditMessage(bot, chatId, statusMessageId, finalReply)
        : { ok: false };
      if (!edited.ok) {
        await sendMessageWithKeyboard(bot, chatId, chatState, finalReply);
      }
      if (parsedChoice.choice) {
        pendingChoiceByChat.set(chatId, {
          ...parsedChoice.choice,
          provider
        });
        awaitingCustomChoiceByChat.delete(chatId);
        await sendChoiceKeyboard(bot, chatId, parsedChoice.choice);
      }
    } catch (err) {
      await sendMessageWithKeyboard(
        bot,
        chatId,
        chatState,
        `error: failed to finalize output: ${err.message}`
      );
    }
  });
}

function buildConfigFromEnv() {
  const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
  const TELEGRAM_ALLOWED_USER_ID = Number(process.env.TELEGRAM_ALLOWED_USER_ID);
  const WORKDIR = path.resolve(expandHomePath(process.env.WORKDIR || DEFAULT_WORKDIR));
  const DEFAULT_PROVIDER = (process.env.DEFAULT_PROVIDER || 'codex').toLowerCase();
  const CHAT_STATE_MAX_AGE_DAYS = parsePositiveInt(
    process.env.CHAT_STATE_MAX_AGE_DAYS,
    DEFAULT_CHAT_STATE_MAX_AGE_DAYS
  );
  const CHAT_STATE_PERSIST_PATH = resolveChatStatePersistPath(WORKDIR);
  const CHAT_PROJECTS_REGISTRY_PATH = resolveProjectsRegistryPath(WORKDIR);

  if (!TELEGRAM_BOT_TOKEN) {
    throw new Error('Missing required env var: TELEGRAM_BOT_TOKEN');
  }
  if (!Number.isFinite(TELEGRAM_ALLOWED_USER_ID)) {
    throw new Error('Missing or invalid required env var: TELEGRAM_ALLOWED_USER_ID');
  }
  if (!['codex', 'claude', 'gemini'].includes(DEFAULT_PROVIDER)) {
    throw new Error('DEFAULT_PROVIDER must be one of: codex, claude, gemini');
  }

  return {
    TELEGRAM_BOT_TOKEN,
    TELEGRAM_ALLOWED_USER_ID,
    WORKDIR,
    DEFAULT_PROVIDER,
    CHAT_STATE_MAX_AGE_DAYS,
    CHAT_STATE_PERSIST_PATH,
    CHAT_PROJECTS_REGISTRY_PATH
  };
}

async function startBot() {
  const config = buildConfigFromEnv();
  persistChatStatePath = config.CHAT_STATE_PERSIST_PATH;
  await loadPersistedChatState(config.CHAT_STATE_PERSIST_PATH, config.CHAT_STATE_MAX_AGE_DAYS);
  let projectsRegistry = await loadProjectsRegistry(config.CHAT_PROJECTS_REGISTRY_PATH, config.WORKDIR);
  try {
    await saveProjectsRegistry(config.CHAT_PROJECTS_REGISTRY_PATH, projectsRegistry);
  } catch (err) {
    console.error(`[router] failed to persist projects registry: ${err.message}`);
  }

  const getProjectContext = (chatState) => {
    const project = resolveChatProject(chatState, projectsRegistry, config.WORKDIR);
    if (chatState.currentProjectKey !== project.key) {
      chatState.currentProjectKey = project.key;
    }
    const dirs = ensureDirs(project.absPath);
    return {
      project,
      workdir: project.absPath,
      inboxDir: dirs.inboxDir,
      runsDir: dirs.runsDir
    };
  };

  const persistProjectsRegistry = async () => {
    await saveProjectsRegistry(config.CHAT_PROJECTS_REGISTRY_PATH, projectsRegistry);
  };

  const bot = new TelegramBot(config.TELEGRAM_BOT_TOKEN, { polling: true });
  await registerTelegramCommands(bot, config.TELEGRAM_ALLOWED_USER_ID);

  bot.on('callback_query', async (query) => {
    try {
      const userId = query.from && query.from.id;
      if (userId !== config.TELEGRAM_ALLOWED_USER_ID) {
        return;
      }

      const data = query.data || '';
      const chatId = query.message && query.message.chat && query.message.chat.id;
      if (!chatId) {
        return;
      }
      const chatState = getChatState(chatId);

      if (data.startsWith(`${CALLBACK_TASK_PREFIX}|`)) {
        const parts = data.split('|');
        const action = parts[1] || '';
        const taskId = parts[2] || '';
        if (action !== 'stop') {
          await bot.answerCallbackQuery(query.id, { text: '无效操作。' });
          return;
        }
        const running = runningTaskByChat.get(chatId);
        if (!running || running.taskId !== taskId) {
          await bot.answerCallbackQuery(query.id, { text: '当前无可停止任务。' });
          return;
        }
        running.stop('stopped by /stop button');
        await bot.answerCallbackQuery(query.id, { text: '已发送停止信号。' });
        await sendMessageWithKeyboard(bot, chatId, chatState, '已请求停止当前任务。');
        return;
      }

      if (data.startsWith(`${CALLBACK_MODEL_PREFIX}|`)) {
        const parts = data.split('|');
        const action = parts[1] || '';
        const value = parts[2] || '';
        if (action === 'preset' && CODEX_MODELS.includes(value)) {
          chatState.model = value;
          markChatStateDirty(chatId);
          await bot.answerCallbackQuery(query.id, { text: `模型已切换为 ${value}` });
          await sendMessageWithKeyboard(bot, chatId, chatState, `模型已设置为：${chatState.model}`);
          return;
        }
        await bot.answerCallbackQuery(query.id, { text: '无效模型操作。' });
        return;
      }

      if (data.startsWith(`${CALLBACK_REASONING_PREFIX}|`)) {
        const parts = data.split('|');
        const level = parts[1] || '';
        if (!REASONING_LEVELS.includes(level)) {
          await bot.answerCallbackQuery(query.id, { text: '无效 reasoning 档位。' });
          return;
        }
        chatState.reasoningEffort = level;
        markChatStateDirty(chatId);
        await bot.answerCallbackQuery(query.id, { text: `Reasoning 已切换为 ${level}` });
        await sendMessageWithKeyboard(bot, chatId, chatState, `Reasoning effort 已设置为：${level}`);
        return;
      }

      if (data.startsWith(`${CALLBACK_RESUME_PREFIX}|`)) {
        const parts = data.split('|');
        const sessionId = (parts[1] || '').trim();
        if (!sessionId) {
          await bot.answerCallbackQuery(query.id, { text: '无效 resume 选项。' });
          return;
        }
        const allowed = pendingResumeSessionsByChat.get(chatId);
        if (allowed && !allowed.has(sessionId)) {
          await bot.answerCallbackQuery(query.id, { text: '该会话不属于当前项目，请先切换项目。' });
          return;
        }
        pendingResumeSessionsByChat.delete(chatId);
        chatState.resume = { sessionId };
        markChatStateDirty(chatId);
        await bot.answerCallbackQuery(query.id, { text: '已设置 resume。' });
        await sendMessageWithKeyboard(
          bot,
          chatId,
          chatState,
          `已设置 resume：${chatState.resume.sessionId}。现在发送你的提示词即可继续该会话。`
        );
        return;
      }

      if (!data.startsWith('choice|')) {
        return;
      }

      const parts = data.split('|');
      const choiceId = parts[1] || '';
      const selected = parts[2] || '';
      const pending = pendingChoiceByChat.get(chatId);
      if (!pending || pending.id !== choiceId) {
        await bot.answerCallbackQuery(query.id, { text: '这个选项已过期，请重新发起。' });
        return;
      }

      if (selected === 'custom') {
        awaitingCustomChoiceByChat.set(chatId, { choiceId });
        await bot.answerCallbackQuery(query.id, { text: '请发送你的自定义输入。' });
        await bot.sendMessage(chatId, '请直接回复你的自定义选项内容。');
        return;
      }

      const idx = Number(selected);
      if (!Number.isInteger(idx) || idx < 0 || idx >= pending.options.length) {
        await bot.answerCallbackQuery(query.id, { text: '无效选项。' });
        return;
      }

      const chosenText = pending.options[idx];
      pendingChoiceByChat.delete(chatId);
      awaitingCustomChoiceByChat.delete(chatId);
      await bot.answerCallbackQuery(query.id, { text: `已选择：${chosenText.slice(0, 24)}` });
      const context = getProjectContext(chatState);
      await runProvider({
        provider: pending.provider || config.DEFAULT_PROVIDER,
        prompt: `User selected option: ${chosenText}\nPlease continue based on this selection.`,
        chatId,
        bot,
        workdir: context.workdir,
        runsDir: context.runsDir
      });
    } catch (err) {
      const chatId = query.message && query.message.chat && query.message.chat.id;
      if (chatId) {
        const chatState = getChatState(chatId);
        await sendMessageWithKeyboard(bot, chatId, chatState, `error: ${err.message}`);
      }
    }
  });

  bot.on('message', async (msg) => {
    try {
      const userId = msg.from && msg.from.id;
      if (userId !== config.TELEGRAM_ALLOWED_USER_ID) {
        return;
      }

      const chatId = msg.chat.id;
      const chatState = getChatState(chatId);
      let incomingText = msg.text || '';

      if (!chatState.keyboardShown) {
        chatState.keyboardShown = true;
        if (SHOW_KEYBOARD_HINT_ONCE) {
          await sendMessageWithKeyboard(
            bot,
            chatId,
            chatState,
            '快捷开关已就绪：可在输入框上方切换 Plan / 模型 / Reasoning。'
          );
        }
      }

      if (isPlanToggleButtonText(incomingText)) {
        chatState.planPinned = !chatState.planPinned;
        chatState.planArmedForNext = false;
        markChatStateDirty(chatId);
        const toggleText = chatState.planPinned
          ? 'Plan 常驻开关：已开启。后续消息默认按 Plan 模式处理。'
          : 'Plan 常驻开关：已关闭。后续消息回到默认模式。';
        await sendMessageWithKeyboard(bot, chatId, chatState, toggleText);
        return;
      }

      if (isModelButtonText(incomingText)) {
        await sendModelSelector(bot, chatId);
        return;
      }

      if (isReasoningButtonText(incomingText)) {
        await sendReasoningSelector(bot, chatId, chatState);
        return;
      }

      const awaitingCustom = awaitingCustomChoiceByChat.get(chatId);
      if (awaitingCustom && incomingText) {
        const pending = pendingChoiceByChat.get(chatId);
        if (pending && pending.id === awaitingCustom.choiceId) {
          pendingChoiceByChat.delete(chatId);
          awaitingCustomChoiceByChat.delete(chatId);
          const context = getProjectContext(chatState);
          await runProvider({
            provider: pending.provider || config.DEFAULT_PROVIDER,
            prompt: `User custom selection: ${incomingText}\nPlease continue based on this selection.`,
            chatId,
            bot,
            workdir: context.workdir,
            runsDir: context.runsDir
          });
          return;
        }
        awaitingCustomChoiceByChat.delete(chatId);
      }

      const control = parseControlCommand(incomingText);
      if (control) {
        if (control.command === 'plan') {
          if (!control.rest) {
            chatState.planArmedForNext = true;
            await sendMessageWithKeyboard(
              bot,
              chatId,
              chatState,
              '已开启一次性 Plan 模式，请发送下一条提示词。'
            );
            return;
          }
          incomingText = control.rest;
        } else if (control.command === 'default') {
          chatState.planArmedForNext = false;
          chatState.planPinned = false;
          markChatStateDirty(chatId);
          if (!control.rest) {
            await sendMessageWithKeyboard(
              bot,
              chatId,
              chatState,
              '已关闭 Plan 常驻开关。默认模式已恢复；需要计划时可用 /plan 或点开关。'
            );
            return;
          }
          incomingText = control.rest;
        } else if (control.command === 'new') {
          chatState.resume = null;
          chatState.planArmedForNext = false;
          chatState.planPinned = false;
          pendingChoiceByChat.delete(chatId);
          awaitingCustomChoiceByChat.delete(chatId);
          pendingResumeSessionsByChat.delete(chatId);
          latestAttachmentByChat.delete(chatId);
          markChatStateDirty(chatId);
          if (!control.rest) {
            await sendMessageWithKeyboard(
              bot,
              chatId,
              chatState,
              '已新建会话：默认模式，resume 已清空。'
            );
            return;
          }
          incomingText = control.rest;
        } else if (control.command === 'stop') {
          const stopped = stopRunningTask(chatId, 'stopped by /stop command');
          await sendMessageWithKeyboard(
            bot,
            chatId,
            chatState,
            stopped ? '已请求停止当前任务。' : '当前没有正在运行的任务。'
          );
          return;
        } else if (control.command === 'model') {
          if (!control.rest) {
            await sendMessageWithKeyboard(bot, chatId, chatState, `当前模型：${chatState.model}`);
            return;
          }
          if (!CODEX_MODELS.includes(control.rest)) {
            await sendMessageWithKeyboard(
              bot,
              chatId,
              chatState,
              `模型不在支持列表。可选：${CODEX_MODELS.join(' / ')}`
            );
            return;
          }
          chatState.model = control.rest;
          markChatStateDirty(chatId);
          await sendMessageWithKeyboard(bot, chatId, chatState, `模型已设置为：${chatState.model}`);
          return;
        } else if (control.command === 'resume') {
          const context = getProjectContext(chatState);
          if (!control.rest) {
            const candidates = await loadRecentResumeCandidates(8, context.workdir);
            if (candidates.length === 0) {
              await sendMessageWithKeyboard(
                bot,
                chatId,
                chatState,
                `当前项目（${context.project.name}）暂无可恢复会话。可先切换项目：/project list`
              );
              return;
            }
            pendingResumeSessionsByChat.set(chatId, new Set(candidates.map((c) => c.sessionId)));
            await sendResumeSelector(bot, chatId, candidates);
            return;
          }
          const parsedResume = parseResumeInput(control.rest);
          if (parsedResume.resumeState.last) {
            const candidates = await loadRecentResumeCandidates(1, context.workdir);
            if (candidates.length === 0) {
              await sendMessageWithKeyboard(
                bot,
                chatId,
                chatState,
                `当前项目（${context.project.name}）暂无可恢复会话，无法使用 --last。`
              );
              return;
            }
            chatState.resume = { sessionId: candidates[0].sessionId };
          } else {
            const idx = await loadSessionMetaIndex();
            const sessionId = parsedResume.resumeState.sessionId;
            const meta = idx.get(sessionId);
            if (meta && path.resolve(meta.cwd) !== path.resolve(context.workdir)) {
              await sendMessageWithKeyboard(
                bot,
                chatId,
                chatState,
                '该 session 不属于当前项目。请先 /project use 切换项目，或直接 /resume 选择本项目会话。'
              );
              return;
            }
            chatState.resume = { sessionId };
          }
          markChatStateDirty(chatId);
          if (!parsedResume.prompt) {
            await sendMessageWithKeyboard(
              bot,
              chatId,
              chatState,
              `已设置 resume：${chatState.resume.sessionId}。请继续发送提示词。`
            );
            return;
          }
          incomingText = parsedResume.prompt;
        } else if (control.command === 'project') {
          const rest = control.rest.trim();
          const [sub, ...others] = rest ? rest.split(/\s+/) : [];
          const action = (sub || 'show').toLowerCase();

          if (action === 'show' || action === 'current') {
            const context = getProjectContext(chatState);
            markChatStateDirty(chatId);
            await sendMessageWithKeyboard(
              bot,
              chatId,
              chatState,
              `当前项目：${context.project.name} (${context.project.key})\n${context.workdir}`
            );
            return;
          }

          if (action === 'list') {
            const current = getProjectContext(chatState).project.key;
            await sendMessageWithKeyboard(bot, chatId, chatState, formatProjectListText(projectsRegistry, current));
            return;
          }

          if (action === 'use') {
            const targetRaw = others.join(' ').trim();
            if (!targetRaw) {
              await sendMessageWithKeyboard(bot, chatId, chatState, '用法：/project use <name|index|abs_path>');
              return;
            }
            let target = null;
            if (/^\d+$/.test(targetRaw)) {
              const idx = Number(targetRaw) - 1;
              const enabled = projectsRegistry.filter((p) => p.enabled !== false);
              if (idx >= 0 && idx < enabled.length) {
                target = enabled[idx];
              }
            }
            if (!target) {
              target = findProjectByKeyOrPath(projectsRegistry, targetRaw);
            }
            if (!target && path.isAbsolute(targetRaw)) {
              const absPath = path.resolve(targetRaw);
              try {
                const st = await fsp.stat(absPath);
                if (!st.isDirectory()) throw new Error('not a directory');
                const name = path.basename(absPath);
                const keyBase = normalizeProjectKey(name) || 'project';
                let key = keyBase;
                let n = 2;
                while (projectsRegistry.some((p) => p.key === key)) {
                  key = `${keyBase}-${n}`;
                  n += 1;
                }
                target = { key, name, absPath, enabled: true };
                projectsRegistry.push(target);
                await persistProjectsRegistry();
              } catch {
                // Keep target as null.
              }
            }
            if (!target) {
              await sendMessageWithKeyboard(bot, chatId, chatState, '未找到该项目。先用 /project list 查看。');
              return;
            }
            try {
              const st = await fsp.stat(target.absPath);
              if (!st.isDirectory()) throw new Error('not a directory');
            } catch {
              await sendMessageWithKeyboard(bot, chatId, chatState, `项目路径无效：${target.absPath}`);
              return;
            }
            chatState.currentProjectKey = target.key;
            chatState.resume = null;
            pendingResumeSessionsByChat.delete(chatId);
            latestAttachmentByChat.delete(chatId);
            markChatStateDirty(chatId);
            await sendMessageWithKeyboard(
              bot,
              chatId,
              chatState,
              `已切换项目：${target.name} (${target.key})\n${target.absPath}\n已清空当前 resume。`
            );
            return;
          }

          if (action === 'add') {
            if (others.length < 2) {
              await sendMessageWithKeyboard(bot, chatId, chatState, '用法：/project add <name> <abs_path>');
              return;
            }
            const absPathRaw = others[others.length - 1];
            const nameRaw = others.slice(0, -1).join(' ').trim();
            if (!path.isAbsolute(absPathRaw)) {
              await sendMessageWithKeyboard(bot, chatId, chatState, '请使用绝对路径添加项目。');
              return;
            }
            const absPath = path.resolve(absPathRaw);
            try {
              const st = await fsp.stat(absPath);
              if (!st.isDirectory()) throw new Error('not a directory');
            } catch {
              await sendMessageWithKeyboard(bot, chatId, chatState, `项目路径无效：${absPath}`);
              return;
            }
            const name = nameRaw || path.basename(absPath);
            const key = normalizeProjectKey(name);
            if (!key) {
              await sendMessageWithKeyboard(bot, chatId, chatState, '项目名无效。');
              return;
            }
            if (projectsRegistry.some((p) => p.key === key || p.absPath === absPath)) {
              await sendMessageWithKeyboard(bot, chatId, chatState, '项目已存在（同名或同路径）。');
              return;
            }
            projectsRegistry.push({ key, name, absPath, enabled: true });
            await persistProjectsRegistry();
            await sendMessageWithKeyboard(bot, chatId, chatState, `已添加项目：${name} (${key})\n${absPath}`);
            return;
          }

          if (action === 'remove') {
            const targetRaw = others.join(' ').trim();
            if (!targetRaw) {
              await sendMessageWithKeyboard(bot, chatId, chatState, '用法：/project remove <name|key>');
              return;
            }
            const target = findProjectByKeyOrPath(projectsRegistry, targetRaw);
            if (!target) {
              await sendMessageWithKeyboard(bot, chatId, chatState, '未找到该项目。');
              return;
            }
            if (chatState.currentProjectKey === target.key) {
              await sendMessageWithKeyboard(bot, chatId, chatState, '不能删除当前正在使用的项目，请先 /project use 切换。');
              return;
            }
            projectsRegistry = projectsRegistry.filter((p) => p.key !== target.key);
            await persistProjectsRegistry();
            await sendMessageWithKeyboard(bot, chatId, chatState, `已移除项目：${target.name} (${target.key})`);
            return;
          }

          await sendMessageWithKeyboard(
            bot,
            chatId,
            chatState,
            '用法：/project | /project list | /project use <name|index|abs_path> | /project add <name> <abs_path> | /project remove <name|key>'
          );
          return;
        } else if (control.command === 'choice') {
          if (!control.rest) {
            const current = chatState.choiceInjectionEnabled ? 'on' : 'off';
            await sendMessageWithKeyboard(
              bot,
              chatId,
              chatState,
              `router-choice 注入当前为：${current}（全局默认：${ROUTER_CHOICE_INJECTION_MODE}）`
            );
            return;
          }
          const v = control.rest.trim().toLowerCase();
          if (!['on', 'off'].includes(v)) {
            await sendMessageWithKeyboard(bot, chatId, chatState, '用法：/choice on 或 /choice off');
            return;
          }
          chatState.choiceInjectionEnabled = v === 'on';
          markChatStateDirty(chatId);
          await sendMessageWithKeyboard(bot, chatId, chatState, `router-choice 注入已设为：${v}`);
          return;
        }
      }

      const { mode: inlineMode, provider, prompt } = parseCommandAndPrompt(
        incomingText,
        config.DEFAULT_PROVIDER
      );

      if (Array.isArray(msg.photo) && msg.photo.length > 0) {
        const context = getProjectContext(chatState);
        const savedPath = await downloadHighestResPhoto(
          bot,
          config.TELEGRAM_BOT_TOKEN,
          msg.photo,
          context.inboxDir
        );
        latestAttachmentByChat.set(chatId, path.resolve(savedPath));
        const captionText = (msg.caption || '').trim();
        if (!captionText) {
          await bot.sendMessage(
            chatId,
            `saved: ${savedPath}. Send a prompt next (optionally with /codex /claude /gemini).`
          );
          return;
        }

        const {
          mode: captionInlineMode,
          provider: captionProvider,
          prompt: captionPrompt
        } = parseCommandAndPrompt(captionText, config.DEFAULT_PROVIDER);
        if (!captionPrompt) {
          await sendMessageWithKeyboard(
            bot,
            chatId,
            chatState,
            '图片已保存，但 caption 未包含有效提示词。请补发文本提示词。'
          );
          return;
        }

        const useArmedPlanForCaption = chatState.planArmedForNext && captionInlineMode !== 'plan';
        const effectiveCaptionMode = (captionInlineMode === 'plan' || useArmedPlanForCaption || chatState.planPinned)
          ? 'plan'
          : 'default';
        if (useArmedPlanForCaption) {
          chatState.planArmedForNext = false;
        }
        const injectChoiceProtocolForCaption = shouldInjectChoiceProtocol(chatState, captionPrompt);
        const finalCaptionPrompt = buildPromptByMode(
          effectiveCaptionMode,
          captionPrompt,
          injectChoiceProtocolForCaption
        );

        await runProvider({
          provider: captionProvider,
          prompt: finalCaptionPrompt,
          chatId,
          bot,
          workdir: context.workdir,
          runsDir: context.runsDir
        });
        return;
      }

      if (!prompt) {
        if (inlineMode === 'plan' || chatState.planArmedForNext) {
          await sendMessageWithKeyboard(bot, chatId, chatState, '请发送提示词内容。');
        }
        return;
      }

      const useArmedPlan = chatState.planArmedForNext && inlineMode !== 'plan';
      const effectiveMode = (inlineMode === 'plan' || useArmedPlan || chatState.planPinned)
        ? 'plan'
        : 'default';
      if (useArmedPlan) {
        chatState.planArmedForNext = false;
      }
      const injectChoiceProtocol = shouldInjectChoiceProtocol(chatState, prompt);
      const finalPrompt = buildPromptByMode(effectiveMode, prompt, injectChoiceProtocol);
      const context = getProjectContext(chatState);

      await runProvider({
        provider,
        prompt: finalPrompt,
        chatId,
        bot,
        workdir: context.workdir,
        runsDir: context.runsDir
      });
    } catch (err) {
      const chatId = msg && msg.chat && msg.chat.id;
      if (chatId) {
        const chatState = getChatState(chatId);
        await sendMessageWithKeyboard(bot, chatId, chatState, `error: ${err.message}`);
      }
    }
  });

  console.log('Telegram AI router bot started (polling).');
}

module.exports = {
  startBot,
  stripAnsi,
  parseRouteAndPrompt,
  parseCommandAndPrompt,
  resolveProviderExecutable
};

if (require.main === module) {
  startBot().catch((err) => {
    console.error(`failed to start bot: ${err.message}`);
    process.exit(1);
  });
}
