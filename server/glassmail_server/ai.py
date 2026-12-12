"""Speech-to-text and e-mail drafting.

Works with any OpenAI-compatible service, including a local one (Ollama,
llama.cpp, a local Whisper server) that needs no key:
  drafting:       POST {AI_BASE_URL}/chat/completions
  transcription:  POST {ASR_BASE_URL}/audio/transcriptions          (OpenAI, Whisper servers)
             or   POST {ASR_BASE_URL}/chat/completions + input_audio (Qwen3-ASR style)
Transcription is only needed when the glasses send audio; by default the glasses
recognise speech themselves and send text.
Without a chat model a tiny rule-based demo drafter is used so the whole flow can
be tried end-to-end.
"""
import base64
import json
import re
import struct
import urllib.error
import urllib.request
import uuid


class AIError(Exception):
    """Message is safe to show on the glasses."""


class NoContact(AIError):
    """The recipient was not said or is not in the contact list; the glasses let the user pick one."""


class _HTTPError(AIError):
    def __init__(self, status):
        super().__init__({401: 'AI Key 不对或已失效', 403: 'AI Key 没有权限用这个模型',
                          404: 'AI 接口地址或模型名不对', 429: 'AI 服务额度或频率超限'}.get(status, f'AI 服务返回 HTTP {status}'))
        self.status = status


def wav_from_pcm16(pcm, rate=16000):
    header = b'RIFF' + struct.pack('<I', 36 + len(pcm)) + b'WAVEfmt ' + struct.pack(
        '<IHHIIHH', 16, 1, 1, rate, rate * 2, 2, 16) + b'data' + struct.pack('<I', len(pcm))
    return header + pcm


def _post(url, key, body, content_type, timeout):
    headers = {'Content-Type': content_type}
    if key:  # local servers need none
        headers['Authorization'] = 'Bearer ' + key
    req = urllib.request.Request(url, data=body, method='POST', headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        e.close()
        raise _HTTPError(e.code) from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise AIError('连不上 AI 服务或超时') from None
    except ValueError:
        raise AIError('AI 服务返回格式不对') from None


def _message_text(data):
    """The assistant text of a chat completion, whatever shape it comes in."""
    try:
        content = data['choices'][0]['message']['content']
    except (KeyError, IndexError, TypeError):
        raise AIError('AI 服务返回格式不对') from None
    if isinstance(content, list):  # some providers return content parts
        content = ''.join(p.get('text', '') for p in content if isinstance(p, dict))
    return content if isinstance(content, str) else ''


# ---- speech to text ------------------------------------------------------

def asr_style(settings):
    style = settings.asr_style
    if style in ('openai', 'chat'):
        return style
    model = settings.asr_model.lower()
    return 'chat' if 'qwen' in model and 'asr' in model else 'openai'


def transcribe(settings, pcm, contact_names):
    if not settings.asr_ready:
        raise AIError('眼镜自带识别用不了，服务器也没配语音识别（.env 里的 ASR_MODEL）')
    hint = '通讯录：' + '、'.join(contact_names)  # helps spell contact names right
    wav = wav_from_pcm16(pcm)
    if asr_style(settings) == 'chat':
        body = json.dumps({'model': settings.asr_model, 'stream': False, 'messages': [
            {'role': 'system', 'content': [{'type': 'text', 'text': hint}]},
            {'role': 'user', 'content': [{'type': 'input_audio', 'input_audio': {
                'data': 'data:audio/wav;base64,' + base64.b64encode(wav).decode()}}]},
        ]}).encode()
        text = _message_text(_post(settings.asr_base_url + '/chat/completions', settings.asr_api_key, body,
                                   'application/json', settings.ai_timeout))
    else:
        boundary = 'gm' + uuid.uuid4().hex
        fields = {'model': settings.asr_model, 'response_format': 'json', 'prompt': hint}
        if settings.asr_language:
            fields['language'] = settings.asr_language
        parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
                 for k, v in fields.items()]
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="note.wav"\r\n'
                     'Content-Type: audio/wav\r\n\r\n'.encode() + wav + b'\r\n')
        parts.append(f'--{boundary}--\r\n'.encode())
        data = _post(settings.asr_base_url + '/audio/transcriptions', settings.asr_api_key, b''.join(parts),
                     'multipart/form-data; boundary=' + boundary, settings.ai_timeout)
        text = data.get('text') if isinstance(data, dict) else ''
    text = (text or '').strip()
    if not text:
        raise AIError('没听清，请再说一次')
    return text


# ---- drafting --------------------------------------------------------------

SYSTEM_PROMPT = """你把用户对着眼镜说的一句话整理成一封要发出去的邮件。
只输出一个 JSON 对象，不要任何别的文字，键为：
  contact: 收件人，必须是通讯录里的一个名字，原样照抄；用户说的人不在通讯录里就填 null，不要猜
  subject: 简短主题（不超过 30 个字）
  body: 邮件正文。只用用户说出的信息，语气自然得体，不添加用户没说的事实、时间、地点；{signature}
  problem: 用户没说给谁发、或没说要发什么内容时，用一句话说明缺什么，并把 body 填 null；否则填 null
邮件语言跟用户说话的语言一致：用户说英文就写英文，说中文就写中文。"""


