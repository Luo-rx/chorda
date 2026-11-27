/**
 * 演示模式模块（路演专用）
 *
 * 职责：
 * - 提供 6 倍虚拟时钟压缩的自动演示闭环，完整跑通「选曲 → 3D 指法 → 实时纠错 →
 *   错音统计 → 复盘报告 → 打卡计划」六个阶段。
 * - 所有演示数据只写入本模块内存 Map，不触碰浏览器持久化，真实练习数据前后保持一致。
 * - 对外只暴露 window.Demo 的 enter / exit / onTick 三个成员；报告、热力图等渲染由
 *   订阅方自行完成，本模块不渲染报告、不调用任何报告接口。
 *
 * 边界：
 * - 单文件 ES Module，无引入、无构建、无后端。
 * - 不做真实音高检测、不注册麦克风、不做帧级统计。
 * - 不新增任何 window 键，不覆盖任何既有模块；全局速度由总装维护，本模块不读取、不覆盖。
 *
 * 依赖容错：Fretboard / TabParser / Tuner / SongLib / Metronome / Planner / Mentor
 * 任一缺失或抛错时，统一中文告警并降级为空实现，演示流程必须跑完，不白屏、不抛未捕获异常。
 */

/* ------------------------------------------------------------------ *
 * 一、常量区（唯一数值来源，禁止在业务分支写魔法数字）
 * ------------------------------------------------------------------ */

// 虚拟时钟倍率：只作用于练习计时、进度、报告时长与打卡判定，不加速音频。
const DEMO_TIME_SCALE = 6;
// 会话总虚拟时长（毫秒），真实约 100 秒。
const DEMO_TOTAL_MS = 600000;
// 进度事件广播周期（毫秒）。
const DEMO_TICK_MS = 100;
// 演示数据键名前缀（只在内存 Map 中使用）。
const DEMO_KEY_PREFIX = 'guitar_coach_demo_';
// 目标音数上限：真实谱音数超过该值时截断，避免路演时长与渲染性能失控。
// 不设下限、不做循环补齐：短谱有多少目标音就判多少，样本不足时打卡自然为 false。
const DEMO_NOTE_MAX = 60;
// 快进时间预算（毫秒）：只约束分帧节奏，不作为截断条件。
const DEMO_FASTFORWARD_BUDGET_MS = 800;
// 快进每帧最多处理的音数。
const DEMO_FASTFORWARD_FRAME_NOTES = 4;
// 超过该数量时跳过逐音高亮动画，只做批量统计。
const DEMO_FASTFORWARD_ANIM_LIMIT = 200;
// 移动端断点：视口宽度小于等于该值时切换为底部全宽布局。
const DEMO_MOBILE_MAX_WIDTH = 768;
// 示范音频音量。
const DEMO_AUDIO_VOLUME = 0.3;
// 示范音频相对路径（缺失时静默降级为合成提示音）。
const DEMO_AUDIO_SRC = 'assets/audio/demo-sample.wav';
// 打卡判定：有效发声占比下限。
const DEMO_CHECKIN_ACTIVE_RATIO_MIN = 0.4;
// 打卡判定：判定样本下限。
const DEMO_CHECKIN_NOTE_TOTAL_MIN = 20;
// 统一中文告警前缀。
const DEMO_WARN_PREFIX = '[演示模式] ';
// 曲库不可用时的兜底曲目标识。
const DEMO_FALLBACK_SONG_ID = 'demo-fallback-song';
// 兜底谱面文本（含闷音 x），只在曲库与解析均不可用时使用，不写入曲库。
const DEMO_FALLBACK_TAB_TEXT = [
  'e|--0---1---3---0---1---3---0---1--|',
  'B|--1---1---1---1---1---1---1---1--|',
  'G|--0---0---0---0---0---0---0---0--|',
  'D|--2---2---2---2---2---2---2---2--|',
  'A|--3---3---3---3---3---3---3---3--|',
  'E|--x---x---x---x---x---x---x---x--|'
].join('\n');
// 兜底谱面结构（25 条 = 24 个目标音 + 1 个闷音），解析仍失败时直接使用。
const DEMO_FALLBACK_NOTE_LIST = [
  { index: 0, string: 1, fret: 0, isMuted: false },
  { index: 1, string: 2, fret: 1, isMuted: false },
  { index: 2, string: 3, fret: 0, isMuted: false },
  { index: 3, string: 4, fret: 2, isMuted: false },
  { index: 4, string: 5, fret: 3, isMuted: false },
  { index: 5, string: 6, fret: 'x', isMuted: true },
  { index: 6, string: 1, fret: 3, isMuted: false },
  { index: 7, string: 2, fret: 1, isMuted: false },
  { index: 8, string: 3, fret: 0, isMuted: false },
  { index: 9, string: 4, fret: 2, isMuted: false },
  { index: 10, string: 5, fret: 3, isMuted: false },
  { index: 11, string: 1, fret: 0, isMuted: false },
  { index: 12, string: 2, fret: 1, isMuted: false },
  { index: 13, string: 3, fret: 2, isMuted: false },
  { index: 14, string: 4, fret: 0, isMuted: false },
  { index: 15, string: 5, fret: 1, isMuted: false },
  { index: 16, string: 6, fret: 3, isMuted: false },
  { index: 17, string: 1, fret: 1, isMuted: false },
  { index: 18, string: 2, fret: 3, isMuted: false },
  { index: 19, string: 3, fret: 1, isMuted: false },
  { index: 20, string: 4, fret: 0, isMuted: false },
  { index: 21, string: 5, fret: 2, isMuted: false },
  { index: 22, string: 6, fret: 0, isMuted: false },
  { index: 23, string: 1, fret: 3, isMuted: false },
  { index: 24, string: 2, fret: 3, isMuted: false }
];
// 导师建议兜底文案（非空中文，确保 finish 立即可用）。
const DEMO_FALLBACK_REPLY = '【预置建议】\n1. 先用慢速分段练习，确保每个音落点稳定。\n2. 重点回看错音段落，逐个音确认左手指型。\n3. 保持右手拨弦角度一致，减少杂音。';
// 演示结束时向导师提出的预置中文问题。
const DEMO_MENTOR_QUESTION = '我这次练习的主要问题是什么？下一步应该怎么练？';

