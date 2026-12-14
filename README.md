<p align="center"><img src="assets/icon.png" width="128" alt="GlassMail"></p>

# GlassMail

[![test](https://github.com/PYCST-DDZYL/glassmail/actions/workflows/test.yml/badge.svg)](https://github.com/PYCST-DDZYL/glassmail/actions/workflows/test.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

在 Rokid（乐奇）眼镜上，用一句话发邮件。

单击触摸板，说「给张三发邮件，说明天的会改到下午三点」，再单击结束 → 眼镜显示 AI 起草的邮件 → 单击「发送」。

![眼镜上的四个画面：待机、正在听、AI 草稿、已发送](docs/screens.png)

<sub>示意图：按眼镜界面的样式在电脑上渲染，不是真机截图。</sub>

[English](README.en.md)

## 眼镜独立版（推荐）：不用电脑，出门也能发

装好以后，眼镜自己联网完成语音识别、AI 起草和发信，不经过任何电脑，也没有我们的服务器。

**启动**：对眼镜说「乐奇，打开邮件助手」，进入写邮件界面。

**用法**
- **写信**：单击「说话」，说「给张三发邮件，说明天的会改到下午三点」，再单击结束。看过草稿后选「发送」，发出前有 5 秒可以取消。
- **改信**：在草稿界面选「修改」，说「最后加一句谢谢」。说「撤销」回到上一版。
- **加联系人**：单击「说话」，说「添加联系人，张三，邮箱 Z H A N G 艾特 163 点 com」，看清后选「保存」。说错了就选「修改」，比如说「第三个字母改成 E」。

**每个人自己准备（只需一次）**
1. 自己的邮箱，以及它的 SMTP 授权码或应用专用密码。QQ、163、Gmail、Outlook 都可以。
2. 自己的 AI Key，任选一家：DeepSeek、智谱、Kimi、MiniMax、通义千问、OpenCode Go，或其他兼容 OpenAI 接口的服务。
3. 一台装好 adb、Rokid `aix`、Android SDK 和 JDK 17 的电脑，只在安装时用。

**安装**：眼镜用 USB 连电脑，运行下面两条命令。

```
python scripts/build_glasses_service.py --sdk <Android SDK 目录> --jdk <JDK 17 目录>
python scripts/setup_local.py --serial <眼镜序列号>
```

脚本会把应用装到眼镜上，然后问你邮箱、授权码（输入时不显示）和 AI Key，并测试一次邮箱登录和 AI。测试通过后就可以拔线。以后要改设置，再运行一次即可。

**联网**：眼镜连上 Wi-Fi 或手机热点就能用。语音识别用眼镜自带的；起草和修改调用你填的 AI；发信时眼镜直接连你的邮箱服务器。在国内使用 Gmail 或境外 AI，需要眼镜所在的网络能访问境外服务。用 QQ、163 邮箱加国内 AI 最稳。

**隐私**
- 邮箱密码、AI Key 和通讯录只存在这副眼镜的应用私有目录里，并且禁止安卓备份。它们不会上传到 GitHub，也不会发到任何我们的服务器。
- 眼镜上的服务只接受眼镜自己访问，同一个 Wi-Fi 里的其他设备连不进来。每次请求还要带上设置时生成的 token。
- GlassMail 只发信，不读收件箱。
- 只能发给通讯录里的人，而且每封都要你看过、确认后才会发出。

> 下面介绍的是电脑服务器版：眼镜通过你自己电脑上的服务器起草和发信。

## 乐奇眼镜安装与验证

GlassMail 是运行在乐奇眼镜上的 **AIUI 应用**。安装脚本通过 USB 和 Rokid 的 `aix` 工具把应用装到眼镜，并打开眼镜里的 GlassMail 页面。应用使用自己的 ID，可以和 Muse 共存。

安装需要眼镜支持 AIUI 开发者安装，并能通过 USB 调试被 ADB 识别。目前已通过 AIX 打包、眼镜端自动测试和电脑模拟流程。乐奇真机上的安装、镜片显示、触摸板、麦克风和完整发送流程仍待验收，因此目前没有已验证的兼容机型清单。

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
  A[眼镜<br>单击说话] -->|文字（眼镜自带识别）<br>或录音| B[你的服务器]
  B -->|起草| C[AI<br>Ollama / OpenAI / 千问…]
  C --> B
  B -->|草稿| A
  A -->|单击「发送」| B
  B -->|SMTP| D[收件人]
  B -.->|可选记录| E[Telegram]
```

1. 单击触摸板开始说话，说完再单击一下结束。应用优先调用眼镜系统的语音识别，向 GlassMail 服务器发送转写文字。系统识别不可用时，应用改用录音，转写由已配置的服务器语音识别服务完成。
2. 服务器根据通讯录和转写内容起草邮件，眼镜显示收件人、主题和正文。
3. 在眼镜上确认后，服务器通过 SMTP 发邮件。默认演示模式会把邮件存成服务器上的 `.eml` 文件。Telegram 可以选配为发送记录。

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

## 许可

Apache-2.0。录音模块和安装方式参考自 [Eis4TY/rokid-muse-aiui](https://github.com/Eis4TY/rokid-muse-aiui)，详见 [NOTICE](NOTICE)。本项目与 Rokid、Meta、Muse 无关。
