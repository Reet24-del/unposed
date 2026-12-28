// src/polaroid.js — turns the chosen frame into a polaroid-style picture.
// The caption carries the pulse only when the SDK marked it stable.

'use strict';

const W = 1080;
const PAD = 48;
const PHOTO_W = W - PAD * 2; // 984
const PHOTO_H = Math.round(PHOTO_W * 3 / 4); // 4:3 window, 738
const BOTTOM = 250;
const H = PAD + PHOTO_H + BOTTOM;

const HAND_FONT = '"Segoe Print", "Bradley Hand", "Noteworthy", "Comic Neue", "Patrick Hand", cursive';
const SMALL_FONT = '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif';

function formatDate(d) {
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * @param {CanvasImageSource} source  ImageBitmap / video / canvas of the frame
 * @param {object} info  { pulseBpm|null, blinkGapMs|null, smile|null, mode: 'unposed'|'timer', mirror: bool, date: Date }
 * @returns {HTMLCanvasElement}
 */
function renderPolaroid(source, info) {
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');

    // Paper
    ctx.fillStyle = '#fbf8f1';
    ctx.fillRect(0, 0, W, H);

    // Centre-crop the 16:9 frame into the 4:3 window.
    const sw = source.videoWidth || source.width;
    const sh = source.videoHeight || source.height;
    const targetRatio = PHOTO_W / PHOTO_H;
    let cw = sw;
    let ch = Math.round(sw / targetRatio);
    if (ch > sh) {
        ch = sh;
        cw = Math.round(sh * targetRatio);
    }
    const cx = Math.round((sw - cw) / 2);
    const cy = Math.round((sh - ch) / 2);

    ctx.save();
    if (info.mirror) {
        // Match the mirrored preview people saw on screen.
        ctx.translate(PAD + PHOTO_W, PAD);
        ctx.scale(-1, 1);
        ctx.drawImage(source, cx, cy, cw, ch, 0, 0, PHOTO_W, PHOTO_H);
    } else {
        ctx.drawImage(source, cx, cy, cw, ch, PAD, PAD, PHOTO_W, PHOTO_H);
    }
    ctx.restore();

    // A faint inner edge so the photo reads as printed.
    ctx.strokeStyle = 'rgba(0,0,0,0.12)';
    ctx.lineWidth = 2;
    ctx.strokeRect(PAD, PAD, PHOTO_W, PHOTO_H);

    // Caption
    const baseY = PAD + PHOTO_H;
    ctx.fillStyle = '#2b2622';
    ctx.textBaseline = 'middle';
    ctx.font = `64px ${HAND_FONT}`;
    const heart = info.pulseBpm ? `\u2665 ${Math.round(info.pulseBpm)} bpm` : '\u2665 still settling';
    ctx.fillText(heart, PAD + 8, baseY + 95);

    ctx.font = `34px ${HAND_FONT}`;
    ctx.textAlign = 'right';
    ctx.fillText(formatDate(info.date || new Date()), W - PAD - 8, baseY + 100);

    ctx.textAlign = 'left';
    ctx.font = `24px ${SMALL_FONT}`;
    ctx.fillStyle = '#8a8178';
    const bits = [];
    if (info.mode === 'unposed') {
        bits.push('Unposed');
        if (info.blinkGapMs != null) bits.push(`${(info.blinkGapMs / 1000).toFixed(2)} s from a blink`);
        else bits.push('no blink nearby');
        if (info.smile != null) bits.push(`smile ${Math.round(info.smile)}%`);
    } else {
        bits.push('Timer shot');
    }
    bits.push('for fun, not a health reading');
    ctx.fillText(bits.join('  \u00b7  '), PAD + 8, baseY + 185);

    return canvas;
}

function canvasToJpegBytes(canvas, quality = 0.92) {
    return new Promise((resolve, reject) => {
        canvas.toBlob(async (blob) => {
            if (!blob) return reject(new Error('Could not encode the photo'));
            resolve(new Uint8Array(await blob.arrayBuffer()));
        }, 'image/jpeg', quality);
    });
}

module.exports = { renderPolaroid, canvasToJpegBytes };
