/**
 * 指弹吉他 AI 陪练智能体 · 节拍器模块
 *
 * 职责：
 *   1. 用 Web Audio API 合成强弱拍 click，作为练习的速度基准。
 *   2. 按拍号循环通报拍序（0 起始），供外部联动 UI。
 *   3. 记住上次的 bpm 与拍号，供未传参时兜底。
 *
 * 对外契约（冻结，仅以下四项，不增不减不改名）：
 *   window.Metronome.start(bpm, timeSig)
 *   window.Metronome.stop()
 *   window.Metronome.setBpm(bpm)
 *   window.Metronome.onBeat(beatIndex)   // 赋值钩子：window.Metronome.onBeat = (i) => {}
 *
 * 依赖：浏览器原生 Web Audio API、localStorage（键 guitar_coach_metronome_setting）。
 * 约束：
 *   - 内部状态全部封闭在 IIFE 闭包内，唯一全局写入点是 window.Metronome。
 *   - 不内建任何默认 BPM / 默认速度常量；速度一律由调用方通过 start / setBpm 传入。
 *   - 不自建渐进定时器与渐进参数，渐进由外部按节奏调用 setBpm 驱动。
 *   - 不处理演示模式的数据前缀，前缀隔离由总装 / Demo 模块负责。
 */
