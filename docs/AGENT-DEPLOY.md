# 给 5070Ti 上 agent 的部署指令

> 这份文件是写给那台 Windows 机器上的 AI agent 看的。它自带全部上下文，
> 不需要读上游对话。

## 你的任务

在这台机器（Windows + RTX 5070Ti）上部署一个「本地视频配音网关」。
最终效果：Mac 上的浏览器打开 YouTube / B站 / 任意视频页面，插件调用本机网关，
输出**中文配音 + 中文字幕**。

## 仓库

```
https://github.com/che77a38/video-dubbing-gateway.git
```

```powershell
git clone https://github.com/che77a38/video-dubbing-gateway.git
cd video-dubbing-gateway
```

完整文档在 `docs/DEPLOY.md`，**部署前先读完它**。

## 如果这台机器上已经跑着一份旧版

用户很可能已经让你部署过一次。现在只需要**更新代码并重启**。

这台机器是**原生 Windows 部署**（不用 Docker，见 `scripts/run-native.ps1`）：

```powershell
cd D:\project\FORai\video-dubbing-gateway
git pull

# 停掉正在跑的旧进程（否则端口被占，新进程起不来）
Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -like "*gateway.py*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

# 重新拉起
powershell -ExecutionPolicy Bypass -File scripts\run-native.ps1 -Background
```

**`.env`、模型权重和音色都在磁盘上，`git pull` 不会碰它们**（都在 `.gitignore` 里）。
TTS 缓存也保留着，更新后老句子的配音仍然命中缓存。

> 如果这台机器上跑的是 Docker 版本，改用：
> `git pull && docker compose up -d --build && docker compose logs -f --tail=50`

这次更新带来三样东西：

| 变化 | 对你的影响 |
|---|---|
| **流式合成** | IndexTTS 支持 `stream=True` 时，音频边生成边发，首批配音能早 3–4 秒到达。需要 IndexTTS 2.5 的流式分支；不支持时网关自动回退，功能不受影响 |
| **格式参数** | `response_format` 现在支持 `mp3` / `wav` / `opus` / `flac` / `pcm`（裸 PCM16），不再只有 mp3 |
| **语速 / 音调参数** | `speed`（0.5–2.0）和 `pitch`（±12 半音）在服务端处理，比浏览器端变速更干净 |

**更新后请确认流式是否真的生效**（见下面的检查点 6）。

## 一键脚本（推荐先跑这个）

```bash
bash scripts/setup.sh
```

幂等脚本，会自动完成：检查工具链 → 生成 token → 下载 IndexTTS-2.5 → 检查音色 →
`docker compose up -d --build` → 轮询 `/health`。

如果 `bash` 不可用（Windows 没装 Git Bash / WSL），照 `docs/DEPLOY.md` 的章节手动做。

## 你需要向用户要的两样东西

1. **翻译用的 API key** —— MiniMax（国内站 `https://api.minimaxi.com/v1`）或任意
   OpenAI 兼容服务。填进 `.env` 的 `TRANSLATE_API_KEY`。
   > ⚠️ 国内站 `api.minimaxi.com` 和国际站 `api.minimax.io` 的 key 不通用。

2. **一段参考录音** —— 10–30 秒、干净、单人说话（不要背景音乐）。
   放到 `models/voices/default.wav`。IndexTTS 从这段音频克隆音色，**这一步决定配音自不自然**。

   > 不想自己录也行：`bash scripts/fetch-voices.sh` 会拉来官方的参考片段
   > （中文 11 个 + 英/日/西/阿 16 个）。参考片段的**语言决定配音的口音**，
   > 想配英文就用英文片段。

## 音色

```bash
bash scripts/fetch-voices.sh          # 下载官方参考片段
bash scripts/fetch-voices.sh --list   # 看看有什么
```

文件落在 `models/voices/`，**文件名就是 voice id**，网关启动时会自动列出来，
插件里的音色下拉框读的就是这个列表。`zh_female_1` 会显示成「中文女声」，
不符合 `zh_xxx` / `en_xxx` 这种约定的 id 就显示它自己的名字。

情绪片段单独放 `models/emotions/`，音色不变、只换语气。

## 关键检查点

