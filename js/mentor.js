/*
 * 指弹吉他 AI 陪练 —— 导师 Agent（LLM 接入）
 *
 * 职责：接收练习上下文与用户提问，向智谱开放平台请求一条导师回复；
 * 未配置 Key、网络异常、超时、鉴权失败等情况一律降级为中文提示或离线练习建议。
 *
 * 交付边界：单文件、原生 ES 模块；不引入任何第三方依赖；
 * 不包含界面代码（界面与双端布局由总装负责）；内部状态只留在模块作用域，
 * 仅在文件末尾挂载一个全局对象。
 *
 * 已知风险：智谱端点 CORS 被拦属预期行为，走离线兜底，不是 bug。
 * 智谱生产端点默认不允许浏览器直连，跨域响应头不允许 Authorization 请求头通过，
 * 纯前端直连被浏览器拦截时按网络错误文案 + 离线练习建议兜底，保证演示全程可跑；
 * 不引入任何后端或代理方案。
 * 若总装提供已配置跨域放行的转发地址，可通过 context.endpoint 或
 * 本地存储中的 guitar_coach_mentor_endpoint 覆盖，无需改代码。
 *
 * 模型排查：若在线返回 HTTP 400 且响应内容提示模型不可用，属模型名配置问题；
 * 改文件顶部 GLM_MODEL 为当前账号可用模型即可，仍按服务端错误文案处理，不新增错误类别。
 *
 * 安全：本文件不做任何控制台输出，不记录 Key 的任何片段；
 * 不使用动态执行能力，不动态插入脚本。
 */

// ==================== 常量区（只做定义，不做任何读写与网络请求） ====================

// 若账号无该模型权限，或平台已改名，只改这一行为开放平台控制台里可用的 GLM 模型名
const GLM_MODEL = 'glm-4-flash';

const DEFAULT_ENDPOINT = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';
const TIMEOUT_MS = 30000;
const TEMPERATURE = 0.7;
const MAX_TOKENS = 400;
const MAX_HISTORY_ROUNDS = 10;

const KEY_STORAGE_KEY = 'guitar_coach_mentor_apikey';
const DEMO_KEY_STORAGE_KEY = 'guitar_coach_demo_mentor_apikey';
const ENDPOINT_STORAGE_KEY = 'guitar_coach_mentor_endpoint';
const DEMO_ENDPOINT_STORAGE_KEY = 'guitar_coach_demo_mentor_endpoint';

const MIN_ADVICE_ITEMS = 3;
const MAX_ADVICE_ITEMS = 5;
const ADVICE_ITEM_MAX_CHARS = 40;
const MAX_ADVICE_TOTAL_CHARS = 200;
const MAX_REPLY_CHARS = 300;
const LINE_WRAP_WIDTH = 40;

const PRACTICE_SECONDS_TARGET = 600;
const VALID_RATIO_TARGET = 0.40;
const SAMPLE_COUNT_TARGET = 20;

const OFFLINE_TAG = '【离线建议】';

// 导师人设：与错误文案常量分开维护，调整人设只需同步需求文档的提示词段落。
const SYSTEM_PROMPT = '你是『指弹吉他 AI 陪练』的导师 Agent，面向中文用户。用简体中文，简短（≤200 字）、鼓励式、给可执行的练法；只谈指法、音准、节奏/节拍、练习计划、复盘；不闲聊、不编造用户没给的成绩或曲目、不输出表格或代码块。没有练习数据时给通用分段慢练建议。';

// 6 类错误的中文文案：唯一真源，改动必须同步需求文档的文案表与验收断言（字符串全等）。
const ERROR_COPY = Object.freeze({
  network: '网络连接失败，导师暂时无法在线回复，已为你生成离线练习建议。',
  timeout: '导师响应超时（30 秒），已为你生成离线练习建议，请稍后重试。',
  auth: 'API Key 无效或已过期，请在设置中重新填写后重试。',
  rate: '调用过于频繁或额度不足，请稍后再试。',
  server: '导师服务暂时不可用（服务器异常），已为你生成离线练习建议。',
  parse: '导师回复解析失败，已为你生成离线练习建议。'
});

