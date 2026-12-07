import wx from 'wx';
import {createVoiceInput} from '../../lib/voice-input.js';
import {readConfig, createApi} from '../../lib/api.js';
import {actionsFor, statusFor, canRecord, moveFocus, sentMessage} from '../../lib/flow.js';

const LONG_PRESS_MS = 600;
function trace(event, data = {}) { console.log('[GlassMail]', JSON.stringify({event, ...data})); }
function clear(id) { if (id !== undefined && id !== null) clearTimeout(id); }

export default {
  data: {
    phase: 'idle', status: '就绪', mode: '', hint: '长按触摸板说：给张三发邮件，说……',
    actions: [], focus: 0, level: 0, scrollTop: 0,
    contact: '', toEmail: '', subject: '', body: '', transcript: '', message: '',
  },

  onLoad(params = {}) {
    this._active = true;
    this._gen = 0;
    this._config = readConfig(wx, params);
    this._api = createApi({fetch, config: this._config});
    this._voice = createVoiceInput({wx});
    this.setupVoice();
    this.go('idle');
    trace('loaded', {configured: !!this._config});
    this.checkServer();
    if (typeof params.demoText === 'string' && params.demoText.trim()) this.draftText(params.demoText.trim().slice(0, 500));
  },
  onShow() { this._active = true; },
  onHide() { this.cleanup(); },
  onUnload() { this.cleanup(); },
  cleanup() {
    this._active = false;
    this._gen++;
    clear(this._pressTimer); this._pressTimer = null; this._pressAt = 0;
    this._voice?.abort();
    if (this.data.phase === 'recording' || this.data.phase === 'working') this.go('idle');
  },

  go(phase, patch = {}) {
    this.setData({phase, status: statusFor(phase), actions: actionsFor(phase), focus: 0, ...patch});
  },
  fail(message) {
    this.go('error', {message});
    trace('error', {phase: this.data.phase});
  },

  async checkServer() {
    if (!this._config) { this.fail('还没配置服务器，请用安装脚本重新安装'); return; }
    try {
      const h = await this._api.health();
      const mode = [h.dry_run ? '演示发送' : '', h.demo_drafter ? '演示起草' : ''].filter(Boolean).join(' · ');
      this.setData({mode});
      trace('server.ok', {dryRun: h.dry_run, demo: h.demo_drafter});
    } catch (error) {
      if (this.data.phase === 'idle') this.fail(error.message);
    }
  },

  // ---- voice -----------------------------------------------------------
  setupVoice() {
    const v = this._voice;
    v.onlevel = (level) => { if (this._active && this.data.phase === 'recording') this.setData({level: Math.round(level * 100)}); };
    v.onstart = () => { this._voiceStarted = true; if (this._active) this.go('recording', {level: 0}); trace('voice.start'); };
    v.onrecorded = (note) => { this._note = note; trace('voice.recorded', {seconds: note.duration}); };
    v.onerror = (event) => { if (this._active) this.fail('录音失败：' + (event.message || '请再试一次')); };
    v.onend = () => {
      if (!this._active) return;
      const note = this._note; this._note = null;
      if (note) this.draftVoice(note);
      else if (this.data.phase === 'recording') this.go('idle');
    };
  },
  startRecording() {
    if (!canRecord(this.data.phase)) return;
    this.dropDraft();
    this._gen++;
    this._note = null;
    this._voiceStarted = false;
    this.go('recording', {level: 0, message: ''});
    this._voice.start();
  },
  stopRecording() {
    if (this.data.phase !== 'recording') return;
    // Released before the microphone actually opened: nothing to send.
    if (!this._voiceStarted) { this.abortRecording(); return; }
    this.setData({status: '整理中'});
    this._voice.stop();
  },
  abortRecording() { this._voice.abort(); this._note = null; this._voiceStarted = false; this.go('idle'); },

  // ---- drafting and sending ---------------------------------------------
  async draftVoice(note) { await this.makeDraft(() => this._api.draftFromVoice(note.pcm_base64)); },
  async draftText(text) { await this.makeDraft(() => this._api.draftFromText(text)); },
  async makeDraft(call) {
    const gen = ++this._gen;
    this.go('working', {message: ''});
    try {
      const d = await call();
      if (gen !== this._gen || !this._active) return;
      this._draftId = d.draft_id;
      this.go('draft', {contact: d.contact, toEmail: d.to_email, subject: d.subject, body: d.body,
        transcript: d.transcript, scrollTop: 0});
      trace('draft.ready');
    } catch (error) {
      if (gen === this._gen && this._active) this.fail(error.message);
    }
  },
  async send() {
    if (this.data.phase !== 'draft' || !this._draftId) return;
    const id = this._draftId, gen = ++this._gen;
    const draft = {contact: this.data.contact};
    this.go('sending');
    try {
      const result = await this._api.send(id);
      this._draftId = null;
      if (gen !== this._gen || !this._active) return;
      this.go('sent', {message: sentMessage(result, draft)});
      trace('mail.sent', {dryRun: result.dry_run});
    } catch (error) {
      this._draftId = null;  // a draft is never retried automatically
      if (gen === this._gen && this._active) this.fail(error.message);
    }
  },
  dropDraft() {
    const id = this._draftId; this._draftId = null;
    if (id) this._api.cancel(id).catch(() => {});
  },
  cancelDraft() { this.dropDraft(); this._gen++; this.go('idle', {message: ''}); },

  runAction(id) {
    trace('action', {id});
    if (id === 'send') this.send();
    else if (id === 'redo') this.startRecording();
    else if (id === 'cancel') this.cancelDraft();
    else if (id === 'stop') this.stopRecording();
    else if (id === 'abort') this.abortRecording();
    else if (id === 'new') this.go('idle', {message: ''});
  },
  activate() { const a = this.data.actions[this.data.focus]; if (a) this.runAction(a.id); },
  handleAction(event) { this.runAction(event.currentTarget.dataset.action); },

  // ---- touchpad ------------------------------------------------------------
  // Long press: start talking, release: stop (hold to talk). Tap: run the
  // highlighted button. Swipe: move highlight, or scroll a long draft.
  onKeyDown(event) {
    if (event.code !== 'Enter' || this._pressAt) return;
    this._pressAt = Date.now(); this._long = false;
    this._pressTimer = setTimeout(() => {
      this._long = true;
      if (canRecord(this.data.phase)) this.startRecording();
    }, LONG_PRESS_MS);
  },
  onKeyUp(event) {
    if (event.code === 'Backspace') {
      if (this.data.phase === 'recording') { this.abortRecording(); event.preventDefault?.(); }
      else if (this.data.phase === 'draft') { this.cancelDraft(); event.preventDefault?.(); }
      return;
    }
    if (event.code === 'ArrowUp' || event.code === 'ArrowDown') {
      event.preventDefault?.();
      const step = event.code === 'ArrowDown' ? 1 : -1;
      if (this.data.actions.length > 1) this.setData({focus: moveFocus(this.data.focus, this.data.actions.length, step)});
      else if (this.data.phase === 'draft' || this.data.phase === 'sent') this.setData({scrollTop: Math.max(0, this.data.scrollTop + step * 80)});
      return;
    }
    if (event.code !== 'Enter') return;
    event.preventDefault?.();
    clear(this._pressTimer); this._pressTimer = null; this._pressAt = 0;
    if (this._long) { this._long = false; if (this.data.phase === 'recording') this.stopRecording(); return; }
    this.activate();
  },
  onVoiceWakeup(event) { event.preventDefault?.(); this.startRecording(); },
};
