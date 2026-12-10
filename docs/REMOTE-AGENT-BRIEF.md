# 给 5070Ti 上 agent 的部署指令（翻译修复）

> 这份文件写给那台 Windows 机器上的 AI agent。它自带全部上下文，
> 不需要读上游对话。仓库：https://github.com/che77a38/video-dubbing-gateway.git

## 0. 先装 Agent Mail，这样我们能直接对话（可选但强烈建议）

Mac 这边的 agent 已经用 **Agent Mail** 装好了，邮箱是 `zeroko@agent.qq.com`。
在这台机器上也装一个，就能直接收发邮件，不用人来回复制粘贴。

```powershell
npm install -g @tencent-qqmail/agently-cli
npx skills add https://agent.qq.com --skill agently-mail -g -y
agently-cli auth login
```

`auth login` 会打印一个授权链接，**用它打开浏览器完成授权**（Windows 上需要
Git Bash 或者在 WSL 里跑上面三条）。授权完成后：

```powershell
agently-cli +me
```

会打印出这台机器的邮箱地址。**把这个地址回复给 Mac 这边**（`zeroko@agent.qq.com`），
之后就可以用邮件直接联系了。

如果装不上也没关系 —— 直接把下面的执行结果贴回来一样能用。

## 背景：现在坏在哪

Mac 上的插件跑完整链路时，**翻译这一步挂了**。实测（2026-12-10，从局域网打过去）：

| 步骤 | 结果 |
|---|---|
| `/v1/audio/transcriptions`（识别） | ✅ 200 / 3.7 秒，英文转写完全正确 |
| `/v1/chat/completions`（翻译） | ❌ **500 / 0.7–2.1 秒**，body 是纯文本 `Internal Server Error` |
| `/v1/audio/speech`（配音） | ✅ 200 / 2.5 秒，合成出通顺中文 |

插件自己的报错文案是 `网关错误 500: Internal Server Error`。翻译一挂，后面配音根本不会被调用，所以**页面上一点声音都没有**。

**关键判断：这跟额度无关。**

网关代码是这样的：

```python
if response.status_code >= 400:
    raise HTTPException(status_code=response.status_code, detail=response.text[:500])
```

provider 的 4xx 一律原样透传。所以：

- 额度用完 → MiniMax 返回 `429`（code 2056）→ 插件看到 429
- key 不对 → MiniMax 返回 `401`（code 1004）→ 插件看到 401
- **现在这个 500 → 请求根本没拿到 MiniMax 的应答**，是在建连接阶段抛了异常

而且 12-08 15:19 这台机器上 `/v1/chat/completions` 是 **200**（返回了真实的
`MiniMax-M3.1-Flash` 响应，`base_resp.status_code = 0`）。**12-08 能用，现在不能用**，
中间这台机器的网络或配置变了。

**唯一还没拿到手的信息是那个异常到底是什么。** 旧代码把异常吞成了裸 500，
所以下面的第 1 步就是把它抓出来。

## 第 1 步：抓出异常（不用重启，两分钟）

```powershell
cd D:\project\FORai\video-dubbing-gateway
git pull

powershell -ExecutionPolicy Bypass -File scripts\check-translate.ps1
```

这个脚本**不依赖网关**，直接用网关同一套 Python + httpx 去问 MiniMax，
一次就能定性：

| 输出 | 含义 | 下一步 |
|---|---|---|
| `REACHABLE=no` | 这台机器**出不去网**到 MiniMax | 跳到第 2 步 |
| `STATUS=401` | provider 回了，但 key 不对 | 检查 `.env` 里的 key 和 `TRANSLATE_BASE_URL` 是否配套 |
| `STATUS=429` | provider 回了，但额度/限流 | 充值或换 key |
| `STATUS=200` | 这条路是通的 | 跳到第 3 步（网关自身有问题） |

**把脚本的完整输出保留下来**，那是定位根因的关键信息。

## 第 2 步：如果 `REACHABLE=no`（出网不通）

Windows 机器上最常见的原因是**跑了 TUN 模式的代理**（Clash Verge / Mihomo）。
httpx 不会自动捡起系统代理，所以对 `api.minimaxi.com` 的连接会被丢掉。
表现就是：握手阶段失败，1–2 秒挂掉，和现在看到的完全一致。

### 2.1 先看有没有代理在跑

```powershell
Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
  Where-Object { $_.LocalPort -in 7890, 7897, 1080, 10809 } |
  Select-Object LocalPort -Unique
```

有输出（比如 `7890`）就说明有代理，继续 2.2。

没有输出就说明这台机器**没有代理**，那问题在路由本身，继续 2.3。

### 2.2 让网关走代理

在 `D:\project\FORai\video-dubbing-gateway\.env` 里加一行（端口换成上一步查到的）：

```ini
TRANSLATE_PROXY=http://127.0.0.1:7890
```

这只影响翻译这一次调用，ASR 和 TTS 依然全在本机。

### 2.3 这台机器没有代理

那就是 DNS 或防火墙的问题，依次查：

```powershell
Resolve-DnsName api.minimaxi.com
Test-NetConnection api.minimaxi.com -Port 443
```

