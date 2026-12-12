import base64
import json
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from dataclasses import replace
from http.server import ThreadingHTTPServer
from pathlib import Path

from glassmail_server import ai, outbound
from glassmail_server.app import App, make_handler
from glassmail_server.config import Settings


def settings(tmp, **kw):
    base = Settings(data_dir=Path(tmp), contacts_file=Path(tmp) / 'contacts.json', dry_run=True,
                    ai_base_url='https://ai.invalid/v1', ai_api_key='', ai_chat_model='', ai_transcribe_model='',
                    smtp_host='', smtp_port=465, smtp_user='', smtp_password='', mail_from='me@example.com',
                    mail_from_name='我', telegram_bot_token='', telegram_chat_id='',
                    max_sends_per_hour=3, draft_ttl_seconds=900)
    return replace(base, **kw)


class FakeAI:
    AIError = ai.AIError

    def __init__(self):
        self.transcribed = []

    def transcribe(self, s, pcm, names):
        self.transcribed.append(len(pcm))
        return '给张三发邮件，说明天的会改到下午三点'

    def draft(self, s, text, contacts, contact=None):
        return ai.demo_draft(text, list(contacts), contact)


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        tmp = self.tmp.name
        (Path(tmp) / 'contacts.json').write_text(json.dumps({'张三': 'zhangsan@example.com', '_说明': 'x'}),
                                                 encoding='utf-8')
        self.notes = []
        fake_out = type('O', (), {
            'build_message': staticmethod(outbound.build_message),
            'send_mail': staticmethod(outbound.send_mail),
            'notify_telegram': staticmethod(lambda s, text: self.notes.append(text) or True),
        })
        self.ai = FakeAI()
        self.app = App(settings(tmp), ai_module=self.ai, outbound_module=fake_out, log=lambda *_: None)
        _, self.token = self.app.store.add_device('test-glasses')
        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), make_handler(self.app))
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.url = f'http://127.0.0.1:{self.httpd.server_address[1]}'

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.app.store.db.close()
        self.tmp.cleanup()

    def call(self, path, body=None, token=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.url + path, data=data, method='POST' if data else 'GET',
                                     headers={'Authorization': 'Bearer ' + (token or self.token),
                                              'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.loads(e.read())

    def test_rejects_wrong_token(self):
        status, body = self.call('/api/health', token='gm_wrong')
        self.assertEqual(status, 401)
        self.assertNotIn(self.token, json.dumps(body))

    def test_health_reports_modes(self):
        status, body = self.call('/api/health')
        self.assertEqual((status, body['device'], body['dry_run'], body['demo_drafter']),
                         (200, 'test-glasses', True, True))
        self.assertRegex(body['version'], r'^\d+\.\d+\.\d+$')

    def test_text_draft_then_send_once_writes_outbox_and_logs(self):
        status, d = self.call('/api/draft', {'text': '给张三发邮件，说明天的会改到下午三点'})
        self.assertEqual(status, 200)
        self.assertEqual((d['contact'], d['to_email']), ('张三', 'zhangsan@example.com'))
        self.assertIn('下午三点', d['body'])
        status, s = self.call('/api/send', {'draft_id': d['draft_id']})
        self.assertEqual((status, s['sent'], s['dry_run']), (200, True, True))
        eml = list((Path(self.tmp.name) / 'outbox').glob('*.eml'))
        self.assertEqual(len(eml), 1)
        self.assertIn('zhangsan@example.com', eml[0].read_text(encoding='utf-8', errors='replace'))
        self.assertEqual(len(self.notes), 1)
        self.assertIn('未真正发送', self.notes[0])
        status, again = self.call('/api/send', {'draft_id': d['draft_id']})
        self.assertEqual((status, again['error']), (409, 'draft_already_used'))

    def test_audio_is_transcribed_before_drafting(self):
        pcm = b'\x01\x00' * 16000
        status, d = self.call('/api/draft', {'pcm_base64': base64.b64encode(pcm).decode()})
        self.assertEqual(status, 200)
        self.assertEqual(self.ai.transcribed, [len(pcm)])
        self.assertEqual(d['contact'], '张三')

    def test_short_or_corrupt_audio_rejected(self):
        self.assertEqual(self.call('/api/draft', {'pcm_base64': base64.b64encode(b'\0\0' * 10).decode()})[0], 400)
        self.assertEqual(self.call('/api/draft', {'pcm_base64': '!!!notbase64'})[0], 400)

    def test_unknown_contact_is_refused(self):
        status, body = self.call('/api/draft', {'text': '给王五发邮件，说你好'})
        self.assertEqual((status, body['error']), (422, 'no_contact'))

    def test_contact_list_and_picked_recipient(self):
        status, body = self.call('/api/contacts')
        self.assertEqual((status, body), (200, {'contacts': ['张三']}))  # names only, no addresses
        status, body = self.call('/api/draft', {'text': '你好你好，发送邮件测试', 'contact': '张三'})
        self.assertEqual(status, 200)
        self.assertEqual((body['contact'], body['to_email']), ('张三', 'zhangsan@example.com'))
        for bad in ('王五', 'zhangsan@example.com', 3):
            status, body = self.call('/api/draft', {'text': '发邮件说你好', 'contact': bad})
            self.assertEqual((status, body['error']), (400, 'unknown_contact'))

    def test_other_device_cannot_send_my_draft(self):
        _, d = self.call('/api/draft', {'text': '给张三发邮件，说你好'})
        _, other = self.app.store.add_device('other')
        status, body = self.call('/api/send', {'draft_id': d['draft_id']}, token=other)
        self.assertEqual((status, body['error']), (404, 'draft_not_found'))

    def test_cancelled_and_expired_drafts_are_not_sent(self):
        _, d = self.call('/api/draft', {'text': '给张三发邮件，说你好'})
        self.call('/api/cancel', {'draft_id': d['draft_id']})
        self.assertEqual(self.call('/api/send', {'draft_id': d['draft_id']})[0], 409)
        _, d2 = self.call('/api/draft', {'text': '给张三发邮件，说你好'})
        self.app.store.db.execute('UPDATE drafts SET created_at=? WHERE id=?', (time.time() - 10000, d2['draft_id']))
        self.assertEqual(self.call('/api/send', {'draft_id': d2['draft_id']})[1]['error'], 'draft_expired')

    def test_hourly_send_limit(self):
        for _ in range(3):
            _, d = self.call('/api/draft', {'text': '给张三发邮件，说你好'})
            self.assertEqual(self.call('/api/send', {'draft_id': d['draft_id']})[0], 200)
        _, d = self.call('/api/draft', {'text': '给张三发邮件，说你好'})
        self.assertEqual(self.call('/api/send', {'draft_id': d['draft_id']})[1]['error'], 'rate_limited')

    def test_token_is_stored_hashed(self):
        rows = self.app.store.db.execute('SELECT token_hash FROM devices').fetchall()
        self.assertTrue(all(self.token not in r[0] for r in rows))

    def test_malformed_requests_get_400_not_500(self):
        for body in (b'[1, 2]', b'"text"', b'{not json'):
            req = urllib.request.Request(self.url + '/api/draft', data=body, method='POST',
                                         headers={'Authorization': 'Bearer ' + self.token})
            with self.assertRaises(urllib.error.HTTPError) as cm:
                urllib.request.urlopen(req)
            self.assertEqual(cm.exception.code, 400)
            cm.exception.close()

    def test_history_has_no_mail_text_and_marks_demo_sends(self):
        _, d = self.call('/api/draft', {'text': '给张三发邮件，说明天的会改到下午三点'})
        self.call('/api/send', {'draft_id': d['draft_id']})
        self.call('/api/draft', {'text': '给张三发邮件，说你好'})
        rows = self.app.store.history()
        self.assertEqual([r['status'] for r in rows], ['draft', 'sent'])
        self.assertTrue(rows[1]['ref'].startswith('dry-run:'))
        self.assertEqual(rows[1]['device'], 'test-glasses')
        self.assertFalse({'body', 'transcript'} & set(rows[0]))

    def test_old_drafts_are_purged(self):
        _, old = self.call('/api/draft', {'text': '给张三发邮件，说你好'})
        _, new = self.call('/api/draft', {'text': '给张三发邮件，说你好'})
        self.app.store.db.execute('UPDATE drafts SET created_at=? WHERE id=?', (time.time() - 8 * 86400, old['draft_id']))
        self.assertEqual(self.app.store.purge(7 * 86400), 1)
        ids = [r[0] for r in self.app.store.db.execute('SELECT id FROM drafts')]
        self.assertEqual(ids, [new['draft_id']])

    def test_database_from_0_1_is_upgraded(self):
        from glassmail_server.store import Store
        path = Path(self.tmp.name) / 'old.db'
        import sqlite3
        db = sqlite3.connect(path)
        db.executescript(
            'CREATE TABLE drafts(id TEXT PRIMARY KEY, device_id TEXT NOT NULL, transcript TEXT NOT NULL,'
            ' contact TEXT NOT NULL, to_email TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,'
            ' status TEXT NOT NULL, created_at REAL NOT NULL, sent_at REAL, error TEXT);')
        db.close()
        store = Store(path)
        draft_id = store.save_draft('dev', 't', '张三', 'z@example.com', 's', 'b')
        store.claim_for_send(draft_id, 'dev', 900, 10)
        store.finish_send(draft_id, True, ref='<x@y>')
        self.assertEqual(store.history()[0]['ref'], '<x@y>')
        store.db.close()


class DraftNormalizeTest(unittest.TestCase):
    def test_ai_result_must_use_a_known_contact(self):
        with self.assertRaises(ai.AIError):
            ai.normalize({'contact': 'evil@x.com', 'subject': 'a', 'body': 'b'}, ['张三'])
        self.assertEqual(ai.normalize({'contact': '张三', 'subject': 's', 'body': 'b'}, ['张三'])['contact'], '张三')

    def test_ai_problem_is_shown(self):
        with self.assertRaisesRegex(ai.AIError, '没说'):
            ai.normalize({'contact': '张三', 'problem': '没说要发什么', 'body': '编出来的正文'}, ['张三'])
        with self.assertRaises(ai.NoContact):
            ai.normalize({'problem': '未指定收件人'}, ['张三'])
        # once the user picked the recipient, "didn't say who" is no longer a problem
        self.assertEqual(ai.normalize({'contact': None, 'problem': '未指定收件人', 'body': '测试'}, ['张三'],
                                      fixed='张三')['contact'], '张三')

    def test_wav_header(self):
        wav = ai.wav_from_pcm16(b'\0\0' * 100)
        self.assertEqual((wav[:4], wav[8:12], len(wav)), (b'RIFF', b'WAVE', 244))


class _Stub:
    """Local OpenAI-compatible stub; records requests and replays canned replies."""
    def __init__(self, replies):
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        self.requests, self.replies = [], list(replies)
        stub = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers['Content-Length']))
                stub.requests.append((self.path, dict(self.headers), body))
                status, payload = stub.replies.pop(0)
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), H)
        self.url = f'http://127.0.0.1:{self.httpd.server_port}/v1'
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def chat_reply(content):
    return 200, {'choices': [{'message': {'content': content}}]}


