# GlassMail

在 Rokid（乐奇）眼镜上，用一句话发邮件。

长按触摸板说「给张三发邮件，说明天的会改到下午三点」→ 眼镜显示 AI 起草的邮件 → 单击「发送」。

> 早期版本，开发中。

## 组成

- `glasses/`：眼镜上的 AIUI 应用。用眼镜自带的语音识别听你说话，显示草稿，确认后发送
- `server/`：你自己的服务器。AI 起草、发邮件，可选 Telegram 记录（纯 Python，无依赖）

API Key 和邮箱密码只放在服务器的 `server/.env` 里，不进代码，也不进眼镜。
想完全不花钱、内容不出电脑，可以用本机开源模型（Ollama）起草。

## 使用

```bash
cd server
python -m glassmail_server setup     # 按提示选 AI、填邮箱；密码输入时不显示
python -m glassmail_server check     # 逐项检查能不能连通（不会发邮件）
python -m glassmail_server devices add my-glasses --token-file ../tokens/my.token
python -m glassmail_server serve
```

没有眼镜也能先试，在电脑上模拟眼镜：

```bash
python scripts/simulate_glasses.py --token-file tokens/my.token --text "给张三发邮件，说明天的会改到下午三点"
```

用 USB 连上眼镜，再开一个终端安装：

```bash
python scripts/install.py --serial <眼镜序列号> --token-file tokens/my.token --local
```

默认是演示模式：邮件只存进 `server/data/outbox/`，不会真的发出去。确认没问题后，在 `.env` 里设 `GLASSMAIL_DRY_RUN=0`。

眼镜自带识别用不了时，会自动改成把录音发给服务器识别，这时需要在 `.env` 里配 `ASR_*`。可以用本机开源 Whisper：`python scripts/local_whisper.py`。

## 许可

Apache-2.0。录音模块和安装方式参考自 [Eis4TY/rokid-muse-aiui](https://github.com/Eis4TY/rokid-muse-aiui)，详见 [NOTICE](NOTICE)。本项目与 Rokid、Meta、Muse 无关。
