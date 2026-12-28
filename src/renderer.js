// src/renderer.js — Unposed renderer, bundled into dist/renderer.bundle.js.
//
// Flow: consent → camera on → live chips (face, eyes, smile, mouth, pulse)
// → "Take an Unposed photo" records ~4 s of frames, waits until the SDK's
// face readings cover that window, then keeps the frame that is furthest
// from a blink, with the biggest smile and a still mouth → polaroid → Save.

'use strict';

const {
    SmartSpectraSDK,
    ProcessingStatus,
    ValidationCode,
    SmartSpectraErrorCode,
} = require('@smartspectra/node-sdk/renderer');
const { decodeMetrics } = require('@smartspectra/node-sdk/messages');
const { SignalTimeline, scoreFrame, pickBestFrame, coverageReached } = require('./signals');
const { renderPolaroid, canvasToJpegBytes } = require('./polaroid');

// ------------------------------------------------------------- settings --

// Signals Unposed uses: blinking (12), talking (13), expressions (14) and
// pulse rate (15). Breathing is left out: Unposed never uses it, and it needs
// your chest in view.
const REQUESTED_METRICS = [12, 13, 14, 15];

const SHOT_WINDOW_MS = 4000; // how long an Unposed shot watches you
const SDK_FRAME_WIDTH = 640; // the SDK gets a smaller copy of each frame
const CAPTURE_EVERY_MS = 80; // ~12 frames a second into the buffer
const COVERAGE_MARGIN_MS = 400; // face readings must reach this far past the window
const COVERAGE_TIMEOUT_MS = 5000; // give up waiting for readings after this
const TIMER_SECONDS = 3;

// Frames are timed on the SDK's own clock (see frameTimeUs). If the blink test shows picks landing on blinks,
// nudge this (positive = our frames are treated as later).
const CLOCK_OFFSET_MS = 0;

const VALIDATION_TEXT = {
    [ValidationCode.kOk]: 'in view',
    [ValidationCode.kNoFaceFound]: 'no face found',
    [ValidationCode.kMultipleFacesFound]: 'one face at a time, please',
    [ValidationCode.kFaceNotCentered]: 'move to the centre',
    [ValidationCode.kFaceSizeOutOfRange]: 'adjust your distance',
    [ValidationCode.kTooDark]: 'too dark, add light',
    [ValidationCode.kTooBright]: 'too bright',
    [ValidationCode.kChestNotVisible]: 'sit back so your chest shows',
    [ValidationCode.kCameraTuning]: 'camera adjusting…',
    [ValidationCode.kFrameRateTooLow]: 'camera too slow, close other apps',
    [ValidationCode.kExcessiveMotion]: 'hold still a moment',
    [ValidationCode.kFaceTooClose]: 'move back a little',
    [ValidationCode.kFaceTooFar]: 'come a little closer',
    [ValidationCode.kFaceTooHigh]: 'sit lower or tilt the screen back',
    [ValidationCode.kFaceTooLow]: 'sit taller or tilt the screen towards you',
    [ValidationCode.kFaceNotForward]: 'face the camera',
};

// ----------------------------------------------------------------- DOM --

const $ = (id) => document.getElementById(id);
const screens = ['consent', 'setup', 'booth', 'result', 'test', 'review', 'results'];
function show(name) {
    for (const s of screens) $(`screen-${s}`).hidden = s !== name;
}

const els = {
    badge: $('status-badge'),
    banner: $('error-banner'),
    bannerTitle: $('error-title'),
    bannerMsg: $('error-message'),
    video: $('preview'),
    hint: $('hint'),
    flash: $('flash'),
    count: $('overlay-count'),
    msg: $('overlay-msg'),
    btnUnposed: $('btn-unposed'),
    btnTimer: $('btn-timer'),
    unposedHelp: $('unposed-help'),
    optMirror: $('opt-mirror'),
    resultImg: $('result-img'),
    resultTitle: $('result-title'),
    resultWhy: $('result-why'),
    resultSaved: $('result-saved'),
};

