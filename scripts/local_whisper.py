#!/usr/bin/env python3
"""A tiny local speech-recognition server for GlassMail, using open-source Whisper.

  pip install faster-whisper
  python scripts/local_whisper.py --model small          # listens on 127.0.0.1:8000

Then in server/.env:
  ASR_BASE_URL=http://127.0.0.1:8000/v1
  ASR_MODEL=small
  ASR_LANGUAGE=zh

Speaks the OpenAI `POST /v1/audio/transcriptions` format (multipart: file, prompt,
language). Audio never leaves this computer. Only needed when the glasses send
audio instead of using their own recognizer.
"""
import argparse
import io
import json
import sys
import time
from email.parser import BytesParser
from email.policy import HTTP
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock

MAX_BODY = 20_000_000


def parse_multipart(content_type, body):
    msg = BytesParser(policy=HTTP).parsebytes(b'Content-Type: ' + content_type.encode() + b'\r\n\r\n' + body)
    fields, files = {}, {}
    for part in msg.iter_parts():
        name = part.get_param('name', header='content-disposition')
        if not name:
            continue
        if part.get_filename():
            files[name] = part.get_payload(decode=True)
        else:
            fields[name] = part.get_payload(decode=True).decode('utf-8', 'replace')
    return fields, files


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--model', default='small', help='tiny / base / small / medium / large-v3 …')
    ap.add_argument('--host', default='127.0.0.1')
    ap.add_argument('--port', type=int, default=8000)
    ap.add_argument('--device', default='auto')
    ap.add_argument('--offline', action='store_true', help='only use a model that is already downloaded')
    args = ap.parse_args()
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        sys.exit('先安装：pip install faster-whisper')
    print(f'加载 Whisper 模型 {args.model} …', flush=True)
    model = WhisperModel(args.model, device=args.device, compute_type='int8', local_files_only=args.offline)
    lock = Lock()  # one transcription at a time

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, status, payload):
            data = json.dumps(payload, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            if self.path.split('?')[0] != '/v1/audio/transcriptions':
                return self.reply(404, {'error': {'message': 'not found'}})
            length = int(self.headers.get('Content-Length') or 0)
            if not 0 < length <= MAX_BODY:
                return self.reply(413, {'error': {'message': 'bad size'}})
            fields, files = parse_multipart(self.headers.get('Content-Type', ''), self.rfile.read(length))
            if 'file' not in files:
                return self.reply(400, {'error': {'message': 'file is required'}})
            started = time.time()
            with lock:
                segments, _ = model.transcribe(io.BytesIO(files['file']), language=fields.get('language') or None,
                                               initial_prompt=fields.get('prompt') or None, beam_size=5,
                                               vad_filter=True)
                text = ''.join(s.text for s in segments).strip()
            print(f'{time.strftime("%H:%M:%S")} transcribed {len(text)} chars in {time.time() - started:.1f}s', flush=True)
            self.reply(200, {'text': text})

    print(f'本地语音识别：http://{args.host}:{args.port}/v1', flush=True)
    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == '__main__':
    main()
