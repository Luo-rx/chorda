/**
 * 指弹吉他 AI 陪练智能体 · 练习记录 / 打卡 / 统计模块
 *
 * 职责：
 *   保存练习记录，按本地日期统计今日数据与本周报告。
 *
 * 冻结契约（恰好 4 个方法，不增删改名）：
 *   window.Storage = {
 *     saveRecord:  function (record) {},
 *     loadRecords: function () {},
 *     getTodayStats: function () {},
 *     getWeeklyReport: function () {}
 *   };
 *
 * 依赖：window.localStorage、Date。零第三方库、无 Node、无构建、无 import。
 *
 * 数据口径：
 *   - 记录 8 字段：ts / source / durationMs / notes / correct / miss / deviation / weak。
 *   - notes = correct + miss + deviation，weak 不计入分母。
 *   - 打卡阈值：durationMs >= 600000 且 (correct + deviation) / notes >= 0.40 且 notes >= 20。
 *   - 真实键 guitar_coach_records；演示键 guitar_coach_demo_records（内存 + 私有 demoMode）。
 *
 * 约束：
 *   - 内部变量与函数全部在 IIFE 闭包内，唯一全局写入点是 window.Storage。
 *   - 不定义任何速度常量（含 DEFAULT_SPEED_PERCENT），本模块不处理速度。
 *   - 不渲染 UI、不生成计划、不判定音高；统计接口只读，不修改已保存记录。
 */
