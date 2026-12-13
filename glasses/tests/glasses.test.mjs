import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {readConfig, createApi, CONFIG_KEY} from '../lib/api.js';
import {actionsFor, statusFor, canRecord, moveFocus, sentMessage, pickActions, COUNTDOWN_SECONDS} from '../lib/flow.js';
import {parseContactCommand, spokenEmail} from '../lib/contacts.js';
import {encodeQr} from '../lib/qr.js';
import {createNativeAsr, readResults} from '../lib/native-asr.js';

const TOKEN = 'gm_' + 'a'.repeat(43);
function storage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {getStorageSync: (k) => map.get(k), setStorageSync: (k, v) => map.set(k, v), map};
}
function response(status, data) { return {ok: status >= 200 && status < 300, status, json: async () => data}; }

test('launch params are saved once and reused; malformed ones are ignored', () => {
  const wx = storage();
  assert.equal(readConfig(wx, {}), null);
  const saved = {server: 'http://127.0.0.1:8787', token: TOKEN, asr: 'auto'};
  assert.deepEqual(readConfig(wx, {server: 'http://127.0.0.1:8787/', token: TOKEN}), saved);
  assert.deepEqual(readConfig(wx, {}), saved);
  assert.equal(readConfig(wx, {server: 'http://127.0.0.1:8787', token: TOKEN, asr: 'server'}).asr, 'server');
  readConfig(wx, {server: 'javascript:alert(1)', token: 'x'});
  assert.equal(wx.map.get(CONFIG_KEY).asr, 'server');
  assert.equal(wx.map.get(CONFIG_KEY).server, 'http://127.0.0.1:8787');
});

test('api sends bearer token and maps server errors to their message', async () => {
  const calls = [];
  const api = createApi({config: {server: 'http://s', token: TOKEN}, fetch: async (url, opts) => {
    calls.push({url, opts});
    return url.endsWith('/send') ? response(409, {error: 'draft_already_used', message: '这封草稿已经发过或取消了'}) : response(200, {ok: true});
  }});
  assert.deepEqual(await api.health(), {ok: true});
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer ' + TOKEN);
  await assert.rejects(api.send('d1'), {message: '这封草稿已经发过或取消了', code: 'draft_already_used'});
  assert.deepEqual(JSON.parse(calls[1].opts.body), {draft_id: 'd1'});
});

test('api reports network failure and timeout in plain words', async () => {
  const down = createApi({config: {server: 'http://s', token: TOKEN}, fetch: async () => { throw new TypeError('x'); }});
  await assert.rejects(down.health(), {code: 'network'});
  const slow = createApi({config: {server: 'http://s', token: TOKEN}, timeoutMs: 10, fetch: () => new Promise(() => {})});
  await assert.rejects(slow.health(), {code: 'timeout'});
  await assert.rejects(createApi({config: null, fetch}).health(), {code: 'no_config'});
});

test('flow: actions, recording permission and focus wrap', () => {
  assert.deepEqual(actionsFor('draft').map((a) => a.id), ['send', 'edit', 'change', 'cancel']);
  assert.equal(actionsFor('working').length, 0);
  assert.equal(statusFor('sending'), '正在发送');
  for (const p of ['working', 'sending', 'recording']) assert.equal(canRecord(p), false);
  assert.deepEqual(actionsFor('idle').map((a) => a.id), ['talk', 'people']);
  assert.equal(canRecord('draft'), true);
  assert.equal(moveFocus(0, 3, -1), 2);
  assert.equal(sentMessage({dry_run: true}, {contact: '张三'}), '演示邮件已保存');
});

test('API deadline includes the response body and invalid success JSON is rejected', async () => {
  const config = {server: 'http://s', token: TOKEN};
  const stalled = createApi({config, timeoutMs: 10, fetch: async () => ({
    ok: true, json: () => new Promise(() => {}),
  })});
  await assert.rejects(stalled.health(), {code: 'timeout'});
  const invalid = createApi({config, fetch: async () => ({
    ok: true, json: async () => { throw new SyntaxError(); },
  })});
  await assert.rejects(invalid.send('d1'), {code: 'invalid_response'});
});