// 六阶段时间轴：虚拟毫秒区间与中文字幕一一对应。
const DEMO_STAGES = [
  { key: 'pick', text: '选曲', start: 0, end: 45000 },
  { key: 'fingering', text: '3D 指法', start: 45000, end: 120000 },
  { key: 'detect', text: '实时纠错', start: 120000, end: 480000 },
  { key: 'stats', text: '错音统计', start: 480000, end: 510000 },
  { key: 'report', text: '复盘报告', start: 510000, end: 570000 },
  { key: 'checkin', text: '打卡计划', start: 570000, end: 600000 }
];
// 单音间隔不设常量：在 prepareScript 内按实际 noteTotal 派生，见该函数。

// 运行时状态枚举。
const DEMO_STATUS = {
  IDLE: 'idle',
  RUNNING: 'running',
  PAUSED: 'paused',
  FINISHED: 'finished'
};

// 四态顺序与整数权重（和恒为 100）：按实际 noteTotal 用最大余数法分配条数。
// 并列时按数组下标升序补差，即 qualified > deviation > missed > insufficient。
const DEMO_CONCLUSION_ORDER = ['qualified', 'deviation', 'missed', 'insufficient'];
const DEMO_CONCLUSION_WEIGHTS = [82, 10, 5, 3];

// 弱帧自洽表：cmndf 落在 0.15–0.30 的帧一律不判合格。
const DEMO_WEAK_FRAME_TABLE = {
  qualified: 0.06,
  deviation: 0.22,
  missed: 0.41,
  insufficient: 0.27
};

/* ------------------------------------------------------------------ *
 * 二、运行时状态（全部留在模块作用域，禁止挂到 window）
 * ------------------------------------------------------------------ */

const state = {
  status: DEMO_STATUS.IDLE,
  sessionToken: 0,
  emitEnabled: true,
  activeMs: 0,
  virtualMs: 0,
  lastTs: 0,
  lastBroadcastTs: 0,
  rafId: 0,
  ffRafId: 0,
  layoutRafId: 0,
  ffActive: false,
  ffStart: 0,
  ffSkipMark: false,
  stageIndex: 0,
  judgedIndex: 0,
  stats: { qualified: 0, deviation: 0, missed: 0, insufficient: 0 },
  plan: null,
  mentorReply: null,
  mentorRequested: false,
  planRequested: false,
  finishedEmitted: false,
  metronomeStarted: false,
  tunerStarted: false,
  collapsed: true,
  lastUi: null,
  warningKeys: new Set(),
  memory: new Map(),
  audio: null,
  audioCtx: null,
  rootEl: null,
  styleEl: null,
  panelEl: null,
  ui: null,
  songId: '',
  songLevel: 1,
  noteTotal: 0,
  bpm: null,
  timeSig: null,
  noteList: [],
  script: [],
  hostEventsBound: false
};

// 订阅表在模块加载期创建，与 enter / exit 生命周期解耦：
// 验收脚本会先订阅再点击开始，exit 后订阅仍需对下一次 enter 有效。
const subscribers = new Set();

/* ------------------------------------------------------------------ *
 * 三、通用工具
 * ------------------------------------------------------------------ */

// 中文告警去重：同一 key 只输出一次，避免依赖缺失时刷屏。
function warnOnce(key, text) {
  if (state.warningKeys.has(key)) return;
  state.warningKeys.add(key);
  try {
    console.warn(DEMO_WARN_PREFIX + text);
  } catch (err) {
    // 控制台不可用时静默
  }
}

// 依赖安全调用：模块缺失、方法非函数、方法抛错三种情况统一降级。
// 返回值固定为 { ok, value }，调用方只读 value，缺失时得到 fallback。
function safeCall(moduleName, methodName, args, fallback) {
  const mod = window[moduleName];
  if (!mod) {
    warnOnce(moduleName + '.' + methodName + ':缺失', '依赖缺失：' + moduleName + '.' + methodName + '，已降级为空实现');
    return { ok: false, value: fallback };
  }
  if (typeof mod[methodName] !== 'function') {
    warnOnce(moduleName + '.' + methodName + ':缺失', '依赖缺失：' + moduleName + '.' + methodName + '，已降级为空实现');
    return { ok: false, value: fallback };
  }
  try {
    return { ok: true, value: mod[methodName].apply(mod, args) };
  } catch (err) {
    warnOnce(moduleName + '.' + methodName + ':异常', '依赖异常：' + moduleName + '.' + methodName + '，已降级为空实现');
    return { ok: false, value: fallback };
  }
}

// 内存库：模拟持久化，但全部键只存在于本模块 Map 内。
function writeMemory(key, value) {
  state.memory.set(DEMO_KEY_PREFIX + key, value);
}

function readMemory(key) {
  return state.memory.get(DEMO_KEY_PREFIX + key);
}

function clearMemory() {
  state.memory.clear();
}

// 闷音判定：兼容 isMuted 标记与 fret 为 x 两种写法。
function isMutedNote(note) {
  if (!note) return false;
  if (note.isMuted === true) return true;
  return String(note.fret).toLowerCase() === 'x';
}

// 解析结果归一化：兼容数组与带 noteList / notes 字段的对象。
function normalizeNoteList(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.noteList)) return value.noteList;
  if (value && Array.isArray(value.notes)) return value.notes;
  return [];
}

/* ------------------------------------------------------------------ *
 * 四、曲谱与判定剧本
 * ------------------------------------------------------------------ */

// 曲库三级兜底：真实曲库 → 兜底文本解析 → 内置谱面结构。
function loadChart() {
  const listResult = safeCall('SongLib', 'list', [], null);
  let song = null;
  const list = listResult.value;
  if (Array.isArray(list) && list.length > 0) song = list[0];

  state.songId = song && song.id !== undefined && song.id !== null && String(song.id)
    ? String(song.id)
    : DEMO_FALLBACK_SONG_ID;
  state.songLevel = song && song.level !== undefined && song.level !== null ? song.level : 1;

  const bpmValue = song ? Number(song.bpm) : NaN;
  state.bpm = Number.isFinite(bpmValue) && bpmValue > 0 ? bpmValue : null;

  const timeSigValue = song ? song.timeSig : null;
  state.timeSig = timeSigValue === '2/4' || timeSigValue === '3/4' || timeSigValue === '4/4'
    ? timeSigValue
    : null;

  let noteList = [];

  const tabResult = safeCall('SongLib', 'getTab', [state.songId], null);
  if (typeof tabResult.value === 'string' && tabResult.value) {
    const parsed = safeCall('TabParser', 'parse', [tabResult.value], null);
    noteList = normalizeNoteList(parsed.value);
  }

  if (noteList.length === 0) {
    const fallbackParsed = safeCall('TabParser', 'parse', [DEMO_FALLBACK_TAB_TEXT], null);
    noteList = normalizeNoteList(fallbackParsed.value);
  }

  if (noteList.length === 0) {
    noteList = DEMO_FALLBACK_NOTE_LIST.map(function (note) {
      return { index: note.index, string: note.string, fret: note.fret, isMuted: note.isMuted };
    });
    warnOnce('Chart:兜底', '曲库不可用，已使用内置兜底谱面');
  }

  state.noteList = noteList;
}

