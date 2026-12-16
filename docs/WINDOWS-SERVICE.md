# Windows 部署：局域网访问 + 开机自启

这台机器的正式部署形态：两个服务在局域网内可用，开机自动拉起。

---

## 目录

- [服务构成](#服务构成)
- [一次性安装（开机自启）](#一次性安装开机自启)
- [局域网访问](#局域网访问)
- [日常运维](#日常运维)
- [安全现状](#安全现状)
- [已修的坑](#已修的坑)

---

## 服务构成

| 服务 | 端口 | 设备 | 用途 | 启动方式 |
|---|---|---|---|---|
| `LumeoDubbingGateway` | 8000 | GPU | 插件配音：识别 + 翻译 + 合成 | Windows 服务 |
| `LumeoAsrService` | 8010 | **CPU** | 机器人对话：识别 + LLM 回复 | Windows 服务 |

两个服务都用 **NSSM** 注册，`SERVICE_AUTO_START`，崩溃自动重启。

**为什么机器人服务跑 CPU**：IndexTTS-2.5 需要约 4.3GB 显存。
识别放 CPU 上，机器人说话时就不必等配音合成完，也不会把显卡占满。

---

## 一次性安装（开机自启）

**需要管理员权限**。当前会话没有提权，所以这一步要你手动跑一次。

> **⚠️ 在这一步跑之前，这台机器重启之后网关不会自己起来。**
>
> **现在跑着的是手动启动的进程（`scripts\run-native.ps1` 拉起来的）。**
> **隧道那台机器每 30 分钟通过公网地址查一次 `/health` ——
> 重启之后它会一直报失败，直到有人手动把网关重新拉起来。**
>
> **而且它报的是「隧道那一层 502」（`error code: 502`），不是「网关不在」——
> **因为请求在隧道那里就断了，从来没有到过这台机器。**
> **所以从公网看，那跟「网关坏了」长得一模一样。**

**装完之后：**
- 两个服务 `SERVICE_AUTO_START`，开机自己起来
- 崩溃自动重启
- 网关不再依赖「有人记得跑一次 `run-native.ps1`」

```powershell
# 右键 PowerShell -> 以管理员身份运行
cd D:\project\FORai\video-dubbing-gateway
powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1
```

**装完可以用这个确认它真的起来了：**
```powershell
Get-Service LumeoDubbingGateway, LumeoAsrService
```

### 装完之后：把看门狗换成「只看不启动」

**装服务之前，这台机器上跑着一个看门狗
（`scripts\keep-the-gateway-up.py`），它每 60 秒查一次，
**不在的那个就把它手动起起来。**

**装成服务之后，这个看门狗必须换成「只看不启动」：**
```
因为服务停了（为了重启、为了改代码）的时候，
看门狗会手动把它起起来 -> 然后服务绑不上端口 ->
服务管理器看到「服务没起来」-> 再重启 -> 再绑不上 -> 循环
```

**所以装完之后，把看门狗重新起成这个样子：**
```powershell
# 先停掉现在那个
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match "keep-the-gateway-up" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

# 用「只看不启动」的重新起
cd D:\project\FORai\video-dubbing-gateway
$cmd = 'cd /d "D:\project\FORai\video-dubbing-gateway" && "D:\project\FORai\IndexTTS\.venv\Scripts\python.exe" "D:\project\FORai\video-dubbing-gateway\scripts\keep-the-gateway-up.py" --loop --every 60 --check-only >> "D:\project\FORai\build\watchdog.log" 2>> "D:\project\FORai\build\watchdog.err.log"'
Start-Process -FilePath "cmd.exe" -ArgumentList "/c","start","/b","/min","cmd.exe","/c",$cmd -WindowStyle Hidden
```

**（装完服务之后，那个看门狗就只是一个「报信的」了 ——
**它发现服务没了，会在日志里写一行，但不去抢着起它。）**

### 装完之后就不要再手动启动了

**服务会占着 8000 和 8010 这两个端口。**
**`run-native.ps1` 不检查端口是不是已经有人占着 ——
手动再跑一个，第二个进程绑不上端口，报出来的是一个跟「服务好好地在跑」毫不相干的错。**

**装好之后：**
```powershell
# 改了代码之后
cd D:\project\FORai\video-dubbing-gateway
git pull
Restart-Service LumeoDubbingGateway     # 不要用 run-native.ps1
```

**（调试的时候确实要手动跑 —— 那就先把服务停掉：
`Stop-Service LumeoDubbingGateway`，跑完再 `Start-Service`。）**

脚本会做这些事：

1. **解析 ffmpeg 的绝对路径并写进 `.env` 的 `FFMPEG_DIR`**
   —— ffmpeg 是 per-user 安装的，服务跑在 SYSTEM 账户下时按
   `LOCALAPPDATA` 找会找不到，结果是网关返回 WAV 却声明 `audio/mpeg`，
   按响应头选解码器的客户端就会失败
2. 下载 NSSM，注册两个服务为 `SERVICE_AUTO_START`
3. 启动服务并**等待端口真的应答**（最多 2 分钟），不通就报出来

> 首次会下载 NSSM（约 1MB）。

### 不想装 NSSM

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -UseTaskScheduler
```

用计划任务代替。差别：任务调度器没有崩溃自动重启（脚本里配了 3 次重启尝试）。

### 需要管理员的三件事（一次做完）

**这台机器上注册计划任务会被拒绝（「拒绝访问」），所以下面三件事要一次做完：**

| | 做什么 | 为什么 |
|---|---|---|
| 1 | `scripts\install-service.ps1` | 两个服务开机自启、崩溃自动重启 |
| 2 | 看门狗换成「只看不启动」（命令在上面那一节） | 服务在的时候，看门狗不该抢着起东西 |
| 3 | 看门狗本身开机自启 | 现在它是手动起的，会跟这次登录一起没有 |

**第三件现在没有脚本，因为它要注册一个登录时启动的计划任务 —— 而那需要管理员。**
**在装成服务之前，它是用这一条手动起的（父进程一结束它就没了）：**
```powershell
cd D:\project\FORai\video-dubbing-gateway
$cmd = 'cd /d "D:\project\FORai\video-dubbing-gateway" && "D:\project\FORai\IndexTTS\.venv\Scripts\python.exe" "D:\project\FORai\video-dubbing-gateway\scripts\keep-the-gateway-up.py" --loop --every 60 >> "D:\project\FORai\build\watchdog.log" 2>> "D:\project\FORai\build\watchdog.err.log"'
Start-Process -FilePath "cmd.exe" -ArgumentList "/c","start","/b","/min","cmd.exe","/c",$cmd -WindowStyle Hidden
```

**（为什么要用 `cmd /c start` 而不是 `Start-Process` 加重定向：
**子进程会继承父进程的句柄，父进程一结束它就没了；
**而且没人读它的输出，缓冲区满了它就停住不动 ——
**而这两种「看起来还活着」的样子，各骗了我一次。详见 `docs/TESTING.md`。）

### 卸载

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Uninstall
```

---

## 局域网访问

### 地址

```
http://<这台机器的局域网IP>:8000    # 网关
http://<这台机器的局域网IP>:8010    # 机器人 ASR
```

查 IP：`ipconfig`。当前这台机器是 `192.168.31.188`。

监听地址已经是 `0.0.0.0`（`.env` 的 `HOST` / `ASR_HOST`），所以局域网内可直接访问。

### 建议：开 IP 白名单

`.env` 里：

```ini
# 网关：只允许 Mac 和机器人
ALLOWED_IPS=192.168.31.188,192.168.31.228

# 机器人 ASR 服务
ASR_ALLOWED_IPS=192.168.31.188,192.168.31.228
```

> Mac 用 DHCP，IP 会变。白名单里可以写主机名（`macbook.local`），
> 也可以留空 —— 局域网内只要 token 正确就能用。
> **留空 + 强 token**，在家庭/办公局域网里是可接受的组合。

### 插件里要填的

| 字段 | 值 |
|---|---|
| Self-hosted Gateway URL | `http://192.168.31.188:8000` |
| Token | `.env` 里的 `GATEWAY_TOKEN` |

---

## 日常运维

```powershell
# 状态
Get-Service LumeoDubbingGateway, LumeoAsrService

# 重启网关（改了代码之后）
Restart-Service LumeoDubbingGateway

# 看日志
Get-Content D:\project\FORai\video-dubbing-gateway\logs\LumeoDubbingGateway.err.log -Tail 50

# 手动前台跑（调试用，会占用终端）
cd D:\project\FORai\video-dubbing-gateway
.\scripts\run-native.ps1
```

### 两个日志文件各管一件事

**手动跑的时候（`run-native.ps1`）有两个文件，别只看一个：**

| 文件 | 里面是什么 |
|---|---|
| `gateway-native.log` | **访问日志** —— 谁在什么时候要了哪个路径，多久 |
| `gateway-native.err.log` | **网关自己的话** —— 缓存命中还是没命中、出了什么错 |

**—— 为什么分开：uvicorn 把访问日志和应用的日志分开送，
**而应用的那些行走的是 stderr。**

**（今天我为了找「缓存为什么没命中」在 `.log` 里翻了半天，
**而那些行在 `.err.log` 里。**
**—— 一个空的结果会被读成「没有这件事」，而实际上是「看错文件了」。）**

> **注意**：调试时先 `Stop-Service`，否则会端口冲突。

---

## 安全现状

以「局域网访问 + 套餐制」为前提：

| 项 | 状态 |
|---|---|
| Bearer token | ✅ 常量时间比较（`hmac.compare_digest`） |
| token 为空时 | ✅ fail-closed，所有请求 503 |
| IP 白名单 | ✅ 支持 CIDR |
| 限流 | ✅ 网关 60/min；ASR 服务 `ASR_RATE_LIMIT_RPM` |
| 上传大小限制 | ✅ 50MB，超了 413 |
| 配音文本长度限制 | ✅ 2000 字，超了 400 |
| 路径穿越（voice_id） | ✅ 音色名只保留 `isalnum` 和 `-_.` |
| TLS | ❌ 局域网的明文 HTTP |
| 消费硬上限 | ❌ `PLAN_TOKEN_LIMIT` 只是报表 |

### 关于消费上限

MiniMax 是**套餐制**，所以最坏情况有封顶：额度用完就停止服务，
不会无限扣钱。`/health` 里的 `plan_estimated_translations_left`
告诉你「余额还能撑多少次请求」。

真要加硬闸门，阈值应该按**请求数**而不是 token —— 那是人能推理的数：

```ini
TRANSLATE_RATE_RPM=20     # 翻译请求/分钟
```

### 关于 TLS

局域网内是明文。家庭/办公 Wi-Fi 有 WPA2/3 保护，可接受。
如果要用公网，**必须在前面加 TLS**（Caddy 自动证书 / Cloudflare Tunnel），
并且要读 `X-Forwarded-For` —— 否则限流和 IP 白名单在代理后面会全部指错人。

---

## 已修的坑

这次部署准备过程中发现并修掉的问题，都会在下次开机时复现：

### 1. ffmpeg 在 SYSTEM 账户下找不到

ffmpeg 是 per-user 安装的，在 `C:\Users\<你>\AppData\Local\...`。
服务以 SYSTEM 运行时，`LOCALAPPDATA` 指向另一个地方，搜不到。

**后果**：网关返回 WAV 却声明 `audio/mpeg`，按响应头选解码器的客户端失败。

**修法**：安装时解析绝对路径 → 写进 `.env` 的 `FFMPEG_DIR` → 启动脚本优先用它。

### 2. 服务管理器跟丢进程

`run-*.ps1 -Background` 会派生子进程然后立刻返回。
服务管理器盯着的是它自己启动的那个进程，它一退出，管理器就认为服务挂了
—— 而真正在跑的子进程它根本看不见。

**修法**：注册服务时**不加 `-Background`**，让启动脚本前台运行 Python，
管理器盯的就是真东西，崩了也真能重启。

### 3. 失败的认证完全无限流

`access_guard` 的顺序是 IP检查 → 认证 → 限流。
认证在限流器之前就抛 401 了，**限流器根本没机会执行**。

实测：连续 40 次错误 token → 40 次 401，0 次 429。

**修法**（可选，还没做）：给失败认证单独计数，超过阈值临时封禁。
注意坑：走代理时 `request.client.host` 是代理的 IP，封禁会误伤所有人；
而且无条件信任 `X-Forwarded-For` 会被伪造绕过。

### 4. 上传大小限制检查得太晚

FastAPI 会在**进入处理函数之前**就把 multipart 请求体解析到临时文件。
所以写在处理函数里的 `content-length` 检查，等执行时上传已经付完了。

**修法**：改到 **middleware** 里，在路由之前判断 `Content-Length`，
超了直接 413，body 一个字节都不读。

实测：60MB 上传从「卡住 10 分钟」变成 **0.04 秒返回 413**。

### 5. ASR 服务的 token 比较不是常量时间

网关用的是 `hmac.compare_digest`，ASR 服务用的是普通的 `!=`。
普通的比较遇到不同就返回，会泄露「前几位是对的」。

**修法**：统一成 `hmac.compare_digest`。
