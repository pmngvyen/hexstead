// Motion effects for cards changing hands: resource chips flying between the board, the
// players and your hand, plus small "+N" labels. Drawn in a fixed layer above the page.

import { RES_GLYPH } from './icons.js';
import { RES_COLOR } from './board-view.js';

let layer = null;
const running = new Set();

function getLayer() {
  if (!layer || !layer.isConnected) {
    layer = document.createElement('div');
    layer.className = 'fx-layer';
    layer.setAttribute('aria-hidden', 'true');
    document.body.append(layer);
  }
  return layer;
}

const easeInOut = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const easeOut = t => 1 - Math.pow(1 - t, 3);
const chipScale = t => (t < 0.2 ? 0.6 + 0.4 * easeOut(t / 0.2) : t < 0.7 ? 1 : 1 - 0.18 * ((t - 0.7) / 0.3));

/**
 * Fly a resource chip from a screen point to a target along a gentle curve. `to` can be a function
 * returning the target's current point: the chip follows it if the page shifts mid-flight.
 * onLand runs once, when it arrives (or right away if the effect is cut short).
 */
export function flyChip(res, from, to, { delay = 0, duration = 850, size = 28, onLand } = {}) {
  const getTo = typeof to === 'function' ? to : () => to;
  const el = document.createElement('div');
  el.className = 'fx-chip';
  el.dataset.res = res;
  el.style.setProperty('--c', RES_COLOR[res]);
  el.style.width = el.style.height = `${size}px`;
  el.style.opacity = '0';
  el.innerHTML = RES_GLYPH[res];
  getLayer().append(el);

  const [x0, y0] = from;
  let [tx, ty] = getTo() || from;
  const dist = Math.hypot(tx - x0, ty - y0) || 1;
  let nx = (y0 - ty) / dist, ny = (tx - x0) / dist; // perpendicular to the path...
  if (ny > 0) { nx = -nx; ny = -ny; } // ...on the upper side
  const bow = Math.min(80, dist * 0.15);
  const cx = (x0 + tx) / 2 + nx * bow;
  const cy = (y0 + ty) / 2 + ny * bow;
  let start = null, raf = 0, done = false;
  const handle = { cancel: () => land() };
  const land = () => {
    if (done) return;
    done = true;
    cancelAnimationFrame(raf);
    running.delete(handle);
    el.remove();
    if (onLand) onLand();
  };
  const frame = now => {
    if (done) return;
    if (start === null) start = now + delay;
    const t = (now - start) / duration;
    if (t >= 1) { land(); return; }
    if (t >= 0) {
      const live = getTo();
      if (live) [tx, ty] = live;
      const e = easeInOut(t), u = 1 - e;
      const x = u * u * x0 + 2 * u * e * cx + e * e * tx;
      const y = u * u * y0 + 2 * u * e * cy + e * e * ty;
      el.style.opacity = t < 0.12 ? (t / 0.12).toFixed(2) : '1';
      el.style.transform = `translate(${(x - size / 2).toFixed(1)}px, ${(y - size / 2).toFixed(1)}px) scale(${chipScale(t).toFixed(3)})`;
    }
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  running.add(handle);
  setTimeout(land, delay + duration + 1500); // hidden tabs don't animate: land anyway
  return handle;
}

/** A small "+N" that pops up at a screen point and drifts away. */
export function floatLabel(text, [x, y], { delay = 0, cls = '', still = false } = {}) {
  const el = document.createElement('div');
  el.className = `fx-float ${cls}`;
  el.textContent = text;
  getLayer().append(el);
  const at = dy => `translate(${x.toFixed(1)}px, ${(y + dy).toFixed(1)}px) translate(-50%, -50%)`;
  const frames = still
    ? [{ transform: at(0), opacity: 0 }, { transform: at(0), opacity: 1, offset: 0.15 }, { transform: at(0), opacity: 1, offset: 0.75 }, { transform: at(0), opacity: 0 }]
    : [
      { transform: `${at(0)} scale(.9)`, opacity: 0 },
      { transform: `${at(-8)} scale(1)`, opacity: 1, offset: 0.2 },
      { transform: `${at(-12)} scale(1)`, opacity: 1, offset: 0.7 },
      { transform: `${at(-18)} scale(1)`, opacity: 0 },
    ];
  const anim = el.animate(frames, { duration: still ? 1600 : 1400, delay, easing: 'ease-out', fill: 'both' });
  running.add(anim);
  const end = () => { running.delete(anim); el.remove(); };
  anim.onfinish = end;
  anim.oncancel = end;
  setTimeout(end, delay + 3500);
}

/** A quick bounce on an element, e.g. the card that just received something. */
export function pop(node, strength = 1.07) {
  if (!node || !node.animate) return;
  node.animate(
    [{ transform: 'scale(1)', filter: 'brightness(1)' }, { transform: `scale(${strength})`, filter: 'brightness(1.12)', offset: 0.35 }, { transform: 'scale(1)', filter: 'brightness(1)' }],
    { duration: 380, easing: 'ease-out' },
  );
}

/** Stop everything in flight (chips land immediately). */
export function cancelEffects() {
  for (const a of [...running]) { try { a.cancel(); } catch { /* already gone */ } }
  running.clear();
  if (layer) layer.textContent = '';
}