(function () {
    'use strict';

    /* ============================================================
     * 2. 常量区（全部冻结，不含任何速度常量）
     * ============================================================ */

    const STORAGE_KEY_REAL = 'guitar_coach_records';
    const STORAGE_KEY_DEMO = 'guitar_coach_demo_records';

    const RECORD_FIELDS = Object.freeze([
        'ts',
        'source',
        'durationMs',
        'notes',
        'correct',
        'miss',
        'deviation',
        'weak'
    ]);

    const SOURCE_LIST = Object.freeze(['mic', 'click', 'sim']);
    const SOURCE_FALLBACK = 'sim';

    const QUALIFY_MIN_DURATION_MS = 600000;
    const QUALIFY_MIN_SAMPLE = 20;
    const QUALIFY_MIN_RATIO_PERCENT = 40;

    const FIELD_MAX = 1e9;
    const MS_PER_MINUTE = 60000;
    const WEEK_DAY_COUNT = 7;

    // 演示时钟倍率：仅用于演示模式的虚拟时间推进，与 bpm / 速度百分比无关。
    const DEMO_CLOCK_SCALE = 6;

    /* ============================================================
     * 3. 通用工具
     * ============================================================ */

    function isPlainObject(value) {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }

    function toNonNegInt(value) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
            return 0;
        }
        return Math.min(FIELD_MAX, Math.round(value));
    }

    function toNonNegNumber(value) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
            return 0;
        }
        return Math.min(FIELD_MAX, Math.round(value));
    }

    function pad2(value) {
        return String(value).padStart(2, '0');
    }

    function roundPercent(part, total) {
        if (!(total > 0)) {
            return 0;
        }
        const percent = Math.round((part * 100) / total);
        return Math.min(100, Math.max(0, percent));
    }

    /* ============================================================
     * 5. 演示私有层（默认真实模式，无任何公开开关）
     * ============================================================ */

    let demoMode = false;
    const demoMemory = {};
    let demoEpochRealMs = 0;
    let demoEpochVirtualMs = 0;

    function clockNow() {
        if (!demoMode) {
            return Date.now();
        }
        return demoEpochVirtualMs + Math.floor((Date.now() - demoEpochRealMs) * DEMO_CLOCK_SCALE);
    }

    // 仅供 Demo 模块将来通过总装约定的方式触达；当前未被任何对外方法调用，也不挂 window。
    function applyDemoModeInternal(next) {
        const target = next === true;
        if (target === demoMode) {
            return;
        }
        if (target) {
            demoEpochRealMs = Date.now();
            demoEpochVirtualMs = Date.now();
            demoMode = true;
        } else {
            demoMode = false;
        }
    }

    // TODO(总装确认)：演示模式切换入口（P-1）。
    // 本函数与 demoMode 仅在闭包内可见，未被任何对外方法调用，也未挂到 window。
    // 接入方式由总装与 Demo 模块约定；确认后仅在此处补充一行调用说明。
    // 在此之前模块恒以真实模式运行；不得新增 setDemo / window.__setDemoMode / 全局事件。

    /* ============================================================
     * 4. 本地日期工具
     * ============================================================ */

    // 用本地年月日手工拼接：toISOString 会转 UTC，跨时区午夜后会错一天。
    function formatDateLocal(date) {
        const year = String(date.getFullYear()).padStart(4, '0');
        return year + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
    }

    function startOfDayMs(date) {
        return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).getTime();
    }

    // 日历加法而不是加 86400000 毫秒：夏令时切换日一天可能是 23 / 25 小时。
    function addDaysYmd(date, delta) {
        return new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta);
    }

    function dayKeyOfTs(ts) {
        return formatDateLocal(new Date(ts));
    }

    function weekStartMsOf(date) {
        const offset = (date.getDay() + 6) % 7;
        return startOfDayMs(addDaysYmd(date, -offset));
    }

    function buildWeekDates(date) {
        const offset = (date.getDay() + 6) % 7;
        const dates = [];
        for (let i = 0; i < WEEK_DAY_COUNT; i += 1) {
            dates.push(formatDateLocal(addDaysYmd(date, -offset + i)));
        }
        return dates;
    }

    /* ============================================================
     * 6. 记录规范化与统计视图
     * ============================================================ */

    function normalizeSource(value) {
        if (typeof value === 'string') {
            for (let i = 0; i < SOURCE_LIST.length; i += 1) {
                if (value === SOURCE_LIST[i]) {
                    return value;
                }
            }
        }
        return SOURCE_FALLBACK;
    }

    function normalizeRecord(input) {
        const record = isPlainObject(input) ? input : {};
        const ts = typeof record.ts === 'number' && Number.isFinite(record.ts) && record.ts >= 0
            ? Math.round(record.ts)
            : clockNow();
        const source = normalizeSource(record.source);
        const correct = toNonNegInt(record.correct);
        const miss = toNonNegInt(record.miss);
        const deviation = toNonNegInt(record.deviation);
        const weak = toNonNegInt(record.weak);

        // notes 无条件按三项和重算：weak 只是帧数，不参与分母。
        return {
            ts: ts,
            source: source,
            durationMs: toNonNegNumber(record.durationMs),
            notes: correct + miss + deviation,
            correct: correct,
            miss: miss,
            deviation: deviation,
            weak: weak
        };
    }

    // 只读派生：不修改入参；历史脏数据的 notes 同样按三项和重算。
    function toStatsView(record) {
        if (!isPlainObject(record)) {
            return null;
        }
        if (typeof record.ts !== 'number' || !Number.isFinite(record.ts) || record.ts < 0) {
            return null;
        }
        const correct = toNonNegInt(record.correct);
        const miss = toNonNegInt(record.miss);
        const deviation = toNonNegInt(record.deviation);
        return {
            ts: Math.round(record.ts),
            durationMs: toNonNegNumber(record.durationMs),
            notes: correct + miss + deviation,
            correct: correct,
            miss: miss,
            deviation: deviation,
            weak: toNonNegInt(record.weak)
        };
    }

    /* ============================================================
     * 7. 稳定排序
     * ============================================================ */

    function sortTsOf(record) {
        if (isPlainObject(record) && typeof record.ts === 'number' && Number.isFinite(record.ts)) {
            return record.ts;
        }
        return -Infinity;
    }

    // 装饰-排序-还原，不依赖引擎 sort 的稳定性；同毫秒严格保持写入顺序。
    function stableSortByTs(list) {
        const items = [];
        for (let i = 0; i < list.length; i += 1) {
            items.push({ record: list[i], index: i });
        }
        items.sort(function (a, b) {
            const aTs = sortTsOf(a.record);
            const bTs = sortTsOf(b.record);
            if (aTs === bTs) {
                return a.index - b.index;
            }
            if (aTs === -Infinity) {
                return -1;
            }
            if (bTs === -Infinity) {
                return 1;
            }
            return aTs - bTs;
        });

        const sorted = [];
        for (let i = 0; i < items.length; i += 1) {
            sorted.push(items[i].record);
        }
        return sorted;
    }

    /* ============================================================
     * 8. 打卡判定
     * ============================================================ */

    function isQualified(view) {
        if (!view || view.notes < QUALIFY_MIN_SAMPLE) {
            return false;
        }
        if (view.durationMs < QUALIFY_MIN_DURATION_MS) {
            return false;
        }
        // 整数乘法比较，避免 0.40 浮点边界误判；weak 不参与。
        return (view.correct + view.deviation) * 100 >= view.notes * QUALIFY_MIN_RATIO_PERCENT;
    }

    /* ============================================================
     * 9. 存储层
     * ============================================================ */

    function resolveStorageKey(isDemo) {
        return isDemo ? STORAGE_KEY_DEMO : STORAGE_KEY_REAL;
    }

    function readRaw(key, isDemo) {
        if (isDemo) {
            const text = demoMemory[key];
            return typeof text === 'string' ? text : null;
        }
        try {
            return window.localStorage.getItem(key);
        } catch (error) {
            return null;
        }
    }

    function writeRaw(key, isDemo, text) {
        if (isDemo) {
            demoMemory[key] = text;
            return true;
        }
        try {
            window.localStorage.setItem(key, text);
            return true;
        } catch (error) {
            // 隐私模式、配额不足等场景写入失败：只告警，不影响接口返回。
            console.warn('[Storage] 练习记录写入失败（键：' + key + '），可能为隐私模式或存储配额不足。');
            return false;
        }
    }

    // 纯函数：坏 JSON / 非数组 / 任一元素非对象 → 整体空数组，不捞取合法元素。
    function parseRecordList(text) {
        if (typeof text !== 'string' || text === '') {
            return [];
        }
        let parsed = null;
        try {
            parsed = JSON.parse(text);
        } catch (error) {
            return [];
        }
        if (!Array.isArray(parsed)) {
            return [];
        }
        for (let i = 0; i < parsed.length; i += 1) {
            if (!isPlainObject(parsed[i])) {
                return [];
            }
        }
        return parsed.slice();
    }

    function readSortedRecords(isDemo) {
        return stableSortByTs(parseRecordList(readRaw(resolveStorageKey(isDemo), isDemo)));
    }

    /* ============================================================
     * 10. 聚合与连续打卡
     * ============================================================ */

    // 达标日期去重集合，从今天（今天没有则昨天）起逐日回溯，断档停止。
    function computeStreak(qualifiedDates, now) {
        if (!qualifiedDates || qualifiedDates.size === 0) {
            return 0;
        }
        const todayKey = dayKeyOfTs(now);
        const anchor = new Date(now);
        const offset = qualifiedDates.has(todayKey) ? 0 : 1;
        let count = 0;
        while (count <= qualifiedDates.size) {
            const key = formatDateLocal(addDaysYmd(anchor, -offset - count));
            if (!qualifiedDates.has(key)) {
                break;
            }
            count += 1;
        }
        return count;
    }

    /* ============================================================
     * 11. 对外组合层
     * ============================================================ */

    function saveRecord(record) {
        const saved = normalizeRecord(record);
        const isDemo = demoMode;
        const key = resolveStorageKey(isDemo);
        const list = parseRecordList(readRaw(key, isDemo));
        list.push(saved);
        const sorted = stableSortByTs(list);
        writeRaw(key, isDemo, JSON.stringify(sorted));

        return {
            ts: saved.ts,
            source: saved.source,
            durationMs: saved.durationMs,
            notes: saved.notes,
            correct: saved.correct,
            miss: saved.miss,
            deviation: saved.deviation,
            weak: saved.weak
        };
    }

    function loadRecords() {
        const isDemo = demoMode;
        return readSortedRecords(isDemo);
    }

    function getTodayStats() {
        const now = clockNow();
        const isDemo = demoMode;
        const records = readSortedRecords(isDemo);
        const todayStart = startOfDayMs(new Date(now));

        let notes = 0;
        let correct = 0;
        let totalMs = 0;
        let checked = false;
        const qualifiedDates = new Set();

        for (let i = 0; i < records.length; i += 1) {
            const view = toStatsView(records[i]);
            if (!view || view.ts > now) {
                continue;
            }
            const qualified = isQualified(view);
            if (qualified) {
                qualifiedDates.add(dayKeyOfTs(view.ts));
            }
            if (view.ts >= todayStart) {
                notes += view.notes;
                correct += view.correct;
                totalMs += view.durationMs;
                if (qualified) {
                    checked = true;
                }
            }
        }

        return {
            notes: notes,
            correct: correct,
            accuracy: roundPercent(correct, notes),
            minutes: Math.round(totalMs / MS_PER_MINUTE),
            checked: checked,
            streak: computeStreak(qualifiedDates, now)
        };
    }

    function getWeeklyReport() {
        const now = clockNow();
        const isDemo = demoMode;
        const anchor = new Date(now);
        const weekStart = weekStartMsOf(anchor);
        const dates = buildWeekDates(anchor);

        const indexByDate = {};
        for (let i = 0; i < dates.length; i += 1) {
            indexByDate[dates[i]] = i;
        }

        const buckets = [];
        for (let i = 0; i < WEEK_DAY_COUNT; i += 1) {
            buckets.push({ notes: 0, correct: 0, ms: 0, checked: false });
        }

        const records = readSortedRecords(isDemo);
        const qualifiedDates = new Set();

        for (let i = 0; i < records.length; i += 1) {
            const view = toStatsView(records[i]);
            if (!view || view.ts > now) {
                continue;
            }
            const qualified = isQualified(view);
            if (qualified) {
                qualifiedDates.add(dayKeyOfTs(view.ts));
            }
            if (view.ts >= weekStart) {
                const index = indexByDate[dayKeyOfTs(view.ts)];
                if (index !== undefined) {
                    buckets[index].notes += view.notes;
                    buckets[index].correct += view.correct;
                    buckets[index].ms += view.durationMs;
                    if (qualified) {
                        buckets[index].checked = true;
                    }
                }
            }
        }

        const days = [];
        let weekNotes = 0;
        let weekCorrect = 0;
        let weekMs = 0;
        let checkinDays = 0;

        for (let i = 0; i < WEEK_DAY_COUNT; i += 1) {
            const bucket = buckets[i];
            const dayAccuracy = roundPercent(bucket.correct, bucket.notes);
            const dayMinutes = Math.round(bucket.ms / MS_PER_MINUTE);
            days.push({
                date: dates[i],
                notes: bucket.notes,
                accuracy: dayAccuracy,
                minutes: dayMinutes,
                checked: bucket.checked
            });
            weekNotes += bucket.notes;
            weekCorrect += bucket.correct;
            weekMs += bucket.ms;
            if (bucket.checked) {
                checkinDays += 1;
            }
        }

        return {
            days: days,
            weekNotes: weekNotes,
            weekCorrect: weekCorrect,
            weekAccuracy: roundPercent(weekCorrect, weekNotes),
            weekMinutes: Math.round(weekMs / MS_PER_MINUTE),
            checkinDays: checkinDays,
            streak: computeStreak(qualifiedDates, now)
        };
    }

    /* ============================================================
     * 12. 门面安装（唯一全局写入点）
     * ============================================================ */

    function installNamespace() {
        if (typeof window === 'undefined') {
            return;
        }
        if (typeof window.Storage === 'function') {
            try {
                console.info('[Storage] 本模块将用同名对象覆盖浏览器原生 Storage 构造器；localStorage 本身不受影响。');
            } catch (error) { }
        }

        const api = {
            saveRecord: saveRecord,
            loadRecords: loadRecords,
            getTodayStats: getTodayStats,
            getWeeklyReport: getWeeklyReport
        };

        window.Storage = Object.freeze(api);
    }

    installNamespace();
})();