test('send completion updates a hidden page and an unclear result does not claim success', async () => {
  const log = [];
  const base = server(log);
  for (const payload of [{sent: true, dry_run: true}, {}]) {
    let complete;
    const p = page({fetchImpl: (url, opts) => url.endsWith('/api/send')
      ? new Promise((resolve) => { complete = resolve; }) : base(url, opts)});
    p.onLoad({});
    await p.draftText('给张三发邮件');
    p.send();
    const sending = p.sendNow();
    p.onHide();
    complete(response(200, payload));
    await sending;
    p.onShow();
    assert.equal(p.data.phase, payload.sent ? 'sent' : 'error');
    if (!payload.sent) assert.match(p.data.message, /查看发件记录/);
  }
});

test('a failed draft shows what the glasses heard', async () => {
  const base = server([]);
  const p = page({fetchImpl: (url, opts) => url.endsWith('/api/draft')
    ? response(422, {error: 'unknown_contact', message: '通讯录里没找到收件人'}) : base(url, opts)});
  p.onLoad({}); await flush();
  await p.draftText('给王五发邮件');
  assert.equal(p.data.phase, 'error');
  assert.equal(p.data.message, '通讯录里没找到收件人');
  assert.equal(p.data.heard, '给王五发邮件');
  p.fail('别的错误');
  assert.equal(p.data.heard, '');
});

test('mouse clicks: only buttons on screen run, a duplicate template click is ignored', async () => {
  const p = page({fetchImpl: server([])});
  p.onLoad({}); await flush();
  const click = (id) => p.handleAction({currentTarget: {dataset: {action: id}}});
  click('{{item.id}}'); click('send');
  assert.equal(p.data.phase, 'idle');
  click('talk');
  assert.equal(p.data.phase, 'recording');
});

test('coming back to the page refreshes demo / real mode', async () => {
  let dry = true; const base = server([]);
  const p = page({fetchImpl: (url, opts) => url.endsWith('/api/health')
    ? response(200, {ok: true, dry_run: dry, demo_drafter: false}) : base(url, opts)});
  p.onLoad({}); await flush();
  assert.equal(p.data.mode, '演示');
  dry = false; p.onHide(); p.onShow(); await flush();
  assert.equal(p.data.mode, '');
});

test('recipient not recognised -> pick from the contact list -> draft to that person', async () => {
  const bodies = []; const base = server([]);
  const p = page({fetchImpl: async (url, opts) => {
    if (url.endsWith('/api/contacts')) return response(200, {contacts: ['张三', '我自己']});
    if (url.endsWith('/api/draft')) {
      const body = JSON.parse(opts.body); bodies.push(body);
      if (!body.contact) return response(422, {error: 'no_contact', message: '没听出发给谁，请选收件人'});
      return response(200, {draft_id: 'd2', contact: body.contact, to_email: 'me@example.com', subject: '测试', body: '发送邮件测试', transcript: body.text});
    }
    return base(url, opts);
  }});
  p.onLoad({}); await flush();
  await p.draftText('你好你好。发送邮件测试。'); await flush();
  assert.equal(p.data.phase, 'pick');
  assert.equal(p.data.status, '发给谁？');
  assert.equal(p.data.heard, '你好你好。发送邮件测试。');
  assert.deepEqual(p.data.actions.map((a) => a.label), ['张三', '我自己', '重说', '取消']);
  key(p, 'onKeyUp', 'ArrowDown');
  assert.equal(p.data.focus, 1);
  tap(p); await flush(); await flush();
  assert.deepEqual(bodies.at(-1), {text: '你好你好。发送邮件测试。', contact: '我自己'});
  assert.equal(p.data.phase, 'draft'); assert.equal(p.data.contact, '我自己');
  // 换人 on the draft goes back to the list with the same sentence; mouse click on a name works too
  p.runAction('change'); await flush();
  assert.equal(p.data.phase, 'pick');
  p.handleAction({currentTarget: {dataset: {action: 'pick:张三'}}}); await flush(); await flush();
  assert.deepEqual(bodies.at(-1), {text: '你好你好。发送邮件测试。', contact: '张三'});
  assert.equal(p.data.contact, '张三');
  // back from the picker cancels
  p.runAction('change'); await flush();
  key(p, 'onKeyUp', 'Backspace');
  assert.equal(p.data.phase, 'idle');
});

