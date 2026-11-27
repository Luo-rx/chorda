/**
 * tuner.js — 实时音高检测模块（吉他调音器）
 *
 * 【模块职责】
 *   对外提供 window.Tuner，基于 Web Audio API 实时检测音频帧基频，
 *   映射到吉他弦品位置，按容差判定 qualified/deviation/missed/insufficient，
 *   通过 onNote 钩子回调判定结果。支持 mic/click/sim 三种输入源。
 *
 * 【YIN 流程（文字版）】
 *   采样帧 buffer (Float32, N=fftSize)
 *     │
 *     ▼ ① 差分函数  d(τ)=Σⱼ (x[j]-x[j+τ])² , τ∈[0, N/2)
 *     │
 *     ▼ ② 累积均值归一  d'(τ)=d(τ)/((1/τ)Σⱼd(j)) , d'(0)=1
 *     │
 *     ▼ ③ 扫描首个低于阈值(0.15)的谷，向右走到局部最小
 *     │
 *     ▼ ④ 抛物线插值精修周期 τ*
 *     │
 *     ▼ ⑤ freq = sampleRate / τ* ; confidence = 1 - d'(τ*)
 *     │
 *     ▼ ⑥ 按 cmndf 分档：good(<0.15) / weak(<0.30) / insufficient(≥0.30)
 *
 * 【四种 verdict 判定表】
 *   ┌─────────────┬──────────────────────────────────────────────┬────────────┐
 *   │ verdict     │ 触发条件                                     │ 是否回调    │
 *   ├─────────────┼──────────────────────────────────────────────┼────────────┤
 *   │ qualified   │ good 帧 且 |cents| ≤ 25                     │ 是         │
 *   │ deviation   │ (good/weak) 且 |cents| > 25                 │ 是         │
 *   │             │ 或 weak 帧 且 |cents| ≤ 25                  │            │
 *   │ missed      │ 有 target 且 ≥300ms 无 qualified 命中        │ 是(仅一次) │
 *   │ insufficient│ cmndf ≥ 0.30 或 RMS 低于静音阈值            │ 否         │
 *   └─────────────┴──────────────────────────────────────────────┴────────────┘
 *
 * 【三输入源说明】
 *   mic  : getUserMedia → MediaStreamSource → AnalyserNode，真实拾音
 *   click: OscillatorNode(正弦) → AnalyserNode → destination，调试用
 *   sim  : 完全绕过音频设备，按序列每 500ms 产生模拟帧，测试用
 *
 * 【接口冻结】
 *   Tuner.start(mode)          mode: 'mic'|'click'|'sim'
 *   Tuner.stop()
 *   Tuner.onNote               赋值式钩子（defineProperty 访问器）
 *   Tuner.setTarget(note)      note: {string,fret} | null   [新增可选]
 *   Tuner.loadSimSequence(list)                             [新增可选]
 *   Tuner.playClickFreq(freq)  click 模式发指定频率          [新增可选]
 *
 * 【onNote 回调参数】
 *   { string, fret, freq, ok, verdict, cents, confidence }
 *   string 1-6（1=高音 E）；fret 0=空弦；ok = verdict==='qualified'
 */
