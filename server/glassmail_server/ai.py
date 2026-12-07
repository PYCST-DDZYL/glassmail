"""Speech-to-text and e-mail drafting.

Uses any OpenAI-compatible API (OpenAI, DashScope compatible mode, etc.):
  POST {AI_BASE_URL}/audio/transcriptions   (speech -> text)
  POST {AI_BASE_URL}/chat/completions       (text -> structured draft)
Without AI_API_KEY a tiny rule-based demo drafter is used so the whole flow can
be tried end-to-end; it cannot transcribe audio.
"""
import json
import re
import struct
import urllib.error
import urllib.request
import uuid


class AIError(Exception):
    """Message is safe to show on the glasses."""


def wav_from_pcm16(pcm, rate=16000):
    header = b'RIFF' + struct.pack('<I', 36 + len(pcm)) + b'WAVEfmt ' + struct.pack(
        '<IHHIIHH', 16, 1, 1, rate, rate * 2, 2, 16) + b'data' + struct.pack('<I', len(pcm))
    return header + pcm


def _post(url, key, body, content_type, timeout=60):
    req = urllib.request.Request(url, data=body, method='POST', headers={
        'Authorization': 'Bearer ' + key, 'Content-Type': content_type})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        raise AIError(f'AI 服务返回 HTTP {e.code}') from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise AIError('连不上 AI 服务') from None
    except ValueError:
        raise AIError('AI 服务返回格式不对') from None


def transcribe(settings, pcm, contact_names):
    if settings.demo_drafter:
        raise AIError('服务器还没配置 AI_API_KEY，暂时不能识别语音')
    if not settings.ai_transcribe_model:
        raise AIError('服务器没配置 AI_TRANSCRIBE_MODEL')
    boundary = 'gm' + uuid.uuid4().hex
    fields = {'model': settings.ai_transcribe_model, 'response_format': 'json',
              # Names in the prompt help the recogniser spell contacts correctly.
              'prompt': '通讯录：' + '、'.join(contact_names)}
    parts = []
    for name, value in fields.items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="note.wav"\r\n'
                 'Content-Type: audio/wav\r\n\r\n'.encode() + wav_from_pcm16(pcm) + b'\r\n')
    parts.append(f'--{boundary}--\r\n'.encode())
    data = _post(settings.ai_base_url + '/audio/transcriptions', settings.ai_api_key, b''.join(parts),
                 'multipart/form-data; boundary=' + boundary)
    text = (data.get('text') or '').strip()
    if not text:
        raise AIError('没听清，请再说一次')
    return text


SYSTEM_PROMPT = """你把用户对着眼镜说的一句话整理成一封要发出去的邮件。
只输出一个 JSON 对象，键为：
  contact: 收件人，必须是通讯录里的一个名字，原样照抄；对不上就填 null
  subject: 简短主题（不超过 30 个字）
  body: 邮件正文，语气自然得体，保留用户要表达的全部信息，不编造事实；{signature}
  problem: 如果没说清给谁发或发什么，用一句话说明缺什么；否则填 null
正文用用户说话的语言。"""


def draft(settings, text, contacts):
    names = list(contacts)
    if settings.demo_drafter:
        return demo_draft(text, names)
    if not settings.ai_chat_model:
        raise AIError('服务器没配置 AI_CHAT_MODEL')
    signature = f'结尾署名「{settings.mail_from_name}」' if settings.mail_from_name else '结尾不要署名'
    body = json.dumps({
        'model': settings.ai_chat_model,
        'response_format': {'type': 'json_object'},
        'messages': [
            {'role': 'system', 'content': SYSTEM_PROMPT.format(signature=signature)},
            {'role': 'user', 'content': '通讯录：' + json.dumps(names, ensure_ascii=False) + '\n用户说：' + text},
        ],
    }).encode()
    data = _post(settings.ai_base_url + '/chat/completions', settings.ai_api_key, body, 'application/json')
    try:
        result = json.loads(data['choices'][0]['message']['content'])
    except (KeyError, IndexError, TypeError, ValueError):
        raise AIError('AI 起草结果格式不对，请再说一次') from None
    return normalize(result, names)


def normalize(result, names):
    if not isinstance(result, dict):
        raise AIError('AI 起草结果格式不对，请再说一次')
    if result.get('problem'):
        raise AIError(str(result['problem'])[:120])
    contact = result.get('contact')
    if contact not in names:
        raise AIError('通讯录里没找到收件人，请说通讯录里的名字')
    subject = str(result.get('subject') or '').strip()[:80]
    body = str(result.get('body') or '').strip()[:5000]
    if not subject or not body:
        raise AIError('没听清要发什么内容，请再说一次')
    return {'contact': contact, 'subject': subject, 'body': body}


_DEMO = re.compile(r'(?:给|发给|跟)?\s*(?P<who>.+?)\s*发(?:一)?(?:封|个|条)?(?:邮件|email|Email|邮箱)[，,：:。\s]*'
                   r'(?:说|内容是|告诉(?:他|她|对方))?[，,：:\s]*(?P<what>.+)', re.S)


def demo_draft(text, names):
    """Rule-based stand-in for the AI, only for trying the flow without a key."""
    hits = [n for n in names if n in text]
    m = _DEMO.search(text)
    what = (m.group('what') if m else '').strip(' 。.')
    if not hits:
        raise AIError('通讯录里没找到收件人（演示模式只认通讯录里的原名）')
    if not what:
        raise AIError('演示模式：请按「给张三发邮件，说……」的格式说')
    contact = max(hits, key=len)
    subject = what if len(what) <= 20 else what[:20] + '…'
    return {'contact': contact, 'subject': subject, 'body': f'{contact}，你好：\n\n{what}。\n'}