test('picker list: one button per contact plus 重说 and 取消', () => {
  assert.deepEqual(pickActions(['张三']).map((a) => a.id), ['pick:张三', 'redo', 'cancel']);
  assert.equal(canRecord('pick'), true);
});

// ---- page harness: run pages/index/index.js with fake wx, voice and fetch ----
function page({fetchImpl, Recognizer = null, config = {}}) {
  let source = readFileSync(new URL('../pages/index/index.js', import.meta.url), 'utf8');
  source = source.replace(/^import .*;\r?\n/gm, '').replace('export default {', 'globalThis.definition={');
  const timers = new Map(); let next = 0;
  const voice = {start() { voice.started = true; }, stop() { voice.stopped = true; }, abort() { voice.aborted = true; }};
  const sandbox = {
    wx: storage({[CONFIG_KEY]: {server: 'http://s', token: TOKEN, ...config}}), fetch: fetchImpl, console: {log() {}},
    createVoiceInput: () => voice,
    createNativeAsr: (opts) => createNativeAsr({...opts, g: Recognizer ? {SpeechRecognition: Recognizer} : {}}), readConfig, createApi, actionsFor, statusFor, canRecord, moveFocus, sentMessage, pickActions, COUNTDOWN_SECONDS, parseContactCommand, encodeQr,
    setTimeout(fn) { const id = ++next; timers.set(id, fn); return id; }, clearTimeout(id) { timers.delete(id); }, Date,
  };
  vm.runInNewContext(source, sandbox);
  const p = {...sandbox.definition, data: structuredClone(sandbox.definition.data), setData(patch) { Object.assign(this.data, patch); }};
  p.timers = timers; p.voice = voice;
  p.fire = () => { const fns = [...timers.values()]; timers.clear(); fns.forEach((f) => f()); };
  return p;
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const key = (p, type, code) => p[type]({code, preventDefault() {}});
const tap = (p) => { key(p, 'onKeyDown', 'Enter'); key(p, 'onKeyUp', 'Enter'); };

function server(log) {
  return async (url, opts) => {
    const path = url.replace('http://s', '');
    log.push(path);
    if (path === '/api/health') return response(200, {ok: true, dry_run: true, demo_drafter: false});
    if (path === '/api/draft') return response(200, {draft_id: 'd1', contact: '张三', to_email: 'z@example.com', subject: '改时间', body: '明天三点', transcript: 't'});
    if (path === '/api/send') return response(200, {sent: true, dry_run: true});
    if (path === '/api/cancel') return response(200, {cancelled: true});
  };
}

test('tap to talk, tap to finish -> draft -> tap sends exactly once', async () => {
  const log = []; const p = page({fetchImpl: server(log)});
  p.onLoad({}); await flush();
  assert.equal(p.data.mode, '演示');
  tap(p);
  assert.equal(p.data.phase, 'recording'); assert.equal(p.voice.started, true);
  p._voice.onstart();
  tap(p);
  assert.equal(p.voice.stopped, true);
  p._voice.onrecorded({pcm_base64: 'AAAA', duration: 1}); p._voice.onend(); await flush();
  assert.equal(p.data.phase, 'draft');
  assert.equal(p.data.actions[p.data.focus].id, 'send');
  tap(p);
  assert.equal(p.data.phase, 'countdown'); assert.equal(p.data.count, 5);
  assert.equal(log.filter((x) => x === '/api/send').length, 0);  // nothing sent during the countdown
  for (let i = 0; i < 5; i++) p.fire();
  tap(p);  // a late tap while sending does nothing
  await flush();
  assert.equal(p.data.phase, 'sent');
  assert.equal(p.data.message, '演示邮件已保存');
  assert.equal(log.filter((x) => x === '/api/send').length, 1);
});

test('finishing before the microphone opens returns to idle instead of hanging', () => {
  const p = page({fetchImpl: server([])});
  p.onLoad({});
  tap(p);
  tap(p);
  assert.equal(p.data.phase, 'idle'); assert.equal(p.voice.aborted, true);
});

test('cancel during drafting discards the late result; back cancels a draft on the server', async () => {
  const log = []; let release;
  const fetchImpl = async (url, opts) => url.endsWith('/api/draft') ? new Promise((r) => { release = () => r(response(200, {draft_id: 'late', contact: '张三'})); }) : server(log)(url, opts);
  const p = page({fetchImpl});
  p.onLoad({demoText: '给张三发邮件，说你好'}); await flush();
  assert.equal(p.data.phase, 'working');
  p.cleanup(); p._active = true; release(); await flush();
  assert.notEqual(p.data.phase, 'draft');
  const p2 = page({fetchImpl: server(log)});
  p2.onLoad({demoText: '给张三发邮件，说你好'}); await flush();
  assert.equal(p2.data.phase, 'draft');
  key(p2, 'onKeyUp', 'Backspace'); await flush();
  assert.equal(p2.data.phase, 'idle');
  assert.ok(log.includes('/api/cancel'));
});

test('swipe moves the highlighted button; server error is shown', async () => {
  const p = page({fetchImpl: async (url) => url.endsWith('/api/draft') ? response(422, {error: 'ai', message: '通讯录里没找到收件人'}) : response(200, {ok: true})});
  p.onLoad({demoText: '给王五发邮件'}); await flush();
  assert.equal(p.data.phase, 'error'); assert.equal(p.data.message, '通讯录里没找到收件人');
  assert.deepEqual(p.data.actions.map((a) => a.id), ['redo', 'new']);
  p.go('draft');
  key(p, 'onKeyUp', 'ArrowDown');
  assert.equal(p.data.actions[p.data.focus].id, 'edit');
});

// ---- built-in (glasses) speech recognition ---------------------------------
function fakeRecognizer({failStart = false} = {}) {
  class Rec {
    constructor() { Rec.last = this; Rec.count = (Rec.count || 0) + 1; }
    start() { if (failStart) throw new Error('denied'); this.started = true; }
    stop() { this.stopped = true; }
    abort() { this.aborted = true; this.onend?.(); }
  }
  return Rec;
}
const result = (text, isFinal) => ({resultIndex: 0, results: [Object.assign([{transcript: text}], {isFinal})]});

test('readResults handles standard and flat events', () => {
  assert.deepEqual(readResults(result('你好', true)), {final: '你好', interim: ''});
  assert.deepEqual(readResults({transcript: '在', isFinal: false}), {final: '', interim: '在'});
  assert.deepEqual(readResults(null), {final: '', interim: ''});
});

test('glasses recognizer: tap, speak, tap -> text goes to the server, no audio', async () => {
  const bodies = []; const log = [];
  const base = server(log);
  const Rec = fakeRecognizer();
  const p = page({Recognizer: Rec, fetchImpl: async (url, opts) => { if (opts.body) bodies.push(JSON.parse(opts.body)); return base(url, opts); }});
  p.onLoad({}); await flush();
  assert.equal(p.data.engine, '眼镜识别');
  tap(p);
  assert.equal(Rec.last.lang, 'zh-CN'); assert.equal(Rec.last.continuous, true); assert.equal(p.voice.started, undefined);
  Rec.last.onstart();
  Rec.last.onresult(result('给张三发邮件', false));
  assert.equal(p.data.heard, '给张三发邮件');
  tap(p);
  assert.equal(Rec.last.stopped, true);
  Rec.last.onresult(result('给张三发邮件，说明天开会', true)); Rec.last.onend(); await flush();
  assert.equal(p.data.phase, 'draft');
  assert.deepEqual(bodies[0], {text: '给张三发邮件，说明天开会'});
});

test('glasses recognizer: finished first phrase plus unfinished tail are both sent', async () => {
  const bodies = []; const base = server([]);
  const Rec = fakeRecognizer();
  const p = page({Recognizer: Rec, fetchImpl: async (url, opts) => { if (opts.body) bodies.push(JSON.parse(opts.body)); return base(url, opts); }});
  p.onLoad({}); await flush();
  tap(p); Rec.last.onstart();
  Rec.last.onresult(result('给张三发邮件，', true));
  Rec.last.onresult({resultIndex: 1, results: [{0: {transcript: '给张三发邮件，'}, isFinal: true}, {0: {transcript: '说明天开会'}, isFinal: false}]});
  tap(p); Rec.last.onend(); await flush();
  assert.deepEqual(bodies[0], {text: '给张三发邮件，说明天开会'});
});

test('glasses recognizer unavailable at start -> falls back to recording for the server', async () => {
  const Rec = fakeRecognizer({failStart: true});
  const p = page({Recognizer: Rec, fetchImpl: server([])});
  p.onLoad({}); await flush();
  tap(p);
  assert.equal(p.voice.started, true);
  assert.equal(p.data.engine, '服务器识别');
  assert.equal(p.data.phase, 'recording');
});

test('glasses recognizer heard nothing -> says so instead of drafting', async () => {
  const log = []; const Rec = fakeRecognizer();
  const p = page({Recognizer: Rec, fetchImpl: server(log)});
  p.onLoad({}); await flush();
  tap(p); Rec.last.onstart();
  tap(p); Rec.last.onend(); await flush();
  assert.equal(p.data.phase, 'error'); assert.match(p.data.message, /没听清/);
  assert.ok(!log.includes('/api/draft'));
});

test('recognizer error mid-sentence is shown; asr=server config skips the recognizer', async () => {
  const Rec = fakeRecognizer();
  const p = page({Recognizer: Rec, fetchImpl: server([])});
  p.onLoad({}); await flush();
  tap(p); Rec.last.onstart();
  Rec.last.onerror({error: 'network'}); Rec.last.onend();
  assert.equal(p.data.phase, 'error'); assert.equal(p.data.message, '语音识别需要网络');
  const p2 = page({Recognizer: fakeRecognizer(), fetchImpl: server([]), config: {asr: 'server'}});
  p2.onLoad({}); await flush();
  assert.equal(p2.data.engine, '服务器识别');
});

test('glasses recognizer that never starts falls back to server recording', async () => {
  const Rec = fakeRecognizer();
  const g = {SpeechRecognition: Rec};
  const asr = createNativeAsr({g, startMs: 5});
  const seen = [];
  asr.onerror = (e) => seen.push(e); asr.onend = () => seen.push('end');
  asr.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen[0].early, true); assert.equal(seen.at(-1), 'end'); assert.equal(Rec.last.aborted, true);
});

