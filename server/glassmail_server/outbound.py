"""Sending: SMTP (or an .eml file in dry-run mode) and the optional Telegram log."""
import json
import smtplib
import ssl
import time
import urllib.error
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
    def submit(server):
        try:
            server.send_message(msg)
        except (smtplib.SMTPServerDisconnected, OSError):
            raise SendError('邮件服务器连接中断，发送结果未确认，请先查看发件记录') from None

    _smtp(settings, submit)
    return msg['Message-ID']


def check_smtp_login(settings):
    """Log in and out without sending anything."""
    if not settings.smtp_ready:
        raise SendError('没配置发件邮箱')
    _smtp(settings, lambda server: None)


def _smtp(settings, action):
    context = ssl.create_default_context()
    server = None
    try:
        if settings.smtp_port == 465:
            server = smtplib.SMTP_SSL(settings.smtp_host, 465, context=context, timeout=30)
        else:
            server = smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=30)
        if settings.smtp_port != 465:
            server.starttls(context=context)
        server.login(settings.smtp_user, settings.smtp_password)
        action(server)
    except smtplib.SMTPAuthenticationError:
        raise SendError('发件邮箱登录失败，检查服务器上的邮箱密码（Gmail/QQ/163 要用应用专用密码或授权码）') from None
    except (smtplib.SMTPException, OSError):
        raise SendError('邮件服务器拒绝或连不上，邮件没发出') from None
    finally:
        if server is not None:
            # The DATA reply determines acceptance. A shutdown failure must
            # not turn an accepted message into a reported send failure.
            try:
                server.close()
            except OSError:
                pass


def telegram_call(token, method, params=None, timeout=10):
    """Returns the Bot API `result`; raises SendError without ever echoing the token."""
    data = urllib.parse.urlencode(params or {}).encode()
    url = 'https://api.telegram.org/bot' + token + '/' + method
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data=data), timeout=timeout) as resp:
            reply = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        e.close()
        raise SendError({401: 'Telegram 机器人 token 不对', 400: 'Telegram chat id 不对，或你还没给机器人发过消息',
                         403: '机器人被你屏蔽了，或还没在这个会话里'}.get(e.code, f'Telegram 返回 HTTP {e.code}')) from None
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        raise SendError('连不上 Telegram') from None
    if not isinstance(reply, dict) or reply.get('ok') is not True:
        raise SendError('Telegram 拒绝了请求')
    return reply.get('result')


def notify_telegram(settings, text):
    """Best effort: a failure here never affects the e-mail result."""
    if not settings.telegram_ready:
        return False
    try:
        telegram_call(settings.telegram_bot_token, 'sendMessage', {'chat_id': settings.telegram_chat_id, 'text': text})
        return True
    except SendError:
        return False
