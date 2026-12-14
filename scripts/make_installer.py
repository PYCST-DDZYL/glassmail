#!/usr/bin/env python3
"""Build the one-click installer zip for people who are not developers.

  python scripts/make_installer.py --win-adb <platform-tools dir> [--mac-adb-arm64 <adb>] [--mac-adb-intel <adb>]

Needs a built build/glassmail-local.apk (scripts/build_glasses_service.py) and Rokid's `aix`
on PATH (to pack the glasses page). The zip holds the app, the packed page, adb and the
installer/ scripts; users only unzip it and double-click. Nothing personal goes in: settings
are typed in by each user and stay on their own glasses.
"""
import argparse
import re
import shutil
import subprocess
import sys
import time
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WIN_ADB = ('adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll')


def aix(*args):
    exe = shutil.which('aix') or sys.exit('找不到 aix：先 npm install -g @yodaos-pkg/aix-cli')
    p = subprocess.run([exe, *args], capture_output=True, text=True, encoding='utf-8', errors='replace')
    if p.returncode:
        sys.exit(f'aix {args[0]} 失败：\n{p.stdout}{p.stderr}')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--apk', default=str(ROOT / 'build' / 'glassmail-local.apk'))
    ap.add_argument('--win-adb', required=True, help='folder with adb.exe, AdbWinApi.dll, AdbWinUsbApi.dll')
    ap.add_argument('--mac-adb-arm64', help='macOS adb for Apple chips')
    ap.add_argument('--mac-adb-intel', help='macOS adb for Intel Macs')
    ap.add_argument('--out', default=str(ROOT / 'dist'))
    a = ap.parse_args()

    version = re.search(r'VERSION = "([^"]+)"', (ROOT / 'glasses-service/src/org/glassmail/local/Server.java')
                        .read_text(encoding='utf-8')).group(1).replace('-local', '')
    top = f'GlassMail-{version}'
    out = Path(a.out)
    stage = out / top
    if stage.exists():
        shutil.rmtree(stage)
    files = stage / 'files'
    (files / 'win').mkdir(parents=True)

    apk = Path(a.apk)
    if not apk.exists():
        sys.exit('还没有 APK，先运行 scripts/build_glasses_service.py')
    shutil.copy2(apk, files / 'glassmail.apk')
    aix('pack', str(ROOT / 'glasses'), '-o', str(files / 'glassmail.aix'))
    aix('show', str(ROOT / 'glasses'), '-o', str(files / 'agent.json'))
    for name in WIN_ADB:
        shutil.copy2(Path(a.win_adb) / name, files / 'win' / name)
    for arch, src in (('mac-arm64', a.mac_adb_arm64), ('mac-intel', a.mac_adb_intel)):
        if src:
            (files / arch).mkdir()
            shutil.copy2(src, files / arch / 'adb')
        else:
            print(f'注意：没有给 {arch} 的 adb，Mac 版在这类电脑上装不了')
    for name in ('install.ps1', 'install.sh'):
        shutil.copy2(ROOT / 'installer' / 'files' / name, files / name)
    (files / 'NOTICE.txt').write_text(
        'adb 来自 Android SDK Platform-Tools（Google，Apache License 2.0）。\n'
        'glassmail.aix 用 Rokid aix 工具打包（MIT）。GlassMail 本身：Apache License 2.0，'
        'https://github.com/PYCST-DDZYL/glassmail\n', encoding='utf-8')
    shutil.copy2(ROOT / 'installer' / 'win.bat', stage / '双击安装（Windows）.bat')
    shutil.copy2(ROOT / 'installer' / 'mac.command', stage / '双击安装（Mac）.command')
    shutil.copy2(ROOT / 'installer' / 'readme.txt', stage / '先看我.txt')

    zpath = out / f'GlassMail-{version}.zip'  # ASCII: GitHub drops Chinese characters from release file names
    with zipfile.ZipFile(zpath, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for f in sorted(stage.rglob('*')):
            if f.is_dir():
                continue
            rel = f.relative_to(out).as_posix()
            info = zipfile.ZipInfo(rel, date_time=time.localtime(f.stat().st_mtime)[:6])
            # executable bit for the Mac scripts and adb
            mode = 0o755 if f.suffix in ('.sh', '.command') or (f.name == 'adb') else 0o644
            info.external_attr = (0o100000 | mode) << 16
            info.compress_type = zipfile.ZIP_STORED if f.suffix in ('.apk', '.aix') else zipfile.ZIP_DEFLATED
            z.writestr(info, f.read_bytes())
    print(f'已生成 {zpath}（{zpath.stat().st_size / 1024 / 1024:.1f} MB）')


if __name__ == '__main__':
    main()
