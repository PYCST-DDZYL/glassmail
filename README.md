# GlassMail

[![test](https://github.com/PYCST-DDZYL/glassmail/actions/workflows/test.yml/badge.svg)](https://github.com/PYCST-DDZYL/glassmail/actions/workflows/test.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

在 Rokid（乐奇）眼镜上，用一句话发邮件。

长按触摸板说「给张三发邮件，说明天的会改到下午三点」→ 眼镜显示 AI 起草的邮件 → 单击「发送」。

![眼镜上的四个画面：待机、正在听、AI 草稿、已发送](docs/screens.png)

<sub>示意图：按眼镜界面的样式在电脑上渲染，不是真机截图。</sub>

[English](README.en.md)

## 特点

- **先看再发**：AI 只起草，你在眼镜上看过、单击「发送」才会发出；一封草稿只能发一次，15 分钟不确认就作废
- **只发给通讯录里的人**：收件人必须在服务器的 `contacts.json` 里，AI 编不出新地址
- **Key 不出服务器**：API Key、邮箱密码只放在你自己服务器的 `.env` 里，眼镜上只有一个可吊销的设备 token
- **可以完全本机**：用 Ollama 起草、Whisper 识别，内容不出你的电脑，不花钱
- **默认演示模式**：邮件先写进 `server/data/outbox/`，确认没问题再打开真实发送
- **服务器零依赖**：纯 Python 标准库；可选每发一封在 Telegram 记一条

## 怎么工作

```mermaid
flowchart LR
  A[眼镜<br>长按说话] -->|文字（眼镜自带识别）<br>或录音| B[你的服务器]
  B -->|起草| C[AI<br>Ollama / OpenAI / 千问…]
  C --> B
  B -->|草稿| A
  A -->|单击「发送」| B
  B -->|SMTP| D[收件人]
  B -.->|可选记录| E[Telegram]
```

眼镜优先用自带的语音识别，只把文字发给服务器；自带识别用不了时，自动改成把录音发给服务器识别。

## 快速开始

需要：Python 3.10+。装到眼镜上另需 [adb](https://developer.android.com/tools/releases/platform-tools) 和 `npm i -g @yodaos-pkg/aix-cli`。

```bash
cd server
python -m glassmail_server setup                # 按提示选 AI、填邮箱和联系人；密码输入时不显示
python -m glassmail_server check                # 逐项检查能不能连通（不会发邮件）
python -m glassmail_server devices add my-glasses --token-file ../tokens/my.token
python -m glassmail_server serve
```

没有眼镜也能先试，另开一个终端，在电脑上模拟眼镜：

```bash
python scripts/simulate_glasses.py --token-file tokens/my.token --text "给张三发邮件，说明天的会改到下午三点"
```

用 USB 连上眼镜安装（不影响眼镜上的其他应用）：

```bash
python scripts/install.py --serial <眼镜序列号> --token-file tokens/my.token --local
```

`--local` 让眼镜通过 USB 线连这台电脑；拔线后要用，见 [部署到服务器](docs/deploy.md)。

确认演示没问题后，在 `server/.env` 里设 `GLASSMAIL_DRY_RUN=0`，就会真的发出。

## 常用命令

在 `server/` 目录里运行 `python -m glassmail_server …`：

| 命令 | 作用 |
| --- | --- |
| `setup` | 问答式填写 `.env`（AI、语音识别、邮箱、Telegram） |
| `check` | 逐项测试配置，不发邮件；`--telegram-test` 额外发一条 Telegram 测试消息 |
| `serve` | 启动服务器（默认只监听 127.0.0.1:8787） |
| `history` | 最近的草稿和发送结果（不显示正文） |
| `contacts` | 查看通讯录 |
| `devices add/list/revoke` | 添加眼镜、列出、吊销（眼镜丢了就吊销） |

## 更多

- [部署到服务器（HTTPS）和本机开源模型](docs/deploy.md)
- [常见问题](docs/faq.md)
- [隐私与安全](SECURITY.md)
- [更新记录](CHANGELOG.md)

> 早期版本。电脑端已完整测试；眼镜自带语音识别还没在真机上验证过，用不了时会自动改用服务器识别。

## 许可

Apache-2.0。录音模块和安装方式参考自 [Eis4TY/rokid-muse-aiui](https://github.com/Eis4TY/rokid-muse-aiui)，详见 [NOTICE](NOTICE)。本项目与 Rokid、Meta、Muse 无关。
