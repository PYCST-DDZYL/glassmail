#!/bin/bash
# GlassMail 一键安装（Mac）。用法：双击上一层的「双击安装（Mac）.command」。
# 测试用：--dry-run 只走提问、不写进眼镜；--skip-install 不重装、只改设置；ADB=/path/to/adb 指定 adb。
HERE="$(cd "$(dirname "$0")" && pwd)"
DRYRUN=0; [ "$1" = "--dry-run" ] && DRYRUN=1
SKIP_INSTALL=$DRYRUN; [ "$1" = "--skip-install" ] && SKIP_INSTALL=1
PKG=org.glassmail.local
URI=content://com.rokid.aiui.develop
LOCAL_PORT=18788

red()   { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
yellow(){ printf '\033[33m%s\033[0m\n' "$*"; }
cyan()  { printf '\n\033[36m==== %s ====\033[0m\n' "$*"; }
finish(){ echo; printf '按回车关闭窗口。'; read -r _; exit "$1"; }
ask()   { local v; if [ -n "$2" ]; then printf '%s（直接回车 = %s）：' "$1" "$2" >&2; else printf '%s：' "$1" >&2; fi
          read -r v; v="$(printf '%s' "$v" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"; [ -z "$v" ] && v="$2"; printf '%s' "$v"; }
ask_secret() { local v; echo "  （粘贴时看不到字是正常的：Cmd+V 粘贴，再按回车）" >&2; printf '%s：' "$1" >&2
          read -rs v; echo >&2; printf '%s' "$v" | tr -d '[:space:]'; }
open_page() { [ -z "$1" ] && return; local v; printf '  按回车在浏览器里打开这个网页（输入 n 跳过）：'; read -r v
          [ "$v" != "n" ] && { command -v open >/dev/null && open "$1" || echo "  请手动打开：$1"; }; }
# JSON 字符串转义（反斜杠、引号、控制字符）
jstr()  { printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr -d '\000-\037')"; }
# 从 JSON 里取一个简单字段（字符串、数字、true/false）
jget()  { printf '%s' "$1" | tr -d '\n' | sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\\(\\([^\"\\\\]\\|\\\\.\\)*\\)\".*/\\1/p;t;s/.*\"$2\"[[:space:]]*:[[:space:]]*\\([-0-9a-z.]*\\).*/\\1/p" | head -1 | sed 's#\\/#/#g'; }
result_data() { printf '%s' "$1" | tr -d '\n' | sed -n 's/.*result_data=\({.*}\)}\].*/\1/p'; }

if [ -z "$ADB" ]; then
  case "$(uname -m)" in arm64) ADB="$HERE/mac-arm64/adb";; *) ADB="$HERE/mac-intel/adb";; esac
fi
command -v xattr >/dev/null && xattr -dr com.apple.quarantine "$HERE" 2>/dev/null
chmod +x "$ADB" 2>/dev/null
adbq() { "$ADB" -s "$SERIAL" "$@" </dev/null 2>&1; }
dev()  { if [ -n "$2" ]; then result_data "$(adbq shell content call --uri $URI --method "$1" --arg "$2")"
         else result_data "$(adbq shell content call --uri $URI --method "$1")"; fi; }

echo
echo "  GlassMail · 在乐奇眼镜上用一句话发邮件"
echo "  这个工具会：① 把软件装到眼镜上  ② 填好你的邮箱和 AI  ③ 测试一次能不能用"
echo "  你的授权码和 Key 只存在你自己的眼镜里，不会发给任何其他人。"
for f in "$ADB" "$HERE/glassmail.apk" "$HERE/glassmail.aix" "$HERE/agent.json"; do
  [ -f "$f" ] || { red "缺少文件：$f"; yellow "请先把压缩包完整解压，再双击安装。"; finish 1; }
done
AGENT_ID="$(jget "$(cat "$HERE/agent.json")" agentId)"

# ---------- 1. 连接眼镜 ----------
cyan "第 1 步：连接眼镜"
echo "请确认：① 眼镜已开机；② 用【开发者数据线】（磁吸头）连电脑；③ 手机乐奇 App 里已打开「眼镜 ADB 调试」。"
"$ADB" start-server </dev/null >/dev/null 2>&1
SERIAL=""
while [ -z "$SERIAL" ]; do
  list="$("$ADB" devices </dev/null 2>/dev/null | tr -d '\r' | sed 1d)"
  ok="$(printf '%s\n' "$list" | awk '$2=="device"{print $1}')"
  n="$(printf '%s' "$ok" | grep -c .)"
  if [ "$n" -gt 1 ]; then  # 同时连着手机等设备时，自动挑出乐奇眼镜
    rokid="$(for s in $ok; do [ "$("$ADB" -s "$s" shell getprop ro.product.brand </dev/null 2>/dev/null | tr -d '\r')" = Rokid ] && echo "$s"; done)"
    [ -n "$rokid" ] && { ok="$rokid"; n="$(printf '%s' "$ok" | grep -c .)"; }
  fi
  if [ "$n" = "1" ]; then SERIAL="$ok"; break; fi
  if [ "$n" -gt 1 ]; then
    yellow "电脑上连着 $n 台安卓设备："; i=0
    for s in $ok; do i=$((i+1)); echo "  [$i] $s"; done
    p="$(ask "输入眼镜前面的数字")"; SERIAL="$(printf '%s\n' "$ok" | sed -n "${p}p")"; continue
  fi
  if printf '%s' "$list" | grep -q unauthorized; then
    yellow "眼镜连上了，但还没允许这台电脑调试。戴上眼镜，看到「允许 USB 调试吗？」就选【允许】。"
  else
    yellow "没找到眼镜：检查眼镜开机、开发者数据线、手机 App 里的「眼镜 ADB 调试」。"
  fi
  printf '处理好以后按回车重新检测：'; read -r _
done
green "已连接眼镜：$(adbq shell getprop ro.product.model | tr -d '\r')"

# ---------- 2. 安装软件 ----------
cyan "第 2 步：安装软件"
if [ $SKIP_INSTALL = 1 ]; then echo "（跳过安装）"; else
  echo "正在安装后台服务……"
  out="$(adbq install -r "$HERE/glassmail.apk")"
  if ! printf '%s' "$out" | grep -q Success && printf '%s' "$out" | grep -qE 'UPDATE_INCOMPATIBLE|SIGNATURES'; then
    yellow "眼镜上有一个签名不同的旧版 GlassMail，要先卸载（旧设置和联系人会清掉）。"
    [ "$(ask "输入 y 卸载旧版并继续，直接回车退出")" = "y" ] && { adbq uninstall $PKG >/dev/null; out="$(adbq install -r "$HERE/glassmail.apk")"; }
  fi
  printf '%s' "$out" | grep -q Success || { red "后台服务安装失败：$(printf '%s' "$out" | tail -2)"; finish 1; }
  green "后台服务 ✔"
  echo "正在安装眼镜上的邮件页面（邮件助手）……"
  prep="$(dev prepare)"
  [ "$(jget "$prep" ready)" = "true" ] || { red "这副眼镜不支持安装开发者页面，请把眼镜系统和乐奇 App 升到最新版。"; finish 1; }
  inbox="$(jget "$prep" inboxPath)"; inbox="${inbox%/}"; [ -z "$inbox" ] && inbox=/sdcard/aiui/package/.staging/adb
  tmp="$(mktemp -d)"; cp "$HERE/glassmail.aix" "$tmp/package.aix"; cp "$HERE/agent.json" "$tmp/agent.json"
  adbq shell rm -f "$inbox/package.aix" "$inbox/agent.json" >/dev/null
  adbq push "$tmp/package.aix" "$tmp/agent.json" "$inbox/" >/dev/null; rm -rf "$tmp"
  apply="$(dev apply)"
  [ "$(jget "$apply" agentId)" = "$AGENT_ID" ] || { red "邮件页面安装失败：$(jget "$apply" errorCode)"; finish 1; }
  status="$(dev status "$(jget "$apply" operationId)")"
  printf '%s' "$status" | grep -q ENGINE_INCOMPATIBLE && { red "眼镜系统版本太旧，请在乐奇 App 里升级眼镜系统。"; finish 1; }
  green "邮件页面 ✔"
fi

# ---------- 3. 设置 ----------
mail_info() {  # domain -> host|port|label|url|how
  local qq="smtp.qq.com|465|QQ 邮箱|https://mail.qq.com|登录 QQ 邮箱网页版 → 右上角「设置」→「账号与安全」→「安全设置」→ 开启「POP3/IMAP/SMTP 服务」→ 按提示用手机验证 → 得到授权码"
  local ne="POP3/SMTP/IMAP」→ 开启「SMTP 服务」→ 按提示验证 → 得到授权码（只显示一次，先复制好）"
  case "$1" in
    qq.com|foxmail.com|vip.qq.com) echo "$qq";;
    163.com) echo "smtp.163.com|465|网易 163 邮箱|https://mail.163.com|登录 163 邮箱网页版 → 顶部「设置」→「$ne";;
    126.com) echo "smtp.126.com|465|网易 126 邮箱|https://mail.126.com|登录 126 邮箱网页版 → 顶部「设置」→「$ne";;
    yeah.net) echo "smtp.yeah.net|465|网易 yeah.net 邮箱|https://mail.yeah.net|登录邮箱网页版 → 顶部「设置」→「$ne";;
    sina.com) echo "smtp.sina.com|465|新浪邮箱|https://mail.sina.com.cn|登录新浪邮箱网页版 → 设置 → 客户端 POP/IMAP/SMTP → 开启 SMTP 服务 → 得到授权码";;
    139.com) echo "smtp.139.com|465|139 邮箱|https://mail.10086.cn|登录 139 邮箱网页版 → 设置 → 邮箱协议设置 → 开启 SMTP 服务 → 得到授权码";;
    gmail.com|googlemail.com) echo "smtp.gmail.com|465|Gmail|https://myaccount.google.com/apppasswords|Google 账号要先开「两步验证」，再到这个网页创建「应用专用密码」（16 位）。注意：国内网络连不上 Gmail，眼镜要能访问境外网络";;
  esac
}
ask_mail() {
  cyan "设置 1/2：发件邮箱（用来发信的邮箱）"
  echo "推荐 QQ 邮箱或 163 邮箱：国内网络直接能用。"
  while true; do
    M_USER="$(ask "你的邮箱地址" "$CUR_USER")"
    printf '%s' "$M_USER" | grep -qE '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' || { red "邮箱格式不对，例如 12345678@qq.com"; continue; }
    domain="$(printf '%s' "${M_USER#*@}" | tr 'A-Z' 'a-z')"
    case "$domain" in outlook.*|hotmail.*|live.*|msn.*) yellow "微软的 Outlook / Hotmail 已经不允许第三方软件用密码发信，暂时用不了。请换 QQ 或 163 邮箱。"; continue;; esac
    info="$(mail_info "$domain")"
    if [ -z "$info" ]; then
      echo "这个邮箱是哪家的？  1. 腾讯企业邮箱   2. 阿里企业邮箱   3. 网易企业邮箱   4. 其他（自己填）"
      case "$(ask "输入数字" 1)" in
        1) info="smtp.exmail.qq.com|465|腾讯企业邮箱|https://exmail.qq.com|登录企业邮箱网页版 → 设置 → 客户端设置 → 开启 SMTP 服务；开了安全登录的话，在「微信绑定」里生成客户端专用密码";;
        2) info="smtp.qiye.aliyun.com|465|阿里企业邮箱|https://qiye.aliyun.com|一般直接用邮箱密码；开了二次验证的话，在设置里生成三方客户端安全密码";;
        3) info="smtp.qiye.163.com|465|网易企业邮箱|https://qiye.163.com|登录企业邮箱网页版 → 设置 → 客户端设置 → 开启 SMTP；有客户端授权码就用授权码";;
        *) info="$(ask "发信服务器地址（SMTP，例如 smtp.example.com）")|$(ask "端口" 465)|你的邮箱||在邮箱设置里开启 SMTP 服务，拿到授权码";;
      esac
    fi
    IFS='|' read -r M_HOST M_PORT label url how <<EOF