class AIClientTest(unittest.TestCase):
    CONTACTS = {'张三': 'zhangsan@example.com', '李四': 'lisi@example.com'}

    def run_stub(self, replies, **kw):
        stub = _Stub(replies)
        self.addCleanup(stub.close)
        tmp = tempfile.mkdtemp()
        return stub, settings(tmp, ai_base_url=stub.url, ai_chat_model='m', asr_base_url=stub.url, **kw)

    def test_local_model_needs_no_key_and_messy_reply_is_parsed(self):
        reply = '<think>想一想</think>好的：\n```json\n{"contact": "张三 <zhangsan@example.com>", "subject": "改时间", "body": "明天三点", "problem": "null"}\n```'
        stub, s = self.run_stub([chat_reply(reply)])
        self.assertFalse(s.demo_drafter)
        result = ai.draft(s, '给张三发邮件', self.CONTACTS)
        self.assertEqual(result, {'contact': '张三', 'subject': '改时间', 'body': '明天三点'})
        path, headers, body = stub.requests[0]
        self.assertEqual(path, '/v1/chat/completions')
        self.assertNotIn('Authorization', headers)
        self.assertEqual(json.loads(body)['response_format'], {'type': 'json_object'})

    def test_picked_recipient_is_told_to_the_model(self):
        stub, s = self.run_stub([chat_reply('{"contact": null, "subject": "测试", "body": "发送邮件测试"}')])
        result = ai.draft(s, '你好你好，发送邮件测试', self.CONTACTS, '李四')
        self.assertEqual(result['contact'], '李四')
        prompt = json.loads(stub.requests[0][2])['messages'][1]['content']
        self.assertIn('收件人已选定：李四', prompt)
        self.assertNotIn('张三', prompt)

    def test_json_mode_rejected_is_retried_without_it(self):
        stub, s = self.run_stub([(400, {'error': 'no json mode'}),
                                 chat_reply('{"contact": "lisi@example.com", "subject": "", "body": "你好"}')],
                                ai_chat_extra={'reasoning_effort': 'none'})
        result = ai.draft(s, '给李四发邮件说你好', self.CONTACTS)
        self.assertEqual((result['contact'], result['subject']), ('李四', '你好'))
        second = json.loads(stub.requests[1][2])
        self.assertNotIn('response_format', second)
        self.assertEqual(second['reasoning_effort'], 'none')

    def test_remote_service_without_key_falls_back_to_demo(self):
        s = settings(tempfile.mkdtemp(), ai_base_url='https://api.example.com/v1', ai_chat_model='m')
        self.assertTrue(s.demo_drafter)
        self.assertFalse(s.asr_ready)

    def test_bad_key_message(self):
        stub, s = self.run_stub([(401, {})], ai_api_key='k')
        with self.assertRaisesRegex(ai.AIError, 'Key'):
            ai.draft(s, '给张三发邮件说你好', self.CONTACTS)
        self.assertEqual(stub.requests[0][1]['Authorization'], 'Bearer k')

    def test_openai_style_transcription(self):
        stub, s = self.run_stub([(200, {'text': ' 给张三发邮件 '})], asr_model='whisper-small', asr_language='zh')
        self.assertEqual(ai.transcribe(s, b'\0\0' * 8000, ['张三']), '给张三发邮件')
        path, headers, body = stub.requests[0]
        self.assertEqual(path, '/v1/audio/transcriptions')
        self.assertIn('multipart/form-data', headers['Content-Type'])
        self.assertIn('通讯录：张三'.encode(), body)
        self.assertIn(b'name="language"\r\n\r\nzh', body)
        self.assertIn(b'RIFF', body)

    def test_qwen_style_transcription(self):
        stub, s = self.run_stub([chat_reply([{'text': '给李四发邮件'}])], asr_model='qwen3-asr-flash')
        self.assertEqual(ai.asr_style(s), 'chat')
        self.assertEqual(ai.transcribe(s, b'\0\0' * 8000, ['李四']), '给李四发邮件')
        sent = json.loads(stub.requests[0][2])
        audio = sent['messages'][1]['content'][0]
        self.assertEqual(audio['type'], 'input_audio')
        self.assertTrue(audio['input_audio']['data'].startswith('data:audio/wav;base64,UklGR'))

    def test_transcription_not_configured(self):
        with self.assertRaisesRegex(ai.AIError, '眼镜自带'):
            ai.transcribe(settings(tempfile.mkdtemp()), b'\0\0' * 8000, [])

    def test_extract_json_and_contact_matching(self):
        self.assertEqual(ai.extract_json('前言 {不是json} 然后 {"a": 1}'), {'a': 1})
        with self.assertRaises(ai.AIError):
            ai.extract_json('no json here')
        names = ['张三', '张三丰']
        self.assertEqual(ai.match_contact('张三丰', names), '张三丰')
        self.assertIsNone(ai.match_contact('给张三和张三丰', names))
        self.assertIsNone(ai.match_contact('王五', names))
        self.assertIsNone(ai.match_contact('null', names))


