#!/usr/bin/env python3
"""Pretend to be the glasses: try the whole flow from this computer, no glasses needed.

  python scripts/simulate_glasses.py --token-file tokens/my.token --text "给张三发邮件，说明天的会改到下午三点"
  python scripts/simulate_glasses.py --token-file tokens/my.token --wav note.wav
  python scripts/simulate_glasses.py --token-file tokens/my.token --speak "给张三发邮件，说……"   (Windows)

--text   what the glasses send when their own speech recognition is used
--wav    16 kHz mono 16-bit wav, sent as audio for server-side recognition
--speak  synthesise the sentence with Windows' Chinese voice, then send it as audio
The draft is shown and nothing is sent until you type y (or pass --yes).
"""
import argparse
import base64
import json
import os
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
import wave
from pathlib import Path

TTS = r'''
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$v = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -eq 'zh-CN' } | Select-Object -First 1
if ($v) { $s.SelectVoice($v.VoiceInfo.Name) }
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$s.SetOutputToWaveFile($env:GM_WAV, $fmt)
$s.Speak($env:GM_TEXT)
$s.Dispose()
'''


def speak_to_wav(text, path):
    if os.name != 'nt':
        sys.exit('--speak 只支持 Windows；其他系统请用 --wav')
    env = {**os.environ, 'GM_TEXT': text, 'GM_WAV': str(path)}
    subprocess.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', TTS], env=env, check=True, timeout=60)


def read_pcm(path):
    with wave.open(str(path), 'rb') as w:
        if (w.getnchannels(), w.getsampwidth(), w.getframerate()) != (1, 2, 16000):
            sys.exit('wav 要是 16kHz、单声道、16 位（眼镜录音就是这个格式）')
        pcm = w.readframes(w.getnframes())
    if len(pcm) > 16000 * 2 * 15:
        sys.exit('录音超过 15 秒，眼镜最多录 15 秒')
    return pcm


def call(server, token, path, body=None, timeout=200):
    req = urllib.request.Request(server + path, method='POST' if body is not None else 'GET',
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        try:
            message = json.loads(e.read()).get('message')
        except ValueError:
            message = None
        e.close()
        sys.exit(f'服务器：{message or e.code}')
    except (urllib.error.URLError, OSError):
        sys.exit(f'连不上服务器 {server}，先运行 python -m glassmail_server serve')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--server', default='http://127.0.0.1:8787')
    ap.add_argument('--token-file', type=Path, required=True)
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument('--text')
    src.add_argument('--wav', type=Path)
    src.add_argument('--speak')
    ap.add_argument('--yes', action='store_true', help='send without asking')
    args = ap.parse_args()
    token = args.token_file.read_text(encoding='utf-8').strip()
    server = args.server.rstrip('/')

    h = call(server, token, '/api/health')
    print(f'服务器：{h["device"]}｜{"演示发送" if h["dry_run"] else "真实发送"}｜'
          f'{"演示起草" if h["demo_drafter"] else "AI 起草"}｜服务器识别{"可用" if h.get("server_asr") else "未配置"}')

    if args.text:
        body = {'text': args.text}
    else:
        wav = args.wav
        if args.speak:
            wav = Path(tempfile.mkdtemp()) / 'speak.wav'
            speak_to_wav(args.speak, wav)
        pcm = read_pcm(wav)
        print(f'发送录音 {len(pcm) / 32000:.1f} 秒')
        body = {'pcm_base64': base64.b64encode(pcm).decode()}

    d = call(server, token, '/api/draft', body)
    print(f'\n听到：{d["transcript"]}\n收件人：{d["contact"]} <{d["to_email"]}>\n主题：{d["subject"]}\n\n{d["body"]}\n')
    if not args.yes and input('发送？(y/n): ').strip().lower() != 'y':
        call(server, token, '/api/cancel', {'draft_id': d['draft_id']})
        print('已取消')
        return
    r = call(server, token, '/api/send', {'draft_id': d['draft_id']})
    print('演示模式：已写入服务器 data/outbox，没有真的发出' if r['dry_run'] else f'已发出（{r["ref"]}）')
    if r.get('telegram'):
        print('Telegram 已记录')


if __name__ == '__main__':
    main()
