// src/signals.js — the part of Unposed that decides which frame to keep.
//
// The SmartSpectra SDK emits windowed `metrics` packets. Each face signal
// (blinking, talking, expression) arrives as a list of time-stamped samples,
// with timestamps in epoch microseconds. We keep a short rolling timeline of
// those samples and score each buffered camera frame against it:
//
//   * blink gap   — how far (ms) the frame is from the nearest "blink detected"
//   * smile       — HAPPY expression confidence (0–100) nearest to the frame
//   * mouth still — no "talking detected" sample near the frame
//   * face ok     — the SDK's latest validation status before the frame was Ok
//
// Pure functions + one small class, no DOM, so it runs under `node --test`.

'use strict';

const EXPRESSION_HAPPY = 5; // presage.smartspectra.ExpressionType.HAPPY
const VALIDATION_OK = 0; // ValidationCode.kOk
// Codes that still mean "your face is fine for a photo": Ok, ChestNotVisible
// (it holds back smile and pulse readings, but the photo is fine) and CameraTuning.
const PHOTO_OK_CODES = new Set([0, 7, 10]);

const DEFAULTS = Object.freeze({
    horizonUs: 20_000_000, // keep 20 s of samples
    blinkRejectMs: 200, // a frame this close to a blink is never kept
    blinkCleanMs: 600, // at or beyond this gap the blink score is full
    talkWindowMs: 300, // talking within ± this counts as "mouth moving"
    smileWindowMs: 600, // nearest expression sample must be this close
    coverageWindowMs: 300, // a face sample must exist within ± this
    validationMaxAgeMs: 1500, // validation status older than this is "unknown"
});

function tsToNumber(ts) {
    if (ts == null) return 0;
    if (typeof ts === 'number') return ts;
    if (typeof ts === 'bigint') return Number(ts);
    if (typeof ts.toNumber === 'function') return ts.toNumber(); // protobufjs Long
    return Number(ts);
}

function clamp01(x) {
    return x < 0 ? 0 : x > 1 ? 1 : x;
}

class SignalTimeline {
    constructor(options = {}) {
        this.opts = { ...DEFAULTS, ...options };
        this.reset();
    }

    reset() {
        this.blinks = []; // { t, detected }
        this.talking = []; // { t, detected }
        this.expressions = []; // { t, happy, stable }
        this.pulse = []; // { t, value, confidence, stable }
        this.validation = []; // { t, code }
        this.firstFaceSampleUs = null;
        this.firstPulseSampleUs = null;
        this.firstStablePulseUs = null;
        this.latestFaceUs = 0;
    }

    /** Feed one decoded `presage.smartspectra.Metrics` message. */
    ingest(metrics) {
        if (!metrics) return;
        const face = metrics.face || {};
        for (const s of face.blinking || []) this._pushFace(this.blinks, s);
        for (const s of face.talking || []) this._pushFace(this.talking, s);
        for (const e of face.expression || []) {
            const t = tsToNumber(e.timestamp);
            if (!t) continue;
            let happy = 0;
            for (const score of e.scores || []) {
                if (score.type === EXPRESSION_HAPPY) happy = Number(score.confidence) || 0;
            }
            this.expressions.push({ t, happy, stable: !!e.stable });
            this._markFace(t);
        }
        const cardio = metrics.cardio || {};
        for (const p of cardio.pulseRate || []) {
            const t = tsToNumber(p.timestamp);
            if (!t) continue;
            const sample = {
                t,
                value: Number(p.value) || 0,
                confidence: Number(p.confidence) || 0,
                stable: !!p.stable,
            };
            this.pulse.push(sample);
            if (this.firstPulseSampleUs === null) this.firstPulseSampleUs = t;
            if (sample.stable && this.firstStablePulseUs === null) this.firstStablePulseUs = t;
        }
        this._prune();
    }

    recordValidation(code, timestampUs) {
        const t = tsToNumber(timestampUs) || Date.now() * 1000;
        this.validation.push({ t, code: code | 0 });
        this._prune();
    }

    _pushFace(list, s) {
        const t = tsToNumber(s.timestamp);
        if (!t) return;
        list.push({ t, detected: !!s.detected });
        this._markFace(t);
    }

    _markFace(t) {
        if (this.firstFaceSampleUs === null) this.firstFaceSampleUs = t;
        if (t > this.latestFaceUs) this.latestFaceUs = t;
    }

    _prune() {
        const newest = Math.max(
            this.latestFaceUs,
            this.pulse.length ? this.pulse[this.pulse.length - 1].t : 0,
            this.validation.length ? this.validation[this.validation.length - 1].t : 0,
        );
        const cutoff = newest - this.opts.horizonUs;
        for (const key of ['blinks', 'talking', 'expressions', 'pulse', 'validation']) {
            const list = this[key];
            let drop = 0;
            while (drop < list.length && list[drop].t < cutoff) drop++;
            if (drop > 0) list.splice(0, drop);
        }
    }

    /** True once face samples (blink/talk/expression) are flowing. */
    hasFaceSignal() {
        return this.firstFaceSampleUs !== null;
    }