// ---- contacts, recipient safety, countdown --------------------------------------
test('voice address-book commands are parsed on the glasses', () => {
  assert.deepEqual(parseContactCommand('添加联系人，张三，QQ号一二三四五六七八'), {action: 'add', name: '张三', email: '12345678@qq.com'});
  assert.deepEqual(parseContactCommand('帮我添加一个联系人王五，他的QQ号码是987654321'), {action: 'add', name: '王五', email: '987654321@qq.com'});
  assert.deepEqual(parseContactCommand('添加联系人李四，邮箱 lisi 艾特 163 点 com'), {action: 'add', name: '李四', email: 'lisi@163.com'});
  assert.deepEqual(parseContactCommand('删除联系人张三。'), {action: 'remove', name: '张三'});
  assert.deepEqual(parseContactCommand('把老王从通讯录里删掉'), {action: 'remove', name: '老王'});
  assert.equal(parseContactCommand('给张三发邮件，说把李四加到联系人'), null);
  assert.equal(parseContactCommand('给张三发邮件，说明天开会'), null);
  assert.ok(parseContactCommand('新增联系人我妈').problem);
  assert.ok(parseContactCommand('添加联系人').problem);
  assert.equal(spokenEmail('Wang 点 Li at gmail 点 com'), 'wang.li@gmail.com');
});

