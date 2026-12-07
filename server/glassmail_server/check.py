"""`python -m glassmail_server check`: try every configured service once.

Nothing is e-mailed: SMTP only logs in and out. Telegram gets a test message
only with --telegram-test. Keys and passwords are never printed.
"""
import time
import wave
from pathlib import Path

from . import ai, outbound
from .app import ApiError, load_contacts
from .config import is_local_url


def _wav_pcm(path):
    with wave.open(str(path), 'rb') as w:
        if (w.getnchannels(), w.getsampwidth(), w.getframerate()) != (1, 2, 16000):
            raise SystemExit('录音文件要是 16kHz、单声道、16 位的 wav')
        return w.readframes(w.getnframes())


def run_checks(settings, wav=None, sentence=None, telegram_test=False, say=print):
    ok = True

    def report(name, passed, detail):
        nonlocal ok
        ok = ok and passed is not False
        mark = {True: '通过', False: '失败', None: '跳过'}[passed]
        say(f'[{mark}] {name}：{detail}')

    report('发送模式', None if settings.dry_run else True,
           '演示（只写入 data/outbox，不真的发）' if settings.dry_run else '真实发送')

    try:
        contacts = load_contacts(settings.contacts_file)
        report('通讯录', True, f'{len(contacts)} 人：' + '、'.join(list(contacts)[:5]))
    except ApiError as e:
        contacts = None
        report('通讯录', False, e.message)

    if settings.ai_chat_model and settings.demo_drafter:
        report('AI 设置', False, f'填了模型 {settings.ai_chat_model}，但没填 AI_API_KEY（远程服务必须有 Key），现在用的是演示起草')
    if settings.asr_model and not settings.asr_ready:
        report('语音识别设置', False, f'填了 {settings.asr_model}，但没有可用的 Key')

    if contacts:
        first = next(iter(contacts))
        text = sentence or f'给{first}发邮件，说这是 GlassMail 的测试，不用回复'
        where = '本机' if is_local_url(settings.ai_base_url) else settings.ai_base_url
        label = '起草（演示规则）' if settings.demo_drafter else f'起草（{settings.ai_chat_model} @ {where}）'
        started = time.time()
        try:
            d = ai.draft(settings, text, contacts)
            report(label, True, f'{time.time() - started:.1f} 秒 → 给 {d["contact"]}，主题「{d["subject"]}」')
            say('      正文：' + d['body'].replace('\n', ' ')[:120])
        except ai.AIError as e:
            report(label, False, str(e))

    if settings.asr_ready:
        label = f'服务器语音识别（{settings.asr_model}，{ai.asr_style(settings)} 方式）'
        pcm = _wav_pcm(wav) if wav else b'\0\0' * 16000
        started = time.time()
        try:
            heard = ai.transcribe(settings, pcm, list(contacts or {}))
            report(label, True, f'{time.time() - started:.1f} 秒 → 「{heard[:60]}」')
        except ai.AIError as e:
            # Silence coming back as "nothing heard" still proves the service answers.
            passed = True if not wav and '没听清' in str(e) else False
            report(label, passed, '服务能连通（测试音是静音）' if passed else str(e))
    else:
        report('服务器语音识别', None, '没配置，用眼镜自带识别')

    if settings.smtp_ready:
        try:
            outbound.check_smtp_login(settings)
            report('发件邮箱', True, f'{settings.smtp_user} 登录 {settings.smtp_host}:{settings.smtp_port} 成功（没发邮件）')
        except outbound.SendError as e:
            report('发件邮箱', False, str(e))
    else:
        report('发件邮箱', None if settings.dry_run else False, '没配置' + ('' if settings.dry_run else '，真实发送模式下必须配置'))

    if settings.telegram_bot_token:
        try:
            me = outbound.telegram_call(settings.telegram_bot_token, 'getMe')
            detail = f'机器人 @{me.get("username")}'
            if not settings.telegram_chat_id:
                report('Telegram', False, detail + '，但没填 TELEGRAM_CHAT_ID')
            elif telegram_test:
                outbound.telegram_call(settings.telegram_bot_token, 'sendMessage',
                                       {'chat_id': settings.telegram_chat_id, 'text': 'GlassMail 测试消息'})
                report('Telegram', True, detail + '，测试消息已发出')
            else:
                report('Telegram', True, detail + '（加 --telegram-test 发一条测试消息）')
        except outbound.SendError as e:
            report('Telegram', False, str(e))
    else:
        report('Telegram', None, '没配置')

    say('\n全部通过。' if ok else '\n有失败项，按上面的提示改 server/.env 后再运行一次。')
    return ok
