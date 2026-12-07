"""Sending: SMTP (or an .eml file in dry-run mode) and the optional Telegram log."""
import json
import smtplib
import ssl
import time
import urllib.parse
import urllib.request
from email.message import EmailMessage
from email.utils import formataddr, make_msgid


class SendError(Exception):
    """Message is safe to show on the glasses."""


def build_message(settings, to_email, contact, subject, body):
    msg = EmailMessage()
    sender = settings.mail_from or 'glassmail@localhost'
    msg['From'] = formataddr((settings.mail_from_name, sender)) if settings.mail_from_name else sender
    msg['To'] = formataddr((contact, to_email))
    msg['Subject'] = subject
    msg['Message-ID'] = make_msgid(domain=sender.split('@')[-1])
    msg.set_content(body)
    return msg


def send_mail(settings, msg):
    if settings.dry_run:
        outbox = settings.data_dir / 'outbox'
        outbox.mkdir(parents=True, exist_ok=True)
        path = outbox / (time.strftime('%Y%m%d-%H%M%S') + '-' + msg['Message-ID'].strip('<>').split('@')[0] + '.eml')
        path.write_bytes(bytes(msg))
        return 'dry-run:' + path.name
    if not settings.smtp_ready:
        raise SendError('服务器没配置发件邮箱')
    try:
        context = ssl.create_default_context()
        if settings.smtp_port == 465:
            server = smtplib.SMTP_SSL(settings.smtp_host, 465, context=context, timeout=30)
        else:
            server = smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=30)
            server.starttls(context=context)
        with server:
            server.login(settings.smtp_user, settings.smtp_password)
            server.send_message(msg)
    except smtplib.SMTPAuthenticationError:
        raise SendError('发件邮箱登录失败，检查服务器上的邮箱密码') from None
    except (smtplib.SMTPException, OSError):
        raise SendError('邮件服务器拒绝或连不上，邮件没发出') from None
    return msg['Message-ID']


def notify_telegram(settings, text):
    """Best effort: a failure here never affects the e-mail result."""
    if not settings.telegram_ready:
        return False
    data = urllib.parse.urlencode({'chat_id': settings.telegram_chat_id, 'text': text}).encode()
    url = 'https://api.telegram.org/bot' + settings.telegram_bot_token + '/sendMessage'
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data=data), timeout=10) as resp:
            return json.loads(resp.read()).get('ok') is True
    except Exception:
        return False
