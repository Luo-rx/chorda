/* ============================================================
 * 指弹吉他 AI 陪练智能体 · 指板可视化模块（fretboard.js）
 *
 * 一、模块职责
 *   在给定 canvas 内渲染 3D 吉他指板（6 弦 15 品），高亮当前按弦点位，
 *   支持拖拽旋转、滚轮缩放、点击拾取。Three.js 加载失败或超时时自动降级
 *   为 2D SVG 指板，两套实现共用同一套接口与回调，功能不缩水（仅旋转省略）。
 *   本模块只负责渲染与交互：不做业务调度、不读 localStorage、不访问其他
 *   模块的内部状态与 DOM、不自建速度/常量副本，所需数据一律来自入参与回调。
 *
 * 二、对外接口（冻结，不增不减不改名）
 *   window.Fretboard.init(canvas)
 *     入参：<canvas> DOM 元素；3D 绘于该 canvas。
 *     CDN 动态 import 失败或 3 秒超时 → 降级 2D，在 canvas.parentNode 内
 *     创建 DOM/SVG 覆盖层（"禁止访问其他 DOM"的唯一例外），覆盖 3D 不白屏。
 *   window.Fretboard.showFingering(noteList)
 *     入参：[{ string, fret, beat?, chord? }]（来自 TabParser.parse 输出）
 *     行为：清帧后把每个 {string,fret} 标记为当前按弦点（待判定=黄）。
 *     复用预创建 marker 网格，只改位置/可见性/材质，不新建销毁对象。
 *     调用频率 30Hz，单次 ≤16ms。
 *   window.Fretboard.markResult(noteIndex, ok)
 *     入参：noteIndex 对应最近一次 showFingering 的 noteList 下标；
 *     ok=true→绿（qualified），ok=false→红（deviation/missed）。只改颜色不重建。
 *   window.Fretboard.onPick = callback({string, fret})   // 可选赋值钩子
 *     用户点击「弦×品」交叉点时调用；string 1-6（1=高音 E），fret 0-15；
 *     未赋值时点击不报错；onPick 只回调，不产生/不修改任何 marker。
 *
 * 三、降级策略
 *   3D 走入参 canvas（WebGLRenderer）；2D 降级在 canvas.parentNode 创建
 *   DOM/SVG 覆盖层。canvas 一旦被 WebGLRenderer 取过 webgl context，
 *   getContext('2d') 永久返回 null，故 2D 不复用原 canvas 的 2d context。
 *   3 秒超时降级后延迟抵达的 import 结果必须丢弃（once 锁），禁止二次初始化
 *   或切回 3D。降级时 console.info 一条
 *   '[Fretboard] Three.js 加载失败，已降级 2D 指板'，不弹错、不白屏。
 *
 * 四、指板规格
 *   6 弦 15 品。标准调弦（仅作文档/注释，禁止建运行时常量表）：
 *     1 弦 E4=329.63Hz、2 弦 B3=246.94Hz、3 弦 G3=196.00Hz、
 *     4 弦 D3=146.83Hz、5 弦 A2=110.00Hz、6 弦 E2=82.41Hz。
 *   弦=细长圆柱、品丝=横条、品格中点嵌 mark 点（3/5/7/9 单点、12 品双点）；
 *   音点=球体，置于弦与品丝之间对应品格位置。
 *
 * 五、加载形态与全局写入
 *   经典 <script src> + IIFE + 'use strict'，禁止顶层 import/export、
 *   import.meta、type=module。Three.js 用函数内动态 import 加载，锁版本 0.169.0：
 *     import('https://cdn.jsdelivr.net/npm/three@0.169.0/build/three.module.js')
 *   禁止 OrbitControls/examples 下任何 addon（需 importmap，纯静态不可靠）；
 *   旋转与缩放用 pointer/wheel 事件自实现。
 *   浏览器唯一全局写入点 window.Fretboard；对外对象 Object.freeze。
 * ============================================================ */
