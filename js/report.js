/*
 * 指弹吉他 AI 陪练 —— 错音热力图与复盘报告（js/report.js）
 *
 * 职责：把一次或多次练习记录聚合为复盘摘要，并渲染 6 弦 × 品位热力图、
 * 时间轴热力条与复盘报告卡片。
 *
 * 边界：
 * - 单文件原生 ES Module，无 import、无第三方依赖、无构建工具；
 * - 业务数据只经 window.Storage.loadRecords / getWeeklyReport 读取，
 *   不直接读写 localStorage，不感知演示态前缀；
 * - AI 建议只调用 window.Mentor.ask，不自行实现网络请求与超时控制；
 * - 样式全部使用 rc- 前缀，自建 DOM、自注入 <style>，不依赖外部 CSS；
 * - 内部变量与函数全部留在模块作用域，只对外暴露 window.Report。
 *
 * 风险与降级说明：
 * - 记录字段缺失、类型异常一律按 0 或空数组兜底，渲染不中断、不抛异常；
 * - window.Storage 不可用或返回空时显示空数据文案，不绘制空图；
 * - window.Mentor 不可用、返回空或超时抛出时保留离线建议，并提示
 *   「AI 建议暂不可用，已显示离线复盘」，不影响报告主体；
 * - 周报数据结构不受控，按常见字段名做多形态兼容，取不到就隐藏该区；
 * - 演示态隔离由 Storage 透明处理，本文件不引用 Demo、不读系统时钟、
 *   不做加速换算，只按 startedAt / durationSec 做真实计算。
 *
 * TODO（待总装确认）：window.Report 的 build / render / destroy 三个入口
 * 与 options 字段尚未进入冻结表，需总装公示；达标阈值、分档色值、
 * 薄弱点数量等口径全部集中在文件顶部常量，若总装调整口径，只改常量即可。
 */

// ==================== 一、可调默认值（口径集中定义，改值只改这里） ====================

// 判定样本阈值：非闷音音符数低于该值，热力图不分档，整图只使用一种中性单色
const RC_JUDGE_MIN = 20;

// 达标口径：时长下限（秒）、有效发声占比下限；判定样本下限复用 RC_JUDGE_MIN
const RC_PASS_DURATION_SEC = 600;
const RC_PASS_ACTIVE_RATIO = 0.40;

// 热力图默认最大品位：0 为空弦，默认列数 12（品位 0–11）
const RC_DEFAULT_MAX_FRET = 11;

// 时间轴色带最多分段数
const RC_TIMELINE_MAX_SEGMENTS = 16;

// 薄弱点展示数量
const RC_WEAK_TOP = 3;
const RC_WEAK_BEATS_TOP = 3;

// 离线建议条数区间
const RC_ADVICE_MIN = 3;
const RC_ADVICE_MAX = 5;

// 表格与画布尺寸（像素，均为逻辑坐标，不受 devicePixelRatio 影响）
const RC_LABEL_WIDTH = 30;
const RC_HEAD_HEIGHT = 24;
// 视觉格高 28px；44px 命中区由 rcHitCell 向外扩边（每边 8px）
const RC_CELL_HEIGHT = 28;
// 视觉格宽固定 28px：12 列共 336px，超出容器时只允许指板容器横向滑动
const RC_CELL_MIN_WIDTH = 28;
const RC_CELL_MAX_WIDTH = 28;
const RC_TIMELINE_HEIGHT = 44;

// 颜色唯一来源：档位、四类结论、周视图、图例全部从这里取值，
// CSS 中不再重复写任何档位色值，避免样式与 JS 映射表漂移。
const RC_PALETTE = Object.freeze({
  green: '#3FA96B',
  yellow: '#D9A32B',
  orange: '#E07B39',
  red: '#B71C1C',
  gray: '#8A94A6',
  neutral: '#E9EDF2',
  edge: '#cfd8dc',
  blank: '#f5f7f9',
  ink: '#1F2329',
  white: '#ffffff',
  darkInk: '#3e2a00',
  focus: '#1565c0'
});

// 错音率四档：≤0.15 绿、≤0.35 黄、≤0.60 橙、>0.60 红
// 按档指定格内文字色：红档用白字，其余档统一用深墨色
const RC_LEVELS = Object.freeze([
  Object.freeze({ level: 'L0', max: 0.15, main: RC_PALETTE.green, ink: RC_PALETTE.ink, label: '错音率 ≤ 15%' }),
  Object.freeze({ level: 'L1', max: 0.35, main: RC_PALETTE.yellow, ink: RC_PALETTE.ink, label: '错音率 ≤ 35%' }),
  Object.freeze({ level: 'L2', max: 0.60, main: RC_PALETTE.orange, ink: RC_PALETTE.ink, label: '错音率 ≤ 60%' }),
  Object.freeze({ level: 'L3', max: 1.00, main: RC_PALETTE.red, ink: RC_PALETTE.white, label: '错音率 > 60%' })
]);

// 判定样本不足 20 个时使用的唯一中性单色（口径硬性要求，不得分档）
const RC_SINGLE = Object.freeze({
  level: 'MONO',
  main: RC_PALETTE.gray,
  ink: RC_PALETTE.ink,
  label: '单色（判定样本 < 20）'
});

// 判定结论固定四种，顺序即占比条与「四类结论 x/x/x/x」的顺序
const RC_RESULT_KEYS = Object.freeze(['qualified', 'deviation', 'missed', 'insufficient']);
const RC_RESULT_META = Object.freeze({
  qualified: Object.freeze({ label: '合格', color: RC_PALETTE.green }),
  deviation: Object.freeze({ label: '偏差', color: RC_PALETTE.orange }),
  missed: Object.freeze({ label: '漏音', color: RC_PALETTE.red }),
  insufficient: Object.freeze({ label: '样本不足', color: RC_PALETTE.gray })
});

// 薄弱点文案专用中文映射：mainError 保留英文枚举，展示只走本表
const RC_MAIN_ERROR_TEXT = Object.freeze({
  deviation: '音高偏差',
  missed: '漏音'
});

// 固定文案（验收按原文比对，禁止改动）
const RC_EMPTY_TEXT = '还没有练习记录，先去练一段吧';
const RC_AI_FALLBACK_TEXT = 'AI 建议暂不可用，已显示离线复盘';
const RC_AI_QUESTION = '请根据这份练习复盘数据，给出 3 条具体可执行的练习建议。';

// 样式 id 固定，保证重复渲染只注入一份样式
const RC_STYLE_ID = 'rc-report-style';

// ==================== 二、模块私有状态（一律不挂 window） ====================

// 容器元素 → 渲染实例；同一容器重复渲染时先销毁旧实例
const RC_INSTANCES = new Map();

// ==================== 三、基础工具（字段容错、格式化） ====================

// 控制台告警：统一中文前缀，异常不向调用方抛出
function rcWarn(message) {
  try {
    console.warn('[report] ' + message);
  } catch (err) {
    // 控制台不可用时静默，不影响页面
  }
}

// 有限数容错：接受数字或数字字符串，其余返回 null
function rcToNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

