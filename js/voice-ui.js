// Voice chat controls, shared by the lobby and the game screen.

import { UI } from './icons.js';
import { esc, toast, openDialog } from './dom.js';
import { MAX_VOICE } from './voice.js';

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** A small mic mark for someone's name, or '' when they aren't in voice. */
export function voiceBadge(v, uid) {
  if (!v || !v.has(uid)) return '';
  const muted = v.isMuted(uid);
  return `<span class="v-badge${muted ? ' muted' : ''}" title="${muted ? 'In voice chat (muted)' : 'In voice chat'}" aria-label="${muted ? 'In voice chat, muted' : 'In voice chat'}">${muted ? UI.micOff : UI.mic}</span>`;
}

function statusText(p) {
  if (p.me) return p.muted ? 'muted' : '';
  if (p.status === 'failed') return 'couldn’t connect';
  if (p.status === 'connecting') return 'connecting…';
  return p.muted ? 'muted' : '';
}

/** Everyone in voice, with talking lights. colorOf(uid) gives a player color when known. */
export function voicePeopleHTML(v, colorOf = () => null) {
  const list = v.list();
  if (!list.length) return '<p class="muted">Nobody is in voice chat yet.</p>';
  return `<ul class="v-people">${list.map(p => {
    const c = colorOf(p.uid);
    const st = statusText(p);
    return `<li class="${p.speaking ? 'speaking' : ''}${p.status === 'failed' ? ' failed' : ''}" data-vuid="${esc(p.uid)}" style="--pc:${c || 'var(--foam-3)'}">
      <span class="v-dot" aria-hidden="true"></span>
      <span class="v-name">${esc(p.name)}${p.me ? ' <small>(you)</small>' : ''}</span>
      <span class="v-state">${p.muted ? UI.micOff : UI.mic}${st ? `<small>${st}</small>` : ''}</span>
    </li>`;
  }).join('')}</ul>`;
}

/** Compact controls in the corner of the game board. */
export function voiceDockHTML(v) {
  if (v.joining) return `<button type="button" class="vbtn" disabled>${UI.headset}<span>Connecting…</span></button>`;
  if (!v.joined) {
    const n = v.count;
    if (v.full) return `<button type="button" class="vbtn" data-voice="list">${UI.headset}<span>Voice full</span></button>`;
    return `<button type="button" class="vbtn" data-voice="join" title="Join voice chat">${UI.headset}<span>Join voice</span>${n ? `<small>${n} in</small>` : ''}</button>`;
  }
  const failed = v.list().some(p => p.status === 'failed');
  return `${v.blocked ? `<button type="button" class="vbtn alert" data-voice="unblock">Tap to hear voice</button>` : ''}
    <button type="button" class="vbtn icon${v.muted ? ' muted' : ''}" data-voice="mute" aria-pressed="${v.muted}" aria-label="${v.muted ? 'Unmute your microphone' : 'Mute your microphone'}" title="${v.muted ? 'Unmute' : 'Mute'}">${v.muted ? UI.micOff : UI.mic}</button>
    <button type="button" class="vbtn" data-voice="list" aria-label="Who's in voice chat (${v.count})" title="Who's in voice chat">${UI.headset}<span>${v.count}</span>${failed ? '<i class="v-warn" aria-label="connection problem">!</i>' : ''}</button>
    <button type="button" class="vbtn icon leave" data-voice="leave" aria-label="Leave voice chat" title="Leave voice chat">${UI.hangup}</button>`;
}

/** Fuller controls for the lobby. */
export function voiceBlockHTML(v, colorOf) {
  const n = v.count;
  if (v.joining) return `<div class="v-row"><button type="button" class="btn" disabled>${UI.headset}Starting your microphone…</button></div>`;
  if (!v.joined) {
    const names = v.list().map(p => esc(p.name));
    const who = n ? `${names.slice(0, 3).join(', ')}${n > 3 ? ` and ${n - 3} more` : ''} ${n === 1 ? 'is' : 'are'} talking.` : 'Talk while you play. Uses your microphone.';
    return `<div class="v-row">
      <button type="button" class="btn" data-voice="join" ${v.full ? 'disabled' : ''}>${UI.headset}${v.full ? `Voice chat is full (${MAX_VOICE})` : 'Join voice chat'}</button>
      <span class="note">${who}</span></div>`;
  }
  return `<div class="v-row">
      ${v.blocked ? '<button type="button" class="btn primary" data-voice="unblock">Tap to hear voice chat</button>' : ''}
      <button type="button" class="btn${v.muted ? ' muted-on' : ''}" data-voice="mute" aria-pressed="${v.muted}">${v.muted ? `${UI.micOff}Unmute` : `${UI.mic}Mute`}</button>
      <button type="button" class="btn ghost" data-voice="leave">${UI.hangup}Leave voice</button>
      <span class="note">${plural(n, 'person', 'people')} in voice</span>
    </div>
    ${voicePeopleHTML(v, colorOf)}${troubleNote(v)}`;
}

function troubleNote(v) {
  if (!v.joined || !v.list().some(p => p.status === 'failed')) return '';
  return '<p class="note v-trouble">“Couldn’t connect” usually means a network between you blocks direct connections, which is common on some mobile data and work or school Wi-Fi. Switching networks often helps, or the site owner can add a TURN relay (see the README).</p>';
}

/** Toggle talking lights without re-rendering. */
export function applyTalking(v, root) {
  if (!v || !root) return;
  root.querySelectorAll('[data-vuid]').forEach(n => n.classList.toggle('speaking', v.isSpeaking(n.dataset.vuid)));
  root.querySelectorAll('[data-uid]').forEach(n => n.classList.toggle('is-speaking', v.has(n.dataset.uid) && v.isSpeaking(n.dataset.uid)));
  root.querySelectorAll('[data-voice="mute"]').forEach(n => n.classList.toggle('speaking', v.joined && v.isSpeaking(v.uid)));
}

export function openVoiceList(v, colorOf) {
  let off = null;
  const dlg = openDialog({
    title: 'Voice chat',
    className: 'voice-sheet',
    onClose: () => off && off(),
  });
  const draw = () => {
    dlg.body.innerHTML = `${voicePeopleHTML(v, colorOf)}${troubleNote(v)}
      <div class="sheet-foot">${v.joined
        ? `<button type="button" class="btn" data-vl="mute">${v.muted ? `${UI.micOff}Unmute` : `${UI.mic}Mute`}</button><button type="button" class="btn ghost" data-vl="leave">${UI.hangup}Leave voice</button>`
        : `<button type="button" class="btn primary" data-vl="join" ${v.full || v.joining ? 'disabled' : ''}>${UI.headset}Join voice chat</button>`}</div>`;
  };
  off = v.on(draw);
  dlg.body.addEventListener('click', async e => {
    const b = e.target.closest('[data-vl]');
    if (!b) return;
    const act = b.dataset.vl;
    if (act === 'leave') dlg.close();
    await voiceAction(v, act, colorOf);
  });
  draw();
}

export async function voiceAction(v, act, colorOf) {
  if (!v) return;
  try {
    if (act === 'join') await v.join();
    else if (act === 'leave') await v.leave();
    else if (act === 'mute') v.setMuted(!v.muted);
    else if (act === 'unblock') v.unblock();
    else if (act === 'list') openVoiceList(v, colorOf);
  } catch (err) {
    toast(err && err.message ? err.message : String(err), 'error');
  }
}