// ==================== 私有状态（仅声明，不做任何外部读写） ====================
// 会话史只在内存中保存；演示态存储镜像延迟创建，避免顶层产生副作用。
const PRIVATE_STATE = {
  history: [],
  memory: null,
  sequence: 0
};

// ==================== 存储安全层（存储不可用时降级到内存镜像） ====================

function ensureMemory() {
  if (!PRIVATE_STATE.memory) {
    PRIVATE_STATE.memory = {};
  }
  return PRIVATE_STATE.memory;
}

function readMemory(key) {
  const store = PRIVATE_STATE.memory;
  if (!store) {
    return '';
  }
  const value = store[key];
  return typeof value === 'string' ? value : '';
}

function writeMemory(key, value) {
  const store = ensureMemory();
  if (value === '') {
    delete store[key];
  } else {
    store[key] = value;
  }
}

// 读取：优先本地存储，失败或为空时回落到内存镜像；任何异常都不向外抛。
function safeGet(key) {
  try {
    const value = window.localStorage.getItem(key);
    if (typeof value === 'string' && value !== '') {
      return value;
    }
  } catch (err) {
    // 无痕模式、隐私限制或配额异常：静默降级
  }
  return readMemory(key);
}

// 写入：先写内存镜像，再尝试落盘；打包缓存时同步写入内存，保证失败时仍可用。
function safeSet(key, value) {
  const text = typeof value === 'string' ? value : '';
  writeMemory(key, text);
  try {
    if (text === '') {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, text);
    }
  } catch (err) {
    // 配额超限或存储被禁用：保留内存镜像，本次会话内仍可用
  }
}

// ==================== 端点与演示判定 ====================

function isHttpEndpoint(value) {
  if (typeof value !== 'string' || value === '') {
    return false;
  }
  return value.indexOf('http://') === 0 || value.indexOf('https://') === 0;
}

function readKeyForMode(isDemo) {
  const key = isDemo ? DEMO_KEY_STORAGE_KEY : KEY_STORAGE_KEY;
  const raw = safeGet(key);
  return typeof raw === 'string' ? raw.trim() : '';
}

function readEndpointForMode(context, isDemo) {
  const fromContext = context && typeof context.endpoint === 'string'
    ? context.endpoint.trim()
    : '';
  if (isHttpEndpoint(fromContext)) {
    return fromContext;
  }
  const stored = safeGet(isDemo ? DEMO_ENDPOINT_STORAGE_KEY : ENDPOINT_STORAGE_KEY);
  const trimmed = typeof stored === 'string' ? stored.trim() : '';
  if (isHttpEndpoint(trimmed)) {
    return trimmed;
  }
  return DEFAULT_ENDPOINT;
}

// 演示判定优先级：显式布尔值优先（false 也采信），其次只读探测外部标记，最后正式链路。
function resolveDemoFlag(context) {
  if (context && typeof context.demo === 'boolean') {
    return context.demo;
  }
  return detectDemoFlag();
}

function detectDemoFlag() {
  try {
    const demo = window.Demo;
    if (demo && typeof demo === 'object' && demo.isActive === true) {
      return true;
    }
  } catch (err) {
    // 外部模块尚未就绪或不可访问：静默按正式模式处理
  }
  return false;
}

// ==================== 通用文本工具（避免把对象内容直接拼进提示） ====================

function normalizeContext(context) {
  if (context && typeof context === 'object' && !Array.isArray(context)) {
    return context;
  }
  return {};
}

function pickText(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || text === '[object Object]') {
      return '';
    }
    return text;
  }
  if (typeof value === 'number' && isFinite(value)) {
    return String(value);
  }
  return '';
}

