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
  constructor(message, code = 'error', status = 0, suggest = '') { super(message); this.code = code; this.status = status; this.suggest = suggest; }
}

// 75 s: the glasses retry a stuck AI once (2 x 33 s at most) before giving up.
export function createApi({ fetch: fetcher, config, timeoutMs = 75000 }) {
  async function request(path, body) {
    if (!config) throw new ApiError('还没配置服务器，请用安装脚本重新安装', 'no_config');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new ApiError('服务器响应超时', 'timeout'));
        controller?.abort();
      }, timeoutMs);
    });
    try {
      async function exchange() {
        const response = await fetcher(config.server + path, {
          method: body ? 'POST' : 'GET',
          headers: { Authorization: 'Bearer ' + config.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: controller?.signal,
          timeout: timeoutMs,
        });
        let data;
        try { data = await response.json(); } catch (_) { data = null; }
        if (!response.ok) throw new ApiError(data?.message || ('服务器错误 ' + response.status), data?.error || 'http', response.status, typeof data?.suggest === 'string' ? data.suggest : '');
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          throw new ApiError('服务器返回格式不对', 'invalid_response');
        }
        return data;
      }
      return await Promise.race([exchange(), timeout]);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      // The local edition talks to the GlassMail app on these glasses (port 8788).
      if (/^http:\/\/127\.0\.0\.1:8788$/.test(config.server)) {
        throw new ApiError('GlassMail 后台没运行：在眼镜应用列表里点 GlassMail', 'network');
      }
      throw new ApiError('连不上服务器，检查网络', 'network');
    } finally { clearTimeout(timer); }
  }
  return {
    health: () => request('/api/health'),
    contacts: () => request('/api/contacts'),
    addContact: (name, email) => request('/api/contacts/add', { name, email }),
    removeContact: (name) => request('/api/contacts/remove', { name }),
    phone: () => request('/api/phone'),
    draftFromText: (text, contact) => request('/api/draft', contact ? { text, contact } : { text }),
    draftFromVoice: (pcm_base64) => request('/api/draft', { pcm_base64 }),
    send: (draft_id) => request('/api/send', { draft_id }),
    revise: (draft_id, instruction) => request('/api/revise', { draft_id, instruction }),
    // AI turns a spoken contact (or a spoken change to `current`) into {name, email, valid, problem}.
    understandContact: (text, current) => request('/api/contacts/understand', current ? { text, name: current.name, email: current.email } : { text }),
    cancel: (draft_id) => request('/api/cancel', { draft_id }),
  };
}