(function () {
    'use strict';

    /* ============================================================
     * 1. 常量区（仅技术参数，不含任何默认速度 / 默认 BPM）
     * ============================================================ */

    const STORAGE_KEY = 'guitar_coach_metronome_setting';

    const LOOKAHEAD_SEC = 0.1;
    const POLL_INTERVAL_MS = 25;
    const START_DELAY_SEC = 0.06;

    const MIN_BPM = 40;
    const MAX_BPM = 240;

    const BEATS_PER_BAR = Object.freeze({ '2/4': 2, '3/4': 3, '4/4': 4 });

    const FREQ_ACCENT = 1200;
    const FREQ_WEAK = 800;
    const PEAK_ACCENT = 0.55;
    const PEAK_WEAK = 0.25;
    const ATTACK_SEC = 0.002;
    const DECAY_SEC = 0.045;
    const CLICK_LIFE_SEC = 0.05;

    const MASTER_GAIN = 0.8;

    const MAX_LATE_SEC = 0.25;
    const MAX_CATCHUP_PER_TICK = 4;

    /* ============================================================
     * 2. 闭包状态（全部私有，绝不挂到 window）
     * ============================================================ */

    const state = {
        running: false,
        runId: 0,
        currentBpm: 0,
        currentTimeSig: '4/4',
        beatsPerBar: 4,
        beatIndex: 0,
        nextNoteTimeSec: 0,
        pollTimerHandle: null,
        audioCtx: null,
        masterGain: null,
        pendingTimers: new Set(),
        activeSources: new Set(),
        memorySetting: null,
        cachedDefaultBpm: null
    };

    // 运行期需要持续修改字段值，因此对 state 使用 seal（锁定字段集合、允许改值）。
    // 不用 freeze：freeze 会连字段值一起冻结，节拍器将无法推进任何状态。
    Object.seal(state);

    // 事件钩子的真实载体，默认空操作，保证未赋值时每拍调用也不报错。
    function noop() { }

    let onBeatHandler = noop;

    /* ============================================================
     * 3. 参数与拍号工具（纯函数）
     * ============================================================ */

    function isFiniteNumber(value) {
        return typeof value === 'number' && Number.isFinite(value);
    }

    function clampBpm(value) {
        return Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(value)));
    }

    // 非有限数值一律视为"未传"，交由调用方走缺省链；有限数值取整后钳制到区间边界。
    function normalizeBpm(value) {
        return isFiniteNumber(value) ? clampBpm(value) : undefined;
    }

    // 严格白名单匹配：不做 trim、不做大小写归一，任何非法输入都回退到 4/4。
    function normalizeTimeSig(value) {
        if (value === '2/4' || value === '3/4' || value === '4/4') {
            return value;
        }
        return '4/4';
    }

    function beatsPerBarOf(timeSig) {
        const beats = BEATS_PER_BAR[timeSig];
        return isFiniteNumber(beats) ? beats : 4;
    }

    /* ============================================================
     * 4. 时基与可选缺省速度解析
     * ============================================================ */

    // 音频时钟是节拍的唯一时基；上下文尚未创建时返回 null，由调度器静默降级。
    function nowSec() {
        return state.audioCtx ? state.audioCtx.currentTime : null;
    }

    // 全局 DEFAULT_SPEED_PERCENT 只是可选参考：仅取数值直接作为 BPM，不做百分比换算。
    // 缺失或不合法时静默返回 null，不告警、不抛错、不写全局。
    function readOptionalDefaultBpm() {
        if (state.cachedDefaultBpm !== null) {
            return state.cachedDefaultBpm;
        }
        try {
            const value = window.DEFAULT_SPEED_PERCENT;
            if (isFiniteNumber(value)) {
                state.cachedDefaultBpm = clampBpm(value);
                return state.cachedDefaultBpm;
            }
        } catch (error) {
            // 读取全局常量本身失败也属于"缺失"，按正常路径继续。
        }
        return null;
    }

    // 优先级：显式 bpm → 存档 bpm → 可选全局数值；都没有则返回 null（静默不启动）。
    // 显式传参时根本不读取全局常量，因此常量有没有都不影响传入速度。
    function resolveStartBpm(bpmArg, savedBpm) {
        const explicitBpm = normalizeBpm(bpmArg);
        if (explicitBpm !== undefined) {
            return explicitBpm;
        }
        const storedBpm = normalizeBpm(savedBpm);
        if (storedBpm !== undefined) {
            return storedBpm;
        }
        return readOptionalDefaultBpm();
    }

    // 拍号优先级：显式合法值 → 未传时用存档合法值 → 4/4。
    // 显式传入但不合法（含 null、''、'6/8'）直接回退 4/4，不再参考存档。
    function resolveStartTimeSig(timeSigArg, savedTimeSig) {
        if (timeSigArg !== undefined) {
            return normalizeTimeSig(timeSigArg);
        }
        if (savedTimeSig !== undefined && savedTimeSig !== null && BEATS_PER_BAR[savedTimeSig] !== undefined) {
            return savedTimeSig;
        }
        return '4/4';
    }

    /* ============================================================
     * 5. 存储层（单键读写，全部容错）
     * ============================================================ */

    // 存档只认 { bpm, timeSig } 两个字段：
    // 非 JSON / 非对象 / 缺字段 / bpm 非有限数 一律视为无存档；
    // bpm 越界钳制、timeSig 非法回落 4/4，属于可修复的损坏。
    function parseSetting(raw) {
        if (typeof raw !== 'string') {
            return null;
        }
        let data = null;
        try {
            data = JSON.parse(raw);
        } catch (error) {
            return null;
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            return null;
        }
        if (!('bpm' in data) || !('timeSig' in data)) {
            return null;
        }
        if (!isFiniteNumber(data.bpm)) {
            return null;
        }
        return {
            bpm: clampBpm(data.bpm),
            timeSig: normalizeTimeSig(data.timeSig)
        };
    }

    function loadMemorySetting() {
        let raw = null;
        try {
            raw = window.localStorage.getItem(STORAGE_KEY);
        } catch (error) {
            raw = null;
        }
        state.memorySetting = parseSetting(raw);
        return state.memorySetting;
    }

    function writeSetting(bpm, timeSig) {
        const setting = { bpm: bpm, timeSig: timeSig };
        state.memorySetting = setting;
        try {
            window.localStorage.setItem(STORAGE_KEY, JSON.stringify(setting));
        } catch (error) {
            // 隐私模式、配额超限等场景写入失败不影响发声与后续操作。
            console.warn('[Metronome] 设置写入失败，已忽略：', error);
        }
    }

    /* ============================================================
     * 6. 音频层（惰性上下文、静默恢复、强弱拍合成、立即静音）
     * ============================================================ */

    function ensureAudioContext() {
        if (state.audioCtx) {
            return;
        }
        const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextCtor) {
            console.warn('[Metronome] 当前浏览器不支持 Web Audio API，将以静默方式运行。');
            return;
        }
        try {
            const ctx = new AudioContextCtor();
            const masterGain = ctx.createGain();
            masterGain.gain.value = MASTER_GAIN;
            masterGain.connect(ctx.destination);
            state.audioCtx = ctx;
            state.masterGain = masterGain;
        } catch (error) {
            state.audioCtx = null;
            state.masterGain = null;
            console.warn('[Metronome] 音频上下文创建失败，将以静默方式运行：', error);
        }
    }

    // 浏览器要求用户手势后才允许出声；恢复失败必须静默降级，不能影响 UI 与接口返回。
    function resumeAudioContext() {
        const ctx = state.audioCtx;
        if (!ctx) {
            return;
        }
        try {
            if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
                const result = ctx.resume();
                if (result && typeof result.catch === 'function') {
                    result.catch(function () { });
                }
            }
        } catch (error) {
            // 静默降级：无声但不抛异常。
        }
    }

    function scheduleClick(isAccent, whenSec) {
        const ctx = state.audioCtx;
        const masterGain = state.masterGain;
        if (!ctx || !masterGain) {
            return;
        }

        let oscillator = null;
        let gain = null;
        try {
            oscillator = ctx.createOscillator();
            gain = ctx.createGain();

            oscillator.type = 'sine';
            oscillator.frequency.setValueAtTime(isAccent ? FREQ_ACCENT : FREQ_WEAK, whenSec);

            // 2ms 起音避免阶跃爆音，45ms 指数衰减形成短促"嗒"声。
            gain.gain.setValueAtTime(0.0001, whenSec);
            gain.gain.linearRampToValueAtTime(isAccent ? PEAK_ACCENT : PEAK_WEAK, whenSec + ATTACK_SEC);
            gain.gain.exponentialRampToValueAtTime(0.0001, whenSec + ATTACK_SEC + DECAY_SEC);

            oscillator.connect(gain);
            gain.connect(masterGain);

            const entry = { osc: oscillator, gain: gain, stopAtSec: whenSec + CLICK_LIFE_SEC };
            state.activeSources.add(entry);
            oscillator.onended = function () {
                state.activeSources.delete(entry);
                try {
                    oscillator.disconnect();
                    gain.disconnect();
                } catch (error) {
                    // 节点已断开时再次断开是安全的，忽略即可。
                }
            };

            oscillator.start(whenSec);
            oscillator.stop(whenSec + CLICK_LIFE_SEC);
        } catch (error) {
            // 单拍发声失败只跳过本次声音，不中断拍序推进与 onBeat 通报。
            if (oscillator) {
                try {
                    oscillator.disconnect();
                } catch (disconnectError) { }
            }
            if (gain) {
                try {
                    gain.disconnect();
                } catch (disconnectError) { }
            }
            console.warn('[Metronome] 本次节拍发声失败，已跳过：', error);
        }
    }

    // stop 必须"立即"静音：已排程未响的拍也要一并取消，避免残留节拍声。
    function silenceAll() {
        const ctx = state.audioCtx;
        const now = ctx ? ctx.currentTime : 0;
        state.activeSources.forEach(function (entry) {
            try {
                entry.gain.gain.cancelScheduledValues(now);
                entry.gain.gain.setValueAtTime(0, now);
            } catch (error) { }
            try {
                entry.osc.stop(now + 0.005);
            } catch (error) {
                // 节点可能已经停止，二次 stop 会抛 InvalidStateError，忽略即可。
            }
        });
        state.activeSources.clear();
    }

    /* ============================================================
     * 7. 通知层（补偿定时器台账、过期校验、异常隔离）
     * ============================================================ */

    function invokeOnBeat(beat, runId, handle) {
        state.pendingTimers.delete(handle);
        // runId + running 双校验：旧运行残留的回调不得污染当前运行。
        if (!state.running || runId !== state.runId) {
            return;
        }
        try {
            onBeatHandler(beat);
        } catch (error) {
            // 外部钩子自身异常只记录，不中断后续拍。
            console.error('[Metronome] onBeat 回调异常：', error);
        }
    }

    function armNotify(beat, whenSec, runId) {
        const ctx = state.audioCtx;
        if (!ctx) {
            return;
        }
        let delayMs = 0;
        try {
            delayMs = notifyDelayMs(whenSec, ctx.currentTime);
        } catch (error) {
            delayMs = 0;
        }
        let handle = null;
        handle = window.setTimeout(function () {
            invokeOnBeat(beat, runId, handle);
        }, delayMs);
        state.pendingTimers.add(handle);
    }

    function clearAllNotifies() {
        state.pendingTimers.forEach(function (handle) {
            try {
                window.clearTimeout(handle);
            } catch (error) { }
        });
        state.pendingTimers.clear();
    }

    /* ============================================================
     * 8. 调度器（25ms 轮询 + 100ms 预排 + 欠拍重锚）
     * ============================================================ */

    function intervalSecOf(bpm) {
        return 60 / bpm;
    }

    function nextBeatTime(nextNoteTimeSec, bpm) {
        return nextNoteTimeSec + intervalSecOf(bpm);
    }

    function advanceBeatIndex(index, beatsPerBar) {
        return beatsPerBar > 0 ? (index + 1) % beatsPerBar : 0;
    }

    function notifyDelayMs(scheduledSec, currentSec) {
        return Math.max(0, (scheduledSec - currentSec) * 1000);
    }

    function shouldReanchor(nowSecValue, nextNoteTimeSec) {
        return nowSecValue - nextNoteTimeSec > MAX_LATE_SEC;
    }

    function stopPolling() {
        if (state.pollTimerHandle !== null) {
            try {
                window.clearInterval(state.pollTimerHandle);
            } catch (error) { }
            state.pollTimerHandle = null;
        }
    }

    function startPolling() {
        stopPolling();
        state.pollTimerHandle = window.setInterval(schedulerTick, POLL_INTERVAL_MS);
    }

    function schedulerTick() {
        if (!state.running) {
            return;
        }
        const now = nowSec();
        if (now === null) {
            return;
        }
        if (state.currentBpm <= 0) {
            return;
        }

        // 主线程被长时间阻塞（典型为后台节流）时不补发欠拍，只把时基重锚到当前时刻，
        // 拍序保持不变，避免一次爆发式"连击"。
        if (shouldReanchor(now, state.nextNoteTimeSec)) {
            state.nextNoteTimeSec = now + START_DELAY_SEC;
        }

        const runId = state.runId;
        let catchup = 0;
        while (
            state.nextNoteTimeSec < now + LOOKAHEAD_SEC &&
            catchup < MAX_CATCHUP_PER_TICK
        ) {
            const beat = state.beatIndex;
            const whenSec = state.nextNoteTimeSec;

            scheduleClick(beat === 0, whenSec);
            armNotify(beat, whenSec, runId);

            // 此处读取 currentBpm，是 setBpm 的"下一拍生效"唯一入口。
            state.nextNoteTimeSec = nextBeatTime(whenSec, state.currentBpm);
            state.beatIndex = advanceBeatIndex(beat, state.beatsPerBar);
            catchup += 1;
        }
    }

    /* ============================================================
     * 9. 生命周期（内部清理 / start / stop / setBpm）
     * ============================================================ */

    // 只清调度现场，不写存储、不改速度与拍号，保证"运行中再次 start"可安全重建。
    function internalReset() {
        stopPolling();
        clearAllNotifies();
        silenceAll();
        state.beatIndex = 0;
        state.nextNoteTimeSec = 0;
        state.running = false;
    }

    function start(bpm, timeSig) {
        try {
            const saved = state.memorySetting;
            const savedBpm = saved ? saved.bpm : null;
            const savedTimeSig = saved ? saved.timeSig : undefined;

            // 显式传参优先；全局常量只在"未传且无存档"时作为可选参考，缺失不影响带参调用。
            const resolvedBpm = resolveStartBpm(bpm, savedBpm);
            if (resolvedBpm === null || resolvedBpm === undefined) {
                // 没有任何速度来源：静默不启动，不告警、不写存储。
                return;
            }
            const resolvedTimeSig = resolveStartTimeSig(timeSig, savedTimeSig);

            // 每次 start 都从第 0 拍重新开始，所以先彻底清理上一次运行现场。
            internalReset();
            state.runId += 1;
            state.currentBpm = resolvedBpm;
            state.currentTimeSig = resolvedTimeSig;
            state.beatsPerBar = beatsPerBarOf(resolvedTimeSig);
            state.beatIndex = 0;

            writeSetting(resolvedBpm, resolvedTimeSig);

            ensureAudioContext();
            resumeAudioContext();

            const ctx = state.audioCtx;
            state.nextNoteTimeSec = (ctx ? ctx.currentTime : 0) + START_DELAY_SEC;

            startPolling();
            state.running = true;
        } catch (error) {
            // 对外接口永不抛出；异常只记录在控制台。
            console.error('[Metronome] 启动失败：', error);
        }
    }

    function stop() {
        // 幂等出口：未运行时重复 stop 直接返回，不重复清理也不报错。
        if (!state.running) {
            return;
        }
        // 先置位 running，立刻阻断所有在途回调的业务动作，再逐项清理。
        state.running = false;
        stopPolling();
        clearAllNotifies();
        silenceAll();
        state.beatIndex = 0;
        state.nextNoteTimeSec = 0;
    }

    function setBpm(bpm) {
        try {
            const normalized = normalizeBpm(bpm);
            if (normalized === undefined) {
                // 非有限数值视为无效调用：不改状态、不写存储，零副作用。
                return;
            }
            // 只改速度，不触碰 nextNoteTimeSec / beatIndex / 已排程拍，
            // 新速度会在推进下一拍时被读取，从而实现"下一拍生效、拍序不中断"。
            state.currentBpm = normalized;
            writeSetting(normalized, state.currentTimeSig);
        } catch (error) {
            console.error('[Metronome] 调速失败：', error);
        }
    }

    /* ============================================================
     * 10. 门面安装（onBeat 访问器 + 唯一全局写入 + 初始化读存档）
     * ============================================================ */

    function installNamespace() {
        if (window.Metronome) {
            try {
                console.info('[Metronome] 检测到已存在的 window.Metronome，将被本模块覆盖。');
            } catch (error) { }
        }

        // 门面对象不冻结：一旦 Object.freeze，访问器 onBeat 的 setter 会失效，
        // 外部赋值将静默失败，UI 拍点联动随之全部失效。
        const api = {
            start: start,
            stop: stop,
            setBpm: setBpm,
            get onBeat() {
                return onBeatHandler;
            },
            set onBeat(handler) {
                onBeatHandler = typeof handler === 'function' ? handler : noop;
            }
        };

        // 唯一全局写入点
        window.Metronome = api;
    }

    installNamespace();
    loadMemorySetting();
})();