/*
 * ============================================================
 * 控制台自检脚本（不会自动执行；复制下方 IIFE 整段到浏览器控制台运行）
 * ============================================================
 *
 * (function () {
 *   var pass = 0;
 *   var fail = 0;
 *   var prefix = 'guitar_coach_';
 *   var backup = {};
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
 *   function allKeys() {
 *     var keys = [];
 *     for (var i = 0; i < localStorage.length; i += 1) {
 *       var key = localStorage.key(i);
 *       if (key) { keys.push(key); }
 *     }
 *     return keys;
 *   }
 *
 *   function prefixedKeys() {
 *     return allKeys().filter(function (key) { return key.indexOf(prefix) === 0; });
 *   }
 *
 *   function resetKeys() {
 *     prefixedKeys().forEach(function (key) { localStorage.removeItem(key); });
 *   }
 *
 *   function dayOffsetTs(daysAgo) {
 *     var now = new Date();
 *     return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 10, 0, 0).getTime();
 *   }
 *
 *   function qualifiedRecord(daysAgo) {
 *     return {
 *       ts: dayOffsetTs(daysAgo),
 *       durationMs: 600000,
 *       notes: 25,
 *       correct: 20,
 *       miss: 3,
 *       deviation: 2
 *     };
 *   }
 *
 *   var S = window.Storage;
 *   var keysBefore = prefixedKeys();
 *   var allKeysBefore = allKeys();
 *   keysBefore.forEach(function (key) { backup[key] = localStorage.getItem(key); });
 *
 *   try {
 *     resetKeys();
 *
 *     var emptyList = S.loadRecords();
 *     var emptyStats = S.getTodayStats();
 *     check('1. 空数据基线', Array.isArray(emptyList) && emptyList.length === 0
 *       && emptyStats.notes === 0 && emptyStats.correct === 0 && emptyStats.accuracy === 0
 *       && emptyStats.minutes === 0 && emptyStats.checked === false && emptyStats.streak === 0);
 *
 *     resetKeys();
 *     S.saveRecord({ durationMs: 600000, notes: 25, correct: 20, miss: 3, deviation: 2 });
 *     var stats2 = S.getTodayStats();
 *     check('2. 达标记录使今日 checked=true', stats2.checked === true
 *       && stats2.accuracy === 80 && stats2.minutes === 10);
 *
 *     resetKeys();
 *     S.saveRecord({ durationMs: 599000, notes: 25, correct: 20, miss: 3, deviation: 2 });
 *     var stats3 = S.getTodayStats();
 *     check('3. 时长阈值 599000ms 不达标', stats3.checked === false && stats3.minutes === 10);
 *
 *     resetKeys();
 *     S.saveRecord({ durationMs: 600000, notes: 19, correct: 16, miss: 2, deviation: 1 });
 *     check('4. 样本阈值 notes=19 不达标', S.getTodayStats().checked === false);
 *
 *     resetKeys();
 *     S.saveRecord({ durationMs: 600000, notes: 25, correct: 6, miss: 15, deviation: 4 });
 *     check('5a. 占比正好 0.40 达标', S.getTodayStats().checked === true);
 *     resetKeys();
 *     S.saveRecord({ durationMs: 600000, notes: 25, correct: 6, miss: 16, deviation: 3 });
 *     check('5b. 占比略低于 0.40 不达标', S.getTodayStats().checked === false);
 *
 *     resetKeys();
 *     var baseTs = Date.now() - 1000;
 *     S.saveRecord({ ts: baseTs + 300, durationMs: 1000 });
 *     S.saveRecord({ ts: baseTs + 100, durationMs: 1000 });
 *     S.saveRecord({ ts: baseTs + 200, durationMs: 1000 });
 *     S.saveRecord({ ts: baseTs + 50, durationMs: 1111 });
 *     S.saveRecord({ ts: baseTs + 50, durationMs: 2222 });
 *     var sortedList = S.loadRecords();
 *     var ascOk = true;
 *     for (var si = 1; si < sortedList.length; si += 1) {
 *       if (sortedList[si].ts < sortedList[si - 1].ts) { ascOk = false; }
 *     }
 *     var sameOrderOk = false;
 *     for (var sj = 0; sj < sortedList.length - 1; sj += 1) {
 *       if (sortedList[sj].ts === baseTs + 50 && sortedList[sj + 1].ts === baseTs + 50) {
 *         sameOrderOk = sortedList[sj].durationMs === 1111 && sortedList[sj + 1].durationMs === 2222;
 *       }
 *     }
 *     check('6. 排序与同毫秒保序、不去重', sortedList.length === 5 && ascOk && sameOrderOk);
 *
 *     resetKeys();
 *     var norm1 = S.saveRecord({ durationMs: 1000 });
 *     check('7a. 缺失字段补齐与 notes 重算',
 *       Object.keys(norm1).length === 8 && norm1.notes === 0 && norm1.correct === 0
 *       && norm1.source === 'sim' && norm1.durationMs === 1000);
 *     resetKeys();
 *     var norm2 = S.saveRecord({ durationMs: 1000, notes: 100, correct: 20, miss: 3, deviation: 2 });
 *     check('7b. notes 强制重算为 25', norm2.notes === 25);
 *     resetKeys();
 *     var norm3 = S.saveRecord({ durationMs: 1000, weak: 10, correct: 0 });
 *     check('7c. weak 原样保留且不进分母', norm3.weak === 10 && norm3.notes === 0);
 *
 *     resetKeys();
 *     S.saveRecord(qualifiedRecord(0));
 *     S.saveRecord(qualifiedRecord(1));
 *     S.saveRecord(qualifiedRecord(2));
 *     check('8. 连续 3 天 streak=3',
 *       S.getTodayStats().streak === 3 && S.getWeeklyReport().streak === 3);
 *
 *     resetKeys();
 *     S.saveRecord(qualifiedRecord(0));
 *     S.saveRecord(qualifiedRecord(2));
 *     check('9. 中间断档后 streak 重置为 1', S.getTodayStats().streak === 1);
 *
 *     resetKeys();
 *     var week = S.getWeeklyReport();
 *     var weekOk = week.days.length === 7;
 *     var firstDay = new Date(week.days[0].date + 'T00:00:00');
 *     weekOk = weekOk && firstDay.getDay() === 1;
 *     var weekContinuous = true;
 *     for (var wi = 1; wi < week.days.length; wi += 1) {
 *       var prevDay = new Date(week.days[wi - 1].date + 'T00:00:00');
 *       var thisDay = new Date(week.days[wi].date + 'T00:00:00');
 *       if (Math.round((thisDay - prevDay) / 86400000) !== 1) { weekContinuous = false; }
 *     }
 *     var fieldsOk = week.days.every(function (day) {
 *       return 'date' in day && 'notes' in day && 'accuracy' in day
 *         && 'minutes' in day && 'checked' in day;
 *     });
 *     check('10. 周报固定 7 项且周一到周日', weekOk && weekContinuous && fieldsOk);
 *
 *     resetKeys();
 *     var nowTs = Date.now();
 *     var nowDate = new Date(nowTs);
 *     var mondayOffset = (nowDate.getDay() + 6) % 7;
 *     var mondayTs = new Date(nowDate.getFullYear(), nowDate.getMonth(),
 *       nowDate.getDate() - mondayOffset, 10, 0, 0).getTime();
 *     S.saveRecord({ ts: mondayTs, durationMs: 600000, notes: 25, correct: 20, miss: 3, deviation: 2 });
 *     var todayTs = nowTs - 1000;
 *     if (new Date(todayTs).getDate() !== nowDate.getDate()) { todayTs = nowTs; }
 *     if (mondayOffset > 0) {
 *       S.saveRecord({ ts: todayTs, durationMs: 600000, notes: 25, correct: 20, miss: 3, deviation: 2 });
 *     }
 *     var week2 = S.getWeeklyReport();
 *     var expectedDays = mondayOffset > 0 ? 2 : 1;
 *     check('11. 周报逐日聚合与 checkinDays',
 *       week2.days[0].checked === true && week2.checkinDays === expectedDays
 *       && week2.weekNotes === 25 * expectedDays);
 *
 *     resetKeys();
 *     S.saveRecord({ durationMs: 600000, notes: 25, correct: 20, miss: 3, deviation: 2, weak: 999 });
 *     var stats12 = S.getTodayStats();
 *     check('12. weak 不影响分母', stats12.checked === true
 *       && stats12.notes === 25 && stats12.accuracy === 80);
 *
 *     resetKeys();
 *     localStorage.setItem('guitar_coach_records', '{bad json');
 *     var badOk = false;
 *     try { badOk = S.loadRecords().length === 0; } catch (error) {}
 *     var rawUnchanged = localStorage.getItem('guitar_coach_records') === '{bad json';
 *     var badStats = S.getTodayStats();
 *     var badWeek = S.getWeeklyReport();
 *     check('13. 坏 JSON 容错且读取不回写', badOk && rawUnchanged
 *       && badStats.notes === 0 && badWeek.checkinDays === 0 && badWeek.streak === 0
 *       && badWeek.days.length === 7);
 *
 *     resetKeys();
 *     var structuralCases = ['{"a":1}', '[1,"x",null]', '[{"ts":1700000000000},1]'];
 *     var structuralOk = structuralCases.every(function (text) {
 *       localStorage.setItem('guitar_coach_records', text);
 *       return S.loadRecords().length === 0;
 *     });
 *     check('14. 非数组 / 元素非法整体降级', structuralOk);
 *
 *     resetKeys();
 *     var beforeTestKeys = allKeys();
 *     S.saveRecord({ durationMs: 1000 });
 *     var realBefore = localStorage.getItem('guitar_coach_records');
 *     var demoBefore = localStorage.getItem('guitar_coach_demo_records');
 *     S.getTodayStats();
 *     S.getWeeklyReport();
 *     var readonlyOk = localStorage.getItem('guitar_coach_records') === realBefore
 *       && localStorage.getItem('guitar_coach_demo_records') === demoBefore;
 *     var newKeys = allKeys().filter(function (key) { return beforeTestKeys.indexOf(key) === -1; });
 *     var prefixOk = newKeys.every(function (key) { return key.indexOf(prefix) === 0; });
 *     var facadeOk = Object.keys(window.Storage).length === 4 && Object.isFrozen(window.Storage);
 *     var internals = ['demoMode', 'demoMemory', 'resolveStorageKey', 'normalizeRecord',
 *       'toStatsView', 'stableSortByTs', 'isQualified', 'parseRecordList', 'computeStreak',
 *       'clockNow', 'applyDemoModeInternal', 'DEMO_CLOCK_SCALE', 'STORAGE_KEY_REAL'];
 *     var cleanOk = internals.every(function (name) { return !(name in window); });
 *     check('15. key 前缀 / 只读 / 门面 / 内部名', readonlyOk && prefixOk && facadeOk && cleanOk);
 *   } finally {
 *     try {
 *       resetKeys();
 *       keysBefore.forEach(function (key) {
 *         if (backup[key] !== null) { localStorage.setItem(key, backup[key]); }
 *       });
 *     } catch (restoreError) {
 *       console.warn('WARN | 数据恢复失败，请手动检查 guitar_coach_ 前缀键');
 *     }
 *     console.log('RESULT: ' + pass + ' passed, ' + fail + ' failed');
 *   }
 * })();
 */