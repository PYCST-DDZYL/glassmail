import wx from 'wx';
import {createVoiceInput} from '../../lib/voice-input.js';
import {createNativeAsr} from '../../lib/native-asr.js';
import {readConfig, createApi} from '../../lib/api.js';
import {actionsFor, statusFor, canRecord, moveFocus, sentMessage, pickActions, COUNTDOWN_SECONDS} from '../../lib/flow.js';
import {parseContactCommand} from '../../lib/contacts.js';
import {encodeQr} from '../../lib/qr.js';

// Said while editing: go back one version, no AI needed.
const VALID_MAIL = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const UNDO = /^(撤销|撤回|改回去|改回来|还原|恢复原样|回到上一步|上一步|上一个版本)/;
const QR_PX = 164;      // canvas size on the 联系人 screen
const POLL_MS = 2000;   // how often the 联系人 screen checks for contacts added from the phone

const PREVIEW = {
  recording: ['recording', {level: 70, heard: '给我自己发邮件，说明天下午三点开会'}],
  working: ['working', {}],
  pick: ['pick', {heard: '发邮件说明天下午三点开会', actions: pickActions(['我自己', '同事'])}],
  draft: ['draft', {contact: '我自己', initial: '我', toEmail: 'me@example.com', subject: '明天下午三点开会', body: '明天下午三点有个会议，记得带上电脑。'}],
  sent: ['sent', {message: '已发给 我自己'}],
  editing: ['editing', {contact: '我自己', initial: '我', toEmail: 'me@example.com', subject: '明天下午三点开会', body: '明天下午三点有个会议，记得带上电脑。', heard: '在会议后面加一句地点在三楼'}],
  countdown: ['countdown', {count: 5, contact: '我自己', initial: '我', toEmail: 'me@example.com', subject: '明天下午三点开会'}],
  people: ['people', {phoneUrl: 'http://192.168.1.23:8788/m', pin: '123456', people: [{name: '我自己', email: 'me@example.com', initial: '我'}, {name: '张三', email: '12345678@qq.com', initial: '张'}], total: 2, last: {action: 'add', name: '张三', email: '12345678@qq.com'}}],
  contact: ['contact', {newAction: 'add', initial: 'L', newName: 'Lucas', newEmail: 'lucas.demo@example.com', newLocal: 'l u c a s . d e m o', newDomain: '@example.com'}],
  contactEdit: ['contactEdit', {newAction: 'add', initial: 'L', newName: 'Lucas', newEmail: 'lucas.demo@example.com', newLocal: 'l u c a s . d e m o', newDomain: '@example.com', heard: '把第三个字母改成 k'}],
  done: ['done', {message: '已保存 张三'}],
  error: ['error', {message: '连不上 AI 服务，检查眼镜网络', heard: '测试一下这个能不能成功发送邮件'}],
};

function trace(event, data = {}) { console.log('[GlassMail]', JSON.stringify({event, ...data})); }
function clear(id) { if (id !== undefined && id !== null) clearTimeout(id); }