按顺序验证，任何一步失败都不要往下走：

```bash
# 1. 容器能看到 GPU
docker run --rm --gpus all nvidia/cuda:12.8.1-base-ubuntu22.04 nvidia-smi

# 2. 服务起来了
curl http://localhost:8000/health

# 3. 音色被识别到了（health 里的 voices 应该不为空）
curl http://localhost:8000/health | grep -o '"voices":[^]]*]'

# 4. 带 token 能取到音色列表
TOKEN=$(grep GATEWAY_TOKEN .env | cut -d= -f2)
curl -H "Authorization: Bearer $TOKEN" http://localhost:8000/v1/voices

# 5. 配音真的能合成出声音
curl -X POST http://localhost:8000/v1/audio/speech \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"input":"你好，这是一次测试。","voice_id":"default"}' -o /tmp/t.mp3
ls -la /tmp/t.mp3   # 应该有几 MB 的音频，不是 0 字节

# 6. 新能力：流式合成（音频边生成边发）
curl -N -X POST http://localhost:8000/v1/audio/speech \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"input":"这是一次流式合成测试。","voice_id":"default","stream":true}' \
  -o /tmp/s.mp3 -D /tmp/s.headers
grep -i "x-lumeo-stream" /tmp/s.headers   # 应该看到 chunked
ls -la /tmp/s.mp3

# 7. 新能力：格式与语速
curl -X POST http://localhost:8000/v1/audio/speech \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"input":"格式测试。","voice_id":"default","response_format":"wav"}' -o /tmp/f.wav
file /tmp/f.wav          # 应该是 RIFF WAVE

curl -X POST http://localhost:8000/v1/audio/speech \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"input":"语速测试。","voice_id":"default","response_format":"wav","speed":1.5}' -o /tmp/g.wav
ls -la /tmp/f.wav /tmp/g.wav   # g.wav 应该明显短于 f.wav
```

第 5 步能出音频，说明 ASR / 翻译 / TTS 三条链路都通了。
第 6、7 步验证这次更新的新能力。

### 原生 Windows 部署的检查点

这台机器用的是 `scripts/run-native.ps1`（不用 Docker）。上面的检查点换成 PowerShell：

```powershell
# 1. 服务起来了
curl.exe -s http://127.0.0.1:8000/health

# 2. 带 token 能取到音色列表
$token = (Select-String -Path .env -Pattern "^GATEWAY_TOKEN=").Line -replace "^GATEWAY_TOKEN=",""
curl.exe -s -H "Authorization: Bearer $token" http://127.0.0.1:8000/v1/voices

# 3. 配音真的能合成出声音
curl.exe -s -X POST http://127.0.0.1:8000/v1/audio/speech `
  -H "Authorization: Bearer $token" -H "Content-Type: application/json" `
  -d '{"input":"你好，这是一次测试。","voice_id":"default"}' -o t.mp3
(Get-Item t.mp3).Length   # 应该有几 MB 的音频，不是 0 字节

# 3.5 翻译这条链路通不通（最容易被忽略的一环）
#     ASR 和 TTS 都在本机，只有翻译要出网。翻译挂了不会出声，
#     但插件只报「网关错误 500」，很容易以为是插件坏了。
powershell -ExecutionPolicy Bypass -File scripts\check-translate.ps1
#     REACHABLE=no  → 出网路线有问题（代理 / DNS / 防火墙）
#     STATUS=401    → key 不对
#     STATUS=429    → 额度或限流

# 4. 新能力：流式合成（音频边生成边发）
curl.exe -s -N -X POST http://127.0.0.1:8000/v1/audio/speech `
  -H "Authorization: Bearer $token" -H "Content-Type: application/json" `
  -d '{"input":"这是一次流式合成测试。","voice_id":"default","stream":true}' `
  -o s.mp3 -D s.headers
Select-String -Path s.headers -Pattern "x-lumeo-stream"   # 应该看到 chunked