test('QR encoder: right size for a local address, finder patterns in the corners', () => {
  const m = encodeQr('http://192.168.43.201:8788/m?pin=000123');
  assert.equal(m.length, 29);
  for (const [x, y] of [[0, 0], [22, 0], [0, 22]]) {
    assert.equal(m[y][x], true); assert.equal(m[y + 1][x + 1], false); assert.equal(m[y + 3][x + 3], true);
  }
  assert.throws(() => encodeQr('x'.repeat(200)));
});

test('picker puts the suggested person first and shows mail domains', () => {
  const list = [{name: '张三', email: 'a@qq.com'}, {name: '张珊', email: 'b@163.com'}];
  assert.deepEqual(pickActions(list, '张珊').map((a) => a.label), ['张珊 · 163.com', '张三 · qq.com', '重说', '取消']);
  assert.deepEqual(pickActions(list, 'nobody').map((a) => a.id).slice(0, 2), ['pick:张三', 'pick:张珊']);
});

test('recipient not clearly named -> asks, with the guess first', async () => {
  const p = page({fetchImpl: async (url) => {
    if (url.endsWith('/api/contacts')) return response(200, {contacts: ['张三', '张珊'], entries: [{name: '张三', email: 'a@qq.com'}, {name: '张珊', email: 'b@163.com'}]});
    if (url.endsWith('/api/draft')) return response(422, {error: 'no_contact', message: '没听准收件人，请确认发给谁', suggest: '张珊'});
    return response(200, {ok: true});
  }});
  p.onLoad({}); await flush();
  await p.draftText('给张姗发邮件说你好'); await flush();
  assert.equal(p.data.phase, 'pick');
  assert.equal(p.data.actions[0].id, 'pick:张珊');
  assert.match(p.data.pickHint, /张珊/);
});