def extract_json(text):
    """First JSON object in a model reply; tolerates <think> blocks, code fences and chatter."""
    text = re.sub(r'<think>.*?</think>', '', text or '', flags=re.S)
    decoder = json.JSONDecoder()
    for m in re.finditer(r'\{', text):
        try:
            obj, _ = decoder.raw_decode(text, m.start())
        except ValueError:
            continue
        if isinstance(obj, dict):
            return obj
    raise AIError('AI 起草结果格式不对，请再说一次')


def draft(settings, text, contacts, contact=None):
    """`contact` is a recipient the user already picked on the glasses (a name in `contacts`)."""
    names = list(contacts)
    if settings.demo_drafter:
        return demo_draft(text, names, contact)
    signature = f'结尾署名「{settings.mail_from_name}」' if settings.mail_from_name else '结尾不要署名'
    request = {
        'model': settings.ai_chat_model,
        'stream': False,
        'temperature': 0.3,
        'response_format': {'type': 'json_object'},
        'messages': [
            {'role': 'system', 'content': SYSTEM_PROMPT.format(signature=signature)},
            {'role': 'user', 'content': ('收件人已选定：' + contact if contact else '通讯录：' + json.dumps(names, ensure_ascii=False))
                                        + '\n用户说：' + text},
        ],
        **settings.ai_chat_extra,
    }
    url = settings.ai_base_url + '/chat/completions'
    try:
        data = _post(url, settings.ai_api_key, json.dumps(request).encode(), 'application/json', settings.ai_timeout)
    except _HTTPError as e:
        if e.status != 400:
            raise
        request.pop('response_format', None)  # not every model supports JSON mode
        data = _post(url, settings.ai_api_key, json.dumps(request).encode(), 'application/json', settings.ai_timeout)
    return normalize(extract_json(_message_text(data)), names, contacts, contact)


_EMPTY = {'', 'null', 'none', 'no', '无', '没有', 'n/a'}


def _clean(value):
    if value is None:
        return ''
    value = str(value).strip()
    return '' if value.lower() in _EMPTY else value


def match_contact(value, names, contacts=None):
    value = _clean(value)
    if not value:
        return None
    if value in names:
        return value
    if contacts:  # the model answered with the address instead of the name
        by_mail = [n for n, mail in contacts.items() if mail.lower() == value.lower()]
        if len(by_mail) == 1:
            return by_mail[0]
    stripped = re.sub(r'\s*[<（(].*$', '', value).strip()  # "张三 <a@b.c>" / "张三（同事）"
    if stripped in names:
        return stripped
    inside = [n for n in names if n in value]
    return max(inside, key=len) if len(inside) == 1 else None


def normalize(result, names, contacts=None, fixed=None):
    if not isinstance(result, dict):
        raise AIError('AI 起草结果格式不对，请再说一次')
    contact = fixed or match_contact(result.get('contact'), names, contacts)
    subject = _clean(result.get('subject'))[:80]
    body = _clean(result.get('body'))[:5000]
    problem = _clean(result.get('problem'))
    if not contact:
        raise NoContact('没听出发给谁，请选收件人')
    if fixed and body:
        problem = ''  # "didn't say who" no longer applies once the user picked someone
    if problem or not body:  # a reported problem wins over a possibly made-up body
        raise AIError(problem[:120] if problem else '没听清要发什么内容，请再说一次')
    if not subject:
        subject = body.splitlines()[0][:20]
    return {'contact': contact, 'subject': subject, 'body': body}


_DEMO = re.compile(r'(?:给|发给|跟)?\s*(?P<who>.+?)\s*发(?:一)?(?:封|个|条)?(?:邮件|email|Email|邮箱)[，,：:。\s]*'
                   r'(?:说|内容是|告诉(?:他|她|对方))?[，,：:\s]*(?P<what>.+)', re.S)


def demo_draft(text, names, fixed=None):
    """Rule-based stand-in for the AI, only for trying the flow without a model."""
    hits = [fixed] if fixed else [n for n in names if n in text]
    m = _DEMO.search(text)
    what = (m.group('what') if m else '').strip(' 。.')
    if fixed and not what:
        what = text.strip(' 。.')  # recipient already picked: the whole sentence is the message
    if not hits:
        raise NoContact('没听出发给谁，请选收件人')
    if not what:
        raise AIError('演示模式：请按「给张三发邮件，说……」的格式说')
    contact = max(hits, key=len)
    subject = what if len(what) <= 20 else what[:20] + '…'
    return {'contact': contact, 'subject': subject, 'body': f'{contact}，你好：\n\n{what}。\n'}