// 整数容错：只接受整数或纯整数字符串，其余返回 null
function rcToInteger(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

// 把任意比例限制在 0–1，非法值按 0 处理
function rcClamp01(value) {
  const number = rcToNumber(value);
  if (number === null) return 0;
  return Math.max(0, Math.min(1, number));
}

// 百分比文案，保留 1 位小数
function rcPercent(rate) {
  return (rcClamp01(rate) * 100).toFixed(1) + '%';
}

// 时长格式化：mm:ss，超过一小时也按分钟累计（如 75:30）
function rcFormatDuration(seconds) {
  const total = Math.max(0, Math.floor(rcToNumber(seconds) === null ? 0 : rcToNumber(seconds)));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return String(minutes).padStart(2, '0') + ':' + String(rest).padStart(2, '0');
}

// 时间戳格式化：YYYY-MM-DD HH:mm，异常值返回空串
function rcFormatDate(ms) {
  const value = rcToNumber(ms);
  if (value === null || value <= 0) return '';
  try {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (number) => String(number).padStart(2, '0');
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
      + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  } catch (err) {
    return '';
  }
}

// 节拍格式化：整数直接显示，小数保留 1 位
function rcFormatBeat(beat) {
  const value = rcToNumber(beat);
  if (value === null) return '0';
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

// 判定结论归一：只接受四种固定值，其余一律按样本不足兜底
function rcNormalizeResult(value) {
  if (typeof value !== 'string') return 'insufficient';
  const key = value.trim().toLowerCase();
  return RC_RESULT_KEYS.indexOf(key) >= 0 ? key : 'insufficient';
}

// 错音率查档
function rcLevelOf(rate) {
  const safe = rcClamp01(rate);
  for (let i = 0; i < RC_LEVELS.length; i += 1) {
    if (safe <= RC_LEVELS[i].max) return RC_LEVELS[i];
  }
  return RC_LEVELS[RC_LEVELS.length - 1];
}

// 某聚合组的主要错误类型：偏差与漏音取数量多者，相等时优先偏差
function rcMainError(group) {
  const deviation = rcToNumber(group && group.deviation) || 0;
  const missed = rcToNumber(group && group.missed) || 0;
  if (deviation >= missed && deviation > 0) return 'deviation';
  if (missed > 0) return 'missed';
  return 'insufficient';
}

function rcCreate(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function rcResolveContainer(container) {
  if (typeof container === 'string') {
    try {
      return document.getElementById(container) || null;
    } catch (err) {
      return null;
    }
  }
  return container && container.nodeType === 1 ? container : null;
}

function rcIsMobile() {
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(max-width: 767px)').matches;
    }
    return typeof window !== 'undefined' && window.innerWidth < 768;
  } catch (err) {
    return false;
  }
}

function rcGetStorage() {
  try {
    return typeof window !== 'undefined' && window.Storage ? window.Storage : null;
  } catch (err) {
    return null;
  }
}

function rcGetMentor() {
  try {
    const mentor = typeof window !== 'undefined' ? window.Mentor : null;
    return mentor && typeof mentor.ask === 'function' ? mentor : null;
  } catch (err) {
    return null;
  }
}

function rcLoadRecords() {
  const storage = rcGetStorage();
  if (!storage || typeof storage.loadRecords !== 'function') return [];
  try {
    const list = storage.loadRecords();
    return Array.isArray(list) ? list.filter((item) => item && typeof item === 'object') : [];
  } catch (err) {
    rcWarn('读取练习记录失败，已按空数据处理');
    return [];
  }
}

function rcLoadWeekly() {
  const storage = rcGetStorage();
  if (!storage || typeof storage.getWeeklyReport !== 'function') return null;
  try {
    return storage.getWeeklyReport();
  } catch (err) {
    rcWarn('读取周报失败，已隐藏周视图');
    return null;
  }
}

// 高清屏适配：devicePixelRatio 限制在 1–3，避免超大画布
function rcDpr() {
  const ratio = typeof window !== 'undefined' ? rcToNumber(window.devicePixelRatio) : null;
  if (ratio === null) return 1;
  return Math.max(1, Math.min(3, ratio));
}

function rcNormalizeOptions(options) {
  const source = options && typeof options === 'object' ? options : {};
  const maxFretRaw = rcToInteger(source.maxFret);
  const maxFret = maxFretRaw === null
    ? RC_DEFAULT_MAX_FRET
    : Math.max(0, Math.min(24, maxFretRaw));
  return {
    title: typeof source.title === 'string' && source.title.trim() ? source.title.trim() : '练习复盘',
    maxFret: maxFret,
    showWeekly: source.showWeekly === false ? false : true,
    showAiButton: source.showAiButton === false ? false : true
  };
}

// ==================== 四、数据聚合（纯函数，不碰 DOM） ====================

function rcCreateGroup(seed) {
  return {
    string: seed.string,
    fret: seed.fret,
    beat: seed.beat,
    judged: 0,
    qualified: 0,
    deviation: 0,
    missed: 0,
    insufficient: 0,
    errors: 0,
    beats: []
  };
}

// 解析全部记录：字段缺失/格式异常一律兜底，不抛异常
function rcAnalyze(records) {
  const analysis = {
    totalNotes: 0,
    judgedNotes: 0,
    qualified: 0,
    deviation: 0,
    missed: 0,
    insufficient: 0,
    mutedCount: 0,
    durationSec: 0,
    latestStartedAt: 0,
    positions: new Map(),
    beatGroups: new Map(),
    points: []
  };

  const list = Array.isArray(records) ? records : [];
  list.forEach((record) => {
    if (!record || typeof record !== 'object') return;

    const duration = rcToNumber(record.durationSec);
    if (duration !== null && duration > 0) analysis.durationSec += duration;

    const startedAt = rcToNumber(record.startedAt);
    if (startedAt !== null && startedAt > analysis.latestStartedAt) analysis.latestStartedAt = startedAt;

    const notes = Array.isArray(record.notes) ? record.notes : [];
    notes.forEach((raw) => {
      if (!raw || typeof raw !== 'object') return;

      // 闷音判定：muted 为 true，或谱面品位写作小写/大写 x
      const fretText = typeof raw.fret === 'string' ? raw.fret.trim().toLowerCase() : '';
      const isMuted = raw.muted === true || fretText === 'x';
      if (isMuted) {
        analysis.mutedCount += 1;
        return;
      }
      // 目标音总数只统计非闷音音符，与 judgedNotes 恒等
      analysis.totalNotes += 1;

      const result = rcNormalizeResult(raw.result);
      analysis.judgedNotes += 1;
      analysis[result] += 1;

      const stringNo = rcToInteger(raw.string);
      const fret = rcToInteger(raw.fret);
      const beat = rcToNumber(raw.beat);
      const validPosition = stringNo !== null && stringNo >= 1 && stringNo <= 6
        && fret !== null && fret >= 0 && fret <= 24;
      const validBeat = beat !== null && beat >= 0;

      if (validPosition) {
        const key = stringNo + '|' + fret;
        let group = analysis.positions.get(key);
        if (!group) {
          group = rcCreateGroup({ string: stringNo, fret: fret, beat: null });
          analysis.positions.set(key, group);
        }
        group.judged += 1;
        group[result] += 1;
        if (result === 'deviation' || result === 'missed') group.errors += 1;
        if (validBeat) group.beats.push(beat);
      }

      if (validBeat) {
        let beatGroup = analysis.beatGroups.get(beat);
        if (!beatGroup) {
          beatGroup = rcCreateGroup({ string: null, fret: null, beat: beat });
          analysis.beatGroups.set(beat, beatGroup);
        }
        beatGroup.judged += 1;
        beatGroup[result] += 1;
        if (result === 'deviation' || result === 'missed') beatGroup.errors += 1;
      }

      if (validPosition && validBeat) {
        analysis.points.push({
          string: stringNo,
          fret: fret,
          beat: beat,
          result: result,
          error: result === 'deviation' || result === 'missed'
        });
      }
    });
  });

  return analysis;
}

function rcComparePositionWeak(a, b) {
  if (b.errorRate !== a.errorRate) return b.errorRate - a.errorRate;
  if (b.count !== a.count) return b.count - a.count;
  if (a.string !== b.string) return a.string - b.string;
  return a.fret - b.fret;
}

function rcCompareBeatWeak(a, b) {
  if (b.errorRate !== a.errorRate) return b.errorRate - a.errorRate;
  if (b.count !== a.count) return b.count - a.count;
  return a.beat - b.beat;
}

// 薄弱把位：按 (弦, 品) 聚合错音率，降序取前三
function rcBuildWeakPositions(analysis) {
  const list = [];
  analysis.positions.forEach((group) => {
    if (group.errors <= 0) return;
    list.push({
      string: group.string,
      fret: group.fret,
      count: group.errors,
      judged: group.judged,
      errorRate: group.judged > 0 ? group.errors / group.judged : 0,
      mainError: rcMainError(group)
    });
  });
  return list.sort(rcComparePositionWeak).slice(0, RC_WEAK_TOP);
}

// 薄弱拍位：按 beat 聚合错音率，降序取前三
function rcBuildWeakBeats(analysis) {
  const list = [];
  analysis.beatGroups.forEach((group) => {
    if (group.errors <= 0) return;
    list.push({
      beat: group.beat,
      count: group.errors,
      judged: group.judged,
      errorRate: group.judged > 0 ? group.errors / group.judged : 0,
      mainError: rcMainError(group)
    });
  });
  return list.sort(rcCompareBeatWeak).slice(0, RC_WEAK_BEATS_TOP);
}

// 离线建议：3–5 条中文文本，只输出文案，不改任何全局常量
function rcBuildAdvice(analysis, weakPositions, passed, activeRatio) {
  const tips = [];
  const top = weakPositions[0];

  if (top) {
    tips.push(top.string + ' 弦 ' + top.fret + ' 品错音集中，建议降速慢练并单独循环该把位');
  } else if (analysis.judgedNotes > 0) {
    tips.push('本次没有集中的错音把位，建议保持当前速度完整连弹一遍巩固');
  }

  if (analysis.missed > 0 && analysis.missed >= analysis.deviation) {
    tips.push('漏音 ' + analysis.missed + ' 个，建议检查右手拨弦力度与左手按弦是否压实');
  } else if (analysis.deviation > 0) {
    tips.push('偏差音 ' + analysis.deviation + ' 个，建议放慢速度逐音对音，按弦位置尽量靠近品丝');
  }

  if (analysis.durationSec < RC_PASS_DURATION_SEC) {
    tips.push('本次练习 ' + rcFormatDuration(analysis.durationSec) + '，未满 10 分钟，建议补足完整练习时长');
  }

  if (analysis.judgedNotes < RC_JUDGE_MIN) {
    tips.push('判定样本只有 ' + analysis.judgedNotes + ' 个，建议完整弹完段落以获取更多判定样本');
  }

  if (activeRatio < RC_PASS_ACTIVE_RATIO) {
    tips.push('有效发声占比偏低，建议先降低速度，保证每个音都能清晰发声');
  }

  const general = [
    '练习前先慢速热身两分钟，再进入正式曲目',
    '每天固定时段练习，比一次练很久更容易形成肌肉记忆'
  ];
  for (let i = 0; i < general.length && tips.length < RC_ADVICE_MIN; i += 1) {
    tips.push(general[i]);
  }
  if (passed && tips.length < RC_ADVICE_MAX) {
    tips.push('本次已达标，保持当前节奏，下次可适当提高速度');
  }
  while (tips.length < RC_ADVICE_MIN) {
    tips.push('保持每天练习，并持续留意薄弱把位的错音率变化');
  }

  return tips.slice(0, RC_ADVICE_MAX);
}

// 汇总为对外复盘对象（字段即验收口径）
function rcCompose(analysis) {
  const judged = analysis.judgedNotes;
  const hitRate = judged > 0 ? analysis.qualified / judged : 0;
  const activeRatio = judged > 0 ? (analysis.qualified + analysis.deviation) / judged : 0;

  const failReasons = [];
  if (!(analysis.durationSec >= RC_PASS_DURATION_SEC)) {
    failReasons.push('练习时长不足 10 分钟（当前 ' + rcFormatDuration(analysis.durationSec) + '，要求 ≥ 10:00）');
  }
  if (!(activeRatio >= RC_PASS_ACTIVE_RATIO)) {
    failReasons.push('有效发声占比不足 40%（当前 ' + rcPercent(activeRatio) + '）');
  }
  if (!(judged >= RC_JUDGE_MIN)) {
    failReasons.push('判定样本不足 20 个（当前 ' + judged + ' 个）');
  }
  const passed = failReasons.length === 0;

  const weakPositions = rcBuildWeakPositions(analysis);
  const weakBeats = rcBuildWeakBeats(analysis);

  return {
    totalNotes: analysis.totalNotes,
    judgedNotes: judged,
    qualified: analysis.qualified,
    deviation: analysis.deviation,
    missed: analysis.missed,
    insufficient: analysis.insufficient,
    mutedCount: analysis.mutedCount,
    hitRate: hitRate,
    activeRatio: activeRatio,
    durationSec: analysis.durationSec,
    passed: passed,
    failReasons: failReasons,
    weakPositions: weakPositions,
    weakBeats: weakBeats,
    summaryText: rcBuildAdvice(analysis, weakPositions, passed, activeRatio)
  };
}

// 对外纯函数：不碰 DOM、不读 Storage，可直接在控制台验收
function build(records, options) {
  void options;
  return rcCompose(rcAnalyze(Array.isArray(records) ? records : []));
}

// ==================== 五、样式（唯一 <style>，rc- 前缀，只注入一次） ====================

const RC_STYLE_TEXT = `
.rc-root{
  --rc-ink:#263238;--rc-sub:#546e7a;--rc-line:#cfd8dc;--rc-neu:#e4e8eb;
  box-sizing:border-box;width:100%;max-width:100%;min-width:0;padding:4px 0;background:transparent;
  color:var(--rc-ink);overflow-x:hidden;
  font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;
  font-size:max(12px,.75rem);line-height:1.55;
  -webkit-text-size-adjust:100%;text-size-adjust:100%;
}
.rc-root,.rc-root *,.rc-root *::before,.rc-root *::after{box-sizing:border-box;}
.rc-root [hidden]{display:none !important;}
.rc-head{margin:0 0 10px;}
.rc-title{margin:0;font-size:max(16px,1rem);line-height:1.35;font-weight:700;overflow-wrap:anywhere;}
.rc-sub{margin:2px 0 0;color:var(--rc-sub);font-size:max(12px,.75rem);overflow-wrap:anywhere;}
.rc-layout{display:block;}
.rc-card{
  border:1px solid var(--rc-line);border-radius:10px;background:#fff;padding:12px;
  min-width:0;width:100%;max-width:100%;
}
.rc-card + .rc-card{margin-top:12px;}
.rc-card-title{margin:0 0 8px;font-size:max(14px,.875rem);font-weight:700;overflow-wrap:anywhere;}
.rc-empty-card{text-align:center;}
.rc-empty{margin:18px 0;color:var(--rc-sub);font-size:max(13px,.8125rem);overflow-wrap:anywhere;}
.rc-scroll{
  width:100%;max-width:100%;overflow-x:auto;overflow-y:hidden;
  -webkit-overflow-scrolling:touch;padding-bottom:6px;
}
.rc-canvas-wrap{position:relative;width:100%;}
.rc-board{display:block;max-width:none;}
.rc-tl-row{margin-left:30px;width:max-content;max-width:none;}
.rc-timeline{display:block;min-height:44px;height:44px;cursor:pointer;touch-action:manipulation;}
.rc-legend{display:flex;flex-wrap:wrap;gap:6px 12px;margin:0 0 8px;font-size:max(12px,.75rem);color:#37474f;min-width:0;max-width:100%;}
.rc-lg{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%;overflow-wrap:anywhere;word-break:break-word;}
.rc-swatch{width:14px;height:14px;border-radius:3px;border:1px solid rgba(0,0,0,.12);flex:none;}
.rc-heat-note{margin:0 0 6px;color:var(--rc-sub);font-size:max(12px,.75rem);overflow-wrap:anywhere;}
.rc-tip{
  position:absolute;z-index:20;left:0;top:0;max-width:min(320px,92vw);
  padding:8px 10px;border-radius:8px;background:#263238;color:#fff;
  font-size:max(12px,.75rem);line-height:1.5;box-shadow:0 6px 18px rgba(0,0,0,.2);
  pointer-events:none;overflow-wrap:anywhere;
}
.rc-kv{display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 12px;margin:0 0 6px;}
.rc-kv-k{color:var(--rc-sub);}
.rc-kv-v{font-weight:600;overflow-wrap:anywhere;}
.rc-muted-note{margin:2px 0 8px;color:var(--rc-sub);font-size:max(12px,.75rem);overflow-wrap:anywhere;word-break:break-word;}
.rc-results{margin:0 0 10px;}
.rc-bar{display:flex;width:100%;height:14px;border-radius:7px;overflow:hidden;background:var(--rc-neu);}
.rc-bar-seg{height:100%;min-width:0;}
.rc-results-line{margin:6px 0 4px;font-size:max(12px,.75rem);font-weight:600;overflow-wrap:anywhere;word-break:break-word;}
.rc-results-legend{display:flex;flex-wrap:wrap;gap:4px 10px;font-size:max(12px,.75rem);color:#37474f;min-width:0;max-width:100%;}
.rc-sub-title{margin:12px 0 6px;font-size:max(13px,.8125rem);font-weight:700;overflow-wrap:anywhere;word-break:break-word;}
.rc-pass{margin:6px 0 4px;font-size:max(13px,.8125rem);font-weight:700;}
.rc-cond,.rc-fail-list,.rc-weak-list,.rc-advice-list{margin:0;padding-left:20px;}
.rc-cond li,.rc-fail-list li,.rc-weak-list li,.rc-advice-list li{
  font-size:max(12px,.75rem);margin:2px 0;overflow-wrap:anywhere;
}
.rc-weak-item{overflow-wrap:anywhere;word-break:break-word;}
.rc-beat-line{margin:6px 0 0;color:var(--rc-sub);font-size:max(12px,.75rem);overflow-wrap:anywhere;}
.rc-ai{margin-top:10px;}
.rc-ai-btn{
  display:inline-flex;align-items:center;justify-content:center;
  min-height:44px;min-width:132px;padding:8px 16px;border-radius:8px;
  border:1px solid #1565c0;background:#1976d2;color:#fff;
  font-size:max(13px,.8125rem);font-weight:600;cursor:pointer;
  touch-action:manipulation;-webkit-tap-highlight-color:transparent;
}
.rc-ai-btn:disabled{opacity:.65;cursor:progress;}
.rc-ai-status{margin-top:6px;color:var(--rc-sub);font-size:max(12px,.75rem);overflow-wrap:anywhere;}
.rc-ai-text{
  margin-top:6px;padding:8px 10px;border-radius:8px;background:#f5f7f9;
  white-space:pre-wrap;overflow-wrap:anywhere;font-size:max(12px,.75rem);
}
.rc-ai-text:empty{display:none;}
.rc-weekly{margin-top:10px;}
.rc-weekly-title{margin:0 0 6px;color:var(--rc-sub);font-size:max(12px,.75rem);}
.rc-week-chart{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:6px;align-items:end;}
.rc-week-col{display:flex;flex-direction:column;align-items:center;gap:4px;min-width:0;}
.rc-week-track{
  width:100%;height:64px;display:flex;align-items:flex-end;
  background:var(--rc-neu);border-radius:4px;overflow:hidden;
}
.rc-week-bar{width:100%;border-radius:4px 4px 0 0;}
.rc-week-label{
  width:100%;text-align:center;color:var(--rc-sub);
  font-size:max(12px,.75rem);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
@media (min-width:768px){
  .rc-layout{
    display:flex;gap:16px;align-items:flex-start;
  }
  .rc-heat{flex:0 0 auto;width:auto;max-width:100%;}
  .rc-heat .rc-scroll{width:max-content;max-width:100%;}
  .rc-report{flex:1 1 0%;width:auto;min-width:0;}
  .rc-card + .rc-card{margin-top:0;}
}
@media (max-width:767px){
  .rc-card{padding:10px;}
  .rc-ai-btn{width:100%;}
  .rc-tip{
    position:static !important;left:auto !important;top:auto !important;
    max-width:none;margin-top:8px;box-shadow:none;border-radius:8px;
  }
  .rc-week-chart{gap:4px;}
}
@media (prefers-reduced-motion:reduce){
  .rc-root *{scroll-behavior:auto;}
}
`;

function rcEnsureStyle() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(RC_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = RC_STYLE_ID;
  style.textContent = RC_STYLE_TEXT;
  const host = document.head || document.documentElement;
  if (host) host.appendChild(style);
}

// ==================== 六、DOM 构建 ====================

function rcBind(instance, target, type, handler) {
  if (!target || typeof target.addEventListener !== 'function') return;
  target.addEventListener(type, handler);
  instance.listeners.push({ target: target, type: type, handler: handler });
}

function rcBuildHeader(instance) {
  const head = rcCreate('div', 'rc-head');
  head.appendChild(rcCreate('h2', 'rc-title', instance.options.title));
  const latest = rcFormatDate(instance.analysis.latestStartedAt);
  const countText = '共 ' + instance.records.length + ' 条记录';
  head.appendChild(rcCreate('p', 'rc-sub', latest ? '最近一次练习：' + latest + ' · ' + countText : countText));
  return head;
}

function rcBuildEmpty() {
  const card = rcCreate('section', 'rc-card rc-empty-card');
  card.appendChild(rcCreate('p', 'rc-empty', RC_EMPTY_TEXT));
  return card;
}

function rcFillLegend(instance, legend) {
  const single = instance.summary.judgedNotes < RC_JUDGE_MIN;
  const levels = single ? [RC_SINGLE] : RC_LEVELS;
  levels.forEach((level) => {
    const item = rcCreate('span', 'rc-lg');
    item.setAttribute('data-level', level.level);
    const swatch = rcCreate('span', 'rc-swatch');
    swatch.style.backgroundColor = level.main;
    item.appendChild(swatch);
    item.appendChild(rcCreate('span', '', level.label));
    legend.appendChild(item);
  });

  const blank = rcCreate('span', 'rc-lg');
  blank.setAttribute('data-level', 'BLANK');
  const blankSwatch = rcCreate('span', 'rc-swatch');
  blankSwatch.style.backgroundColor = RC_PALETTE.neutral;
  blank.appendChild(blankSwatch);
  blank.appendChild(rcCreate('span', '', '无数据'));
  legend.appendChild(blank);
}

function rcBuildHeatCard(instance) {
  const card = rcCreate('section', 'rc-card rc-heat');
  card.style.position = 'relative';

  card.appendChild(rcCreate('h3', 'rc-card-title', '错音热力图'));
  card.appendChild(rcCreate(
    'p',
    'rc-heat-note',
    '判定样本 ' + instance.summary.judgedNotes + ' 个，'
      + (instance.summary.judgedNotes < RC_JUDGE_MIN
        ? '样本不足 20 个，整图统一中性单色'
        : '按格子错音率分四档着色')
  ));

  const legend = rcCreate('div', 'rc-legend');
  rcFillLegend(instance, legend);
  card.appendChild(legend);

  const scroll = rcCreate('div', 'rc-scroll');
  const wrap = rcCreate('div', 'rc-canvas-wrap');
  const board = rcCreate('canvas', 'rc-board');
  board.setAttribute('aria-label', '错音热力图：6 行弦号 1 至 6，' + (instance.options.maxFret + 1) + ' 列品位');
  wrap.appendChild(board);

  const tlRow = rcCreate('div', 'rc-tl-row');
  const timeline = rcCreate('canvas', 'rc-timeline');
  timeline.setAttribute('aria-label', '时间轴热力条，点击分段可高亮对应指板格子');
  tlRow.appendChild(timeline);
  wrap.appendChild(tlRow);
  scroll.appendChild(wrap);
  card.appendChild(scroll);

  const tip = rcCreate('div', 'rc-tip');
  tip.setAttribute('hidden', '');
  tip.setAttribute('aria-live', 'polite');
  card.appendChild(tip);

  instance.heatCard = card;
  instance.scrollEl = scroll;
  instance.canvasWrap = wrap;
  instance.boardCanvas = board;
  instance.timelineCanvas = timeline;
  instance.tipEl = tip;

  rcBind(instance, board, 'click', (event) => rcOnBoardClick(instance, event));
  rcBind(instance, board, 'pointermove', (event) => rcOnBoardHover(instance, event));
  rcBind(instance, board, 'pointerleave', () => {
    if (!rcIsMobile()) rcHideTip(instance);
  });
  rcBind(instance, timeline, 'click', (event) => rcOnTimelineClick(instance, event));

  return card;
}

function rcAddKV(host, key, value) {
  host.appendChild(rcCreate('div', 'rc-kv-k', key));
  host.appendChild(rcCreate('div', 'rc-kv-v', value));
}

function rcBuildResultBar(instance) {
  const summary = instance.summary;
  const box = rcCreate('div', 'rc-results');
  const bar = rcCreate('div', 'rc-bar');
  bar.setAttribute('role', 'img');
  bar.setAttribute('aria-label', '四类结论占比');

  const judged = summary.judgedNotes > 0 ? summary.judgedNotes : 1;
  RC_RESULT_KEYS.forEach((key) => {
    const count = summary[key];
    const ratio = count / judged;
    const seg = rcCreate('div', 'rc-bar-seg');
    seg.setAttribute('data-level', key);
    seg.style.flex = '0 0 ' + (ratio * 100) + '%';
    seg.style.backgroundColor = RC_RESULT_META[key].color;
    seg.title = RC_RESULT_META[key].label + ' ' + count + ' 个（' + rcPercent(ratio) + '）';
    bar.appendChild(seg);
  });
  box.appendChild(bar);

  // 验收口径：四类结论按「合格/偏差/漏音/样本不足」顺序输出数字
  box.appendChild(rcCreate(
    'p',
    'rc-results-line',
    '四类结论 ' + summary.qualified + '/' + summary.deviation + '/' + summary.missed + '/' + summary.insufficient
  ));

  const legend = rcCreate('div', 'rc-results-legend');
  RC_RESULT_KEYS.forEach((key) => {
    const count = summary[key];
    const item = rcCreate('span', 'rc-lg');
    item.setAttribute('data-level', key);
    const swatch = rcCreate('span', 'rc-swatch');
    swatch.style.backgroundColor = RC_RESULT_META[key].color;
    item.appendChild(swatch);
    item.appendChild(rcCreate(
      'span',
      '',
      RC_RESULT_META[key].label + ' ' + count + '（' + rcPercent(count / judged) + '）'
    ));
    legend.appendChild(item);
  });
  box.appendChild(legend);
  return box;
}

function rcBuildPass(instance) {
  const summary = instance.summary;
  const box = rcCreate('div', 'rc-pass-box');
  const pass = rcCreate('p', 'rc-pass', summary.passed ? '达标' : '未达标');
  pass.setAttribute('data-passed', summary.passed ? 'true' : 'false');
  // 颜色仍由 JS 映射表单一来源生成，CSS 不重复写档位色值
  pass.style.color = summary.passed ? RC_PALETTE.green : RC_PALETTE.red;
  box.appendChild(pass);

  const durationOk = summary.durationSec >= RC_PASS_DURATION_SEC;
  const activeOk = summary.activeRatio >= RC_PASS_ACTIVE_RATIO;
  const sampleOk = summary.judgedNotes >= RC_JUDGE_MIN;

  const conditions = rcCreate('ul', 'rc-cond');
  conditions.appendChild(rcCreate(
    'li',
    '',
    '条件 1 ' + (durationOk ? '满足' : '未满足') + '：练习时长 ≥ 10:00（当前 '
      + rcFormatDuration(summary.durationSec) + '）'
  ));
  conditions.appendChild(rcCreate(
    'li',
    '',
    '条件 2 ' + (activeOk ? '满足' : '未满足') + '：有效发声占比 ≥ 40%（当前 '
      + rcPercent(summary.activeRatio) + '）'
  ));
  conditions.appendChild(rcCreate(
    'li',
    '',
    '条件 3 ' + (sampleOk ? '满足' : '未满足') + '：判定样本 ≥ 20 个（当前 '
      + summary.judgedNotes + ' 个）'
  ));
  box.appendChild(conditions);

  if (!summary.passed) {
    const fails = rcCreate('ul', 'rc-fail-list');
    fails.style.color = RC_PALETTE.red;
    summary.failReasons.forEach((reason) => fails.appendChild(rcCreate('li', '', reason)));
    box.appendChild(fails);
  }

  return box;
}

function rcBuildOverview(instance) {
  const summary = instance.summary;
  const box = rcCreate('div', 'rc-overview');
  const kv = rcCreate('div', 'rc-kv');
  rcAddKV(kv, '练习时长', rcFormatDuration(summary.durationSec));
  rcAddKV(kv, '目标音数', String(summary.totalNotes));
  rcAddKV(kv, '判定样本', String(summary.judgedNotes));
  rcAddKV(kv, '命中率', rcPercent(summary.hitRate));
  rcAddKV(kv, '有效发声占比', rcPercent(summary.activeRatio));
  box.appendChild(kv);

  // 验收口径：跳过闷音单独一行，文案固定
  box.appendChild(rcCreate('p', 'rc-muted-note', '跳过闷音 ' + summary.mutedCount + ' 个'));
  box.appendChild(rcBuildResultBar(instance));
  box.appendChild(rcBuildPass(instance));
  return box;
}

function rcBuildWeak(instance) {
  const summary = instance.summary;
  const box = rcCreate('div', 'rc-weak');
  box.appendChild(rcCreate('h4', 'rc-sub-title', '薄弱点 Top3'));

  if (summary.weakPositions.length === 0) {
    box.appendChild(rcCreate('p', 'rc-beat-line', '本次没有明显薄弱把位'));
  } else {
    const list = rcCreate('ol', 'rc-weak-list');
    summary.weakPositions.forEach((item, index) => {
      const li = rcCreate('li', 'rc-weak-item');
      li.setAttribute('data-string', String(item.string));
      li.setAttribute('data-fret', String(item.fret));
      li.setAttribute('data-rank', String(index + 1));
      li.textContent = '薄弱点 Top' + (index + 1) + '：' + item.string + ' 弦 ' + item.fret + ' 品 错音率 '
        + rcPercent(item.errorRate) + '（' + item.count + '/' + item.judged + '），多为'
        + (RC_MAIN_ERROR_TEXT[item.mainError] || '音高偏差');
      list.appendChild(li);
    });
    box.appendChild(list);
  }

  if (summary.weakBeats.length > 0) {
    const beatText = summary.weakBeats.map((item) => (
      '第 ' + rcFormatBeat(item.beat) + ' 拍（错音 ' + item.count + ' 次）'
    )).join('、');
    box.appendChild(rcCreate('p', 'rc-beat-line', '易错拍位：' + beatText));
  }

  return box;
}

function rcBuildAdviceBox(instance) {
  const box = rcCreate('div', 'rc-advice');
  box.appendChild(rcCreate('h4', 'rc-sub-title', '离线练习建议'));
  const list = rcCreate('ul', 'rc-advice-list');
  instance.summary.summaryText.forEach((text) => {
    list.appendChild(rcCreate('li', '', text));
  });
  box.appendChild(list);
  return box;
}

function rcBuildAi(instance) {
  const box = rcCreate('div', 'rc-ai');
  const button = rcCreate('button', 'rc-ai-btn', 'AI 导师复盘');
  button.setAttribute('type', 'button');
  const status = rcCreate('div', 'rc-ai-status');
  status.setAttribute('aria-live', 'polite');
  const text = rcCreate('div', 'rc-ai-text');

  box.appendChild(button);
  box.appendChild(status);
  box.appendChild(text);

  instance.aiButton = button;
  instance.aiStatus = status;
  instance.aiText = text;
  rcBind(instance, button, 'click', () => rcRequestAi(instance));
  return box;
}

// 周报归一：兼容数组、{days:[]}、{list:[]} 等常见形态，解析失败返回 null
function rcNormalizeWeek(raw) {
  let items = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (raw && typeof raw === 'object') {
    const keys = ['days', 'list', 'items', 'records', 'data', 'daily', 'week'];
    for (let i = 0; i < keys.length; i += 1) {
      if (Array.isArray(raw[keys[i]])) {
        items = raw[keys[i]];
        break;
      }
    }
    // 兼容「日期数组 + 时长数组」双列表形态
    if (items.length === 0 && Array.isArray(raw.dates) && Array.isArray(raw.durations)) {
      items = raw.dates.map((date, index) => ({
        date: date,
        durationSec: raw.durations[index]
      }));
    }
  }
  if (items.length === 0) return null;

  const days = items.slice(-7).map((item) => {
    const source = item && typeof item === 'object' ? item : { durationSec: item };
    let seconds = rcToNumber(source.durationSec);
    if (seconds === null) seconds = rcToNumber(source.duration);
    if (seconds === null) seconds = rcToNumber(source.durationSeconds);
    if (seconds === null) seconds = rcToNumber(source.seconds);
    if (seconds === null) seconds = rcToNumber(source.practiceSeconds);
    if (seconds === null) seconds = rcToNumber(source.totalSec);
    if (seconds === null) {
      const minutes = rcToNumber(source.minutes);
      const min = rcToNumber(source.min);
      if (minutes !== null) seconds = minutes * 60;
      else if (min !== null) seconds = min * 60;
    }
    seconds = seconds !== null && seconds > 0 ? seconds : 0;
    const practiced = source.practiced === true || source.checked === true
      || source.done === true || seconds > 0;
    let label = '';
    if (typeof source.date === 'string') label = source.date.slice(-5);
    else if (typeof source.day === 'string') label = source.day.slice(0, 5);
    else if (typeof source.label === 'string') label = source.label.slice(0, 5);
    return { seconds: seconds, practiced: practiced, label: label };
  });

  // 不足 7 天时补空柱，保持「近 7 天」横轴完整
  while (days.length < 7) {
    days.unshift({ seconds: 0, practiced: false, label: '' });
  }
  return days;
}

function rcBuildWeekly(instance) {
  if (!instance.options.showWeekly) return null;
  const days = rcNormalizeWeek(rcLoadWeekly());
  if (!days) return null;

  const hasData = days.some((day) => day.seconds > 0 || day.practiced);
  if (!hasData) return null;

  const box = rcCreate('div', 'rc-weekly');
  box.appendChild(rcCreate('h4', 'rc-weekly-title', '近 7 天练习打卡与时长'));

  const chart = rcCreate('div', 'rc-week-chart');
  const maxSeconds = days.reduce((max, day) => Math.max(max, day.seconds), 1);

  days.forEach((day) => {
    const col = rcCreate('div', 'rc-week-col');
    const track = rcCreate('div', 'rc-week-track');
    const bar = rcCreate('div', 'rc-week-bar');

    let height = 0;
    if (day.seconds > 0) height = Math.max(8, Math.round((day.seconds / maxSeconds) * 100));
    else if (day.practiced) height = 8;

    bar.style.height = height + '%';
    bar.style.backgroundColor = day.practiced ? RC_PALETTE.green : RC_PALETTE.edge;
    track.appendChild(bar);

    const label = rcCreate('div', 'rc-week-label', day.label || '—');
    col.appendChild(track);
    col.appendChild(label);
    col.title = (day.label || '近 7 天') + ' 练习 ' + rcFormatDuration(day.seconds)
      + (day.practiced ? '（已打卡）' : '（未打卡）');
    chart.appendChild(col);
  });

  box.appendChild(chart);
  return box;
}

function rcBuildReportCard(instance) {
  const card = rcCreate('section', 'rc-card rc-report');
  card.appendChild(rcCreate('h3', 'rc-card-title', '复盘报告'));
  card.appendChild(rcBuildOverview(instance));
  card.appendChild(rcBuildWeak(instance));
  card.appendChild(rcBuildAdviceBox(instance));
  if (instance.options.showAiButton) card.appendChild(rcBuildAi(instance));
  const weekly = rcBuildWeekly(instance);
  if (weekly) card.appendChild(weekly);
  return card;
}

function rcBuildLayout(instance) {
  const layout = rcCreate('div', 'rc-layout');
  layout.appendChild(rcBuildHeatCard(instance));
  layout.appendChild(rcBuildReportCard(instance));
  return layout;
}

// ==================== 七、画布绘制 ====================

// 圆角矩形：不依赖较新的 ctx.roundRect，兼容老浏览器
function rcRoundRect(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function rcFont(weight, size) {
  return weight + ' ' + size + 'px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif';
}

// 测量画布逻辑尺寸：视觉格固定 28px，44px 命中区在 rcHitCell 内向外扩边；
// 超出容器宽度时由滚动容器横向滑动，页面本身不产生横向溢出
function rcMeasure(instance) {
  const cols = instance.options.maxFret + 1;
  const scroll = instance.scrollEl;
  let containerWidth = 320;
  if (scroll && scroll.clientWidth > 0) containerWidth = scroll.clientWidth;

  const usable = Math.max(cols * RC_CELL_MIN_WIDTH, containerWidth - RC_LABEL_WIDTH - 4);
  const cellWidth = Math.max(
    RC_CELL_MIN_WIDTH,
    Math.min(RC_CELL_MAX_WIDTH, Math.floor(usable / cols))
  );

  return {
    cols: cols,
    labelWidth: RC_LABEL_WIDTH,
    headHeight: RC_HEAD_HEIGHT,
    cellWidth: cellWidth,
    cellHeight: RC_CELL_HEIGHT,
    boardWidth: RC_LABEL_WIDTH + cellWidth * cols + 2,
    boardHeight: RC_HEAD_HEIGHT + RC_CELL_HEIGHT * 6 + 4,
    timelineWidth: cellWidth * cols + 2
  };
}

function rcDrawBoard(instance) {
  const layout = instance.layout;
  const canvas = instance.boardCanvas;
  if (!layout || !canvas || typeof canvas.getContext !== 'function') return;

  const dpr = rcDpr();
  canvas.style.width = layout.boardWidth + 'px';
  canvas.style.height = layout.boardHeight + 'px';
  canvas.width = Math.round(layout.boardWidth * dpr);
  canvas.height = Math.round(layout.boardHeight * dpr);

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, layout.boardWidth, layout.boardHeight);
  ctx.fillStyle = RC_PALETTE.white;
  ctx.fillRect(0, 0, layout.boardWidth, layout.boardHeight);

  const single = instance.summary.judgedNotes < RC_JUDGE_MIN;
  const selected = instance.state.cell;
  const segment = instance.state.segment;

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // 列头：品位数字 0–maxFret（文字用深墨色保证对比度）
  ctx.font = rcFont('600', 12);
  ctx.fillStyle = RC_PALETTE.ink;
  for (let col = 0; col < layout.cols; col += 1) {
    const x = layout.labelWidth + col * layout.cellWidth + layout.cellWidth / 2;
    ctx.fillText(String(col), x, layout.headHeight / 2 + 2);
  }

  for (let row = 0; row < 6; row += 1) {
    const stringNo = row + 1;
    const rowY = layout.headHeight + row * layout.cellHeight;

    // 行头：弦号 1 弦（高音 e）到 6 弦（低音 E），文字用深墨色
    ctx.font = rcFont('600', 12);
    ctx.fillStyle = RC_PALETTE.ink;
    ctx.fillText(stringNo + '弦', layout.labelWidth / 2, rowY + layout.cellHeight / 2);

    for (let col = 0; col < layout.cols; col += 1) {
      const x = layout.labelWidth + col * layout.cellWidth;
      const key = stringNo + '|' + col;
      const group = instance.analysis.positions.get(key);
      const inset = 1.5;
      const cellX = x + inset;
      const cellY = rowY + inset;
      const cellW = layout.cellWidth - inset * 2;
      const cellH = layout.cellHeight - inset * 2;

      let fill = RC_PALETTE.neutral;

      if (group && group.judged > 0) {
        const rate = group.errors / group.judged;
        if (single) {
          fill = RC_SINGLE.main;
        } else {
          fill = rcLevelOf(rate).main;
        }
      }

      rcRoundRect(ctx, cellX, cellY, cellW, cellH, 5);
      ctx.fillStyle = fill;
      ctx.fill();

      // 方案 a：28px 视觉格内不显示任何文字，错音率只由颜色表达；
      // 具体数值走 rcCellTipText（判定次数 / 错音率 / 主要错误类型）

      // 细描边保持格子边界清晰（无数据格也保留）
      rcRoundRect(ctx, cellX, cellY, cellW, cellH, 5);
      ctx.strokeStyle = 'rgba(38,50,56,0.10)';
      ctx.lineWidth = 1;
      ctx.stroke();

      if (group && group.judged > 0) {
        const cellSelected = !!selected && selected.string === stringNo && selected.fret === col;
        const segmentHit = !!segment && segment.keys && segment.keys.has(key);
        if (cellSelected || segmentHit) {
          rcRoundRect(ctx, cellX + 1, cellY + 1, cellW - 2, cellH - 2, 4);
          ctx.strokeStyle = RC_PALETTE.focus;
          ctx.lineWidth = 2.5;
          ctx.stroke();
        }
      }
    }
  }
}

// 把音符按 beat 聚合成时间轴分段：不超过 16 段，超过则均分区间
function rcAggregateSegment(points, start, end) {
  const keys = new Set();
  let judged = 0;
  let errors = 0;
  let deviation = 0;
  let missed = 0;
  let insufficient = 0;

  for (let i = 0; i < points.length; i += 1) {
    const point = points[i];
    if (point.beat < start || point.beat > end) continue;
    judged += 1;
    keys.add(point.string + '|' + point.fret);
    if (point.result === 'deviation') {
      deviation += 1;
      errors += 1;
    } else if (point.result === 'missed') {
      missed += 1;
      errors += 1;
    } else if (point.result === 'insufficient') {
      insufficient += 1;
    }
  }

  return {
    start: start,
    end: end,
    judged: judged,
    errors: errors,
    deviation: deviation,
    missed: missed,
    insufficient: insufficient,
    keys: keys
  };
}

function rcBuildSegments(instance) {
  const points = instance.analysis.points;
  if (points.length === 0) return [];

  const unique = [];
  points.forEach((point) => {
    if (unique.indexOf(point.beat) < 0) unique.push(point.beat);
  });
  unique.sort((a, b) => a - b);

  const min = unique[0];
  const max = unique[unique.length - 1];

  // 整数拍且跨度不超过 16：按逐个拍位生成分段，缺失拍位保留为中性空段
  const allInteger = unique.every((beat) => Number.isInteger(beat));
  if (allInteger && max - min + 1 <= RC_TIMELINE_MAX_SEGMENTS) {
    const list = [];
    for (let beat = min; beat <= max; beat += 1) {
      list.push(rcAggregateSegment(points, beat, beat));
    }
    return list;
  }

  if (unique.length <= RC_TIMELINE_MAX_SEGMENTS) {
    return unique.map((beat) => rcAggregateSegment(points, beat, beat));
  }

  const span = (max - min) / RC_TIMELINE_MAX_SEGMENTS;
  const segments = [];
  for (let i = 0; i < RC_TIMELINE_MAX_SEGMENTS; i += 1) {
    const start = min + span * i;
    const end = i === RC_TIMELINE_MAX_SEGMENTS - 1 ? max : min + span * (i + 1);
    segments.push(rcAggregateSegment(points, start, end));
  }
  return segments;
}

function rcDrawTimeline(instance) {
  const layout = instance.layout;
  const canvas = instance.timelineCanvas;
  const segments = instance.segments;
  if (!layout || !canvas || typeof canvas.getContext !== 'function') return;

  const width = layout.timelineWidth;
  const height = RC_TIMELINE_HEIGHT;
  const dpr = rcDpr();

  canvas.style.width = width + 'px';
  canvas.style.height = height + 'px';
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = RC_PALETTE.white;
  ctx.fillRect(0, 0, width, height);

  if (!segments || segments.length === 0) {
    ctx.fillStyle = RC_PALETTE.neutral;
    ctx.fillRect(0, 8, width, 28);
    ctx.font = rcFont('500', 12);
    ctx.fillStyle = RC_PALETTE.ink;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('暂无节拍数据', width / 2, height / 2);
    return;
  }

  const single = instance.summary.judgedNotes < RC_JUDGE_MIN;
  const padding = 2;
  const segWidth = (width - padding * 2) / segments.length;
  const selected = instance.state.segment;

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    let fill = RC_PALETTE.neutral;
    if (segment.judged > 0) {
      fill = single
        ? RC_SINGLE.main
        : rcLevelOf(segment.errors / segment.judged).main;
    }
    const x = padding + i * segWidth;
    const barWidth = Math.max(1, segWidth - 1);
    ctx.fillStyle = fill;
    ctx.fillRect(x, 8, barWidth, 28);

    if (selected && selected.start === segment.start && selected.end === segment.end) {
      ctx.strokeStyle = RC_PALETTE.focus;
      ctx.lineWidth = 2.5;
      ctx.strokeRect(x, 8, barWidth, 28);
    }
  }
}