$info
EOF
    echo; echo "需要的是【授权码】，不是邮箱登录密码。$label 的授权码这样拿："; echo "  $how"
    open_page "$url"
    keep=0; [ "$CONFIGURED" = "true" ] && [ "$CUR_USER" = "$M_USER" ] && keep=1
    if [ $keep = 1 ]; then M_PASS="$(ask_secret "粘贴授权码（直接回车 = 不改）")"; else M_PASS="$(ask_secret "粘贴授权码")"; fi
    [ -z "$M_PASS" ] && [ $keep = 0 ] && { red "授权码不能为空。"; continue; }
    M_SIG="$(ask "邮件结尾的署名（可以留空，例如你的名字）" "$CUR_SIG")"
    MAIL_SET=1; return
  done
}
AI_LIST="DeepSeek（推荐：国内直连、便宜）|https://api.deepseek.com|deepseek-flash|{\"thinking\":{\"type\":\"disabled\"}}|https://platform.deepseek.com/api_keys|手机号注册登录 → 先在「充值」里充几块钱（一封邮件花不到一分钱）→「API keys」→ 创建 → 复制
智谱 GLM|https://open.bigmodel.cn/api/paas/v4|glm-5.3-flashx|{}|https://bigmodel.cn/usercenter/proj-mgmt/apikeys|注册登录 → 实名认证 →「API Key」→ 添加新的 API Key → 复制
Kimi（月之暗面）|https://api.moonshot.cn/v1|kimi-k3.1-pro-highspeed|{\"reasoning_effort\":\"low\"}|https://platform.kimi.com/console/api-keys|注册登录 → 充值 →「API Key 管理」→ 新建 → 复制
通义千问（阿里云百炼）|https://dashscope.aliyuncs.com/compatible-mode/v1|qwen3.8-flash|{\"enable_thinking\":false}|https://bailian.console.aliyun.com|阿里云账号登录百炼控制台 → 开通服务 →「API-Key」→ 创建 → 复制
MiniMax|https://api.minimax.cn/v1|MiniMax-M3|{\"thinking\":{\"type\":\"disabled\"}}|https://platform.minimax.cn/user-center/basic-information/interface-key|注册登录 → 充值 →「接口密钥」→ 创建 → 复制
OpenCode Go 订阅（要能访问境外网络）|https://opencode.ai/inference/go/openai/v1|gpt-6-luna|{\"reasoning_effort\":\"low\"}|https://opencode.ai|登录 → Go 控制台 → API Keys → 创建 → 复制"
ask_ai() {
  cyan "设置 2/2：AI（负责把你说的话写成邮件）"
  local i=0 def=1 count
  count="$(printf '%s\n' "$AI_LIST" | grep -c .)"
  while IFS='|' read -r name base _ _ _ _; do i=$((i+1)); echo "  $i. $name"; [ "$base" = "$CUR_AI" ] && def=$i; done <<EOF
$AI_LIST
EOF
  echo "  $((count+1)). 其他（兼容 OpenAI 接口的服务）"
  while true; do
    p="$(ask "选哪个（输入数字）" "$def")"
    printf '%s' "$p" | grep -qE '^[0-9]+$' && [ "$p" -ge 1 ] && [ "$p" -le $((count+1)) ] && break
    red "只要输入 1 到 $((count+1)) 的数字，Key 在下一步填。"
  done
  if [ "$p" -le "$count" ]; then
    IFS='|' read -r name A_BASE A_MODEL A_EXTRA url how <<EOF
$(printf '%s\n' "$AI_LIST" | sed -n "${p}p")
EOF
    echo; echo "API Key 这样拿："; echo "  $how"; open_page "$url"
  else
    A_BASE="$(ask "接口地址（一般以 /v1 结尾）" "$CUR_AI")"; A_MODEL="$(ask "模型名")"; A_EXTRA="{}"
  fi
  keep=0; [ "$CONFIGURED" = "true" ] && [ "$CUR_AI" = "$A_BASE" ] && keep=1
  while true; do
    if [ $keep = 1 ]; then A_KEY="$(ask_secret "粘贴 API Key（直接回车 = 不改）")"; else A_KEY="$(ask_secret "粘贴 API Key")"; fi
    [ -n "$A_KEY" ] || [ $keep = 1 ] && break; red "Key 不能为空。"
  done
  AI_SET=1
}
session() {
  NONCE="$(LC_ALL=C tr -dc 'a-f0-9' </dev/urandom | head -c 32)"
  # 设置码走只有 USB 调试（adb）才能发的通道；眼镜上别的应用发不了。
  # 乐奇不让广播发给没在运行的应用，所以先把 GlassMail 打开，再发设置码，再刷新画面。
  adbq shell am start -n $PKG/.MainActivity >/dev/null
  for _ in $(seq 1 20); do [ -n "$(adbq shell pidof $PKG | tr -d '\r')" ] && break; sleep 0.25; done
  adbq shell am broadcast -f 0x20 -n $PKG/.SetupReceiver --es setup_nonce "$NONCE" >/dev/null
  adbq shell am start -n $PKG/.MainActivity >/dev/null
  adbq forward tcp:$LOCAL_PORT tcp:8788 >/dev/null
  for _ in $(seq 1 30); do curl -s --noproxy '*' -m 2 "http://127.0.0.1:$LOCAL_PORT/api/health" >/dev/null && return 0; sleep 0.5; done
  return 1
}
post() { curl -s --noproxy '*' -m 120 -H 'Content-Type: application/json; charset=utf-8' --data-binary @- "http://127.0.0.1:$LOCAL_PORT/setup"; }
body() {
  local b="{\"nonce\":$(jstr "$NONCE")"
  if [ "$MAIL_SET" = 1 ]; then
    b="$b,\"smtp_host\":$(jstr "$M_HOST"),\"smtp_port\":${M_PORT:-465},\"smtp_user\":$(jstr "$M_USER"),\"smtp_pass\":$(jstr "$M_PASS"),\"from_name\":$(jstr "$M_SIG")"
    [ "$CONFIGURED" != "true" ] && b="$b,\"contacts\":{\"我自己\":$(jstr "$M_USER")}"
  fi
  [ "$AI_SET" = 1 ] && b="$b,\"ai_base\":$(jstr "$A_BASE"),\"ai_model\":$(jstr "$A_MODEL"),\"ai_key\":$(jstr "$A_KEY"),\"ai_extra\":$A_EXTRA"
  printf '%s}' "$b"
}
unforward() { adbq forward --remove tcp:$LOCAL_PORT >/dev/null; }

