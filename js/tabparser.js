/* ============================================================
 * 指弹吉他 AI 陪练智能体 · Tab 谱解析模块（tabparser.js）
 *
 * 一、模块职责
 *   把谱面全文解析为音符序列，供曲库、播放、练习进度等模块使用。
 *   本模块只做纯计算：不渲染、不发声、不读取文件、不访问网络、
 *   不操作 DOM、不使用定时器、不读写存储、不打印日志。
 *   任意输入都不抛异常，全部容错通过返回值表达。
 *
 * 二、对外接口（冻结，不增不减不改名）
 *   window.TabParser.parse(text)
 *   入参：谱面全文 string
 *   出参：同步返回数组，元素为
 *     { string, fret, duration, beat, chord? }
 *     - string：1-6，1 = 最上行（高音 E 弦），6 = 最下行（低音 E 弦）
 *     - fret：0-24，0 = 空弦
 *     - beat：全曲累计拍位（四分音符，从 0 起，跨块累加）
 *     - duration：单位拍，= 同弦下一音拍位差；同弦块内末音延续到块尾
 *     - chord：可选字段，来自 [Chord] 标签，无标签时该键不存在
 *   同一拍位多根弦有音 = 和弦，各自产出一条 note，beat 相同。
 *   非字符串、空串、纯空白、无任何可识别谱行 → 返回新的 []。
 *
 * 三、网格规则 R（必须原样遵守）
 *   1. 行首 | 之后，仅当第 1 个字符为 - 时，零宽跳过这 1 个字符；
 *      其后连续的 - 全部作为正常计时列逐个累计，严禁吞掉整段前导 -。
 *      每行独立判定、每行最多生效一次；行内后续 | 只作边界，不触发留白。
 *   2. 1 计时列 = 十六分音符 = 0.25 拍；内部用整数 tick 累计，输出时 /4。
 *   3. 字符与计时列：
 *      -：1 字符槽 / 1 计时列，不产音
 *      一位数字 0-9：1 字符槽 / 1 计时列，产 1 条 note
 *      两位品号 10-24：2 字符槽 / 1 计时列，第 2 字符为延续格，不产第二条 note
 *      两位字形 25-99：2 字符槽 / 0 计时列（零推进），不产音
 *      h/p/s/b/r：1 字符槽 / 0 计时列，不产音，不延长前一音
 *      x：1 字符槽 / 1 计时列，不产音，不计入任何统计
 *      |：0 字符槽 / 0 计时列
 *      非法字符：1 字符槽 / 0 计时列，跳过该列继续解析
 *   4. 字符槽（slot）用于块长，计时列（tick）用于 beat，两者禁止混用。
 *
 * 四、块长与拍号兜底
 *   块长 = 该块弦序 1 行跳过左侧留白后的字符槽数（1 槽 = 0.25 拍）。
 *   1 弦行零宽时按拍号兜底：
 *     4/4 → 16、3/4 → 12、2/4 → 8、3/8 → 6、6/8 → 12，未识别 → 16。
 *   1 弦行缺失时退化取其余弦行字符槽最大值，仍为 0 才用兜底值。
 *   beat 跨块累加，不因拍号变化重置；空块也推进 beat，不产音符。
 *
 * 五、加载形态与全局写入
 *   经典 <script src> + IIFE + 'use strict'，禁止 import/export、
 *   import.meta、type=module。浏览器唯一全局写入点 window.TabParser；
 *   Node 下退化为 globalThis.TabParser，便于 require 后直接回归测试。
 *   对外能力对象 Object.freeze；整体替换与属性改写均无效且不抛错。
 * ============================================================ */