// ==================== 八、交互与提示 ====================

function rcHitCell(instance, event) {
  const canvas = instance.boardCanvas;
  const layout = instance.layout;
  if (!canvas || !layout) return null;

  const rect = canvas.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;

  // 44px 命中区相对 28px 视觉格每边外扩 8px；首行/首列守卫同步放宽，
  // 否则首行/首列命中区会被表头与弦号区削到 36px
  const pad = (44 - RC_CELL_HEIGHT) / 2;
  if (x < RC_LABEL_WIDTH - pad || y < RC_HEAD_HEIGHT - pad) return null;

  // 最近中心点归属：先按 44px 命中区筛候选，再取欧氏距离最小者；
  // 等距时 string 小者优先，再 fret 小者
  const half = 44 / 2;
  const firstColCenter = layout.labelWidth + layout.cellWidth / 2;
  const firstRowCenter = layout.headHeight + layout.cellHeight / 2;
  const approxCol = Math.round((x - firstColCenter) / layout.cellWidth);
  const approxRow = Math.round((y - firstRowCenter) / layout.cellHeight);
  let best = null;

  for (let row = approxRow - 1; row <= approxRow + 1; row += 1) {
    if (row < 0 || row > 5) continue;
    for (let col = approxCol - 1; col <= approxCol + 1; col += 1) {
      if (col < 0 || col >= layout.cols) continue;
      const dx = x - (firstColCenter + col * layout.cellWidth);
      const dy = y - (firstRowCenter + row * layout.cellHeight);
      if (Math.max(Math.abs(dx), Math.abs(dy)) > half) continue;
      const d = Math.sqrt(dx * dx + dy * dy);
      const stringNo = row + 1;
      if (!best || d < best.d
        || (d === best.d && stringNo < best.string)
        || (d === best.d && stringNo === best.string && col < best.fret)) {
        best = { string: stringNo, fret: col, d: d };
      }
    }
  }

  return best ? { string: best.string, fret: best.fret } : null;
}

