// Talks to the GlassMail server. The device token lives only in local storage,
// written once from launch parameters at install time; it is never bundled.
export const CONFIG_KEY = 'glassmail.config.v1';

export function readConfig(wx, params = {}) {
  let config = null;
  try { config = wx.getStorageSync(CONFIG_KEY) || null; } catch (_) { config = null; }
  const server = typeof params.server === 'string' ? params.server.trim().replace(/\/+$/, '') : '';
  const token = typeof params.token === 'string' ? params.token.trim() : '';
  if (/^https?:\/\/[^\s]+$/.test(server) && /^gm_[A-Za-z0-9_-]{20,}$/.test(token)) {
    config = { server, token, asr: params.asr === 'server' ? 'server' : 'auto' };
    wx.setStorageSync(CONFIG_KEY, config);
  }
  return config && config.server && config.token ? config : null;
}

export class ApiError extends Error {
  constructor(message, code = 'error', status = 0) { super(message); this.code = code; this.status = status; }
}

export function createApi({ fetch: fetcher, config, timeoutMs = 60000 }) {
  async function request(path, body) {
    if (!config) throw new ApiError('还没配置服务器，请用安装脚本重新安装', 'no_config');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller?.abort(); reject(new ApiError('服务器响应超时', 'timeout')); }, timeoutMs);
    });
    try {
      const response = await Promise.race([
        fetcher(config.server + path, {
          method: body ? 'POST' : 'GET',
          headers: { Authorization: 'Bearer ' + config.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: controller?.signal,
          timeout: timeoutMs,
        }),
        timeout,
      ]);
      let data = {};
      try { data = await response.json(); } catch (_) { data = {}; }
      if (!response.ok) throw new ApiError(data.message || ('服务器错误 ' + response.status), data.error || 'http', response.status);
      return data;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError('连不上服务器，检查网络', 'network');
    } finally { clearTimeout(timer); }
  }
  return {
    health: () => request('/api/health'),
    draftFromText: (text) => request('/api/draft', { text }),
    draftFromVoice: (pcm_base64) => request('/api/draft', { pcm_base64 }),
    send: (draft_id) => request('/api/send', { draft_id }),
    cancel: (draft_id) => request('/api/cancel', { draft_id }),
  };
}
