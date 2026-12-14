# GlassMail

Send an e-mail from Rokid glasses with one sentence.

Tap the touchpad, say "email Zhang San that tomorrow's meeting moves to 3 pm", tap again → the glasses show a draft written by AI → tap **Send**.

![Four glasses screens: idle, listening, AI draft, sent](docs/screens.png)

<sub>Mock-up rendered on a computer with the app's own styles, not a photo of the glasses. The UI is in Chinese.</sub>

## Glasses-only edition (recommended): no computer needed

Once installed, the glasses do the speech recognition, AI drafting and sending on their own over Wi-Fi or a phone hotspot. No computer and no server of ours is involved.

- **Start**: say 「乐奇，打开邮件助手」 (“open the mail assistant”) to the glasses to open the mail screen.
- **Each user brings their own**: a mail account with an SMTP app password, and an AI key (DeepSeek, Zhipu, Kimi, MiniMax, Qwen, OpenCode Go, or any OpenAI-compatible service).
- **Install once over USB**: download the installer zip from Releases, unzip, connect the glasses with the developer cable and double-click the Windows `.bat` or Mac `.command`. It asks for the mail app password and AI key, tests both, and opens the mail page. To build the zip yourself: `scripts/build_glasses_service.py`, then `scripts/make_installer.py`.
- **Outlook / Hotmail** cannot be used: Microsoft no longer lets third-party apps send with a password.
- **Privacy**: the password, AI key and contacts stay in the app's private storage on the glasses, with Android backup disabled. The service only accepts connections from the glasses themselves, and every request needs the token created at setup. GlassMail only sends mail; it never reads your inbox.

The rest of this page covers the computer-server edition.

## Why it is safe to let it send mail

- AI only drafts; nothing is sent until you tap Send on the glasses. Each draft can be sent once and expires after 15 minutes.
- Recipients come only from your `contacts.json` on the server; the AI cannot invent an address.
- API keys and the mail password stay in `server/.env` on **your** server. The glasses only hold a revocable device token.
- Can run fully local and free: Ollama for drafting, Whisper for speech, so nothing leaves your machine.
- Starts in dry-run mode: mail is written to `server/data/outbox/` until you switch it off.
- The server is plain Python standard library with no dependencies. Optional Telegram log of every sent mail.

## Quick start

Python 3.10+. Installing on the glasses also needs `adb` and `npm i -g @yodaos-pkg/aix-cli`.

```bash
cd server
python -m glassmail_server setup     # choose the AI, mailbox and contacts; secrets are typed hidden
python -m glassmail_server check     # test every setting once, sends no mail
python -m glassmail_server devices add my-glasses --token-file ../tokens/my.token
python -m glassmail_server serve

# try it without glasses
python scripts/simulate_glasses.py --token-file tokens/my.token --text "给张三发邮件，说明天的会改到下午三点"

# install on the glasses over USB
python scripts/install.py --serial <SERIAL> --token-file tokens/my.token --local
```

Set `GLASSMAIL_DRY_RUN=0` in `server/.env` when you are ready to send for real.

The glasses prefer their own speech recognition and send only text. If it is not available they record audio and the server transcribes it (configure `ASR_*`, e.g. with `scripts/local_whisper.py`).

More (in Chinese): [deployment with HTTPS and local models](docs/deploy.md), [FAQ](docs/faq.md), [privacy and security](SECURITY.md).

Early version: the server side is fully tested; the glasses' built-in speech recognition has not yet been verified on a device.

## License

Apache-2.0. The recorder module and install approach are adapted from [Eis4TY/rokid-muse-aiui](https://github.com/Eis4TY/rokid-muse-aiui); see [NOTICE](NOTICE). Not affiliated with Rokid, Meta or Muse.
