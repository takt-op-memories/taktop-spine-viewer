// GIF保存機能
// 再生中キャンバスの録画ではなく、同梱のSpineランタイムを隠しキャンバスで
// 固定刻み駆動して再描画するため、ループ境界が正確でフレーム落ちがない。
// エンコードは同梱のgifenc（MIT）でメインスレッドで実行する。
// 全フレームから作る共有パレットへ写像し、背景モードでは前フレームと
// 同じ画素を透過インデックスにしてフレーム差分で符号化する。
window.GifExport = (() => {
    const BACKGROUND_URL = './src/images/background.png';
    // 推定サイズの係数（512x660・40フレームの実測から算出:
    // 背景画像モード2,541,193バイト、透過モード1,823,208バイト）
    const ESTIMATE_BYTES_PER_PIXEL_FRAME = { image: 0.19, transparent: 0.13 };
    const CANCELLED = Symbol('cancelled');

    const $ = (id) => document.getElementById(id);
    const els = {
        openBtn: $('gifOpenBtn'),
        panel: $('gifPanel'),
        animSelect: $('gifAnimationSelect'),
        estimate: $('gifEstimate'),
        longWarning: $('gifLongWarning'),
        createBtn: $('gifCreateBtn'),
        progress: $('gifProgress'),
        progressFill: $('gifProgressFill'),
        progressText: $('gifProgressText'),
        cancelBtn: $('gifCancelBtn'),
        status: $('gifStatus'),
        error: $('gifError'),
        resultCard: $('gifResultCard'),
        preview: $('gifPreview'),
        fileName: $('gifFileName'),
        fileInfo: $('gifFileInfo'),
        downloadBtn: $('gifDownloadBtn'),
    };

    let currentFileName = null; // spine.jsonのfileName（例: Destiny_ADV）
    let playerRef = null;       // SpinePlayerインスタンス（再生中アニメーションの取得用）
    let env = null;             // 生成用に読み込んだスケルトン一式
    let envFileName = null;
    let generating = false;
    let cancelRequested = false;
    let resultUrl = null;

    // ---- 多言語 ----
    function strings() {
        try {
            if (typeof Lang !== 'undefined' && Lang.data && Lang.data[Lang.current]) {
                return Lang.data[Lang.current].gifExport || {};
            }
        } catch (e) { /* Lang未初期化時は既定文言のまま */ }
        return {};
    }

    function fmt(template, params) {
        if (!template) return '';
        return template.replace(/\{(\w+)\}/g, (m, key) =>
            Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : m);
    }

    function applyLanguage() {
        const s = strings();
        if (!s.saveButton) return;
        els.openBtn.textContent = s.saveButton;
        $('gifPanelTitle').textContent = s.panelTitle;
        $('gifAnimationLabel').textContent = s.animation;
        $('gifFpsLabel').textContent = s.fps;
        $('gifWidthLabel').textContent = s.width;
        $('gifWidthOriginal').textContent = s.widthOriginal;
        $('gifBackgroundLabel').textContent = s.background;
        $('gifBgImageOption').textContent = s.backgroundImage;
        $('gifBgTransparentOption').textContent = s.transparent;
        els.createBtn.textContent = s.create;
        els.cancelBtn.textContent = s.cancel;
        $('gifResultTitle').textContent = s.done;
        $('gifResultNote').textContent = s.resultNote;
        els.downloadBtn.textContent = s.download;
        updateEstimate();
    }

    // ---- プレイヤー連携（main.jsから呼ばれる） ----
    function onPlayerLoading() {
        if (generating) {
            cancelRequested = true;
        }
        currentFileName = null;
        playerRef = null;
        disposeEnv();
        els.openBtn.disabled = true;
        els.panel.style.display = 'none';
        els.resultCard.style.display = 'none';
        hideStatus();
        hideError();
    }

    function onPlayerLoaded(fileName, spinePlayer) {
        currentFileName = fileName;
        playerRef = spinePlayer || null;
        els.openBtn.disabled = false;
    }

    // ---- 素材読み込み ----
    function loadImage(url) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error('image load failed: ' + url));
            img.src = url;
        });
    }

    // 同梱ビルドはアニメーション名の非ASCII文字を化けさせて返す
    // （UTF-8の各バイトをU+FF00+バイトへ写像）。表示用に復号する。
    function decodeName(raw) {
        const bytes = [];
        for (const ch of raw) {
            const cp = ch.codePointAt(0);
            if (cp >= 0xff00 && cp <= 0xfffd) bytes.push(cp - 0xff00);
            else if (cp < 0x80) bytes.push(cp);
            else for (const b of new TextEncoder().encode(ch)) bytes.push(b);
        }
        return new TextDecoder('utf-8').decode(new Uint8Array(bytes));
    }

    function disposeEnv() {
        if (env) {
            try {
                const gl = env.context.gl;
                gl.getExtension('WEBGL_lose_context')?.loseContext();
            } catch (e) { /* 破棄時のエラーは無視 */ }
            env.canvas.remove();
            env = null;
            envFileName = null;
        }
    }

    async function ensureEnv() {
        if (env && envFileName === currentFileName) return;
        disposeEnv();
        const s = strings();
        els.createBtn.disabled = true;
        els.estimate.textContent = s.preparing || '';
        const dbBase = (typeof CONFIG !== 'undefined' && CONFIG.DB_BASE)
            || 'https://takt-op-memories.github.io/taktop-spine-db';
        const base = `${dbBase}/spines/${currentFileName}`;
        const [skelBuf, atlasText, pngImg, bgImg] = await Promise.all([
            fetch(`${base}.skel`).then(r => {
                if (!r.ok) throw new Error('skel fetch ' + r.status);
                return r.arrayBuffer();
            }),
            fetch(`${base}.atlas`).then(r => {
                if (!r.ok) throw new Error('atlas fetch ' + r.status);
                return r.text();
            }),
            loadImage(`${base}.png`),
            loadImage(BACKGROUND_URL),
        ]);

        const canvas = document.createElement('canvas');
        // SceneRenderer.resize()はclientWidth/clientHeightを参照するため、
        // キャンバスは画面外に配置してDOMへ接続しておく
        canvas.style.position = 'absolute';
        canvas.style.left = '-9999px';
        canvas.style.top = '0';
        document.body.appendChild(canvas);
        const context = new spine.webgl.ManagedWebGLRenderingContext(canvas, {
            alpha: true,
            preserveDrawingBuffer: true,
        });
        const atlas = new spine.TextureAtlas(atlasText,
            () => new spine.webgl.GLTexture(context, pngImg));
        const loader = new spine.AtlasAttachmentLoader(atlas);
        const binary = new spine.SkeletonBinary(loader);
        const skeletonData = binary.readSkeletonData(new Uint8Array(skelBuf));

        env = {
            canvas,
            context,
            skeletonData,
            bgImg,
            animations: skeletonData.animations.map(a => ({
                raw: a.name,
                display: decodeName(a.name),
                duration: a.duration,
            })),
            unionCache: {},
        };
        envFileName = currentFileName;

        // アニメーション選択肢を構築（初期値はプレイヤーで再生中のもの）
        els.animSelect.innerHTML = '';
        for (const anim of env.animations) {
            const option = document.createElement('option');
            option.value = anim.raw;
            option.textContent = anim.display;
            els.animSelect.appendChild(option);
        }
        let initialRaw = null;
        try {
            const state = playerRef && (playerRef.animationState || playerRef.state);
            const current = state && typeof state.getCurrent === 'function'
                ? state.getCurrent(0) : null;
            if (current && current.animation) initialRaw = current.animation.name;
        } catch (e) { /* 取得できなければ先頭のアニメーション */ }
        if (initialRaw && env.animations.some(a => a.raw === initialRaw)) {
            els.animSelect.value = initialRaw;
        }
        els.createBtn.disabled = false;
        updateEstimate();
    }

    // ---- バウンディング計測 ----
    function makeState(skeletonData, animRaw) {
        const skeleton = new spine.Skeleton(skeletonData);
        skeleton.setToSetupPose();
        const stateData = new spine.AnimationStateData(skeletonData);
        stateData.defaultMix = 0;
        const state = new spine.AnimationState(stateData);
        state.setAnimation(0, animRaw, true);
        return { skeleton, state };
    }

    // getBoundsの和集合（推定表示の縦横比用。描画はしないので軽い）
    function measureUnionBounds(animRaw) {
        if (env.unionCache[animRaw]) return env.unionCache[animRaw];
        const { skeletonData } = env;
        const anim = skeletonData.findAnimation(animRaw);
        const dur = anim.duration;
        const { skeleton, state } = makeState(skeletonData, animRaw);
        const offset = new spine.Vector2();
        const size = new spine.Vector2();
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        const step = Math.max(0.05, dur / 160);
        const steps = Math.max(8, Math.ceil(dur / step));
        state.update(0);
        for (let i = 0; i <= steps; i++) {
            state.apply(skeleton);
            skeleton.updateWorldTransform();
            skeleton.getBounds(offset, size, []);
            if (size.x > 0 && size.y > 0) {
                minX = Math.min(minX, offset.x);
                minY = Math.min(minY, offset.y);
                maxX = Math.max(maxX, offset.x + size.x);
                maxY = Math.max(maxY, offset.y + size.y);
            }
            state.update(step);
        }
        const result = { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
        env.unionCache[animRaw] = result;
        return result;
    }

    // 実際に描画される画素のアルファ範囲からフレーミングを実測する
    // （getBoundsは余白を含むため、そのまま使うと小さく写る）
    function measurePixelBounds(animRaw) {
        const { canvas, context, skeletonData } = env;
        const outer = measureUnionBounds(animRaw);
        const padX = outer.w * 0.02;
        const padY = outer.h * 0.02;
        const minX = outer.minX - padX, maxX = outer.maxX + padX;
        const minY = outer.minY - padY, maxY = outer.maxY + padY;
        const boundsW = maxX - minX, boundsH = maxY - minY;

        const W = 640;
        const H = Math.max(2, Math.round(W * boundsH / boundsW));
        canvas.width = W;
        canvas.height = H;
        canvas.style.width = W + 'px';
        canvas.style.height = H + 'px';

        const renderer = new spine.webgl.SceneRenderer(canvas, context, true);
        renderer.camera.position.x = (minX + maxX) / 2;
        renderer.camera.position.y = (minY + maxY) / 2;
        renderer.camera.viewportWidth = boundsW;
        renderer.camera.viewportHeight = boundsH;
        renderer.camera.update();
        renderer.resize(spine.webgl.ResizeMode.Stretch);

        const probe = document.createElement('canvas');
        probe.width = W;
        probe.height = H;
        const p2d = probe.getContext('2d', { willReadFrequently: true });

        const gl = context.gl;
        const anim = skeletonData.findAnimation(animRaw);
        const dur = anim.duration;
        const { skeleton, state } = makeState(skeletonData, animRaw);
        const step = Math.max(0.05, dur / 160);
        const steps = Math.max(8, Math.ceil(dur / step));
        let pMinX = Infinity, pMinY = Infinity, pMaxX = -Infinity, pMaxY = -Infinity;
        state.update(0);
        for (let i = 0; i <= steps; i++) {
            state.apply(skeleton);
            skeleton.updateWorldTransform();
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            renderer.begin();
            renderer.drawSkeleton(skeleton, false);
            renderer.end();
            p2d.clearRect(0, 0, W, H);
            p2d.drawImage(canvas, 0, 0);
            const data = p2d.getImageData(0, 0, W, H).data;
            for (let y = 0; y < H; y++) {
                for (let x = 0; x < W; x++) {
                    if (data[(y * W + x) * 4 + 3] > 10) {
                        const wx = minX + (x / W) * boundsW;
                        const wy = maxY - (y / H) * boundsH;
                        if (wx < pMinX) pMinX = wx;
                        if (wx > pMaxX) pMaxX = wx;
                        if (wy < pMinY) pMinY = wy;
                        if (wy > pMaxY) pMaxY = wy;
                    }
                }
            }
            state.update(step);
        }
        return { minX: pMinX, minY: pMinY, maxX: pMaxX, maxY: pMaxY };
    }

    // ---- UI部品 ----
    function segmentedValue(id) {
        const active = $(id).querySelector('button.active');
        return active ? active.dataset.value : null;
    }

    function setupSegmented(id) {
        const group = $(id);
        group.addEventListener('click', (e) => {
            const btn = e.target.closest('button');
            if (!btn || generating) return;
            group.querySelectorAll('button').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            updateEstimate();
        });
    }

    function currentAnim() {
        if (!env) return null;
        return env.animations.find(a => a.raw === els.animSelect.value) || null;
    }

    function originalWidth(worldW) {
        return Math.min(1600, Math.max(64, Math.round(worldW)));
    }

    function updateEstimate() {
        const s = strings();
        const anim = currentAnim();
        if (!anim) {
            els.estimate.textContent = '';
            els.longWarning.style.display = 'none';
            return;
        }
        const fps = parseInt(segmentedValue('gifFpsGroup'), 10) || 20;
        const widthSetting = parseInt(segmentedValue('gifWidthGroup'), 10);
        const bgMode = segmentedValue('gifBackgroundGroup') || 'image';
        const union = measureUnionBounds(anim.raw);
        const W = widthSetting === 0 ? originalWidth(union.w * 1.12) : widthSetting;
        const H = Math.max(2, Math.round(W * union.h / union.w));
        const frames = Math.max(1, Math.round(anim.duration * fps));
        const estMB = W * H * frames * ESTIMATE_BYTES_PER_PIXEL_FRAME[bgMode] / 1e6;
        els.estimate.textContent = fmt(s.estimate, {
            duration: anim.duration.toFixed(1),
            size: estMB.toFixed(1),
        });
        els.longWarning.textContent = s.longWarning || '';
        els.longWarning.style.display = anim.duration > 10 ? 'block' : 'none';
    }

    function showProgress(percent, text) {
        els.progress.style.display = 'block';
        els.progressFill.style.width = Math.min(100, Math.max(0, percent)) + '%';
        els.progressText.textContent = text;
    }

    function hideProgress() {
        els.progress.style.display = 'none';
        els.progressFill.style.width = '0%';
    }

    function showStatus(text) {
        els.status.textContent = text;
        els.status.style.display = text ? 'block' : 'none';
    }

    function hideStatus() {
        showStatus('');
    }

    function showError(text) {
        els.error.textContent = text;
        els.error.style.display = text ? 'block' : 'none';
    }

    function hideError() {
        showError('');
    }

    function adjustHeight() {
        try {
            if (typeof loadHeight === 'function') loadHeight();
        } catch (e) { /* レイアウト調整は任意 */ }
    }

    function setGeneratingUI(on) {
        els.createBtn.disabled = on || !env;
        els.animSelect.disabled = on;
        els.openBtn.disabled = on || !currentFileName;
        document.querySelectorAll('.gif-segmented button').forEach(b => {
            b.disabled = on;
        });
    }

    // ---- フレーム描画 ----
    const nextTick = () => new Promise(r => setTimeout(r, 0));

    async function renderFrames(anim, fps, widthSetting, bgMode, onProgress) {
        const { canvas, context, skeletonData, bgImg } = env;
        const b = measurePixelBounds(anim.raw);
        const padX = (b.maxX - b.minX) * 0.06;
        const padY = (b.maxY - b.minY) * 0.06;
        const minX = b.minX - padX, maxX = b.maxX + padX;
        const minY = b.minY - padY, maxY = b.maxY + padY;
        const boundsW = maxX - minX, boundsH = maxY - minY;

        const W = widthSetting === 0 ? originalWidth(boundsW) : widthSetting;
        const H = Math.max(2, Math.round(W * boundsH / boundsW));
        canvas.width = W;
        canvas.height = H;
        canvas.style.width = W + 'px';
        canvas.style.height = H + 'px';

        const renderer = new spine.webgl.SceneRenderer(canvas, context, true);
        renderer.camera.position.x = (minX + maxX) / 2;
        renderer.camera.position.y = (minY + maxY) / 2;
        renderer.camera.viewportWidth = boundsW;
        renderer.camera.viewportHeight = boundsH;
        renderer.camera.update();
        renderer.resize(spine.webgl.ResizeMode.Stretch);

        // 合成用2Dキャンバス（背景画像モードはビューア既定の背景をcoverで敷く）
        const comp = document.createElement('canvas');
        comp.width = W;
        comp.height = H;
        const c2d = comp.getContext('2d', { willReadFrequently: true });
        const scale = Math.max(W / bgImg.width, H / bgImg.height);
        const bw = bgImg.width * scale, bh = bgImg.height * scale;

        const gl = context.gl;
        const { skeleton, state } = makeState(skeletonData, anim.raw);
        const dur = anim.duration;
        const frameCount = Math.max(1, Math.round(dur * fps));
        const dt = dur / frameCount;
        const delay = Math.round(dt * 1000);

        const frames = [];
        state.update(0);
        for (let i = 0; i < frameCount; i++) {
            if (cancelRequested) throw CANCELLED;
            state.apply(skeleton);
            skeleton.updateWorldTransform();
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            renderer.begin();
            renderer.drawSkeleton(skeleton, false);
            renderer.end();
            c2d.clearRect(0, 0, W, H);
            if (bgMode === 'image') {
                c2d.drawImage(bgImg, (W - bw) / 2, (H - bh) / 2, bw, bh);
            }
            c2d.drawImage(canvas, 0, 0);
            const imageData = c2d.getImageData(0, 0, W, H);
            // 透過モードでも色置換は行わず、生のRGBAのまま符号化側へ渡す
            // （透過の判定は encodeWithGifEncTransparent がアルファで行う）
            frames.push(imageData);
            onProgress(i + 1, frameCount);
            state.update(dt);
            if (i % 2 === 1) await nextTick();
        }
        return { frames, W, H, delay };
    }

    // gifencによる共有パレット＋透過インデックス差分の符号化（背景画像モード用）
    // 全フレームからサンプリングして共有パレットを1つ作り、各フレームをそのパレットへ
    // 写像する。前フレームの表示結果と同色の画素は透過インデックス（0番、予約済み）に
    // して dispose: 1（残す）で書き出すため、静止部分はLZWで強く圧縮される。
    // 対象は背景画像モード（全面不透明）。
    async function encodeWithGifEnc(frames, W, H, delay, onProgress) {
        const { GIFEncoder, quantize, applyPalette } = await window.gifencReady;
        const FORMAT = 'rgb565';
        const total = W * H;
        // 共有パレット生成（4画素に1つサンプリング、透過用に1色空けて255色）
        const stride = 4;
        const sample = new Uint8Array(Math.ceil(total / stride) * frames.length * 4);
        let sp = 0;
        for (const frame of frames) {
            const d = frame.data;
            for (let p = 0; p < total; p += stride) {
                const i = p * 4;
                sample[sp++] = d[i];
                sample[sp++] = d[i + 1];
                sample[sp++] = d[i + 2];
                sample[sp++] = 0xff;
            }
        }
        const basePalette = quantize(sample.subarray(0, sp), 255, { format: FORMAT });
        const palette = [[0, 0, 0], ...basePalette];
        const gif = GIFEncoder();
        const displayed = new Int16Array(total).fill(-1);
        for (let f = 0; f < frames.length; f++) {
            if (cancelRequested) throw CANCELLED;
            const idx = applyPalette(frames[f].data, basePalette, FORMAT);
            const out = new Uint8Array(total);
            if (f === 0) {
                for (let p = 0; p < total; p++) {
                    const v = idx[p] + 1;
                    out[p] = v;
                    displayed[p] = v;
                }
                gif.writeFrame(out, W, H, { palette, delay, repeat: 0 });
            } else {
                for (let p = 0; p < total; p++) {
                    const v = idx[p] + 1;
                    if (v === displayed[p]) {
                        out[p] = 0;
                    } else {
                        out[p] = v;
                        displayed[p] = v;
                    }
                }
                gif.writeFrame(out, W, H, {
                    delay, transparent: true, transparentIndex: 0, dispose: 1,
                });
            }
            onProgress((f + 1) / frames.length);
            if (f % 4 === 3) await nextTick();
        }
        gif.finish();
        return new Blob([gif.bytes()], { type: 'image/gif' });
    }

    // gifencによる共有パレット＋アルファ保持の符号化（透過モード用）
    // マゼンタ抜きのような色置換は使わない。アルファで透過を決め、RGBだけを共有パレットへ写像する。
    // - 透過判定：アルファ128未満は透過インデックス（0番、予約）、128以上は不透明。
    //   閾値128は従来のマゼンタ抜きと同じで、縁の出方を従来と揃えるための値。
    // - 半透明ピクセル（128<=a<255）は、GIFに中間アルファが無いため不透明へ潰れる。
    //   0<a<128の半透明ピクセルは透過へ落ちる。どちらも縁の見た目に影響する。
    // - パレット生成：不透明になる画素だけを全フレームからサンプリングし、rgb565で量子化する。
    //   gifencのrgba4444量子化はアルファも4ビットで量子化し、applyPaletteもRGBA距離で
    //   写像するため、半透明ピクセルが透過側へ寄るか不透明側へ寄るかが色距離任せになる。
    //   ここでは透過判定をアルファだけで決めるため、あえてrgb565＋自前の閾値処理にする。
    // - フレーム差分：前フレームの表示結果と同値の画素は透過インデックスにして dispose: 1。
    //   ただし「不透明→透過」へ戻る画素がある遷移では消去ができないため、前フレームに
    //   dispose: 2（背景へ復帰）を付け、当該フレームは全面（ベースライン全透過）で書き直す。
    async function encodeWithGifEncTransparent(frames, W, H, delay, onProgress) {
        const { GIFEncoder, quantize, applyPalette } = await window.gifencReady;
        const FORMAT = 'rgb565';
        const ALPHA_THRESHOLD = 128;
        const total = W * H;
        // 共有パレット生成（不透明画素のみ、4画素に1つサンプリング、透過用に1色空けて255色）
        const stride = 4;
        const sample = new Uint8Array(Math.ceil(total / stride) * frames.length * 4);
        let sp = 0;
        for (const frame of frames) {
            const d = frame.data;
            for (let p = 0; p < total; p += stride) {
                const i = p * 4;
                if (d[i + 3] < ALPHA_THRESHOLD) continue;
                sample[sp++] = d[i];
                sample[sp++] = d[i + 1];
                sample[sp++] = d[i + 2];
                sample[sp++] = 0xff;
            }
        }
        const basePalette = quantize(sample.subarray(0, sp), 255, { format: FORMAT });
        const palette = [[0, 0, 0], ...basePalette];

        // 各フレームの目標インデックス列（0=透過、1..=共有パレット+1）
        const targets = [];
        for (const frame of frames) {
            const idx = applyPalette(frame.data, basePalette, FORMAT);
            const d = frame.data;
            const t = new Uint8Array(total);
            for (let p = 0; p < total; p++) {
                t[p] = d[p * 4 + 3] < ALPHA_THRESHOLD ? 0 : idx[p] + 1;
            }
            targets.push(t);
        }

        // dispose決定：フレームfの表示結果から次フレームで「不透明→透過」が起きるなら
        // フレームfに dispose: 2 を付け、次フレームは全面書き直しにする
        const n = targets.length;
        const dispose = new Array(n).fill(1);
        for (let f = 0; f < n - 1; f++) {
            const cur = targets[f], nxt = targets[f + 1];
            for (let p = 0; p < total; p++) {
                if (cur[p] !== 0 && nxt[p] === 0) { dispose[f] = 2; break; }
            }
        }
        dispose[n - 1] = 2; // ループ再生時に前周回の残像を残さないため

        const gif = GIFEncoder();
        let baseline = new Uint8Array(total); // 直前フレームのdispose適用後の表示状態
        for (let f = 0; f < n; f++) {
            if (cancelRequested) throw CANCELLED;
            const t = targets[f];
            const out = new Uint8Array(total);
            for (let p = 0; p < total; p++) {
                out[p] = t[p] === baseline[p] ? 0 : t[p];
            }
            if (f === 0) {
                gif.writeFrame(out, W, H, {
                    palette, delay, repeat: 0,
                    transparent: true, transparentIndex: 0, dispose: dispose[f],
                });
            } else {
                gif.writeFrame(out, W, H, {
                    delay, transparent: true, transparentIndex: 0, dispose: dispose[f],
                });
            }
            baseline = dispose[f] === 2 ? new Uint8Array(total) : t;
            onProgress((f + 1) / n);
            if (f % 4 === 3) await nextTick();
        }
        gif.finish();
        return new Blob([gif.bytes()], { type: 'image/gif' });
    }

    // ---- 生成 ----
    function sanitizeFileName(name) {
        return name.replace(/[\\/:*?"<>|\s]+/g, '_');
    }

    function showResult(blob, W, H, anim) {
        const s = strings();
        if (resultUrl) URL.revokeObjectURL(resultUrl);
        resultUrl = URL.createObjectURL(blob);
        const fileName = sanitizeFileName(`${currentFileName}_${anim.display}`) + '.gif';
        els.preview.src = resultUrl;
        els.fileName.textContent = fileName;
        els.fileInfo.textContent = fmt(s.fileInfo, {
            width: W,
            height: H,
            size: (blob.size / 1e6).toFixed(1),
        });
        els.downloadBtn.href = resultUrl;
        els.downloadBtn.setAttribute('download', fileName);
        els.resultCard.style.display = 'block';
        adjustHeight();
    }

    async function generate() {
        if (generating || !env) return;
        const s = strings();
        const anim = currentAnim();
        if (!anim) return;
        const fps = parseInt(segmentedValue('gifFpsGroup'), 10) || 20;
        const widthSetting = parseInt(segmentedValue('gifWidthGroup'), 10);
        const bgMode = segmentedValue('gifBackgroundGroup') || 'image';

        generating = true;
        cancelRequested = false;
        hideError();
        hideStatus();
        setGeneratingUI(true);
        try {
            showProgress(0, s.preparing || '');
            await nextTick();
            const { frames, W, H, delay } = await renderFrames(
                anim, fps, widthSetting, bgMode,
                (current, total) => {
                    showProgress(current / total * 50,
                        fmt(s.rendering, { current, total }));
                });
            if (cancelRequested) throw CANCELLED;

            // 背景モードは差分符号化、透過モードはアルファ保持版を使う
            const encode = bgMode === 'transparent' ? encodeWithGifEncTransparent : encodeWithGifEnc;
            const blob = await encode(frames, W, H, delay, (p) => {
                showProgress(50 + p * 50,
                    fmt(s.encoding, { percent: Math.round(p * 100) }));
            });
            if (cancelRequested) throw CANCELLED;
            showResult(blob, W, H, anim);
        } catch (e) {
            if (e === CANCELLED) {
                showStatus(s.cancelled || '');
            } else {
                console.error('GIF generation failed:', e);
                showError(s.error || '');
            }
        } finally {
            generating = false;
            setGeneratingUI(false);
            hideProgress();
            adjustHeight();
        }
    }

    // ---- 初期化 ----
    function init() {
        if (!els.openBtn) return;
        if (typeof spine === 'undefined' || typeof window.gifencReady === 'undefined') {
            console.error('GIF export: spine runtime or gifenc is not loaded');
            return;
        }
        setupSegmented('gifFpsGroup');
        setupSegmented('gifWidthGroup');
        setupSegmented('gifBackgroundGroup');
        els.animSelect.addEventListener('change', updateEstimate);
        els.openBtn.addEventListener('click', async () => {
            const opening = els.panel.style.display === 'none';
            els.panel.style.display = opening ? 'block' : 'none';
            if (opening) {
                hideError();
                try {
                    await ensureEnv();
                } catch (e) {
                    console.error('GIF export: failed to load assets:', e);
                    showError(strings().error || '');
                }
            }
            adjustHeight();
        });
        els.createBtn.addEventListener('click', generate);
        els.cancelBtn.addEventListener('click', () => {
            cancelRequested = true;
        });
        applyLanguage();
    }

    init();

    return { onPlayerLoading, onPlayerLoaded, applyLanguage };
})();