test('send countdown: back or hiding the page cancels, nothing is sent', async () => {
  const log = []; const p = page({fetchImpl: server(log)});
  p.onLoad({}); await flush();
  await p.draftText('给张三发邮件'); await flush();
  tap(p);
  assert.equal(p.data.phase, 'countdown');
  p.fire(); assert.equal(p.data.count, 4);
  key(p, 'onKeyUp', 'Backspace');
  assert.equal(p.data.phase, 'draft');
  p.fire(); p.fire(); p.fire(); p.fire(); await flush();
  assert.equal(p.data.phase, 'draft');
  tap(p); assert.equal(p.data.phase, 'countdown');
  tap(p); assert.equal(p.data.phase, 'draft');   // a tap during the countdown is 取消发送
  tap(p); p.onHide(); assert.equal(p.data.phase, 'draft');
  for (let i = 0; i < 6; i++) p.fire();
  await flush();
  assert.equal(log.filter((x) => x === '/api/send').length, 0);
});

test('voice: add a contact -> confirm screen -> saved; remove checks the name exists', async () => {
  const calls = [];
  const p = page({fetchImpl: async (url, opts) => {
    calls.push([url.replace('http://s', ''), opts.body && JSON.parse(opts.body)]);
    if (url.endsWith('/api/contacts')) return response(200, {contacts: ['张三'], entries: [{name: '张三', email: 'a@qq.com'}], rev: 1});
    if (url.endsWith('/api/contacts/understand')) return response(200, {name: '李四', email: '87654321@qq.com', valid: true, problem: null});
    return response(200, {ok: true, contacts: [], entries: []});
  }});
  p.onLoad({}); await flush();
  await p.handleText('添加联系人，李四，QQ号 87654321');
  assert.deepEqual(calls.find((c) => c[0] === '/api/contacts/understand')[1], {text: '添加联系人，李四，QQ号 87654321'});
  assert.equal(p.data.newLocal, '8 7 6 5 4 3 2 1'); assert.equal(p.data.newDomain, '@qq.com');
  assert.equal(p.data.phase, 'contact');
  assert.equal(p.data.newEmail, '87654321@qq.com');
  assert.equal(calls.filter((c) => c[0] === '/api/contacts/add').length, 0);  // nothing saved before confirming
  tap(p); await flush(); await flush();
  assert.deepEqual(calls.find((c) => c[0] === '/api/contacts/add')[1], {name: '李四', email: '87654321@qq.com'});
  assert.equal(p.data.phase, 'done'); assert.equal(p.data.message, '已保存 李四');
  await p.handleText('删除联系人王五'); await flush();
  assert.equal(p.data.phase, 'error'); assert.match(p.data.message, /没有「王五」/);
  await p.handleText('删除联系人张三'); await flush();
  assert.equal(p.data.phase, 'contact'); assert.equal(p.data.actions[0].label, '删除');
});

