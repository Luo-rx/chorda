/**
 * 指弹吉他 AI 陪练智能体 · 练习计划生成模块
 *
 * 职责：
 *   根据歌曲 ID 与练习档位，同步生成一份 7 天练习计划（纯数据，不碰 DOM、不写存储）。
 *
 * 冻结契约（仅此一项，不增删改名）：
 *   window.Planner = { makePlan: function (songId, level) { ... } };
 *
 * 依赖：
 *   - 浏览器本地 Date（唯一必需依赖，用于推导本周周一起点）。
 *   - window.SongLib.getTab(songId)（可选只读，取歌曲原始 bpm）。
 *   - window.DEFAULT_SPEED_PERCENT（可选只读，速度百分比）。
 *
 * 约束：
 *   - 不写 localStorage / sessionStorage，不生成打卡，不算正确率。
 *   - 不解析 tab、不控制节拍器、不内置曲库。
 *   - 不定义 DEFAULT_BPM / DEFAULT_SPEED 等全局速度常量。
 *   - 禁止 Math.random，内容变体全部由 songId 哈希驱动，保证确定性。
 *   - 内部变量与函数一律封装在 IIFE 内，唯一全局写入点是 window.Planner。
 *
 * 速度口径（全文唯一口径）：
 *   1. base（基准速度）= 歌曲原始 bpm × DEFAULT_SPEED_PERCENT ÷ 100；
 *      读不到百分比或原始 bpm 时，base = 档位基准 60 / 80 / 100。
 *   2. 逐日千分比曲线（第 1 天 500–700、第 7 天 950–1000）只乘 base，
 *      绝不乘歌曲原始 bpm。
 *   3. 第 7 天接近 base（基准 / 目标速度），不是接近歌曲原速。
 */