// 目标音池：只过滤闷音、取实际目标音，不补齐、不设下限，只改内存副本，不动曲库与源数组。
function buildTargetPool(noteList) {
  const targets = [];
  let i;
  for (i = 0; i < noteList.length; i++) {
    if (!isMutedNote(noteList[i])) targets.push(noteList[i]);
  }

  if (targets.length === 0) {
    for (i = 0; i < DEMO_FALLBACK_NOTE_LIST.length; i++) {
      if (!isMutedNote(DEMO_FALLBACK_NOTE_LIST[i])) targets.push(DEMO_FALLBACK_NOTE_LIST[i]);
    }
  }

  if (targets.length === 0) {
    warnOnce('targets:空', '目标音池为空，本次演示不会产生判定');
  }

  return targets;
}

// 最大余数法分配四态条数：先按权重取整，再按余数从大到小补足差额。
// 差额最多 3 条，并列时按 DEMO_CONCLUSION_ORDER 下标升序，保证结果确定。
function buildConclusionSequence(total) {
  const n = Math.floor(total);
  if (!Number.isFinite(n) || n <= 0) return [];

  const counts = [0, 0, 0, 0];
  const remainders = [0, 0, 0, 0];
  let i;
  for (i = 0; i < DEMO_CONCLUSION_ORDER.length; i++) {
    const raw = n * DEMO_CONCLUSION_WEIGHTS[i];
    counts[i] = Math.floor(raw / 100);
    remainders[i] = raw % 100;
  }

  let diff = n - (counts[0] + counts[1] + counts[2] + counts[3]);
  const order = [0, 1, 2, 3].sort(function (a, b) {
    if (remainders[b] !== remainders[a]) return remainders[b] - remainders[a];
    return a - b;
  });

  let k = 0;
  while (diff > 0) {
    counts[order[k % 4]] += 1;
    diff -= 1;
    k += 1;
  }

  const sequence = [];
  for (i = 0; i < counts.length; i++) {
    let j;
    for (j = 0; j < counts[i]; j++) sequence.push(DEMO_CONCLUSION_ORDER[i]);
  }

  if (sequence.length !== n) {
    warnOnce('script:序列长度', '判定序列长度异常，已按合格补齐');
    while (sequence.length < n) sequence.push('qualified');
    while (sequence.length > n) sequence.pop();
  }

  return sequence;
}

// 判定剧本：按 state.noteTotal 生成，弱帧不判合格，时刻全部落在实时纠错段。
function prepareScript(targets, noteList) {
  const total = state.noteTotal;
  const script = [];
  if (total <= 0) return script;

  const sequence = buildConclusionSequence(total);
  const step = (DEMO_STAGES[2].end - DEMO_STAGES[2].start) / total;
  let i;

  for (i = 0; i < total; i++) {
    const target = targets[i];
    const conclusion = sequence[i];
    const cmndf = DEMO_WEAK_FRAME_TABLE[conclusion] !== undefined
      ? DEMO_WEAK_FRAME_TABLE[conclusion]
      : 0.06;

    let noteIndex;
    if (target && target.index !== undefined && target.index !== null) {
      noteIndex = Number(target.index);
    } else {
      noteIndex = noteList.indexOf(target);
    }
    if (!Number.isFinite(noteIndex) || noteIndex < 0) noteIndex = 0;
    noteIndex = Math.floor(noteIndex);

    script.push({
      noteIndex: noteIndex,
      string: target && target.string !== undefined ? target.string : 0,
      fret: target && target.fret !== undefined ? target.fret : 0,
      conclusion: conclusion,
      ok: conclusion === 'qualified',
      confidence: Number((1 - cmndf).toFixed(4)),
      cmndf: cmndf,
      isMuted: false,
      atVirtualMs: DEMO_STAGES[2].start + i * step
    });
  }
  return script;
}

/* ------------------------------------------------------------------ *
 * 五、统计与打卡（全部由剧本数据实时累加，禁止硬编码结果）
 * ------------------------------------------------------------------ */

// 已判音数：四态之和。tick 阶段的分母；finish 时等于 noteTotal。
function noteDoneCount() {
  const s = state.stats;
  return s.qualified + s.deviation + s.missed + s.insufficient;
}

// finish 口径：分母为最终目标音数。
function calcAccuracy() {
  if (state.noteTotal <= 0) return 0;
  return Number((state.stats.qualified / state.noteTotal).toFixed(4));
}

// finish 口径：有效发声占比 = (合格 + 偏差) / 目标音总数，不含闷音、不按帧统计。
// 若后续总装确认改为帧级，只需替换本函数实现，事件字段与对外接口不变。
function calcActiveRatio() {
  if (state.noteTotal <= 0) return 0;
  return Number(((state.stats.qualified + state.stats.deviation) / state.noteTotal).toFixed(4));
}

// tick 口径：分母为已判音数，避免演示过程中正确率被最终总数稀释。
function calcTickAccuracy() {
  const done = noteDoneCount();
  if (done <= 0) return 0;
  return Number((state.stats.qualified / done).toFixed(4));
}

function calcTickActiveRatio() {
  const done = noteDoneCount();
  if (done <= 0) return 0;
  return Number(((state.stats.qualified + state.stats.deviation) / done).toFixed(4));
}

function calcCheckin() {
  return state.virtualMs >= DEMO_TOTAL_MS
    && calcActiveRatio() >= DEMO_CHECKIN_ACTIVE_RATIO_MIN
    && state.noteTotal >= DEMO_CHECKIN_NOTE_TOTAL_MIN;
}

