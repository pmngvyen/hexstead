// Voice chat: live audio between everyone in a room who joins voice.
//
// rooms/{CODE}/voice/peers/{uid}         { name, sid, muted, at }            who is in voice now
// rooms/{CODE}/voice/signals/{uid}/{id}  { from, fromSid, toSid, data, at }  call-setup messages for {uid}
//
// Every pair of people in voice gets its own direct WebRTC connection (a "mesh"). For each
// pair, the person whose id sorts first starts the call and the other answers, so the two
// never talk over each other while connecting. Audio goes straight between browsers; the
// database only carries the short setup messages, which are deleted once read.
//
// A "session" (sid) is one stretch of being in voice. Rejoining, or reconnecting after a
// dropped connection, starts a new session, and everyone rebuilds their connection to you.

import { iceServers as configuredIceServers } from './voice-config.js';

export const MAX_VOICE = 8;
const SPEAK_LEVEL = 0.02;        // loudness (RMS) above which someone counts as talking
const SPEAK_HOLD = 350;          // ms the talking light stays on after the last loud moment
const CONNECT_TIMEOUT = 20000;   // ms the starter waits for a connection before trying again
const RETRY_DELAYS = [1500, 4000, 10000, 30000];

const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const cleanName = n => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 24) || 'Player';
const plain = d => ({ type: d.type, sdp: d.sdp });

function micError(err) {
  const n = err && err.name;
  if (n === 'NotAllowedError' || n === 'SecurityError') return new Error('Microphone access was blocked. Allow the microphone for this site in your browser’s settings, then try again.');
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return new Error('No microphone was found on this device.');
  if (n === 'NotReadableError' || n === 'AbortError') return new Error('Your microphone is busy in another app. Close that app and try again.');
  return new Error('Couldn’t start your microphone.');
}

