# 部署

`--local` 安装时，眼镜通过 USB 线（`adb reverse`）连你的电脑，拔线就用不了。
想随时随地用，要把服务器放到一台有公网域名的机器上，并加上 HTTPS。

## Linux 服务器（systemd + Caddy）

需要：一台 Linux 服务器、Python 3.10+、一个指向它的域名（下面用 `mail.example.com`）。

```bash
sudo useradd --system --home /opt/glassmail glassmail
sudo git clone https://github.com/PYCST-DDZYL/glassmail /opt/glassmail
sudo chown -R glassmail /opt/glassmail
cd /opt/glassmail/server
sudo -u glassmail mkdir -p data
sudo -u glassmail python3 -m glassmail_server setup
sudo -u glassmail python3 -m glassmail_server check
sudo -u glassmail python3 -m glassmail_server devices add my-glasses --token-file ../tokens/my.token

sudo cp /opt/glassmail/deploy/glassmail.service /etc/systemd/system/
sudo systemctl enable --now glassmail
```

GlassMail 只监听 `127.0.0.1:8787`，由 [Caddy](https://caddyserver.com/docs/install) 在前面加 HTTPS（证书自动申请、自动续期）：

```bash
# 把 deploy/Caddyfile 里的 mail.example.com 换成你的域名
sudo cp /opt/glassmail/deploy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

把 `tokens/my.token` 拷回连着眼镜的电脑（不要通过聊天软件发），然后：

```bash
python scripts/install.py --serial <眼镜序列号> --token-file tokens/my.token --server https://mail.example.com
```

远程服务器必须是 `https://`，安装脚本会拒绝 `http://`。

更新：`cd /opt/glassmail && sudo -u glassmail git pull && sudo systemctl restart glassmail`。
看日志：`journalctl -u glassmail -f`（日志里只有请求路径、状态码和耗时，没有邮件内容和 token）。

## 本机开源模型（免费，内容不出电脑）

### 起草：Ollama

```bash
ollama pull qwen3:4b
```

`setup` 里选 Ollama，或在 `.env` 里写：

```ini
AI_BASE_URL=http://127.0.0.1:11434/v1
AI_CHAT_MODEL=qwen3:4b
AI_CHAT_EXTRA={"reasoning_effort": "none"}
```

`reasoning_effort: none` 一定要加：小模型开着「思考」要几分钟，眼镜最多等 60 秒。
实测 `qwen3.5:4b` 关掉思考后起草一封约 7 秒，开着思考要 200 多秒。

### 服务器语音识别：Whisper（只在眼镜自带识别用不了时需要）

```bash
pip install faster-whisper
python scripts/local_whisper.py --model small      # 第一次会下载模型；之后可加 --offline
```

```ini
ASR_BASE_URL=http://127.0.0.1:8000/v1
ASR_MODEL=small
ASR_LANGUAGE=zh
```

## 只用远程 API

`setup` 里选 OpenAI、千问（百炼）或任何 OpenAI 兼容服务，Key 在隐藏输入框里填，只写进 `server/.env`。
模型名以服务商当前文档为准。千问的 `qwen3-asr-*` 模型会自动使用它自己的识别格式。

## 数据保存在哪

| 内容 | 位置 | 保存多久 |
| --- | --- | --- |
| 密钥、邮箱密码 | `server/.env`（权限 600） | 一直，直到你改 |
| 通讯录 | `server/contacts.json` | 一直 |
| 草稿（含正文）、发送记录 | `server/data/glassmail.db` | `GLASSMAIL_KEEP_DAYS` 天，默认 7 |
| 演示模式的邮件 | `server/data/outbox/*.eml` | 一直，可随时删 |
| 设备 token | 服务器只存哈希；明文在你的 `tokens/` 和眼镜本地存储里 | 吊销后作废 |

以上文件都在 `.gitignore` 里，不会被提交。