function setChip(name, text, tone) {
    $(`v-${name}`).textContent = text;
    $(`chip-${name}`).className = `chip ${tone || ''}`;
}

function showError(title, message) {
    els.bannerTitle.textContent = title;
    els.bannerMsg.textContent = message || '';
    els.banner.hidden = false;
}
function clearError() {
    els.banner.hidden = true;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowUs = () => Date.now() * 1000;

// --------------------------------------------------------------- state --

let config = null;
let sdk = null;
let cameraStream = null; // full-size camera stream: preview and photos
let sdkStream = null; // smaller copy of the same camera for the SDK
let stopSmallCopy = null; // ends the shrinking pipeline
let frameWaiters = []; // photo code waiting for the next full-size camera frame
let running = false;
let busy = false;
let faceMetricsBlocked = false;
let cameraStartedAtUs = null;
const timeline = new SignalTimeline();

// The photo waiting on the result screen.
let pending = null; // { bytes, name }

// -------------------------------------------------------------- the SDK --

/**
 * A 640-wide live copy of a camera track. Each frame keeps its original
 * timestamp, so the SDK's samples still line up with the full-size frames.
 */
function smallCopy(track) {
    const source = track.clone();
    const { readable } = new MediaStreamTrackProcessor({ track: source });
    const out = new MediaStreamTrackGenerator({ kind: 'video' });
    const canvas = new OffscreenCanvas(SDK_FRAME_WIDTH, 360);
    const ctx = canvas.getContext('2d', { alpha: false });
    const shrink = new TransformStream({
        transform(frame, controller) {
            const h = 2 * Math.round((SDK_FRAME_WIDTH * frame.displayHeight) / frame.displayWidth / 2);
            if (canvas.height !== h) canvas.height = h;
            ctx.drawImage(frame, 0, 0, SDK_FRAME_WIDTH, h);
            const { timestamp } = frame;
            // Photos use this very frame, so they carry the timestamp the SDK sees.
            const waiting = frameWaiters;
            frameWaiters = [];
            for (const resolve of waiting) resolve(frame.clone());
            frame.close();
            controller.enqueue(new VideoFrame(canvas, { timestamp }));
        },
    });
    readable.pipeThrough(shrink).pipeTo(out.writable).catch(() => {}).finally(() => source.stop());
    stopSmallCopy = () => source.stop();
    return out;
}

/**
 * Open the camera once. The preview and photos use the 720p track; the SDK
 * gets a 360p copy, because pushing 720p RGBA frames to the main process made
 * a busy laptop fall below the SDK's minimum frame rate.
 */
async function openCamera() {
    cameraStream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, facingMode: 'user' },
    });
    sdkStream = new MediaStream([smallCopy(cameraStream.getVideoTracks()[0])]);
    els.video.srcObject = cameraStream;
    els.video.play().catch(() => {});
}

function closeCamera() {
    if (stopSmallCopy) stopSmallCopy();
    stopSmallCopy = null;
    for (const s of [cameraStream, sdkStream]) {
        if (s) for (const t of s.getTracks()) t.stop();
    }
    cameraStream = null;
    sdkStream = null;
    els.video.srcObject = null;
}