export default {
  data: {
    phase: 'idle', status: '就绪', mode: '',
    actions: [], focus: 0, level: 0, scrollTop: 0, heard: '', engine: '',
    count: 0, pickHint: '', notice: '', phoneUrl: '', pin: '', people: [], total: 0, last: null, peopleNote: '',
    newAction: '', newName: '', newEmail: '', saving: false,
    contact: '', initial: '', toEmail: '', subject: '', body: '', transcript: '', message: '',
  },

  onLoad(params = {}) {
    this._active = true;
    this._gen = 0;
    this._history = [];   // earlier versions of the draft, for 撤销
    this._contactHistory = []; this._contactValid = true;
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
    if (typeof params.preview === 'string' && PREVIEW[params.preview]) {
      this._gen++; this.go(...PREVIEW[params.preview]);
      if (params.preview === 'people') setTimeout(() => this.drawQr('http://192.168.1.23:8788/m?pin=123456'), 100);
      return;
    }
    // Testing without speaking: demoText is "what was said", demoEdit one spoken change applied to the draft.
    if (typeof params.demoEdit === 'string' && params.demoEdit.trim()) this._demoEdit = params.demoEdit.trim().slice(0, 300);
    if (typeof params.demoText === 'string' && params.demoText.trim()) this.handleText(params.demoText.trim().slice(0, 500));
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
    clear(this._tick); clear(this._poll);
    // Never let a send go out while the page is not on screen.
    if (this.data.phase === 'countdown') this.go('draft');
    this._voice?.abort();
    this._other()?.abort();
    if (this.data.phase === 'recording' || this.data.phase === 'working') this.go('idle');
    if (this.data.phase === 'editing' || this.data.phase === 'revising') this.go('draft');
    if (this.data.phase === 'contactEdit' || this.data.phase === 'contactWorking') this.backToContact();
  },
  listening() { return this.data.phase === 'recording' || this.data.phase === 'editing' || this.data.phase === 'contactEdit'; },
  // Where a spoken change returns to: the email, or the contact being added.
  editHome(patch = {}) {
    if (this._editing === 'contact') this.backToContact(patch);
    else this.go('draft', patch);
  },

  go(phase, patch = {}) {
    this.setData({phase, status: statusFor(phase), actions: actionsFor(phase), focus: 0, notice: '', workHint: '', ...patch});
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
      // The local edition (on the glasses) cannot transcribe recordings: never fall back to it.
      this._serverAsr = h.server_asr !== false;
      if (!this._serverAsr && this._native && this._engine !== 'native') this.useInput('native');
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
      v.onstart = () => { if (!mine()) return; this._voiceStarted = true; if (this._active) this.go(this._editing === 'contact' ? 'contactEdit' : this._editing ? 'editing' : 'recording', {level: 0, heard: ''}); trace('voice.start', {engine: this._engine}); };
      v.oninterim = (text) => { if (mine() && this._active && this.listening()) this.setData({heard: text.slice(-60)}); };
      v.ontext = (text) => { if (mine()) { this._note = {text}; trace('voice.text', {chars: text.length}); } };
      v.onrecorded = (note) => { if (mine()) { this._note = note; trace('voice.recorded', {seconds: note.duration}); } };
      v.onerror = (event) => {
        if (!mine() || !this._active) return;
        if (event.early && v === this._native) {
          if (this._serverAsr === false) {
            // Nothing to fall back to. A recognizer that was slow or busy (another app had the
            // microphone) usually works on a second try, so retry once by itself.
            if (!this._retried) { this._retried = true; this._retry = true; trace('voice.retry', {error: event.error}); return; }
            this._failed = '眼镜的语音识别没启动，请再说一次';
            return;
          }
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
        if (this._retry) {
          this._retry = false;
          if (this.listening()) { this._voiceStarted = false; setTimeout(() => { if (this._active && this.listening() && this._voice === v) v.start(); }, 400); }
          else if (this._editing) this.editHome(); else this.go('idle');
          return;
        }
        if (this._fallback) {
          this._fallback = false;
          this.useInput('server');
          if (this.listening()) { this._voiceStarted = false; this._voice.start(); }
          else if (this._editing) this.editHome(); else this.go('idle');
          return;
        }
        const failed = this._failed; this._failed = null;
        if (this._editing) {
          // Editing never leaves the email: problems show as a short note under it.
          if (note && note.text) { if (this._editing === 'contact') this.reviseContact(note.text); else this.reviseText(note.text); }
          else if (this.data.phase === 'editing' || this.data.phase === 'contactEdit') this.editHome({notice: failed || '没听清，请再说一次'});
          return;
        }
        if (note && note.text) this.handleText(note.text);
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
    this._editing = false;
    this._gen++;
    this._note = null; this._failed = null; this._fallback = false; this._retry = false; this._retried = false; this._stopping = false;
    this._voiceStarted = false;
    this.go('recording', {level: 0, message: '', heard: ''});
    this._voice.start();
  },
  // 修改: listen for one spoken change while the whole email stays on screen.
  startEdit(kind = 'draft') {
    if (kind === 'draft' && (this.data.phase !== 'draft' || !this._draftId)) return;
    if (kind === 'contact' && (this.data.phase !== 'contact' || this.data.newAction !== 'add')) return;
    this._editing = kind;
    this._gen++;
    this._note = null; this._failed = null; this._fallback = false; this._retry = false; this._retried = false; this._stopping = false;
    this._voiceStarted = false;
    this.go(kind === 'contact' ? 'contactEdit' : 'editing', {heard: ''});
    this._voice.start();
  },
  stopRecording() {
    if (!this.listening()) return;
    // Released before the microphone actually opened: nothing to send.
    if (!this._voiceStarted) { this.abortRecording(); return; }
    this._stopping = true;
    this.setData({status: '整理中'});
    this._voice.stop();
  },
  abortRecording() {
    this._note = null; this._failed = null; this._fallback = false; this._retry = false; this._retried = false; this._voiceStarted = false;
    this._voice.abort();
    if (this._editing) this.editHome(); else this.go('idle');
  },
  async reviseText(text) {
    if (UNDO.test(text.replace(/[\s，。,.!！]/g, ''))) { this.undoEdit(); return; }
    const gen = ++this._gen, id = this._draftId;
    this.go('revising', {heard: text.slice(-60)});
    try {
      const d = await this._api.revise(id, text);
      if (gen !== this._gen) return;
      this._history.push({id, subject: this.data.subject, body: this.data.body});
      this._draftId = d.draft_id;
      this.go('draft', {subject: d.subject, body: d.body});
      trace('draft.revised');
    } catch (error) {
      if (gen !== this._gen) return;
      if (error.code === 'draft_not_found') { this._draftId = null; this.fail(error.message); return; }
      this.go('draft', {notice: error.message});
    }
  },
  undoEdit() {
    const last = this._history.pop();
    if (!last) { this.go('draft', {notice: '已经是最早的版本'}); return; }
    this._draftId = last.id;
    this.go('draft', {subject: last.subject, body: last.body});
    trace('draft.undo');
  },

  // ---- what was said: an address-book command or an email --------------------
  async handleText(text) {
    const cmd = parseContactCommand(text);
    if (!cmd) { await this.draftText(text); return; }
    trace('contact.command', {action: cmd.action, ok: !cmd.problem});
    if (cmd.action === 'add') { this._contactHistory = []; await this.understandContact(text, null); return; }
    if (cmd.problem) { this.fail(cmd.problem, text.slice(-80)); return; }
    const gen = ++this._gen;
    try {
      const {entries} = await this._api.contacts();
      if (gen !== this._gen || !this._active) return;
      const found = (entries || []).find((e) => e.name === cmd.name);
      if (!found) { this.fail('通讯录里没有「' + cmd.name + '」', text.slice(-80)); return; }
      this.showContact('remove', found.name, found.email, text);
    } catch (error) {
      if (gen === this._gen && this._active) this.fail(error.message, text.slice(-80));
    }
  },
  // Spoken contacts: the AI reads names, spelled letters ("字母 L") and any mail provider, and
  // applies spoken fixes ("第三个字母改成 f"). Nothing is saved until 保存 on the confirm screen.
  async understandContact(text, current) {
    const gen = ++this._gen;
    if (current) this.go('contactWorking', {heard: text.slice(-60)});
    else this.go('working', {status: '正在整理联系人', workHint: 'AI 正在听写名字和邮箱'});
    try {
      const r = await this._api.understandContact(text, current);
      if (gen !== this._gen || !this._active) return;
      if (current && (r.name !== current.name || r.email !== current.email)) this._contactHistory.push(current);
      if (!r.name && !r.email) {
        if (current) this.backToContact({notice: r.problem || '没听懂，请换个说法'});
        else this.fail(r.problem || '没听清名字和邮箱，请再说一次', text.slice(-80));
        return;
      }
      this.showContact('add', r.name, r.email, {valid: !!r.valid, notice: r.problem || ''});
      trace('contact.understood', {valid: !!r.valid, edit: !!current});
    } catch (error) {
      if (gen !== this._gen || !this._active) return;
      if (current) { this.backToContact({notice: error.message}); return; }
      // AI unreachable: the on-glasses rules still handle "QQ 号 …" and spoken full addresses.
      const cmd = parseContactCommand(text);
      if (cmd && cmd.email) { this.showContact('add', cmd.name, cmd.email, {valid: true}); return; }
      this.fail(error.message, text.slice(-80));
    }
  },
  reviseContact(text) {
    const current = {name: this.data.newName, email: this.data.newEmail};
    if (UNDO.test(text.replace(/[\s，。,.!！]/g, ''))) {
      const last = this._contactHistory.pop();
      if (!last) { this.backToContact({notice: '已经是最早的版本'}); return; }
      this.showContact('add', last.name, last.email, {valid: VALID_MAIL.test(last.email)});
      return;
    }
    this.understandContact(text, current);
  },
  showContact(action, name, email, {valid = true, notice = ''} = {}) {
    const at = email.indexOf('@');
    const local = at >= 0 ? email.slice(0, at) : email;
    this._contactValid = action === 'remove' || valid;
    this.go('contact', {newAction: action, newName: name, newEmail: email, initial: (name || '?').slice(0, 1),
      newLocal: local.split('').join(' '), newDomain: at >= 0 ? email.slice(at) : '',
      saving: false, notice, actions: this.contactActions(action)});
  },
  contactActions(action = this.data.newAction) {
    if (action === 'remove') return [{id: 'save', label: '删除'}, {id: 'new', label: '取消'}];
    return this._contactValid ? actionsFor('contact') : actionsFor('contact').filter((a) => a.id !== 'save');
  },
  backToContact(patch = {}) {
    this.go('contact', {actions: this.contactActions(), saving: false, ...patch});
  },
  async saveContact() {
    if (this.data.phase !== 'contact' || this.data.saving || !this._contactValid) return;
    const {newAction: action, newName: name, newEmail: email} = this.data;
    const gen = ++this._gen;
    this.setData({saving: true});
    try {
      if (action === 'add') await this._api.addContact(name, email);
      else await this._api.removeContact(name);
      if (gen !== this._gen) return;
      this.go('done', {message: (action === 'add' ? '已保存 ' : '已删除 ') + name, saving: false});
      trace('contact.saved', {action});
    } catch (error) {
      if (gen === this._gen) this.fail(error.message);
    }
  },

  // ---- 联系人 screen: QR code for the phone page + list that updates live ------
  async openPeople() {
    const gen = ++this._gen;
    this.go('people', {phoneUrl: '', pin: '', people: [], total: 0, last: null, peopleNote: '正在读取…'});
    try {
      const phone = await this._api.phone();
      if (gen !== this._gen || this.data.phase !== 'people') return;
      this.setData({phoneUrl: phone.url || '', pin: phone.pin || '',
        peopleNote: phone.url ? '' : '眼镜没连 Wi-Fi：连上 Wi-Fi 或手机热点后才能用手机添加'});
      if (phone.link) setTimeout(() => { if (gen === this._gen) this.drawQr(phone.link); }, 60);
    } catch (error) {
      if (gen === this._gen) this.setData({peopleNote: error.message});
    }
    this._seenRev = null;
    this.refreshPeople(gen);
  },
  async refreshPeople(gen) {
    if (gen !== this._gen || this.data.phase !== 'people' || !this._active) return;
    try {
      const r = await this._api.contacts();
      if (gen !== this._gen || this.data.phase !== 'people') return;
      const entries = Array.isArray(r.entries) ? r.entries : [];
      const patch = {total: entries.length,
        people: entries.slice(0, 4).map((e) => ({name: e.name, email: e.email, initial: String(e.name).slice(0, 1)}))};
      // Show what the phone just added or removed, so the wearer sees it arrive.
      if (this._seenRev !== null && r.rev !== this._seenRev && r.last && r.last.name) patch.last = r.last;
      this._seenRev = r.rev;
      this.setData(patch);
    } catch (_) { /* keep the screen; try again */ }
    clear(this._poll);
    this._poll = setTimeout(() => this.refreshPeople(gen), POLL_MS);
  },
  drawQr(link) {
    try {
      const m = encodeQr(link);
      const ctx = wx.createCanvasContext('qr');
      if (!ctx) return;
      const quiet = 2, n = m.length + quiet * 2, scale = Math.floor(QR_PX / n), off = Math.floor((QR_PX - scale * n) / 2);
      const img = ctx.createImageData(QR_PX, QR_PX);
      const px = img.data;
      for (let i = 0; i < px.length; i += 4) { px[i] = px[i + 1] = px[i + 2] = 255; px[i + 3] = 255; }
      for (let y = 0; y < m.length; y++) for (let x = 0; x < m.length; x++) {
        if (!m[y][x]) continue;
        for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
          const k = ((off + (y + quiet) * scale + dy) * QR_PX + off + (x + quiet) * scale + dx) * 4;
          px[k] = px[k + 1] = px[k + 2] = 0;
        }
      }
      ctx.putImageData(img, 0, 0);
      trace('qr.drawn', {modules: m.length});
    } catch (error) {
      trace('qr.failed', {error: String(error && error.message)});
    }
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
      this._history = [];
      const demoEdit = this._demoEdit; this._demoEdit = null;
      if (demoEdit) setTimeout(() => this.reviseText(demoEdit), 1500);
      this.go('draft', {contact: d.contact, initial: String(d.contact || '?').slice(0, 1), toEmail: d.to_email, subject: d.subject, body: d.body,
        transcript: d.transcript, scrollTop: 0});
      trace('draft.ready');
    } catch (error) {
      if (gen !== this._gen || !this._active) return;
      // Recipient not said / not recognised: let the user pick one instead of starting over.
      if (error.code === 'no_contact' && heard) { await this.showPicker(heard, error.suggest || ''); return; }
      // Show what the glasses heard, so a cut-off sentence or a misheard name is obvious.
      this.fail(error.message, heard.slice(-80));
    }
  },
  // 发送 starts a 5-second countdown; a tap or back in that time cancels it.
  send() {
    if (this.data.phase !== 'draft' || !this._draftId) return;
    const gen = ++this._gen;
    this.go('countdown', {count: COUNTDOWN_SECONDS});
    trace('send.countdown');
    const tick = () => {
      if (gen !== this._gen || this.data.phase !== 'countdown') return;
      const left = this.data.count - 1;
      if (left <= 0) { this.sendNow(); return; }
      this.setData({count: left});
      this._tick = setTimeout(tick, 1000);
    };
    clear(this._tick);
    this._tick = setTimeout(tick, 1000);
  },
  holdSend() {
    if (this.data.phase !== 'countdown') return;
    this._gen++; clear(this._tick);
    this.go('draft');
    trace('send.held');
  },
  async sendNow() {
    if (this.data.phase !== 'countdown' || !this._draftId) return;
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
      const older = this._history.map((h) => h.id); this._history = [];
      older.forEach((old) => this._api.cancel(old).catch(() => {}));
      this.go('sent', {message: sentMessage(result, draft)});
      trace('mail.sent', {dryRun: result.dry_run});
    } catch (error) {
      if (gen !== this._gen) return;
      this._draftId = null;
      const unconfirmed = !error.status || (error.status >= 500 && error.code !== 'send_failed');
      this.fail(unconfirmed ? '发送结果未确认，请先查看发件记录，再决定是否重发' : error.message);
    }
  },
  async showPicker(text, suggest = '') {
    const gen = ++this._gen;
    this._pickText = text;
    try {
      const {contacts, entries} = await this._api.contacts();
      if (gen !== this._gen || !this._active) return;
      const list = Array.isArray(entries) && entries.length ? entries : (Array.isArray(contacts) ? contacts.map(String) : []);
      if (!list.length) { this.fail('通讯录是空的，先加联系人', text); return; }
      const known = suggest && list.some((c) => (typeof c === 'string' ? c : c.name) === suggest);
      this.go('pick', {actions: pickActions(list, known ? suggest : ''), heard: text.slice(-80), message: '',
        pickHint: known ? '没听准，是发给「' + suggest + '」吗？' : ''});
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
    const ids = [this._draftId, ...(this._history || []).map((h) => h.id)].filter(Boolean);
    this._draftId = null; this._history = [];
    ids.forEach((id) => this._api.cancel(id).catch(() => {}));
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
    else if (id === 'hold') this.holdSend();
    else if (id === 'edit') this.startEdit(this.data.phase === 'contact' ? 'contact' : 'draft');
    else if (id === 'people') this.openPeople();
    else if (id === 'save') this.saveContact();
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
      if (this.listening()) { this.abortRecording(); event.preventDefault?.(); }
      else if (this.data.phase === 'countdown') { this.holdSend(); event.preventDefault?.(); }
      else if (this.data.phase === 'contactWorking') { this._gen++; this.backToContact(); event.preventDefault?.(); }
      else if (this.data.phase === 'people' || this.data.phase === 'contact') { this._gen++; this.go('idle'); event.preventDefault?.(); }
      else if (this.data.phase === 'draft' || this.data.phase === 'pick') { this.cancelDraft(); event.preventDefault?.(); }
      return;
    }
    if (event.code === 'ArrowUp' || event.code === 'ArrowDown') {
      event.preventDefault?.();
      const step = event.code === 'ArrowDown' ? 1 : -1;
      const reading = this.data.phase === 'editing' || this.data.phase === 'revising';
      if (reading) this.setData({scrollTop: Math.max(0, this.data.scrollTop + step * 80)});
      else if (this.data.actions.length > 1) this.setData({focus: moveFocus(this.data.focus, this.data.actions.length, step)});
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