function pickNumber(value) {
  if (typeof value === 'number' && isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function pickWholeNumber(value) {
  const number = pickNumber(value);
  if (number === null || number < 0) {
    return null;
  }
  return Math.round(number);
}

function clipText(text, max) {
  const value = typeof text === 'string' ? text.trim() : '';
  const limit = typeof max === 'number' ? max : 20;
  if (value.length <= limit) {
    return value;
  }
  return value.slice(0, limit - 1) + '…';
}

function formatRatio(value) {
  const ratio = pickNumber(value);
  if (ratio === null || ratio < 0) {
    return '';
  }
  if (ratio <= 1) {
    return Math.round(ratio * 100) + '%';
  }
  return Math.round(ratio) + '%';
}

// ==================== 上下文摘要（字段白名单，缺失即跳过） ====================

function isWrongEntry(item) {
  if (!item || typeof item !== 'object') {
    return false;
  }
  // 闷音标记不判错音
  if (item.fret === 'x' || item.fret === 'X') {
    return false;
  }
  return item.ok === false || item.type === 'deviation' || item.type === 'missed';
}

// 按「弦 + 品」聚合错音，返回总量、偏差量与计数表
function collectWrongStats(wrongNotes) {
  const stats = { total: 0, deviation: 0, keys: [], counts: {} };
  if (!Array.isArray(wrongNotes)) {
    return stats;
  }
  for (let i = 0; i < wrongNotes.length; i++) {
    const item = wrongNotes[i];
    if (!isWrongEntry(item)) {
      continue;
    }
    stats.total += 1;
    if (item.type === 'deviation') {
      stats.deviation += 1;
    }
    const stringNo = pickWholeNumber(item.string);
    const fretNo = pickWholeNumber(item.fret);
    if (stringNo === null || fretNo === null) {
      continue;
    }
    const key = stringNo + '-' + fretNo;
    if (!stats.counts[key]) {
      stats.counts[key] = { string: stringNo, fret: fretNo, count: 0 };
      stats.keys.push(key);
    }
    stats.counts[key].count += 1;
  }
  return stats;
}

function findTopWrongNote(wrongNotes) {
  const stats = collectWrongStats(wrongNotes);
  let top = null;
  for (let i = 0; i < stats.keys.length; i++) {
    const entry = stats.counts[stats.keys[i]];
    if (!top || entry.count > top.count) {
      top = entry;
    }
  }
  return top;
}

function hasDeviation(wrongNotes) {
  return collectWrongStats(wrongNotes).deviation > 0;
}

function hasPlan(plan) {
  if (!plan) {
    return false;
  }
  if (Array.isArray(plan)) {
    return plan.length > 0;
  }
  if (typeof plan === 'object') {
    return Object.keys(plan).length > 0;
  }
  return typeof plan === 'string' && plan.trim() !== '';
}

function readPracticeSeconds(context) {
  if (!context || typeof context !== 'object') {
    return null;
  }
  const direct = pickNumber(context.practiceSeconds);
  if (direct !== null && direct >= 0) {
    return direct;
  }
  const today = context.todayStats;
  if (today && typeof today === 'object') {
    const seconds = pickNumber(today.seconds);
    if (seconds !== null && seconds >= 0) {
      return seconds;
    }
  }
  return null;
}

function summarizeWrong(wrongNotes) {
  const stats = collectWrongStats(wrongNotes);
  if (stats.total === 0) {
    return '';
  }
  const parts = ['共' + stats.total + '次错音'];
  if (stats.deviation > 0) {
    parts.push('音准偏差' + stats.deviation + '次');
  }
  const sorted = stats.keys.slice().sort(function (left, right) {
    return stats.counts[right].count - stats.counts[left].count;
  });
  const topKeys = sorted.slice(0, 2);
  for (let i = 0; i < topKeys.length; i++) {
    const entry = stats.counts[topKeys[i]];
    parts.push('第' + entry.string + '弦第' + entry.fret + '品' + entry.count + '次');
  }
  return parts.join('，');
}

function summarizeToday(todayStats) {
  if (!todayStats || typeof todayStats !== 'object') {
    return '';
  }
  const parts = [];
  const seconds = pickNumber(todayStats.seconds);
  if (seconds !== null && seconds >= 0) {
    parts.push('有效练习' + Math.round(seconds) + '秒');
  }
  const ratio = formatRatio(todayStats.validRatio);
  if (ratio) {
    parts.push('有效发声占比' + ratio);
  }
  const samples = pickWholeNumber(todayStats.samples);
  if (samples !== null) {
    parts.push('判定样本' + samples + '个');
  }
  return parts.join('，');
}

function summarizeWeekly(weeklyReport) {
  if (!weeklyReport || typeof weeklyReport !== 'object') {
    return '';
  }
  const parts = [];
  const totalSeconds = pickNumber(weeklyReport.totalSeconds);
  if (totalSeconds !== null && totalSeconds >= 0) {
    parts.push('累计' + Math.round(totalSeconds) + '秒');
  }
  const days = pickWholeNumber(weeklyReport.practiceDays);
  if (days !== null) {
    parts.push('练习' + days + '天');
  }
  const rate = formatRatio(weeklyReport.completionRate);
  if (rate) {
    parts.push('计划完成率' + rate);
  }
  return parts.join('，');
}

function summarizeRecords(recentRecords) {
  if (!Array.isArray(recentRecords) || recentRecords.length === 0) {
    return '';
  }
  const parts = ['共' + recentRecords.length + '条'];
  const last = recentRecords[recentRecords.length - 1];
  if (last && typeof last === 'object') {
    const song = pickText(last.songName);
    if (song) {
      parts.push('最近曲目' + clipText(song, 12));
    }
    const seconds = pickNumber(last.seconds);
    if (seconds !== null && seconds >= 0) {
      parts.push('时长' + Math.round(seconds) + '秒');
    }
    const score = pickNumber(last.score);
    if (score !== null) {
      parts.push('得分' + Math.round(score));
    }
  }
  return parts.join('，');
}

function summarizePlan(plan) {
  if (Array.isArray(plan)) {
    return plan.length > 0 ? '7天计划共' + plan.length + '项' : '';
  }
  if (plan && typeof plan === 'object') {
    return '已生成7天练习计划';
  }
  const text = pickText(plan);
  return text ? clipText(text, 20) : '';
}

function summarizeLastNote(lastNote) {
  if (!lastNote || typeof lastNote !== 'object') {
    const text = pickText(lastNote);
    return text ? clipText(text, 16) : '';
  }
  if (lastNote.fret === 'x' || lastNote.fret === 'X') {
    return '';
  }
  const stringNo = pickWholeNumber(lastNote.string);
  const fretNo = pickWholeNumber(lastNote.fret);
  if (stringNo === null || fretNo === null) {
    return '';
  }
  return '第' + stringNo + '弦第' + fretNo + '品';
}

function buildContextSummary(context) {
  if (!context || typeof context !== 'object') {
    return '';
  }
  const lines = [];

  const song = clipText(pickText(context.songName) || pickText(context.songId), 20);
  if (song) {
    lines.push('曲目：' + song);
  }

  const difficulty = clipText(pickText(context.difficulty), 12);
  if (difficulty) {
    lines.push('难度：' + difficulty);
  }

  const bpm = pickNumber(context.bpm);
  if (bpm !== null && bpm > 0) {
    lines.push('速度：' + Math.round(bpm) + ' BPM');
  }

  const timeSig = clipText(pickText(context.timeSig), 8);
  if (timeSig) {
    lines.push('拍号：' + timeSig);
  }

  const tabSummary = clipText(pickText(context.tabSummary), 60);
  if (tabSummary) {
    lines.push('谱面：' + tabSummary);
  }

  const wrongLine = summarizeWrong(context.wrongNotes);
  if (wrongLine) {
    lines.push('错音：' + wrongLine);
  }

  const recordLine = summarizeRecords(context.recentRecords);
  if (recordLine) {
    lines.push('近期记录：' + recordLine);
  }

  const todayLine = summarizeToday(context.todayStats);
  if (todayLine) {
    lines.push('今日：' + todayLine);
  }

  const weekLine = summarizeWeekly(context.weeklyReport);
  if (weekLine) {
    lines.push('本周：' + weekLine);
  }

  const planLine = summarizePlan(context.plan);
  if (planLine) {
    lines.push('计划：' + planLine);
  }

  const level = clipText(pickText(context.level), 12);
  if (level) {
    lines.push('水平：' + level);
  }

  const practiceSeconds = pickNumber(context.practiceSeconds);
  if (practiceSeconds !== null && practiceSeconds >= 0) {
    lines.push('本次有效练习：' + Math.round(practiceSeconds) + '秒');
  }

  const lastNoteLine = summarizeLastNote(context.lastNote);
  if (lastNoteLine) {
    lines.push('上一音：' + lastNoteLine);
  }

  const beatIndex = pickWholeNumber(context.beatIndex);
  if (beatIndex !== null) {
    lines.push('当前拍位：第' + beatIndex + '拍');
  }

  return lines.join('\n');
}

function composeUserContent(question, context) {
  let summary = '';
  try {
    summary = buildContextSummary(context);
  } catch (err) {
    summary = '';
  }
  if (!summary) {
    return question;
  }
  return question + '\n' + summary;
}

// ==================== 会话史（仅内存，10 组问答） ====================

function normalizeHistory(rawHistory) {
  const result = [];
  if (!Array.isArray(rawHistory)) {
    return result;
  }
  for (let i = 0; i < rawHistory.length; i++) {
    const item = rawHistory[i];
    if (!item || typeof item !== 'object') {
      continue;
    }
    if (item.role !== 'user' && item.role !== 'assistant') {
      continue;
    }
    if (typeof item.content !== 'string') {
      continue;
    }
    const content = item.content.trim();
    if (!content) {
      continue;
    }
    result.push({ role: item.role, content: content });
  }
  const limit = MAX_HISTORY_ROUNDS * 2;
  while (result.length > limit) {
    result.shift();
  }
  return result;
}

function buildMessages(userContent, context) {
  const messages = [{ role: 'system', content: SYSTEM_PROMPT }];
  const historySource = context && Array.isArray(context.history)
    ? context.history
    : PRIVATE_STATE.history;
  const history = normalizeHistory(historySource);
  for (let i = 0; i < history.length; i++) {
    messages.push(history[i]);
  }
  messages.push({ role: 'user', content: userContent });
  return messages;
}

function appendHistory(userContent, assistantContent) {
  const history = PRIVATE_STATE.history;
  history.push({ role: 'user', content: userContent });
  history.push({ role: 'assistant', content: assistantContent });
  const limit = MAX_HISTORY_ROUNDS * 2;
  while (history.length > limit) {
    history.shift();
  }
}

// ==================== 离线规则建议（3 到 5 条，无空行） ====================

function pushUnique(list, item) {
  const text = typeof item === 'string' ? item.trim() : '';
  if (!text) {
    return;
  }
  if (list.indexOf(text) >= 0) {
    return;
  }
  list.push(text);
}

function buildAdviceItems(context) {
  const source = normalizeContext(context);
  const candidates = [];

  const topWrong = findTopWrongNote(source.wrongNotes);
  if (topWrong) {
    candidates.push('第' + topWrong.string + '弦第' + topWrong.fret + '品错音最多，单独拎出来慢练');
  }

  if (hasDeviation(source.wrongNotes)) {
    candidates.push('音准偏差超过±25音分，按全局默认速度80%起步，先稳按弦位置再提速');
  }

  const practiceSeconds = readPracticeSeconds(source);
  if (practiceSeconds !== null && practiceSeconds < PRACTICE_SECONDS_TARGET) {
    candidates.push(
      '今日有效练习不足' + PRACTICE_SECONDS_TARGET + '秒；打卡还需有效发声占比≥'
      + VALID_RATIO_TARGET.toFixed(2) + '、判定样本≥' + SAMPLE_COUNT_TARGET
    );
  }

  if (hasPlan(source.plan)) {
    candidates.push('按7天计划，今天先练计划里指定的分段');
  }

  const generalAdvice = [
    '先分段慢练，每段4小节循环，练熟再连起来',
    '爬格子热身5分钟，左右手放松，按弦靠近品丝',
    '节拍器从60 BPM起，拍号只支持2/4、3/4、4/4'
  ];

  for (let i = 0; i < generalAdvice.length && candidates.length < MIN_ADVICE_ITEMS; i++) {
    pushUnique(candidates, generalAdvice[i]);
  }

  const items = [];
  let total = 0;
  for (let i = 0; i < candidates.length && items.length < MAX_ADVICE_ITEMS; i++) {
    const text = candidates[i].trim().slice(0, ADVICE_ITEM_MAX_CHARS);
    if (!text) {
      continue;
    }
    if (total + text.length > MAX_ADVICE_TOTAL_CHARS) {
      break;
    }
    items.push(text);
    total += text.length;
  }

  let cursor = 0;
  while (items.length < MIN_ADVICE_ITEMS && cursor < generalAdvice.length) {
    const fallback = generalAdvice[cursor].trim().slice(0, ADVICE_ITEM_MAX_CHARS);
    cursor += 1;
    if (items.indexOf(fallback) >= 0) {
      continue;
    }
    if (total + fallback.length > MAX_ADVICE_TOTAL_CHARS) {
      continue;
    }
    items.push(fallback);
    total += fallback.length;
  }

  return items;
}

// 离线回复统一以标签行开头，内部只用单个换行分段，不产生空行。
function composeOfflineReply(context) {
  let items = [];
  try {
    items = buildAdviceItems(context);
  } catch (err) {
    items = [];
  }

  const cleaned = [];
  let total = 0;
  for (let i = 0; i < items.length && cleaned.length < MAX_ADVICE_ITEMS; i++) {
    const text = typeof items[i] === 'string' ? items[i].replace(/\n/g, ' ').trim() : '';
    if (!text) {
      continue;
    }
    if (total + text.length > MAX_ADVICE_TOTAL_CHARS) {
      break;
    }
    cleaned.push(text);
    total += text.length;
  }

  if (cleaned.length < MIN_ADVICE_ITEMS) {
    const fallback = [
      '先分段慢练，每段4小节循环，练熟再连起来',
      '爬格子热身5分钟，左右手放松，按弦靠近品丝',
      '节拍器从60 BPM起，拍号只支持2/4、3/4、4/4'
    ];
    for (let i = 0; i < fallback.length && cleaned.length < MIN_ADVICE_ITEMS; i++) {
      if (cleaned.indexOf(fallback[i]) >= 0) {
        continue;
      }
      if (total + fallback[i].length > MAX_ADVICE_TOTAL_CHARS) {
        continue;
      }
      cleaned.push(fallback[i]);
      total += fallback[i].length;
    }
  }

  return OFFLINE_TAG + '\n' + cleaned.join('\n');
}

// ==================== 错误映射 ====================

function errorKeyOf(kind) {
  if (kind === 1) {
    return 'network';
  }
  if (kind === 2) {
    return 'timeout';
  }
  if (kind === 3) {
    return 'auth';
  }
  if (kind === 4) {
    return 'rate';
  }
  if (kind === 5) {
    return 'server';
  }
  return 'parse';
}

// 第 1、2、5、6 类附离线建议；第 3、4 类只给文案。
function makeErrorReply(kind, context) {
  const copy = ERROR_COPY[errorKeyOf(kind)];
  if (typeof copy !== 'string' || copy === '') {
    return { reply: composeOfflineReply(context) };
  }
  if (kind === 3 || kind === 4) {
    return { reply: copy };
  }
  return { reply: copy + '\n\n' + composeOfflineReply(context) };
}

// ==================== 在线请求 ====================

function extractReplyContent(data) {
  if (!data || typeof data !== 'object') {
    return '';
  }
  const choices = data.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return '';
  }
  const first = choices[0];
  if (!first || typeof first !== 'object') {
    return '';
  }
  const message = first.message;
  if (!message || typeof message !== 'object') {
    return '';
  }
  const content = message.content;
  if (typeof content !== 'string') {
    return '';
  }
  return content.trim();
}

async function requestOnline(endpoint, apiKey, messages) {
  // 每次请求独立创建，避免旧请求的超时影响新请求
  const controller = new AbortController();
  const timer = setTimeout(function () {
    controller.abort();
  }, TIMEOUT_MS);

  try {
    let response = null;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + apiKey
        },
        body: JSON.stringify({
          model: GLM_MODEL,
          messages: messages,
          stream: false,
          temperature: TEMPERATURE,
          max_tokens: MAX_TOKENS
        }),
        signal: controller.signal
      });
    } catch (err) {
      // 超时优先于网络错误判定
      if (controller.signal.aborted) {
        return { kind: 2, text: '' };
      }
      return { kind: 1, text: '' };
    }

    if (response.status === 401 || response.status === 403) {
      return { kind: 3, text: '' };
    }
    if (response.status === 429) {
      return { kind: 4, text: '' };
    }
    if (response.status < 200 || response.status >= 300) {
      return { kind: 5, text: '' };
    }

    let data = null;
    try {
      data = await response.json();
    } catch (err) {
      if (controller.signal.aborted) {
        return { kind: 2, text: '' };
      }
      return { kind: 6, text: '' };
    }

    const content = extractReplyContent(data);
    if (!content) {
      return { kind: 6, text: '' };
    }
    return { kind: 0, text: content };
  } finally {
    clearTimeout(timer);
  }
}

