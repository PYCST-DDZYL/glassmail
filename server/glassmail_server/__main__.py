"""python -m glassmail_server setup | check | serve | devices add NAME | devices list | devices revoke ID | contacts"""
import argparse
import sys
from pathlib import Path

from .app import App, ApiError, load_contacts, serve
from .config import load_settings
from .store import Store


def main():
    p = argparse.ArgumentParser(prog='glassmail_server')
    sub = p.add_subparsers(dest='cmd', required=True)
    s = sub.add_parser('serve')
    s.add_argument('--host', default='127.0.0.1')
    s.add_argument('--port', type=int, default=8787)
    d = sub.add_parser('devices')
    d.add_argument('action', choices=['add', 'list', 'revoke'])
    d.add_argument('arg', nargs='?')
    d.add_argument('--token-file', type=Path, help='write the new token here instead of printing it')
    sub.add_parser('contacts')
    sub.add_parser('setup', help='answer a few questions to write server/.env')
    c = sub.add_parser('check', help='try the AI, mail and Telegram settings once (sends no e-mail)')
    c.add_argument('--wav', type=Path, help='16 kHz mono wav to test server speech recognition with')
    c.add_argument('--say', help='sentence to draft instead of the default test sentence')
    c.add_argument('--telegram-test', action='store_true', help='also send a Telegram test message')
    args = p.parse_args()

    if args.cmd == 'setup':
        from .wizard import Wizard
        try:
            Wizard().run()
        except (KeyboardInterrupt, EOFError):
            sys.exit('\n已取消，没有保存。')
        return

    settings = load_settings()
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    if args.cmd == 'check':
        from .check import run_checks
        sys.exit(0 if run_checks(settings, args.wav, args.say, args.telegram_test) else 1)
    if args.cmd == 'serve':
        serve(App(settings), args.host, args.port)
    elif args.cmd == 'contacts':
        try:
            for name, email in load_contacts(settings.contacts_file).items():
                print(f'{name}\t{email}')
        except ApiError as e:
            sys.exit(e.message)
    else:
        store = Store(settings.data_dir / 'glassmail.db')
        if args.action == 'add':
            if not args.arg:
                sys.exit('用法：devices add <眼镜名字>')
            device_id, token = store.add_device(args.arg)
            if args.token_file:
                args.token_file.write_text(token + '\n', encoding='utf-8')
                print(f'已添加 {args.arg}（{device_id}），token 写入 {args.token_file}')
            else:
                print(f'已添加 {args.arg}（{device_id}）。token 只显示这一次：\n{token}')
        elif args.action == 'list':
            for row in store.list_devices():
                print(row['id'], row['name'], '已吊销' if row['revoked'] else '有效')
        elif args.action == 'revoke':
            print('已吊销' if store.revoke_device(args.arg or '') else '没找到')


if __name__ == '__main__':
    main()
