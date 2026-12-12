// Speech recognition done by the glasses themselves (the Ink runtime exposes a
// Web Speech style `SpeechRecognition`). No API key and no audio upload: only the
// recognised text goes to the GlassMail server. If the runtime has no recognizer,
// or it refuses to start, the page falls back to recording audio for the server.
//
// Same shape as voice-input.js: start / stop / abort, and callbacks
//   onstart()  oninterim(text)  ontext(text)  onerror({error, message, early})  onend()
// `early` is true when the recognizer failed before it ever started listening,
// which is the signal to fall back to server-side transcription.

const MAX_MS = 30000;
const SETTLE_MS = 4000;
const START_MS = 3000;
const QUIET = new Set(['aborted']);
const MESSAGES = {
  'no-speech': '没听到声音，请再说一次',
  'audio-capture': '麦克风不可用',
  'not-allowed': '没有麦克风权限',
  'service-not-allowed': '眼镜的语音识别不可用',
  network: '语音识别需要网络',
  'language-not-supported': '眼镜的语音识别不支持中文',
};

export function findRecognizer(g = globalThis) {
  const Ctor = g.SpeechRecognition || g.webkitSpeechRecognition;
  return typeof Ctor === 'function' ? Ctor : null;
}

// Works with the standard event (event.results[i][0].transcript / .isFinal) and
// with a flat {transcript, isFinal} event. Returns {final, interim} for this event.
export function readResults(event) {
  let final = '', interim = '';
  const list = event && event.results;
  if (list && typeof list.length === 'number') {
    for (let i = event.resultIndex || 0; i < list.length; i++) {
      const r = list[i];
      const t = r && (r[0] ? r[0].transcript : r.transcript);
      if (typeof t !== 'string') continue;
      if (r.isFinal) final += t; else interim += t;
    }
  } else if (event && typeof event.transcript === 'string') {
    if (event.isFinal) final = event.transcript; else interim = event.transcript;
  }
  return { final, interim };
}

export function createNativeAsr({ g = globalThis, lang = 'zh-CN', maxMs = MAX_MS, startMs = START_MS } = {}) {
  const Ctor = findRecognizer(g);
  if (!Ctor) return null;
  let current = null;
  const api = { start, stop, abort, available: true };

  function finish(run) {
    if (current !== run) return;
    current = null;
    clearTimeout(run.timer);
    clearTimeout(run.startTimer);
    // Keep the unfinished tail too: tapping 结束 often lands before the last phrase is final.
    const text = (run.final + run.interim).trim();
    if (text && !run.aborted && api.ontext) api.ontext(text);
    if (api.onend) api.onend();
  }

  function start() {
    if (current) return;
    const run = { final: '', interim: '', started: false, aborted: false, timer: null, rec: null };
    current = run;
    let rec;
    try {
      rec = new Ctor();
      rec.lang = lang;
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 1;
    } catch (e) {
      current = null;
      if (api.onerror) api.onerror({ error: 'unavailable', message: '眼镜的语音识别不可用', early: true });
      if (api.onend) api.onend();
      return;
    }
    run.rec = rec;
    const live = () => current === run;
    const began = () => {
      if (!live() || run.started) return;
      run.started = true;
      if (api.onstart) api.onstart();
    };
    rec.onstart = began;
    rec.onaudiostart = began;
    rec.onsoundstart = began;
    rec.onspeechstart = began;
    rec.onresult = (event) => {
      if (!live()) return;
      began();
      const { final, interim } = readResults(event);
      run.final += final;
      run.interim = interim;
      if (api.oninterim) api.oninterim((run.final + run.interim).trim());
    };
    rec.onerror = (event) => {
      if (!live()) return;
      const code = (event && (event.error || event.code)) || 'error';
      if (QUIET.has(code)) return;
      const early = !run.started && code !== 'no-speech';
      if (api.onerror) api.onerror({ error: code, message: MESSAGES[code] || (event && event.message) || '语音识别出错', early });
      run.aborted = true;
      settle(run);
    };
    rec.onend = () => finish(run);
    run.timer = setTimeout(() => stop(), maxMs);
    // A recognizer that never starts (no permission prompt, no event) counts as unavailable.
    run.startTimer = setTimeout(() => {
      if (!live() || run.started) return;
      rec.onerror({ error: 'no-start', message: '眼镜的语音识别没有启动' });
      try { rec.abort(); } catch (_) { /* ignore */ }
      finish(run);
    }, startMs);
    try {
      const p = rec.start();
      if (p && typeof p.catch === 'function') p.catch((e) => rec.onerror({ error: 'service-not-allowed', message: e && e.message }));
    } catch (e) {
      rec.onerror({ error: 'service-not-allowed', message: e && e.message });
      finish(run);
    }
  }

  // Some recognizers never fire onend; never leave the page waiting forever.
  function settle(run) {
    clearTimeout(run.timer);
    run.timer = setTimeout(() => finish(run), SETTLE_MS);
  }

  function stop() {
    const run = current;
    if (!run) return;
    settle(run);
    try { run.rec.stop(); } catch (_) { finish(run); }
  }

  function abort() {
    const run = current;
    if (!run) return;
    run.aborted = true;
    try { run.rec.abort(); } catch (_) { /* ignore */ }
    finish(run);
  }

  return api;
}
