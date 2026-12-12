import wx from 'wx';
import {createVoiceInput} from '../../lib/voice-input.js';
import {createNativeAsr} from '../../lib/native-asr.js';
import {readConfig, createApi} from '../../lib/api.js';
import {actionsFor, statusFor, canRecord, moveFocus, sentMessage, pickActions} from '../../lib/flow.js';

// Which of the three header steps (说 / 看 / 发) is lit.
const STEP = {idle: 1, recording: 1, working: 2, pick: 2, draft: 2, sending: 3, sent: 3};

const PREVIEW = {
  recording: ['recording', {level: 70, heard: '给我自己发邮件，说明天下午三点开会'}],
  working: ['working', {}],
  pick: ['pick', {heard: '发邮件说明天下午三点开会', actions: pickActions(['我自己', '同事'])}],
  draft: ['draft', {contact: '我自己', initial: '我', toEmail: 'me@example.com', subject: '明天下午三点开会', body: '明天下午三点有个会议，记得带上电脑。'}],
  sent: ['sent', {message: '已发给 我自己'}],
  error: ['error', {message: '连不上 AI 服务，检查眼镜网络', heard: '测试一下这个能不能成功发送邮件'}],
};

function trace(event, data = {}) { console.log('[GlassMail]', JSON.stringify({event, ...data})); }
function clear(id) { if (id !== undefined && id !== null) clearTimeout(id); }

