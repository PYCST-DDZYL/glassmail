"""Settings come from environment variables (optionally a .env file).

Secrets (API keys, SMTP password, Telegram token) are only ever read here and
never logged or returned to clients.
"""
import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlparse

SERVER_DIR = Path(__file__).resolve().parents[1]


def load_dotenv(path):
    path = Path(path)
    if not path.is_file():
        return
    for line in path.read_text(encoding='utf-8').splitlines():
        line = line.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        key, value = line.split('=', 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def is_local_url(url):
    return (urlparse(url).hostname or '') in ('localhost', '127.0.0.1', '::1')


def _json_object(name):
    raw = os.environ.get(name, '').strip()
    if not raw:
        return {}
    try:
        value = json.loads(raw)
    except ValueError:
        raise SystemExit(f'{name} must be a JSON object')
    if not isinstance(value, dict):
        raise SystemExit(f'{name} must be a JSON object')
    return value


def _int(name, default):
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        raise SystemExit(f'{name} must be an integer')


@dataclass
class Settings:
    data_dir: Path
    contacts_file: Path
    dry_run: bool
    ai_base_url: str
    ai_api_key: str
    ai_chat_model: str
    ai_transcribe_model: str
    smtp_host: str
    smtp_port: int
    smtp_user: str
    smtp_password: str
    mail_from: str
    mail_from_name: str
    telegram_bot_token: str
    telegram_chat_id: str
    max_sends_per_hour: int
    draft_ttl_seconds: int
    # Server-side speech recognition, only used when the glasses send audio.
    asr_base_url: str = ''
    asr_api_key: str = ''
    asr_model: str = ''
    asr_style: str = 'auto'      # auto | openai | chat
    asr_language: str = ''
    ai_chat_extra: dict = field(default_factory=dict)  # extra request fields, e.g. {"reasoning_effort": "none"}
    ai_timeout: int = 45
    keep_days: int = 7           # drafts (with their text) are deleted after this many days

    @property
    def demo_drafter(self):
        """No usable chat model configured: fall back to the rule-based demo drafter."""
        return not self.ai_chat_model or not (self.ai_api_key or is_local_url(self.ai_base_url))

    @property
    def asr_ready(self):
        return bool(self.asr_model and self.asr_base_url and (self.asr_api_key or is_local_url(self.asr_base_url)))

    @property
    def smtp_ready(self):
        return bool(self.smtp_host and self.smtp_user and self.smtp_password and self.mail_from)

    @property
    def telegram_ready(self):
        return bool(self.telegram_bot_token and self.telegram_chat_id)


def load_settings():
    load_dotenv(SERVER_DIR / '.env')
    data_dir = Path(os.environ.get('GLASSMAIL_DATA_DIR', SERVER_DIR / 'data'))
    ai_base_url = os.environ.get('AI_BASE_URL', 'https://api.openai.com/v1').rstrip('/')
    ai_api_key = os.environ.get('AI_API_KEY', '')
    return Settings(
        data_dir=data_dir,
        contacts_file=Path(os.environ.get('GLASSMAIL_CONTACTS', SERVER_DIR / 'contacts.json')),
        # Safe default: nothing leaves the machine until you explicitly turn this off.
        dry_run=os.environ.get('GLASSMAIL_DRY_RUN', '1') != '0',
        ai_base_url=ai_base_url,
        ai_api_key=ai_api_key,
        ai_chat_model=os.environ.get('AI_CHAT_MODEL', ''),
        ai_transcribe_model=os.environ.get('AI_TRANSCRIBE_MODEL', ''),
        smtp_host=os.environ.get('SMTP_HOST', ''),
        smtp_port=_int('SMTP_PORT', 465),
        smtp_user=os.environ.get('SMTP_USER', ''),
        smtp_password=os.environ.get('SMTP_PASSWORD', ''),
        mail_from=os.environ.get('MAIL_FROM', ''),
        mail_from_name=os.environ.get('MAIL_FROM_NAME', ''),
        telegram_bot_token=os.environ.get('TELEGRAM_BOT_TOKEN', ''),
        telegram_chat_id=os.environ.get('TELEGRAM_CHAT_ID', ''),
        max_sends_per_hour=_int('GLASSMAIL_MAX_SENDS_PER_HOUR', 10),
        draft_ttl_seconds=_int('GLASSMAIL_DRAFT_TTL', 900),
        asr_base_url=(os.environ.get('ASR_BASE_URL') or ai_base_url).rstrip('/'),
        asr_api_key=os.environ.get('ASR_API_KEY') or ai_api_key,
        asr_model=os.environ.get('ASR_MODEL') or os.environ.get('AI_TRANSCRIBE_MODEL', ''),
        asr_style=os.environ.get('ASR_STYLE', 'auto'),
        asr_language=os.environ.get('ASR_LANGUAGE', ''),
        ai_chat_extra=_json_object('AI_CHAT_EXTRA'),
        ai_timeout=_int('AI_TIMEOUT', 45),
        keep_days=_int('GLASSMAIL_KEEP_DAYS', 7),
    )
