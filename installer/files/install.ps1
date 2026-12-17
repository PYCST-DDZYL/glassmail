# GlassMail 一键安装（Windows）
# 用法：双击上一层的「双击安装（Windows）.bat」。
# 测试用：-DryRun 只走提问、不写进眼镜；-Device 指定眼镜序列号；-KeepSettings 不问、保留眼镜上的设置。
param(
    [switch]$DryRun,
    [switch]$KeepSettings,
    [string]$Device = ""
)

$ErrorActionPreference = "Continue"
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { $Host.UI.RawUI.WindowTitle = "GlassMail 安装" } catch {}
# 电脑开着代理（翻墙软件）时，别让到眼镜的本机连接走代理
[System.Net.WebRequest]::DefaultWebProxy = New-Object System.Net.WebProxy

$here  = Split-Path -Parent $MyInvocation.MyCommand.Path
$adb   = Join-Path $here "win\adb.exe"
$apk   = Join-Path $here "glassmail.apk"
$aix   = Join-Path $here "glassmail.aix"
$agent = Join-Path $here "agent.json"
$PKG   = "org.glassmail.local"
$URI   = "content://com.rokid.aiui.develop"
$AGENT_ID = (Get-Content -LiteralPath $agent -Raw -Encoding UTF8 | ConvertFrom-Json).agentId
$LOCAL_PORT = 18788

function Say([string]$t, [string]$c = "Gray") { Write-Host $t -ForegroundColor $c }
function Title([string]$t) { Write-Host ""; Write-Host "==== $t ====" -ForegroundColor Cyan }
function Finish([int]$code) {
    Write-Host ""; Write-Host "按回车关闭窗口。" -ForegroundColor Yellow -NoNewline; [void](Read-Host)
    exit $code
}
function Ask([string]$prompt, [string]$default = "") {
    $tail = if ($default) { "（直接回车 = $default）" } else { "" }
    $v = Read-Host "$prompt$tail"
    if ($null -eq $v) { $v = "" }
    $v = $v.Trim()
    if (-not $v) { return $default }
    return $v
}
function Ask-Secret([string]$prompt) {
    Say "  （粘贴时看不到字是正常的：右键或 Ctrl+V 粘贴，再按回车）" DarkGray
    if ([Console]::IsInputRedirected) { $v = Read-Host $prompt; if ($null -eq $v) { $v = "" }; return $v.Trim() }  # 自动测试用
    $s = Read-Host $prompt -AsSecureString
    $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
    try { return ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)).Trim() }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}