(function () {
    'use strict';

    /* ============================================================
     * 2. 常量与数据表（全部冻结，不含任何默认百分比 / 默认速度常量）
     * ============================================================ */

    const LEVEL_LIST = Object.freeze(['beginner', 'intermediate', 'advanced']);

    // 档位基准 BPM：仅在无法得到 base 时使用；该值是 BPM，不是百分比。
    const LEVEL_BASE_BPM = Object.freeze({
        beginner: 60,
        intermediate: 80,
        advanced: 100
    });

    const DAY_TOTAL_RANGE = Object.freeze({
        beginner: Object.freeze([25, 35]),
        intermediate: Object.freeze([40, 55]),
        advanced: Object.freeze([60, 80])
    });

    const DAY_TOTAL_BASE = Object.freeze({
        beginner: 30,
        intermediate: 47,
        advanced: 70
    });

    const DAY_TOTAL_OFFSET = Object.freeze([0, 2, -1, 3, 1, -2, 4]);

    // 7 天阶段骨架：types 为当天任务类型基础序列（3–4 个），extra 为可选增补位。
    // 7 组序列两两不同，保证不同天的任务名称列表不会雷同。
    const SKELETONS = Object.freeze([
        Object.freeze({ types: Object.freeze(['warmup', 'warmup', 'technique']), extra: 'technique' }),
        Object.freeze({ types: Object.freeze(['warmup', 'technique', 'technique']), extra: 'rhythm' }),
        Object.freeze({ types: Object.freeze(['warmup', 'technique', 'rhythm']), extra: 'technique' }),
        Object.freeze({ types: Object.freeze(['technique', 'rhythm', 'technique']), extra: 'warmup' }),
        Object.freeze({ types: Object.freeze(['technique', 'rhythm', 'technique', 'review']), extra: 'rhythm' }),
        Object.freeze({ types: Object.freeze(['repertoire', 'repertoire', 'review']), extra: 'technique' }),
        Object.freeze({ types: Object.freeze(['warmup', 'repertoire', 'repertoire', 'review']), extra: 'rhythm' })
    ]);

    // 任务模板池：每类 8 条，focus 必须是可执行的具体技术点。
    const TEMPLATES = Object.freeze({
        warmup: Object.freeze([
            Object.freeze({ name: '半音阶爬格子', focus: '左手四指独立性与按弦力度均匀', needsBpm: false }),
            Object.freeze({ name: '手指拉伸热身', focus: '手指张开幅度与虎口放松', needsBpm: false }),
            Object.freeze({ name: '空弦交替拨弦', focus: '右手拨弦角度与音色一致', needsBpm: false }),
            Object.freeze({ name: '蜘蛛爬格练习', focus: '跨弦按弦时的手型稳定', needsBpm: false }),
            Object.freeze({ name: '和弦按压热身', focus: '各指按弦到位、避免闷音', needsBpm: false }),
            Object.freeze({ name: '慢速单音对拍', focus: '慢速下的触弦准确度', needsBpm: false }),
            Object.freeze({ name: '手腕放松摆动', focus: '拨弦手腕放松与幅度控制', needsBpm: false }),
            Object.freeze({ name: '三连音基础型', focus: '右手三连音均匀度', needsBpm: false })
        ]),
        technique: Object.freeze([
            Object.freeze({ name: 'F 和弦专项', focus: 'F 和弦按不响与转换卡顿', needsBpm: true }),
            Object.freeze({ name: '横按稳定性', focus: '大横按时六根弦发声均衡', needsBpm: true }),
            Object.freeze({ name: '和弦转换提速', focus: '换和弦时左手提前定位、减少卡顿', needsBpm: true }),
            Object.freeze({ name: '轮指音色控制', focus: '轮指 p-i-m-a 各指音量与音色均衡', needsBpm: true }),
            Object.freeze({ name: '击勾弦连贯', focus: '击弦与勾弦的力度衔接', needsBpm: true }),
            Object.freeze({ name: '滑音与装饰音', focus: '滑音到位与装饰音时值准确', needsBpm: true }),
            Object.freeze({ name: '换把位准确性', focus: '高把位换把时的音准', needsBpm: true }),
            Object.freeze({ name: '小横按切换', focus: '小横按与开放和弦切换时不带杂音', needsBpm: true })
        ]),
        rhythm: Object.freeze([
            Object.freeze({ name: '四分音符对拍', focus: '与节拍器重拍完全对齐', needsBpm: true }),
            Object.freeze({ name: '八分音符扫弦', focus: '下上扫弦时值均匀', needsBpm: true }),
            Object.freeze({ name: '十六分音符分解', focus: '分解和弦十六分音符均匀度', needsBpm: true }),
            Object.freeze({ name: '切分节奏型', focus: '切分音位置准确、不抢拍', needsBpm: true }),
            Object.freeze({ name: '扫弦强弱层次', focus: '强拍与弱拍力度区分', needsBpm: true }),
            Object.freeze({ name: '三连音节奏稳定', focus: '三连音与节拍器不漂移', needsBpm: true }),
            Object.freeze({ name: '休止符处理', focus: '休止期间的右手控制与进拍准确', needsBpm: true }),
            Object.freeze({ name: '附点节奏练习', focus: '附点前后时值比例准确', needsBpm: true })
        ]),
        repertoire: Object.freeze([
            Object.freeze({ name: '曲目 A 段完整弹奏', focus: 'A 段旋律与伴奏的衔接', needsBpm: true }),
            Object.freeze({ name: '曲目 B 段完整弹奏', focus: 'B 段换把与节奏稳定', needsBpm: true }),
            Object.freeze({ name: '主歌段落连奏', focus: '主歌段落换和弦不中断', needsBpm: true }),
            Object.freeze({ name: '副歌段落连奏', focus: '副歌扫弦与节拍同步', needsBpm: true }),
            Object.freeze({ name: '前奏与间奏段落', focus: '前奏进入点的准确与音色', needsBpm: true }),
            Object.freeze({ name: '整曲分段串联', focus: '段落之间的过渡不卡顿', needsBpm: true }),
            Object.freeze({ name: '尾奏收束段', focus: '尾奏渐弱与终止和弦干净', needsBpm: true }),
            Object.freeze({ name: '曲目难点小节', focus: '难点小节的指法固定与重复稳定', needsBpm: true })
        ]),
        review: Object.freeze([
            Object.freeze({ name: '错音小节复盘', focus: '定位错音小节并放慢重练', needsBpm: false }),
            Object.freeze({ name: '换和弦卡顿复盘', focus: '找出换和弦卡顿的具体位置', needsBpm: false }),
            Object.freeze({ name: '杂音与闷音排查', focus: '逐弦检查杂音与闷音来源', needsBpm: false }),
            Object.freeze({ name: '节奏漂移复盘', focus: '对比节拍器检查抢拍或拖拍', needsBpm: false }),
            Object.freeze({ name: '横按漏音复盘', focus: '横按各弦发声逐一检查', needsBpm: false }),
            Object.freeze({ name: '轮指音色复盘', focus: '轮指各指音量差异检查', needsBpm: false }),
            Object.freeze({ name: '段落衔接复盘', focus: '记录段落衔接处的失误点', needsBpm: false }),
            Object.freeze({ name: '本周难点归纳', focus: '汇总本周最不稳定的小节', needsBpm: false })
        ])
    });

    const TYPE_WEIGHT = Object.freeze({
        warmup: 0.8,
        technique: 1.2,
        rhythm: 1.1,
        repertoire: 1.4,
        review: 0.8
    });

    const BPM_MIN = 30;
    const BPM_MAX = 240;

    const PERMILLE_DAY1_MIN = 500;
    const PERMILLE_DAY1_SPAN = 201;
    const PERMILLE_DAY7_MIN = 950;
    const PERMILLE_DAY7_SPAN = 51;

    /* ============================================================
     * 3. 通用工具
     * ============================================================ */

    function isFinitePositiveNumber(value) {
        return typeof value === 'number' && Number.isFinite(value) && value > 0;
    }

    function clampInt(value, min, max) {
        if (!Number.isFinite(value)) {
            return min;
        }
        const rounded = Math.round(value);
        return Math.min(max, Math.max(min, rounded));
    }

    function pad2(value) {
        return String(value).padStart(2, '0');
    }

    /* ============================================================
     * 4. 入参归一化
     * ============================================================ */

    // 严格白名单：不做 trim、不做大小写归一，非法值一律回退 beginner，永不抛错。
    function normalizeLevel(value) {
        if (typeof value === 'string') {
            for (let i = 0; i < LEVEL_LIST.length; i += 1) {
                if (value === LEVEL_LIST[i]) {
                    return value;
                }
            }
        }
        return 'beginner';
    }

    // songId 只用于拼接 id 与查询外部曲库，统一转为字符串，不校验字符集。
    function normalizeSongId(value) {
        if (value === null || value === undefined) {
            return '';
        }
        if (typeof value === 'string') {
            return value;
        }
        try {
            return String(value);
        } catch (error) {
            return '';
        }
    }

    /* ============================================================
     * 5. 本地日期
     * ============================================================ */

    // 用本地年月日手工拼日期：toISOString 会转 UTC，跨时区会错一天。
    function formatDateLocal(date) {
        const year = String(date.getFullYear()).padStart(4, '0');
        const month = pad2(date.getMonth() + 1);
        const day = pad2(date.getDate());
        return year + '-' + month + '-' + day;
    }

    // 周日 getDay() 为 0，用 (day + 6) % 7 得到距本周一的天数；周一当日偏移为 0，不回退。
    function mondayOffsetOf(date) {
        return (date.getDay() + 6) % 7;
    }

    function mondayOf(now) {
        const offset = mondayOffsetOf(now);
        return formatDateLocal(new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset));
    }

    // 用日历加法而不是加 86400000 毫秒：夏令时切换日一天可能是 23/25 小时。
    function dayDate(now, dayIndexFromZero) {
        const offset = mondayOffsetOf(now);
        return formatDateLocal(new Date(
            now.getFullYear(),
            now.getMonth(),
            now.getDate() - offset + dayIndexFromZero
        ));
    }

    /* ============================================================
     * 6. 确定性随机（哈希 + mulberry32）
     * ============================================================ */

    // FNV-1a 32 位哈希：Math.imul 保证 32 位整数乘法精度，跨引擎结果一致。
    function hash32(str) {
        let hash = 2166136261;
        for (let i = 0; i < str.length; i += 1) {
            hash = Math.imul(hash ^ str.charCodeAt(i), 16777619);
        }
        return hash >>> 0;
    }

    function createPrng(seed) {
        let state = seed >>> 0;

        function next() {
            state = (state + 0x6D2B79F5) >>> 0;
            let t = state;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t = (t ^ (t + Math.imul(t ^ (t >>> 7), t | 61))) >>> 0;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        }

        function int(n) {
            return n > 0 ? Math.floor(next() * n) : 0;
        }

        return { next: next, int: int };
    }

    // Fisher–Yates：只在副本上调用，绝不原地打乱冻结的常量池。
    function shuffleInPlace(list, prng) {
        for (let i = list.length - 1; i > 0; i -= 1) {
            const j = prng.int(i + 1);
            const temp = list[i];
            list[i] = list[j];
            list[j] = temp;
        }
        return list;
    }

    /* ============================================================
     * 7. 速度解析与逐日 bpm
     * ============================================================ */

    // 只读外部曲库：任一环节失败都返回 null，不抛错、不修改 SongLib。
    function readSongBpm(songId) {
        try {
            if (typeof window === 'undefined') {
                return null;
            }
            const songLib = window.SongLib;
            if (!songLib || typeof songLib !== 'object' || typeof songLib.getTab !== 'function') {
                return null;
            }
            const tab = songLib.getTab(songId);
            // 异步返回值一律视为不可得，本模块必须保持同步。
            if (tab && typeof tab.then === 'function') {
                return null;
            }
            if (!tab || typeof tab !== 'object') {
                return null;
            }
            const candidates = ['bpm', 'tempo', 'originalBpm', 'speed'];
            for (let i = 0; i < candidates.length; i += 1) {
                const raw = tab[candidates[i]];
                const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
                if (isFinitePositiveNumber(value)) {
                    return value;
                }
            }
        } catch (error) {
            return null;
        }
        return null;
    }

    // 只读全局百分比：不写回、不补默认值、不定义同名常量。
    function readSpeedPercent() {
        try {
            if (typeof window === 'undefined') {
                return null;
            }
            const value = window.DEFAULT_SPEED_PERCENT;
            return isFinitePositiveNumber(value) ? value : null;
        } catch (error) {
            return null;
        }
    }

    // base 是逐日递进的唯一作用对象；原始 bpm 只在本函数内参与一次换算。
    function resolveBase(level, songBpm, percent) {
        if (isFinitePositiveNumber(songBpm) && isFinitePositiveNumber(percent)) {
            return { base: (songBpm * percent) / 100, fromSong: true };
        }
        return { base: LEVEL_BASE_BPM[level] || LEVEL_BASE_BPM.beginner, fromSong: false };
    }

    // 千分比曲线：第 1 天 50%–70%，第 7 天 95%–100%，中间线性插值，单调不下降。
    function buildDayPermilles(prng) {
        const day1 = PERMILLE_DAY1_MIN + prng.int(PERMILLE_DAY1_SPAN);
        const day7 = PERMILLE_DAY7_MIN + prng.int(PERMILLE_DAY7_SPAN);
        const permilles = [day1];
        for (let day = 2; day <= 6; day += 1) {
            permilles.push(Math.round(day1 + ((day7 - day1) * (day - 1)) / 6));
        }
        permilles.push(day7);
        return permilles;
    }

    // 只乘 base，绝不乘歌曲原始 bpm。
    function bpmForDay(base, permille, dayIndex, day1Bpm, day7Bpm) {
        if (!isFinitePositiveNumber(base)) {
            return BPM_MIN;
        }
        const target = Math.round((base * permille) / 1000);
        let lower;
        let upper;
        if (dayIndex === 1) {
            lower = Math.ceil(base * 0.5);
            upper = Math.floor(base * 0.7);
        } else if (dayIndex === 7) {
            lower = Math.floor(base * 0.95);
            upper = Math.floor(base);
        } else {
            lower = Math.min(day1Bpm, day7Bpm);
            upper = Math.max(day1Bpm, day7Bpm);
        }
        const bounded = lower > upper
            ? Math.round(lower)
            : Math.min(upper, Math.max(lower, target));
        return Math.min(BPM_MAX, Math.max(BPM_MIN, bounded));
    }

    /* ============================================================
     * 8. 7 天编排
     * ============================================================ */

    // 按骨架拷贝类型序列；intermediate 有 50% 概率增补一个，advanced 必增补。
    function getDayTypes(level, dayIndex, prng) {
        const skeleton = SKELETONS[dayIndex - 1];
        const types = skeleton.types.slice();
        if (level === 'advanced' || (level === 'intermediate' && prng.int(2) === 0)) {
            types.push(skeleton.extra);
        }
        return types;
    }

    // 当天出现的每个类型取模板池副本并确定性洗牌；同日同类按游标顺序取用，天然不重复。
    function prepareTemplatePools(types, prng) {
        const pools = {};
        for (let i = 0; i < types.length; i += 1) {
            const type = types[i];
            if (!pools[type]) {
                pools[type] = shuffleInPlace(TEMPLATES[type].slice(), prng);
            }
        }
        return pools;
    }

    function pickTemplate(type, pools, cursors) {
        const pool = pools[type] || TEMPLATES[type];
        const cursor = cursors[type] || 0;
        cursors[type] = cursor + 1;
        const template = pool[cursor % pool.length];
        // 按值复制，返回全新对象，防止调用方修改污染模板池。
        return { name: template.name, focus: template.focus, needsBpm: template.needsBpm };
    }

    /* ============================================================
     * 9. 每日时长与分钟切分
     * ============================================================ */

    function getDayTotal(level, dayIndex, prng) {
        const range = DAY_TOTAL_RANGE[level];
        const raw = DAY_TOTAL_BASE[level] + DAY_TOTAL_OFFSET[dayIndex - 1] + prng.int(3) - 1;
        return clampInt(raw, range[0], range[1]);
    }

    // 最大余数法：先按权重向下取整，再把余数按小数部分从大到小分配，保证求和严格相等。
    function allocateMinutes(totalMinutes, types) {
        const count = types.length;
        let weightSum = 0;
        for (let i = 0; i < count; i += 1) {
            weightSum += TYPE_WEIGHT[types[i]] || 1;
        }

        const raw = [];
        const minutes = [];
        for (let i = 0; i < count; i += 1) {
            const value = (totalMinutes * (TYPE_WEIGHT[types[i]] || 1)) / weightSum;
            raw.push(value);
            minutes.push(Math.max(1, Math.floor(value)));
        }

        let distributed = 0;
        for (let i = 0; i < count; i += 1) {
            distributed += minutes[i];
        }
        let rest = totalMinutes - distributed;

        const fractional = [];
        for (let i = 0; i < count; i += 1) {
            fractional.push({ index: i, fraction: raw[i] - Math.floor(raw[i]) });
        }
        fractional.sort(function (a, b) {
            if (b.fraction !== a.fraction) {
                return b.fraction - a.fraction;
            }
            return a.index - b.index;
        });

        for (let i = 0; i < fractional.length && rest > 0; i += 1) {
            minutes[fractional[i].index] += 1;
            rest -= 1;
        }

        let cursor = 0;
        while (rest > 0) {
            minutes[cursor % count] += 1;
            cursor += 1;
            rest -= 1;
        }
        while (rest < 0) {
            let maxIndex = 0;
            for (let i = 1; i < count; i += 1) {
                if (minutes[i] > minutes[maxIndex]) {
                    maxIndex = i;
                }
            }
            if (minutes[maxIndex] <= 1) {
                break;
            }
            minutes[maxIndex] -= 1;
            rest += 1;
        }

        // 防御性 60% 上限：超出部分转给当前最小任务，转移不改变总和。
        const cap = Math.floor(totalMinutes * 0.6);
        for (let guard = 0; guard < 100; guard += 1) {
            let maxIndex = 0;
            let minIndex = 0;
            for (let i = 1; i < count; i += 1) {
                if (minutes[i] > minutes[maxIndex]) {
                    maxIndex = i;
                }
                if (minutes[i] < minutes[minIndex]) {
                    minIndex = i;
                }
            }
            if (minutes[maxIndex] <= cap || maxIndex === minIndex) {
                break;
            }
            minutes[maxIndex] -= 1;
            minutes[minIndex] += 1;
        }

        return minutes;
    }

    /* ============================================================
     * 10. 计划装配与兜底
     * ============================================================ */

    function buildTask(dayIndex, slot, type, template, minutes, bpm) {
        return {
            id: 'd' + dayIndex + '_t' + (slot + 1),
            name: template.name,
            type: type,
            minutes: minutes,
            bpm: template.needsBpm ? bpm : null,
            focus: template.focus,
            completed: false
        };
    }

    function buildDay(dayIndex, date, tasks) {
        let totalMinutes = 0;
        for (let i = 0; i < tasks.length; i += 1) {
            totalMinutes += tasks[i].minutes;
        }
        return {
            dayIndex: dayIndex,
            date: date,
            totalMinutes: totalMinutes,
            completedMinutes: 0,
            tasks: tasks
        };
    }

    function buildPlan(songId, level, now) {
        const weekStart = mondayOf(now);
        const dates = [];
        for (let i = 0; i < 7; i += 1) {
            dates.push(dayDate(now, i));
        }

        // 外部读取必须在创建 PRNG 之前完成，保证同一入参的 PRNG 消费序列不被外部状态打乱。
        const songBpm = readSongBpm(songId);
        const percent = readSpeedPercent();
        const base = resolveBase(level, songBpm, percent).base;

        // 种子只含 songId 与 level；weekStart 只影响 id 与日期，不影响内容变体。
        const prng = createPrng(hash32(songId + '\u0001' + level));

        // 先取第 1 天与第 7 天的千分比，再逐日推进；调用顺序为契约，不可随意调整。
        const permilles = buildDayPermilles(prng);
        const day1Bpm = bpmForDay(base, permilles[0], 1, 0, 0);
        const day7Bpm = bpmForDay(base, permilles[6], 7, 0, 0);

        const days = [];
        const daySignatures = [];

        for (let dayIndex = 1; dayIndex <= 7; dayIndex += 1) {
            // PRNG 消费顺序固定：增补决策 → 模板预取洗牌 → 当日总时长微调。
            const types = getDayTypes(level, dayIndex, prng);
            const pools = prepareTemplatePools(types, prng);
            const totalMinutes = getDayTotal(level, dayIndex, prng);
            const minutesList = allocateMinutes(totalMinutes, types);

            const cursors = {};
            const tasks = [];
            for (let slot = 0; slot < types.length; slot += 1) {
                const type = types[slot];
                const template = pickTemplate(type, pools, cursors);
                const bpm = template.needsBpm
                    ? bpmForDay(base, permilles[dayIndex - 1], dayIndex, day1Bpm, day7Bpm)
                    : null;
                tasks.push(buildTask(dayIndex, slot, type, template, minutesList[slot], bpm));
            }

            // 去雷同兜底：构造上已保证不同天名称列表不同，这里只做防御性替换。
            let signature = '';
            for (let i = 0; i < tasks.length; i += 1) {
                signature += (i === 0 ? '' : '|') + tasks[i].name;
            }
            if (daySignatures.indexOf(signature) !== -1) {
                const lastTask = tasks[tasks.length - 1];
                const pool = pools[lastTask.type];
                const cursor = cursors[lastTask.type] || 0;
                for (let offset = 1; offset <= pool.length; offset += 1) {
                    const candidate = pool[(cursor + offset) % pool.length];
                    if (candidate.name !== lastTask.name) {
                        lastTask.name = candidate.name;
                        lastTask.focus = candidate.focus;
                        break;
                    }
                }
                signature = '';
                for (let i = 0; i < tasks.length; i += 1) {
                    signature += (i === 0 ? '' : '|') + tasks[i].name;
                }
            }
            daySignatures.push(signature);

            days.push(buildDay(dayIndex, dates[dayIndex - 1], tasks));
        }

        return {
            id: 'plan_' + songId + '_' + weekStart,
            songId: songId,
            level: level,
            weekStart: weekStart,
            days: days
        };
    }

    // 兜底计划：不依赖 PRNG、SongLib、百分比，仍满足结构与时长档位。
    function buildFallbackPlan(songId, level, now) {
        const weekStart = mondayOf(now);
        const base = LEVEL_BASE_BPM[level] || LEVEL_BASE_BPM.beginner;
        const types = ['warmup', 'technique', 'review'];
        const minutesList = allocateMinutes(DAY_TOTAL_BASE[level], types);
        const fallbackBpm = bpmForDay(base, 500, 1, 0, 0);

        const days = [];
        for (let dayIndex = 1; dayIndex <= 7; dayIndex += 1) {
            const tasks = [];
            for (let slot = 0; slot < types.length; slot += 1) {
                const type = types[slot];
                const template = TEMPLATES[type][(dayIndex - 1 + slot) % TEMPLATES[type].length];
                tasks.push(buildTask(dayIndex, slot, type, template, minutesList[slot], fallbackBpm));
            }
            days.push(buildDay(dayIndex, dayDate(now, dayIndex - 1), tasks));
        }

        return {
            id: 'plan_' + songId + '_' + weekStart,
            songId: songId,
            level: level,
            weekStart: weekStart,
            days: days
        };
    }

    function makePlan(songId, level) {
        const normalizedLevel = normalizeLevel(level);
        const normalizedSongId = normalizeSongId(songId);
        const now = new Date();
        try {
            return buildPlan(normalizedSongId, normalizedLevel, now);
        } catch (error) {
            try {
                console.warn('[Planner] 计划生成异常，已返回兜底计划：', error);
            } catch (warnError) { }
            return buildFallbackPlan(normalizedSongId, normalizedLevel, now);
        }
    }

    /* ============================================================
     * 11. 门面安装（唯一全局写入点）
     * ============================================================ */

    function installNamespace() {
        if (typeof window === 'undefined') {
            return;
        }
        // 只有 makePlan 一个普通方法，没有访问器属性，冻结可安全落实“不得增删改名”。
        const api = Object.freeze({ makePlan: makePlan });
        window.Planner = Object.freeze(api);
    }

    installNamespace();
})();

