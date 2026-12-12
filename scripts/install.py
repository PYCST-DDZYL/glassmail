#!/usr/bin/env python3
"""Install the GlassMail AIUI app on Rokid glasses over USB and hand it its server config.

  python scripts/install.py --serial <SERIAL> --token-file <file> --local
  python scripts/install.py --serial <SERIAL> --token-file <file> --server https://mail.example.com

--local      glasses reach a server running on this computer through `adb reverse`
--token-file a file holding the device token from `python -m glassmail_server devices add`
The token travels only through a temporary params file that is deleted right after
launch; it never appears on a command line, in the package, or in logs.
Uses a new agent ID, so Muse and other AIUI apps on the glasses are left untouched.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / 'glasses'
PORT = 8787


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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--serial', required=True)
    ap.add_argument('--token-file', type=Path)
    group = ap.add_mutually_exclusive_group(required=True)
    group.add_argument('--install-only', action='store_true',
                       help='install and open GlassMail without configuring a mail server')
    group.add_argument('--local', action='store_true')
    group.add_argument('--server')
    ap.add_argument('--demo-text', help='open with this sentence already drafted (for trying without a microphone)')
    ap.add_argument('--server-asr', action='store_true',
                    help="don't use the glasses' own speech recognition; send audio to the server instead")
    ap.add_argument('--dry-run', action='store_true', help='only show what would happen')
    args = ap.parse_args()

    for tool in ('adb', 'aix'):
        if not shutil.which(tool):
            sys.exit(f'找不到 {tool}，请把它加入 PATH')
    token = None
    if not args.install_only:
        if args.token_file is None:
            ap.error('--local 和 --server 需要 --token-file')
        token = args.token_file.read_text(encoding='utf-8').strip()
        if not re.fullmatch(r'gm_[A-Za-z0-9_-]{20,}', token):
            sys.exit('token 文件内容不对')
    server = f'http://127.0.0.1:{PORT}' if args.local else (args.server or '').rstrip('/')
    if args.server is not None and not server.startswith('https://'):
        sys.exit('远程服务器必须用 https://')
    app = json.loads((APP / 'app.json').read_text(encoding='utf-8'))
    agent_id = app['agentId']
    if (APP / '.aix/agent-id').read_text().strip() != agent_id.removeprefix('develop.rokid.agent.'):
        sys.exit('app.json 和 .aix/agent-id 的应用 ID 不一致，停止')

    print(f'眼镜：{args.serial}\n应用：{app["agentName"]}（{agent_id}）')
    if server:
        print(f'服务器：{server}\n语音识别：{"服务器" if args.server_asr else "眼镜自带（不行时自动改用服务器）"}')
    if args.dry_run:
        print('将执行：aix install → ' + ('adb reverse → ' if args.local else '') + 'aix launch-page')
        return

    devices = run(['adb', 'devices'])
    if not re.search(rf'^{re.escape(args.serial)}\s+device$', devices, re.M):
        sys.exit('眼镜没连上或没授权 USB 调试')
    before = run(['aix', 'device', '-s', args.serial], check=False)
    print(run(['aix', 'install', str(APP), '-s', args.serial]).strip().splitlines()[-1])
    after = run(['aix', 'device', '-s', args.serial], check=False)
    for other in ('b8978d4a-0fde-49b9-a58f-5e6262506798',):  # Muse
        if other in before and other not in after:
            sys.exit('警告：安装后 Muse 不见了，请检查')
    if args.install_only:
        run(['aix', 'launch-page', str(APP), 'pages/index/index', '-s', args.serial])
        print('GlassMail 已安装并打开。发邮件需要配置服务器。')
        return
    if args.local:
        run(['adb', '-s', args.serial, 'reverse', f'tcp:{PORT}', f'tcp:{PORT}'])
    params = {'server': server, 'token': token, 'asr': 'server' if args.server_asr else 'auto', **({'demoText': args.demo_text} if args.demo_text else {})}
    fd, path = tempfile.mkstemp(prefix='glassmail-', suffix='.json')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(params, f, ensure_ascii=False)
        for _ in range(3):  # leave a cached page so onLoad reads the new params
            run(['adb', '-s', args.serial, 'shell', 'input', 'keyevent', '4'], check=False)
        run(['aix', 'launch-page', str(APP), 'pages/index/index', '-s', args.serial, '--params-file', path])
    finally:
        os.remove(path)
    print('已安装并打开。之后在眼镜上直接打开 GlassMail 即可，不用再传 token。')
    if args.local:
        print('提示：--local 依赖 USB 线和 adb reverse，拔线后眼镜就连不到这台电脑了。')


if __name__ == '__main__':
    main()