function rcCellTipText(instance, cell) {
  const group = instance.analysis.positions.get(cell.string + '|' + cell.fret);
  const head = cell.string + ' 弦 ' + cell.fret + ' 品';
  if (!group || group.judged <= 0) {
    return head + ' · 判定 0 次 · 无判定数据';
  }
  const rate = group.errors / group.judged;
  const main = rcMainError(group);
  const mainText = group.errors > 0
    ? '主要错误：' + (RC_MAIN_ERROR_TEXT[main] || RC_MAIN_ERROR_TEXT.deviation)
    : '主要错误：无错音';
  return head + ' · 判定 ' + group.judged + ' 次 · 错音率 ' + rcPercent(rate)
    + '（' + group.errors + '/' + group.judged + '） · ' + mainText;
}

function rcSegmentTipText(segment) {
  const start = rcFormatBeat(segment.start);
  const end = rcFormatBeat(segment.end);
  const head = start === end ? '第 ' + start + ' 拍' : '第 ' + start + '–' + end + ' 拍';
  if (segment.judged <= 0) return head + ' · 判定 0 次 · 无判定数据';
  const rate = segment.errors / segment.judged;
  const main = rcMainError(segment);
  const mainText = segment.errors > 0
    ? '主要错误：' + (RC_MAIN_ERROR_TEXT[main] || RC_MAIN_ERROR_TEXT.deviation)
    : '主要错误：无错音';
  return head + ' · 判定 ' + segment.judged + ' 次 · 错音率 ' + rcPercent(rate)
    + '（' + segment.errors + '/' + segment.judged + '） · ' + mainText;
}

