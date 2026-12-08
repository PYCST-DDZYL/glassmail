# 常见问题

**先跑 `python -m glassmail_server check`。** 它会逐项告诉你 AI、语音识别、邮箱、Telegram 哪一项不通，以及怎么改。

### 眼镜显示「眼镜没有授权」

token 不对或被吊销了。重新 `devices add` 生成一个，再用 `install.py` 装一次。

### 眼镜显示「连不上服务器」

- `--local` 安装：USB 线要一直连着，电脑上的 `serve` 要开着。重新插线后再运行一次 `install.py`（会重新做 `adb reverse`）。
- 远程服务器：在手机浏览器打开 `https://你的域名/api/health`，应该看到「眼镜没有授权」的 JSON，说明 HTTPS 和服务都通。

### 眼镜显示「服务器响应超时」

起草超过 60 秒。用本机小模型时，确认 `.env` 里有 `AI_CHAT_EXTRA={"reasoning_effort": "none"}`。
`check` 会显示起草用了几秒。

### 待机画面写的是「服务器识别」而不是「眼镜识别」

说明眼镜自带的语音识别不可用（或安装时加了 `--server-asr`），已自动改成把录音发给服务器识别。
这时服务器要配 `ASR_*`（见 [部署](deploy.md) 里的 Whisper），否则会提示「服务器也没配语音识别」。

### 「通讯录里没找到收件人」

说的名字要和 `contacts.json` 里的名字一样（「给张三发……」）。这是故意的：AI 不能给通讯录以外的人发邮件。
用 `python -m glassmail_server contacts` 查看现在的通讯录。

### 「发件邮箱登录失败」

Gmail 要用「应用专用密码」，QQ / 163 要用「授权码」，不是你平时登录的密码。重新运行 `setup` 填写。

### 发了，但对方没收到

- `python -m glassmail_server history` 看状态。标着「(演示)」的说明还在演示模式，只写进了 `server/data/outbox/`。
- 真实发送：`.env` 里 `GLASSMAIL_DRY_RUN=0`，然后重启 `serve`。
- 也看看对方的垃圾邮件箱。

### 能装在别的眼镜或手机上吗？

眼镜端是 Rokid AIUI 应用，只在 Rokid（乐奇）眼镜上跑。服务器端是普通的 HTTP 接口，`scripts/simulate_glasses.py` 就是一个不用眼镜的客户端示例。

### 会影响眼镜上已经装的其他应用吗？

不会。GlassMail 用自己的应用 ID，安装脚本还会检查装完后 Muse 是否还在。

### 眼镜丢了怎么办

```bash
python -m glassmail_server devices list
python -m glassmail_server devices revoke <id>
```

吊销后那副眼镜上的 token 立即失效。