# 5. 新能力：格式与语速
curl.exe -s -X POST http://127.0.0.1:8000/v1/audio/speech `
  -H "Authorization: Bearer $token" -H "Content-Type: application/json" `
  -d '{"input":"格式测试。","voice_id":"default","response_format":"wav"}' -o f.wav
curl.exe -s -X POST http://127.0.0.1:8000/v1/audio/speech `
  -H "Authorization: Bearer $token" -H "Content-Type: application/json" `
  -d '{"input":"语速测试。","voice_id":"default","response_format":"wav","speed":1.5}' -o g.wav
(Get-Item f.wav).Length; (Get-Item g.wav).Length   # g.wav 应该明显短于 f.wav

# 6. 看网关日志里流式有没有真的走通
Get-Content gateway-native.err.log -Tail 50 | Select-String "streaming|stream"
```

> 原生部署没有 ffmpeg 在服务账户的 PATH 上，但 `lameenc` 是纯 Python 的，mp3 照样能出。
> 只有 `opus` / `flac` 需要 ffmpeg，没有时会自动回退成 wav。

**如果第 6 步的 `x-lumeo-stream` 没出现**，说明走的不是流式分支。检查容器日志里有没有
`IndexTTS build has no streaming mode; falling back` —— 有这行说明装的 IndexTTS
版本不支持流式，网关已自动回退到一次性合成，**功能正常，只是首批音频慢一点**。
这种情况不用修，报告给用户即可。

## 完成后要给用户的信息

1. **局域网 IP** —— `ipconfig` 里的 IPv4 地址
2. **网关 token** —— `.env` 里的 `GATEWAY_TOKEN`（用户要在插件里填同一个）
3. **是否建议开 IP 白名单** —— 问用户 Mac 的局域网 IP，填进 `ALLOWED_IPS`
4. **流式是否可用** —— 跑完检查点 6 后告诉用户「流式可用」或「IndexTTS 版本不支持流式，已自动回退」

## 安全要求（不要省略）

- `REQUIRE_AUTH=1` **保持开启**。网关跑的是用户的显卡，局域网里任何设备都能扫到 8000 端口。
- `GATEWAY_TOKEN` 必须是随机值，`scripts/setup.sh` 会生成，别改成 `1234` 这种。
- `docker-compose.yml` 里 `GATEWAY_TOKEN: ${GATEWAY_TOKEN:?...}` 的写法保证了 token
  缺失时 compose 直接报错退出 —— 这是故意的，别改回 `${GATEWAY_TOKEN:-}`。
- 用户如果要求走 Cloudflare 隧道，**token 依然要开**，而且建议在 Cloudflare Access
  上再加一层。隧道场景下 `ALLOWED_IPS` 不生效（进来的地址是 Cloudflare 的）。

## 排错

| 症状 | 解决 |
|---|---|
| `docker compose up` 报 token 未设置 | 跑 `bash scripts/setup.sh` |
| 更新后端口被占、网关起不来 | 旧的 python.exe 还在跑，先按上面的命令停掉它 |
| 流式没生效但配音正常 | IndexTTS 版本不支持 `stream=True`，网关已自动回退，功能不受影响 |
| `docker run --gpus all` 报错 | Docker Desktop → Settings → General → 勾 WSL2 engine → 重启 |
| 容器里 `nvidia-smi` 看不到卡 | 更新 NVIDIA 驱动 + `wsl --update` |
| 配音 404 | `models/voices/` 里没有 `.wav` |
| 配音 500 | 模型没下全 → 重跑 `scripts/download-models.sh` → `docker compose logs` |
| 翻译 401 | MiniMax key 填错或国内/国际站搞混 |
| 显存不够 | `.env` 里 `WHISPER_MODEL=medium` |
| 流式请求没有 `x-lumeo-stream` 头 | 日志里有 `no streaming mode` → IndexTTS 版本不支持，属正常回退 |
| 流式请求中途断开 | `docker compose logs` 看是不是 VRAM 不足；把 `.env` 里 `WHISPER_MODEL=medium` 试试 |

完整排错表在 `docs/DEPLOY.md` 第 6 节。

## 不要做的事

- 不要把 `.env` 提交到 git（`.gitignore` 已经挡住了）
- 不要把 `models/` 里的 checkpoint 或音色提交到 git
- 不要为了「方便调试」把 `REQUIRE_AUTH` 关掉
- 不要 `docker compose down -v` 除非用户明确要清缓存（会删掉 TTS 缓存卷）