function rcPositionTip(instance, event) {
  const tip = instance.tipEl;
  const card = instance.heatCard;
  if (!tip || !card) return;

  const rect = card.getBoundingClientRect();
  const tipWidth = tip.offsetWidth || 260;
  const tipHeight = tip.offsetHeight || 56;

  let left = event.clientX - rect.left - tipWidth / 2;
  left = Math.max(6, Math.min(left, Math.max(6, rect.width - tipWidth - 6)));

  let top = event.clientY - rect.top + 14;
  if (top + tipHeight > rect.height) {
    top = Math.max(6, event.clientY - rect.top - tipHeight - 14);
  }

  tip.style.left = left + 'px';
  tip.style.top = top + 'px';
}

function rcShowTip(instance, text, event) {
  const tip = instance.tipEl;
  if (!tip) return;
  tip.textContent = text;
  tip.removeAttribute('hidden');
  if (!rcIsMobile() && event) rcPositionTip(instance, event);
}

function rcHideTip(instance) {
  if (instance.tipEl) {
    instance.tipEl.setAttribute('hidden', '');
    instance.tipEl.textContent = '';
  }
}

function rcOnBoardHover(instance, event) {
  if (rcIsMobile()) return;
  const cell = rcHitCell(instance, event);
  if (!cell) {
    rcHideTip(instance);
    return;
  }
  rcShowTip(instance, rcCellTipText(instance, cell), event);
}

