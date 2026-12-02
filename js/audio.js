/*
 * 潮位 TIDE LINE—— 程序化音频引擎
 *
 * 本文件是整个游戏唯一的声音来源：所有音效、电台音乐、引擎声与警笛
 * 全部由 WebAudio 在运行时实时合成，不依赖也不加载任何外部音频资源
 * （没有 fetch、没有 base64 内嵌音频、没有第三方音频文件）。
 *
 * 设计要点：
 *   1. 全局仅存在一个 AudioContext，在第一次用户手势后创建并恢复；
 *   2. 短音效即时合成（调度时间 = currentTime），播放结束即断开节点；
 *   3. 电台乐段使用确定性 seeded PRNG 生成，前瞻调度（lookahead >= 0.1s），
 *      用 AudioContext.currentTime 精确排点，循环处无爆音、无节拍断裂；
 *   4. 节点生命周期由 onended 回调管理，避免音频图泄漏。
 */
(function (global) {
    'use strict';

    var NB = global.NB || (global.NB = {});

    /* ============================================================
     * 状态
     * ========================================================== */

    var ctx = null;              // 全局唯一的 AudioContext
    var masterGain = null;       // 总线
    var sfxBus = null;           // 音效总线
    /* sfxAt 的空间化：4 个 panner 轮转，够短的枪声错开，且不会每发都新建节点 */
    var sfxPanner = null;        // 当前这一发临时挂上的 panner
    var panPool = null;
    var panIdx = 0;
    var musicBus = null;         // 音乐（电台）总线
    var comp = null;             // 总线限幅，防止叠加削波
    var noiseBuf = null;         // 复用的白噪声缓冲（2 秒）

    var sfxVolume = 0.85;
    var musicVolume = 0.6;

    var engine = null;           // 车辆引擎持续音节点集合
    var siren = null;            // 警笛持续音节点集合

    var radio = null;            // 当前电台（包含生成代数、模式、调度游标）
    var radioRafId = 0;
    var radioTimerId = 0;
    /* 电台信号强度 0..1：隧道 / 桥下掉到 0.6，不进用户音乐音量 */
    var radioSignal = 1;

    var gestureBound = false;

    /* ---- 警笛空间化 / 环境床 / 电台人声 ---- */
    var sirenBus = null;         // 警笛总线（独立于音效总线，便于单独压限）
    var amb = null;              // 城市环境床节点集合
    var ambDuck = 1;             // 当前环境床压低系数（1 = 不压）
    var ambTimer = 9;            // 距离下一次偶发街声的秒数
    var chatterIn = null;        // 警用电台人声入口（带通「收音机」音色）
    var chatterOut = null;       // 人声电平（压得很低，像背景里的一句）
    var chatterCounts = { dispatch: 0, spotted: 0, backup: 0, clear: 0 };
    var chatRnd = makeRandom(0x5EED1234);   // 人声用独立 PRNG：不污染电台的确定性序列
    var persistentOsc = 0;       // 常驻振荡器数量（引擎 / 警笛 / 环境床），调试与验证用
    var lastSirenStop = null;    // 最近一次停笛的遥测（验证「清零后无余音」）

    var SIREN_WAIL = 4.0;        // 长呜（wail）时长，秒
    var SIREN_YELP = 1.5;        // 短促呜咽（yelp）时长，秒

    /* 调度参数：前瞻窗口不得小于 0.1 秒 */
    var SCHEDULE_AHEAD = 0.25;

    /* ============================================================
     * 工具函数
     * ========================================================== */

    function clamp01(v) {
        if (typeof v !== 'number' || !isFinite(v)) { return 0; }
        return v < 0 ? 0 : (v > 1 ? 1 : v);
    }

    /* 确定性伪随机数（mulberry32），保证电台每次播放结构完全一致 */
    function makeRandom(seed) {
        var s = seed >>> 0;
        return function () {
            s = (s + 0x6D2B79F5) | 0;
            var t = Math.imul(s ^ (s >>> 15), 1 | s);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    function midiToFreq(midi) {
        return 440 * Math.pow(2, (midi - 69) / 12);
    }

    /* 节点播放结束后立刻断开，回收音频图 */
    function onEnd(node, chain) {
        node.onended = function () {
            for (var i = 0; i < chain.length; i++) {
                try { chain[i].disconnect(); } catch (e) { /* 已断开 */ }
            }
        };
    }

    /* ============================================================
     * 音频图
     * ========================================================== */

    function buildGraph() {
        masterGain = ctx.createGain();
        masterGain.gain.value = 1;

        comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -10;
        comp.knee.value = 12;
        comp.ratio.value = 6;
        comp.attack.value = 0.004;
        comp.release.value = 0.2;

        sfxBus = ctx.createGain();
        sfxBus.gain.value = sfxVolume;

        musicBus = ctx.createGain();
        musicBus.gain.value = musicVolume;

        /* 车外电台漏音滤波器：车内 18 kHz 全通，下车站在车旁时切到 460 Hz 低通闷响 */
        var musicFilter = ctx.createBiquadFilter();
        musicFilter.type = 'lowpass';
        musicFilter.frequency.value = 18000;
        musicFilter.Q.value = 0.7;
        var musicExtGain = ctx.createGain();
        musicExtGain.gain.value = 1.0;

        /* 警笛总线：立体声定位，挂在主总线之下（静音主总线时一起静音） */
        sirenBus = ctx.createGain();
        sirenBus.gain.value = 1;

        /* 环境床：城市底噪始终低于音效，且可被电台/通缉压低 */
        amb = {
            gain: ctx.createGain(),
            bed: null,
            voices: [],
            noiseSrc: null
        };
        amb.gain.gain.value = 0.9;
        buildAmbience(amb);

        sfxBus.connect(masterGain);
        musicBus.connect(musicFilter);
        musicFilter.connect(musicExtGain);
        musicExtGain.connect(masterGain);
        buildGraph._musicFilter = musicFilter;
        buildGraph._musicExtGain = musicExtGain;
        sirenBus.connect(sfxBus);
        amb.gain.connect(sfxBus);
        masterGain.connect(comp);
        comp.connect(ctx.destination);

        /* 警用电台人声：窄带「无线电」音色，挂在音效总线 */
        chatterIn = ctx.createBiquadFilter();
        chatterIn.type = 'bandpass';
        chatterIn.frequency.value = 1250;
        chatterIn.Q.value = 0.55;
        chatterOut = ctx.createGain();
        chatterOut.gain.value = 0.30;
        chatterIn.connect(chatterOut);
        chatterOut.connect(sfxBus);
    }

    /* 复用的白噪声缓冲，避免每次播放都生成新 buffer */
    function ensureNoise() {
        if (noiseBuf) { return noiseBuf; }
        var len = Math.floor(ctx.sampleRate * 2);
        noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
        var data = noiseBuf.getChannelData(0);
        var rnd = makeRandom(0xC0FFEE);
        for (var i = 0; i < len; i++) {
            data[i] = rnd() * 2 - 1;
        }
        return noiseBuf;
    }

    /* ============================================================
     * 初始化
     * ========================================================== */

    /* 恢复 AudioContext：部分浏览器在没有手势时会 reject，这里静默处理 */
    function safeResume() {
        if (!ctx || !ctx.resume) { return; }
        try {
            var p = ctx.resume();
            if (p && typeof p.catch === 'function') {
                p.catch(function () { /* 等待下一次用户手势 */ });
            }
        } catch (e) { /* 忽略 */ }
    }

    function init() {
        if (ctx) {
            if (ctx.state === 'suspended') { safeResume(); }
            return;
        }
        var AC = global.AudioContext || global.webkitAudioContext;
        if (!AC) { return; }
        ctx = new AC();
        /* 先建噪声缓冲：环境床在 buildGraph 里就要用到它 */
        ensureNoise();
        buildGraph();
        if (ctx.state === 'suspended') { safeResume(); }
        bindGesture();
    }

    /* 首次用户手势时自动初始化（幂等，重复调用安全） */
    function bindGesture() {
        if (gestureBound) { return; }
        gestureBound = true;
        var handler = function () { init(); };
        var opts = { capture: true, passive: true };
        if (global.addEventListener) {
            global.addEventListener('keydown', handler, opts);
            global.addEventListener('pointerdown', handler, opts);
            global.addEventListener('touchstart', handler, opts);
        }
    }

    /* ============================================================
     * 基础发声单元（短音效 / 电台音色共用）
     * ========================================================== */

    /* 单个振荡器音符：即时起音 + 指数包络 */
    function tone(time, opts) {
        if (!ctx) { return; }
        var dur = opts.dur || 0.2;
        var osc = ctx.createOscillator();
        var g = ctx.createGain();
        osc.type = opts.type || 'sine';
        osc.frequency.setValueAtTime(opts.freq, time);
        if (opts.freqEnd) {
            osc.frequency.exponentialRampToValueAtTime(Math.max(1, opts.freqEnd), time + dur);
        }
        if (opts.detune) { osc.detune.value = opts.detune; }
        var peak = Math.max(0.0002, (opts.gain || 0.2));
        var attack = opts.attack || 0.004;
        g.gain.setValueAtTime(0.0001, time);
        g.gain.linearRampToValueAtTime(peak, time + attack);
        g.gain.exponentialRampToValueAtTime(0.0001, time + dur);
        osc.connect(g);
        g.connect(opts.dest || sfxPanner || sfxBus);
        osc.start(time);
        osc.stop(time + dur + 0.02);
        onEnd(osc, [osc, g]);
    }

    /* 一段带滤波的噪声 */
    function noise(time, opts) {
        if (!ctx) { return; }
        var dur = opts.dur || 0.2;
        var src = ctx.createBufferSource();
        src.buffer = noiseBuf;
        src.loop = true;
        src.playbackRate.value = opts.rate || 1;
        var filt = ctx.createBiquadFilter();
        filt.type = opts.type || 'bandpass';
        filt.frequency.setValueAtTime(Math.max(20, opts.freq || 1000), time);
        if (opts.freqEnd) {
            filt.frequency.exponentialRampToValueAtTime(Math.max(20, opts.freqEnd), time + dur);
        }
        filt.Q.value = opts.q || 1;
        var g = ctx.createGain();
        var peak = Math.max(0.0002, (opts.gain || 0.2));
        var attack = opts.attack || 0.003;
        g.gain.setValueAtTime(0.0001, time);
        g.gain.linearRampToValueAtTime(peak, time + attack);
        g.gain.exponentialRampToValueAtTime(0.0001, time + dur);
        src.connect(filt);
        filt.connect(g);
        g.connect(opts.dest || sfxPanner || sfxBus);
        src.start(time);
        src.stop(time + dur + 0.02);
        onEnd(src, [src, filt, g]);
    }

    /* ============================================================
     * 短音效库
     * ========================================================== */

    var SFX = {
        /* 手枪：干脆的爆响 + 低频枪口冲击 + 街道楼宇峡谷短回声（GTA IV 街战厚重感） */
        shot: function (t, v) {
            noise(t, { type: 'bandpass', freq: 2400, freqEnd: 680, q: 0.8, dur: 0.16, gain: 0.56 * v });
            noise(t, { type: 'highpass', freq: 4200, dur: 0.05, gain: 0.30 * v });
            tone(t, { type: 'square', freq: 190, freqEnd: 52, dur: 0.11, gain: 0.38 * v });
            noise(t + 0.095, { type: 'lowpass', freq: 1150, freqEnd: 360, dur: 0.24, gain: 0.16 * v, rate: 0.78 });
        },

        /* 冲锋枪：更快、更亮、更噪 */
        shot_smg: function (t, v) {
            noise(t, { type: 'bandpass', freq: 3200, freqEnd: 1400, q: 0.7, dur: 0.09, gain: 0.42 * v, rate: 1.25 });
            noise(t, { type: 'highpass', freq: 6000, dur: 0.035, gain: 0.24 * v, rate: 1.4 });
            tone(t, { type: 'square', freq: 280, freqEnd: 90, dur: 0.06, gain: 0.26 * v });
        },

        /* 霰弹枪：重低音炸膛冲击 + 拉泵机械余韵 */
        shot_shotgun: function (t, v) {
            noise(t, { type: 'lowpass', freq: 2200, freqEnd: 260, dur: 0.34, gain: 0.68 * v, rate: 0.72 });
            noise(t, { type: 'bandpass', freq: 1100, freqEnd: 320, q: 0.9, dur: 0.28, gain: 0.42 * v, rate: 0.85 });
            tone(t, { type: 'sine', freq: 135, freqEnd: 34, dur: 0.22, gain: 0.50 * v });
            noise(t + 0.14, { type: 'lowpass', freq: 950, freqEnd: 280, dur: 0.28, gain: 0.18 * v, rate: 0.75 });
            noise(t + 0.34, { type: 'bandpass', freq: 2100, q: 2.2, dur: 0.07, gain: 0.12 * v, rate: 1.15 });
        },

        /* 步枪：清脆超音速裂响 + 山城楼宇短回声 */
        shot_rifle: function (t, v) {
            noise(t, { type: 'bandpass', freq: 2900, freqEnd: 900, q: 0.75, dur: 0.13, gain: 0.52 * v, rate: 1.15 });
            noise(t, { type: 'highpass', freq: 5200, dur: 0.045, gain: 0.28 * v, rate: 1.3 });
            tone(t, { type: 'sawtooth', freq: 240, freqEnd: 62, dur: 0.09, gain: 0.32 * v });
            noise(t + 0.08, { type: 'lowpass', freq: 1300, freqEnd: 380, dur: 0.20, gain: 0.15 * v, rate: 0.8 });
        },

        /* 狙击枪：高能裂空音爆 + 远山峡谷长回响 */
        shot_sniper: function (t, v) {
            noise(t, { type: 'bandpass', freq: 3400, freqEnd: 420, q: 0.65, dur: 0.26, gain: 0.70 * v, rate: 1.05 });
            noise(t, { type: 'highpass', freq: 5600, dur: 0.06, gain: 0.36 * v, rate: 1.35 });
            tone(t, { type: 'sawtooth', freq: 210, freqEnd: 38, dur: 0.22, gain: 0.46 * v });
            noise(t + 0.16, { type: 'lowpass', freq: 1100, freqEnd: 240, dur: 0.48, gain: 0.22 * v, rate: 0.68 });
        },

        /* 拾取现金 / 道具：上行两音 */
        pickup: function (t, v) {
            tone(t, { type: 'triangle', freq: 660, dur: 0.08, gain: 0.28 * v });
            tone(t + 0.06, { type: 'triangle', freq: 990, dur: 0.14, gain: 0.26 * v });
        },

        /* 爆炸：低频轰鸣 + 宽带噪声爆散 */
        explosion: function (t, v) {
            noise(t, { type: 'lowpass', freq: 2000, freqEnd: 120, dur: 1.1, gain: 0.65 * v, rate: 0.8 });
            noise(t, { type: 'bandpass', freq: 420, dur: 1.3, gain: 0.22 * v, rate: 0.6 });
            tone(t, { type: 'sine', freq: 95, freqEnd: 32, dur: 0.8, gain: 0.55 * v });
        },

        /* 车辆碰撞：金属瞬态 + 闷响 */
        crash: function (t, v) {
            noise(t, { type: 'bandpass', freq: 3200, freqEnd: 900, q: 1.2, dur: 0.35, gain: 0.42 * v });
            tone(t, { type: 'square', freq: 1250, freqEnd: 700, dur: 0.22, gain: 0.10 * v });
            tone(t + 0.01, { type: 'square', freq: 1790, freqEnd: 980, dur: 0.18, gain: 0.09 * v });
            tone(t, { type: 'sine', freq: 130, freqEnd: 45, dur: 0.24, gain: 0.32 * v });
        },

        /* 刹车 / 漂移：摩擦嘶声 */
        skid: function (t, v) {
            noise(t, { type: 'bandpass', freq: 1500, freqEnd: 2700, q: 4, dur: 0.55, gain: 0.26 * v, rate: 1.1 });
            noise(t + 0.02, { type: 'highpass', freq: 2600, dur: 0.4, gain: 0.16 * v });
        },

        /* 警笛启动：一声短促的双音呜咽 */
        siren: function (t, v) {
            tone(t, { type: 'sawtooth', freq: 620, freqEnd: 1080, dur: 0.42, gain: 0.16 * v });
            tone(t + 0.42, { type: 'sawtooth', freq: 1080, freqEnd: 620, dur: 0.42, gain: 0.16 * v });
        },

        /* 菜单点击 */
        ui: function (t, v) {
            tone(t, { type: 'triangle', freq: 880, freqEnd: 1250, dur: 0.05, gain: 0.24 * v });
            noise(t, { type: 'highpass', freq: 3800, dur: 0.02, gain: 0.10 * v });
        },

        /* 玩家受伤 */
        hurt: function (t, v) {
            tone(t, { type: 'sawtooth', freq: 300, freqEnd: 90, dur: 0.26, gain: 0.30 * v });
            tone(t, { type: 'square', freq: 150, freqEnd: 70, dur: 0.16, gain: 0.16 * v });
            noise(t, { type: 'bandpass', freq: 800, q: 1.5, dur: 0.2, gain: 0.22 * v });
        },

        /* 上车点火 */
        engine_start: function (t, v) {
            tone(t, { type: 'sawtooth', freq: 40, freqEnd: 130, dur: 0.55, gain: 0.26 * v, attack: 0.02 });
            noise(t, { type: 'lowpass', freq: 420, freqEnd: 900, dur: 0.6, gain: 0.14 * v, attack: 0.05 });
        },

        /* 任务成功：上行琶音 */
        mission_pass: function (t, v) {
            var notes = [72, 76, 79, 84];
            for (var i = 0; i < notes.length; i++) {
                tone(t + i * 0.09, {
                    type: 'triangle',
                    freq: midiToFreq(notes[i]),
                    dur: 0.22,
                    gain: 0.26 * v,
                    attack: 0.01
                });
            }
        },

        /* 任务失败：下行小调 */
        mission_fail: function (t, v) {
            var notes = [64, 61, 56, 52];
            for (var i = 0; i < notes.length; i++) {
                tone(t + i * 0.17, {
                    type: 'square',
                    freq: midiToFreq(notes[i]),
                    dur: 0.26,
                    gain: 0.16 * v,
                    attack: 0.02
                });
            }
            noise(t, { type: 'lowpass', freq: 700, dur: 0.7, gain: 0.10 * v, attack: 0.05 });
        },

        /* 切换电台：杂讯 */
        radio_static: function (t, v) {
            noise(t, { type: 'highpass', freq: 1100, dur: 0.42, gain: 0.30 * v, rate: 1.2 });
            noise(t, { type: 'bandpass', freq: 2400, q: 0.6, dur: 0.34, gain: 0.22 * v, rate: 0.7 });
            for (var i = 0; i < 4; i++) {
                noise(t + 0.03 + i * 0.075, {
                    type: 'bandpass',
                    freq: 1600 + i * 500,
                    q: 3,
                    dur: 0.05,
                    gain: 0.16 * v
                });
            }
        },

        /* 通话对白出现：开麦的短促咔哒 */
        wave: function (t, v) {
            noise(t, { type: 'bandpass', freq: 1900, q: 2.5, dur: 0.07, gain: 0.24 * v });
            tone(t, { type: 'square', freq: 1200, freqEnd: 780, dur: 0.09, gain: 0.14 * v });
        },

        /* 脚步（雨天湿滑路面叠加轻微水花飞溅高频） */
        footstep: function (t, v) {
            var st = gameState();
            var wet = st && typeof st.roadWetness === 'number' ? clamp01(st.roadWetness) : 0;
            noise(t, { type: 'lowpass', freq: 920, dur: 0.07, gain: 0.17 * v, rate: 0.9 });
            tone(t, { type: 'sine', freq: 92, freqEnd: 56, dur: 0.055, gain: 0.11 * v });
            if (wet > 0.22) {
                noise(t + 0.008, { type: 'bandpass', freq: 2900, freqEnd: 1200, q: 1.1, dur: 0.065, gain: 0.14 * wet * v, rate: 1.25 });
            }
        },

        doorOpen: function (t, v) {
            noise(t, { type: 'bandpass', freq: 2200, q: 2.8, dur: 0.040, gain: 0.20 * v });
            noise(t + 0.035, { type: 'bandpass', freq: 620, freqEnd: 410, q: 2.8, dur: 0.12, gain: 0.11 * v });
        },
        doorClose: function (t, v) {
            tone(t, { type: 'triangle', freq: 116, freqEnd: 49, dur: 0.09, gain: 0.24 * v });
            noise(t + 0.008, { type: 'bandpass', freq: 1000, freqEnd: 490, q: 1.0, dur: 0.075, gain: 0.27 * v });
            noise(t + 0.024, { type: 'bandpass', freq: 2450, q: 3.3, dur: 0.034, gain: 0.12 * v });
        },

        /* 近战挥拳 / 击打 */
        hit: function (t, v) {
            noise(t, { type: 'bandpass', freq: 520, freqEnd: 180, q: 1.2, dur: 0.11, gain: 0.36 * v });
            tone(t, { type: 'sine', freq: 140, freqEnd: 48, dur: 0.09, gain: 0.32 * v });
        },

        /* 鸣笛（双音三度汽车气喇叭和弦） */
        horn: function (t, v) {
            tone(t, { type: 'sawtooth', freq: 392, dur: 0.18, gain: 0.17 * v, attack: 0.012 });
            tone(t, { type: 'sawtooth', freq: 494, dur: 0.18, gain: 0.15 * v, attack: 0.012 });
            tone(t, { type: 'triangle', freq: 196, dur: 0.18, gain: 0.10 * v, attack: 0.012 });
        },

        /* 中弹闷哼：短带通气声 + 80→120 Hz 三角波喉音 */
        grunt: function (t, v) {
            noise(t, { type: 'bandpass', freq: 430, freqEnd: 250, q: 1.8, dur: 0.15, gain: 0.30 * v });
            tone(t, { type: 'triangle', freq: 80, freqEnd: 120, dur: 0.18, gain: 0.26 * v, attack: 0.012 });
        },

        /* 惊恐尖叫：0.5 秒上扬滑音 + 一层气声 */
        scream: function (t, v) {
            tone(t, { type: 'triangle', freq: 420, freqEnd: 980, dur: 0.5, gain: 0.22 * v, attack: 0.02 });
            tone(t + 0.02, { type: 'sawtooth', freq: 520, freqEnd: 1240, dur: 0.46, gain: 0.07 * v, attack: 0.03 });
            noise(t, { type: 'bandpass', freq: 900, freqEnd: 1700, q: 2.2, dur: 0.44, gain: 0.10 * v });
        }
    };

    function sfx(name, opts) {
        if (!ctx) { return; }
        var vol = 1;
        if (opts && typeof opts.volume === 'number') { vol = clamp01(opts.volume); }
        var fn = SFX[name];
        if (!fn) { return; }
        try {
            fn(ctx.currentTime, vol);
        } catch (e) {
            /* 单个音效异常不应影响游戏主循环 */
        }
    }

    /** 轮转拿一个 panner（没有 StereoPanner 时返回 null，退化为单声道） */
    function panNodeFor(pan) {
        if (typeof ctx.createStereoPanner !== 'function') { return null; }
        if (!panPool) {
            panPool = [];
            for (var i = 0; i < 4; i++) {
                var pn = ctx.createStereoPanner();
                pn.connect(sfxBus);
                panPool.push(pn);
            }
        }
        var node = panPool[panIdx++ % panPool.length];
        node.pan.value = Math.max(-1, Math.min(1, pan || 0));
        return node;
    }

    /**
     * 世界坐标处的音效：90 米外不播，音量按 (1 - d/90)^1.6 衰减，
     * 方位用相机右向量投影成 StereoPanner 的 pan。
     * @param name SFX 键名
     * @param x,z  世界坐标
     * @param opts { volume }
     */
    function sfxAt(name, x, z, opts) {
        if (!ctx) { return; }
        var G = gameState();
        var fn = SFX[name];
        if (!fn) { return; }

        /* 听者：优先用相机位置，没有相机就退回玩家位置 */
        var cam = G && G.camera;
        var lx, lz;
        if (cam && cam.position) {
            lx = cam.position.x; lz = cam.position.z;
        } else if (G && G.player) {
            lx = G.player.x; lz = G.player.z;
        } else {
            return;
        }
        var dx = x - lx, dz = z - lz;
        var d = Math.sqrt(dx * dx + dz * dz);
        if (d > 90) { return; }

        var vol = opts && typeof opts.volume === 'number' ? clamp01(opts.volume) : 1;
        vol *= Math.pow(1 - d / 90, 1.6);
        if (vol <= 0.002) { return; }

        /* 左右：相机右向量在水平面的投影（与警笛同一套算法） */
        var lateral;
        var inv = d > 0.001 ? 1 / d : 0;
        if (cam && cam.matrixWorld) {
            var e = cam.matrixWorld.elements;
            lateral = dx * inv * e[0] + dz * inv * e[2];
        } else if (G && G.player) {
            var a = G.player.angle || 0;
            lateral = dx * inv * -Math.sin(a) + dz * inv * Math.cos(a);
        } else {
            lateral = 0;
        }
        /* 远处的声源 pan 收窄，避免贴脸时左右乱跳 */
        var width = 0.9 * Math.min(1, 40 / Math.max(6, d));

        sfxPanner = panNodeFor(lateral * width);
        try {
            fn(ctx.currentTime, vol);
        } catch (e) {
            /* 单个音效异常不应影响游戏主循环 */
        }
        sfxPanner = null;
    }

    /* ============================================================
     * 车辆引擎持续音
     * ========================================================== */

    function createEngine() {
        var oscA = ctx.createOscillator();
        var oscB = ctx.createOscillator();
        var oscSub = ctx.createOscillator();
        var subGain = ctx.createGain();
        var noiseSrc = ctx.createBufferSource();
        var filter = ctx.createBiquadFilter();
        var noiseFilter = ctx.createBiquadFilter();
        var noiseGain = ctx.createGain();
        var gain = ctx.createGain();

        oscA.type = 'sawtooth';
        oscB.type = 'square';
        oscSub.type = 'triangle';
        oscA.frequency.value = 60;
        oscB.frequency.value = 92;
        oscSub.frequency.value = 30;
        subGain.gain.value = 0.52;
        noiseSrc.buffer = noiseBuf;
        noiseSrc.loop = true;
        filter.type = 'lowpass';
        filter.frequency.value = 540;
        filter.Q.value = 2.6;
        noiseFilter.type = 'bandpass';
        noiseFilter.frequency.value = 900;
        noiseFilter.Q.value = 0.65;
        noiseGain.gain.value = 0.012;
        gain.gain.value = 0.0001;

        oscA.connect(filter);
        oscB.connect(filter);
        oscSub.connect(subGain);
        subGain.connect(filter);
        filter.connect(gain);
        noiseSrc.connect(noiseFilter);
        noiseFilter.connect(noiseGain);
        noiseGain.connect(gain);
        gain.connect(sfxBus);

        var t = ctx.currentTime;
        oscA.start(t);
        oscB.start(t);
        oscSub.start(t);
        noiseSrc.start(t);

        return {
            oscA: oscA,
            oscB: oscB,
            oscSub: oscSub,
            subGain: subGain,
            noiseSrc: noiseSrc,
            filter: filter,
            noiseFilter: noiseFilter,
            noiseGain: noiseGain,
            gain: gain,
            prevThrottle: 0,
            lastPop: 0,
            chain: [oscA, oscB, oscSub, subGain, noiseSrc, filter, noiseFilter, noiseGain, gain]
        };
    }

    function stopEngine() {
        if (!engine) { return; }
        var e = engine;
        engine = null;
        var t = ctx.currentTime;
        try {
            e.gain.gain.cancelScheduledValues(t);
            e.gain.gain.setValueAtTime(Math.max(0.0001, e.gain.gain.value), t);
            e.gain.gain.linearRampToValueAtTime(0.0001, t + 0.18);
        } catch (err) { /* 忽略 */ }
        var stopAt = t + 0.22;
        try { e.oscA.stop(stopAt); } catch (err) { /* 忽略 */ }
        try { e.oscB.stop(stopAt); } catch (err) { /* 忽略 */ }
        try { e.oscSub.stop(stopAt); } catch (err) { /* 忽略 */ }
        try { e.noiseSrc.stop(stopAt); } catch (err) { /* 忽略 */ }
        onEnd(e.oscB, e.chain);
    }

    function setEngine(active, speed01, throttle01, vType) {
        if (!ctx) { return; }
        if (!active) {
            stopEngine();
            return;
        }
        var speed = clamp01(speed01);
        var throttle = clamp01(throttle01);
        if (!engine) { engine = createEngine(); }
        var st = gameState();
        var vt = vType || (st && st.player && st.player.inVehicle && st.player.inVehicle.type) || 'sedan';
        var wet = st && typeof st.roadWetness === 'number' ? clamp01(st.roadWetness) : 0;
        var baseMin = 44, baseSpan = 94, harm = 1.50, subLvl = 0.55;
        if (vt === 'moto') {
            baseMin = 72; baseSpan = 158; harm = 1.48; subLvl = 0.28;
        } else if (vt === 'truck' || vt === 'suv' || vt === 'ambulance') {
            baseMin = 32; baseSpan = 62; harm = 1.50; subLvl = 0.80;
        } else if (vt === 'muscle') {
            baseMin = 42; baseSpan = 104; harm = 1.25; subLvl = 0.85;
        } else if (vt === 'sports') {
            baseMin = 54; baseSpan = 122; harm = 1.25; subLvl = 0.45;
        }
        var t = ctx.currentTime;
        var base = baseMin + speed * baseSpan + throttle * 24;
        engine.oscA.frequency.setTargetAtTime(base, t, 0.085);
        engine.oscB.frequency.setTargetAtTime(base * harm, t, 0.085);
        engine.oscSub.frequency.setTargetAtTime(base * 0.5, t, 0.095);
        engine.subGain.gain.setTargetAtTime(subLvl * (0.7 + throttle * 0.45), t, 0.12);
        engine.filter.frequency.setTargetAtTime(280 + speed * 1650 + throttle * 680, t, 0.11);
        /* 湿地高速胎噪：雨天路面水花嘶嘶声 */
        engine.noiseFilter.frequency.setTargetAtTime(520 + speed * 1450 + wet * speed * 1100, t, 0.12);
        engine.noiseGain.gain.setTargetAtTime(0.008 + throttle * 0.028 + speed * (0.011 + wet * 0.032), t, 0.14);
        engine.gain.gain.setTargetAtTime(0.072 + throttle * 0.095 + speed * 0.048, t, 0.11);

        /* GTA IV 风格收油排气管低沉回火/放炮（肌肉车/跑车/机车高转收油触发） */
        if ((vt === 'muscle' || vt === 'sports' || vt === 'moto') &&
            engine.prevThrottle > 0.62 && throttle < 0.12 && speed > 0.48 && (t - engine.lastPop) > 0.65) {
            engine.lastPop = t;
            noise(t + 0.03, { dur: 0.09, filter: 'bandpass', freq: 340, q: 1.8, gain: 0.16, attack: 0.004 });
            tone(t + 0.035, { type: 'triangle', freq: 95, endFreq: 42, dur: 0.11, gain: 0.12, attack: 0.004 });
        }
        engine.prevThrottle = throttle;
    }

    /* ============================================================
     * 警笛持续音（GTA III / VC 式）
     *
     * 与旧实现（一个固定 LFO 的常数呜咽）不同：
     *   · 长呜（wail）4 秒一个来回，急促呜咽（yelp）1.5 秒五个来回，
     *     两者自动轮换；4★ 起整体提速，5★ 起再插入 hi-lo 双音（phaser）；
     *   · 声音是空间化的：按最近的、开着警笛的警车算距离与左右方位，
     *     用 StereoPannerNode 打pan、用距离衰减写增益；
     *   · 频率事件提前排好（linearRampToValueAtTime），没有逐帧 new 节点。
     *
     * audio.js 不 import 游戏模块：运行期通过 NBGame.G 读取世界状态。
     * ========================================================== */

    function gameState() {
        var ng = global.NBGame;
        return ng && ng.G ? ng.G : null;
    }

    function createSiren() {
        var now = ctx.currentTime;
        var osc = ctx.createOscillator();
        var osc2 = ctx.createOscillator();
        var filter = ctx.createBiquadFilter();
        var gain = ctx.createGain();
        /* 不支持 StereoPannerNode 时退化为等功率单声道（不抛错） */
        var panner = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;

        osc.type = 'sawtooth';
        osc2.type = 'square';
        osc.frequency.setValueAtTime(700, now);
        osc2.frequency.setValueAtTime(714, now);
        osc.detune.value = -7;
        osc2.detune.value = 6;
        filter.type = 'bandpass';
        filter.frequency.value = 1200;
        filter.Q.value = 1.15;
        gain.gain.value = 0.0001;

        osc.connect(filter);
        osc2.connect(filter);
        filter.connect(gain);
        if (panner) {
            gain.connect(panner);
            panner.connect(sirenBus);
        } else {
            gain.connect(sirenBus);
        }

        osc.start(now);
        osc2.start(now);
        persistentOsc += 2;

        return {
            osc: osc,
            osc2: osc2,
            filter: filter,
            gain: gain,
            panner: panner,
            mode: 'wail',        // 当前已排定的段
            nextMode: 'wail',    // 下一段
            schedUntil: now,     // 频率事件已排到这里
            targetGain: 0,       // 最近一次算出的目标增益（验证用）
            targetPan: 0,
            chain: [osc, osc2, filter, gain].concat(panner ? [panner] : [])
        };
    }

    /** 偷听：取最近的、开警笛的警车（没有则 null） */
    function nearestSirenCar() {
        var G = gameState();
        if (!G || !G.player || !G.vehicles || !G.vehicles.length) { return null; }
        var p = G.player;
        var best = null;
        var bestD = Infinity;
        for (var i = 0; i < G.vehicles.length; i++) {
            var v = G.vehicles[i];
            if (!v || !v.isPolice || v.destroyed || !v.sirenOn) { continue; }
            var d = Math.sqrt((v.x - p.x) * (v.x - p.x) + (v.z - p.z) * (v.z - p.z));
            if (d < bestD) { bestD = d; best = v; }
        }
        if (!best) { return null; }
        return { car: best, dist: bestD };
    }

    /**
     * 距离 → 增益衰减（纯函数，便于验证单调性）。
     * 10 m 附近接近满响，80 m 只剩 ~18%，260 m 之外彻底听不见。
     */
    function sirenFalloff(dist) {
        var d = Math.max(0, dist);
        var g = 1 / (1 + Math.pow(d / 26, 1.35));
        /* 180→260 m 的收尾淡出，避免边界上突然开/关 */
        if (d > 180) {
            var k = Math.min(1, (d - 180) / 80);
            g *= (1 - k) * (1 - k);
        }
        return g;
    }

    /** 距离 → 基础增益（警笛整体电平，避免盖住电台和枪声） */
    function sirenGainFor(dist) {
        return 0.155 * sirenFalloff(dist);
    }

    /** 某点相对玩家的警笛增益（纯计算，不碰音频节点；验证与调试用） */
    function sirenGainAt(x, z) {
        var G = gameState();
        if (!G || !G.player) { return 0; }
        var dx = x - G.player.x;
        var dz = z - G.player.z;
        return sirenGainFor(Math.sqrt(dx * dx + dz * dz));
    }

    /** 警笛段时长：4★ 起提速，5★ 更快 */
    function sirenModeDur(mode, stars) {
        var rate = stars >= 5 ? 0.5 : (stars >= 4 ? 0.62 : 1);
        if (mode === 'yelp') { return SIREN_YELP * rate; }
        if (mode === 'phaser') { return 2.2 * rate; }
        return SIREN_WAIL * rate;
    }

    function nextSirenMode(mode, stars) {
        if (mode === 'wail') { return 'yelp'; }
        if (mode === 'yelp') { return stars >= 4 ? 'phaser' : 'wail'; }
        return 'wail';
    }

    /**
     * 排一段警笛频率：从 start 开始持续 dur 秒。
     * wail  = 一个缓慢的上下滑音
     * yelp  = 五个来回的快速呜咽
     * phaser= hi-lo 双音交替（GTA 的 phaser）
     */
    function scheduleSirenSegment(s, start, dur, mode) {
        var lo = 660;
        var hi = 1180;
        var end = start + dur;
        var f = s.osc.frequency;
        var f2 = s.osc2.frequency;

        if (mode === 'yelp') {
            f.linearRampToValueAtTime(lo, start);
            f2.linearRampToValueAtTime(lo * 1.02, start);
            var n = 5;
            var sub = dur / n;
            for (var i = 0; i < n; i++) {
                var v = i % 2 === 0 ? hi : lo;
                f.linearRampToValueAtTime(v, start + sub * (i + 1));
                f2.linearRampToValueAtTime(v * 1.02, start + sub * (i + 1));
            }
            s.filter.frequency.setTargetAtTime(1500, start, 0.1);
        } else if (mode === 'phaser') {
            var seg = dur / 8;
            for (var j = 0; j < 8; j++) {
                var pv = j % 2 === 0 ? hi : lo;
                f.linearRampToValueAtTime(pv, start + seg * (j + 1));
                f2.linearRampToValueAtTime(pv * 1.02, start + seg * (j + 1));
            }
            s.filter.frequency.setTargetAtTime(1350, start, 0.1);
        } else {
            f.linearRampToValueAtTime(lo, start);
            f.linearRampToValueAtTime(hi, start + dur * 0.5);
            f.linearRampToValueAtTime(lo, end);
            f2.linearRampToValueAtTime(lo * 1.02, start);
            f2.linearRampToValueAtTime(hi * 1.02, start + dur * 0.5);
            f2.linearRampToValueAtTime(lo * 1.02, end);
            s.filter.frequency.setTargetAtTime(1150, start, 0.2);
        }
    }

    /** 把频率事件往前排 0.6 秒（逐帧调用，摊薄成本，不产生新节点） */
    function pumpSirenSchedule(stars) {
        if (!siren) { return; }
        var now = ctx.currentTime;
        if (siren.schedUntil < now) {
            /* 标签页挂起回来：丢掉过期事件，从当前值重新起排 */
            siren.schedUntil = now + 0.01;
            try {
                siren.osc.frequency.cancelScheduledValues(now);
                siren.osc2.frequency.cancelScheduledValues(now);
                siren.osc.frequency.setValueAtTime(siren.osc.frequency.value, now);
                siren.osc2.frequency.setValueAtTime(siren.osc2.frequency.value, now);
            } catch (e) { /* 忽略 */ }
        }
        var guard = 0;
        while (siren.schedUntil < now + 0.6 && guard++ < 8) {
            var dur = sirenModeDur(siren.nextMode, stars);
            scheduleSirenSegment(siren, siren.schedUntil, dur, siren.nextMode);
            siren.schedUntil += dur;
            siren.mode = siren.nextMode;
            siren.nextMode = nextSirenMode(siren.nextMode, stars);
        }
    }

    function stopSiren() {
        if (!siren) { return; }
        var s = siren;
        siren = null;
        var t = ctx.currentTime;
        /* 100 ms 内必须哑掉：clearWanted 后不能留尾音 */
        var from = 0;
        try { from = s.gain.gain.value; } catch (e) { from = 0; }
        try {
            s.gain.gain.cancelScheduledValues(t);
            s.gain.gain.setValueAtTime(Math.max(0.0001, s.gain.gain.value), t);
            s.gain.gain.linearRampToValueAtTime(0.0001, t + 0.1);
        } catch (e) { /* 忽略 */ }
        var stopAt = t + 0.12;
        try { s.osc.stop(stopAt); } catch (e) { /* 忽略 */ }
        try { s.osc2.stop(stopAt); } catch (e) { /* 忽略 */ }
        persistentOsc = Math.max(0, persistentOsc - 2);
        onEnd(s.osc2, s.chain);
        lastSirenStop = { gainBefore: from, at: t, rampEnd: t + 0.1 };
    }

    /**
     * 开关警笛。stars 可选：不传就按 G.wanted 算（4★+ 提速）。
     */
    function setSiren(active, stars) {
        if (!ctx) { return; }
        if (!active) {
            stopSiren();
            return;
        }
        if (!siren) { siren = createSiren(); }
        if (typeof stars === 'number' && isFinite(stars)) {
            siren.mode = siren.mode || 'wail';
            pumpSirenSchedule(stars);
        }
    }

    /**
     * 每帧（渲染侧）更新警笛：定位 + 距离衰减 + 段调度。
     * 不建节点、不分配对象。
     */
    function updateSiren() {
        if (!ctx) { return; }
        var G = gameState();
        var stars = G ? (G.wanted | 0) : 0;
        if (!siren) { return; }

        /* 通缉清零（clearWanted）或没有警车：立刻停，不给尾巴 */
        if (stars <= 0) {
            stopSiren();
            return;
        }
        var near = nearestSirenCar();
        if (!near) {
            stopSiren();
            return;
        }

        var t = ctx.currentTime;
        var gain = sirenGainFor(near.dist);

        /* 左右方位：用相机右向量做投影（不分配 Vector3） */
        var lateral = 0;
        var p = G.player;
        var cam = G.camera;
        var d = near.dist || 0.0001;
        var dx = (near.car.x - p.x) / d;
        var dz = (near.car.z - p.z) / d;
        if (cam && cam.matrixWorld) {
            var e = cam.matrixWorld.elements;
            lateral = dx * e[0] + dz * e[2];
        } else {
            /* 没有相机：用玩家朝向的右向量兜底 */
            var a = p.angle || 0;
            lateral = dx * -Math.sin(a) + dz * Math.cos(a);
        }
        /* 近处 pan 更明确，远处缩成一点 */
        var width = 0.9 * Math.min(1, 40 / Math.max(6, near.dist));
        var pan = Math.max(-1, Math.min(1, lateral * width));

        siren.targetGain = gain;
        siren.targetPan = pan;
        siren.gain.gain.setTargetAtTime(gain, t, 0.1);
        if (siren.panner) {
            siren.panner.pan.setTargetAtTime(pan, t, 0.12);
        }
        pumpSirenSchedule(stars);
    }

    /* ============================================================
     * 电台：4 个风格迥异的合成乐段
     * ========================================================== */

    var STATIONS = [
        {
            name: 'SHANCHENG FM',
            bpm: 104,
            bars: 16,
            seed: 0x9E3779B9,
            kind: 'synthwave',
            bassWave: 'sawtooth',
            prog: [
                { root: 57, type: 'min' },
                { root: 53, type: 'maj' },
                { root: 60, type: 'maj' },
                { root: 55, type: 'maj' }
            ]
        },
        {
            name: 'MIST RADIO',
            bpm: 126,
            bars: 8,
            seed: 0x85EBCA6B,
            kind: 'house',
            bassWave: 'square',
            prog: [
                { root: 53, type: 'min' },
                { root: 49, type: 'min' },
                { root: 56, type: 'maj' },
                { root: 51, type: 'maj' }
            ]
        },
        {
            name: 'RIVER TRAFFIC',
            bpm: 90,
            bars: 8,
            seed: 0xC2B2AE35,
            kind: 'police',
            bassWave: 'sawtooth',
            prog: [
                { root: 50, type: 'min' },
                { root: 55, type: 'min' },
                { root: 58, type: 'maj' },
                { root: 57, type: 'maj' }
            ]
        },
        {
            name: 'WUYU AMBIENT',
            bpm: 72,
            bars: 8,
            seed: 0x27D4EB2F,
            kind: 'lofi',
            bassWave: 'triangle',
            prog: [
                { root: 53, type: 'maj' },
                { root: 50, type: 'min' },
                { root: 58, type: 'maj' },
                { root: 60, type: 'maj' }
            ]
        },
        {
            // 隐藏台：第二章解锁后才有，音色比第一个台更暗、更慢
            name: 'DEEP FREQUENCY',
            bpm: 92,
            bars: 16,
            seed: 0x165667B1,
            kind: 'synthwave',
            bassWave: 'sawtooth',
            prog: [
                { root: 45, type: 'min' },
                { root: 41, type: 'maj' },
                { root: 48, type: 'maj' },
                { root: 43, type: 'maj' }
            ]
        }
    ];

    function chordTones(chord) {
        if (chord.type === 'min') { return [0, 3, 7]; }
        return [0, 4, 7];
    }

    function newSteps(station) {
        var steps = [];
        for (var i = 0; i < station.bars * 16; i++) {
            steps.push({ kick: false, snare: false, hat: false, open: false, bass: null, arp: [], chord: null, fx: [] });
        }
        return steps;
    }

    /* 依据电台风格生成确定性的 16 分音符网格 */
    function buildPattern(station) {
        var rnd = makeRandom(station.seed);
        var steps = newSteps(station);
        var prog = station.prog;
        var stepDur = 60 / station.bpm / 4;   // 一个 16 分音符的时长（秒）
        var barLen = stepDur * 16;            // 一小节的时长（秒）

        for (var bar = 0; bar < station.bars; bar++) {
            var base = bar * 16;
            var chord = prog[bar % prog.length];
            var tones = chordTones(chord);

            if (station.kind === 'synthwave') {
                var bassOffsets = [0, 0, 12, 0, 0, 7, 0, 12];
                var bassRoot = chord.root - 24;
                for (var s = 0; s < 16; s++) {
                    var stp = steps[base + s];
                    if (s === 0 || s === 6 || s === 10) { stp.kick = true; }
                    if (bar % 2 === 1 && s === 14) { stp.kick = true; }
                    if (s === 4 || s === 12) { stp.snare = true; }
                    if (s % 2 === 1) { stp.hat = true; }
                    if (s === 14) { stp.open = true; }
                    stp.bass = {
                        midi: bassRoot + bassOffsets[s % bassOffsets.length],
                        dur: stepDur * 0.92,
                        vel: (s % 4 === 0) ? 0.95 : 0.65
                    };
                    /* GTA IV 暗调都市小调主题动机（16 小节 A/B 段呼应 + 后 8 小节高八度钢琴主题） */
                    var motifIdx = (bar % 2 === 0) ? [0, -1, -1, 1, -1, -1, 2, -1, 1, -1, 0, -1, -1, -1, 2, -1]
                                                   : [2, -1, -1, 1, -1, 0, -1, -1, 0, -1, -1, 1, -1, -1, -1, -1];
                    var mPick = motifIdx[s];
                    if (mPick >= 0) {
                        stp.arp.push({
                            midi: chord.root + tones[mPick] + (bar >= 8 ? 24 : 12),
                            dur: stepDur * (bar >= 8 ? 3.0 : 2.4),
                            vel: bar >= 8 ? 0.56 : 0.52,
                            kind: bar >= 8 ? 'piano' : 'pluck'
                        });
                    } else if (bar >= 8 && (s === 2 || s === 10)) {
                        stp.arp.push({
                            midi: chord.root + tones[s === 2 ? 2 : 1] + 12,
                            dur: stepDur * 2.2,
                            vel: 0.42,
                            kind: 'piano'
                        });
                    } else if (rnd() < 0.12) {
                        var pick = tones[Math.floor(rnd() * tones.length)];
                        stp.arp.push({ midi: chord.root + pick + 12, dur: stepDur * 1.15, vel: 0.34 });
                    }
                }
                steps[base].chord = {
                    midis: tones.map(function (n) { return chord.root + n; }),
                    dur: barLen,
                    vel: 0.11,
                    kind: 'pad'
                };

            } else if (station.kind === 'house') {
                var hBass = chord.root - 24;
                for (var h = 0; h < 16; h++) {
                    var hs = steps[base + h];
                    if (h % 4 === 0) { hs.kick = true; }
                    if (h === 4 || h === 12) { hs.snare = true; }
                    if (h === 2 || h === 6 || h === 10 || h === 14) { hs.hat = true; }
                    if (h === 14 && bar % 2 === 0) { hs.open = true; }
                    if (h % 4 === 2) {
                        hs.bass = { midi: hBass + (h === 6 ? 12 : 0), dur: stepDur * 0.92, vel: 0.85 };
                    }
                    if (rnd() < 0.22) {
                        var ht = tones[Math.floor(rnd() * tones.length)];
                        hs.arp.push({ midi: chord.root + ht + 12, dur: stepDur * 1.1, vel: 0.45 });
                    }
                }
                steps[base].chord = {
                    midis: tones.map(function (n) { return chord.root + n; }),
                    dur: stepDur * 1.2,
                    vel: 0.16,
                    kind: 'stab'
                };
                steps[base + 6].chord = {
                    midis: tones.map(function (n) { return chord.root + n; }),
                    dur: stepDur * 1.2,
                    vel: 0.12,
                    kind: 'stab'
                };

            } else if (station.kind === 'police') {
                var pBass = chord.root - 12;
                for (var p = 0; p < 16; p++) {
                    var ps = steps[base + p];
                    if (p === 0 || p === 8) { ps.kick = true; }
                    if (p === 4 || p === 12) { ps.snare = true; }
                    if (p % 4 === 2) { ps.hat = true; }
                    if (p === 0) {
                        ps.bass = { midi: pBass, dur: barLen * 0.62, vel: 0.8 };
                    }
                    if (rnd() < 0.14) {
                        ps.fx.push({ type: 'squelch', vel: 0.5 + rnd() * 0.4, dur: 0.12 + rnd() * 0.2 });
                    }
                }
                steps[base].fx.push({ type: 'sweep', vel: 0.16, dur: barLen * 0.95 });
                if (bar % 4 === 0) {
                    steps[base].fx.push({ type: 'siren', vel: 0.5, dur: 0.9 });
                }

            } else { // lofi
                var lBass = chord.root - 24;
                for (var l = 0; l < 16; l++) {
                    var ls = steps[base + l];
                    if (l === 0 || l === 10) { ls.kick = true; }
                    if (l === 4 || l === 12) { ls.snare = true; }
                    if (l % 2 === 1) { ls.hat = true; }
                    if (l % 4 === 0) {
                        var walk = l === 0 ? 0 : (l === 4 ? tones[1] : (l === 8 ? tones[2] : tones[0]));
                        ls.bass = { midi: lBass + walk, dur: stepDur * 3.2, vel: 0.8 };
                    }
                    if (l === 6 && rnd() < 0.5) {
                        ls.arp.push({ midi: chord.root + tones[2] + 12, dur: stepDur * 3.2, vel: 0.35 });
                    }
                }
                steps[base].chord = {
                    midis: tones.map(function (n) { return chord.root + n; }),
                    dur: barLen * 0.48,
                    vel: 0.20,
                    kind: 'bell'
                };
                steps[base + 8].chord = {
                    midis: tones.map(function (n) { return chord.root + n; }),
                    dur: barLen * 0.48,
                    vel: 0.16,
                    kind: 'bell'
                };
            }
        }
        return steps;
    }

    /* ---------------- 电台音色 ---------------- */

    /* 把节点登记到电台代数上：切台时可统一停止，播放结束后自动移出登记表 */
    function register(gen, node, chain, sources) {
        var entry = { stopped: false };
        entry.stop = function (when) {
            if (entry.stopped) { return; }
            entry.stopped = true;
            for (var i = 0; i < sources.length; i++) {
                try { sources[i].stop(when); } catch (e) { /* 已停止 */ }
            }
        };
        gen.voices.push(entry);
        node.onended = function () {
            for (var i = 0; i < chain.length; i++) {
                try { chain[i].disconnect(); } catch (e) { /* 已断开 */ }
            }
            var idx = gen.voices.indexOf(entry);
            if (idx >= 0) { gen.voices.splice(idx, 1); }
        };
    }

    function rKick(gen, time, vel) {
        var osc = ctx.createOscillator();
        var g = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(162, time);
        osc.frequency.exponentialRampToValueAtTime(39, time + 0.12);
        g.gain.setValueAtTime(0.0001, time);
        g.gain.linearRampToValueAtTime(vel * 1.08, time + 0.003);
        g.gain.exponentialRampToValueAtTime(0.0001, time + 0.36);
        osc.connect(g);
        g.connect(gen.gain);
        osc.start(time);
        osc.stop(time + 0.38);
        register(gen, osc, [osc, g], [osc]);
    }

    function rSnare(gen, time, vel) {
        var src = ctx.createBufferSource();
        var bp = ctx.createBiquadFilter();
        var g = ctx.createGain();
        var body = ctx.createOscillator();
        var bg = ctx.createGain();
        src.buffer = noiseBuf;
        src.loop = true;
        src.playbackRate.value = 0.88;
        bp.type = 'bandpass';
        bp.frequency.value = 1850;
        bp.Q.value = 0.85;
        g.gain.setValueAtTime(0.0001, time);
        g.gain.linearRampToValueAtTime(vel * 0.92, time + 0.003);
        g.gain.exponentialRampToValueAtTime(0.0001, time + 0.21);
        body.type = 'triangle';
        body.frequency.setValueAtTime(195, time);
        body.frequency.exponentialRampToValueAtTime(112, time + 0.08);
        bg.gain.setValueAtTime(0.0001, time);
        bg.gain.linearRampToValueAtTime(vel * 0.45, time + 0.002);
        bg.gain.exponentialRampToValueAtTime(0.0001, time + 0.11);
        src.connect(bp);
        bp.connect(g);
        g.connect(gen.gain);
        body.connect(bg);
        bg.connect(gen.gain);
        src.start(time);
        src.stop(time + 0.23);
        body.start(time);
        body.stop(time + 0.13);
        register(gen, src, [src, bp, g, body, bg], [src, body]);
    }

    function rHat(gen, time, vel, open) {
        var dur = open ? 0.26 : 0.045;
        var src = ctx.createBufferSource();
        var hp = ctx.createBiquadFilter();
        var g = ctx.createGain();
        src.buffer = noiseBuf;
        src.loop = true;
        src.playbackRate.value = 1.3;
        hp.type = 'highpass';
        hp.frequency.value = 7200;
        g.gain.setValueAtTime(0.0001, time);
        g.gain.linearRampToValueAtTime(vel, time + 0.002);
        g.gain.exponentialRampToValueAtTime(0.0001, time + dur);
        src.connect(hp);
        hp.connect(g);
        g.connect(gen.gain);
        src.start(time);
        src.stop(time + dur + 0.02);
        register(gen, src, [src, hp, g], [src]);
    }

    function rBass(gen, time, midi, dur, vel, wave) {
        var f = midiToFreq(midi);
        var osc = ctx.createOscillator();
        var sub = ctx.createOscillator();
        var subG = ctx.createGain();
        var lp = ctx.createBiquadFilter();
        var g = ctx.createGain();
        osc.type = wave || 'sawtooth';
        osc.frequency.value = f;
        sub.type = 'sine';
        sub.frequency.value = f * 0.5;
        subG.gain.value = 0.52;
        lp.type = 'lowpass';
        lp.Q.value = 4.8;
        lp.frequency.setValueAtTime(Math.min(3400, f * 6.5), time);
        lp.frequency.exponentialRampToValueAtTime(Math.max(110, f * 1.8), time + dur);
        g.gain.setValueAtTime(0.0001, time);
        g.gain.linearRampToValueAtTime(vel, time + 0.008);
        g.gain.exponentialRampToValueAtTime(0.0001, time + dur);
        osc.connect(lp);
        sub.connect(subG);
        subG.connect(g);
        lp.connect(g);
        g.connect(gen.gain);
        osc.start(time);
        sub.start(time);
        osc.stop(time + dur + 0.02);
        sub.stop(time + dur + 0.02);
        register(gen, osc, [osc, sub, subG, lp, g], [osc, sub]);
    }

    /* GTA IV 式冷峻钢琴拨弦音色（基音 + 八度泛音 + 轻失谐敲击） */
    function rPiano(gen, time, midi, dur, vel) {
        var f = midiToFreq(midi);
        var o1 = ctx.createOscillator();
        var o2 = ctx.createOscillator();
        var lp = ctx.createBiquadFilter();
        var g = ctx.createGain();
        o1.type = 'triangle';
        o1.frequency.value = f;
        o2.type = 'sine';
        o2.frequency.value = f * 2.002;
        lp.type = 'lowpass';
        lp.frequency.setValueAtTime(Math.min(5200, f * 7), time);
        lp.frequency.exponentialRampToValueAtTime(Math.max(260, f * 1.6), time + dur);
        g.gain.setValueAtTime(0.0001, time);
        g.gain.linearRampToValueAtTime(vel, time + 0.006);
        g.gain.exponentialRampToValueAtTime(0.0001, time + dur);
        o1.connect(lp);
        o2.connect(lp);
        lp.connect(g);
        g.connect(gen.gain);
        o1.start(time);
        o2.start(time);
        o1.stop(time + dur + 0.03);
        o2.stop(time + dur + 0.03);
        register(gen, o1, [o1, o2, lp, g], [o1, o2]);
    }

    function rPluck(gen, time, midi, dur, vel, bright) {
        var f = midiToFreq(midi);
        var a = ctx.createOscillator();
        var b = ctx.createOscillator();
        var lp = ctx.createBiquadFilter();
        var g = ctx.createGain();
        a.type = 'sawtooth';
        a.frequency.value = f;
        b.type = 'square';
        b.frequency.value = f;
        b.detune.value = 9;
        lp.type = 'lowpass';
        lp.Q.value = 8;
        lp.frequency.setValueAtTime(Math.min(9000, f * (bright || 6)), time);
        lp.frequency.exponentialRampToValueAtTime(Math.max(200, f * 1.2), time + dur);
        g.gain.setValueAtTime(0.0001, time);
        g.gain.linearRampToValueAtTime(vel, time + 0.004);
        g.gain.exponentialRampToValueAtTime(0.0001, time + dur);
        a.connect(lp);
        b.connect(lp);
        lp.connect(g);
        g.connect(gen.gain);
        a.start(time);
        b.start(time);
        a.stop(time + dur + 0.02);
        b.stop(time + dur + 0.02);
        register(gen, b, [a, b, lp, g], [a, b]);
    }

    function rPad(gen, time, midis, dur, vel) {
        for (var i = 0; i < midis.length; i++) {
            var f = midiToFreq(midis[i]);
            var a = ctx.createOscillator();
            var b = ctx.createOscillator();
            var lp = ctx.createBiquadFilter();
            var g = ctx.createGain();
            a.type = 'sawtooth';
            a.frequency.value = f;
            a.detune.value = -7;
            b.type = 'sawtooth';
            b.frequency.value = f;
            b.detune.value = 7;
            lp.type = 'lowpass';
            lp.frequency.value = 1500;
            lp.Q.value = 1;
            g.gain.setValueAtTime(0.0001, time);
            g.gain.linearRampToValueAtTime(vel, time + Math.min(0.35, dur * 0.3));
            g.gain.setValueAtTime(vel, time + dur * 0.65);
            g.gain.exponentialRampToValueAtTime(0.0001, time + dur);
            a.connect(lp);
            b.connect(lp);
            lp.connect(g);
            g.connect(gen.gain);
            a.start(time);
            b.start(time);
            a.stop(time + dur + 0.02);
            b.stop(time + dur + 0.02);
            register(gen, b, [a, b, lp, g], [a, b]);
        }
    }

    function rStab(gen, time, midis, dur, vel) {
        for (var i = 0; i < midis.length; i++) {
            var f = midiToFreq(midis[i]);
            var osc = ctx.createOscillator();
            var bp = ctx.createBiquadFilter();
            var g = ctx.createGain();
            osc.type = 'square';
            osc.frequency.value = f;
            bp.type = 'bandpass';
            bp.frequency.value = Math.min(4000, f * 2.5);
            bp.Q.value = 1.4;
            g.gain.setValueAtTime(0.0001, time);
            g.gain.linearRampToValueAtTime(vel, time + 0.004);
            g.gain.exponentialRampToValueAtTime(0.0001, time + dur);
            osc.connect(bp);
            bp.connect(g);
            g.connect(gen.gain);
            osc.start(time);
            osc.stop(time + dur + 0.02);
            register(gen, osc, [osc, bp, g], [osc]);
        }
    }

    /* 电钢（轻音乐台）：正弦基音 + 三次泛音 + 轻微颤音 */
    function rBell(gen, time, midis, dur, vel) {
        for (var i = 0; i < midis.length; i++) {
            var f = midiToFreq(midis[i]);
            var o1 = ctx.createOscillator();
            var o2 = ctx.createOscillator();
            var lfo = ctx.createOscillator();
            var lfoGain = ctx.createGain();
            var env = ctx.createGain();
            var trem = ctx.createGain();
            o1.type = 'sine';
            o1.frequency.value = f;
            o2.type = 'sine';
            o2.frequency.value = f * 3.01;
            lfo.type = 'sine';
            lfo.frequency.value = 4.6;
            lfoGain.gain.value = 0.15;
            trem.gain.value = 1;
            env.gain.setValueAtTime(0.0001, time);
            env.gain.linearRampToValueAtTime(vel, time + 0.012);
            env.gain.exponentialRampToValueAtTime(0.0001, time + dur);
            lfo.connect(lfoGain);
            lfoGain.connect(trem.gain);
            o1.connect(env);
            o2.connect(env);
            env.connect(trem);
            trem.connect(gen.gain);
            o1.start(time);
            o2.start(time);
            lfo.start(time);
            o1.stop(time + dur + 0.02);
            o2.stop(time + dur + 0.02);
            lfo.stop(time + dur + 0.02);
            register(gen, o2, [o1, o2, lfo, lfoGain, env, trem], [o1, o2, lfo]);
        }
    }

    /* 警用频道的人声杂讯 */
    function rSquelch(gen, time, vel, dur) {
        var src = ctx.createBufferSource();
        var bp = ctx.createBiquadFilter();
        var lfo = ctx.createOscillator();
        var lfoGain = ctx.createGain();
        var g = ctx.createGain();
        src.buffer = noiseBuf;
        src.loop = true;
        src.playbackRate.value = 0.9;
        bp.type = 'bandpass';
        bp.frequency.value = 1500;
        bp.Q.value = 3;
        lfo.type = 'sine';
        lfo.frequency.value = 17;
        lfoGain.gain.value = 520;
        g.gain.setValueAtTime(0.0001, time);
        g.gain.linearRampToValueAtTime(vel * 0.35, time + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, time + dur);
        lfo.connect(lfoGain);
        lfoGain.connect(bp.frequency);
        src.connect(bp);
        bp.connect(g);
        g.connect(gen.gain);
        src.start(time);
        lfo.start(time);
        src.stop(time + dur + 0.02);
        lfo.stop(time + dur + 0.02);
        register(gen, src, [src, bp, lfo, lfoGain, g], [src, lfo]);
    }

    /* 警用频道底噪 */
    function rSweep(gen, time, vel, dur) {
        var src = ctx.createBufferSource();
        var bp = ctx.createBiquadFilter();
        var g = ctx.createGain();
        src.buffer = noiseBuf;
        src.loop = true;
        src.playbackRate.value = 0.7;
        bp.type = 'bandpass';
        bp.frequency.setValueAtTime(500, time);
        bp.frequency.linearRampToValueAtTime(2600, time + dur * 0.5);
        bp.frequency.linearRampToValueAtTime(500, time + dur);
        bp.Q.value = 1.6;
        g.gain.setValueAtTime(0.0001, time);
        g.gain.linearRampToValueAtTime(vel, time + dur * 0.35);
        g.gain.exponentialRampToValueAtTime(0.0001, time + dur);
        src.connect(bp);
        bp.connect(g);
        g.connect(gen.gain);
        src.start(time);
        src.stop(time + dur + 0.02);
        register(gen, src, [src, bp, g], [src]);
    }

    /* 警用频道的两音警笛 */
    function rSirenBlip(gen, time, vel, dur) {
        var half = dur * 0.5;
        var osc = ctx.createOscillator();
        var bp = ctx.createBiquadFilter();
        var g = ctx.createGain();
        osc.type = 'sawtooth';
        bp.type = 'bandpass';
        bp.frequency.value = 1200;
        bp.Q.value = 2;
        osc.frequency.setValueAtTime(660, time);
        osc.frequency.linearRampToValueAtTime(990, time + half);
        osc.frequency.linearRampToValueAtTime(660, time + dur);
        g.gain.setValueAtTime(0.0001, time);
        g.gain.linearRampToValueAtTime(vel * 0.3, time + 0.05);
        g.gain.setValueAtTime(vel * 0.3, time + dur - 0.08);
        g.gain.exponentialRampToValueAtTime(0.0001, time + dur);
        osc.connect(bp);
        bp.connect(g);
        g.connect(gen.gain);
        osc.start(time);
        osc.stop(time + dur + 0.02);
        register(gen, osc, [osc, bp, g], [osc]);
    }

    /* ---------------- 电台调度 ---------------- */

    function scheduleRadioStep(r, time) {
        var gen = r.gen;
        var step = r.pattern[r.stepIndex];
        if (!step) { return; }
        var station = r.station;

        if (step.kick) { rKick(gen, time, 0.52); }
        if (step.snare) { rSnare(gen, time, 0.24); }
        if (step.hat) { rHat(gen, time, step.open ? 0.11 : 0.07, step.open); }
        if (step.bass) {
            rBass(gen, time, step.bass.midi, step.bass.dur, step.bass.vel * 0.26, station.bassWave);
        }
        for (var i = 0; i < step.arp.length; i++) {
            var a = step.arp[i];
            if (a.kind === 'piano') {
                rPiano(gen, time, a.midi, a.dur, a.vel * 0.34);
            } else {
                rPluck(gen, time, a.midi, a.dur, a.vel * 0.30, 7);
            }
        }
        if (step.chord) {
            var c = step.chord;
            if (c.kind === 'pad') {
                rPad(gen, time, c.midis, c.dur, c.vel);
            } else if (c.kind === 'stab') {
                rStab(gen, time, c.midis, c.dur, c.vel);
            } else {
                rBell(gen, time, c.midis, c.dur, c.vel);
            }
        }
        for (var f = 0; f < step.fx.length; f++) {
            var fx = step.fx[f];
            if (fx.type === 'squelch') { rSquelch(gen, time, fx.vel, fx.dur); }
            else if (fx.type === 'sweep') { rSweep(gen, time, fx.vel, fx.dur); }
            else if (fx.type === 'siren') { rSirenBlip(gen, time, fx.vel, fx.dur); }
        }
    }

    function radioTick() {
        if (!radio || !ctx) { return; }
        var r = radio;
        var now = ctx.currentTime;
        /* 标签页被挂起后回到前台，避免一次性补发大量过期音符 */
        if (r.nextTime < now - 0.5) {
            r.nextTime = now + 0.05;
        }
        var ahead = now + SCHEDULE_AHEAD;
        var guard = 0;
        while (r.nextTime < ahead && guard++ < 128) {
            scheduleRadioStep(r, r.nextTime);
            r.nextTime += r.stepDur;
            r.stepIndex = (r.stepIndex + 1) % r.pattern.length;
        }
    }

    function radioLoop() {
        if (!radio) { return; }
        radioTick();
        radioRafId = global.requestAnimationFrame(radioLoop);
    }

    function startRadioTimer() {
        if (radioRafId) { global.cancelAnimationFrame(radioRafId); radioRafId = 0; }
        if (radioTimerId) { global.clearInterval(radioTimerId); radioTimerId = 0; }
        if (global.requestAnimationFrame) {
            radioRafId = global.requestAnimationFrame(radioLoop);
        }
        /* 后台标签页 rAF 会被节流，用低频定时器兜底（排点仍用 currentTime，不产生抖动） */
        radioTimerId = global.setInterval(function () {
            if (!radio) { return; }
            radioTick();
        }, 150);
    }

    function stopRadioTimer() {
        if (radioRafId && global.cancelAnimationFrame) {
            global.cancelAnimationFrame(radioRafId);
        }
        radioRafId = 0;
        if (radioTimerId) { global.clearInterval(radioTimerId); }
        radioTimerId = 0;
    }

    function disposeRadio(r, fadeTime) {
        if (!r) { return; }
        var t = ctx ? ctx.currentTime : 0;
        var fade = fadeTime || 0.35;
        var stopAt = t + fade;
        /* 复制一份快照：停止过程中 onended 会把条目移出登记表 */
        var voices = r.gen.voices.slice();
        for (var i = 0; i < voices.length; i++) {
            voices[i].stop(stopAt);
        }
        global.setTimeout(function () {
            try { r.gen.gain.disconnect(); } catch (e) { /* 已断开 */ }
            try { if (r.gen.signal) { r.gen.signal.disconnect(); } } catch (e) { /* 已断开 */ }
        }, (fade + 400) | 0);
    }

    /* 旧电台淡出：与新电台淡入同时进行，形成交叉过渡 */
    function fadeOutRadio(r) {
        if (!r) { return; }
        var t = ctx ? ctx.currentTime : 0;
        try {
            r.gen.gain.cancelScheduledValues(t);
            r.gen.gain.setValueAtTime(Math.max(0.0001, r.gen.gain.value), t);
            r.gen.gain.linearRampToValueAtTime(0.0001, t + 0.3);
        } catch (e) { /* 忽略 */ }
        disposeRadio(r, 0.35);
    }

    function stopRadio() {
        if (!radio) { return; }
        var r = radio;
        radio = null;
        stopRadioTimer();
        fadeOutRadio(r);
    }

    function startRadio(stationIndex) {
        if (!ctx) { return; }
        var index = Math.floor(Number(stationIndex));
        if (!isFinite(index) || index < 0 || index >= STATIONS.length) { return; }
        if (radio && radio.station === index) { return; }

        /* 切台：旧台淡出 + 杂讯，新台淡入 */
        var old = radio;
        radio = null;
        if (old) { fadeOutRadio(old); }
        sfx('radio_static', { volume: 0.7 });

        var station = STATIONS[index];
        var gen = { gain: ctx.createGain(), voices: [] };
        gen.signal = ctx.createGain();
        gen.signal.gain.value = radioSignal;
        gen.gain.gain.value = 0.0001;
        gen.gain.connect(gen.signal);
        gen.signal.connect(musicBus);

        var stepDur = 60 / station.bpm / 4;
        var pattern = buildPattern(station);

        radio = {
            station: index,
            gen: gen,
            pattern: pattern,
            stepDur: stepDur,
            stepIndex: 0,
            nextTime: ctx.currentTime + 0.08
        };

        var t = ctx.currentTime;
        gen.gain.gain.setValueAtTime(0.0001, t);
        gen.gain.gain.linearRampToValueAtTime(1, t + 0.45);
        startRadioTimer();
        radioTick();
    }

    /* ============================================================
     * 警用电台人声（GTA 式程序化「说话」）
     *
     * 不是真语音：每个音节 = 一段很短的带通噪声（听感像气声的元音），
     * 再叠一个共振峰（第二带通）与一个轻微的音高滑音，音量压得很低。
     * 3~6 个音节配不同节奏，听不真切，但一听就知道「警察在无线电里说话」。
     * ========================================================== */

    var CHATTER_KINDS = {
        /* 调度台：长一点、语速平 */
        dispatch: { syl: [5, 6], gain: 0.55, pitch: 1.00, gap: [0.055, 0.10], tail: 0.14 },
        /* 「看到他了」：短促、上扬 */
        spotted: { syl: [3, 4], gain: 0.62, pitch: 1.14, gap: [0.045, 0.075], tail: 0.08 },
        /* 增援：语速快、音节多 */
        backup: { syl: [4, 6], gain: 0.58, pitch: 1.06, gap: [0.04, 0.065], tail: 0.10 },
        /* 「收队」：两个词，尾部拉长 */
        clear: { syl: [3, 4], gain: 0.46, pitch: 0.94, gap: [0.07, 0.12], tail: 0.22 }
    };

    /* 元音共振峰（Hz）：随便挑几个不同的位置，音节之间就有「元音变化」 */
    var FORMANTS = [
        [520, 1180],
        [660, 1520],
        [390, 980],
        [720, 1640],
        [450, 1320]
    ];

    /** 一个音节：短噪声爆发 + 两个共振峰（按 pitch 整体移调）+ 元音滑移 */
    function chatterSyllable(time, dur, pitch, gain, ff, dest) {
        var src = ctx.createBufferSource();
        src.buffer = noiseBuf;
        src.loop = true;
        src.playbackRate.value = 0.85 + chatRnd() * 0.4;

        /* 基频共振峰：从 ff[0] 滑到 ff[1]，听感就是一个元音 */
        var f1 = ctx.createBiquadFilter();
        f1.type = 'bandpass';
        f1.frequency.setValueAtTime(Math.min(3000, ff[0] * pitch), time);
        f1.frequency.linearRampToValueAtTime(Math.min(3600, ff[1] * pitch), time + dur * 0.75);
        f1.Q.value = 6;

        /* 第二共振峰：决定「这是人声」而不是一段噪声 */
        var f2 = ctx.createBiquadFilter();
        f2.type = 'bandpass';
        f2.frequency.setValueAtTime(Math.min(4200, ff[1] * 1.9 * pitch), time);
        f2.Q.value = 9;

        var g1 = ctx.createGain();
        g1.gain.value = 0.9;
        var g2 = ctx.createGain();
        g2.gain.value = 0.45;

        var env = ctx.createGain();
        env.gain.setValueAtTime(0.0001, time);
        env.gain.linearRampToValueAtTime(gain, time + Math.min(0.02, dur * 0.25));
        env.gain.setValueAtTime(gain * 0.86, time + dur * 0.62);
        env.gain.exponentialRampToValueAtTime(0.0001, time + dur);

        src.connect(f1);
        src.connect(f2);
        f1.connect(g1);
        f2.connect(g2);
        g1.connect(env);
        g2.connect(env);
        env.connect(dest);

        src.start(time);
        src.stop(time + dur + 0.02);
        onEnd(src, [src, f1, f2, g1, g2, env]);
    }

    /** 短促的按键声（按下/松开 PTT），让人声更像无线电 */
    function chatterKey(time, dest, up) {
        noise(time, {
            type: up ? 'bandpass' : 'lowpass',
            freq: up ? 2600 : 900,
            q: up ? 2.5 : 1,
            dur: up ? 0.035 : 0.05,
            gain: up ? 0.16 : 0.10,
            dest: dest
        });
    }

    /**
     * 播一通报话。kind: 'dispatch' | 'spotted' | 'backup' | 'clear'
     * 返回 true 表示确实排上了（未初始化 / 未知类型返回 false）。
     */
    function radioChatter(kind) {
        if (!ctx || !chatterIn) { return false; }
        var spec = CHATTER_KINDS[kind];
        if (!spec) { return false; }

        var t = ctx.currentTime + 0.02;
        var sylCount = spec.syl[0] + Math.floor(chatRnd() * (spec.syl[1] - spec.syl[0] + 1));
        var pitch = spec.pitch * (0.94 + chatRnd() * 0.12);

        chatterIn.frequency.setTargetAtTime(1350 + chatRnd() * 400, t, 0.02);
        chatterKey(t, chatterIn, true);

        for (var i = 0; i < sylCount; i++) {
            var dur = 0.075 + chatRnd() * 0.055;
            var ff = FORMANTS[Math.floor(chatRnd() * FORMANTS.length)];
            chatterSyllable(t, dur, pitch, spec.gain * (0.75 + chatRnd() * 0.5), ff, chatterIn);
            t += dur + spec.gap[0] + chatRnd() * (spec.gap[1] - spec.gap[0]);
        }

        chatterKey(t + spec.tail, chatterIn, false);
        /* 计数只用于验证/调试：谁在什么时候喊了什么 */
        chatterCounts[kind] = (chatterCounts[kind] || 0) + 1;
        return true;
    }

    /* ============================================================
     * 城市环境床（street ambience）
     *
     * 常驻：低频城市隆隆（滤波噪声 + 两个很低的振荡器）+ 极轻的远处车流。
     * 偶发：8~20 秒一次，随机挑「远处警笛 / 喇叭 / 车辆掠过」。
     * 全部挂在自己的总线上，可被电台与通缉压低（duck），永不压过枪声与警笛。
     * ========================================================== */

    /** 建好常驻层（只建一次，之后只改参数） */
    function buildAmbience(a) {
        var t = ctx.currentTime;

        /* 城市隆隆：低通噪声 */
        var rumbleSrc = ctx.createBufferSource();
        rumbleSrc.buffer = noiseBuf;
        rumbleSrc.loop = true;
        rumbleSrc.playbackRate.value = 0.45;
        var rumbleLp = ctx.createBiquadFilter();
        rumbleLp.type = 'lowpass';
        rumbleLp.frequency.value = 220;
        rumbleLp.Q.value = 0.7;
        var rumbleGain = ctx.createGain();
        rumbleGain.gain.value = 0.0001;
        rumbleSrc.connect(rumbleLp);
        rumbleLp.connect(rumbleGain);
        rumbleGain.connect(a.gain);

        /* 远处车流：带通噪声，慢速左右摆动 */
        var trafficSrc = ctx.createBufferSource();
        trafficSrc.buffer = noiseBuf;
        trafficSrc.loop = true;
        trafficSrc.playbackRate.value = 0.62;
        var trafficBp = ctx.createBiquadFilter();
        trafficBp.type = 'bandpass';
        trafficBp.frequency.value = 520;
        trafficBp.Q.value = 0.55;
        var trafficGain = ctx.createGain();
        trafficGain.gain.value = 0.0001;
        var drift = ctx.createOscillator();
        var driftGain = ctx.createGain();
        drift.type = 'sine';
        drift.frequency.value = 0.035;
        driftGain.gain.value = 120;
        drift.connect(driftGain);
        driftGain.connect(trafficBp.frequency);

        trafficSrc.connect(trafficBp);
        trafficBp.connect(trafficGain);
        trafficGain.connect(a.gain);

        /* 极低的两个振荡器：让底噪有「城市的重量」 */
        var sub = ctx.createOscillator();
        var sub2 = ctx.createOscillator();
        var subGain = ctx.createGain();
        sub.type = 'sine';
        sub2.type = 'triangle';
        sub.frequency.value = 41;
        sub2.frequency.value = 62;
        subGain.gain.value = 0.0001;
        sub.connect(subGain);
        sub2.connect(subGain);
        subGain.connect(a.gain);

        /* 雨声环境层：随天气/湿润度平滑淡入，进车内自动低通闷化（GTA IV 车厢听雨感） */
        var rainSrc = ctx.createBufferSource();
        rainSrc.buffer = noiseBuf;
        rainSrc.loop = true;
        rainSrc.playbackRate.value = 1.05;
        var rainBp = ctx.createBiquadFilter();
        rainBp.type = 'bandpass';
        rainBp.frequency.value = 2200;
        rainBp.Q.value = 0.45;
        var rainGain = ctx.createGain();
        rainGain.gain.value = 0.0001;
        rainSrc.connect(rainBp);
        rainBp.connect(rainGain);
        rainGain.connect(a.gain);

        rumbleSrc.start(t);
        trafficSrc.start(t);
        rainSrc.start(t);
        drift.start(t);
        sub.start(t);
        sub2.start(t);
        persistentOsc += 3;   /* drift + sub + sub2 */

        a.bed = {
            rumbleGain: rumbleGain,
            trafficGain: trafficGain,
            subGain: subGain,
            rainGain: rainGain,
            rainBp: rainBp,
            rumbleLp: rumbleLp,
            trafficBp: trafficBp
        };
        a.noiseSrc = [rumbleSrc, trafficSrc, rainSrc];
    }

    /** 「远处的」一声：全部经低通 + 小音量，听起来有距离 */
    function distantVoice(name, t) {
        var cry = ctx.createGain();
        cry.gain.value = 0.5;
        var lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 1100;
        cry.connect(lp);
        lp.connect(amb.gain);

        if (name === 'siren') {
            /* 远处警笛：一个来回的滑音，音量很小 */
            var o = ctx.createOscillator();
            var g = ctx.createGain();
            o.type = 'triangle';
            o.frequency.setValueAtTime(600, t);
            o.frequency.linearRampToValueAtTime(980, t + 1.1);
            o.frequency.linearRampToValueAtTime(600, t + 2.2);
            g.gain.setValueAtTime(0.0001, t);
            g.gain.linearRampToValueAtTime(0.05, t + 0.35);
            g.gain.exponentialRampToValueAtTime(0.0001, t + 2.3);
            o.connect(g);
            g.connect(cry);
            o.start(t);
            o.stop(t + 2.4);
            onEnd(o, [o, g, lp, cry]);
        } else if (name === 'honk') {
            /* 两声短促的喇叭 */
            for (var i = 0; i < 2; i++) {
                tone(t + i * 0.22, {
                    type: 'square',
                    freq: 370 + chatRnd() * 60,
                    dur: 0.13,
                    gain: 0.10,
                    dest: cry
                });
            }
            /* 两个音各自自带 onEnd；这里按演唱结束时刻断开公共链路 */
            setTimeout(function () {
                try { lp.disconnect(); cry.disconnect(); } catch (e) { /* 忽略 */ }
            }, 800);
        } else if (name === 'ferry') {
            /* 两江渡轮远处低沉汽笛（重庆江雾 + Liberty City 海港氛围） */
            var f1 = ctx.createOscillator();
            var f2 = ctx.createOscillator();
            var fg = ctx.createGain();
            var flp = ctx.createBiquadFilter();
            f1.type = 'sawtooth';
            f2.type = 'triangle';
            f1.frequency.setValueAtTime(86, t);
            f1.frequency.linearRampToValueAtTime(83, t + 2.8);
            f2.frequency.setValueAtTime(129.5, t);
            f2.frequency.linearRampToValueAtTime(125, t + 2.8);
            flp.type = 'lowpass';
            flp.frequency.value = 340;
            fg.gain.setValueAtTime(0.0001, t);
            fg.gain.linearRampToValueAtTime(0.075, t + 0.55);
            fg.gain.setValueAtTime(0.068, t + 1.9);
            fg.gain.exponentialRampToValueAtTime(0.0001, t + 3.0);
            f1.connect(flp);
            f2.connect(flp);
            flp.connect(fg);
            fg.connect(cry);
            f1.start(t);
            f2.start(t);
            f1.stop(t + 3.1);
            f2.stop(t + 3.1);
            onEnd(f1, [f1, f2, flp, fg, lp, cry]);
        } else {
            /* 车辆掠过：带通噪声由远及近再远去 */
            var src = ctx.createBufferSource();
            var bp = ctx.createBiquadFilter();
            var g2 = ctx.createGain();
            src.buffer = noiseBuf;
            src.loop = true;
            src.playbackRate.value = 0.9;
            bp.type = 'bandpass';
            bp.Q.value = 1.1;
            bp.frequency.setValueAtTime(340, t);
            bp.frequency.linearRampToValueAtTime(900, t + 0.55);
            bp.frequency.linearRampToValueAtTime(300, t + 1.5);
            g2.gain.setValueAtTime(0.0001, t);
            g2.gain.linearRampToValueAtTime(0.12, t + 0.4);
            g2.gain.exponentialRampToValueAtTime(0.0001, t + 1.6);
            src.connect(bp);
            bp.connect(g2);
            g2.connect(cry);
            src.start(t);
            src.stop(t + 1.7);
            onEnd(src, [src, bp, g2, lp, cry]);
        }
    }

    /**
     * 每帧（渲染侧）推进环境床：昼夜电平、电台/通缉压低、偶发街声。
     * dt 是真实帧时长（秒），不是模拟步长。
     */
    function updateAmbience(dt) {
        if (!ctx || !amb || !amb.bed) { return; }
        var G = gameState();
        var tod = G && typeof G.timeOfDay === 'number' ? G.timeOfDay : 12;
        var stars = G ? (G.wanted | 0) : 0;

        /* 夜间安静：22 点~6 点降到 ~55% */
        var night = 1;
        if (tod < 6) {
            night = 0.55 + 0.45 * (tod / 6);
        } else if (tod > 20) {
            night = 1 - 0.45 * Math.min(1, (tod - 20) / 4);
        }

        /* 压低：电台开 → 0.55；通缉 ≥1 → 再压到 0.4（取更小的那个） */
        var duck = 1;
        if (radio) { duck = Math.min(duck, 0.55); }
        if (stars >= 1) { duck = Math.min(duck, 0.4); }
        if (!G || G.mode !== 'play') { duck = Math.min(duck, 0.35); }

        var t = ctx.currentTime;
        if (Math.abs(duck - ambDuck) > 0.001) {
            ambDuck = duck;
            amb.gain.gain.setTargetAtTime(duck, t, 0.5);
        }

        var bed = amb.bed;
        var inCar = !!(G && G.player && G.player.inVehicle);
        var wet = G && typeof G.roadWetness === 'number' ? clamp01(G.roadWetness) : 0;
        var rainMix = (G && G.weather && (G.weather.kind === 'rain' || G.weather.kind === 'storm'))
            ? Math.max(wet, 0.55) : wet * 0.4;
        bed.rumbleGain.gain.setTargetAtTime(0.055 * night * (inCar ? 0.72 : 1), t, 1.2);
        bed.trafficGain.gain.setTargetAtTime(0.022 * night * (inCar ? 0.65 : 1), t, 1.6);
        bed.subGain.gain.setTargetAtTime(0.013 * night, t, 2.0);
        if (bed.rainGain) {
            bed.rainBp.frequency.setTargetAtTime(inCar ? 780 : 2350, t, 0.45);
            bed.rainGain.gain.setTargetAtTime(0.0001 + rainMix * (inCar ? 0.032 : 0.055), t, 0.9);
        }

        /* GTA IV 通缉追逐压迫低音脉冲（2★+ 且未开电台时触发） */
        if (stars >= 2 && !radio && G && G.mode === 'play') {
            amb._pulseT = (amb._pulseT || 0) - dt;
            if (amb._pulseT <= 0) {
                amb._pulseT = Math.max(0.42, 0.88 - stars * 0.085);
                var pGain = Math.min(0.11, 0.045 + (stars - 1) * 0.014);
                tone(t + 0.01, { type: 'sine', freq: 64, freqEnd: 41, dur: 0.22, gain: pGain, dest: amb.gain });
                tone(t + 0.14, { type: 'triangle', freq: 52, freqEnd: 38, dur: 0.18, gain: pGain * 0.65, dest: amb.gain });
            }
        }

        /* 偶发街声：8~20 秒一次，夜里/雾天加入两江渡轮汽笛 */
        ambTimer -= dt;
        if (ambTimer <= 0) {
            ambTimer = (8 + chatRnd() * 12) * (night < 0.85 ? 1.6 : 1);
            var pick = chatRnd();
            var kind = pick < 0.34 ? 'swoosh' : (pick < 0.64 ? 'honk' : (pick < 0.84 ? 'siren' : 'ferry'));
            try {
                distantVoice(kind, t + 0.05);
            } catch (e) { /* 单个街声异常不影响主循环 */ }
        }
    }

    /** 环境床当前实际增益（验证用） */
    function ambienceGain() {
        if (!amb) { return 0; }
        return amb.gain.gain.value;
    }

    /* ============================================================
     * 音量 / 状态
     * ========================================================== */

    function setMusicVolume(v) {
        musicVolume = clamp01(v);
        if (musicBus) {
            musicBus.gain.setTargetAtTime(musicVolume, ctx.currentTime, 0.02);
        }
    }

    function setSfxVolume(v) {
        sfxVolume = clamp01(v);
        if (sfxBus) {
            sfxBus.gain.setTargetAtTime(sfxVolume, ctx.currentTime, 0.02);
        }
    }

    /**
     * 电台信号强度 0..1（桥下 / 隧道里衰减）。
     * 只压电台实例自己的 signal 增益，不动 musicBus（玩家的音乐音量）。
     * 时间常数 0.33 s ≈ 每秒 3 次到达目标，切格不会爆音。
     */
    function setRadioSignal(s) {
        radioSignal = clamp01(s);
        if (!ctx || !radio || !radio.gen.signal) { return; }
        try {
            radio.gen.signal.gain.setTargetAtTime(radioSignal, ctx.currentTime, 0.33);
        } catch (e) { /* 忽略 */ }
    }

    /** 车外电台漏音控制：muffle01=0 车内清晰 / 1 车外低通 460Hz；distGain01 控制距离衰减 */
    function setRadioExterior(muffle01, distGain01) {
        if (!ctx || !buildGraph._musicFilter || !buildGraph._musicExtGain) { return; }
        var m = clamp01(muffle01);
        var dg = clamp01(distGain01 === undefined ? 1 : distGain01);
        var cutoff = 18000 * Math.pow(460 / 18000, m);
        var t = ctx.currentTime;
        try {
            buildGraph._musicFilter.frequency.setTargetAtTime(cutoff, t, 0.14);
            buildGraph._musicExtGain.gain.setTargetAtTime(dg, t, 0.14);
        } catch (e) { /* 忽略 */ }
    }

    function now() {
        return ctx ? ctx.currentTime : 0;
    }

    function suspend() {
        if (!ctx || !ctx.suspend) { return; }
        try { ctx.suspend(); } catch (e) { /* 忽略 */ }
    }

    function resume() {
        if (!ctx || !ctx.resume) { return; }
        safeResume();
    }

    /* ============================================================
     * 对外 API
     * ========================================================== */

    NB.Audio = {
        init: init,
        sfx: sfx,
        sfxAt: sfxAt,
        setEngine: setEngine,
        setSiren: setSiren,
        updateSiren: updateSiren,
        sirenGainAt: sirenGainAt,
        radioChatter: radioChatter,
        updateAmbience: updateAmbience,
        ambienceGain: ambienceGain,
        startRadio: startRadio,
        stopRadio: stopRadio,
        setMusicVolume: setMusicVolume,
        setSfxVolume: setSfxVolume,
        setRadioSignal: setRadioSignal,
        setRadioExterior: setRadioExterior,
        now: now,
        suspend: suspend,
        resume: resume,
        /** 调试/验证用：当前常驻振荡器数、人声计数、警笛实时目标值、上下文状态 */
        debug: function () {
            return {
                contextState: ctx ? ctx.state : 'none',
                persistentOscillators: persistentOsc,
                sirenActive: !!siren,
                sirenGain: siren ? siren.gain.gain.value : 0,
                sirenTargetGain: siren ? siren.targetGain : 0,
                sirenTargetPan: siren ? siren.targetPan : 0,
                sirenMode: siren ? siren.mode : null,
                sirenHasPanner: !!(siren && siren.panner),
                lastSirenStop: lastSirenStop,
                ambienceGain: ambienceGain(),
                ambienceDuck: ambDuck,
                radioPlaying: !!radio,
                radioSignal: radioSignal,
                radioSignalGain: radio && radio.gen.signal ? radio.gen.signal.gain.value : radioSignal,
                chatter: {
                    dispatch: chatterCounts.dispatch,
                    spotted: chatterCounts.spotted,
                    backup: chatterCounts.backup,
                    clear: chatterCounts.clear
                }
            };
        }
    };

    /* 当前电台编号，未播放时为 null（只读，始终与内部状态一致） */
    Object.defineProperty(NB.Audio, 'radioStation', {
        enumerable: true,
        get: function () {
            return radio ? radio.station : null;
        }
    });

    /* 电台元信息，便于 HUD 显示 */
    NB.Audio.stations = STATIONS.map(function (st) {
        return { name: st.name, bpm: st.bpm };
    });

    /* 脚本加载即挂上手势监听：第一次 keydown/pointerdown 时自动完成初始化，
       游戏侧仍可显式调用 NB.Audio.init()，两者都是幂等的。 */
    bindGesture();
})(typeof window !== 'undefined' ? window : this);