async function startCamera() {
    clearError();
    config = await window.unposed.config();
    if (!config.apiKeyOk) {
        show('setup');
        return;
    }
    show('booth');
    els.hint.textContent = 'Starting the camera…';
    timeline.reset();
    faceMetricsBlocked = false;

    sdk = new SmartSpectraSDK({
        apiKey: config.apiKey,
        requestedMetrics: REQUESTED_METRICS,
        enableTelemetry: false, // Unposed opts out of Presage usage telemetry
        enableAccumulatedOutput: false,
    });

    sdk.on('processingStatus', (status) => {
        running = status === ProcessingStatus.kRunning;
        const names = { 0: 'Camera off', 1: 'Idle', 2: 'Starting…', 3: 'Live', 4: 'Stopping…', 5: 'Error' };
        els.badge.textContent = names[status] || `Status ${status}`;
        els.badge.className = `badge ${running ? 'running' : status === ProcessingStatus.kError ? 'error' : ''}`;
        if (running && cameraStartedAtUs === null) cameraStartedAtUs = nowUs();
        refreshButtons();
    });

    sdk.on('validationStatus', (code, timestampUs) => {
        timeline.recordValidation(code, timestampUs);
    });

    sdk.on('metrics', (buf) => {
        try {
            timeline.ingest(decodeMetrics(buf));
        } catch (err) {
            console.error('[unposed] could not decode metrics', err);
        }
    });

    sdk.on('error', (code, message) => {
        console.error('[unposed] SDK error', code, message);
        if (code === SmartSpectraErrorCode.kAuthenticationFailed) {
            showError('The API key was not accepted.', 'Check the key in your .env file, then restart Unposed.');
        } else if (code === SmartSpectraErrorCode.kCreditExhausted) {
            showError('Your SmartSpectra credits have run out.', 'The plain timer still works. Check your account at physiology.presagetech.com.');
        } else if (code === SmartSpectraErrorCode.kMetricNotAuthorized) {
            faceMetricsBlocked = true;
            showError('This API key cannot use face readings.', 'Unposed photos need blink and smile readings. The plain timer still works.');
        } else if (code === SmartSpectraErrorCode.kNetworkError) {
            showError('Unposed could not reach Presage to check the API key.', 'Check your internet connection, then turn the camera off and on again.');
        } else if (code === SmartSpectraErrorCode.kSustainedLowFrameRate) {
            showError('The video was too slow to read, so the camera was turned off.', 'Close other busy apps, add light, then turn the camera on again.');
            stopCamera();
        } else {
            showError(`SmartSpectra error ${code}`, message);
        }
        refreshButtons();
    });

    try {
        await openCamera();
        sdk.useMediaStream(sdkStream);
        await sdk.start();
    } catch (err) {
        closeCamera();
        showError('The camera could not start.', err && err.message);
    }
}

async function stopCamera() {
    running = false;
    cameraStartedAtUs = null;
    try {
        if (sdk) await sdk.stop();
    } catch (err) {
        console.error('[unposed] stop failed', err);
    }
    if (sdk) {
        try { sdk.destroy(); } catch { /* already gone */ }
        sdk = null;
    }
    closeCamera();
    els.badge.textContent = 'Camera off';
    els.badge.className = 'badge';
    show('consent');
}

window.addEventListener('beforeunload', () => {
    if (sdk) { try { sdk.destroy(); } catch { /* already gone */ } }
});

// ---------------------------------------------------------- live chips --

function refreshButtons() {
    const faceReady = timeline.hasFaceSignal() && !faceMetricsBlocked;
    els.btnUnposed.disabled = !running || busy || !faceReady;
    els.btnTimer.disabled = !running || busy;
    els.unposedHelp.textContent = faceMetricsBlocked
        ? 'Face readings are not available on this API key, so only the timer works.'
        : faceReady
            ? 'Just be yourself for 4 seconds. Unposed keeps the best moment.'
            : 'Waiting for the first face readings…';
}