function rcOnBoardClick(instance, event) {
  if (instance.destroyed) return;
  const cell = rcHitCell(instance, event);
  if (!cell) {
    rcHideTip(instance);
    return;
  }

  instance.state.cell = cell;
  instance.state.segment = null;
  rcDrawBoard(instance);
  rcDrawTimeline(instance);
  rcShowTip(instance, rcCellTipText(instance, cell), event);
}

function rcOnTimelineClick(instance, event) {
  if (instance.destroyed) return;
  const canvas = instance.timelineCanvas;
  const layout = instance.layout;
  const segments = instance.segments;
  if (!canvas || !layout || !segments || segments.length === 0) return;

  const rect = canvas.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const padding = 2;
  const segWidth = (layout.timelineWidth - padding * 2) / segments.length;
  const index = Math.floor((x - padding) / segWidth);
  if (index < 0 || index >= segments.length) {
    rcHideTip(instance);
    return;
  }

  const segment = segments[index];
  instance.state.segment = segment;
  instance.state.cell = null;
  rcDrawBoard(instance);
  rcDrawTimeline(instance);
  rcShowTip(instance, rcSegmentTipText(segment), event);
}

// AI 导师复盘：只调冻结表 window.Mentor.ask，不自行实现超时与网络请求
function rcRequestAi(instance) {
  if (instance.destroyed || instance.aiLoading) return;
  instance.aiLoading = true;

  const button = instance.aiButton;
  const status = instance.aiStatus;
  const text = instance.aiText;

  if (button) {
    button.disabled = true;
    button.textContent = 'AI 复盘中…';
  }
  if (status) status.textContent = '正在请求 AI 导师复盘…';

  const mentor = rcGetMentor();
  if (!mentor) {
    if (status) status.textContent = RC_AI_FALLBACK_TEXT;
    if (button) {
      button.disabled = false;
      button.textContent = 'AI 导师复盘';
    }
    instance.aiLoading = false;
    return;
  }

  Promise.resolve()
    .then(() => mentor.ask(RC_AI_QUESTION, instance.summary))
    .then((result) => {
      if (instance.destroyed) return;
      const reply = result && typeof result.reply === 'string' ? result.reply.trim() : '';
      if (!reply) throw new Error('AI 回复为空');
      if (text) text.textContent = reply;
      if (status) {
        status.textContent = reply.indexOf('【离线建议】') >= 0 ? RC_AI_FALLBACK_TEXT : '';
      }
    })
    .catch(() => {
      if (instance.destroyed) return;
      // 保留离线建议区，仅提示 AI 不可用，不阻塞报告
      if (status) status.textContent = RC_AI_FALLBACK_TEXT;
    })
    .then(() => {
      if (instance.destroyed) return;
      instance.aiLoading = false;
      if (button) {
        button.disabled = false;
        button.textContent = 'AI 导师复盘';
      }
    });
}