// 进度事件里的 stats：固定七个累进字段，noteDone 由四态之和派生。
function buildStats() {
  const s = state.stats;
  return {
    noteDone: noteDoneCount(),
    qualified: s.qualified,
    deviation: s.deviation,
    missed: s.missed,
    insufficient: s.insufficient,
    accuracy: calcTickAccuracy(),
    activeRatio: calcTickActiveRatio()
  };
}

/* ------------------------------------------------------------------ *
 * 六、事件通道
 * ------------------------------------------------------------------ */

function onTick(callback) {
  if (typeof callback !== 'function') {
    warnOnce('onTick:参数', 'onTick 需要函数参数，已忽略');
    return function noop() {};
  }

  // Set 天然按引用去重：同一 callback 重复订阅只保留一次。
  subscribers.add(callback);

  let active = true;
  return function unsubscribe() {
    if (!active) return;
    active = false;
    subscribers.delete(callback);
  };
}

function emit(event) {
  if (!state.emitEnabled) return;
  if (event.type === 'tick'
    && state.status !== DEMO_STATUS.RUNNING
    && state.status !== DEMO_STATUS.PAUSED) {
    return;
  }
  if (event.type === 'stage' && state.status === DEMO_STATUS.IDLE) return;

  subscribers.forEach(function (callback) {
    try {
      callback(event);
    } catch (err) {
      warnOnce('subscribe:抛错', '订阅回调抛错，已忽略该次通知');
    }
  });
}

function emitTick() {
  const stage = DEMO_STAGES[state.stageIndex];
  emit({
    type: 'tick',
    realMs: state.activeMs,
    virtualMs: state.virtualMs,
    progress: Number((state.virtualMs / DEMO_TOTAL_MS).toFixed(6)),
    stage: stage.key,
    stageText: stage.text,
    stats: buildStats()
  });
}

function emitStage(stage) {
  emit({ type: 'stage', stage: stage.key, stageText: stage.text });
  syncUi();
}

function emitFinish(summary) {
  if (state.finishedEmitted) return;
  state.finishedEmitted = true;
  emit({ type: 'finish', summary: summary });
}

/* ------------------------------------------------------------------ *
 * 七、阶段推进与判定产生
 * ------------------------------------------------------------------ */

function requestFingering() {
  safeCall('Fretboard', 'showFingering', [state.noteList], null);
}

function requestPlan() {
  if (state.planRequested) return;
  state.planRequested = true;

  const result = safeCall('Planner', 'makePlan', [state.songId, state.songLevel], null);
  const value = result.value;
  if (value
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.keys(value).length > 0) {
    state.plan = value;
  } else {
    // 计划失败一律返回 null，不用空对象冒充。
    state.plan = null;
  }
}

function requestMentor() {
  if (state.mentorRequested) return;
  state.mentorRequested = true;

  // 先放预置中文兜底，保证 finish 同步组装时 mentorReply 一定非空。
  state.mentorReply = DEMO_FALLBACK_REPLY;

  const token = state.sessionToken;
  const context = {
    demo: true,
    songId: state.songId,
    practiceSeconds: DEMO_TOTAL_MS / 1000,
    validRatio: calcActiveRatio(),
    samples: state.noteTotal,
    wrongNotes: state.stats.deviation + state.stats.missed + state.stats.insufficient
  };

  const result = safeCall('Mentor', 'ask', [DEMO_MENTOR_QUESTION, context], null);
  const value = result.value;

  // 异步结果只缓存、不等待：finish 必须同步完成，迟到的结果按会话令牌丢弃。
  if (value && typeof value.then === 'function') {
    value.then(function (reply) {
      if (token !== state.sessionToken) return;
      const text = typeof reply === 'string'
        ? reply
        : (reply && typeof reply.reply === 'string' ? reply.reply : '');
      if (text && text.trim()) {
        state.mentorReply = text;
        writeMemory('mentor', text);
      }
    }).catch(function () {
      warnOnce('Mentor.ask:异步异常', '导师建议异步返回失败，已使用预置文案');
    });
    return;
  }

  if (value && typeof value.reply === 'string' && value.reply.trim()) {
    state.mentorReply = value.reply;
  }
}

function advanceStageTo(virtualMs) {
  while (state.stageIndex < DEMO_STAGES.length - 1
    && virtualMs >= DEMO_STAGES[state.stageIndex + 1].start) {
    state.stageIndex += 1;
    const stage = DEMO_STAGES[state.stageIndex];

    if (stage.key === 'fingering') requestFingering();
    if (stage.key === 'report') {
      requestPlan();
      requestMentor();
    }

    emitStage(stage);
  }
}

function produceDueJudgements(virtualMs) {
  while (state.judgedIndex < state.script.length
    && virtualMs >= state.script[state.judgedIndex].atVirtualMs) {
    judgeOne(state.judgedIndex, false);
    state.judgedIndex += 1;
  }
}

// 单音判定：四态计数只在此处自增，避免统计散落。
function judgeOne(index, skipMark) {
  const record = state.script[index];
  if (!record) return;

  if (record.conclusion === 'qualified') state.stats.qualified += 1;
  else if (record.conclusion === 'deviation') state.stats.deviation += 1;
  else if (record.conclusion === 'missed') state.stats.missed += 1;
  else state.stats.insufficient += 1;

  writeMemory('judgements', state.script.slice(0, index + 1));
  writeMemory('stats', buildStats());

  if (!skipMark) {
    safeCall('Fretboard', 'markResult', [record.noteIndex, record.ok], null);
  }
}

/* ------------------------------------------------------------------ *
 * 八、虚拟时钟
 * ------------------------------------------------------------------ */