(function () {
    'use strict';

    /* ============================================================
     * 1. 几何参数（6 弦 15 品）
     * ============================================================ */
    const STRING_COUNT = 6;
    const FRET_COUNT = 15;
    const STRING_GAP = 0.6;          // 弦间距
    const FRET_GAP = 1.0;            // 品间距
    const BOARD_HALF_W = (STRING_COUNT - 1) * STRING_GAP / 2;   // 1.5
    const BOARD_LEN = FRET_COUNT * FRET_GAP;                     // 15
    // 弦 z 坐标：1 弦（高音 E）在 z 负方向（上方），6 弦在 z 正方向
    const stringZ = (s) => (s - 1) * STRING_GAP - BOARD_HALF_W;
    // 品丝 x 坐标：0 品在 x=0（弦枕），f 品在 x=f*FRET_GAP
    const fretX = (f) => f * FRET_GAP;
    // 音点 x 坐标：f>=1 在 (f-0.5)*FRET_GAP（品格中点），f=0 空弦在弦枕左侧一点
    const noteX = (f) => f === 0 ? -0.3 : (f - 0.5) * FRET_GAP;

    /* ---------- 颜色枚举 ---------- */
    const COLOR_PENDING = 0xffd700;  // 待判定 黄
    const COLOR_OK = 0x00ff00;       // qualified 绿
    const COLOR_BAD = 0xff0000;      // deviation/missed 红
    const COLOR_BLUE = 0x3b82f6;     // 普通蓝（枚举保留，本版不落点）
    const hex = (c) => '#' + c.toString(16).padStart(6, '0');

    /* ---------- CDN 与超时 ---------- */
    // 2026-11-27 本地化：原 CDN https://cdn.jsdelivr.net/npm/three@0.169.0/build/three.module.js
    // 注意：经典脚本内动态 import() 的相对说明符以「脚本自身 URL」为基准（非页面 URL），
    // 故用 document.baseURI 绝对化，避免被解析成 js/js/lib/... 而 404 降级 2D。
    const THREE_URL = new URL('js/lib/three.module.js', document.baseURI).href;
    const LOAD_TIMEOUT_MS = 3000;

    /* ============================================================
     * 2. 闭包状态（全部私有，绝不挂到 window）
     * ============================================================ */
    const state = {
        initialized: false,
        canvas: null,
        parent: null,
        mode: null,             // '3d' | '2d' | null
        onPick: null,
        currentNotes: null,     // 最近一次 showFingering 的 noteList 副本
        activeMarkers: [],      // 当前激活的 marker（按 noteList 顺序，含 null 占位）
        // 3D
        THREE: null,
        renderer: null,
        scene: null,
        camera: null,
        pickPlane: null,
        raycaster: null,
        pointer: null,
        markers3d: null,        // [string(1-6)][fret(0-15)] -> Mesh
        // 2D
        overlay: null,
        svg: null,
        markers2d: null,        // [string][fret] -> SVGCircleElement
        viewBox: null,
        // 视角交互
        yaw: 0,
        pitch: 0.7,
        dist: 9,
        down: null,             // {x, y, moved}
        // resize
        ro: null,
    };

    /* ============================================================
     * 3. 工具函数
     * ============================================================ */
    function firePick(string, fret) {
        try {
            if (typeof state.onPick === 'function') state.onPick({ string: string, fret: fret });
        } catch (_) { /* 吞掉外抛，禁止未处理异常外泄 */ }
    }

    function validIdx(string, fret) {
        return Number.isInteger(string) && Number.isInteger(fret)
            && string >= 1 && string <= STRING_COUNT
            && fret >= 0 && fret <= FRET_COUNT;
    }

    function clearActive() {
        for (const m of state.activeMarkers) {
            if (!m) continue;
            if (state.mode === '3d') m.visible = false;
            else m.setAttribute('opacity', '0');
        }
        state.activeMarkers = [];
    }

    /* ============================================================
     * 4. 入口：init(canvas) —— 3 秒超时竞态，once 锁防二次初始化
     * ============================================================ */
    function init(canvas) {
        if (state.initialized) return;
        if (!canvas || !(canvas instanceof HTMLCanvasElement)) return;
        state.canvas = canvas;
        state.parent = canvas.parentNode || document.body;
        state.initialized = true;

        let settled = false;
        // 动态 import：延迟抵达时若已 settled 则丢弃结果（once 锁）
        const importP = import(THREE_URL).then((m) => settled ? null : m).catch(() => null);
        const timeoutP = new Promise((r) => setTimeout(() => r('timeout'), LOAD_TIMEOUT_MS));

        Promise.race([importP, timeoutP]).then((result) => {
            if (settled) return;          // once 锁：超时降级后延迟抵达的 import 丢弃
            settled = true;
            if (result === 'timeout' || result === null || !result || !result.WebGLRenderer) {
                init2D();
            } else {
                try { init3D(result); }
                catch (_) { init2D(); }   // 3D 初始化任何异常 → 降级 2D
            }
        }).catch(() => {
            if (!settled) { settled = true; init2D(); }
        });
    }

    /* ============================================================
     * 5. 3D 实现
     * ============================================================ */
    function init3D(THREE) {
        const canvas = state.canvas;
        let renderer;
        try {
            renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true });
        } catch (_) { return init2D(); }   // WebGL 不可用 → 降级 2D

        const w0 = canvas.clientWidth || 600;
        const h0 = canvas.clientHeight || 240;
        renderer.setSize(w0, h0, false);

        const scene = new THREE.Scene();
        scene.background = new THREE.Color(0x1a1a1a);
        const camera = new THREE.PerspectiveCamera(50, w0 / h0, 0.1, 100);

        // 灯光
        scene.add(new THREE.AmbientLight(0xffffff, 0.6));
        const dir = new THREE.DirectionalLight(0xffffff, 0.8);
        dir.position.set(5, 10, 7);
        scene.add(dir);

        // 指板底板
        const board = new THREE.Mesh(
            new THREE.BoxGeometry(BOARD_LEN + 0.6, 0.2, BOARD_HALF_W * 2 + 0.4),
            new THREE.MeshStandardMaterial({ color: 0x6b4423 })
        );
        board.position.set(BOARD_LEN / 2, -0.1, 0);
        scene.add(board);

        // 弦（细长圆柱，沿 X 轴）
        const stringMat = new THREE.MeshStandardMaterial({ color: 0xdddddd, metalness: 0.6, roughness: 0.3 });
        const stringGeo = new THREE.CylinderGeometry(0.02, 0.02, BOARD_LEN + 0.4, 8);
        for (let s = 1; s <= STRING_COUNT; s++) {
            const cyl = new THREE.Mesh(stringGeo, stringMat);
            cyl.rotation.z = Math.PI / 2;
            cyl.position.set(BOARD_LEN / 2, 0.05, stringZ(s));
            scene.add(cyl);
        }

        // 品丝（圆柱，沿 Z 轴）
        const fretMat = new THREE.MeshStandardMaterial({ color: 0xcccccc, metalness: 0.8, roughness: 0.2 });
        const fretGeo = new THREE.CylinderGeometry(0.03, 0.03, BOARD_HALF_W * 2 + 0.2, 8);
        for (let f = 0; f <= FRET_COUNT; f++) {
            const cyl = new THREE.Mesh(fretGeo, fretMat);
            cyl.rotation.x = Math.PI / 2;
            cyl.position.set(fretX(f), 0.06, 0);
            scene.add(cyl);
        }

        // 品格 mark 点：3/5/7/9 单点，12 品双点
        const dotMat = new THREE.MeshStandardMaterial({ color: 0xffffff });
        const dotGeo = new THREE.SphereGeometry(0.08, 12, 12);
        for (const f of [3, 5, 7, 9]) {
            const d = new THREE.Mesh(dotGeo, dotMat);
            d.position.set(noteX(f), -0.18, 0);
            scene.add(d);
        }
        for (const off of [-0.5, 0.5]) {
            const d = new THREE.Mesh(dotGeo, dotMat);
            d.position.set(noteX(12), -0.18, off * STRING_GAP);
            scene.add(d);
        }

        // marker 网格：6*16 个球体，预创建复用，默认隐藏
        const markerGeo = new THREE.SphereGeometry(0.18, 16, 16);
        const markers = [];
        for (let s = 1; s <= STRING_COUNT; s++) {
            markers[s] = [];
            for (let f = 0; f <= FRET_COUNT; f++) {
                const mat = new THREE.MeshStandardMaterial({
                    color: COLOR_PENDING, emissive: COLOR_PENDING, emissiveIntensity: 0.6
                });
                const m = new THREE.Mesh(markerGeo, mat);
                m.position.set(noteX(f), 0.25, stringZ(s));
                m.visible = false;
                scene.add(m);
                markers[s][f] = m;
            }
        }

        // 拾取平面：不可见但可被 raycaster 命中（水平铺在指板上方）
        const pickPlane = new THREE.Mesh(
            new THREE.PlaneGeometry(BOARD_LEN + 4, BOARD_HALF_W * 2 + 4),
            new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false })
        );
        pickPlane.rotation.x = -Math.PI / 2;
        pickPlane.position.set(BOARD_LEN / 2, 0.25, 0);
        scene.add(pickPlane);

        state.THREE = THREE;
        state.renderer = renderer;
        state.scene = scene;
        state.camera = camera;
        state.pickPlane = pickPlane;
        state.raycaster = new THREE.Raycaster();
        state.pointer = new THREE.Vector2();
        state.markers3d = markers;
        state.mode = '3d';

        bindInteraction3D();
        bindResize3D();
        render3D();

        // 若降级前已有 showFingering 调用，重放
        if (state.currentNotes) showFingering3D(state.currentNotes);
    }

    // 球坐标相机更新：围绕指板中心 (BOARD_LEN/2, 0, 0)
    function updateCamera3D() {
        if (!state.camera) return;
        const cx = BOARD_LEN / 2;
        const cp = Math.cos(state.pitch), sp = Math.sin(state.pitch);
        const cyaw = Math.cos(state.yaw), syaw = Math.sin(state.yaw);
        state.camera.position.set(
            cx + state.dist * cp * syaw,
            state.dist * sp,
            state.dist * cp * cyaw
        );
        state.camera.lookAt(cx, 0, 0);
    }

    function render3D() {
        if (state.mode !== '3d') return;
        updateCamera3D();
        state.renderer.render(state.scene, state.camera);
    }

    // 拖拽旋转 + 滚轮缩放 + 点击拾取（自实现，约 40 行）
    function bindInteraction3D() {
        const canvas = state.canvas;
        canvas.addEventListener('pointerdown', (e) => {
            state.down = { x: e.clientX, y: e.clientY, moved: false };
        });
        canvas.addEventListener('pointermove', (e) => {
            if (!state.down) return;
            const dx = e.clientX - state.down.x;
            const dy = e.clientY - state.down.y;
            if (Math.abs(dx) + Math.abs(dy) > 5) state.down.moved = true;
            if (state.down.moved) {
                state.yaw -= dx * 0.01;
                state.pitch = Math.max(-0.1, Math.min(1.4, state.pitch + dy * 0.01));
                state.down.x = e.clientX;
                state.down.y = e.clientY;
                render3D();
            }
        });
        canvas.addEventListener('pointerup', (e) => {
            if (!state.down) return;
            const wasMoved = state.down.moved;
            state.down = null;
            if (wasMoved) return;          // 拖拽不触发拾取
            const rect = canvas.getBoundingClientRect();
            state.pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
            state.pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
            state.raycaster.setFromCamera(state.pointer, state.camera);
            const hits = state.raycaster.intersectObject(state.pickPlane, false);
            if (hits.length === 0) return;
            const p = hits[0].point;
            const fret = Math.max(0, Math.min(FRET_COUNT, Math.floor(p.x / FRET_GAP + 1.0)));
            const s = Math.max(1, Math.min(STRING_COUNT, Math.round((p.z + BOARD_HALF_W) / STRING_GAP) + 1));
            firePick(s, fret);
        });
        canvas.addEventListener('wheel', (e) => {
            e.preventDefault();
            state.dist = Math.max(5, Math.min(40, state.dist * (1 + e.deltaY * 0.001)));
            render3D();
        }, { passive: false });
    }

    function bindResize3D() {
        const handle = () => {
            if (state.mode !== '3d') return;
            const w = state.canvas.clientWidth || 600;
            const h = state.canvas.clientHeight || 240;
            state.renderer.setSize(w, h, false);
            state.camera.aspect = w / h;
            state.camera.updateProjectionMatrix();
            render3D();
        };
        if (typeof ResizeObserver !== 'undefined') {
            state.ro = new ResizeObserver(handle);
            state.ro.observe(state.canvas);
        }
        window.addEventListener('resize', handle);
    }

    function showFingering3D(noteList) {
        clearActive();
        const list = Array.isArray(noteList) ? noteList : [];
        for (const n of list) {
            if (!n || !validIdx(n.string, n.fret)) { state.activeMarkers.push(null); continue; }
            const m = state.markers3d[n.string][n.fret];
            m.material.color.setHex(COLOR_PENDING);
            m.material.emissive.setHex(COLOR_PENDING);
            m.visible = true;
            state.activeMarkers.push(m);
        }
        render3D();
    }

    function markResult3D(noteIndex, ok) {
        const m = state.activeMarkers[noteIndex];
        if (!m) return;
        const c = ok ? COLOR_OK : COLOR_BAD;
        m.material.color.setHex(c);
        m.material.emissive.setHex(c);
        render3D();
    }

    /* ============================================================
     * 6. 2D 降级实现（DOM/SVG，绘于 canvas.parentNode 覆盖层）
     * ============================================================ */
    function init2D() {
        console.info('[Fretboard] Three.js 加载失败，已降级 2D 指板');
        const parent = state.parent;

        // 覆盖层：position:absolute 铺满父容器，覆盖 3D canvas 不白屏
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;background:#1a1a1a;touch-action:none;overflow:hidden;';
        if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
        parent.appendChild(overlay);

        const VB_W = 800, VB_H = 240;
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', `0 0 ${VB_W} ${VB_H}`);
        svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
        svg.style.cssText = 'width:100%;height:100%;display:block;';
        overlay.appendChild(svg);

        // 指板区域坐标映射
        const padX = 40, padY = 30;
        const boardW = VB_W - padX * 2;
        const boardH = VB_H - padY * 2;
        const xOfFret = (f) => padX + (f / FRET_COUNT) * boardW;
        const yOfString = (s) => padY + ((s - 1) / (STRING_COUNT - 1)) * boardH;
        const xOfNote = (f) => f === 0 ? padX - 10 : padX + ((f - 0.5) / FRET_COUNT) * boardW;

        // 指板背景
        const bg = document.createElementNS(svgNS, 'rect');
        bg.setAttribute('x', padX - 15); bg.setAttribute('y', padY - 10);
        bg.setAttribute('width', boardW + 25); bg.setAttribute('height', boardH + 20);
        bg.setAttribute('fill', '#6b4423');
        svg.appendChild(bg);

        // 弦（横线）
        for (let s = 1; s <= STRING_COUNT; s++) {
            const ln = document.createElementNS(svgNS, 'line');
            ln.setAttribute('x1', padX - 15); ln.setAttribute('y1', yOfString(s));
            ln.setAttribute('x2', padX + boardW + 10); ln.setAttribute('y2', yOfString(s));
            ln.setAttribute('stroke', '#dddddd'); ln.setAttribute('stroke-width', '1');
            svg.appendChild(ln);
        }
        // 品丝（竖线，0 品加粗=弦枕）
        for (let f = 0; f <= FRET_COUNT; f++) {
            const ln = document.createElementNS(svgNS, 'line');
            ln.setAttribute('x1', xOfFret(f)); ln.setAttribute('y1', padY - 8);
            ln.setAttribute('x2', xOfFret(f)); ln.setAttribute('y2', padY + boardH + 8);
            ln.setAttribute('stroke', '#cccccc'); ln.setAttribute('stroke-width', f === 0 ? '3' : '1');
            svg.appendChild(ln);
        }
        // mark 点：3/5/7/9 单点，12 品双点
        for (const f of [3, 5, 7, 9]) {
            const c = document.createElementNS(svgNS, 'circle');
            c.setAttribute('cx', xOfNote(f)); c.setAttribute('cy', padY + boardH / 2);
            c.setAttribute('r', 4); c.setAttribute('fill', '#ffffff');
            svg.appendChild(c);
        }
        for (const off of [-0.5, 0.5]) {
            const c = document.createElementNS(svgNS, 'circle');
            c.setAttribute('cx', xOfNote(12));
            c.setAttribute('cy', padY + boardH / 2 + off * (boardH / (STRING_COUNT - 1)));
            c.setAttribute('r', 4); c.setAttribute('fill', '#ffffff');
            svg.appendChild(c);
        }

        // marker 网格：6*16 个 circle，预创建复用，默认 opacity 0
        const markers = [];
        for (let s = 1; s <= STRING_COUNT; s++) {
            markers[s] = [];
            for (let f = 0; f <= FRET_COUNT; f++) {
                const c = document.createElementNS(svgNS, 'circle');
                c.setAttribute('cx', xOfNote(f)); c.setAttribute('cy', yOfString(s));
                c.setAttribute('r', 8); c.setAttribute('fill', hex(COLOR_PENDING));
                c.setAttribute('opacity', '0');
                svg.appendChild(c);
                markers[s][f] = c;
            }
        }

        // 拾取：透明 rect 覆盖每个品格格，click 触发 onPick
        const cellW = boardW / FRET_COUNT;
        const cellH = boardH / (STRING_COUNT - 1);
        for (let s = 1; s <= STRING_COUNT; s++) {
            for (let f = 0; f <= FRET_COUNT; f++) {
                const rect = document.createElementNS(svgNS, 'rect');
                rect.setAttribute('x', xOfNote(f) - cellW / 2);
                rect.setAttribute('y', yOfString(s) - cellH / 2);
                rect.setAttribute('width', cellW);
                rect.setAttribute('height', cellH);
                rect.setAttribute('fill', 'transparent');
                rect.style.cursor = 'pointer';
                const cs = s, cf = f;
                rect.addEventListener('click', () => firePick(cs, cf));
                svg.appendChild(rect);
            }
        }

        state.overlay = overlay;
        state.svg = svg;
        state.markers2d = markers;
        state.viewBox = { x: 0, y: 0, w: VB_W, h: VB_H };
        state.mode = '2d';

        // 滚轮缩放：调整 viewBox（中心为锚）
        overlay.addEventListener('wheel', (e) => {
            e.preventDefault();
            const factor = e.deltaY > 0 ? 1.1 : 1 / 1.1;
            const vb = state.viewBox;
            const newW = Math.max(150, Math.min(VB_W * 1.5, vb.w * factor));
            const newH = newW * (VB_H / VB_W);
            vb.x = vb.x + (vb.w - newW) / 2;
            vb.y = vb.y + (vb.h - newH) / 2;
            vb.w = newW; vb.h = newH;
            svg.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
        }, { passive: false });

        // resize：SVG viewBox + preserveAspectRatio 自适应，无需重画

        // 若 3D 阶段已有 showFingering 调用，重放
        if (state.currentNotes) showFingering2D(state.currentNotes);
    }

    function showFingering2D(noteList) {
        clearActive();
        const list = Array.isArray(noteList) ? noteList : [];
        for (const n of list) {
            if (!n || !validIdx(n.string, n.fret)) { state.activeMarkers.push(null); continue; }
            const c = state.markers2d[n.string][n.fret];
            c.setAttribute('fill', hex(COLOR_PENDING));
            c.setAttribute('opacity', '1');
            state.activeMarkers.push(c);
        }
    }

    function markResult2D(noteIndex, ok) {
        const c = state.activeMarkers[noteIndex];
        if (!c) return;
        c.setAttribute('fill', hex(ok ? COLOR_OK : COLOR_BAD));
    }

    /* ============================================================
     * 7. 对外分发
     * ============================================================ */
    function showFingering(noteList) {
        state.currentNotes = Array.isArray(noteList) ? noteList.slice() : [];
        if (state.mode === '3d') showFingering3D(state.currentNotes);
        else if (state.mode === '2d') showFingering2D(state.currentNotes);
    }

    function markResult(noteIndex, ok) {
        if (state.mode === '3d') markResult3D(noteIndex, ok);
        else if (state.mode === '2d') markResult2D(noteIndex, ok);
    }

    /* ============================================================
     * 8. 导出（冻结，唯一全局写入点）
     * ============================================================ */
    const api = {
        init: init,
        showFingering: showFingering,
        markResult: markResult,
    };
    // onPick 用 accessor，freeze 后仍可赋值（accessor 的 set 不被 freeze 阻止）
    Object.defineProperty(api, 'onPick', {
        get() { return state.onPick; },
        set(v) { state.onPick = typeof v === 'function' ? v : null; },
        enumerable: true,
        configurable: false,
    });
    window.Fretboard = Object.freeze(api);
})();