// ==================== 九、尺寸监听与生命周期 ====================

function rcRedraw(instance) {
  if (!instance || instance.destroyed) return;
  const layout = rcMeasure(instance);
  instance.layout = layout;
  if (instance.canvasWrap) instance.canvasWrap.style.width = layout.boardWidth + 'px';
  instance.segments = rcBuildSegments(instance);
  rcDrawBoard(instance);
  rcDrawTimeline(instance);
}

function rcScheduleRedraw(instance) {
  if (!instance || instance.destroyed || instance.resizePending) return;
  instance.resizePending = true;

  const raf = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
    ? window.requestAnimationFrame.bind(window)
    : null;
  if (!raf) {
    instance.resizePending = false;
    rcRedraw(instance);
    return;
  }

  instance.rafId = raf(() => {
    instance.rafId = 0;
    instance.resizePending = false;
    rcRedraw(instance);
  });
}

function rcWatchResize(instance) {
  if (typeof window === 'undefined' || typeof window.ResizeObserver !== 'function') return;
  try {
    instance.observer = new window.ResizeObserver((entries) => {
      if (instance.destroyed) return;
      const entry = entries && entries[0];
      const width = entry && entry.contentRect
        ? Math.round(entry.contentRect.width)
        : Math.round(instance.host.clientWidth || 0);
      if (width === instance.lastWidth) return;
      instance.lastWidth = width;
      rcScheduleRedraw(instance);
    });
    instance.observer.observe(instance.host);
    instance.lastWidth = Math.round(instance.host.clientWidth || 0);
  } catch (err) {
    instance.observer = null;
  }
}