    /** Newest stable pulse reading, or null while the SDK is still measuring. */
    latestStablePulse() {
        for (let i = this.pulse.length - 1; i >= 0; i--) {
            if (this.pulse[i].stable) return this.pulse[i];
        }
        return null;
    }

    /** Last time (µs) we saw a "blink detected" sample, or null. */
    lastBlinkUs() {
        for (let i = this.blinks.length - 1; i >= 0; i--) {
            if (this.blinks[i].detected) return this.blinks[i].t;
        }
        return null;
    }

    /** Latest HAPPY confidence (0–100), or null. */
    latestSmile() {
        const e = this.expressions[this.expressions.length - 1];
        return e ? e.happy : null;
    }

    /** Is the mouth moving right now (talking detected in the last ~0.5 s)? */
    isTalkingNow(windowMs = 500) {
        const since = this.latestFaceUs - windowMs * 1000;
        return this.talking.some((s) => s.detected && s.t >= since);
    }

    latestValidation() {
        return this.validation[this.validation.length - 1] || null;
    }
}

function nearest(list, t) {
    let best = null;
    let bestDist = Infinity;
    for (const s of list) {
        const d = Math.abs(s.t - t);
        if (d < bestDist) {
            bestDist = d;
            best = s;
        }
    }
    return best ? { sample: best, distUs: bestDist } : null;
}

/**
 * Score one frame captured at `tUs` (epoch µs). Returns an object that also
 * explains the decision, so the UI and the DEV post can show *why*.
 */
function scoreFrame(timeline, tUs, options = {}) {
    const o = { ...timeline.opts, ...options };
    const result = {
        tUs,
        score: 0,
        rejected: false,
        reasons: [],
        blinkGapMs: null,
        smile: null,
        mouthMoving: false,
        faceOk: null,
        covered: false,
    };

    // Coverage: did the SDK report any face sample near this frame?
    const near = (list) => list.some((s) => Math.abs(s.t - tUs) <= o.coverageWindowMs * 1000);
    result.covered = near(timeline.blinks) || near(timeline.expressions) || near(timeline.talking);

    // Blink gap: distance to the nearest "detected" blink sample.
    let gapUs = Infinity;
    for (const b of timeline.blinks) {
        if (!b.detected) continue;
        const d = Math.abs(b.t - tUs);
        if (d < gapUs) gapUs = d;
    }
    result.blinkGapMs = Number.isFinite(gapUs) ? Math.round(gapUs / 1000) : null;
    if (result.blinkGapMs !== null && result.blinkGapMs < o.blinkRejectMs) {
        result.rejected = true;
        result.reasons.push('too close to a blink');
    }

    // Smile: HAPPY confidence from the nearest expression sample.
    const e = nearest(timeline.expressions, tUs);
    if (e && e.distUs <= o.smileWindowMs * 1000) result.smile = e.sample.happy;

    // Mouth: any talking sample within the window.
    result.mouthMoving = timeline.talking.some(
        (s) => s.detected && Math.abs(s.t - tUs) <= o.talkWindowMs * 1000,
    );

    // Face validation: latest status at or before the frame, if recent.
    let v = null;
    for (const s of timeline.validation) {
        if (s.t <= tUs + 100_000) v = s; // allow 100 ms of clock slack
        else break;
    }
    if (v && tUs - v.t <= o.validationMaxAgeMs * 1000) result.faceOk = PHOTO_OK_CODES.has(v.code);
    if (result.faceOk === false) {
        result.rejected = true;
        result.reasons.push('face not clearly in view');
    }

    if (result.rejected) return result;

    const blinkScore = result.blinkGapMs === null
        ? 1 // no blink anywhere in the timeline near this shot
        : clamp01((result.blinkGapMs - o.blinkRejectMs) / (o.blinkCleanMs - o.blinkRejectMs));
    const smileScore = result.smile === null ? 0.3 : clamp01(result.smile / 100);
    let score = 0.5 * blinkScore + 0.5 * smileScore;
    if (result.mouthMoving) {
        score *= 0.5;
        result.reasons.push('mouth moving');
    }
    if (!result.covered) {
        score *= 0.3;
        result.reasons.push('no face reading this close to the frame');
    }
    result.score = Math.round(score * 1000) / 1000;
    return result;
}

/**
 * Pick the best of `frames` ([{ tUs, ... }]). Returns { best, scored } where
 * `best` is null if every frame was rejected.
 */
function pickBestFrame(timeline, frames, options = {}) {
    const scored = frames.map((f) => ({ frame: f, ...scoreFrame(timeline, f.tUs, options) }));
    let best = null;
    for (const s of scored) {
        if (s.rejected) continue;
        if (!best || s.score > best.score) best = s;
    }
    return { best, scored };
}

/** Have face samples arrived for times up to at least `tUs`? */
function coverageReached(timeline, tUs) {
    return timeline.latestFaceUs >= tUs;
}

module.exports = {
    SignalTimeline,
    scoreFrame,
    pickBestFrame,
    coverageReached,
    tsToNumber,
    EXPRESSION_HAPPY,
    VALIDATION_OK,
    PHOTO_OK_CODES,
    DEFAULTS,
};