function refreshChips() {
    const v = timeline.latestValidation();
    if (!running) {
        setChip('face', 'camera off', '');
    } else if (v) {
        const text = VALIDATION_TEXT[v.code] || `check framing (${v.code})`;
        const ok = v.code === ValidationCode.kOk;
        setChip('face', text, ok ? 'ok' : 'warn');
        els.hint.textContent = ok ? 'Looking good' : text;
        els.hint.className = `hint ${ok ? 'ok' : 'warn'}`;
    } else {
        setChip('face', 'looking…', '');
    }

    if (!timeline.hasFaceSignal()) {
        for (const c of ['eyes', 'smile', 'mouth']) setChip(c, 'measuring…', '');
    } else {
        const lastBlink = timeline.lastBlinkUs();
        if (lastBlink === null) setChip('eyes', 'no blink yet', 'ok');
        else {
            const ago = Math.max(0, (timeline.latestFaceUs - lastBlink) / 1e6);
            setChip('eyes', ago < 0.3 ? 'blink!' : `last blink ${ago.toFixed(1)} s ago`, ago < 0.3 ? 'warn' : 'ok');
        }
        const smile = timeline.latestSmile();
        setChip('smile', smile === null ? 'measuring…' : `${Math.round(smile)}%`, smile !== null && smile >= 50 ? 'ok' : '');
        $('smile-meter').style.width = `${smile === null ? 0 : Math.round(smile)}%`;
        const talking = timeline.isTalkingNow();
        setChip('mouth', talking ? 'moving' : 'still', talking ? 'warn' : 'ok');
    }

    const pulse = timeline.latestStablePulse();
    if (pulse) setChip('pulse', `\u2665 ${Math.round(pulse.value)} bpm`, 'ok');
    else if (running && cameraStartedAtUs) {
        const secs = Math.round((nowUs() - cameraStartedAtUs) / 1e6);
        setChip('pulse', `measuring… ${secs} s (needs ~12 s)`, '');
    } else setChip('pulse', 'measuring…', '');

    refreshButtons();
}
setInterval(refreshChips, 200);

// ------------------------------------------------------------- capture --

/**
 * Time of a camera frame on the SDK's own clock (epoch µs).
 *
 * The SDK stamps samples with VideoFrame.timestamp plus an offset it fixes on
 * its first frame. That frame can sit in a queue while the SDK starts, so its
 * clock may run a second or more away from Date.now(). Reusing the same offset
 * keeps our frames and the SDK's samples on one clock. The offset is a private
 * field of @smartspectra/node-sdk (pinned to 3.5.0); if it is ever missing we
 * fall back to the computer's clock.
 */
function frameTimeUs(mediaTimestampUs) {
    const offset = sdk && sdk._frameTimestamps && sdk._frameTimestamps._epochOffsetUs;
    const base = typeof offset === 'bigint' ? mediaTimestampUs + Number(offset) : nowUs();
    return Math.round(base + CLOCK_OFFSET_MS * 1000);
}

/**
 * Copy the next full-size camera frame, with its time on the SDK's clock.
 * Frames come from the stream that feeds the SDK, not from the <video>
 * element: on a real camera the element's timestamps use a different clock.
 */
async function grabFrame() {
    const vf = await new Promise((resolve, reject) => {
        const waiter = (frame) => { clearTimeout(timer); resolve(frame); };
        const timer = setTimeout(() => {
            frameWaiters = frameWaiters.filter((w) => w !== waiter);
            reject(new Error('No camera frame arrived'));
        }, 1000);
        frameWaiters.push(waiter);
    });
    try {
        const tUs = frameTimeUs(vf.timestamp);
        return { bitmap: await createImageBitmap(vf), tUs };
    } finally {
        vf.close();
    }
}

/** Buffer camera frames for `durationMs`. */
async function recordFrames(durationMs) {
    const frames = [];
    const start = performance.now();
    while (performance.now() - start < durationMs) {
        const t = performance.now();
        try {
            frames.push(await grabFrame());
        } catch (err) {
            console.warn('[unposed] frame grab failed', err);
        }
        await sleep(Math.max(0, CAPTURE_EVERY_MS - (performance.now() - t)));
    }
    return frames;
}

async function waitForCoverage(untilUs) {
    const deadline = performance.now() + COVERAGE_TIMEOUT_MS;
    while (performance.now() < deadline) {
        if (coverageReached(timeline, untilUs)) return true;
        await sleep(100);
    }
    return false;
}

function flash() {
    els.flash.classList.add('on');
    requestAnimationFrame(() => requestAnimationFrame(() => els.flash.classList.remove('on')));
}

function setOverlay(msg) {
    els.msg.hidden = !msg;
    els.msg.textContent = msg || '';
}