cyan "第 3 步：填写邮箱和 AI"
session || { red "眼镜上的 GlassMail 后台没有响应，请拔掉数据线再插上，重新双击安装。"; unforward; finish 1; }
cur="$(printf '{"nonce":%s,"status_only":true}' "$(jstr "$NONCE")" | post)"
CONFIGURED="$(jget "$cur" configured)"; CUR_USER="$(jget "$cur" smtp_user)"; CUR_AI="$(jget "$cur" ai_base)"; CUR_SIG="$(jget "$cur" from_name)"
MAIL_SET=0; AI_SET=0
if [ "$CONFIGURED" = "true" ]; then
  green "这副眼镜已经设置过：发件邮箱 $CUR_USER，AI $CUR_AI"
  echo "要改哪一项？  1 = 都不改（直接用）   2 = 改邮箱   3 = 改 AI   4 = 都改"
  case "$(ask "输入数字" 1)" in 2) ask_mail;; 3) ask_ai;; 4) ask_mail; ask_ai;; esac
else
  echo "接下来要填两样东西，大约 5 分钟。没有的话，跟着提示去网页上拿，拿到再回来粘贴。"
  ask_mail; ask_ai
fi
if [ $DRYRUN = 1 ]; then
  echo; echo "（试运行：以下内容不会写进眼镜；授权码和 Key 只显示位数）"
  body | sed -E 's/("smtp_pass":")[^"]*/\1***/; s/("ai_key":")[^"]*/\1***/'; echo
  echo "授权码 ${#M_PASS} 位，Key ${#A_KEY} 位"; unforward; adbq shell am start -n $PKG/.MainActivity --ez setup_done true >/dev/null; finish 0
