"""HTTP API used by the glasses. Standard library only.

  GET  /api/health                  -> check token, show server mode
  POST /api/draft  {text}|{pcm_base64} -> transcribe (if audio) + draft, nothing is sent
  POST /api/send   {draft_id}       -> send that exact draft once
  POST /api/cancel {draft_id}
All /api routes need  Authorization: Bearer <device token>.
"""
import base64
import binascii
import json
import re
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import __version__, ai, outbound
from .store import Store

MAX_BODY = 1_000_000
EMAIL = re.compile(r'^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$')


class ApiError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


ERRORS = {
    'draft_not_found': (404, '找不到这封草稿'),
    'draft_already_used': (409, '这封草稿已经发过或取消了'),
    'draft_expired': (410, '草稿太久没确认已作废，请重说'),
    'rate_limited': (429, '这一小时发得太多了，稍后再试'),
}


def load_contacts(path):
    try:
        raw = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        raise ApiError(500, 'no_contacts', '服务器上还没有通讯录 contacts.json')
    except ValueError:
        raise ApiError(500, 'bad_contacts', '通讯录 contacts.json 格式不对')
    contacts = {str(k).strip(): str(v).strip() for k, v in raw.items() if not str(k).startswith('_')}
    bad = [k for k, v in contacts.items() if not EMAIL.match(v)]
    if bad or not contacts:
        raise ApiError(500, 'bad_contacts', '通讯录里有无效邮箱：' + '、'.join(bad) if bad else '通讯录是空的')
    return contacts


def _log(message):
    print(time.strftime('%H:%M:%S'), message, flush=True)


class App:
    def __init__(self, settings, store=None, ai_module=ai, outbound_module=outbound, log=_log):
        self.settings = settings
        settings.data_dir.mkdir(parents=True, exist_ok=True)
        self.store = store or Store(settings.data_dir / 'glassmail.db')
        self.ai, self.outbound, self.log = ai_module, outbound_module, log
        self._purged_at = 0
        self.purge()

    def purge(self):
        """Old drafts hold e-mail text: delete them after GLASSMAIL_KEEP_DAYS (at most hourly)."""
        if time.time() - self._purged_at < 3600:
            return
        self._purged_at = time.time()
        self.store.purge(self.settings.keep_days * 86400)

    def handle(self, method, path, headers, body):
        if method == 'OPTIONS':
            return 204, {}
        auth = headers.get('Authorization', '')
        device = self.store.device_for_token(auth[7:] if auth.startswith('Bearer ') else '')
        if not path.startswith('/api/'):
            raise ApiError(404, 'not_found', '没有这个接口')
        if not device:
            raise ApiError(401, 'unauthorized', '眼镜没有授权，请重新安装并配置 token')
        if method == 'GET' and path == '/api/contacts':
            # Names only: the glasses show them so the user can pick a recipient.
            return 200, {'contacts': list(load_contacts(self.settings.contacts_file))}
        if method == 'GET' and path == '/api/health':
            s = self.settings
            return 200, {'ok': True, 'version': __version__, 'device': device['name'], 'dry_run': s.dry_run,
                         'demo_drafter': s.demo_drafter, 'server_asr': s.asr_ready, 'telegram': s.telegram_ready}
        if method != 'POST':
            raise ApiError(405, 'method', '方法不对')
        try:
            data = json.loads(body or b'{}')
        except ValueError:
            data = None
        if not isinstance(data, dict):
            raise ApiError(400, 'bad_json', '请求格式不对')
        if path == '/api/draft':
            return 200, self.draft(device, data)
        if path == '/api/send':
            return 200, self.send(device, data)
        if path == '/api/cancel':
            self.store.cancel_draft(str(data.get('draft_id', '')), device['id'])
            return 200, {'cancelled': True}
        raise ApiError(404, 'not_found', '没有这个接口')

    def draft(self, device, data):
        self.purge()
        contacts = load_contacts(self.settings.contacts_file)
        text = data.get('text')
        audio = data.get('pcm_base64')
        picked = data.get('contact')
        if picked is not None and (not isinstance(picked, str) or picked not in contacts):
            raise ApiError(400, 'unknown_contact', '通讯录里没有这个人')
        try:
            if isinstance(audio, str) and audio:
                if len(audio) > 700_000:
                    raise ApiError(413, 'too_long', '录音太长了，15 秒以内')
                try:
                    pcm = base64.b64decode(audio, validate=True)
                except (binascii.Error, ValueError):
                    raise ApiError(400, 'bad_audio', '录音数据损坏')
                if len(pcm) < 9600 or len(pcm) % 2:
                    raise ApiError(400, 'too_short', '录音太短，请再说一次')
                text = self.ai.transcribe(self.settings, pcm, list(contacts))
            if not isinstance(text, str) or not text.strip():
                raise ApiError(400, 'empty', '没有内容')
            text = text.strip()[:1000]
            result = self.ai.draft(self.settings, text, contacts, picked)
        except ai.NoContact as e:
            raise ApiError(422, 'no_contact', str(e))
        except ai.AIError as e:
            raise ApiError(422, 'ai', str(e))
        to_email = contacts[result['contact']]
        draft_id = self.store.save_draft(device['id'], text, result['contact'], to_email,
                                         result['subject'], result['body'])
        return {'draft_id': draft_id, 'transcript': text, 'contact': result['contact'], 'to_email': to_email,
                'subject': result['subject'], 'body': result['body'], 'dry_run': self.settings.dry_run}

    def send(self, device, data):
        s = self.settings
        draft, err = self.store.claim_for_send(str(data.get('draft_id', '')), device['id'],
                                               s.draft_ttl_seconds, s.max_sends_per_hour)
        if err:
            raise ApiError(ERRORS[err][0], err, ERRORS[err][1])
        msg = self.outbound.build_message(s, draft['to_email'], draft['contact'], draft['subject'], draft['body'])
        try:
            ref = self.outbound.send_mail(s, msg)
        except outbound.SendError as e:
            self.store.finish_send(draft['id'], False, str(e))
            raise ApiError(502, 'send_failed', str(e))
        self.store.finish_send(draft['id'], True, ref=ref)
        prefix = '[演示，未真正发送] ' if s.dry_run else ''
        notified = self.outbound.notify_telegram(
            s, f"{prefix}📧 已发给 {draft['contact']} <{draft['to_email']}>\n主题：{draft['subject']}\n\n{draft['body']}")
        return {'sent': True, 'dry_run': s.dry_run, 'ref': ref, 'telegram': notified}


