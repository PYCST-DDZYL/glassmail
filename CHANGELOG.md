# 更新记录

## 0.2.0 — 2026-12-08

- 眼镜优先用自带的语音识别（只发文字给服务器），用不了时自动改为录音发服务器识别
- 新增 `setup`：问答式配置，密钥用隐藏输入，只写进 `server/.env`
- 新增 `check`：逐项检查 AI、语音识别、邮箱、Telegram，不发邮件
- 新增 `history`：查看最近的草稿和发送结果（不显示正文），区分演示和真实发送
- 草稿和发送记录 `GLASSMAIL_KEEP_DAYS` 天后自动删除（默认 7 天）
- 支持本机开源模型：Ollama 起草、`scripts/local_whisper.py` 离线识别
- 支持千问 Qwen3-ASR 的识别格式；AI 回复带思考过程或多余文字时也能解析
- AI 不再编造内容：没说清要写什么、收件人不在通讯录，都会直接提示
- 眼镜出错画面可以直接「重说」
- 新增 `scripts/simulate_glasses.py`：没有眼镜也能在电脑上走完整流程
- 新增 `deploy/`：systemd 服务和 Caddy HTTPS 配置；新增部署文档和常见问题
- 设备 token 文件只有本人可读；格式错误的请求返回 400 而不是 500
- GitHub Actions：Windows / Linux、Python 3.10 / 3.13 测试，并检查有没有误提交密钥

## 0.1.0 — 2026-12-07

- 第一个版本：眼镜长按说话 → AI 起草 → 单击发送；SMTP 发信，可选 Telegram 记录