function onFrame(ts) {
  if (state.status !== DEMO_STATUS.RUNNING || state.ffActive) return;
  state.rafId = 0;

  if (state.lastTs === 0) {
    // 首帧或从后台恢复：只建立基准，不把这段空白算进活跃时长。
    state.lastTs = ts;
    state.lastBroadcastTs = ts - DEMO_TICK_MS;
  }

  const delta = ts - state.lastTs;
  state.lastTs = ts;
  if (Number.isFinite(delta) && delta > 0) state.activeMs += delta;

  const virtualMs = Math.min(state.activeMs * DEMO_TIME_SCALE, DEMO_TOTAL_MS);
  state.virtualMs = virtualMs;

  advanceStageTo(virtualMs);
  produceDueJudgements(virtualMs);

  if (ts - state.lastBroadcastTs >= DEMO_TICK_MS) {
    state.lastBroadcastTs = ts;
    emitTick();
  }

  syncUi();

  if (virtualMs >= DEMO_TOTAL_MS) {
    // 末帧精确收敛到常量，避免累加值停在 599,98x 导致打卡判定失败。
    state.virtualMs = DEMO_TOTAL_MS;
    finishSession('natural');
    return;
  }

  state.rafId = requestAnimationFrame(onFrame);
}

function onVisibilityChange() {
  if (state.status === DEMO_STATUS.RUNNING && document.hidden) {
    state.status = DEMO_STATUS.PAUSED;
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
    state.lastTs = 0;
    syncUi();
    return;
  }

  if (state.status === DEMO_STATUS.PAUSED && !document.hidden) {
    state.status = DEMO_STATUS.RUNNING;
    state.emitEnabled = true;
    state.lastTs = 0;
    if (!state.rafId) state.rafId = requestAnimationFrame(onFrame);
    syncUi();
  }
}

function onResize() {
  applyLayout();
}

function onOrientationChange() {
  if (state.layoutRafId) cancelAnimationFrame(state.layoutRafId);
  state.layoutRafId = requestAnimationFrame(applyLayout);
}

function bindHostEvents() {
  if (state.hostEventsBound) return;
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onOrientationChange);
  state.hostEventsBound = true;
}

function unbindHostEvents() {
  if (!state.hostEventsBound) return;
  document.removeEventListener('visibilitychange', onVisibilityChange);
  window.removeEventListener('resize', onResize);
  window.removeEventListener('orientationchange', onOrientationChange);
  state.hostEventsBound = false;
}

/* ------------------------------------------------------------------ *
 * 九、收尾、快进与摘要
 * ------------------------------------------------------------------ */

function buildSummary() {
  const s = state.stats;
  return {
    virtualMs: DEMO_TOTAL_MS,
    songId: state.songId,
    noteTotal: state.noteTotal,
    qualified: s.qualified,
    deviation: s.deviation,
    missed: s.missed,
    insufficient: s.insufficient,
    accuracy: calcAccuracy(),
    activeRatio: calcActiveRatio(),
    checkedIn: calcCheckin(),
    plan: state.plan,
    mentorReply: state.mentorReply || DEMO_FALLBACK_REPLY,
    // 第 13 字段：逐音明细，供报告与热力图消费；只暴露六个字段，不泄露内部置信度。
    judgements: state.script.slice(0, state.judgedIndex).map(function (record) {
      return {
        noteIndex: record.noteIndex,
        string: record.string,
        fret: record.fret,
        conclusion: record.conclusion,
        ok: record.ok,
        atVirtualMs: record.atVirtualMs
      };
    })
  };
}

function finishSession(reason) {
  if (state.status === DEMO_STATUS.FINISHED) return;

  // 收尾入口无条件对齐总时长（取常量，不用累加值）。
  state.virtualMs = DEMO_TOTAL_MS;

  if (state.rafId) {
    cancelAnimationFrame(state.rafId);
    state.rafId = 0;
  }
  if (state.ffRafId) {
    cancelAnimationFrame(state.ffRafId);
    state.ffRafId = 0;
  }
  state.ffActive = false;

  // 补播尚未广播的阶段，保证会话内六条阶段事件恰好各一次。
  advanceStageTo(DEMO_TOTAL_MS);

  // 补齐剩余判定：自然路径逐条补，快进路径已由分帧处理。
  while (state.judgedIndex < state.script.length) {
    judgeOne(state.judgedIndex, reason === 'fastforward');
    state.judgedIndex += 1;
  }

  requestPlan();
  requestMentor();

  const summary = buildSummary();
  // 先广播 finish（此时状态仍为 running，事件通道放行），再切换状态。
  emitFinish(summary);

  stopMedia('finish');

  state.status = DEMO_STATUS.FINISHED;
  writeMemory('session', { finished: true, reason: reason });
  syncUi();
}

function fastForward() {
  if (state.status !== DEMO_STATUS.RUNNING && state.status !== DEMO_STATUS.PAUSED) {
    warnOnce('fastForward:状态', '当前状态不可快进');
    return;
  }
  if (state.ffActive) return;

  state.ffActive = true;
  if (state.rafId) {
    cancelAnimationFrame(state.rafId);
    state.rafId = 0;
  }

  const remaining = state.script.length - state.judgedIndex;
  state.ffSkipMark = remaining > DEMO_FASTFORWARD_ANIM_LIMIT;
  if (state.ffSkipMark) {
    // 原文全等、无模块前缀：异常大批量时跳过逐音高亮，只做统计。
    console.warn('演示快进批量统计：剩余 ' + remaining + ' 音');
  }

  state.ffStart = performance.now();
  state.ffRafId = requestAnimationFrame(ffStep);
}

function ffStep() {
  state.ffRafId = 0;
  if (!state.ffActive) return;

  let processed = 0;
  while (state.judgedIndex < state.script.length
    && processed < DEMO_FASTFORWARD_FRAME_NOTES) {
    judgeOne(state.judgedIndex, state.ffSkipMark);
    state.judgedIndex += 1;
    processed += 1;
  }

  // 按处理进度推进虚拟时间，让阶段字幕与统计同步前进。
  const total = state.script.length;
  const ratio = total > 0 ? state.judgedIndex / total : 1;
  const detectStart = DEMO_STAGES[2].start;
  const detectSpan = DEMO_STAGES[2].end - detectStart;
  const progressed = detectStart + detectSpan * Math.min(1, ratio);
  if (progressed > state.virtualMs) state.virtualMs = progressed;

  advanceStageTo(state.virtualMs);

  const now = performance.now();
  if (now - state.lastBroadcastTs >= DEMO_TICK_MS) {
    state.lastBroadcastTs = now;
    emitTick();
  }
  syncUi();

  const elapsed = now - state.ffStart;
  const hasRemaining = state.judgedIndex < state.script.length;

  if (hasRemaining && elapsed >= DEMO_FASTFORWARD_BUDGET_MS) {
    // 预算耗尽时在本次快进内同步补齐全部剩余判定，绝不截断。
    while (state.judgedIndex < state.script.length) {
      judgeOne(state.judgedIndex, state.ffSkipMark);
      state.judgedIndex += 1;
    }
    finishFastForward();
    return;
  }

  if (!hasRemaining) {
    finishFastForward();
    return;
  }

  state.ffRafId = requestAnimationFrame(ffStep);
}

