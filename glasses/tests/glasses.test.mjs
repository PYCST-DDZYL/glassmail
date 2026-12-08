import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {readConfig, createApi, CONFIG_KEY} from '../lib/api.js';
import {actionsFor, statusFor, canRecord, moveFocus, sentMessage} from '../lib/flow.js';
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
  assert.deepEqual(actionsFor('draft').map((a) => a.id), ['send', 'redo', 'cancel']);
  assert.equal(actionsFor('working').length, 0);
  assert.equal(statusFor('sending'), '正在发送');
  for (const p of ['working', 'sending', 'recording']) assert.equal(canRecord(p), false);
  assert.equal(canRecord('draft'), true);
  assert.equal(moveFocus(0, 3, -1), 2);
  assert.match(sentMessage({dry_run: true}, {contact: '张三'}), /没有真正发给 张三/);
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
    createNativeAsr: (opts) => createNativeAsr({...opts, g: Recognizer ? {SpeechRecognition: Recognizer} : {}}), readConfig, createApi, actionsFor, statusFor, canRecord, moveFocus, sentMessage,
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

test('hold to talk -> draft -> tap sends exactly once', async () => {
  const log = []; const p = page({fetchImpl: server(log)});
  p.onLoad({}); await flush();
  assert.equal(p.data.mode, '演示发送');
  key(p, 'onKeyDown', 'Enter'); p.fire();
  assert.equal(p.data.phase, 'recording'); assert.equal(p.voice.started, true);
  p._voice.onstart();
  key(p, 'onKeyUp', 'Enter');
  assert.equal(p.voice.stopped, true);
  p._voice.onrecorded({pcm_base64: 'AAAA', duration: 1}); p._voice.onend(); await flush();
  assert.equal(p.data.phase, 'draft');
  assert.equal(p.data.actions[p.data.focus].id, 'send');
  key(p, 'onKeyDown', 'Enter'); key(p, 'onKeyUp', 'Enter');
  key(p, 'onKeyDown', 'Enter'); key(p, 'onKeyUp', 'Enter');  // double tap while sending
  await flush();
  assert.equal(p.data.phase, 'sent');
  assert.match(p.data.message, /演示模式/);
  assert.equal(log.filter((x) => x === '/api/send').length, 1);
});

test('releasing before the microphone opens returns to idle instead of hanging', () => {
  const p = page({fetchImpl: server([])});
  p.onLoad({});
  key(p, 'onKeyDown', 'Enter'); p.fire();
  key(p, 'onKeyUp', 'Enter');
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
  assert.equal(p.data.actions[p.data.focus].id, 'redo');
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

test('glasses recognizer: hold, speak, release -> text goes to the server, no audio', async () => {
  const bodies = []; const log = [];
  const base = server(log);
  const Rec = fakeRecognizer();
  const p = page({Recognizer: Rec, fetchImpl: async (url, opts) => { if (opts.body) bodies.push(JSON.parse(opts.body)); return base(url, opts); }});
  p.onLoad({}); await flush();
  assert.equal(p.data.engine, '眼镜识别');
  key(p, 'onKeyDown', 'Enter'); p.fire();
  assert.equal(Rec.last.lang, 'zh-CN'); assert.equal(Rec.last.continuous, true); assert.equal(p.voice.started, undefined);
  Rec.last.onstart();
  Rec.last.onresult(result('给张三发邮件', false));
  assert.equal(p.data.heard, '给张三发邮件');
  key(p, 'onKeyUp', 'Enter');
  assert.equal(Rec.last.stopped, true);
  Rec.last.onresult(result('给张三发邮件，说明天开会', true)); Rec.last.onend(); await flush();
  assert.equal(p.data.phase, 'draft');
  assert.deepEqual(bodies[0], {text: '给张三发邮件，说明天开会'});
});

test('glasses recognizer unavailable at start -> falls back to recording for the server', async () => {
  const Rec = fakeRecognizer({failStart: true});
  const p = page({Recognizer: Rec, fetchImpl: server([])});
  p.onLoad({}); await flush();
  key(p, 'onKeyDown', 'Enter'); p.fire();
  assert.equal(p.voice.started, true);
  assert.equal(p.data.engine, '服务器识别');
  assert.equal(p.data.phase, 'recording');
});

test('glasses recognizer heard nothing -> says so instead of drafting', async () => {
  const log = []; const Rec = fakeRecognizer();
  const p = page({Recognizer: Rec, fetchImpl: server(log)});
  p.onLoad({}); await flush();
  key(p, 'onKeyDown', 'Enter'); p.fire(); Rec.last.onstart();
  key(p, 'onKeyUp', 'Enter'); Rec.last.onend(); await flush();
  assert.equal(p.data.phase, 'error'); assert.match(p.data.message, /没听清/);
  assert.ok(!log.includes('/api/draft'));
});

test('recognizer error mid-sentence is shown; asr=server config skips the recognizer', async () => {
  const Rec = fakeRecognizer();
  const p = page({Recognizer: Rec, fetchImpl: server([])});
  p.onLoad({}); await flush();
  key(p, 'onKeyDown', 'Enter'); p.fire(); Rec.last.onstart();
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
