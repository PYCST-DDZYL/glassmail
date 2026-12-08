# 隐私与安全

GlassMail 会替你发邮件，所以默认做得很保守。

## 设计

- **发之前一定要你确认。** AI 只生成草稿；只有眼镜上单击「发送」才会发。每封草稿只能发一次，15 分钟（`GLASSMAIL_DRAFT_TTL`）不确认就作废。发送失败不会自动重试，避免重复发送。
- **只能发给通讯录里的人。** 收件人地址只来自服务器上的 `contacts.json`，AI 的输出里出现的邮箱一律不用。
- **密钥只在服务器上。** API Key、邮箱密码、Telegram token 只写进 `server/.env`（`setup` 用隐藏输入，文件权限 600），不会出现在代码、眼镜、日志或接口返回里。
- **眼镜只拿一个设备 token。** 服务器只存它的 SHA-256 哈希；随时可以 `devices revoke` 吊销。安装时 token 通过临时文件传给眼镜，用完即删，不出现在命令行里。
- **限流。** 每副眼镜每小时最多发 `GLASSMAIL_MAX_SENDS_PER_HOUR` 封（默认 10）。
- **日志不含内容。** 服务器日志只记录请求路径、状态码和耗时。
- **数据定期删除。** 草稿和发送记录（含正文）`GLASSMAIL_KEEP_DAYS` 天后自动删除（默认 7）。
- **默认演示模式。** 新装好时 `GLASSMAIL_DRY_RUN=1`，邮件只写进 `server/data/outbox/`。
- **远程只走 HTTPS。** 安装脚本拒绝 `http://` 的远程服务器；服务器默认只监听 127.0.0.1。

## 你的内容会经过哪里

| 内容 | 经过 |
| --- | --- |
| 你说的话 | 眼镜自带识别：Rokid 眼镜的系统识别服务。服务器识别：你配置的 ASR（本机 Whisper 则不出电脑） |
| 识别出的文字、通讯录里的名字 | 你配置的 AI（本机 Ollama 则不出电脑） |
| 邮件 | 你的发件邮箱服务商 |
| 发送记录（收件人、主题、正文） | Telegram，仅当你配置了它 |

## 报告安全问题

请不要在公开 issue 里贴漏洞细节。请通过 GitHub 的 [Private vulnerability reporting](https://github.com/PYCST-DDZYL/glassmail/security/advisories/new) 私下报告。

提 issue 或求助时，**不要贴 `.env`、token、邮箱密码、API Key 或 `contacts.json`**。