test('联系人 screen shows the phone address and what the phone just added', async () => {
  let rev = 1; const entries = [{name: '我自己', email: 'me@example.com'}];
  const p = page({fetchImpl: async (url) => {
    if (url.endsWith('/api/phone')) return response(200, {url: 'http://10.0.0.2:8788/m', pin: '123456', link: 'http://10.0.0.2:8788/m?pin=123456'});
    if (url.endsWith('/api/contacts')) return response(200, {contacts: entries.map((e) => e.name), entries, rev, last: {action: 'add', name: entries.at(-1).name}});
    return response(200, {ok: true});
  }});
  p.onLoad({}); await flush();
  p.runAction('people'); await flush(); await flush();
  assert.equal(p.data.phase, 'people');
  assert.equal(p.data.pin, '123456'); assert.equal(p.data.total, 1); assert.equal(p.data.last, null);
  entries.push({name: '张三', email: 'a@qq.com'}); rev = 2;
  p.fire(); await flush(); await flush();
  assert.equal(p.data.total, 2); assert.equal(p.data.last.name, '张三');
  key(p, 'onKeyUp', 'Backspace');
  assert.equal(p.data.phase, 'idle');
});

test('修改: speak a change with the email on screen; the new version replaces it; 撤销 goes back', async () => {
  const revised = []; const cancelled = [];
  const p = page({fetchImpl: async (url, opts) => {
    const body = opts.body ? JSON.parse(opts.body) : {};
    if (url.endsWith('/api/draft')) return response(200, {draft_id: 'v1', contact: '张三', to_email: 'z@qq.com', subject: '开会', body: '明天三点开会。', transcript: 't'});
    if (url.endsWith('/api/revise')) {
      revised.push(body);
      if (body.instruction.includes('好的')) return response(422, {error: 'revise', message: '信里有两处「好的」，要改哪一处？'});
      return response(200, {draft_id: 'v' + (revised.length + 1), contact: '张三', to_email: 'z@qq.com', subject: '开会', body: '明天三点开会，地点三楼。'});
    }
    if (url.endsWith('/api/cancel')) { cancelled.push(body.draft_id); return response(200, {cancelled: true}); }
    return response(200, {ok: true});
  }});
  p.onLoad({}); await flush();
  await p.draftText('给张三发邮件说明天三点开会'); await flush();
  p.runAction('edit');
  assert.equal(p.data.phase, 'editing'); assert.equal(p.voice.started, true);
  assert.equal(p.data.body, '明天三点开会。');            // the email stays on screen while listening
  p._voice.onstart(); p._voice.oninterim('在开会后面加');
  assert.equal(p.data.heard, '在开会后面加');
  key(p, 'onKeyUp', 'ArrowDown'); assert.equal(p.data.scrollTop, 80);   // swipe scrolls the email
  p._voice.ontext('在开会后面加上地点三楼'); p._voice.onend(); await flush(); await flush();
  assert.deepEqual(revised[0], {draft_id: 'v1', instruction: '在开会后面加上地点三楼'});
  assert.equal(p.data.phase, 'draft'); assert.equal(p.data.body, '明天三点开会，地点三楼。');
  assert.equal(p.data.notice, '');
  // an unclear change keeps the email and shows a short note
  p.runAction('edit'); p._voice.onstart(); p._voice.ontext('删掉好的'); p._voice.onend(); await flush(); await flush();
  assert.equal(p.data.phase, 'draft'); assert.match(p.data.notice, /两处/); assert.equal(p.data.body, '明天三点开会，地点三楼。');
  // 撤销 needs no AI
  const calls = revised.length;
  p.runAction('edit'); p._voice.onstart(); p._voice.ontext('撤销'); p._voice.onend(); await flush();
  assert.equal(revised.length, calls);
  assert.equal(p.data.body, '明天三点开会。'); assert.equal(p._draftId, 'v1');
  p.runAction('edit'); p._voice.onstart(); p._voice.ontext('撤销。'); p._voice.onend(); await flush();
  assert.equal(p.data.notice, '已经是最早的版本');
  // back while listening returns to the email, not the start screen
  p.runAction('edit'); key(p, 'onKeyUp', 'Backspace');
  assert.equal(p.data.phase, 'draft');
});

