#!/usr/bin/env python3
"""Build glasses-service/ into build/glassmail-local.apk (no Gradle needed).

Needs: a JDK 17 (JAVA_HOME or --jdk) and an Android SDK with build-tools 35 and one platform
(ANDROID_SDK_ROOT or --sdk). Signs with glasses-service/release.keystore, created on first
build and git-ignored: keep it, a different key cannot update an installed copy.
"""
import argparse
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / 'glasses-service'
OUT = ROOT / 'build'


def run(args):
    subprocess.run([str(a) for a in args], check=True)


def tool(folder, name):
    for ext in ('', '.exe', '.bat'):
        p = folder / (name + ext)
        if p.exists():
            return p
    sys.exit(f'找不到 {name}（在 {folder}）')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--sdk', default=os.environ.get('ANDROID_SDK_ROOT') or os.environ.get('ANDROID_HOME'))
    ap.add_argument('--jdk', default=os.environ.get('JAVA_HOME'))
    a = ap.parse_args()
    if not a.sdk or not a.jdk:
        sys.exit('需要 --sdk 和 --jdk（或设置 ANDROID_SDK_ROOT / JAVA_HOME）')
    sdk, jdk = Path(a.sdk), Path(a.jdk)
    bt = sorted((sdk / 'build-tools').iterdir())[-1]
    android = sorted((sdk / 'platforms').glob('android-*/android.jar'))[-1]
    javac, keytool = tool(jdk / 'bin', 'javac'), tool(jdk / 'bin', 'keytool')
    os.environ['JAVA_HOME'] = str(jdk)  # d8/apksigner .bat wrappers need java
    os.environ['PATH'] = str(jdk / 'bin') + os.pathsep + os.environ['PATH']

    key = SRC / 'release.keystore'
    if not key.exists():
        run([keytool, '-genkeypair', '-keystore', key, '-storepass', 'glassmail', '-keypass', 'glassmail',
             '-alias', 'glassmail', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000',
             '-dname', 'CN=GlassMail local build'])
        print('已生成签名密钥 glasses-service/release.keystore（请保留，不要上传）')

    build = OUT / 'service'
    shutil.rmtree(build, ignore_errors=True)
    (build / 'classes').mkdir(parents=True)
    (build / 'dex').mkdir()
    run([javac, '-encoding', 'UTF-8', '--release', '8', '-Xlint:-options', '-classpath', android,
         '-d', build / 'classes', *sorted((SRC / 'src').rglob('*.java'))])
    run([tool(bt, 'd8'), '--lib', android, '--min-api', '26', '--output', build / 'dex',
         *sorted((build / 'classes').rglob('*.class'))])
    unsigned, aligned = build / 'unsigned.apk', build / 'aligned.apk'
    jar = build / 'android.jar'  # aapt cannot read non-ASCII paths
    shutil.copyfile(android, jar)
    run([tool(bt, 'aapt'), 'package', '-f', '-M', SRC / 'AndroidManifest.xml', '-S', SRC / 'res',
         '-I', jar, '-F', unsigned])
    with zipfile.ZipFile(unsigned, 'a') as z:
        z.write(build / 'dex' / 'classes.dex', 'classes.dex')
    run([tool(bt, 'zipalign'), '-f', '4', unsigned, aligned])
    apk = OUT / 'glassmail-local.apk'
    run([tool(bt, 'apksigner'), 'sign', '--ks', key, '--ks-pass', 'pass:glassmail', '--out', apk, aligned])
    run([tool(bt, 'apksigner'), 'verify', apk])
    print(f'已生成 {apk}')


if __name__ == '__main__':
    main()