function finishFastForward() {
  if (!state.ffActive) return;
  state.ffActive = false;
  state.activeMs = DEMO_TOTAL_MS / DEMO_TIME_SCALE;
  state.virtualMs = DEMO_TOTAL_MS;
  finishSession('fastforward');
}

/* ------------------------------------------------------------------ *
 * 十、音频与节拍
 * ------------------------------------------------------------------ */

function playSynthBeep() {
  try {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) {
      warnOnce('AudioContext:缺失', '浏览器不支持音频合成，演示静默继续');
      return;
    }
    if (!state.audioCtx) state.audioCtx = new AudioCtor();
    const ctx = state.audioCtx;
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      const resumed = ctx.resume();
      if (resumed && typeof resumed.catch === 'function') {
        resumed.catch(function () {});
      }
    }
    const now = ctx.currentTime;
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.value = 880;
    gain.gain.setValueAtTime(0.05, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.12);
    oscillator.connect(gain);
    gain.connect(ctx.destination);
    oscillator.start(0);
    oscillator.stop(now + 0.12);
  } catch (err) {
    warnOnce('AudioContext:合成失败', '合成提示音失败，演示静默继续');
  }
}

function onPlayRejected() {
  warnOnce('Audio:播放失败', '示范音频无法播放，已改用合成提示音');
  playSynthBeep();
}

function startAudioAndRhythm() {
  const tunerResult = safeCall('Tuner', 'start', ['sim'], null);
  if (tunerResult.ok) state.tunerStarted = true;

  if (state.bpm !== null && state.timeSig !== null) {
    const metronomeResult = safeCall('Metronome', 'start', [state.bpm, state.timeSig], null);
    if (metronomeResult.ok) state.metronomeStarted = true;
  } else {
    warnOnce('Metronome.start:参数', '缺少有效 BPM 或拍号，已跳过节拍器');
  }

  if (!state.audio) {
    try {
      state.audio = new Audio(DEMO_AUDIO_SRC);
      state.audio.loop = true;
      state.audio.volume = DEMO_AUDIO_VOLUME;
    } catch (err) {
      state.audio = null;
      warnOnce('Audio:创建失败', '示范音频不可用，已改用合成提示音');
      playSynthBeep();
      return;
    }
  }

  // play() 必须紧贴用户手势的同步调用栈，前后不得出现 await 或 then。
  try {
    const playing = state.audio.play();
    if (playing && typeof playing.catch === 'function') {
      playing.catch(function () {
        onPlayRejected();
      });
    }
  } catch (err) {
    onPlayRejected();
  }
}

function stopMedia(reason) {
  if (state.audio) {
    try {
      state.audio.pause();
      state.audio.currentTime = 0;
      if (reason === 'exit') {
        state.audio.src = '';
      }
    } catch (err) {
      warnOnce('Audio:停止失败', '音频停止异常，已忽略');
    }
  }

  if (state.metronomeStarted) {
    safeCall('Metronome', 'stop', [], null);
    state.metronomeStarted = false;
  }

  if (state.tunerStarted) {
    safeCall('Tuner', 'stop', [], null);
    state.tunerStarted = false;
  }
}

/* ------------------------------------------------------------------ *
 * 十一、浮层视图（全部动态创建，样式只作用于 .demo- 前缀）
 * ------------------------------------------------------------------ */

const DEMO_CSS = [
  '.demo-root{position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483000;pointer-events:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#F2F5FA;}',
  '.demo-mask{position:absolute;left:0;top:0;right:0;bottom:0;pointer-events:none;background:transparent;}',
  '.demo-panel{position:absolute;right:16px;bottom:16px;width:320px;max-width:calc(100vw - 32px);box-sizing:border-box;pointer-events:auto;background:rgba(18,22,30,0.74);-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);border:1px solid rgba(255,255,255,0.16);border-radius:14px;box-shadow:0 8px 28px rgba(0,0,0,0.32);overflow:hidden;}',
  '.demo-panel__head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:44px;padding:0 12px;}',
  '.demo-title{margin:0;font-size:15px;font-weight:600;line-height:1.3;letter-spacing:0.2px;}',
  '.demo-panel__toggle{display:none;align-items:center;justify-content:center;min-width:44px;min-height:44px;padding:0 10px;box-sizing:border-box;border:1px solid rgba(255,255,255,0.22);border-radius:10px;background:rgba(255,255,255,0.10);color:#F2F5FA;font-size:14px;touch-action:manipulation;cursor:pointer;}',
  '.demo-panel__body{padding:0 12px 12px;max-height:56vh;overflow-y:auto;}',
  '.demo-stage{margin:0 0 8px;font-size:15px;font-weight:600;color:#9BE7C4;}',
  '.demo-progress{height:8px;border-radius:999px;background:rgba(255,255,255,0.16);overflow:hidden;}',
  '.demo-progress__bar{height:100%;width:0%;border-radius:999px;background:linear-gradient(90deg,#4CC38A,#7CE0A8);transition:width 0.12s linear;}',
  '.demo-stats{display:flex;gap:8px;margin:10px 0 0;padding:0;list-style:none;}',
  '.demo-stats__item{flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:2px;padding:6px 8px;box-sizing:border-box;border-radius:10px;background:rgba(255,255,255,0.08);}',
  '.demo-stats__label{font-size:12px;color:rgba(242,245,250,0.72);}',
  '.demo-stats__value{font-size:14px;font-weight:600;white-space:nowrap;}',
  '.demo-actions{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;}',
  '.demo-btn{flex:1 1 0;min-width:44px;min-height:44px;padding:0 10px;box-sizing:border-box;border:1px solid rgba(255,255,255,0.22);border-radius:10px;background:rgba(255,255,255,0.12);color:#F2F5FA;font-size:14px;line-height:1.2;white-space:nowrap;touch-action:manipulation;cursor:pointer;}',
  '.demo-btn--primary{background:#2FBF7C;border-color:#2FBF7C;color:#08251A;font-weight:600;}',
  '.demo-btn:disabled{opacity:0.45;cursor:default;}',
  '@media (max-width:768px){',
  '.demo-panel{left:0;right:0;bottom:0;width:100%;max-width:none;border-radius:14px 14px 0 0;padding-bottom:calc(4px + env(safe-area-inset-bottom,0px));}',
  '.demo-panel__toggle{display:inline-flex;}',
  '.demo-panel[data-collapsed="true"] .demo-panel__body{display:none;}',
  '.demo-panel__body{max-height:52vh;}',
  '.demo-actions{flex-wrap:nowrap;}',
  '.demo-btn{flex:1 1 0;}',
  '}'
].join('');

