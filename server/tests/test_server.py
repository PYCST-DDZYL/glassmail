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

    def draft(self, s, text, contacts):
        return ai.demo_draft(text, list(contacts))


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
            return e.code, json.loads(e.read())

    def test_rejects_wrong_token(self):
        status, body = self.call('/api/health', token='gm_wrong')
        self.assertEqual(status, 401)
        self.assertNotIn(self.token, json.dumps(body))

    def test_health_reports_modes(self):
        status, body = self.call('/api/health')
        self.assertEqual((status, body['device'], body['dry_run'], body['demo_drafter']),
                         (200, 'test-glasses', True, True))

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
        self.assertEqual((status, body['error']), (422, 'ai'))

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


class DraftNormalizeTest(unittest.TestCase):
    def test_ai_result_must_use_a_known_contact(self):
        with self.assertRaises(ai.AIError):
            ai.normalize({'contact': 'evil@x.com', 'subject': 'a', 'body': 'b'}, ['张三'])
        self.assertEqual(ai.normalize({'contact': '张三', 'subject': 's', 'body': 'b'}, ['张三'])['contact'], '张三')

    def test_ai_problem_is_shown(self):
        with self.assertRaisesRegex(ai.AIError, '没说'):
            ai.normalize({'problem': '没说要发什么'}, ['张三'])

    def test_wav_header(self):
        wav = ai.wav_from_pcm16(b'\0\0' * 100)
        self.assertEqual((wav[:4], wav[8:12], len(wav)), (b'RIFF', b'WAVE', 244))


if __name__ == '__main__':
    unittest.main()