function rcDestroyInstance(instance) {
  if (!instance || instance.destroyed) return;
  instance.destroyed = true;

  if (instance.observer) {
    try {
      instance.observer.disconnect();
    } catch (err) {
      // 断开观察失败不影响销毁
    }
    instance.observer = null;
  }

  if (instance.rafId && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    try {
      window.cancelAnimationFrame(instance.rafId);
    } catch (err) {
      // 取消帧回调失败不影响销毁
    }
  }
  instance.rafId = 0;

  instance.listeners.forEach((item) => {
    try {
      item.target.removeEventListener(item.type, item.handler);
    } catch (err) {
      // 解绑失败不影响 DOM 移除
    }
  });
  instance.listeners = [];

  [instance.boardCanvas, instance.timelineCanvas].forEach((canvas) => {
    if (!canvas) return;
    try {
      canvas.width = 0;
      canvas.height = 0;
    } catch (err) {
      // 释放画布失败不影响销毁
    }
  });

  if (instance.root && instance.root.parentNode) {
    instance.root.parentNode.removeChild(instance.root);
  }

  RC_INSTANCES.delete(instance.host);
  instance.root = null;
  instance.boardCanvas = null;
  instance.timelineCanvas = null;
  instance.tipEl = null;
  instance.scrollEl = null;
  instance.canvasWrap = null;
  instance.heatCard = null;
}

// ==================== 十、对外接口 ====================

// 挂载热力图与复盘报告；records 为空或未传时自动读取 Storage 中的真实记录
function render(container, records, options) {
  const host = rcResolveContainer(container);
  if (!host) {
    rcWarn('render 未收到有效容器，已忽略本次渲染');
    return { destroy: function () {} };
  }

  const existing = RC_INSTANCES.get(host);
  if (existing) rcDestroyInstance(existing);

  let list = Array.isArray(records)
    ? records.filter((item) => item && typeof item === 'object')
    : [];
  if (list.length === 0) list = rcLoadRecords();

  rcEnsureStyle();

  const opts = rcNormalizeOptions(options);
  const instance = {
    host: host,
    options: opts,
    records: list,
    analysis: rcAnalyze(list),
    summary: null,
    layout: null,
    segments: [],
    root: null,
    heatCard: null,
    scrollEl: null,
    canvasWrap: null,
    boardCanvas: null,
    timelineCanvas: null,
    tipEl: null,
    aiButton: null,
    aiStatus: null,
    aiText: null,
    listeners: [],
    observer: null,
    rafId: 0,
    resizePending: false,
    lastWidth: 0,
    aiLoading: false,
    destroyed: false,
    state: { cell: null, segment: null }
  };
  instance.summary = rcCompose(instance.analysis);

  const root = rcCreate('div', 'rc-root');
  instance.root = root;
  root.appendChild(rcBuildHeader(instance));

  if (list.length === 0) {
    root.appendChild(rcBuildEmpty());
  } else {
    root.appendChild(rcBuildLayout(instance));
  }

  host.appendChild(root);
  RC_INSTANCES.set(host, instance);

  if (list.length > 0) {
    rcRedraw(instance);
    rcWatchResize(instance);
  }

  return {
    destroy: function () {
      rcDestroyInstance(instance);
    }
  };
}

// 销毁：不传容器时销毁全部实例；传容器（元素或 id）时只销毁对应实例
function destroy(container) {
  if (container === undefined || container === null) {
    Array.from(RC_INSTANCES.values()).forEach((instance) => rcDestroyInstance(instance));
    return;
  }
  const host = rcResolveContainer(container);
  if (!host) return;
  const instance = RC_INSTANCES.get(host);
  if (instance) rcDestroyInstance(instance);
}

// 唯一对外命名空间：除 window.Report 外不挂任何内部变量
if (typeof window !== 'undefined') {
  window.Report = {
    build: build,
    render: render,
    destroy: destroy
  };
}