fi
while true; do
  echo; echo "正在保存到眼镜并测试邮箱登录和 AI（最多一分钟）……"
  session >/dev/null
  r="$(body | post)"
  if [ -z "$(jget "$r" token)" ]; then red "保存失败：$(jget "$r" message)"; else
    mail="$(jget "$r" mail)"; ai="$(jget "$r" ai)"
    [ "$mail" = ok ] && green "  邮箱登录：成功 ✔" || red "  邮箱登录：失败 ✘  $mail"
    [ "$ai" = ok ] && green "  AI：可用 ✔" || red "  AI：失败 ✘  $ai"
    [ "$mail" = ok ] && [ "$ai" = ok ] && break
    [ "$mail" != ok ] && yellow "邮箱没通过：最常见是填成了登录密码（要填授权码），或还没开启 SMTP 服务；「连不上」是眼镜没联网，或 Gmail 在国内连不上。"
    [ "$ai" != ok ] && yellow "AI 没通过：Key 复制不全、账户没余额，或选了境外 AI 但眼镜访问不了境外网络（换 DeepSeek）。"
  fi
  echo "  1 = 重填邮箱   2 = 重填 AI   3 = 再测一次   直接回车 = 先这样，退出"
  case "$(ask "输入数字")" in 1) ask_mail;; 2) ask_ai;; 3) ;; *) unforward; adbq shell am start -n $PKG/.MainActivity --ez setup_done true >/dev/null; yellow "改好后重新双击安装即可。"; finish 1;; esac