export function voiceSupported() {
  return typeof window !== 'undefined' && !!(window.RTCPeerConnection && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}

export class VoiceChat {
  /**
   * D: the firebase-database module, db: the database, base: 'rooms/CODE',
   * uid: our user id, getName(): the name to show others.
   */
  constructor({ D, db, base, uid, getName }) {
    Object.assign(this, { D, db, base, uid, getName });
    this.peers = {};          // uid -> { name, sid, muted } for everyone in voice, from the database
    this.loaded = false;
    this.state = 'off';       // 'off' | 'joining' | 'on'
    this.muted = false;
    this.sid = null;
    this.announced = false;
    this.live = false;        // the database confirmed our current entry
    this.announcedAt = 0;
    this.gen = 0;
    this.stream = null;
    this.links = new Map();   // uid -> Link
    this.pending = [];        // setup messages that arrived before the voice list loaded
    this.listeners = new Set();
    this.watchUnsub = null;
    this.inboxUnsub = null;
    this.joinUnsubs = [];
    this.ctx = null;
    this.meters = new Map();
    this.meterTimer = null;
    this.blocked = false;     // the browser held back playback until the next tap
    this.notice = null;       // a one-off message for the screen to show
    this.audioBox = null;
  }

  // ------------------------------------------------------------ public state

  get joined() { return this.state === 'on'; }
  get joining() { return this.state === 'joining'; }
  get supported() { return voiceSupported(); }
  get count() { return Object.keys(this.peers).length; }
  get full() { return this.state === 'off' && this.count >= MAX_VOICE; }
  has(uid) { return !!this.peers[uid]; }
  isMuted(uid) { return uid === this.uid ? this.muted : !!(this.peers[uid] && this.peers[uid].muted); }
  isSpeaking(uid) {
    const m = this.meters.get(uid === this.uid ? 'self' : uid);
    return !!(m && m.on);
  }
  statusOf(uid) {
    if (uid === this.uid || this.state !== 'on') return null;
    const l = this.links.get(uid);
    return l ? l.status : 'connecting';
  }
  /** Everyone in voice: [{ uid, name, me, muted, speaking, status }], you first. */
  list() {
    return Object.entries(this.peers).map(([uid, p]) => ({
      uid,
      name: cleanName(p.name),
      me: uid === this.uid,
      muted: this.isMuted(uid),
      speaking: this.isSpeaking(uid),
      status: this.statusOf(uid),
    })).sort((a, b) => (b.me - a.me) || a.name.localeCompare(b.name));
  }
  takeNotice() { const n = this.notice; this.notice = null; return n; }

  /** fn(kind): kind is 'change' for joins, leaves and mutes, 'speaking' for talking lights. */
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(kind = 'change') { this.listeners.forEach(fn => { try { fn(kind); } catch (e) { console.error(e); } }); }

  ref(path) { return this.D.ref(this.db, `${this.base}/${path}`); }

  /** Follow who is in voice (works without joining). */
  watch() {
    if (this.watchUnsub) return;
    this.watchUnsub = this.D.onValue(this.ref('voice/peers'), snap => {
      const v = snap.val() || {};
      this.peers = {};
      for (const [k, p] of Object.entries(v)) if (p && typeof p.sid === 'string') this.peers[k] = p;
      this.loaded = true;
      if (this.state === 'on' && this.announced) {
        const mine = this.peers[this.uid];
        if (mine && mine.sid !== this.sid) {
          // this account joined voice from another tab or device: hand voice over to it
          this.notice = 'Voice chat moved to your other tab or device.';
          this.leave({ handover: true });
          return;
        }
        if (!mine && this.live && Date.now() - this.announcedAt > 3000) {
          // a late disconnect cleanup removed our entry while we were still here: put it back
          this.announce();
          return;
        }
      }
      this.reconcile();
      this.flushPending();
      this.emit();
    }, err => console.warn('voice: list unavailable', err));
  }

  // ------------------------------------------------------------ join, leave, mute

  async join() {
    if (this.state !== 'off') return;
    if (!this.supported) throw new Error('This browser can’t do voice chat. Try a recent Chrome, Safari, Firefox or Edge, and make sure the page address starts with https.');
    if (this.full) throw new Error(`Voice chat is full (${MAX_VOICE} people).`);
    this.state = 'joining';
    this.notice = null;
    this.emit();
    this.audioContext(); // created inside the tap, so phones let it play
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch (err) {
      if (this.state === 'joining') { this.state = 'off'; this.emit(); }
      throw micError(err);
    }
    if (this.state !== 'joining') { stream.getTracks().forEach(t => t.stop()); return; } // left while asking
    this.stream = stream;
    for (const t of stream.getAudioTracks()) {
      t.enabled = !this.muted;
      t.addEventListener('ended', () => {
        if (this.stream !== stream) return;
        this.notice = 'Your microphone stopped, so you left voice chat.';
        this.leave();
      });
    }
    this.state = 'on';
    this.meter('self', stream);
    this.watch();
    this.inboxUnsub = this.D.onChildAdded(this.ref(`voice/signals/${this.uid}`), snap => this.onSignal(snap),
      err => console.warn('voice: inbox unavailable', err));
    // (re)announce ourselves every time the database connection comes up
    this.joinUnsubs.push(this.D.onValue(this.D.ref(this.db, '.info/connected'), snap => {
      if (snap.val() === true && this.state === 'on') this.announce();
    }));
    this.emit();
  }

  async announce() {
    const gen = ++this.gen;
    this.announced = false;
    this.live = false;
    this.announcedAt = Date.now();
    this.closeLinks();
    this.sid = rid();
    const me = this.ref(`voice/peers/${this.uid}`);
    const inbox = this.ref(`voice/signals/${this.uid}`);
    try {
      await this.D.onDisconnect(me).remove();
      await this.D.onDisconnect(inbox).remove();
    } catch (err) {
      if (gen === this.gen) this.fail(err);
      return;
    }
    if (gen !== this.gen || this.state !== 'on') return;
    this.D.remove(inbox).catch(() => {});
    const write = this.D.set(me, { name: cleanName(this.getName()), sid: this.sid, muted: this.muted, at: this.D.serverTimestamp() });
    // writes from one browser reach everyone in order, so others see this entry before any call from us
    this.announced = true;
    this.reconcile();
    this.flushPending();
    this.emit();
    write.then(() => { if (gen === this.gen) this.live = true; }, err => { if (gen === this.gen) this.fail(err); });
  }

  setMuted(muted) {
    this.muted = !!muted;
    if (this.stream) this.stream.getAudioTracks().forEach(t => (t.enabled = !this.muted));
    if (this.state === 'on' && this.announced) this.D.update(this.ref(`voice/peers/${this.uid}`), { muted: this.muted }).catch(() => {});
    this.emit();
  }

  /** handover: another tab of ours took over, so leave its entry and inbox alone. */
  async leave({ handover = false } = {}) {
    if (this.state === 'off') return;
    const wasOn = this.state === 'on';
    this.state = 'off';
    this.gen++;
    this.announced = false;
    this.live = false;
    this.sid = null;
    this.joinUnsubs.forEach(u => u());
    this.joinUnsubs = [];
    if (this.inboxUnsub) { this.inboxUnsub(); this.inboxUnsub = null; }
    this.pending = [];
    this.closeLinks();
    this.unmeter('self');
    if (this.stream) { this.stream.getTracks().forEach(t => t.stop()); this.stream = null; }
    this.blocked = false;
    this.emit();
    if (wasOn) {
      const me = this.ref(`voice/peers/${this.uid}`);
      const inbox = this.ref(`voice/signals/${this.uid}`);
      const ops = [this.D.onDisconnect(me).cancel(), this.D.onDisconnect(inbox).cancel()];
      if (!handover) ops.push(this.D.remove(me), this.D.remove(inbox));
      await Promise.all(ops.map(p => Promise.resolve(p).catch(() => {})));
    }
  }

  async destroy() {
    await this.leave();
    if (this.watchUnsub) { this.watchUnsub(); this.watchUnsub = null; }
    for (const id of [...this.meters.keys()]) this.unmeter(id);
    if (this.ctx) { this.ctx.close().catch(() => {}); this.ctx = null; }
    if (this.audioBox) { this.audioBox.remove(); this.audioBox = null; }
    this.listeners.clear();
  }

  /** Call from a tap when the browser blocked playback. */
  unblock() {
    this.blocked = false;
    this.audioContext();
    for (const l of this.links.values()) if (l.audio.srcObject) this.play(l.audio);
    this.emit();
  }

  fail(err) {
    console.warn('voice chat stopped', err);
    this.notice = /permission/i.test(String(err && (err.code || err.message)))
      ? 'The database refused voice chat. Publish the latest database.rules.json in the Firebase console.'
      : 'Voice chat lost its connection. Try joining again.';
    this.leave();
  }

  // ------------------------------------------------------------ connections

  reconcile() {
    if (this.state !== 'on' || !this.announced || !this.loaded) return;
    for (const [uid, l] of this.links) {
      const p = this.peers[uid];
      if (!p || p.sid !== l.sid) { l.close(); this.links.delete(uid); }
    }
    for (const [uid, p] of Object.entries(this.peers)) {
      if (uid === this.uid || this.links.has(uid)) continue;
      this.links.set(uid, new Link(this, uid, p.sid));
    }
  }

  closeLinks() {
    for (const l of this.links.values()) l.close();
    this.links.clear();
  }

  iceServers() {
    return Array.isArray(configuredIceServers) && configuredIceServers.length ? configuredIceServers : [{ urls: 'stun:stun.l.google.com:19302' }];
  }

  signal(to, toSid, payload) {
    if (this.state !== 'on' || !this.sid) return;
    this.D.push(this.ref(`voice/signals/${to}`), {
      from: this.uid, fromSid: this.sid, toSid, data: JSON.stringify(payload), at: this.D.serverTimestamp(),
    }).catch(err => console.warn('voice: message not sent', err));
  }

  onSignal(snap) {
    const m = snap.val();
    const drop = () => this.D.remove(snap.ref).catch(() => {});
    if (!m || this.state !== 'on') return;
    if (m.toSid !== this.sid) { drop(); return; }          // meant for an earlier session of ours
    if (!this.loaded) { this.pending.push(snap); return; }
    const p = this.peers[m.from];
    if (!p || p.sid !== m.fromSid) { drop(); return; }     // from a session of theirs that's over
    let payload;
    try { payload = JSON.parse(m.data); } catch { drop(); return; }
    let link = this.links.get(m.from);
    if (!link || link.sid !== m.fromSid) {
      if (link) link.close();
      link = new Link(this, m.from, m.fromSid);
      this.links.set(m.from, link);
    }
    link.receive(payload);
    drop();
  }

  flushPending() {
    if (!this.loaded || !this.pending.length) return;
    const list = this.pending;
    this.pending = [];
    list.forEach(s => this.onSignal(s));
  }

  // ------------------------------------------------------------ audio out & talking lights

  audioElement() {
    if (!this.audioBox) {
      this.audioBox = document.createElement('div');
      this.audioBox.hidden = true;
      this.audioBox.setAttribute('aria-hidden', 'true');
      document.body.append(this.audioBox);
    }
    const a = document.createElement('audio');
    a.autoplay = true;
    a.setAttribute('playsinline', '');
    this.audioBox.append(a);
    return a;
  }

  play(audio) {
    const p = audio.play();
    if (p && p.catch) p.catch(() => { if (this.state === 'on') { this.blocked = true; this.emit(); } });
  }

  audioContext() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!this.ctx) { try { this.ctx = new AC(); } catch { return null; } }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  meter(id, stream) {
    this.unmeter(id);
    const ctx = this.audioContext();
    if (!ctx) return;
    try {
      const src = ctx.createMediaStreamSource(stream);
      const an = ctx.createAnalyser();
      an.fftSize = 512;
      src.connect(an);
      this.meters.set(id, { src, an, buf: new Float32Array(an.fftSize), on: false, last: 0 });
    } catch { return; }
    if (!this.meterTimer) this.meterTimer = setInterval(() => this.measure(), 100);
  }

  unmeter(id) {
    const m = this.meters.get(id);
    if (m) {
      try { m.src.disconnect(); } catch { /* already gone */ }
      this.meters.delete(id);
      if (m.on) this.emit('speaking');
    }
    if (!this.meters.size && this.meterTimer) { clearInterval(this.meterTimer); this.meterTimer = null; }
  }

  measure() {
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    const now = Date.now();
    let changed = false;
    for (const [id, m] of this.meters) {
      m.an.getFloatTimeDomainData(m.buf);
      let sum = 0;
      for (let i = 0; i < m.buf.length; i++) sum += m.buf[i] * m.buf[i];
      const rms = Math.sqrt(sum / m.buf.length);
      const muted = id === 'self' ? this.muted : this.isMuted(id);
      if (rms > SPEAK_LEVEL && !muted) {
        m.last = now;
        if (!m.on) { m.on = true; changed = true; }
      } else if (m.on && (muted || now - m.last > SPEAK_HOLD)) {
        m.on = false;
        changed = true;
      }
    }
    if (changed) this.emit('speaking');
  }
}

