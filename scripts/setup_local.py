#!/usr/bin/env python3
"""One-time setup of GlassMail on Rokid glasses, local edition: no server, no cloud of ours.

  python scripts/setup_local.py --serial <SERIAL>

Plug the glasses in over USB and answer the questions: your mail address, its app password
(typed hidden), and an AI service key. Everything is stored only on these glasses; the
glasses then send mail and call the AI directly over their own Wi-Fi. After this, unplug:
say 「乐奇，打开邮件助手」. Contacts are added by voice on the glasses.

Re-run any time to change settings; leave a password blank to keep the saved one.
"""
import argparse
import getpass
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / 'glasses'
APK = ROOT / 'build' / 'glassmail-local.apk'
PKG = 'org.glassmail.local'
DEVICE_PORT = 8788
MUSE = 'b8978d4a-0fde-49b9-a58f-5e6262506798'

MAIL = {  # domain -> (smtp host, port, where to get the app password)
    'gmail.com': ('smtp.gmail.com', 465, 'Google 账号 → 安全性 → 两步验证 → 应用专用密码'),
    'qq.com': ('smtp.qq.com', 465, 'QQ 邮箱 → 设置 → 账户 → 开启 SMTP → 授权码'),
    'foxmail.com': ('smtp.qq.com', 465, 'QQ 邮箱 → 设置 → 账户 → 开启 SMTP → 授权码'),
    '163.com': ('smtp.163.com', 465, '163 邮箱 → 设置 → POP3/SMTP → 授权码'),
    '126.com': ('smtp.126.com', 465, '126 邮箱 → 设置 → POP3/SMTP → 授权码'),
}
AI = [  # name, base url, default model, extra request fields, where to get a key (checked 2026-12)
    ('OpenCode Go 订阅（GPT-6 Luna）', 'https://opencode.ai/inference/go/openai/v1', 'gpt-6-luna',
     {'reasoning_effort': 'low'}, 'opencode.ai → Go 控制台 → API Keys'),
    ('DeepSeek', 'https://api.deepseek.com', 'deepseek-flash',
     {'thinking': {'type': 'disabled'}}, 'https://platform.deepseek.com/api_keys'),
    ('智谱 GLM', 'https://open.bigmodel.cn/api/paas/v4', 'glm-5.3-flashx',
     {}, 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys'),
    ('Kimi（月之暗面）', 'https://api.moonshot.cn/v1', 'kimi-k3.1-pro-highspeed',
     {'reasoning_effort': 'low'}, 'https://platform.kimi.com/console/api-keys'),
    ('MiniMax', 'https://api.minimax.cn/v1', 'MiniMax-M3',
     {'thinking': {'type': 'disabled'}}, 'https://platform.minimax.cn/user-center/basic-information/interface-key'),
    ('阿里云百炼（通义千问）', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3.8-flash',
     {'enable_thinking': False}, 'https://bailian.console.aliyun.com （API-Key 页面；百炼控制台里显示的接口地址以控制台为准）'),
]


def run(argv, check=True):
    exe = shutil.which(argv[0]) or argv[0]
    if os.name == 'nt' and Path(exe).suffix.lower() in ('.cmd', '.bat'):
        p = subprocess.run(subprocess.list2cmdline([exe] + argv[1:]), shell=True, capture_output=True, text=True,
                           encoding='utf-8', errors='replace', timeout=300)
    else:
        p = subprocess.run([exe] + argv[1:], capture_output=True, text=True, encoding='utf-8', errors='replace',
                           timeout=300)
    if check and p.returncode:
        sys.exit(f'命令失败：{" ".join(argv[:3])}\n{(p.stdout + p.stderr)[-1500:]}')
    return p.stdout + p.stderr


def ask(prompt, default=''):
    v = input(f'{prompt}{f"（直接回车 = {default}）" if default else ""}：').strip()
    return v or default


def read_env(path):
    env = {}
    for line in Path(path).read_text(encoding='utf-8').splitlines():
        m = re.match(r'\s*([A-Z_]+)\s*=\s*(.*)$', line)
        if m and not line.lstrip().startswith('#'):
            env[m.group(1)] = m.group(2).strip().strip('"').strip("'")
    return env


def settings_from_env(path, contacts_file):
    e = read_env(path)
    s = {'smtp_host': e.get('SMTP_HOST', ''), 'smtp_port': int(e.get('SMTP_PORT') or 465),
         'smtp_user': e.get('SMTP_USER', ''), 'smtp_pass': e.get('SMTP_PASSWORD', ''),
         'from_name': e.get('MAIL_FROM_NAME', ''), 'ai_base': e.get('AI_BASE_URL', ''),
         'ai_model': e.get('AI_CHAT_MODEL', ''), 'ai_key': e.get('AI_API_KEY', ''),
         'ai_extra': json.loads(e.get('AI_CHAT_EXTRA') or '{}')}
    if contacts_file and Path(contacts_file).exists():
        c = json.loads(Path(contacts_file).read_text(encoding='utf-8'))
        s['contacts'] = {k: v for k, v in c.items() if not k.startswith('_')}
    return s


def ask_ai():
    print('\n—— AI 起草 ——（用你自己的 Key，只存在眼镜里）')
    for i, (n, _, m, _, _) in enumerate(AI, 1):
        print(f'  {i}. {n}（{m}）')
    print(f'  {len(AI) + 1}. 其他（兼容 OpenAI 接口的服务）')
    pick = ask('选哪个（输入数字）', '1')
    while not (pick.isdigit() and 1 <= int(pick) <= len(AI) + 1):
        pick = ask(f'这里只填 1 到 {len(AI) + 1} 的数字，Key 在后面单独填', '1')
    if int(pick) <= len(AI):
        name, base, model, extra, where = AI[int(pick) - 1]
        print(f'Key 在这里创建：{where}')
        if '通义' in name:
            base = ask('接口地址（百炼控制台显示的地址，以 /compatible-mode/v1 结尾）', base)
        model = ask('模型名', model)
    else:
        base, model, extra = ask('接口地址（以 /v1 结尾）'), ask('模型名'), {}
    key = getpass.getpass('粘贴 AI 的 API Key（输入时不显示，重新设置时直接回车 = 不改）：').strip()
    return {'ai_base': base, 'ai_model': model, 'ai_key': key, 'ai_extra': extra}


def settings_interactive():
    print('\n—— 发件邮箱 ——')
    user = ask('你的邮箱地址')
    while not re.fullmatch(r'[^@\s]+@[^@\s]+\.[^@\s]+', user):
        user = ask('邮箱格式不对，请重新输入')
    domain = user.split('@', 1)[1].lower()
    host, port, hint = MAIL.get(domain, ('', 465, '在邮箱设置里开启 SMTP，拿到授权码 / 应用专用密码'))
    if not host:
        host = ask('SMTP 服务器地址（如 smtp.example.com）')
        port = int(ask('SMTP 端口', '465'))
    print(f'需要邮箱的「应用专用密码 / 授权码」，不是登录密码。获取方法：{hint}')
    pw = getpass.getpass('粘贴应用专用密码（输入时不显示，重新设置时直接回车 = 不改）：').strip().replace(' ', '')
    name = ask('邮件署名（可留空）')
    return {'smtp_host': host, 'smtp_port': port, 'smtp_user': user, 'smtp_pass': pw, 'from_name': name,
            'contacts': {'我自己': user}, **ask_ai()}


def post(port, body):
    req = urllib.request.Request(f'http://127.0.0.1:{port}/setup', json.dumps(body).encode(),
                                 {'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read()).get('message')
        except Exception:
            msg = f'HTTP {e.code}'
        sys.exit(f'设置失败：{msg}')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--serial', required=True)
    ap.add_argument('--from-env', help='take mail/AI settings from a computer-server .env file instead of asking')
    ap.add_argument('--contacts', help='with --from-env: also copy this contacts.json')
    ap.add_argument('--skip-install', action='store_true', help='only change settings')
    ap.add_argument('--ai-only', action='store_true', help='only change the AI service; keep mail and contacts')
    args = ap.parse_args()
    for t in ('adb', 'aix'):
        if not shutil.which(t):
            sys.exit(f'找不到 {t}，请把它加入 PATH')
    if not re.search(rf'^{re.escape(args.serial)}\s+device$', run(['adb', 'devices']), re.M):
        sys.exit('眼镜没连上或没授权 USB 调试')
    adb = ['adb', '-s', args.serial]

    if not args.skip_install:
        if not APK.exists():
            sys.exit('还没有 build/glassmail-local.apk，先运行 scripts/build_glasses_service.py')
        print('安装眼镜后台服务…')
        out = run(adb + ['install', '-r', str(APK)], check=False)
        if 'Success' not in out:
            sys.exit('安装失败：' + out[-600:])
        print('安装眼镜页面…')
        before = run(['aix', 'device', '-s', args.serial], check=False)
        run(['aix', 'install', str(APP), '-s', args.serial])
        if MUSE in before and MUSE not in run(['aix', 'device', '-s', args.serial], check=False):
            sys.exit('警告：安装后 Muse 不见了，请检查')

    if args.ai_only:
        s = ask_ai()
    else:
        s = settings_from_env(args.from_env, args.contacts) if args.from_env else settings_interactive()
    if re.match(r'https?://(127\.0\.0\.1|localhost)', s.get('ai_base', '')):
        m = re.search(r':(\d+)', s['ai_base'][8:])
        port = m.group(1) if m else '80'
        run(adb + ['reverse', f'tcp:{port}', f'tcp:{port}'])
        print(f'注意：AI 在这台电脑上（{s["ai_base"]}），只有插着 USB 线时能用。拔线使用请换成云端 AI。')

    nonce = secrets.token_hex(16)
    # The code goes through a receiver only the adb shell can reach (other apps on the glasses cannot).
    # Rokid drops broadcasts to third-party apps that are not running, so start the app first.
    run(adb + ['shell', 'am', 'start', '-n', f'{PKG}/.MainActivity'])
    for _ in range(20):
        if run(adb + ['shell', 'pidof', PKG], check=False).strip():
            break
        time.sleep(0.25)
    run(adb + ['shell', 'am', 'broadcast', '-f', '0x20', '-n', f'{PKG}/.SetupReceiver', '--es', 'setup_nonce', nonce])
    run(adb + ['shell', 'am', 'start', '-n', f'{PKG}/.MainActivity'])
    local = 18788
    run(adb + ['forward', f'tcp:{local}', f'tcp:{DEVICE_PORT}'])
    try:
        for _ in range(20):
            try:
                urllib.request.urlopen(f'http://127.0.0.1:{local}/api/health', timeout=2).read()
                break
            except urllib.error.HTTPError:
                break  # answered (401 without a token): the app is up
            except Exception:
                time.sleep(0.5)
        print('\n正在保存到眼镜并测试…（最多一分钟）')
        r = post(local, {**s, 'nonce': nonce})
    finally:
        run(adb + ['forward', '--remove', f'tcp:{local}'], check=False)
    token = r.pop('token')
    checks = r['checks']
    print(f'  邮箱登录：{"成功" if checks.get("mail") == "ok" else checks.get("mail")}')
    print(f'  AI 起草：{"可用" if checks.get("ai") == "ok" else checks.get("ai")}')
    print(f'  通讯录：{"、".join(r["contacts"]) or "（空）"}')

    params = {'server': f'http://127.0.0.1:{DEVICE_PORT}', 'token': token, 'asr': 'auto'}
    fd, path = tempfile.mkstemp(prefix='glassmail-', suffix='.json')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(params, f)
        for _ in range(3):  # back out of a cached page so onLoad reads the new params
            run(adb + ['shell', 'input', 'keyevent', '4'], check=False)
        run(['aix', 'launch-page', str(APP), 'pages/index/index', '-s', args.serial, '--params-file', path])
    finally:
        os.remove(path)
    ok = checks.get('mail') == 'ok' and checks.get('ai') == 'ok'
    print('\n' + ('设置完成，可以拔掉 USB 线了。' if ok else '已保存，但上面有一项没通过，改好后再运行一次本脚本。'))
    print('以后：对眼镜说「乐奇，打开邮件助手」，进入写邮件界面。眼镜连上 Wi-Fi 或手机热点就能用，不用再插电脑。')
    print('加联系人：单击「说话」，说「添加联系人，张三，邮箱 Z H A N G 艾特 163 点 com」，看清后选「保存」。')


if __name__ == '__main__':
    main()