def make_handler(app):
    class Handler(BaseHTTPRequestHandler):
        server_version = 'GlassMail'

        def log_message(self, *_):
            pass  # requests are logged below without bodies or tokens

        def _run(self, method):
            started = time.time()
            status, payload = 500, {'error': 'internal', 'message': '服务器出错了'}
            try:
                try:
                    length = int(self.headers.get('Content-Length') or 0)
                    if length < 0:
                        raise ValueError
                except ValueError:
                    raise ApiError(400, 'bad_length', '请求格式不对') from None
                if length > MAX_BODY:
                    raise ApiError(413, 'too_large', '请求太大')
                body = self.rfile.read(length) if length else b''
                status, payload = app.handle(method, self.path.split('?')[0], self.headers, body)
            except ApiError as e:
                status, payload = e.status, {'error': e.code, 'message': e.message}
            except Exception as e:  # never leak internals to the client
                app.log(f'internal error: {type(e).__name__}')
            data = b'' if status == 204 else json.dumps(payload, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Access-Control-Allow-Headers', 'Authorization, Content-Type')
            self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
            if data:
                self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            app.log(f'{method} {self.path.split("?")[0]} {status} {int((time.time() - started) * 1000)}ms')

        def do_GET(self):
            self._run('GET')

        def do_POST(self):
            self._run('POST')

        def do_OPTIONS(self):
            self._run('OPTIONS')

    return Handler


def serve(app, host, port):
    httpd = ThreadingHTTPServer((host, port), make_handler(app))
    s = app.settings
    app.log(f'GlassMail {__version__} listening on http://{host}:{port}  '
            f'({"演示发送：只写入 data/outbox" if s.dry_run else "真实发送"}；'
            f'{"演示起草：未配置 AI 模型" if s.demo_drafter else "AI 起草：" + s.ai_chat_model}；'
            f'服务器语音识别{"：" + s.asr_model if s.asr_ready else "未配置（用眼镜自带）"}；'
            f'Telegram {"已配置" if s.telegram_ready else "未配置"})')
    httpd.serve_forever()
