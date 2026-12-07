"""Interactive setup: `python -m glassmail_server setup`.

Asks a few questions and writes server/.env (and contacts.json, a device token).
Secrets are typed with hidden input, written only to .env, and never printed.
Press Enter to keep the value already in .env.
"""
import getpass
import json
import os
import re
import urllib.request
from pathlib import Path

from . import outbound
from .config import SERVER_DIR

ENV_FILE = SERVER_DIR / '.env'
TEMPLATE = SERVER_DIR / '.env.example'
SECRET_KEYS = {'AI_API_KEY', 'ASR_API_KEY', 'SMTP_PASSWORD', 'TELEGRAM_BOT_TOKEN'}
EMAIL = re.compile(r'^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$')

AI_PRESETS = {
    '1': ('本机开源模型（Ollama，免费，内容不出这台电脑）', 'http://127.0.0.1:11434/v1'),
    '2': ('OpenAI', 'https://api.openai.com/v1'),
    '3': ('千问（阿里云百炼，OpenAI 兼容模式）', ''),
    '4': ('其他 OpenAI 兼容服务', ''),
    '5': ('先不配，用演示起草器', None),
}
SMTP_PRESETS = {
    '1': ('Gmail（用「应用专用密码」）', 'smtp.gmail.com', '465'),
    '2': ('Outlook / Hotmail', 'smtp.office365.com', '587'),
    '3': ('QQ 邮箱（用「授权码」）', 'smtp.qq.com', '465'),
    '4': ('163 邮箱（用「授权码」）', 'smtp.163.com', '465'),
    '5': ('其他', '', '465'),
    '6': ('先不配（只能演示发送）', None, None),
}


def read_env(path):
    values = {}
    if path.is_file():
        for line in path.read_text(encoding='utf-8').splitlines():
            m = re.match(r'\s*([A-Z0-9_]+)\s*=(.*)$', line)
            if m:
                values[m.group(1)] = m.group(2).strip()
    return values


def write_env(path, updates, template=None):
    """Update KEY=value lines in place, keeping comments; append keys the file lacks."""
    source = path if path.is_file() else (template or TEMPLATE)
    lines = source.read_text(encoding='utf-8').splitlines() if source.is_file() else []
    left = dict(updates)
    out = []
    for line in lines:
        m = re.match(r'\s*([A-Z0-9_]+)\s*=', line)
        if m and m.group(1) in left:
            value = left.pop(m.group(1))
            out.append(f'{m.group(1)}={value}')
        else:
            out.append(line)
    out += [f'{k}={v}' for k, v in left.items()]
    for k, v in updates.items():
        if '\n' in v or '\r' in v:
            raise ValueError(f'{k} 不能包含换行')
    path.write_text('\n'.join(out) + '\n', encoding='utf-8', newline='\n')
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