async function countdown(seconds) {
    els.count.hidden = false;
    for (let s = seconds; s > 0; s--) {
        els.count.textContent = String(s);
        await sleep(1000);
    }
    els.count.hidden = true;
}

/**
 * One Unposed shot. Returns { frame, scored, fallback } with a frame always
 * set when any frame was captured (`fallback` = no frame passed the rules).
 */
async function unposedShot() {
    setOverlay('Just be you for 4 seconds…');
    const frames = await recordFrames(SHOT_WINDOW_MS);
    setOverlay('Finding your moment…');
    if (frames.length === 0) {
        setOverlay('');
        return { frame: null };
    }
    const endUs = frames[frames.length - 1].tUs + COVERAGE_MARGIN_MS * 1000;
    const covered = await waitForCoverage(endUs);
    const { best, scored } = pickBestFrame(timeline, frames);

    let chosen = best;
    let fallback = false;
    if (!chosen) {
        // Every frame broke a rule: keep the one furthest from a blink.
        fallback = true;
        chosen = scored.reduce((a, b) => ((b.blinkGapMs ?? 0) > (a.blinkGapMs ?? 0) ? b : a), scored[0]);
    }
    for (const f of frames) if (f !== chosen.frame) f.bitmap.close();
    setOverlay('');
    flash();
    return { frame: chosen.frame, score: chosen, fallback, covered, considered: frames.length };
}

/** A plain timer shot, scored afterwards for information only. */
async function timerShot() {
    setOverlay('');
    await countdown(TIMER_SECONDS);
    const frame = await grabFrame();
    flash();
    await waitForCoverage(frame.tUs + COVERAGE_MARGIN_MS * 1000);
    return { frame, score: scoreFrame(timeline, frame.tUs) };
}

// -------------------------------------------------------------- photos --

function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function showResult(shot, mode) {
    const pulse = timeline.latestStablePulse();
    const canvas = renderPolaroid(shot.frame.bitmap, {
        pulseBpm: pulse ? pulse.value : null,
        blinkGapMs: shot.score ? shot.score.blinkGapMs : null,
        smile: shot.score ? shot.score.smile : null,
        mode,
        mirror: els.optMirror.checked,
        date: new Date(),
    });
    shot.frame.bitmap.close();
    const bytes = await canvasToJpegBytes(canvas);
    const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
    if (els.resultImg.dataset.url) URL.revokeObjectURL(els.resultImg.dataset.url);
    els.resultImg.src = url;
    els.resultImg.dataset.url = url;
    pending = { bytes, name: `unposed-${stamp()}.jpg` };

    if (mode === 'unposed') {
        const s = shot.score;
        els.resultTitle.textContent = shot.fallback ? 'Closest I could get' : "Here's your moment";
        const parts = [`Out of ${shot.considered} moments, this one was`];
        parts.push(s.blinkGapMs == null ? 'nowhere near a blink' : `${(s.blinkGapMs / 1000).toFixed(2)} s from your nearest blink`);
        if (s.smile != null) parts.push(`with a ${Math.round(s.smile)}% smile`);
        parts.push(s.mouthMoving ? 'though your mouth was moving.' : 'and your mouth was still.');
        let why = parts.join(' ');
        if (shot.fallback) why += ' Every moment broke a rule, so try again with your face in good light.';
        if (!shot.covered) why += ' Face readings arrived late, so this pick is less certain.';
        els.resultWhy.textContent = why;
    } else {
        els.resultTitle.textContent = 'Timer shot';
        const g = shot.score && shot.score.blinkGapMs;
        els.resultWhy.textContent = g == null
            ? 'Taken on the timer.'
            : `Taken on the timer. Your nearest blink was ${(g / 1000).toFixed(2)} s away.`;
    }
    els.resultSaved.hidden = true;
    $('btn-save').disabled = false;
    show('result');
}

