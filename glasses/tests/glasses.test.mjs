import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {readConfig, createApi, CONFIG_KEY} from '../lib/api.js';
import {actionsFor, statusFor, canRecord, moveFocus, sentMessage} from '../lib/flow.js';

const TOKEN = 'gm_' + 'a'.repeat(43);
function storage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {getStorageSync: (k) => map.get(k), setStorageSync: (k, v) => map.set(k, v), map};
}
function response(status, data) { return {ok: status >= 200 && status < 300, status, json: async () => data}; }

test('launch params are saved once and reused; malformed ones are ignored', () => {
  const wx = storage();
  assert.equal(readConfig(wx, {}), null);
  assert.deepEqual(readConfig(wx, {server: 'http://127.0.0.1:8787/', token: TOKEN}), {server: 'http://127.0.0.1:8787', token: TOKEN});
  assert.deepEqual(readConfig(wx, {}), {server: 'http://127.0.0.1:8787', token: TOKEN});
  readConfig(wx, {server: 'javascript:alert(1)', token: 'x'});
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
function page({fetchImpl}) {
  let source = readFileSync(new URL('../pages/index/index.js', import.meta.url), 'utf8');
  source = source.replace(/^import .*;\r?\n/gm, '').replace('export default {', 'globalThis.definition={');
  const timers = new Map(); let next = 0;
  const voice = {start() { voice.started = true; }, stop() { voice.stopped = true; }, abort() { voice.aborted = true; }};
  const sandbox = {
    wx: storage({[CONFIG_KEY]: {server: 'http://s', token: TOKEN}}), fetch: fetchImpl, console: {log() {}},
    createVoiceInput: () => voice, readConfig, createApi, actionsFor, statusFor, canRecord, moveFocus, sentMessage,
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
  p.go('draft');
  key(p, 'onKeyUp', 'ArrowDown');
  assert.equal(p.data.actions[p.data.focus].id, 'redo');
});
