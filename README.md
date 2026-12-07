# GlassMail

在 Rokid（乐奇）眼镜上，用一句话发邮件。

> 长按触摸板说「给张三发邮件，说明天的会改到下午三点」→ 眼镜上显示 AI 起草的邮件 → 单击「发送」才会发出。

**状态：早期版本（0.1）**，还在开发中。

## 怎么工作

```
眼镜（AIUI 应用）──HTTPS──▶ 你自己的服务器 ──▶ 你自己的 AI API（语音转文字 + 起草）
   录音 / 显示草稿 / 确认            │
                                    ├──▶ 你自己的邮箱（SMTP）发出
                                    └──▶ 可选：Telegram 记一条「已发送」
```

- **眼镜端**：`glasses/`，Rokid AIUI 应用（Ink 页面）。只负责录音、显示草稿和确认，不保存任何密钥。
- **服务器**：`server/`，只用 Python 标准库，没有第三方依赖。
- **你的数据只在你自己手里**：AI Key、邮箱密码、Telegram token 只写在服务器的 `.env` 里，不进代码、不进眼镜、不进日志。

## 安全设计

- 只能发给 `contacts.json` 里列出的人。AI 听错名字时会报错，不会发给陌生地址。
- 发送前必须在眼镜上确认；一封草稿只能发一次，15 分钟内不确认就作废。
- 每台眼镜一个设备 token，服务器只存哈希，可以随时吊销。
- 每小时发送上限（默认 10 封）。
- 默认是**演示模式**（`GLASSMAIL_DRY_RUN=1`）：邮件只写进 `server/data/outbox/*.eml`，不会真正发出。

## 快速开始

需要：Python 3.10+、Node.js（跑测试用）、[aix-cli](https://www.npmjs.com/package/@yodaos-pkg/aix-cli)（`npm i -g @yodaos-pkg/aix-cli`）、adb，以及一副开启了开发者模式的 Rokid 眼镜。

```bash
cd server
cp .env.example .env                      # 填你自己的 AI Key 和邮箱（不填也能用演示模式试）
cp contacts.example.json contacts.json    # 写上你的联系人
python -m glassmail_server devices add my-glasses --token-file ../tokens/my-glasses.token
python -m glassmail_server serve          # 默认 http://127.0.0.1:8787
```

另开一个终端，用 USB 连上眼镜：

```bash
python scripts/install.py --serial <眼镜序列号> --token-file tokens/my-glasses.token --local
```

`--local` 通过 `adb reverse` 让眼镜访问这台电脑上的服务器，适合试用。长期使用时，把服务器部署到一台有 HTTPS 的机器上，安装时改用 `--server https://你的域名`。

不配 AI Key 时，服务器用一个简单的「演示起草器」（只认「给某某发邮件，说……」这种句式），也不能识别语音。可以先加 `--demo-text "给张三发邮件，说你好"` 把整个流程走一遍。

## 眼镜上的操作

| 操作 | 作用 |
|---|---|
| 长按触摸板 | 开始说话，松开结束 |
| 单击 | 执行高亮的按钮（发送 / 重说 / 取消） |
| 前后滑动 | 切换按钮，或滚动长邮件 |
| 返回 | 取消录音或丢弃草稿 |

## 配置 AI

任何 OpenAI 兼容接口都可以用，在 `.env` 里设置：

```
AI_BASE_URL=https://api.openai.com/v1      # 或其他兼容地址
AI_API_KEY=...
AI_CHAT_MODEL=...         # 用来起草邮件的模型
AI_TRANSCRIBE_MODEL=...   # 语音转文字模型
```

模型名以服务商当前的文档为准。

## 测试

```bash
cd server && python -m unittest discover -s tests
cd glasses && node --test tests/
```

## 计划

- [ ] 在真机上完成语音实测
- [ ] 部署指南（HTTPS）
- [ ] 历史记录
- [ ] 实时语音对话

## 致谢与许可

眼镜端的录音模块和 AIUI 安装方式参考并改写自 [Eis4TY/rokid-muse-aiui](https://github.com/Eis4TY/rokid-muse-aiui)（Apache-2.0），详见 [NOTICE](NOTICE)。

本项目以 [Apache-2.0](LICENSE) 许可发布。这是个人项目，与 Rokid、Meta 及 Muse 没有关联。