class Wizard:
    def __init__(self, ask=input, ask_secret=getpass.getpass, say=print, env_file=ENV_FILE, server_dir=SERVER_DIR):
        self.ask_raw, self.ask_secret_raw, self.say = ask, ask_secret, say
        self.env_file, self.server_dir = env_file, server_dir
        self.old = read_env(env_file)
        self.new = {}

    # ---- prompts -------------------------------------------------------------
    def ask(self, question, default=''):
        shown = f' [{default}]' if default else ''
        answer = self.ask_raw(f'{question}{shown}: ').strip()
        return answer or default

    def choose(self, question, options, default='1'):
        self.say(question)
        for key, opt in options.items():
            self.say(f'  {key}. {opt[0]}')
        while True:
            answer = self.ask('选一个', default)
            if answer in options:
                return answer

    def secret(self, key, question):
        have = bool(self.old.get(key))
        hint = '（已填过，直接回车保留）' if have else ''
        value = self.ask_secret_raw(f'{question}{hint}（输入时不显示）: ').strip()
        if value:
            self.new[key] = value
        elif not have:
            self.new[key] = ''

    def value(self, key, question, default=''):
        self.new[key] = self.ask(question, self.old.get(key) or default)
        return self.new[key]

    # ---- sections ----------------------------------------------------------------
    def ai(self):
        self.say('\n== 1/4 起草邮件用的 AI ==')
        choice = self.choose('用哪个？', AI_PRESETS, '1' if self.ollama_models() else '2')
        name, base = AI_PRESETS[choice]
        if base is None:
            self.new.update({'AI_CHAT_MODEL': ''})
            return
        if choice == '3':
            self.say('百炼控制台里「OpenAI 兼容」的地址，形如 https://<工作空间>.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1')
        # A preset's own address wins over an old one from a different provider.
        self.new['AI_BASE_URL'] = self.ask('接口地址', base or self.old.get('AI_BASE_URL', '')).rstrip('/')
        self.new['AI_CHAT_EXTRA'] = ''
        if choice == '1':
            models = self.ollama_models()
            if models:
                self.say('本机已有模型：' + '、'.join(models))
            else:
                self.say('没检测到 Ollama 模型。先运行：ollama pull qwen3:4b（或其他中文好的模型）')
            self.value('AI_CHAT_MODEL', '模型名', models[0] if models else 'qwen3:4b')
            self.new['AI_API_KEY'] = ''
            # Small local models think slowly; switch thinking off for a snappy draft.
            self.new['AI_CHAT_EXTRA'] = self.old.get('AI_CHAT_EXTRA') or '{"reasoning_effort": "none"}'
        else:
            self.value('AI_CHAT_MODEL', '模型名（以服务商文档为准）')
            self.secret('AI_API_KEY', 'API Key')

    def asr(self):
        self.say('\n== 2/4 服务器语音识别（可选）==')
        self.say('默认用眼镜自带的语音识别，不需要这一步。只有眼镜识别用不了、或想更准时才配。')
        options = {'1': ('不用，眼镜自带就行',), '2': ('OpenAI 兼容的 /audio/transcriptions（OpenAI、本机 Whisper 服务）',),
                   '3': ('千问 Qwen3-ASR（百炼）',)}
        choice = self.choose('怎么识别？', options, '1')
        if choice == '1':
            self.new['ASR_MODEL'] = ''
            return
        same = self.ask('和起草用同一个服务和 Key？(y/n)', 'y').lower().startswith('y')
        if same:
            self.new['ASR_BASE_URL'] = ''
            self.new['ASR_API_KEY'] = ''
        else:
            self.value('ASR_BASE_URL', '识别接口地址', 'http://127.0.0.1:8000/v1')
            self.secret('ASR_API_KEY', '识别服务的 API Key（本机服务直接回车）')
        default = 'qwen3-asr-flash' if choice == '3' else ''
        self.value('ASR_MODEL', '识别模型名（以服务商文档为准）', default)
        self.new['ASR_STYLE'] = 'chat' if choice == '3' else 'openai'
        self.new['ASR_LANGUAGE'] = self.old.get('ASR_LANGUAGE') or ('zh' if choice == '2' else '')

    def smtp(self):
        self.say('\n== 3/4 发件邮箱 ==')
        choice = self.choose('用哪个邮箱发？', SMTP_PRESETS, '1')
        name, host, port = SMTP_PRESETS[choice]
        if host is None:
            return
        self.value('SMTP_HOST', 'SMTP 服务器', host)
        self.value('SMTP_PORT', 'SMTP 端口（465 或 587）', port)
        user = self.value('SMTP_USER', '邮箱账号')
        self.secret('SMTP_PASSWORD', '邮箱密码 / 应用专用密码 / 授权码')
        self.value('MAIL_FROM', '发件地址', user)
        self.value('MAIL_FROM_NAME', '署名（收件人看到的名字，可留空）')

    def telegram(self):
        self.say('\n== 4/4 Telegram 记录（可选）==')
        if not self.ask('每发一封邮件在 Telegram 记一条？(y/n)', 'y' if self.old.get('TELEGRAM_BOT_TOKEN') else 'n').lower().startswith('y'):
            return
        self.say('找 @BotFather 发 /newbot 拿到机器人 token。')
        self.secret('TELEGRAM_BOT_TOKEN', '机器人 token')
        token = self.new.get('TELEGRAM_BOT_TOKEN') or self.old.get('TELEGRAM_BOT_TOKEN', '')
        chat = self.old.get('TELEGRAM_CHAT_ID', '')
        if token and not chat:
            self.ask_raw('现在用你自己的 Telegram 给这个机器人随便发一句话，发完按回车')
            chat = self.find_chat_id(token)
        self.new['TELEGRAM_CHAT_ID'] = self.ask('chat id', chat)

    def find_chat_id(self, token):
        try:
            updates = outbound.telegram_call(token, 'getUpdates', {'limit': 20})
        except outbound.SendError as e:
            self.say('没取到：' + str(e))
            return ''
        chats = {}
        for u in updates or []:
            chat = (u.get('message') or {}).get('chat') or {}
            if chat.get('type') == 'private':
                chats[str(chat['id'])] = chat.get('first_name') or chat.get('username') or ''
        if len(chats) == 1:
            cid, who = next(iter(chats.items()))
            self.say(f'找到会话：{who}（{cid}）')
            return cid
        self.say('没找到唯一的私聊会话，请手动填 chat id。' if chats else '还没收到你的消息。')
        return ''

    def contacts(self):
        path = self.server_dir / 'contacts.json'
        if path.is_file():
            return
        self.say('\n== 通讯录 ==\n只能发给通讯录里的人。逐个输入，名字留空结束。')
        contacts = {}
        while True:
            name = self.ask('名字（说话时怎么叫他）')
            if not name:
                break
            email = self.ask('邮箱')
            if EMAIL.match(email):
                contacts[name] = email
            else:
                self.say('邮箱格式不对，跳过')
        if contacts:
            path.write_text(json.dumps(contacts, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
            self.say(f'已写入 {path.name}（{len(contacts)} 人）')
        else:
            self.say('没填联系人。之后可以照 contacts.example.json 自己写 contacts.json')

    def dry_run(self):
        real = self.old.get('GLASSMAIL_DRY_RUN', '1') == '0'
        if self.ask('\n真的发出邮件吗？先选 n，用演示模式试通再改 (y/n)', 'y' if real else 'n').lower().startswith('y'):
            self.new['GLASSMAIL_DRY_RUN'] = '0'
        else:
            self.new['GLASSMAIL_DRY_RUN'] = '1'

    @staticmethod
    def ollama_models():
        try:
            with urllib.request.urlopen('http://127.0.0.1:11434/api/tags', timeout=2) as resp:
                return [m['name'] for m in json.loads(resp.read()).get('models', [])]
        except Exception:
            return []

    def run(self):
        self.say(f'GlassMail 设置。密钥只写进 {self.env_file}，不会显示，也不会进 git。直接回车 = 保留原值。')
        self.ai()
        self.asr()
        self.smtp()
        self.telegram()
        self.contacts()
        self.dry_run()
        write_env(self.env_file, self.new)
        filled = sorted(k for k in self.new if k in SECRET_KEYS and self.new[k])
        self.say(f'\n已保存 {self.env_file.name}。' + (f'本次更新的密钥：{"、".join(filled)}（内容不显示）。' if filled else ''))
        self.say('下一步：python -m glassmail_server check   检查每一项能不能连通')
