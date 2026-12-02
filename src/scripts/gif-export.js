// GIF保存機能
// 再生中キャンバスの録画ではなく、同梱のSpineランタイムを隠しキャンバスで
// 固定刻み駆動して再描画するため、ループ境界が正確でフレーム落ちがない。
// エンコードは同梱のgif.js（MIT）をWeb Workerで実行する。
window.GifExport = (() => {
    const WORKER_SCRIPT = './src/scripts/lib/gif.worker.js';
    const BACKGROUND_URL = './src/images/background.png';
    // gif.jsはアルファを扱えないため、透過はマゼンタを抜き色にする1ビット透過で代用する
    const TRANSPARENT_KEY = 0xff00ff;
    // 推定サイズの係数（gif.jsは全フレームをフルサイズでエンコードするため、
    // フレーム間差分を使うffmpeg製PoCより大きくなる。512x668・107フレームの実測:
    // 背景画像モード約0.63バイト/画素/フレーム、透過モード約0.23バイト/画素/フレーム）
    const ESTIMATE_BYTES_PER_PIXEL_FRAME = { image: 0.63, transparent: 0.23 };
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
    let activeGif = null;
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
            if (activeGif) activeGif.abort();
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
    function applyTransparencyKey(imageData) {
        const d = imageData.data;
        for (let i = 0; i < d.length; i += 4) {
            if (d[i + 3] < 128) {
                d[i] = 0xff;
                d[i + 1] = 0x00;
                d[i + 2] = 0xff;
            }
            d[i + 3] = 0xff;
        }
    }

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
            if (bgMode === 'transparent') {
                applyTransparencyKey(imageData);
            }
            frames.push(imageData);
            onProgress(i + 1, frameCount);
            state.update(dt);
            if (i % 2 === 1) await nextTick();
        }
        return { frames, W, H, delay };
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

            const gif = new GIF({
                workers: 4,
                quality: 10,
                dither: false,
                repeat: 0,
                workerScript: WORKER_SCRIPT,
                width: W,
                height: H,
                transparent: bgMode === 'transparent' ? TRANSPARENT_KEY : null,
            });
            activeGif = gif;
            for (const frame of frames) {
                gif.addFrame(frame, { delay });
            }
            gif.on('progress', (p) => {
                showProgress(50 + p * 50,
                    fmt(s.encoding, { percent: Math.round(p * 100) }));
            });
            const blob = await new Promise((resolve, reject) => {
                gif.on('finished', resolve);
                gif.on('abort', () => reject(CANCELLED));
                gif.render();
            });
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
            activeGif = null;
            setGeneratingUI(false);
            hideProgress();
            adjustHeight();
        }
    }

    // ---- 初期化 ----
    function init() {
        if (!els.openBtn) return;
        if (typeof spine === 'undefined' || typeof GIF === 'undefined') {
            console.error('GIF export: spine runtime or gif.js is not loaded');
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
            if (activeGif) activeGif.abort();
        });
        applyLanguage();
    }

    init();

    return { onPlayerLoading, onPlayerLoaded, applyLanguage };
})();