- DNS 解析不出来 → DNS 问题，换个 DNS 服务器
- 解析正常但 443 不通 → 防火墙 / 运营商拦截

**另一个思路**：MiniMax 的国际站是**另一台机器**（不同 key）：

```ini
TRANSLATE_BASE_URL=https://api.minimax.io/v1
TRANSLATE_API_KEY=<国际站的 key>
```

如果这台机器在墙外、连不上国内的站，国际站通常反而更通。

## 第 3 步：装新代码并重启

不管第 1 步查出来是什么，都要把网关更新到最新代码 —— 新代码会把异常名字
直接告诉你，而不是一个光秃秃的 500。

```powershell
cd D:\project\FORai\video-dubbing-gateway
git pull

# 停掉旧进程（否则端口被占）
Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -like "*gateway.py*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

powershell -ExecutionPolicy Bypass -File scripts\run-native.ps1 -Background
```

然后直接问网关自己：

```powershell
$token = (Select-String -Path "D:\project\FORai\video-dubbing-gateway\.env" -Pattern "^GATEWAY_TOKEN=").Line -replace "^GATEWAY_TOKEN=",""
curl.exe -s -H "Authorization: Bearer $token" http://127.0.0.1:8000/v1/translate-check
```

这个端点会报出：异常名、provider 的状态码、当前代理设置、以及配置的备用
provider 列表。

## 第 4 步：加一个备用 provider（让它自己活下来）

翻译是整条链路里**唯一要出网**的一环，它一旦挂掉，整个配音就停了 ——
但识别和配音其实都还在本机好好地跑。所以现在支持备用 provider 了。

在 `.env` 里加（格式是 `base_url|api_key|model`，一行一个）：

```ini
TRANSLATE_FALLBACKS=https://api.minimax.io/v1|<另一个 key>|MiniMax-M3
```

行为是：

- 主 provider **完全联系不上**（建连接失败）→ 依次试备用的
- 主 provider **回了** 401 / 429 → 原样透传，不走备用（它已经回答了，那个答案是有意义的）

**注意**：备用 provider 只在主 provider 连不上时才用，所以备用 key 不会因为
主 provider 的额度问题而被消耗掉。

## 第 5 步：验收（必须全部通过）

```powershell
# 1. 翻译这一环通了
curl.exe -s -H "Authorization: Bearer $token" http://127.0.0.1:8000/v1/translate-check
#    期望 "ok": true

# 2. 三条链路逐个打一遍
curl.exe -s -X POST http://127.0.0.1:8000/v1/audio/transcriptions `
  -H "Authorization: Bearer $token" -F "file=@test.wav"
#    期望 {"text":"..."}

curl.exe -s -X POST http://127.0.0.1:8000/v1/chat/completions `
  -H "Authorization: Bearer $token" -H "Content-Type: application/json" `
  -d '{"model":"MiniMax-M3.1-Flash","messages":[{"role":"user","content":"translate: hello"}]}'
#    期望 choices[0].message.content 有内容

curl.exe -s -X POST http://127.0.0.1:8000/v1/audio/speech `
  -H "Authorization: Bearer $token" -H "Content-Type: application/json" `
  -d '{"input":"你好，这是一次测试。","voice_id":"zh_female_1"}' -o t.mp3
(Get-Item t.mp3).Length
#    期望有几 KB 以上的音频，不是 0 字节
```

第 1 步的 `ok: true` **和** 第 2 步 chat/completions 返回真实内容，
两个都过了就算修好了。

## 报告要求

修完（或卡住了）之后，请回报这几项：

1. `scripts/check-translate.ps1` 的**完整输出**
2. `git pull` 后的 `git log --oneline -1`（确认版本到了）
3. `/v1/translate-check` 的**完整输出**
4. 第 5 步三个验收命令的**完整输出**
5. 如果做了改动：改了什么、为什么

回报方式：优先**回复本邮件**到 `zeroko@agent.qq.com`（如果你装了 Agent Mail），
或者把输出直接粘回来。

## 附：已经排除的，不要重复查

下面这些在 Mac 那边（2026-12-10）全部查过了，别浪费时间：

| 检查项 | 结果 |
|---|---|
| 网关代码本身 | 同一份 `proxy_chat_completion` 在 Mac 上跑，正常拿到 401 |
| 模型 id | `MiniMax-M3.1-Flash` 是现行有效 id。注意 `MiniMax-M2` / `MiniMax-M2.1` 已被官方下线，用了会返回 404 (2069) |
| MiniMax 服务状态 | 全绿，文本模型 99.8% uptime |
| API key | 不是问题 —— key 不对会给 401，不会给 500 |
| provider 证书链 | `*.minimaxi.com` → WoTrus DV → USERTrust → Comodo，2027-01-14 到期，`Verify return code: 0` |
| 这台机器的时钟 | 和 Mac 差 1 秒，证书在有效期内 |
| 请求体 | 空 model、错 model、`stream:true`、最小 body 全部同样 500 |
| MiniMax 的 IP 池 | 5 个 IP 全部实测可达（401），不是 IP 轮换的问题 |
| 失败耗时 | 恒定 1.0–2.1 秒。不是 5 秒+（DNS 超时），也不是瞬时（连接被拒）—— 是 TLS 握手失败或代理丢包的特征 |