test('local edition: glasses speech that fails to start is retried, never switched to recording', async () => {
  const base = server([]);
  const local = async (url, opts) => url.endsWith('/api/health') ? response(200, {ok: true, local: true, server_asr: false}) : base(url, opts);
  let fails = 1;
  class Flaky {
    constructor() { Flaky.last = this; Flaky.count = (Flaky.count || 0) + 1; }
    start() { if (fails-- > 0) throw new Error('busy'); this.started = true; }
    stop() { this.stopped = true; } abort() { this.aborted = true; this.onend?.(); }
  }
  const p = page({Recognizer: Flaky, fetchImpl: local});
  p.onLoad({}); await flush();
  tap(p);
  assert.equal(p.data.engine, '眼镜识别'); assert.equal(p.data.phase, 'recording');
  p.fire();
  assert.equal(Flaky.count, 2); assert.equal(Flaky.last.started, true);   // second try worked
  Flaky.last.onstart(); assert.equal(p.data.phase, 'recording');
  // fails twice: a clear message, still on the glasses' own speech for the next try
  const p2 = page({Recognizer: fakeRecognizer({failStart: true}), fetchImpl: local});
  p2.onLoad({}); await flush();
  tap(p2); p2.fire();
  assert.equal(p2.data.phase, 'error'); assert.match(p2.data.message, /没启动/);
  assert.equal(p2.data.engine, '眼镜识别');
});

test('voice add: AI spells the address, no provider -> no 保存 until fixed, spoken fixes and 撤销', async () => {
  const asked = [];
  let reply = {name: 'Lucas', email: 'abcdemo', valid: false, problem: '没听到是哪个邮箱，QQ、163 还是 Gmail？'};
  const p = page({fetchImpl: async (url, opts) => {
    const body = opts.body ? JSON.parse(opts.body) : {};
    if (url.endsWith('/api/contacts/understand')) { asked.push(body); return response(200, reply); }
    return response(200, {ok: true, contacts: [], entries: []});
  }});
  p.onLoad({}); await flush();
  await p.handleText('添加联系人 Lucas 邮箱是字母 A B C D E M O');
  assert.equal(p.data.phase, 'contact');
  assert.deepEqual(p.data.actions.map((a) => a.id), ['edit', 'new']);      // cannot save half an address
  assert.match(p.data.notice, /哪个邮箱/);
  p.runAction('save'); assert.equal(p.data.phase, 'contact');
  // 修改 by voice: the current contact goes with the spoken change
  reply = {name: 'Lucas', email: 'abcdemo@example.com', valid: true, problem: null};
  p.runAction('edit'); assert.equal(p.data.phase, 'contactEdit');
  p._voice.onstart(); p._voice.ontext('艾特 example 点 com'); p._voice.onend(); await flush(); await flush();
  assert.deepEqual(asked[1], {text: '艾特 example 点 com', name: 'Lucas', email: 'abcdemo'});
  assert.equal(p.data.phase, 'contact'); assert.equal(p.data.newEmail, 'abcdemo@example.com');
  assert.deepEqual(p.data.actions.map((a) => a.id), ['save', 'edit', 'new']); assert.equal(p.data.notice, '');
  reply = {name: 'Lucas', email: 'abfdemo@example.com', valid: true, problem: null};
  p.runAction('edit'); p._voice.onstart(); p._voice.ontext('第三个字母改成 F'); p._voice.onend(); await flush(); await flush();
  assert.equal(p.data.newEmail, 'abfdemo@example.com');
  // 撤销 goes back without the AI
  const n = asked.length;
  p.runAction('edit'); p._voice.onstart(); p._voice.ontext('撤销'); p._voice.onend(); await flush();
  assert.equal(asked.length, n); assert.equal(p.data.newEmail, 'abcdemo@example.com');
  // back while the AI works returns to the contact, not the start screen
  p.runAction('edit'); p._voice.onstart(); p._voice.ontext('去掉最后一个字母'); p._voice.onend();
  assert.equal(p.data.phase, 'contactWorking');
  key(p, 'onKeyUp', 'Backspace'); assert.equal(p.data.phase, 'contact');
});

test('voice add: AI unreachable still handles a plain QQ number on the glasses', async () => {
  const p = page({fetchImpl: async (url) => url.endsWith('/api/contacts/understand')
    ? response(422, {error: 'ai', message: '连不上 AI 服务'}) : response(200, {ok: true})});
  p.onLoad({}); await flush();
  await p.handleText('添加联系人，李四，QQ号 87654321');
  assert.equal(p.data.phase, 'contact'); assert.equal(p.data.newEmail, '87654321@qq.com');
  await p.handleText('添加联系人 Lucas 字母 L U'); await flush();
  assert.equal(p.data.phase, 'error'); assert.match(p.data.message, /AI/);
});