function Open-Page([string]$url) {
    if (-not $url) { return }
    $v = Read-Host "  按回车在浏览器里打开这个网页（输入 n 跳过）"
    if ($v -ne "n") { try { Start-Process $url } catch { Say "  打不开浏览器，请手动打开：$url" Yellow } }
}
function Run-Adb([string[]]$a) {
    # 喂空输入：adb shell 会读键盘，不喂会吞掉后面敲的回车
    $out = "" | & $adb @a 2>&1 | ForEach-Object { "$_" }
    return ($out -join "`n")
}
function Dev([string]$method, [string]$arg = "") {
    $a = @("-s", $script:serial, "shell", "content", "call", "--uri", $URI, "--method", $method)
    if ($arg) { $a += @("--arg", $arg) }
    return Parse-Result (Run-Adb $a)
}
# 从「Result: Bundle[{result_data={...}}]」里取出 JSON
function Parse-Result([string]$text) {
    $i = $text.IndexOf("result_data=")
    if ($i -lt 0) { return $null }
    $t = $text.Substring($i + 12)
    $depth = 0; $quoted = $false; $esc = $false
    for ($k = 0; $k -lt $t.Length; $k++) {
        $ch = $t[$k]
        if ($quoted) { if ($esc) { $esc = $false } elseif ($ch -eq '\') { $esc = $true } elseif ($ch -eq '"') { $quoted = $false } }
        elseif ($ch -eq '"') { $quoted = $true }
        elseif ($ch -eq '{') { $depth++ }
        elseif ($ch -eq '}') { $depth--; if ($depth -eq 0) { try { return ($t.Substring(0, $k + 1) | ConvertFrom-Json) } catch { return $null } } }
    }
    return $null
}
# adb 在部分电脑上不认中文路径：复制到纯英文目录再用
function Ascii-Copy([string]$src, [string]$name) {
    $dir = $env:TEMP
    if (-not $dir -or $dir -match '[^\x20-\x7E]') { $dir = Join-Path $env:SystemDrive "GlassMailTmp" }
    $dir = Join-Path $dir "glassmail-install"
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $dst = Join-Path $dir $name
    Copy-Item -LiteralPath $src -Destination $dst -Force
    return $dst
}

Write-Host ""
Say "  GlassMail · 在乐奇眼镜上用一句话发邮件" White
Say "  这个工具会：① 把软件装到眼镜上  ② 填好你的邮箱和 AI  ③ 测试一次能不能用" DarkGray
Say "  你的授权码和 Key 只存在你自己的眼镜里，不会发给任何其他人。" DarkGray

# ---------- 0. 检查文件 ----------
foreach ($f in @($adb, $apk, $aix, $agent)) {
    if (-not (Test-Path -LiteralPath $f)) {
        Say ""
        Say "缺少文件：$f" Red
        Say "最常见的原因：没有解压，直接在压缩包里双击了。请右键压缩包 →「全部解压」，再打开解压出来的文件夹双击安装。" Yellow
        Finish 1
    }
}
Get-ChildItem -Path $here -Recurse -File -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue

# ---------- 1. 连接眼镜 ----------
Title "第 1 步：连接眼镜"
Say "请确认：① 眼镜已开机；② 用【开发者数据线】（磁吸头）连电脑，普通充电线不行；"
Say "         ③ 手机乐奇 App 里已打开「眼镜 ADB 调试」。"
$adbStart = Run-Adb @("start-server")
if ($adbStart -match "cannot|failed|拒绝|denied") {
    Say "adb 启动失败：$adbStart" Red
    Say "可能被杀毒软件（火绒、360、电脑管家等）拦了：请暂时关掉杀毒软件，或把这个文件夹加入信任，再重新双击安装。" Yellow
    Finish 1
}
$script:serial = $null
for ($try = 1; $try -le 30; $try++) {
    $lines = (Run-Adb @("devices")) -split "`n" | Where-Object { $_ -match "^\S+\s+(device|unauthorized|offline)" }
    $ok   = @($lines | Where-Object { $_ -match "\sdevice$" } | ForEach-Object { ($_ -split "\s+")[0] })
    if ($Device) { $ok = @($ok | Where-Object { $_ -eq $Device }) }
    if ($ok.Count -gt 1) {
        # 同时连着手机等设备时，自动挑出乐奇眼镜
        $rokid = @($ok | Where-Object { (Run-Adb @("-s", $_, "shell", "getprop", "ro.product.brand")).Trim() -eq "Rokid" })
        if ($rokid.Count -ge 1) { $ok = $rokid }
    }
    $unau = @($lines | Where-Object { $_ -match "unauthorized" })
    $off  = @($lines | Where-Object { $_ -match "offline" })
    if ($ok.Count -eq 1) { $script:serial = $ok[0]; break }
    if ($ok.Count -gt 1) {
        Say "电脑上连着 $($ok.Count) 台安卓设备：" Yellow
        for ($i = 0; $i -lt $ok.Count; $i++) {
            $m = (Run-Adb @("-s", $ok[$i], "shell", "getprop", "ro.product.model")).Trim()
            Say ("  [{0}] {1}  （{2}）" -f ($i + 1), $ok[$i], $m)
        }
        $pick = Read-Host "输入眼镜前面的数字，按回车"
        $n = 0
        if ([int]::TryParse($pick, [ref]$n) -and $n -ge 1 -and $n -le $ok.Count) { $script:serial = $ok[$n - 1]; break }
        continue
    }
    if ($unau.Count -gt 0) {
        Say "眼镜连上了，但还没允许这台电脑调试。戴上眼镜，看到「允许 USB 调试吗？」就选【允许】。" Yellow
        Say "没看到提示：拔掉数据线再插上，或在手机 App 里把「眼镜 ADB 调试」关掉再打开。" Yellow
    } elseif ($off.Count -gt 0) {
        Say "眼镜状态是 offline：拔掉数据线，等 5 秒再插上。" Yellow
    } else {
        Say "没找到眼镜，请逐条检查：" Yellow
        Say "  · 眼镜开机了吗？  · 是开发者数据线吗？  · 磁吸头吸牢了吗？换个 USB 口试试"
        Say "  · 手机乐奇 App → 眼镜设置 → 开发者 →「眼镜 ADB 调试」打开了吗？"
        Say "  · 开着杀毒软件的话，可能拦了 adb，先暂时关掉。"
    }
    [void](Read-Host "处理好以后按回车重新检测（关掉窗口可退出）")
}
if (-not $script:serial) { Say "多次检测都没连上眼镜。" Red; Finish 1 }
$serial = $script:serial
$model = (Run-Adb @("-s", $serial, "shell", "getprop", "ro.product.model")).Trim()
Say "已连接眼镜：$model" Green

# ---------- 2. 安装软件 ----------
Title "第 2 步：安装软件"
if ($DryRun) { Say "（试运行：跳过安装）" DarkGray } else {
    Say "正在安装后台服务……"
    $tmpApk = Ascii-Copy $apk "glassmail.apk"
    $out = Run-Adb @("-s", $serial, "install", "-r", $tmpApk)
    if ($out -notmatch "Success" -and $out -match "UPDATE_INCOMPATIBLE|SIGNATURES") {
        Say "眼镜上有一个签名不同的旧版 GlassMail。要先卸载它才能装新版，旧版里的设置和联系人会被清掉。" Yellow
        if ((Ask "输入 y 卸载旧版并继续，直接回车退出") -eq "y") {
            [void](Run-Adb @("-s", $serial, "uninstall", $PKG))
            $out = Run-Adb @("-s", $serial, "install", "-r", $tmpApk)
        }
    }
    Remove-Item -LiteralPath $tmpApk -Force -ErrorAction SilentlyContinue
    if ($out -notmatch "Success") {
        Say "后台服务安装失败：$((($out -split "`n") | Select-Object -Last 2) -join ' ')" Red
        if ($out -match "INSUFFICIENT_STORAGE") { Say "眼镜存储空间不够，删掉一些照片或视频再试。" Yellow }
        elseif ($out -match "offline|not found|closed") { Say "安装途中眼镜断开了，检查数据线后重新双击安装。" Yellow }
        else { Say "如果开着杀毒软件，先暂时关掉再试。" Yellow }
        Finish 1
    }
    Say "后台服务 ✔" Green

    Say "正在安装眼镜上的邮件页面（邮件助手）……"
    $prep = Dev "prepare"
    if (-not $prep -or $prep.errorCode -ne "" -or $prep.ready -ne $true) {
        Say "这副眼镜不支持安装开发者页面（prepare 失败：$($prep.errorCode)）。" Red
        Say "请把乐奇眼镜系统和手机乐奇 App 升到最新版再试。" Yellow
        Finish 1
    }
    $inbox = if ($prep.inboxPath) { "$($prep.inboxPath)".TrimEnd("/") } else { "/sdcard/aiui/package/.staging/adb" }
    $tmpAix = Ascii-Copy $aix "package.aix"
    $tmpDef = Ascii-Copy $agent "agent.json"
    [void](Run-Adb @("-s", $serial, "shell", "rm", "-f", "$inbox/package.aix", "$inbox/agent.json"))
    $push = Run-Adb @("-s", $serial, "push", $tmpAix, $tmpDef, "$inbox/")
    Remove-Item -LiteralPath $tmpAix, $tmpDef -Force -ErrorAction SilentlyContinue
    $apply = Dev "apply"
    if (-not $apply -or $apply.errorCode -ne "" -or $apply.agentId -ne $AGENT_ID) {
        Say "邮件页面安装失败（$($apply.errorCode) $($apply.message)）。" Red
        Say ("adb push 结果：" + (($push -split "`n") | Select-Object -Last 1)) DarkGray
        Finish 1
    }
    $status = Dev "status" "$($apply.operationId)"
    if ($status -and ($status.errorCode -match "ENGINE_INCOMPATIBLE")) {
        Say "眼镜系统版本太旧，邮件页面不兼容。请在手机乐奇 App 里把眼镜系统升到最新版再试。" Red
        Finish 1
    }
    Say "邮件页面 ✔" Green
}

# ---------- 3. 设置 ----------
$MAIL = [ordered]@{
    "qq.com"        = @("smtp.qq.com", 465, "QQ 邮箱", "https://mail.qq.com",
        "登录 QQ 邮箱网页版 → 右上角「设置」→「账号与安全」→「安全设置」→ 开启「POP3/IMAP/SMTP 服务」→ 按提示用手机验证 → 得到授权码")
    "foxmail.com"   = @("smtp.qq.com", 465, "QQ 邮箱", "https://mail.qq.com",
        "登录 QQ 邮箱网页版 → 右上角「设置」→「账号与安全」→「安全设置」→ 开启「POP3/IMAP/SMTP 服务」→ 按提示用手机验证 → 得到授权码")
    "vip.qq.com"    = @("smtp.qq.com", 465, "QQ 邮箱", "https://mail.qq.com",
        "登录 QQ 邮箱网页版 → 右上角「设置」→「账号与安全」→「安全设置」→ 开启「POP3/IMAP/SMTP 服务」→ 按提示用手机验证 → 得到授权码")
    "163.com"       = @("smtp.163.com", 465, "网易 163 邮箱", "https://mail.163.com",
        "登录 163 邮箱网页版 → 顶部「设置」→「POP3/SMTP/IMAP」→ 开启「SMTP 服务」→ 按提示验证 → 得到授权码（只显示一次，先复制好）")
    "126.com"       = @("smtp.126.com", 465, "网易 126 邮箱", "https://mail.126.com",
        "登录 126 邮箱网页版 → 顶部「设置」→「POP3/SMTP/IMAP」→ 开启「SMTP 服务」→ 按提示验证 → 得到授权码（只显示一次，先复制好）")
    "yeah.net"      = @("smtp.yeah.net", 465, "网易 yeah.net 邮箱", "https://mail.yeah.net",
        "登录邮箱网页版 → 顶部「设置」→「POP3/SMTP/IMAP」→ 开启「SMTP 服务」→ 按提示验证 → 得到授权码")
    "sina.com"      = @("smtp.sina.com", 465, "新浪邮箱", "https://mail.sina.com.cn",
        "登录新浪邮箱网页版 → 设置 → 客户端 POP/IMAP/SMTP → 开启 SMTP 服务 → 得到授权码")
    "139.com"       = @("smtp.139.com", 465, "139 邮箱", "https://mail.10086.cn",
        "登录 139 邮箱网页版 → 设置 → 邮箱协议设置 → 开启 SMTP 服务 → 得到授权码")
    "gmail.com"     = @("smtp.gmail.com", 465, "Gmail", "https://myaccount.google.com/apppasswords",
        "Google 账号要先开「两步验证」，再到这个网页创建一个「应用专用密码」（16 位）。注意：国内网络连不上 Gmail，眼镜要能访问境外网络才发得出去")
}
$MAIL["googlemail.com"] = $MAIL["gmail.com"]
$CORP = @(
    @("腾讯企业邮箱", "smtp.exmail.qq.com", 465, "https://exmail.qq.com", "登录企业邮箱网页版 → 设置 → 客户端设置 → 开启 SMTP 服务；如果开了安全登录，在「微信绑定」里生成客户端专用密码"),
    @("阿里企业邮箱", "smtp.qiye.aliyun.com", 465, "https://qiye.aliyun.com", "一般直接用邮箱密码；如果开了二次验证，在设置里生成三方客户端安全密码"),
    @("网易企业邮箱", "smtp.qiye.163.com", 465, "https://qiye.163.com", "登录企业邮箱网页版 → 设置 → 客户端设置 → 开启 SMTP；如有客户端授权码就用授权码")
)
$AI = @(
    @{ name = "DeepSeek（推荐：国内直连、便宜）"; short = "DeepSeek"; base = "https://api.deepseek.com"; model = "deepseek-flash"; extra = @{ thinking = @{ type = "disabled" } };
       url = "https://platform.deepseek.com/api_keys"; how = "手机号注册登录 → 先在「充值」里充几块钱（一封邮件花不到一分钱）→「API keys」→ 创建 → 复制" },
    @{ name = "智谱 GLM"; short = "智谱"; base = "https://open.bigmodel.cn/api/paas/v4"; model = "glm-5.3-flashx"; extra = @{};
       url = "https://bigmodel.cn/usercenter/proj-mgmt/apikeys"; how = "注册登录 → 实名认证 →「API Key」→ 添加新的 API Key → 复制" },
    @{ name = "Kimi（月之暗面）"; short = "Kimi"; base = "https://api.moonshot.cn/v1"; model = "kimi-k3.1-pro-highspeed"; extra = @{ reasoning_effort = "low" };
       url = "https://platform.kimi.com/console/api-keys"; how = "注册登录 → 充值 →「API Key 管理」→ 新建 → 复制" },
    @{ name = "通义千问（阿里云百炼）"; short = "通义千问"; base = "https://dashscope.aliyuncs.com/compatible-mode/v1"; model = "qwen3.8-flash"; extra = @{ enable_thinking = $false };
       url = "https://bailian.console.aliyun.com"; how = "阿里云账号登录百炼控制台 → 开通服务 →「API-Key」→ 创建 → 复制" },
    @{ name = "MiniMax"; short = "MiniMax"; base = "https://api.minimax.cn/v1"; model = "MiniMax-M3"; extra = @{ thinking = @{ type = "disabled" } };
       url = "https://platform.minimax.cn/user-center/basic-information/interface-key"; how = "注册登录 → 充值 →「接口密钥」→ 创建 → 复制" },
    @{ name = "OpenCode Go 订阅（要能访问境外网络）"; short = "OpenCode"; base = "https://opencode.ai/inference/go/openai/v1"; model = "gpt-6-luna"; extra = @{ reasoning_effort = "low" };
       url = "https://opencode.ai"; how = "登录 → Go 控制台 → API Keys → 创建 → 复制" }
)

function Ask-Mail($current) {
    Title "设置 1/2：发件邮箱（用来发信的邮箱）"
    Say "推荐 QQ 邮箱或 163 邮箱：国内网络直接能用。"
    while ($true) {
        $user = Ask "你的邮箱地址" $current.smtp_user
        if ($user -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') { Say "邮箱格式不对，例如 12345678@qq.com" Red; continue }
        $domain = $user.Split("@")[1].ToLower()
        if ($domain -match '^(outlook|hotmail|live|msn)\.') {
            Say "微软的 Outlook / Hotmail 邮箱已经不允许第三方软件用密码发信，暂时用不了。请换一个 QQ 或 163 邮箱。" Yellow
            continue
        }
        $host_ = ""; $port = 465; $label = ""; $url = ""; $how = ""
        if ($MAIL.Contains($domain)) {
            $m = $MAIL[$domain]; $host_ = $m[0]; $port = $m[1]; $label = $m[2]; $url = $m[3]; $how = $m[4]
        } elseif ($current.smtp_user -eq $user -and $current.smtp_host) {
            $host_ = $current.smtp_host; $label = "你的邮箱"
        } else {
            Say "这个邮箱是哪家的？"
            for ($i = 0; $i -lt $CORP.Count; $i++) { Say ("  {0}. {1}" -f ($i + 1), $CORP[$i][0]) }
            Say ("  {0}. 其他（自己填发信服务器）" -f ($CORP.Count + 1))
            $p = Ask "输入数字" "1"
            $n = 0
            if ([int]::TryParse($p, [ref]$n) -and $n -ge 1 -and $n -le $CORP.Count) {
                $c = $CORP[$n - 1]; $label = $c[0]; $host_ = $c[1]; $port = $c[2]; $url = $c[3]; $how = $c[4]
            } else {
                $label = "你的邮箱"
                $host_ = Ask "发信服务器地址（SMTP，在邮箱的设置或帮助里能找到，例如 smtp.example.com）"
                $port = [int](Ask "端口" "465")
                $how = "在邮箱设置里开启 SMTP 服务，拿到授权码（有的邮箱叫客户端专用密码）"
            }
        }
        Say ""
        Say "需要的是【授权码】，不是邮箱登录密码。$label 的授权码这样拿：" White
        Say "  $how" White
        Open-Page $url
        $keep = ($current.configured -and $current.smtp_user -eq $user)
        $pw = Ask-Secret $(if ($keep) { "粘贴授权码（直接回车 = 不改，用之前填的）" } else { "粘贴授权码" })
        $pw = $pw -replace '\s', ''
        if (-not $pw -and -not $keep) { Say "授权码不能为空。" Red; continue }
        $sig = Ask "邮件结尾的署名（可以留空，例如你的名字）" $current.from_name
        return @{ smtp_host = $host_; smtp_port = $port; smtp_user = $user; smtp_pass = $pw; from_name = $sig }
    }
}

function Ask-AI($current) {
    Title "设置 2/2：AI（负责把你说的话写成邮件）"
    $def = 1
    for ($i = 0; $i -lt $AI.Count; $i++) {
        Say ("  {0}. {1}" -f ($i + 1), $AI[$i].name)
        if ($current.ai_base -and $current.ai_base -eq $AI[$i].base) { $def = $i + 1 }
    }
    Say ("  {0}. 其他（兼容 OpenAI 接口的服务）" -f ($AI.Count + 1))
    while ($true) {
        $p = Ask "选哪个（输入数字）" "$def"
        $n = 0
        if ([int]::TryParse($p, [ref]$n) -and $n -ge 1 -and $n -le $AI.Count + 1) { break }
        Say "只要输入 1 到 $($AI.Count + 1) 的数字，Key 在下一步填。" Red
    }
    if ($n -le $AI.Count) {
        $a = $AI[$n - 1]; $base = $a.base; $model = $a.model; $extra = $a.extra
        Say ""
        Say "$($a.short) 的 API Key 这样拿：" White
        Say "  $($a.how)" White
        Open-Page $a.url
    } else {
        $base = Ask "接口地址（一般以 /v1 结尾）" $current.ai_base
        $model = Ask "模型名" $current.ai_model
        $extra = @{}
    }
    $keep = ($current.configured -and $current.ai_base -eq $base)
    while ($true) {
        $key = Ask-Secret $(if ($keep) { "粘贴 API Key（直接回车 = 不改）" } else { "粘贴 API Key" })
        if ($key -or $keep) { break }
        Say "Key 不能为空。" Red
    }
    return @{ ai_base = $base; ai_model = $model; ai_key = $key; ai_extra = $extra }
}

function Start-SetupSession {
    $script:nonce = -join ((1..32) | ForEach-Object { "0123456789abcdef"[(Get-Random -Maximum 16)] })
    # 设置码走只有 USB 调试（adb）才能发的通道；眼镜上别的应用发不了。
    # 乐奇不让广播发给没在运行的应用，所以先把 GlassMail 打开，再发设置码，再刷新画面。
    [void](Run-Adb @("-s", $serial, "shell", "am", "start", "-n", "$PKG/.MainActivity"))
    for ($k = 0; $k -lt 20; $k++) { if ((Run-Adb @("-s", $serial, "shell", "pidof", $PKG)).Trim()) { break }; Start-Sleep -Milliseconds 250 }
    [void](Run-Adb @("-s", $serial, "shell", "am", "broadcast", "-f", "0x20", "-n", "$PKG/.SetupReceiver", "--es", "setup_nonce", $script:nonce))
    [void](Run-Adb @("-s", $serial, "shell", "am", "start", "-n", "$PKG/.MainActivity"))
    [void](Run-Adb @("-s", $serial, "forward", "tcp:$LOCAL_PORT", "tcp:8788"))
    for ($k = 0; $k -lt 30; $k++) {
        try { Invoke-WebRequest -Uri "http://127.0.0.1:$LOCAL_PORT/api/health" -UseBasicParsing -TimeoutSec 2 | Out-Null; return $true }
        catch { if ($_.Exception.Response) { return $true } }
        Start-Sleep -Milliseconds 500
    }
    return $false
}
function Post-Setup($body) {
    $body.nonce = $script:nonce
    $json = $body | ConvertTo-Json -Depth 6 -Compress
    try {
        return Invoke-RestMethod -Uri "http://127.0.0.1:$LOCAL_PORT/setup" -Method Post -TimeoutSec 120 `
            -ContentType "application/json; charset=utf-8" -Body ([System.Text.Encoding]::UTF8.GetBytes($json))
    } catch {
        $msg = $_.ErrorDetails.Message
        try { $msg = ($msg | ConvertFrom-Json).message } catch {}
        if (-not $msg) { $msg = $_.Exception.Message }
        return @{ failed = $msg }
    }
}
function Merge($into, $from) { foreach ($k in @($from.Keys)) { $into[$k] = $from[$k] } }
function Stop-SetupSession { [void](Run-Adb @("-s", $serial, "forward", "--remove", "tcp:$LOCAL_PORT")) }

Title "第 3 步：填写邮箱和 AI"
if (-not (Start-SetupSession)) {
    Say "眼镜上的 GlassMail 后台没有响应。请拔掉数据线再插上，重新双击安装。" Red
    Stop-SetupSession; Finish 1
}
$current = Post-Setup @{ status_only = $true }
if ($current.failed) { Say "读取眼镜设置失败：$($current.failed)" Red; Stop-SetupSession; Finish 1 }

$change = @{}
if ($current.configured) {
    Say "这副眼镜已经设置过：" Green
    Say "  发件邮箱：$($current.smtp_user)"
    $aiName = ($AI | Where-Object { $_.base -eq $current.ai_base } | Select-Object -First 1).short
    Say "  AI：$(if ($aiName) { $aiName } else { $current.ai_base })"
    if (-not $KeepSettings) {
        Say "要改哪一项？  1 = 都不改（直接用）   2 = 改邮箱   3 = 改 AI   4 = 都改"
        $p = Ask "输入数字" "1"
        if ($p -eq "2" -or $p -eq "4") { Merge $change (Ask-Mail $current) }
        if ($p -eq "3" -or $p -eq "4") { Merge $change (Ask-AI $current) }
    }
} else {
    Say "接下来要填两样东西，大约 5 分钟。没有的话，跟着提示去网页上拿，拿到再回来粘贴。" White
    Merge $change (Ask-Mail $current)
    Merge $change (Ask-AI $current)
    $change.contacts = @{ "我自己" = $change.smtp_user }
}

if ($DryRun) {
    $show = @{} + $change
    foreach ($k in @("smtp_pass", "ai_key")) { if ($show[$k]) { $show[$k] = "（已填，$($show[$k].Length) 位）" } }
    Say ""; Say "（试运行：以下内容不会写进眼镜）" DarkGray
    Say ($show | ConvertTo-Json -Depth 6) DarkGray
    Stop-SetupSession; [void](Run-Adb @("-s", $serial, "shell", "am", "start", "-n", "$PKG/.MainActivity", "--ez", "setup_done", "true")); Finish 0
}

# 保存并测试；哪一项没通过，就只重填那一项
while ($true) {
    Say ""
    Say "正在保存到眼镜并测试邮箱登录和 AI（最多一分钟）……"
    [void](Start-SetupSession)
    $r = Post-Setup $change
    if ($r.failed) {
        Say "保存失败：$($r.failed)" Red
        $p = Ask "输入 1 重填邮箱，2 重填 AI，直接回车退出"
        if ($p -eq "1") { Merge $change (Ask-Mail $current); continue }
        if ($p -eq "2") { Merge $change (Ask-AI $current); continue }
        Stop-SetupSession; Finish 1
    }
    $mailOk = $r.checks.mail -eq "ok"; $aiOk = $r.checks.ai -eq "ok"
    Say ("  邮箱登录：" + $(if ($mailOk) { "成功 ✔" } else { "失败 ✘  $($r.checks.mail)" })) $(if ($mailOk) { "Green" } else { "Red" })
    Say ("  AI：" + $(if ($aiOk) { "可用 ✔" } else { "失败 ✘  $($r.checks.ai)" })) $(if ($aiOk) { "Green" } else { "Red" })
    if ($mailOk -and $aiOk) { break }
    if (-not $mailOk) {
        Say "邮箱没通过，最常见的原因：" Yellow
        Say "  · 填成了邮箱登录密码。要填的是开启 SMTP 服务后拿到的【授权码】。" Yellow
        Say "  · 还没在邮箱网页版里开启 SMTP 服务，或者授权码已经作废。" Yellow
        Say "  · 「连不上邮箱服务器」：眼镜没联网（检查眼镜的 Wi-Fi），或 Gmail 在国内连不上。" Yellow
    }
    if (-not $aiOk) {
        Say "AI 没通过，最常见的原因：" Yellow
        Say "  · Key 复制少了几位，或者复制成了别的东西。重新复制一次。" Yellow
        Say "  · 账户里没有余额：去 AI 平台充几块钱。" Yellow
        Say "  · 选了境外的 AI（OpenCode）但眼镜访问不了境外网络：换成 DeepSeek。" Yellow
    }
    Say "  1 = 重填邮箱   2 = 重填 AI   3 = 再测一次（比如刚给眼镜连好网）   直接回车 = 先这样，退出"
    $p = Ask "输入数字"
    if ($p -eq "1") { Merge $change (Ask-Mail $current) }
    elseif ($p -eq "2") { Merge $change (Ask-AI $current) }
    elseif ($p -eq "3") { }
    else { Stop-SetupSession; [void](Run-Adb @("-s", $serial, "shell", "am", "start", "-n", "$PKG/.MainActivity", "--ez", "setup_done", "true")); Say "设置已保存，但还有一项没通过。改好后重新双击安装即可（软件不会重复安装）。" Yellow; Finish 1 }
}
Stop-SetupSession
# 关掉眼镜上「设置中」的画面
[void](Run-Adb @("-s", $serial, "shell", "am", "start", "-n", "$PKG/.MainActivity", "--ez", "setup_done", "true"))

# ---------- 4. 打开邮件页面 ----------
Title "第 4 步：打开邮件助手"
$params = @{ agentId = $AGENT_ID; path = "pages/index/index"; target = "_blank";
             params = @{ server = "http://127.0.0.1:8788"; token = $r.token; asr = "auto" } } | ConvertTo-Json -Depth 4 -Compress
# 参数里有 token：写成眼镜上的一次性小脚本，执行完立刻删掉（JSON 里没有单引号，可以整段单引号括起来）
$script = "content call --uri $URI --method open --arg '$params'`nrm -f `"`$0`"`n"
$tmpSh = Join-Path $env:TEMP "glassmail-open.sh"
[System.IO.File]::WriteAllText($tmpSh, $script, (New-Object System.Text.UTF8Encoding $false))
$tmpSh2 = Ascii-Copy $tmpSh "open.sh"
Remove-Item -LiteralPath $tmpSh -Force -ErrorAction SilentlyContinue
[void](Run-Adb @("-s", $serial, "push", $tmpSh2, "/data/local/tmp/glassmail-open.sh"))
Remove-Item -LiteralPath $tmpSh2 -Force -ErrorAction SilentlyContinue
for ($k = 0; $k -lt 3; $k++) { [void](Run-Adb @("-s", $serial, "shell", "input", "keyevent", "4")) }
$open = Parse-Result (Run-Adb @("-s", $serial, "shell", "sh", "/data/local/tmp/glassmail-open.sh"))
[void](Run-Adb @("-s", $serial, "shell", "rm", "-f", "/data/local/tmp/glassmail-open.sh"))
if ($open -and $open.ok) { Say "眼镜上已经打开邮件助手 ✔" Green } else { Say "没能自动打开页面，戴上眼镜对乐奇说「打开邮件助手」即可。" Yellow }

Title "装好了，可以拔掉数据线"
Say "以后这样用（眼镜连着 Wi-Fi 或手机热点就行，不用电脑）：" White
Say "  · 打开：对眼镜说「乐奇，打开邮件助手」"
Say "  · 写信：单击「说话」，说「给我自己发邮件，说明天下午三点开会」，再单击结束 → 看一眼 → 选「发送」"
Say "  · 加联系人：单击「说话」，说「添加联系人，张三，邮箱 Z H A N G 艾特 163 点 com」→「保存」"
Say "  · 改信：草稿上选「修改」，说「最后加一句谢谢」；说「撤销」回到上一版"
Say ""
Say "要换邮箱或 AI：重新连上数据线，再双击一次安装。" DarkGray
Finish 0