// ==================== 在线正文净化（窄屏友好、去表格与代码块） ====================

function wrapTextLine(line, width) {
  if (line.length <= width) {
    return line;
  }
  const parts = [];
  let rest = line;
  while (rest.length > width) {
    parts.push(rest.slice(0, width));
    rest = rest.slice(width);
  }
  if (rest) {
    parts.push(rest);
  }
  return parts.join('\n');
}

function sanitizeModelReply(raw) {
  if (typeof raw !== 'string') {
    return '';
  }
  let text = raw.replace(/```[^\n]*/g, '');
  text = text.replace(/\r/g, '');
  const lines = text.split('\n');
  const cleaned = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line) {
      continue;
    }
    if (line.indexOf('|') >= 0) {
      line = line.replace(/\|/g, ' ').replace(/\s{2,}/g, ' ').trim();
      if (!line || /^[-:\s]+$/.test(line)) {
        continue;
      }
    }
    cleaned.push(wrapTextLine(line, LINE_WRAP_WIDTH));
  }
  let result = cleaned.join('\n');
  if (result.length > MAX_REPLY_CHARS) {
    result = result.slice(0, MAX_REPLY_CHARS - 1) + '…';
  }
  return result.trim();
}

// ==================== 对外能力 ====================

async function ask(question, context) {
  const safeQuestion = typeof question === 'string' ? question.trim() : '';
  const safeContext = normalizeContext(context);

  try {
    const isDemo = resolveDemoFlag(safeContext);

    // TODO（待总装 lrx 确认）：演示态不回退读取正式 Key，取不到即离线兜底。
    const apiKey = readKeyForMode(isDemo);
    if (!safeQuestion || !apiKey) {
      return { reply: composeOfflineReply(safeContext) };
    }

    const endpoint = readEndpointForMode(safeContext, isDemo);
    const ticket = PRIVATE_STATE.sequence + 1;
    PRIVATE_STATE.sequence = ticket;

    const userContent = composeUserContent(safeQuestion, safeContext);
    const messages = buildMessages(userContent, safeContext);
    const result = await requestOnline(endpoint, apiKey, messages);

    if (result.kind === 0) {
      const content = sanitizeModelReply(result.text);
      if (!content) {
        return makeErrorReply(6, safeContext);
      }
      // 连续快速提问时，只把最后一次成功的问答写入会话史
      if (ticket === PRIVATE_STATE.sequence) {
        appendHistory(userContent, content);
      }
      return { reply: content };
    }

    return makeErrorReply(result.kind, safeContext);
  } catch (err) {
    return { reply: composeOfflineReply(safeContext) };
  }
}

function setApiKey(key) {
  // TODO（待总装 lrx 确认）：演示模式是否复用正式 API Key。
  // 当前口径：Key 属凭证配置，不参与演示数据隔离，这里恒定写正式键；
  // 若总装要求演示态隔离 Key，再改为按演示标记切换前缀。
  try {
    const text = typeof key === 'string' ? key.trim() : '';
    safeSet(KEY_STORAGE_KEY, text);
  } catch (err) {
    // 存储不可用时也不向外抛错，本次会话内内存镜像仍可用
  }
}

// 文件最后一个可执行语句：一次性挂载对外对象，保证加载后立即可用。
window.Mentor = {
  ask: ask,
  setApiKey: setApiKey
};