class WizardTest(unittest.TestCase):
    def test_wizard_writes_env_keeps_comments_and_never_prints_secrets(self):
        from glassmail_server import wizard
        tmp = Path(tempfile.mkdtemp())
        template = tmp / 'tpl'
        template.write_text('# comment\nAI_BASE_URL=https://api.openai.com/v1\nSMTP_PASSWORD=\nGLASSMAIL_DRY_RUN=1\n', encoding='utf-8')
        answers = iter(['1', '', '',            # Ollama, default address, default model
                        '',                     # no server ASR
                        '1', '', '', 'me@gmail.com', '', '我',  # Gmail
                        'n',                    # no Telegram
                        '张三', 'z@example.com', '王五', 'not-an-email', '',  # contacts
                        ''])                    # stay in dry-run
        said = []
        w = wizard.Wizard(ask=lambda q: next(answers), ask_secret=lambda q: 'super-secret-pass',
                          say=said.append, env_file=tmp / '.env', server_dir=tmp)
        w.ollama_models = lambda: ['qwen3.5:4b']
        orig = wizard.TEMPLATE
        wizard.TEMPLATE = template
        try:
            w.run()
            env = wizard.read_env(tmp / '.env')
        finally:
            wizard.TEMPLATE = orig
        self.assertTrue((tmp / '.env').read_text(encoding='utf-8').startswith('# comment\n'))
        self.assertEqual(env['AI_BASE_URL'], 'http://127.0.0.1:11434/v1')
        self.assertEqual(env['AI_CHAT_MODEL'], 'qwen3.5:4b')
        self.assertEqual(json.loads(env['AI_CHAT_EXTRA']), {'reasoning_effort': 'none'})
        self.assertEqual((env['SMTP_HOST'], env['SMTP_PORT'], env['MAIL_FROM']), ('smtp.gmail.com', '465', 'me@gmail.com'))
        self.assertEqual(env['SMTP_PASSWORD'], 'super-secret-pass')
        self.assertEqual(env['GLASSMAIL_DRY_RUN'], '1')
        self.assertNotIn('super-secret-pass', '\n'.join(map(str, said)))
        contacts = json.loads((tmp / 'contacts.json').read_text(encoding='utf-8'))
        self.assertEqual(contacts, {'张三': 'z@example.com'})

    def test_enter_keeps_an_existing_secret(self):
        from glassmail_server import wizard
        tmp = Path(tempfile.mkdtemp())
        (tmp / '.env').write_text('SMTP_PASSWORD=old\n', encoding='utf-8')
        w = wizard.Wizard(ask=lambda q: '', ask_secret=lambda q: '', say=lambda *_: None, env_file=tmp / '.env', server_dir=tmp)
        w.secret('SMTP_PASSWORD', 'pw')
        wizard.write_env(tmp / '.env', w.new)
        self.assertEqual(wizard.read_env(tmp / '.env')['SMTP_PASSWORD'], 'old')


if __name__ == '__main__':
    unittest.main()