(function (global) {
  'use strict';

  // ============ 常量定义 ============

  // 标准调弦空弦频率（string 1-6，1=高音 E4）
  var OPEN_STRING_FREQ = {
    1: 329.63, // E4
    2: 246.94, // B3
    3: 196.00, // G3
    4: 146.83, // D3
    5: 110.00, // A2
    6: 82.41   // E2
  };

  var FFT_SIZE = 2048;           // 分析帧长（≥2048 采样）
  var YIN_THRESHOLD = 0.15;      // YIN 谷阈值（good 帧上限）
  var WEAK_THRESHOLD = 0.30;     // weak 帧上限（≥此值判 insufficient）
  var SILENCE_RMS = 0.01;        // 静音 RMS 阈值
  var CENT_TOLERANCE = 25;       // 音分容差（±25）
  var MISSED_WINDOW_MS = 300;    // missed 判定时窗
  var SIM_INTERVAL_MS = 500;     // sim 模式帧间隔
  var MAX_FRET = 15;             // 最大品数
  var CENT_EPS = 0.5;            // 音分比较容差（判断同频率不同位置）
  var DEFAULT_A4 = 440;          // 默认参考音 A4

  // ============ 模块状态（IIFE 内私有） ============

  var state = {
    running: false,          // 是否运行中
    mode: null,              // 当前模式 'mic'|'click'|'sim'
    audioCtx: null,          // AudioContext 实例
    analyser: null,          // AnalyserNode
    sourceNode: null,        // 音频源节点（MediaStreamSource）
    micStream: null,         // 麦克风 MediaStream
    oscNode: null,           // OscillatorNode（click 模式）
    rafId: null,             // requestAnimationFrame 句柄
    simTimer: null,          // sim 模式 setInterval 句柄
    target: null,            // 目标音 {string, fret} 或 null
    simSequence: null,       // sim 序列 [{string, fret}]
    simIndex: 0,             // sim 序列游标
    onNote: null,            // onNote 回调函数
    lastHitTime: 0,          // 最近一次 qualified 命中时间戳
    missedFired: false       // missed 是否已触发（避免重复刷屏）
  };

  // ============ 工具函数 ============

  // 计算均方根（用于静音判定）
  function calcRMS(buffer) {
    var sum = 0;
    for (var i = 0; i < buffer.length; i++) {
      sum += buffer[i] * buffer[i];
    }
    return Math.sqrt(sum / buffer.length);
  }

  // 频率→弦品映射
  // 有 target：返回目标位置，cents 相对目标频率
  // 无 target：返回 |cents| 最小且品位最低的位置
  function freqToStringFret(freq, target) {
    if (target) {
      var openFreq = OPEN_STRING_FREQ[target.string];
      if (!openFreq) return null;
      var posFreq = openFreq * Math.pow(2, target.fret / 12);
      var cents = 1200 * Math.log2(freq / posFreq);
      return {
        string: target.string,
        fret: target.fret,
        cents: cents,
        absCents: Math.abs(cents)
      };
    }
    // 无目标：枚举 6 弦 × 0-15 品，选 |cents| 最小且品位最低
    var best = null;
    for (var s = 1; s <= 6; s++) {
      var of = OPEN_STRING_FREQ[s];
      for (var f = 0; f <= MAX_FRET; f++) {
        var pf = of * Math.pow(2, f / 12);
        var c = 1200 * Math.log2(freq / pf);
        var ac = Math.abs(c);
        if (!best) {
          best = { string: s, fret: f, cents: c, absCents: ac };
        } else if (ac < best.absCents - CENT_EPS) {
          // |cents| 明显更小，直接更新
          best = { string: s, fret: f, cents: c, absCents: ac };
        } else if (Math.abs(ac - best.absCents) <= CENT_EPS && f < best.fret) {
          // |cents| 接近（同频率不同位置），选品位更低
          best = { string: s, fret: f, cents: c, absCents: ac };
        }
      }
    }
    return best;
  }

  // ============ YIN 基频检测 ============

  function yinDetect(buffer, sampleRate) {
    var n = buffer.length;
    var half = n >> 1; // N/2
    var yin = new Float32Array(half);

    // ① 差分函数 d(τ) = Σ (x[j]-x[j+τ])²
    for (var tau = 0; tau < half; tau++) {
      var sum = 0;
      for (var j = 0; j < half; j++) {
        var delta = buffer[j] - buffer[j + tau];
        sum += delta * delta;
      }
      yin[tau] = sum;
    }

    // ② 累积均值归一（CMNDF）d'(τ) = d(τ) / ((1/τ)Σd(j))
    yin[0] = 1;
    var runningSum = 0;
    for (var tau2 = 1; tau2 < half; tau2++) {
      runningSum += yin[tau2];
      if (runningSum === 0) {
        yin[tau2] = 1;
      } else {
        yin[tau2] = yin[tau2] * tau2 / runningSum;
      }
    }

    // ③ 扫描首个低于阈值的谷，向右走到局部最小
    var tauEstimate = -1;
    for (var tau3 = 2; tau3 < half - 1; tau3++) {
      if (yin[tau3] < YIN_THRESHOLD) {
        while (tau3 + 1 < half && yin[tau3 + 1] < yin[tau3]) {
          tau3++;
        }
        tauEstimate = tau3;
        break;
      }
    }

    // 未找到低于阈值的谷 → 取全局最小
    if (tauEstimate === -1) {
      var globalMin = Infinity;
      for (var tau4 = 2; tau4 < half; tau4++) {
        if (yin[tau4] < globalMin) {
          globalMin = yin[tau4];
          tauEstimate = tau4;
        }
      }
      if (tauEstimate === -1) return null;
    }

    var cmndfAtValley = yin[tauEstimate];

    // ④ 抛物线插值精修周期
    var betterTau = tauEstimate;
    if (tauEstimate > 0 && tauEstimate < half - 1) {
      var s0 = yin[tauEstimate - 1];
      var s1 = yin[tauEstimate];
      var s2 = yin[tauEstimate + 1];
      var denom = 2 * (s0 + s2 - 2 * s1);
      if (denom !== 0) {
        betterTau = tauEstimate + (s0 - s2) / denom;
      }
    }

    // ⑤ 频率 = sampleRate / 精修周期
    if (betterTau <= 0) return null;
    var freq = sampleRate / betterTau;

    return {
      freq: freq,
      cmndf: cmndfAtValley,
      confidence: 1 - cmndfAtValley
    };
  }

  // ============ 判定与回调 ============

  // 统一回调入口
  function emitNote(string, fret, freq, verdict, cents, confidence) {
    if (typeof state.onNote !== 'function') return;
    state.onNote({
      string: string,
      fret: fret,
      freq: freq,
      ok: verdict === 'qualified',
      verdict: verdict,
      cents: cents,
      confidence: confidence
    });
  }

  // 触发 missed 判定（使用目标位置，freq=0 表示未检测到目标音）
  function emitMissed() {
    if (!state.target) return;
    emitNote(state.target.string, state.target.fret, 0, 'missed', 0, 0);
  }

  // missed 超时检查：有 target 且超过时窗未命中 → 触发一次
  function checkMissed(now) {
    if (state.target && !state.missedFired &&
        (now - state.lastHitTime >= MISSED_WINDOW_MS)) {
      emitMissed();
      state.missedFired = true;
    }
  }

  // 处理一帧真实音频（mic/click 共用）
  function processAudioFrame(buffer, sampleRate) {
    var now = performance.now();

    // RMS 静音检查 → insufficient（不回调 insufficient，但检查 missed 超时）
    var rms = calcRMS(buffer);
    if (rms < SILENCE_RMS) {
      checkMissed(now);
      return;
    }

    // YIN 基频检测
    var result = yinDetect(buffer, sampleRate);
    if (!result || result.freq <= 0) {
      checkMissed(now);
      return;
    }

    var freq = result.freq;
    var cmndf = result.cmndf;
    var confidence = result.confidence;

    // cmndf ≥ 0.30 → insufficient（不回调）
    if (cmndf >= WEAK_THRESHOLD) {
      checkMissed(now);
      return;
    }

    // 频率→弦品映射
    var pos = freqToStringFret(freq, state.target);
    if (!pos) {
      checkMissed(now);
      return;
    }

    // 判定 verdict
    var isWeak = cmndf >= YIN_THRESHOLD; // 0.15 ≤ cmndf < 0.30
    var verdict;
    if (Math.abs(pos.cents) <= CENT_TOLERANCE) {
      // 在容差内：weak 帧禁止 qualified，降级为 deviation
      verdict = isWeak ? 'deviation' : 'qualified';
    } else {
      verdict = 'deviation';
    }

    // 命中目标检查（位置匹配 target 且 |cents|≤25 即算命中，含 weak 帧）
    var hitTarget = state.target &&
      pos.string === state.target.string &&
      pos.fret === state.target.fret &&
      Math.abs(pos.cents) <= CENT_TOLERANCE;
    if (hitTarget) {
      state.lastHitTime = now;
      state.missedFired = false;
    }

    // 回调当前帧判定
    emitNote(pos.string, pos.fret, freq, verdict, pos.cents, confidence);

    // missed 超时检查
    checkMissed(now);
  }

  // 处理 sim 模拟帧（绕过音频设备）
  function processSimFrame(note) {
    var now = performance.now();
    var openFreq = OPEN_STRING_FREQ[note.string];
    if (!openFreq) return;
    // 按标准调弦换算精确频率
    var freq = openFreq * Math.pow(2, note.fret / 12);
    var confidence = 1; // sim 帧视为 good 帧

    // 计算 cents
    var cents;
    if (state.target) {
      var targetOpenFreq = OPEN_STRING_FREQ[state.target.string];
      var targetFreq = targetOpenFreq * Math.pow(2, state.target.fret / 12);
      cents = 1200 * Math.log2(freq / targetFreq);
    } else {
      // 无目标：相对品位最低位置
      var pos = freqToStringFret(freq, null);
      cents = pos ? pos.cents : 0;
    }

    // sim 帧为 good 帧，可判 qualified
    var verdict;
    if (Math.abs(cents) <= CENT_TOLERANCE) {
      verdict = 'qualified';
    } else {
      verdict = 'deviation';
    }

    // 命中目标检查
    var hitTarget = state.target &&
      note.string === state.target.string &&
      note.fret === state.target.fret &&
      Math.abs(cents) <= CENT_TOLERANCE;
    if (hitTarget) {
      state.lastHitTime = now;
      state.missedFired = false;
    }

    // 回调（string/fret 用序列指定值）
    emitNote(note.string, note.fret, freq, verdict, cents, confidence);

    // missed 超时检查
    checkMissed(now);
  }

  // ============ 输入源启动 ============

  // 启动 RAF 轮询循环（mic/click 共用）
  function startRAFLoop() {
    var buffer = new Float32Array(state.analyser.fftSize);
    function loop() {
      if (!state.running || state.mode === 'sim') return;
      try {
        state.analyser.getFloatTimeDomainData(buffer);
        processAudioFrame(buffer, state.audioCtx.sampleRate);
      } catch (e) {
        // 捕获音频异常，不外泄
      }
      state.rafId = requestAnimationFrame(loop);
    }
    state.rafId = requestAnimationFrame(loop);
  }

  // mic 模式：getUserMedia → AnalyserNode
  function startMic() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      stop();
      return;
    }
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      // 异步回调期间可能已 stop 或切换模式，需二次校验
      if (!state.running || state.mode !== 'mic') {
        var tracks = stream.getTracks();
        for (var i = 0; i < tracks.length; i++) {
          try { tracks[i].stop(); } catch (e) {}
        }
        return;
      }
      try {
        state.micStream = stream;
        var source = state.audioCtx.createMediaStreamSource(stream);
        state.sourceNode = source;
        var analyser = state.audioCtx.createAnalyser();
        analyser.fftSize = FFT_SIZE;
        state.analyser = analyser;
        source.connect(analyser);
        // 不连 destination，避免麦克风反馈啸叫
        startRAFLoop();
      } catch (e) {
        stop();
      }
    }).catch(function () {
      // 捕获 getUserMedia 异常，不外泄 rejection
      stop();
    });
  }

  // click 模式：OscillatorNode → AnalyserNode → destination
  function startClick() {
    try {
      var analyser = state.audioCtx.createAnalyser();
      analyser.fftSize = FFT_SIZE;
      state.analyser = analyser;
      // click 模式连 destination 让声音可听
      analyser.connect(state.audioCtx.destination);
      startRAFLoop();
    } catch (e) {
      stop();
    }
  }

  // sim 模式：setInterval 每 500ms 产生模拟帧
  function startSim() {
    // 未注入序列时使用兜底序列
    if (!state.simSequence || state.simSequence.length === 0) {
      state.simSequence = [
        { string: 6, fret: 0 },
        { string: 5, fret: 0 },
        { string: 1, fret: 0 }
      ];
    }
    state.simIndex = 0;
    state.simTimer = setInterval(function () {
      if (!state.running || state.mode !== 'sim') return;
      var note = state.simSequence[state.simIndex % state.simSequence.length];
      state.simIndex++;
      try {
        processSimFrame(note);
      } catch (e) {
        // 捕获异常，不外泄
      }
    }, SIM_INTERVAL_MS);
  }

  // ============ 对外接口实现 ============

  // 启动检测
  function start(mode) {
    if (mode !== 'mic' && mode !== 'click' && mode !== 'sim') {
      return; // 无效模式，静默忽略
    }
    // 幂等：同模式重复 start 不叠加音频链路
    if (state.running) {
      if (state.mode === mode) return;
      stop(); // 切换模式，先释放旧链路
    }

    state.running = true;
    state.mode = mode;
    state.lastHitTime = performance.now();
    state.missedFired = false;

    // sim 模式完全绕过音频设备
    if (mode === 'sim') {
      startSim();
      return;
    }

    // mic/click 需要 AudioContext
    if (!state.audioCtx) {
      try {
        var Ctor = global.AudioContext || global.webkitAudioContext;
        if (!Ctor) { stop(); return; }
        state.audioCtx = new Ctor();
      } catch (e) {
        stop();
        return;
      }
    }

    // resume（必须在用户手势后调用，start 即由用户手势触发）
    if (state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(function () {});
    }

    if (mode === 'mic') {
      startMic();
    } else if (mode === 'click') {
      startClick();
    }
  }

  // 停止检测（幂等，释放全部资源）
  function stop() {
    if (!state.running) return; // 幂等：重复 stop 不报错
    state.running = false;

    // 停止 RAF 定时器
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }

    // 停止 sim 定时器
    if (state.simTimer) {
      clearInterval(state.simTimer);
      state.simTimer = null;
    }

    // 停止并断开 oscillator
    if (state.oscNode) {
      try { state.oscNode.stop(); } catch (e) {}
      try { state.oscNode.disconnect(); } catch (e) {}
      state.oscNode = null;
    }

    // 断开音频源节点
    if (state.sourceNode) {
      try { state.sourceNode.disconnect(); } catch (e) {}
      state.sourceNode = null;
    }

    // 断开 analyser
    if (state.analyser) {
      try { state.analyser.disconnect(); } catch (e) {}
      state.analyser = null;
    }

    // 释放麦克风轨道（关键：无残留）
    if (state.micStream) {
      var tracks = state.micStream.getTracks();
      for (var i = 0; i < tracks.length; i++) {
        try { tracks[i].stop(); } catch (e) {}
      }
      state.micStream = null;
    }

    // 关闭 AudioContext
    if (state.audioCtx) {
      try { state.audioCtx.close(); } catch (e) {}
      state.audioCtx = null;
    }

    state.mode = null;
  }

  // 设置目标音（影响 cents 计算基准与 missed 判定）
  function setTarget(note) {
    if (note === null || note === undefined) {
      state.target = null;
    } else if (note && typeof note === 'object' &&
      typeof note.string === 'number' && typeof note.fret === 'number') {
      state.target = { string: note.string, fret: note.fret };
    } else {
      state.target = null;
    }
    // 重置 missed 跟踪，避免设置目标后立即触发 missed
    state.lastHitTime = performance.now();
    state.missedFired = false;
  }

  // 加载 sim 序列
  function loadSimSequence(list) {
    if (Array.isArray(list)) {
      var seq = [];
      for (var i = 0; i < list.length; i++) {
        if (list[i] && typeof list[i].string === 'number' &&
            typeof list[i].fret === 'number') {
          seq.push({ string: list[i].string, fret: list[i].fret });
        }
      }
      state.simSequence = seq;
    }
  }

  // click 模式发指定频率音（默认 A4=440Hz）
  function playClickFreq(freq) {
    if (!state.running || state.mode !== 'click') return;
    if (!state.audioCtx || !state.analyser) return;

    var f = (typeof freq === 'number' && freq > 0) ? freq : DEFAULT_A4;

    // 停止现有 oscillator
    if (state.oscNode) {
      try { state.oscNode.stop(); } catch (e) {}
      try { state.oscNode.disconnect(); } catch (e) {}
      state.oscNode = null;
    }

    try {
      var osc = state.audioCtx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = f;
      osc.connect(state.analyser);
      osc.start();
      state.oscNode = osc;
    } catch (e) {
      // 捕获异常，不外泄
    }
  }

  // ============ 门面对象组装 ============

  var Tuner = {};

  // onNote 用 defineProperty 访问器实现（赋值式钩子，门面不 freeze）
  Object.defineProperty(Tuner, 'onNote', {
    get: function () { return state.onNote; },
    set: function (fn) {
      state.onNote = (typeof fn === 'function') ? fn : null;
    },
    enumerable: true,
    configurable: false
  });

  // 其余接口直接挂载（不 freeze，允许后续扩展可选字段）
  Tuner.start = start;
  Tuner.stop = stop;
  Tuner.setTarget = setTarget;
  Tuner.loadSimSequence = loadSimSequence;
  Tuner.playClickFreq = playClickFreq;

  // 唯一全局写入点
  global.Tuner = Tuner;

})(window);