function injectStyles() {
  if (state.styleEl) return;
  const style = document.createElement('style');
  style.id = 'demo-style';
  style.textContent = DEMO_CSS;
  document.head.appendChild(style);
  state.styleEl = style;
}

function buildStatItem(label) {
  const item = document.createElement('li');
  item.className = 'demo-stats__item';
  const labelEl = document.createElement('span');
  labelEl.className = 'demo-stats__label';
  labelEl.textContent = label;
  const valueEl = document.createElement('span');
  valueEl.className = 'demo-stats__value';
  valueEl.textContent = '--';
  item.appendChild(labelEl);
  item.appendChild(valueEl);
  return { item: item, value: valueEl };
}

// 按钮同时接管 click 与 touchend，touchend 需阻止后续重复 click。
function bindAction(button, handler) {
  let lastTouchAt = 0;
  button.addEventListener('touchend', function (event) {
    lastTouchAt = Date.now();
    event.preventDefault();
    handler();
  }, { passive: false });
  button.addEventListener('click', function () {
    if (Date.now() - lastTouchAt < 400) return;
    handler();
  });
}

function mountOverlay() {
  if (state.rootEl) return;
  if (!document.body) return;

  const root = document.createElement('div');
  root.className = 'demo-root';
  root.dataset.layout = 'desktop';
  root.dataset.state = state.status;

  const mask = document.createElement('div');
  mask.className = 'demo-mask';

  const panel = document.createElement('section');
  panel.className = 'demo-panel';
  panel.dataset.collapsed = state.collapsed ? 'true' : 'false';

  const head = document.createElement('header');
  head.className = 'demo-panel__head';

  const title = document.createElement('h2');
  title.className = 'demo-title';
  title.textContent = '演示模式 · 6× 时间压缩 · 数据隔离';

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'demo-panel__toggle';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.textContent = '展开';
  toggle.addEventListener('click', function () {
    toggleCollapse();
  });

  head.appendChild(title);
  head.appendChild(toggle);

  const body = document.createElement('div');
  body.className = 'demo-panel__body';

  const stage = document.createElement('p');
  stage.className = 'demo-stage';
  stage.setAttribute('aria-live', 'polite');
  stage.textContent = DEMO_STAGES[0].text;

  const progress = document.createElement('div');
  progress.className = 'demo-progress';
  const bar = document.createElement('div');
  bar.className = 'demo-progress__bar';
  progress.appendChild(bar);

  const stats = document.createElement('ul');
  stats.className = 'demo-stats';
  const durationItem = buildStatItem('虚拟时长');
  const noteItem = buildStatItem('已判音');
  const accuracyItem = buildStatItem('正确率');
  stats.appendChild(durationItem.item);
  stats.appendChild(noteItem.item);
  stats.appendChild(accuracyItem.item);

  const actions = document.createElement('div');
  actions.className = 'demo-actions';

  const startButton = document.createElement('button');
  startButton.type = 'button';
  startButton.className = 'demo-btn demo-btn--primary';
  startButton.textContent = '开始演示';

  const fastForwardButton = document.createElement('button');
  fastForwardButton.type = 'button';
  fastForwardButton.className = 'demo-btn';
  fastForwardButton.textContent = '快进到结尾';

  const exitButton = document.createElement('button');
  exitButton.type = 'button';
  exitButton.className = 'demo-btn';
  exitButton.textContent = '退出演示';

  bindAction(startButton, function () { enter(); });
  bindAction(fastForwardButton, function () { fastForward(); });
  bindAction(exitButton, function () { exit(); });

  actions.appendChild(startButton);
  actions.appendChild(fastForwardButton);
  actions.appendChild(exitButton);

  body.appendChild(stage);
  body.appendChild(progress);
  body.appendChild(stats);
  body.appendChild(actions);

  panel.appendChild(head);
  panel.appendChild(body);
  root.appendChild(mask);
  root.appendChild(panel);
  document.body.appendChild(root);

  state.rootEl = root;
  state.panelEl = panel;
  state.ui = {
    stage: stage,
    bar: bar,
    durationValue: durationItem.value,
    noteValue: noteItem.value,
    accuracyValue: accuracyItem.value,
    toggle: toggle,
    startButton: startButton,
    fastForwardButton: fastForwardButton,
    exitButton: exitButton
  };
}

function applyLayout() {
  if (!state.rootEl) return;
  const isMobile = window.innerWidth <= DEMO_MOBILE_MAX_WIDTH;
  state.rootEl.dataset.layout = isMobile ? 'mobile' : 'desktop';

  if (state.panelEl) {
    // 桌面端不进入收起态；移动端按用户选择回填。
    if (isMobile) {
      state.panelEl.dataset.collapsed = state.collapsed ? 'true' : 'false';
    } else {
      delete state.panelEl.dataset.collapsed;
    }
  }

  if (state.ui && state.ui.toggle) {
    state.ui.toggle.setAttribute('aria-expanded', (!isMobile || !state.collapsed) ? 'true' : 'false');
    state.ui.toggle.textContent = (!isMobile || !state.collapsed) ? '收起' : '展开';
  }

  syncUi();
}

function toggleCollapse() {
  if (!state.rootEl || state.rootEl.dataset.layout !== 'mobile') return;
  state.collapsed = !state.collapsed;
  applyLayout();
}

function setTextIfChanged(element, text) {
  if (element && element.textContent !== text) element.textContent = text;
}