/*
 * ============================================================
 * 控制台自检脚本（模块不会自动执行；请复制下方 IIFE 整段到浏览器控制台运行）
 * ============================================================
 *
 * (function () {
 *   var pass = 0;
 *   var fail = 0;
 *
 *   function check(name, cond, detail) {
 *     if (cond) {
 *       pass += 1;
 *       console.log('PASS | ' + name);
 *     } else {
 *       fail += 1;
 *       console.error('FAIL | ' + name + (detail ? ' | ' + detail : ''));
 *     }
 *   }
 *
 *   var P = window.Planner;
 *   var a = P.makePlan('twinkle', 'beginner');
 *   var b = P.makePlan('twinkle', 'beginner');
 *   var c = P.makePlan('twinkle', 'beginner');
 *
 *   check('1. days.length 为 7 且 dayIndex 依次为 1..7',
 *     a.days.length === 7 && a.days.every(function (d, i) { return d.dayIndex === i + 1; }));
 *
 *   var datePattern = /^\d{4}-\d{2}-\d{2}$/;
 *   var dateFormatOk = a.days.every(function (d) { return datePattern.test(d.date); });
 *   var continuous = true;
 *   for (var i = 1; i < a.days.length; i += 1) {
 *     var prev = new Date(a.days[i - 1].date + 'T00:00:00');
 *     var next = new Date(a.days[i].date + 'T00:00:00');
 *     if (Math.round((next - prev) / 86400000) !== 1) { continuous = false; }
 *   }
 *   check('2. 7 天日期连续且 weekStart 等于首日',
 *     dateFormatOk && continuous && a.weekStart === a.days[0].date);
 *
 *   check('3. weekStart 为周一', new Date(a.weekStart + 'T00:00:00').getDay() === 1);
 *
 *   var ranges = { beginner: [25, 35], intermediate: [40, 55], advanced: [60, 80] };
 *   var levelOk = true;
 *   var levelDetail = '';
 *   Object.keys(ranges).forEach(function (lv) {
 *     var plan = P.makePlan('twinkle', lv);
 *     plan.days.forEach(function (d) {
 *       if (d.tasks.length < 3 || d.tasks.length > 5) {
 *         levelOk = false;
 *         levelDetail = lv + ' tasks=' + d.tasks.length;
 *       }
 *       if (d.totalMinutes < ranges[lv][0] || d.totalMinutes > ranges[lv][1]) {
 *         levelOk = false;
 *         levelDetail = lv + ' total=' + d.totalMinutes;
 *       }
 *     });
 *   });
 *   check('4. 每天 3-5 个任务且总时长在档位区间', levelOk, levelDetail);
 *
 *   check('5. 同参三次调用 JSON 完全一致',
 *     JSON.stringify(a) === JSON.stringify(b) && JSON.stringify(b) === JSON.stringify(c));
 *
 *   var badLevels = ['xxx', 'Beginner', '  beginner', 123, null];
 *   var badOk = badLevels.every(function (lv) {
 *     try { return P.makePlan('twinkle', lv).level === 'beginner'; } catch (e) { return false; }
 *   });
 *   check('6. 非法 level 回退 beginner 且不抛错', badOk);
 *
 *   var completedOk = a.days.every(function (d) {
 *     return d.completedMinutes === 0 && d.tasks.every(function (t) { return t.completed === false; });
 *   });
 *   check('7. completed 全 false、completedMinutes 全 0', completedOk);
 *
 *   check('8. 门面仅 makePlan 一项且已冻结',
 *     Object.keys(P).length === 1 && Object.keys(P)[0] === 'makePlan' && Object.isFrozen(P));
 *
 *   var typeSet = {};
 *   var nameMap = {};
 *   var distinctNames = true;
 *   a.days.forEach(function (d) {
 *     d.tasks.forEach(function (t) { typeSet[t.type] = true; });
 *     var key = d.tasks.map(function (t) { return t.name; }).join('|');
 *     if (nameMap[key]) { distinctNames = false; }
 *     nameMap[key] = true;
 *   });
 *   var allTypes = ['warmup', 'technique', 'rhythm', 'repertoire', 'review'].every(function (t) {
 *     return typeSet[t] === true;
 *   });
 *   check('9. 五类型全周覆盖且任意两天任务名不同', allTypes && distinctNames);
 *
 *   var minutesOk = true;
 *   a.days.forEach(function (d) {
 *     var sum = 0;
 *     d.tasks.forEach(function (t) {
 *       if (!Number.isInteger(t.minutes) || t.minutes <= 0) { minutesOk = false; }
 *       if (t.minutes > Math.floor(d.totalMinutes * 0.6)) { minutesOk = false; }
 *       sum += t.minutes;
 *     });
 *     if (sum !== d.totalMinutes) { minutesOk = false; }
 *   });
 *   check('10. 任务分钟为正整数、求和严格相等、单任务不超 60%', minutesOk);
 *
 *   var bpmOk = a.days.every(function (d) {
 *     return d.tasks.every(function (t) {
 *       if (t.type === 'warmup' || t.type === 'review') { return t.bpm === null; }
 *       return Number.isInteger(t.bpm) && t.bpm >= 30 && t.bpm <= 240;
 *     });
 *   });
 *   check('11. bpm 合法且无速度任务为 null', bpmOk);
 *
 *   var internals = ['hash32', 'createPrng', 'shuffleInPlace', 'normalizeLevel',
 *     'normalizeSongId', 'formatDateLocal', 'mondayOf', 'dayDate', 'readSongBpm',
 *     'readSpeedPercent', 'resolveBase', 'buildDayPermilles', 'bpmForDay',
 *     'getDayTypes', 'prepareTemplatePools', 'pickTemplate', 'getDayTotal',
 *     'allocateMinutes', 'buildTask', 'buildDay', 'buildPlan', 'buildFallbackPlan',
 *     'installNamespace', 'SKELETONS', 'TEMPLATES', 'TYPE_WEIGHT', 'LEVEL_BASE_BPM',
 *     'LEVEL_LIST', 'DAY_TOTAL_RANGE', 'DAY_TOTAL_BASE', 'DAY_TOTAL_OFFSET'];
 *   var cleanWindow = internals.every(function (name) { return !(name in window); });
 *   check('12. window 上没有模块内部变量', cleanWindow);
 *
 *   // 13. 速度口径：base 是递进唯一作用对象，第 7 天接近 base 而非原速。
 *   var songBpm = null;
 *   var percent = null;
 *   try {
 *     if (window.SongLib && typeof window.SongLib.getTab === 'function') {
 *       var tab = window.SongLib.getTab('twinkle');
 *       if (tab && typeof tab.bpm === 'number') { songBpm = tab.bpm; }
 *     }
 *     if (typeof window.DEFAULT_SPEED_PERCENT === 'number' && window.DEFAULT_SPEED_PERCENT > 0) {
 *       percent = window.DEFAULT_SPEED_PERCENT;
 *     }
 *   } catch (e) {}
 *   var base = (songBpm !== null && percent !== null) ? songBpm * percent / 100 : 60;
 *   var day1Bpm = null;
 *   var day7Bpm = null;
 *   a.days[0].tasks.forEach(function (t) { if (t.bpm !== null) { day1Bpm = t.bpm; } });
 *   a.days[6].tasks.forEach(function (t) { if (t.bpm !== null) { day7Bpm = t.bpm; } });
 *   if (base * 0.5 < 30 || base > 240) {
 *     console.log('SKIP | 13. base=' + base + ' 触发 [30,240] 硬边界，属预期降级');
 *   } else {
 *     var speedOk = day1Bpm >= Math.ceil(base * 0.5) && day1Bpm <= Math.floor(base * 0.7)
 *       && day7Bpm >= Math.floor(base * 0.95) && day7Bpm <= Math.floor(base);
 *     check('13. 第 7 天接近 base（第 1 天 50%-70%、第 7 天 95%-100%）', speedOk,
 *       'base=' + base + ' day1=' + day1Bpm + ' day7=' + day7Bpm);
 *   }
 *
 *   console.log('RESULT: ' + pass + ' passed, ' + fail + ' failed');
 * })();
 */