done
unforward
TOKEN="$(jget "$r" token)"
adbq shell am start -n $PKG/.MainActivity --ez setup_done true >/dev/null  # 关掉眼镜上「设置中」的画面

cyan "第 4 步：打开邮件助手"
tmp="$(mktemp)"
# 参数里有 token：写成眼镜上的一次性小脚本，执行完立刻删掉（JSON 里没有单引号）
json="{\"agentId\":$(jstr "$AGENT_ID"),\"path\":\"pages/index/index\",\"target\":\"_blank\",\"params\":{\"server\":\"http://127.0.0.1:8788\",\"token\":$(jstr "$TOKEN"),\"asr\":\"auto\"}}"
printf "content call --uri %s --method open --arg '%s'\nrm -f \"\$0\"\n" "$URI" "$json" > "$tmp"
adbq push "$tmp" /data/local/tmp/glassmail-open.sh >/dev/null; rm -f "$tmp"
for _ in 1 2 3; do adbq shell input keyevent 4 >/dev/null; done
open_r="$(adbq shell sh /data/local/tmp/glassmail-open.sh)"
adbq shell rm -f /data/local/tmp/glassmail-open.sh >/dev/null
printf '%s' "$open_r" | grep -q '"ok":true' && green "眼镜上已经打开邮件助手 ✔" || yellow "没能自动打开，戴上眼镜对乐奇说「打开邮件助手」即可。"

cyan "装好了，可以拔掉数据线"
echo "以后这样用（眼镜连着 Wi-Fi 或手机热点就行，不用电脑）："
echo "  · 打开：对眼镜说「乐奇，打开邮件助手」"
echo "  · 写信：单击「说话」，说「给我自己发邮件，说明天下午三点开会」，再单击结束 → 看一眼 → 选「发送」"
echo "  · 加联系人：单击「说话」，说「添加联系人，张三，邮箱 Z H A N G 艾特 163 点 com」→「保存」"
echo "  · 改信：草稿上选「修改」，说「最后加一句谢谢」；说「撤销」回到上一版"
echo; echo "要换邮箱或 AI：重新连上数据线，再双击一次安装。"
finish 0