function syncUi() {
  if (!state.rootEl || !state.ui) return;
  state.rootEl.dataset.state = state.status;

  const stage = DEMO_STAGES[state.stageIndex];
  setTextIfChanged(state.ui.stage, stage.text);

  const progressPct = (state.virtualMs / DEMO_TOTAL_MS) * 100;
  const progressText = progressPct.toFixed(2) + '%';
  if (state.ui.bar.style.width !== progressText) state.ui.bar.style.width = progressText;

  const s = state.stats;
  const noteDone = s.qualified + s.deviation + s.missed + s.insufficient;
  setTextIfChanged(state.ui.durationValue, (state.virtualMs / 1000).toFixed(1) + 's');
  setTextIfChanged(state.ui.noteValue, noteDone + ' / ' + state.noteTotal);
  setTextIfChanged(state.ui.accuracyValue, (calcTickAccuracy() * 100).toFixed(1) + '%');

  const canFastForward = state.status === DEMO_STATUS.RUNNING
    || state.status === DEMO_STATUS.PAUSED;
  const shouldDisableFastForward = !canFastForward;
  if (state.ui.fastForwardButton.disabled !== shouldDisableFastForward) {
    state.ui.fastForwardButton.disabled = shouldDisableFastForward;
  }
}

/* ------------------------------------------------------------------ *
 * 十二、生命周期：enter / exit
 * ------------------------------------------------------------------ */

function enter() {
  // running 时幂等早退：不重复建 DOM、不重复启动时钟、不重置统计。
  if (state.status === DEMO_STATUS.RUNNING) return;

  if (state.status === DEMO_STATUS.PAUSED) {
    state.status = DEMO_STATUS.RUNNING;
    state.emitEnabled = true;
    state.lastTs = 0;
    if (!state.rafId) state.rafId = requestAnimationFrame(onFrame);
    syncUi();
    return;
  }

  // idle 与 finished 共用同一套新局初始化（finished 时不重建 DOM）。
  state.status = DEMO_STATUS.RUNNING;
  state.emitEnabled = true;
  state.sessionToken += 1;
  state.activeMs = 0;
  state.virtualMs = 0;
  state.lastTs = 0;
  state.lastBroadcastTs = 0;
  state.stageIndex = 0;
  state.judgedIndex = 0;
  state.stats = { qualified: 0, deviation: 0, missed: 0, insufficient: 0 };
  state.plan = null;
  state.mentorReply = null;
  state.planRequested = false;
  state.mentorRequested = false;
  state.finishedEmitted = false;
  state.ffActive = false;
  state.ffSkipMark = false;
  state.lastUi = null;
  clearMemory();

  loadChart();
  // 目标音数取真实谱音数（闷音已过滤），上限 60；不设下限、不做循环补齐。
  const pool = buildTargetPool(state.noteList);
  state.noteTotal = Math.min(pool.length, DEMO_NOTE_MAX);
  state.script = prepareScript(pool, state.noteList);

  writeMemory('session', { startedAt: performance.now(), songId: state.songId });
  writeMemory('config', {
    songId: state.songId,
    level: state.songLevel,
    bpm: state.bpm,
    timeSig: state.timeSig,
    noteTotal: state.noteTotal
  });
  writeMemory('script', state.script);

  injectStyles();
  mountOverlay();
  applyLayout();
  bindHostEvents();

  // 音频与节拍必须在点击手势的同步调用栈内启动。
  startAudioAndRhythm();

  emitStage(DEMO_STAGES[0]);
  syncUi();

  if (!state.rafId) state.rafId = requestAnimationFrame(onFrame);
}

function exit() {
  // 幂等早退：未进入或已清理干净时不做任何事。
  if (state.status === DEMO_STATUS.IDLE
    && !state.rootEl
    && !state.audio
    && state.memory.size === 0) {
    return;
  }

  // 先断开广播与后续异步回写，再拆资源。
  state.status = DEMO_STATUS.IDLE;
  state.emitEnabled = false;
  state.sessionToken += 1;

  if (state.rafId) {
    cancelAnimationFrame(state.rafId);
    state.rafId = 0;
  }
  if (state.ffRafId) {
    cancelAnimationFrame(state.ffRafId);
    state.ffRafId = 0;
  }
  if (state.layoutRafId) {
    cancelAnimationFrame(state.layoutRafId);
    state.layoutRafId = 0;
  }
  state.ffActive = false;

  unbindHostEvents();
  stopMedia('exit');

  if (state.audio) {
    try {
      state.audio.pause();
      state.audio.currentTime = 0;
      state.audio.src = '';
    } catch (err) {
      warnOnce('Audio:清理失败', '音频清理异常，已忽略');
    }
    state.audio = null;
  }

  if (state.audioCtx) {
    try {
      const closed = state.audioCtx.close();
      if (closed && typeof closed.catch === 'function') closed.catch(function () {});
    } catch (err) {
      // 关闭失败不影响清理
    }
    state.audioCtx = null;
  }

  if (state.rootEl && state.rootEl.parentNode) {
    state.rootEl.parentNode.removeChild(state.rootEl);
  }
  state.rootEl = null;
  state.panelEl = null;
  state.ui = null;

  if (state.styleEl && state.styleEl.parentNode) {
    state.styleEl.parentNode.removeChild(state.styleEl);
  }
  state.styleEl = null;

  clearMemory();

  state.activeMs = 0;
  state.virtualMs = 0;
  state.lastTs = 0;
  state.lastBroadcastTs = 0;
  state.stats = { qualified: 0, deviation: 0, missed: 0, insufficient: 0 };
  state.judgedIndex = 0;
  state.stageIndex = 0;
  state.finishedEmitted = false;
  state.plan = null;
  state.mentorReply = null;
  state.planRequested = false;
  state.mentorRequested = false;
  state.metronomeStarted = false;
  state.tunerStarted = false;
  state.collapsed = true;
  state.lastUi = null;
  state.warningKeys.clear();
  state.noteList = [];
  state.script = [];
  state.noteTotal = 0;
  state.songId = '';
  state.songLevel = 1;
  state.bpm = null;
  state.timeSig = null;
  state.ffSkipMark = false;

  // 订阅表刻意不清空：退出后订阅仍对下一次 enter 有效。
}

/* ------------------------------------------------------------------ *
 * 十三、对外命名空间（唯一挂载点，仅三个成员）
 * ------------------------------------------------------------------ */

window.Demo = {
  enter: enter,
  exit: exit,
  onTick: onTick
};