async function takeUnposed() {
    if (busy) return;
    busy = true;
    refreshButtons();
    try {
        const shot = await unposedShot();
        if (!shot.frame) {
            setOverlay('No frames came through. Is the camera covered?');
            await sleep(2000);
            setOverlay('');
            return;
        }
        await showResult(shot, 'unposed');
    } finally {
        busy = false;
        refreshButtons();
    }
}

async function takeTimer() {
    if (busy) return;
    busy = true;
    refreshButtons();
    try {
        const shot = await timerShot();
        await showResult(shot, 'timer');
    } finally {
        busy = false;
        refreshButtons();
    }
}

async function savePending() {
    if (!pending) return;
    $('btn-save').disabled = true;
    const file = await window.unposed.saveFile('', pending.name, pending.bytes);
    els.resultSaved.textContent = `Saved to ${file}`;
    els.resultSaved.hidden = false;
    pending = null;
}

function discardPending() {
    pending = null;
    show('booth');
}

// ----------------------------------------------------- the blink test --

let testShots = []; // { mode, bytes, url, score, fallback, label }
let reviewOrder = [];
let reviewIndex = 0;

function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

/** Plain frame (no caption) so the reviewer can't tell which mode took it. */
async function plainJpeg(bitmap) {
    const w = 960;
    const h = Math.round((bitmap.height / bitmap.width) * w);
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.translate(w, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    return canvasToJpegBytes(c, 0.9);
}

async function runBlinkTest() {
    const n = Math.max(5, Math.min(40, parseInt($('opt-test-n').value, 10) || 20));
    const order = shuffle([...Array(n).fill('timer'), ...Array(n).fill('unposed')]);
    testShots = [];
    show('booth');
    busy = true;
    refreshButtons();
    try {
        for (let i = 0; i < order.length; i++) {
            const mode = order[i];
            setOverlay(`Test photo ${i + 1} of ${order.length}. Sit naturally.`);
            await sleep(1500);
            let shot;
            if (mode === 'timer') shot = await timerShot();
            else shot = await unposedShot();
            if (!shot.frame) {
                i--; // camera hiccup: retry this slot
                continue;
            }
            const bytes = await plainJpeg(shot.frame.bitmap);
            testShots.push({
                mode,
                bytes,
                url: URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' })),
                blinkGapMs: shot.score ? shot.score.blinkGapMs : null,
                smile: shot.score ? shot.score.smile : null,
                fallback: !!shot.fallback,
                label: null,
            });
            await sleep(600);
        }
    } finally {
        setOverlay('');
        busy = false;
        refreshButtons();
    }
    reviewOrder = shuffle(testShots.map((_, i) => i));
    reviewIndex = 0;
    showReview();
}

function showReview() {
    if (reviewIndex >= reviewOrder.length) return showResults();
    const shot = testShots[reviewOrder[reviewIndex]];
    $('review-img').src = shot.url;
    $('review-title').textContent = `Photo ${reviewIndex + 1} of ${reviewOrder.length}`;
    show('review');
}

function labelCurrent(label) {
    if ($('screen-review').hidden) return;
    testShots[reviewOrder[reviewIndex]].label = label;
    reviewIndex++;
    showReview();
}

function summarize() {
    const rows = {};
    for (const mode of ['timer', 'unposed']) {
        const shots = testShots.filter((s) => s.mode === mode);
        const closed = shots.filter((s) => s.label === 'closed').length;
        rows[mode] = { total: shots.length, closed, rate: shots.length ? closed / shots.length : 0 };
    }
    return rows;
}

function resultsMarkdown(rows) {
    const pct = (x) => `${Math.round(x * 100)}%`;
    return [
        '| Mode | Photos | Eyes closed or half-closed | Rate |',
        '| --- | --- | --- | --- |',
        `| Plain ${TIMER_SECONDS}-second timer | ${rows.timer.total} | ${rows.timer.closed} | ${pct(rows.timer.rate)} |`,
        `| Unposed | ${rows.unposed.total} | ${rows.unposed.closed} | ${pct(rows.unposed.rate)} |`,
        '',
        'Labels were given blind: all photos shuffled together, with no caption or mode shown.',
    ].join('\n');
}

function resultsCsv() {
    const lines = ['shot,mode,label,sdk_blink_gap_ms,smile,fallback'];
    testShots.forEach((s, i) => {
        lines.push([i + 1, s.mode, s.label, s.blinkGapMs ?? '', s.smile ?? '', s.fallback].join(','));
    });
    return lines.join('\n') + '\n';
}

function showResults() {
    const rows = summarize();
    const pct = (x) => `${Math.round(x * 100)}%`;
    $('results-body').innerHTML = '';
    for (const [mode, label] of [['timer', `Plain ${TIMER_SECONDS}-second timer`], ['unposed', 'Unposed']]) {
        const tr = document.createElement('tr');
        for (const text of [label, rows[mode].total, rows[mode].closed, pct(rows[mode].rate)]) {
            const td = document.createElement('td');
            td.textContent = String(text);
            tr.appendChild(td);
        }
        $('results-body').appendChild(tr);
    }
    $('results-saved').hidden = true;
    show('results');
}

async function saveResults() {
    const dir = `blink-test-${stamp()}`;
    await window.unposed.saveText(dir, 'results.csv', resultsCsv());
    const file = await window.unposed.saveText(dir, 'results.md', resultsMarkdown(summarize()));
    if ($('opt-save-test-photos').checked) {
        for (let i = 0; i < testShots.length; i++) {
            const s = testShots[i];
            await window.unposed.saveFile(dir, `shot-${String(i + 1).padStart(2, '0')}-${s.mode}.jpg`, s.bytes);
        }
    }
    $('results-saved').textContent = `Saved next to ${file}`;
    $('results-saved').hidden = false;
}

function endTest() {
    for (const s of testShots) URL.revokeObjectURL(s.url);
    testShots = [];
    show('booth');
}

// -------------------------------------------------------------- wiring --

$('btn-consent-yes').addEventListener('click', () => {
    $('consent-declined').hidden = true;
    startCamera();
});
$('btn-consent-no').addEventListener('click', () => { $('consent-declined').hidden = false; });
els.btnUnposed.addEventListener('click', takeUnposed);
els.btnTimer.addEventListener('click', takeTimer);
$('btn-save').addEventListener('click', savePending);
$('btn-discard').addEventListener('click', discardPending);
$('btn-again').addEventListener('click', () => show('booth'));
$('btn-open-folder').addEventListener('click', () => window.unposed.openFolder());
$('btn-camera-off').addEventListener('click', stopCamera);
$('btn-test').addEventListener('click', () => { $('test-progress').textContent = ''; show('test'); });
$('btn-test-cancel').addEventListener('click', () => show('booth'));
$('btn-test-start').addEventListener('click', runBlinkTest);
$('btn-label-open').addEventListener('click', () => labelCurrent('open'));
$('btn-label-closed').addEventListener('click', () => labelCurrent('closed'));
$('btn-results-save').addEventListener('click', saveResults);
$('btn-results-done').addEventListener('click', endTest);

document.addEventListener('keydown', (e) => {
    if (e.key === 'o' || e.key === 'O') labelCurrent('open');
    if (e.key === 'c' || e.key === 'C') labelCurrent('closed');
});

let deleteArmed = null;
$('btn-delete-all').addEventListener('click', async () => {
    const btn = $('btn-delete-all');
    if (!deleteArmed) {
        btn.textContent = 'Click again to delete every saved photo';
        deleteArmed = setTimeout(() => {
            btn.textContent = 'Delete all my Unposed photos';
            deleteArmed = null;
        }, 4000);
        return;
    }
    clearTimeout(deleteArmed);
    deleteArmed = null;
    await window.unposed.deleteAll();
    btn.textContent = 'Deleted. Your Unposed folder is empty.';
    setTimeout(() => { btn.textContent = 'Delete all my Unposed photos'; }, 3000);
});

show('consent');
