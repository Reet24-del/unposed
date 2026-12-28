'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SignalTimeline, scoreFrame, pickBestFrame, coverageReached } = require('../src/signals');

const T0 = 1_766_840_000_000_000; // some epoch µs
const ms = (n) => T0 + n * 1000;

function faceSamples(fromMs, toMs, stepMs, blinkAtMs = [], talkAtMs = [], happy = 80) {
    const blinking = [];
    const talking = [];
    const expression = [];
    for (let t = fromMs; t <= toMs; t += stepMs) {
        blinking.push({ timestamp: ms(t), detected: blinkAtMs.some((b) => Math.abs(b - t) < stepMs / 2) });
        talking.push({ timestamp: ms(t), detected: talkAtMs.some((b) => Math.abs(b - t) < stepMs / 2) });
        expression.push({ timestamp: ms(t), stable: true, scores: [{ type: 5, confidence: happy }, { type: 6, confidence: 100 - happy }] });
    }
    return { face: { blinking, talking, expression } };
}

test('a frame right on a blink is rejected', () => {
    const tl = new SignalTimeline();
    tl.ingest(faceSamples(0, 2000, 33, [1000]));
    const r = scoreFrame(tl, ms(1000));
    assert.equal(r.rejected, true);
    assert.ok(r.blinkGapMs < 50);
});

test('the frame furthest from a blink wins', () => {
    const tl = new SignalTimeline();
    tl.ingest(faceSamples(0, 3000, 33, [500, 2500]));
    const frames = [400, 800, 1500, 2300].map((t) => ({ tUs: ms(t) }));
    const { best } = pickBestFrame(tl, frames);
    assert.equal(best.frame.tUs, ms(1500));
});

test('talking halves the score', () => {
    const quiet = new SignalTimeline();
    quiet.ingest(faceSamples(0, 2000, 33, [], []));
    const loud = new SignalTimeline();
    loud.ingest(faceSamples(0, 2000, 33, [], [1000]));
    const a = scoreFrame(quiet, ms(1000));
    const b = scoreFrame(loud, ms(1000));
    assert.equal(b.mouthMoving, true);
    assert.ok(Math.abs(b.score - a.score / 2) < 0.01);
});

test('a bigger smile scores higher', () => {
    const small = new SignalTimeline();
    small.ingest(faceSamples(0, 2000, 33, [], [], 20));
    const big = new SignalTimeline();
    big.ingest(faceSamples(0, 2000, 33, [], [], 90));
    assert.ok(scoreFrame(big, ms(1000)).score > scoreFrame(small, ms(1000)).score);
});

test('validation not ok rejects the frame', () => {
    const tl = new SignalTimeline();
    tl.ingest(faceSamples(0, 2000, 33));
    tl.recordValidation(1, ms(900)); // kNoFaceFound
    const r = scoreFrame(tl, ms(1000));
    assert.equal(r.faceOk, false);
    assert.equal(r.rejected, true);
});

test('frames with no nearby face reading are heavily discounted', () => {
    const tl = new SignalTimeline();
    tl.ingest(faceSamples(0, 1000, 33));
    const covered = scoreFrame(tl, ms(800));
    const uncovered = scoreFrame(tl, ms(3000));
    assert.equal(uncovered.covered, false);
    assert.ok(uncovered.score < covered.score);
});

test('pulse is only reported once stable', () => {
    const tl = new SignalTimeline();
    tl.ingest({ cardio: { pulseRate: [{ timestamp: ms(0), value: 70, confidence: 10, stable: false }] } });
    assert.equal(tl.latestStablePulse(), null);
    tl.ingest({ cardio: { pulseRate: [{ timestamp: ms(1000), value: 72, confidence: 55, stable: true }] } });
    assert.equal(tl.latestStablePulse().value, 72);
});

test('coverageReached waits for face samples past the window', () => {
    const tl = new SignalTimeline();
    tl.ingest(faceSamples(0, 1000, 100));
    assert.equal(coverageReached(tl, ms(1500)), false);
    tl.ingest(faceSamples(1100, 1600, 100));
    assert.equal(coverageReached(tl, ms(1500)), true);
});

test('protobufjs Long timestamps are handled', () => {
    const tl = new SignalTimeline();
    const long = { toNumber: () => ms(500) };
    tl.ingest({ face: { blinking: [{ timestamp: long, detected: true }] } });
    assert.equal(tl.lastBlinkUs(), ms(500));
});