(function () {
    'use strict';

    /* ============================================================
     * 1. 常量区
     * ============================================================ */

    const TICKS_PER_BEAT = 4;
    const STRINGS_PER_BLOCK = 6;
    const MIN_DURATION_TICKS = 1;
    const FRET_MIN = 0;
    const FRET_MAX = 24;
    const TECHNIQUE_CHARS = 'hpsbr';
    const STRING_NAME_CHARS = 'eEbBgGdDaA';
    const MUTE_CHAR = 'x';
    const BAR_CHAR = '|';
    const DEFAULT_TIME_SIG = '4/4';
    const SIG_FALLBACK_SLOTS = Object.freeze({
        '4/4': 16,
        '3/4': 12,
        '2/4': 8,
        '3/8': 6,
        '6/8': 12
    });
    const DEFAULT_FALLBACK_SLOTS = 16;
    const TIME_SIG_PATTERN = /拍号\s*[:：]\s*(\d+)\s*\/\s*(\d+)/;

    /* ============================================================
     * 2. 宿主取得、冻结门面与唯一全局装配
     * ============================================================ */

    // 浏览器取 window，Node 取 globalThis；不访问任何 DOM 能力。
    function readHost() {
        if (typeof window !== 'undefined' && window) {
            return window;
        }
        if (typeof globalThis !== 'undefined' && globalThis) {
            return globalThis;
        }
        return null;
    }

    // 对外能力对象：parse 用访问器属性承载，空 setter 使外部改写静默失效。
    // Object.freeze 只锁定可配置性，不移除 setter，因此严格模式赋值也不抛。
    const api = Object.freeze({
        get parse() {
            return parse;
        },
        set parse(_ignored) {
            // 故意为空：下游改写被忽略，不抛错。
        }
    });

    // 冻结能力对象并装配唯一全局入口；重复调用幂等；加载期绝不抛出。
    function installNamespace(host) {
        if (!host) {
            return;
        }

        try {
            if (host.TabParser === api) {
                return;
            }
        } catch (existingError) {
            // 读取旧全局失败时继续尝试装配。
        }

        try {
            Object.defineProperty(host, 'TabParser', {
                get: function () {
                    return api;
                },
                set: function () {
                    // 整体替换被忽略，不抛错。
                },
                enumerable: true,
                configurable: false
            });
        } catch (defineError) {
            try {
                host.TabParser = api;
            } catch (assignError) {
                // 宿主不允许写入时不抛错，保持加载期静默。
            }
        }
    }

    /* ============================================================
     * 3. 公共入口
     * ============================================================ */

    // 谱面全文 → Note[]；类型/空白守卫；两遍扫描；任意分支不抛。
    function parse(text) {
        let ctx = null;

        try {
            if (typeof text !== 'string') {
                return emptyResult();
            }
            if (text.trim() === '') {
                return emptyResult();
            }

            const lines = splitLines(text);
            const meta = readTimeSig(lines);

            ctx = {
                pendingChord: null,
                globalTick: 0,
                buffer: [],
                bufferChord: null,
                out: []
            };

            for (let i = 0; i < lines.length; i++) {
                const cls = classifyLine(lines[i]);

                if (cls.kind === 'meta') {
                    continue;
                }

                if (cls.kind === 'chord') {
                    if (cls.chord.action === 'set') {
                        ctx.pendingChord = cls.chord.name;
                    } else if (cls.chord.action === 'clear') {
                        ctx.pendingChord = null;
                    }
                    continue;
                }

                if (cls.kind === 'bar') {
                    if (ctx.buffer.length === 0) {
                        // 和弦在块首行时刻定格，块中间再出现的标签只影响下一块。
                        ctx.bufferChord = ctx.pendingChord;
                    }

                    ctx.buffer.push({
                        stringNo: ctx.buffer.length + 1,
                        content: extractBarContent(cls.line)
                    });

                    if (ctx.buffer.length === STRINGS_PER_BLOCK) {
                        const result = settleBlock(
                            ctx.buffer,
                            ctx.bufferChord,
                            ctx.globalTick,
                            meta
                        );
                        appendNotes(ctx.out, result.notes);
                        ctx.globalTick += result.lengthTicks;
                        ctx.buffer = [];
                        ctx.bufferChord = null;
                    }
                    continue;
                }

                // ignore：空行、说明行等不重置六行缓冲，也不计入弦序。
            }

            // 残块按可用行数宽容收尾；缺行视为空，不补造音符。
            if (ctx.buffer.length > 0) {
                const result = settleBlock(
                    ctx.buffer,
                    ctx.bufferChord,
                    ctx.globalTick,
                    meta
                );
                appendNotes(ctx.out, result.notes);
                ctx.globalTick += result.lengthTicks;
                ctx.buffer = [];
            }

            return sortNotes(ctx.out);
        } catch (parseError) {
            try {
                return ctx ? sortNotes(ctx.out) : emptyResult();
            } catch (fallbackError) {
                return [];
            }
        }
    }

    // 统一的空结果出口，保证每次返回新的数组。
    function emptyResult() {
        return [];
    }

    /* ============================================================
     * 4. 文本与元数据工具
     * ============================================================ */

    // 去 BOM，按 CRLF/LF 切行，保留空行。
    function splitLines(text) {
        let source = text;
        if (source.length > 0 && source.charCodeAt(0) === 0xFEFF) {
            source = source.slice(1);
        }
        return source.split(/\r?\n/);
    }

    // 只读 # 行，取首条合法「拍号: X/Y」，归一化并查兜底表。
    function readTimeSig(lines) {
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (line.length === 0 || line.charAt(0) !== '#') {
                continue;
            }

            const matched = TIME_SIG_PATTERN.exec(line);
            if (!matched) {
                continue;
            }

            const numerator = parseInt(matched[1], 10);
            const denominator = parseInt(matched[2], 10);
            if (!isFinite(numerator) || !isFinite(denominator)) {
                continue;
            }
            if (numerator <= 0 || denominator <= 0) {
                continue;
            }

            const timeSig = numerator + '/' + denominator;
            return {
                timeSig: timeSig,
                fallbackSlots: fallbackSlotsOf(timeSig)
            };
        }

        return {
            timeSig: DEFAULT_TIME_SIG,
            fallbackSlots: DEFAULT_FALLBACK_SLOTS
        };
    }

    // 拍号 → 零宽块长兜底 tick 数；未识别返回 16。
    function fallbackSlotsOf(timeSig) {
        if (typeof timeSig === 'string' &&
            Object.prototype.hasOwnProperty.call(SIG_FALLBACK_SLOTS, timeSig)) {
            return SIG_FALLBACK_SLOTS[timeSig];
        }
        return DEFAULT_FALLBACK_SLOTS;
    }

    /* ============================================================
     * 5. 行分类与块装配工具
     * ============================================================ */

    // trim → 弦名剥离 → 元数据/和弦/谱行/忽略 分类。
    function classifyLine(rawLine) {
        const line = (typeof rawLine === 'string') ? rawLine.trim() : '';
        if (line.length === 0) {
            return { kind: 'ignore', line: line };
        }

        // 元数据优先：即使 # 行内出现 [C]，也不建立和弦语境。
        if (line.charAt(0) === '#') {
            return { kind: 'meta', line: line };
        }

        const stripped = stripStringPrefix(line);

        if (stripped.charAt(0) === '[') {
            return {
                kind: 'chord',
                line: stripped,
                chord: readChordDirective(stripped)
            };
        }

        if (stripped.charAt(0) === BAR_CHAR) {
            return { kind: 'bar', line: stripped };
        }

        return { kind: 'ignore', line: stripped };
    }

    // 仅在“单字符弦名 + 紧邻竖线”时剥离 1 个字符。
    function stripStringPrefix(line) {
        if (line.length >= 2 &&
            STRING_NAME_CHARS.indexOf(line.charAt(0)) !== -1 &&
            line.charAt(1) === BAR_CHAR) {
            return line.slice(1);
        }
        return line;
    }

    // 取首个竖线与最后一个竖线之间的内容；无末尾竖线时取首个之后全部。
    function extractBarContent(line) {
        const first = line.indexOf(BAR_CHAR);
        if (first === -1) {
            return '';
        }
        const last = line.lastIndexOf(BAR_CHAR);
        if (last <= first) {
            return line.slice(first + 1);
        }
        return line.slice(first + 1, last);
    }

    // 解析和弦指令：有效名称 set / 空标签 clear / 未闭合 keep。
    function readChordDirective(line) {
        const open = line.indexOf('[');
        if (open === -1) {
            return { action: 'keep', name: null };
        }

        const close = line.indexOf(']', open + 1);
        if (close === -1) {
            return { action: 'keep', name: null };
        }

        const name = line.slice(open + 1, close).trim();
        if (name.length > 0) {
            return { action: 'set', name: name };
        }
        return { action: 'clear', name: null };
    }

    /* ============================================================
     * 6. 行扫描状态机
     * ============================================================ */

    // 留白一次 + 逐字符双计数器；返回 { stringNo, slots, ticks, notes }。
    function scanRow(content, stringNo) {
        let pos = 0;

        // 网格规则 R：只跳过行首第 1 个 -，不能用 while 吞整段前导横线。
        if (content.length > 0 && content.charAt(0) === '-') {
            pos = 1;
        }

        let slots = 0;
        let ticks = 0;
        const notes = [];

        while (pos < content.length) {
            const ch = content.charAt(pos);

            if (ch === BAR_CHAR) {
                // 行内后续竖线只作边界，不再触发留白。
                pos += 1;
                continue;
            }

            if (ch === '-') {
                slots += 1;
                ticks += 1;
                pos += 1;
                continue;
            }

            if (isDigitChar(ch)) {
                const nextCh = (pos + 1 < content.length)
                    ? content.charAt(pos + 1)
                    : '';

                if (isDigitChar(nextCh)) {
                    const value =
                        (ch.charCodeAt(0) - 48) * 10 +
                        (nextCh.charCodeAt(0) - 48);

                    if (value >= 10 && value <= FRET_MAX) {
                        // 合法两位品号：2 槽 / 1 tick，只产 1 条 note。
                        notes.push({ tick: ticks, fret: value });
                        slots += 2;
                        ticks += 1;
                        pos += 2;
                        continue;
                    }

                    if (value > FRET_MAX && value <= 99) {
                        // 超范围两位字形：2 槽 / 0 tick（零推进），不产音。
                        slots += 2;
                        pos += 2;
                        continue;
                    }

                    // 前导 0 两位字形（如 05）：首位按一位数字处理。
                    notes.push({ tick: ticks, fret: ch.charCodeAt(0) - 48 });
                    slots += 1;
                    ticks += 1;
                    pos += 1;
                    continue;
                }

                const singleFret = ch.charCodeAt(0) - 48;
                if (singleFret >= FRET_MIN && singleFret <= FRET_MAX) {
                    notes.push({ tick: ticks, fret: singleFret });
                }
                slots += 1;
                ticks += 1;
                pos += 1;
                continue;
            }

            if (isTechniqueChar(ch)) {
                // 技巧符：1 槽 / 0 tick，不产音，不延长前一音。
                slots += 1;
                pos += 1;
                continue;
            }

            if (ch === MUTE_CHAR) {
                // 闷音：1 槽 / 1 tick，不产音，不计入任何统计。
                slots += 1;
                ticks += 1;
                pos += 1;
                continue;
            }

            // 非法字符：1 槽 / 0 tick，跳过该字符后继续解析。
            slots += 1;
            pos += 1;
        }

        return {
            stringNo: stringNo,
            slots: slots,
            ticks: ticks,
            notes: notes
        };
    }

    // 数字字符判定（避免热路径正则）。
    function isDigitChar(ch) {
        return ch.length === 1 && ch >= '0' && ch <= '9';
    }

    // 技巧符判定：h/p/s/b/r。
    function isTechniqueChar(ch) {
        return ch.length === 1 && TECHNIQUE_CHARS.indexOf(ch) !== -1;
    }

    /* ============================================================
     * 7. 块长、拍位、时长与输出层
     * ============================================================ */

    // 块长：弦序 1 行 slots；零宽时用拍号兜底；缺行时退化取最大 slots。
    function computeBlockLengthTicks(rows, fallbackSlots) {
        if (!rows || rows.length === 0) {
            return fallbackSlots;
        }

        const firstRow = rows[0];
        if (firstRow && firstRow.slots > 0) {
            return firstRow.slots;
        }
        if (firstRow) {
            return fallbackSlots;
        }

        let maxSlots = 0;
        for (let i = 0; i < rows.length; i++) {
            if (rows[i].slots > maxSlots) {
                maxSlots = rows[i].slots;
            }
        }
        return maxSlots > 0 ? maxSlots : fallbackSlots;
    }

    // 纯函数：六行缓冲 → { notes, lengthTicks }；逐行扫描、块长、时长。
    function settleBlock(buffer, blockChord, startTick, meta) {
        const rows = [];

        for (let i = 0; i < buffer.length; i++) {
            rows.push(scanRow(buffer[i].content, buffer[i].stringNo));
        }

        const lengthTicks = computeBlockLengthTicks(rows, meta.fallbackSlots);
        const notes = buildBlockNotes(rows, startTick, lengthTicks, blockChord);

        return {
            notes: notes,
            lengthTicks: lengthTicks
        };
    }

    // 逐弦生成 beat/duration/chord；时长下限 1 tick；块内同弦重复 tick 防御。
    function buildBlockNotes(rows, startTick, lengthTicks, chord) {
        const out = [];

        for (let r = 0; r < rows.length; r++) {
            const row = rows[r];
            let lastTick = -1;

            for (let i = 0; i < row.notes.length; i++) {
                const raw = row.notes[i];

                if (raw.tick <= lastTick) {
                    continue;
                }
                lastTick = raw.tick;

                const durTicks = durationTicksOf(row.notes, i, lengthTicks);
                out.push(makeNote(
                    row.stringNo,
                    raw.fret,
                    (startTick + raw.tick) / TICKS_PER_BEAT,
                    durTicks / TICKS_PER_BEAT,
                    chord
                ));
            }
        }

        return out;
    }

    // 同弦时长：下一音 tick 差，末音用块尾差，统一 max(1, diff)。
    function durationTicksOf(rowNotes, index, lengthTicks) {
        const nextTick = (index + 1 < rowNotes.length)
            ? rowNotes[index + 1].tick
            : lengthTicks;
        const diff = nextTick - rowNotes[index].tick;
        return diff > MIN_DURATION_TICKS ? diff : MIN_DURATION_TICKS;
    }

    // 组装四必选字段；chord 非空时才挂键，禁止 chord: undefined / ''。
    function makeNote(stringNo, fret, beat, duration, chord) {
        const note = {
            string: stringNo,
            fret: fret,
            beat: beat,
            duration: duration
        };

        if (typeof chord === 'string' && chord.length > 0) {
            note.chord = chord;
        }

        return note;
    }

    // 按 beat → string → 产出序号排序，再按 (string, beat) 去重保留先出现者。
    function sortNotes(notes) {
        const wrapped = [];

        for (let i = 0; i < notes.length; i++) {
            wrapped.push({ note: notes[i], order: i });
        }

        wrapped.sort(function (a, b) {
            if (a.note.beat < b.note.beat) {
                return -1;
            }
            if (a.note.beat > b.note.beat) {
                return 1;
            }
            if (a.note.string < b.note.string) {
                return -1;
            }
            if (a.note.string > b.note.string) {
                return 1;
            }
            return a.order - b.order;
        });

        const result = [];
        let lastString = 0;
        let lastBeat = -1;

        for (let i = 0; i < wrapped.length; i++) {
            const note = wrapped[i].note;
            if (note.string === lastString && note.beat === lastBeat) {
                continue;
            }
            lastString = note.string;
            lastBeat = note.beat;
            result.push(note);
        }

        return result;
    }

    // 把块结果追加到全局输出，避免使用 concat 产生中间大数组。
    function appendNotes(target, notes) {
        for (let i = 0; i < notes.length; i++) {
            target.push(notes[i]);
        }
    }

    /* ============================================================
     * 8. 装配调用（唯一全局写入点）
     * ============================================================ */

    installNamespace(readHost());
})();