/** The connection to one other person in voice. */
class Link {
  constructor(vc, uid, sid) {
    this.vc = vc;
    this.uid = uid;
    this.sid = sid;
    this.starter = vc.uid < uid;  // the id that sorts first starts the call
    this.pc = null;
    this.cid = null;              // id of the current connection attempt
    this.pendingIce = [];
    this.status = 'connecting';
    this.attempt = 0;
    this.timer = null;
    this.queue = Promise.resolve();
    this.closed = false;
    this.audio = vc.audioElement();
    if (this.starter) this.call();
  }

  setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this.vc.emit();
  }

  newPc(cid) {
    this.dropPc();
    this.cid = cid;
    this.pendingIce = [];
    const pc = new RTCPeerConnection({ iceServers: this.vc.iceServers() });
    this.pc = pc;
    pc.onicecandidate = e => {
      if (e.candidate && this.pc === pc) this.send({ candidate: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate });
    };
    pc.ontrack = e => {
      if (this.pc !== pc) return;
      const stream = (e.streams && e.streams[0]) || new MediaStream([e.track]);
      this.audio.srcObject = stream;
      this.vc.play(this.audio);
      this.vc.meter(this.uid, stream);
    };
    pc.onconnectionstatechange = () => this.onState(pc);
    pc.oniceconnectionstatechange = () => this.onState(pc);
    return pc;
  }

  onState(pc) {
    if (this.pc !== pc || this.closed) return;
    const s = pc.connectionState || pc.iceConnectionState;
    if (s === 'connected' || s === 'completed') {
      clearTimeout(this.timer);
      this.attempt = 0;
      this.setStatus('connected');
    } else if (s === 'failed') {
      if (this.starter) this.retry();
      else this.setStatus('failed');
    } else if (s === 'disconnected') {
      // usually recovers by itself; if not, the starter's timer tries a fresh connection
      if (this.status === 'connected') this.setStatus('connecting');
      if (this.starter) this.armTimer();
    }
  }

  armTimer() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { if (!this.closed && this.status !== 'connected') this.retry(); }, CONNECT_TIMEOUT);
  }

  retry() {
    if (this.closed) return;
    clearTimeout(this.timer);
    const delay = RETRY_DELAYS[Math.min(this.attempt, RETRY_DELAYS.length - 1)];
    this.attempt += 1;
    if (this.attempt >= 2) this.setStatus('failed');
    this.timer = setTimeout(() => this.call(), delay);
  }

  /** Starter: begin a fresh connection attempt. */
  async call() {
    if (this.closed || !this.vc.stream) return;
    clearTimeout(this.timer);
    const pc = this.newPc(rid());
    const stream = this.vc.stream;
    stream.getAudioTracks().forEach(t => pc.addTrack(t, stream));
    this.armTimer();
    try {
      const offer = await pc.createOffer();
      if (this.pc !== pc) return;
      await pc.setLocalDescription(offer);
      if (this.pc !== pc) return;
      this.send({ description: plain(pc.localDescription) });
    } catch (err) {
      console.warn('voice: could not start a call', err);
      if (this.pc === pc) this.retry();
    }
  }

  send(payload) {
    this.vc.signal(this.uid, this.sid, { cid: this.cid, ...payload });
  }

  receive(msg) {
    // handle one message at a time, in order
    this.queue = this.queue.then(() => this.handle(msg)).catch(err => console.warn('voice: setup message failed', err));
  }

  async handle({ cid, description, candidate }) {
    if (this.closed || !cid) return;
    if (description && description.type === 'offer') {
      if (this.starter) return; // only the other side makes offers
      if (this.cid === cid && this.pc && this.pc.remoteDescription) return; // already answered
      const pc = this.newPc(cid); // a new offer replaces any earlier attempt
      await pc.setRemoteDescription(description);
      const stream = this.vc.stream;
      if (stream) stream.getAudioTracks().forEach(t => pc.addTrack(t, stream)); // reuses the offered audio slot
      const answer = await pc.createAnswer();
      if (this.pc !== pc) return;
      await pc.setLocalDescription(answer);
      if (this.pc !== pc) return;
      this.send({ description: plain(pc.localDescription) });
      await this.flushIce();
      return;
    }
    if (cid !== this.cid || !this.pc) return; // from an attempt that's over
    if (description && description.type === 'answer') {
      if (!this.starter || this.pc.signalingState !== 'have-local-offer') return;
      await this.pc.setRemoteDescription(description);
      await this.flushIce();
      return;
    }
    if (candidate) {
      if (!this.pc.remoteDescription) { this.pendingIce.push(candidate); return; }
      try { await this.pc.addIceCandidate(candidate); } catch (err) { console.warn('voice: skipped a route', err); }
    }
  }

  async flushIce() {
    const list = this.pendingIce;
    this.pendingIce = [];
    for (const c of list) {
      try { await this.pc.addIceCandidate(c); } catch { /* stale route */ }
    }
  }

  dropPc() {
    if (this.pc) {
      this.pc.onicecandidate = this.pc.ontrack = this.pc.onconnectionstatechange = this.pc.oniceconnectionstatechange = null;
      try { this.pc.close(); } catch { /* already closed */ }
    }
    this.pc = null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.dropPc();
    this.vc.unmeter(this.uid);
    this.audio.srcObject = null;
    this.audio.remove();
  }
}