export default {
  data: {
    phase: 'idle', step: 1, status: '就绪', mode: '',
    actions: [], focus: 0, level: 0, scrollTop: 0, heard: '', engine: '',
    contact: '', initial: '', toEmail: '', subject: '', body: '', transcript: '', message: '',
  },

  onLoad(params = {}) {
    this._active = true;
    this._gen = 0;
    this._config = readConfig(wx, params);
    this._api = createApi({fetch, config: this._config});
    this._recorder = createVoiceInput({wx});
    // Prefer the glasses' own speech recognition (no key, no audio upload); the
    // recorder + server transcription is the fallback.
    this._native = this._config && this._config.asr === 'server' ? null : createNativeAsr({lang: 'zh-CN'});
    this.setupInputs();
    this.useInput(this._native ? 'native' : 'server');
    this.go('idle');
    trace('loaded', {configured: !!this._config});
    this.checkServer();
    // Design check only: `preview` shows one screen with sample text (no server calls).
    if (typeof params.preview === 'string' && PREVIEW[params.preview]) { this._gen++; this.go(...PREVIEW[params.preview]); return; }
    if (typeof params.demoText === 'string' && params.demoText.trim()) this.draftText(params.demoText.trim().slice(0, 500));
  },
  onShow() {
    this._active = true;
    // Pick up server changes (e.g. demo mode switched off) when the page comes back.
    if (this._api && this.data.phase === 'idle') this.checkServer();
  },
  onHide() { this.cleanup(); },
  onUnload() { this.cleanup(); this._gen++; },
  cleanup() {
    this._active = false;
    // A send can complete while this page is hidden and shown again later.
    if (this.data.phase !== 'sending') this._gen++;
    this._voice?.abort();
    this._other()?.abort();
    if (this.data.phase === 'recording' || this.data.phase === 'working') this.go('idle');
  },

  go(phase, patch = {}) {
    this.setData({phase, status: statusFor(phase), actions: actionsFor(phase), focus: 0, step: STEP[phase] || 0, ...patch});
  },
  fail(message, heard = '') {
    this.go('error', {message, heard});
    trace('error', {phase: this.data.phase});
  },

  async checkServer() {
    if (!this._config) { this.fail('还没配置服务器，请用安装脚本重新安装'); return; }
    try {
      const h = await this._api.health();
      const mode = h.dry_run ? '演示' : h.demo_drafter ? '演示起草' : '';
      this.setData({mode});
      trace('server.ok', {dryRun: h.dry_run, demo: h.demo_drafter});
    } catch (error) {
      if (this.data.phase === 'idle') this.fail(error.message);
    }
  },

  // ---- voice -----------------------------------------------------------
  useInput(engine) {
    this._engine = engine;
    this._voice = engine === 'native' ? this._native : this._recorder;
    this.setData({engine: engine === 'native' ? '眼镜识别' : '服务器识别'});
  },
  _other() { return this._voice === this._native ? this._recorder : this._native; },
  setupInputs() {
    for (const v of [this._recorder, this._native]) {
      if (!v) continue;
      const mine = () => this._voice === v;
      v.onlevel = (level) => { if (mine() && this._active && this.data.phase === 'recording') this.setData({level: Math.round(level * 100)}); };
      v.onstart = () => { if (!mine()) return; this._voiceStarted = true; if (this._active) this.go('recording', {level: 0, heard: ''}); trace('voice.start', {engine: this._engine}); };
      v.oninterim = (text) => { if (mine() && this._active && this.data.phase === 'recording') this.setData({heard: text.slice(-60)}); };
      v.ontext = (text) => { if (mine()) { this._note = {text}; trace('voice.text', {chars: text.length}); } };
      v.onrecorded = (note) => { if (mine()) { this._note = note; trace('voice.recorded', {seconds: note.duration}); } };
      v.onerror = (event) => {
        if (!mine() || !this._active) return;
        if (event.early && v === this._native) {
          // The glasses' recognizer is not usable here: switch to server transcription.
          trace('voice.fallback', {error: event.error});
          this._fallback = true;
          return;
        }
        this._failed = v === this._native ? (event.message || '没听清，请再说一次') : '录音失败：' + (event.message || '请再试一次');
      };
      v.onend = () => {
        if (!mine() || !this._active) return;
        const note = this._note; this._note = null;
        if (this._fallback) {
          this._fallback = false;
          this.useInput('server');
          if (this.data.phase === 'recording') { this._voiceStarted = false; this._voice.start(); }
          else this.go('idle');
          return;
        }
        const failed = this._failed; this._failed = null;
        if (note && note.text) this.draftText(note.text);
        else if (note && note.pcm_base64) this.draftVoice(note);
        else if (failed) this.fail(failed);
        else if (this.data.phase === 'recording') {
          if (this._voiceStarted && v === this._native && this._stopping) this.fail('没听清，请再说一次');
          else this.go('idle');
        }
      };
    }
  },
  startRecording() {
    if (!canRecord(this.data.phase)) return;
    this.dropDraft();
    this._gen++;
    this._note = null; this._failed = null; this._fallback = false; this._stopping = false;
    this._voiceStarted = false;
    this.go('recording', {level: 0, message: '', heard: ''});
    this._voice.start();
  },
  stopRecording() {
    if (this.data.phase !== 'recording') return;
    // Released before the microphone actually opened: nothing to send.
    if (!this._voiceStarted) { this.abortRecording(); return; }
    this._stopping = true;
    this.setData({status: '整理中'});
    this._voice.stop();
  },
  abortRecording() {
    this._note = null; this._failed = null; this._fallback = false; this._voiceStarted = false;
    this._voice.abort();
    this.go('idle');
  },

  // ---- drafting and sending ---------------------------------------------
  async draftVoice(note) { await this.makeDraft(() => this._api.draftFromVoice(note.pcm_base64)); },
  async draftText(text, contact) { await this.makeDraft(() => this._api.draftFromText(text, contact), text); },
  async makeDraft(call, heard = '') {
    const gen = ++this._gen;
    this.go('working', {message: ''});
    try {
      const d = await call();
      if (gen !== this._gen || !this._active) return;
      this._draftId = d.draft_id;
      this.go('draft', {contact: d.contact, initial: String(d.contact || '?').slice(0, 1), toEmail: d.to_email, subject: d.subject, body: d.body,
        transcript: d.transcript, scrollTop: 0});
      trace('draft.ready');
    } catch (error) {
      if (gen !== this._gen || !this._active) return;
      // Recipient not said / not recognised: let the user pick one instead of starting over.
      if (error.code === 'no_contact' && heard) { await this.showPicker(heard); return; }
      // Show what the glasses heard, so a cut-off sentence or a misheard name is obvious.
      this.fail(error.message, heard.slice(-80));
    }
  },
  async send() {
    if (this.data.phase !== 'draft' || !this._draftId) return;
    const id = this._draftId, gen = ++this._gen;
    const draft = {contact: this.data.contact};
    this.go('sending');
    try {
      const result = await this._api.send(id);
      if (gen !== this._gen) return;
      if (result.sent !== true) {
        this._draftId = null;
        this.fail('发送结果未确认，请先查看发件记录，再决定是否重发');
        return;
      }
      this._draftId = null;
      this.go('sent', {message: sentMessage(result, draft)});
      trace('mail.sent', {dryRun: result.dry_run});
    } catch (error) {
      if (gen !== this._gen) return;
      this._draftId = null;
      const unconfirmed = !error.status || (error.status >= 500 && error.code !== 'send_failed');
      this.fail(unconfirmed ? '发送结果未确认，请先查看发件记录，再决定是否重发' : error.message);
    }
  },
  async showPicker(text) {
    const gen = ++this._gen;
    this._pickText = text;
    try {
      const {contacts} = await this._api.contacts();
      if (gen !== this._gen || !this._active) return;
      if (!Array.isArray(contacts) || !contacts.length) { this.fail('通讯录是空的，先加联系人', text); return; }
      this.go('pick', {actions: pickActions(contacts.map(String)), heard: text.slice(-80), message: ''});
      trace('pick.show', {count: contacts.length});
    } catch (error) {
      if (gen === this._gen && this._active) this.fail(error.message, text.slice(-80));
    }
  },
  changeRecipient() {
    const text = this.data.transcript;
    if (this.data.phase !== 'draft' || !text) return;
    this.dropDraft();
    this.showPicker(text);
  },
  dropDraft() {
    const id = this._draftId; this._draftId = null;
    if (id) this._api.cancel(id).catch(() => {});
  },
  cancelDraft() { this.dropDraft(); this._gen++; this.go('idle', {message: ''}); },

  runAction(id) {
    trace('action', {id});
    if (id === 'send') this.send();
    else if (id === 'talk' || id === 'redo') this.startRecording();
    else if (id === 'cancel') this.cancelDraft();
    else if (id === 'stop') this.stopRecording();
    else if (id === 'abort') this.abortRecording();
    else if (id === 'new') this.go('idle', {message: ''});
    else if (id === 'change') this.changeRecipient();
    else if (id.startsWith('pick:') && this.data.phase === 'pick' && this._pickText) this.draftText(this._pickText, id.slice(5));
  },
  activate() { const a = this.data.actions[this.data.focus]; if (a) this.runAction(a.id); },
  handleAction(event) {
    // A click can arrive twice (once with an unrendered template id); only run buttons on screen.
    const id = event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.action;
    if (this.data.actions.some((a) => a.id === id)) this.runAction(id);
  },

  // ---- touchpad ------------------------------------------------------------
  // Tap: run the highlighted button (说话 / 结束 / 发送 / a contact ...).
  // Swipe: move the highlight, or scroll a long draft. Back: cancel.
  onKeyDown(event) {
    if (event.code === 'Enter') event.preventDefault?.();
  },
  onKeyUp(event) {
    if (event.code === 'Backspace') {
      if (this.data.phase === 'recording') { this.abortRecording(); event.preventDefault?.(); }
      else if (this.data.phase === 'draft' || this.data.phase === 'pick') { this.cancelDraft(); event.preventDefault?.(); }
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
    // Tap to start talking (说话), tap again to finish (focus starts on 结束).
    this.activate();
  },
  onVoiceWakeup(event) { event.preventDefault?.(); this.startRecording(); },
};
