# Lumeo 自建配音网关 —— 完整部署手册

> **⚠️ 这份文档是项目开始时的部署手册（Docker 路线）。它记录的是「当时是怎么做的」，不是「现在是什么样」。**
>
> **现在的实际情况跟它不一样的地方：**
>
> | | 这份文档写的 | 现在的 |
> |---|---|---|
> | 怎么跑 | Docker | 原生 Windows（`scripts\run-native.ps1`），因为 IndexTTS 的权重在这台机器上 |
> | 语音识别 | faster-whisper large-v3 | 词级那部分用 FunASR（SenseVoiceSmall），快 8~9 倍且给得出逐词时间 |
> | 怎么从外面访问 | 局域网 | 局域网 + Cloudflare 隧道（`https://voice.lingzixv.site`） |
> | 端点 | 三个 | 六个（多了 segments 和 transcribe-and-translate） |
>
> **要看现在的样子：**
> - **怎么用这些端点** → `docs/INTEGRATION.md`
> - **怎么部署、怎么通过隧道暴露** → `docs/REMOTE-AGENT-HANDOFF.md`
> - **这台机器的窗口服务怎么装** → `docs/WINDOWS-SERVICE.md`
> - **写测试时容易踩的坑** → `docs/TESTING.md`
>
> **这份文档仍然有用的地方：第 0.5 节（安全）、第 3 节（插件怎么装）、第 4 节（怎么用）、第 6 节（排错）的大多数条目。**
> **照着第 2 节（Docker 部署）做会走不通 —— 用原生那套。**

**目标**：在 5070Ti Windows 机器上用 Docker 跑一套本地推理网关（faster-whisper 语音识别 + IndexTTS-2.5 配音 + 云端 LLM 翻译），Mac 上的 Chrome 通过局域网调用它，改造版 Lumeo 插件在 YouTube / B站 / 本地视频上输出**中文配音 + 中文字幕**。

| 组件 | 位置 | 作用 |
|---|---|---|
| `gateway/` | 5070Ti (Docker) | 三个 OpenAI 形状端点：ASR / 翻译 / TTS |
| `lumeo/` | Mac (Chrome 扩展) | 采集标签页音频 → 请求网关 → 播放配音 + 显示字幕 |
| `docker-compose.yml` | 5070Ti | 一条命令起服务，卸载也是一条命令 |

---

## 0. 架构与数据流

```
Mac 上的 Chrome 标签页
   │  tabCapture / captureStream 拿标签页音频
   ▼
[改造版 Lumeo 插件]  每 5 秒切一段 → 16kHz WAV
   │  POST {gateway}/audio/transcriptions   ← 本地 faster-whisper (CUDA)
   │  POST {gateway}/chat/completions       ← 云端 MiniMax（或本地 Ollama）
   │  POST {gateway}/audio/speech           ← 本地 IndexTTS-2.5 (CUDA)
   ▼
零漂移播放：配音音频与视频时间轴对齐，原声压低 18%（可关）
```

**关键点**：识别和配音都留在你自己的机器上，云端只用来翻一句台词。视频音频不离开你的局域网（只有翻译文本会发给云端模型）。

---

## 0.5 安全：防止别人白嫖你的显卡

网关是**按调用付费的资源**：一次 `/audio/speech` 就要跑 IndexTTS 推理几秒。在同一个局域网里，任何设备都能扫到 8000 端口。默认配置已经开了三道锁：

| 锁 | 环境变量 | 默认 | 防的是什么 |
|---|---|---|---|
| **Bearer token** | `REQUIRE_AUTH` + `GATEWAY_TOKEN` | 开 | 别人猜到地址也调不动接口 |
| **IP 白名单** | `ALLOWED_IPS` | 关（建议开） | 局域网里别人的设备连都连不上 |
| **速率限制** | `RATE_LIMIT_RPM` | 60 | 就算 token 泄露，也不能把你显卡刷爆 |

### token 怎么生成和填

```bash
openssl rand -hex 32
```

`scripts/setup.sh` 会自动生成并写进 `.env`，同时打印出来。**这个 token 要填两处**：

- 5070Ti 的 `.env` → `GATEWAY_TOKEN=...`
- Mac 上插件的选项页 → Self-hosted gateway → **Token**

### IP 白名单怎么填

```bash
# Mac 上查自己的局域网 IP
ipconfig getifaddr en0      # 例：192.168.1.20
```

然后在 5070Ti 的 `.env` 里：

```ini
ALLOWED_IPS=192.168.1.20
```

支持三种写法：

- 单个 IP：`192.168.1.20`
- 网段：`192.168.1.0/24`
- 主机名：`your-mac.local`（Mac 换了 DHCP 租约也不怕）

> 你的 Mac 开了「个人热点」或者 Wi-Fi 随机 MAC 的情况下，IP 偶尔会变 —— 这时填主机名更稳。

### 走 Cloudflare 隧道的情况

隧道把网关暴露到公网，**token 依然是必须的**，而且更重要：

- `REQUIRE_AUTH=1` **不要关**
- `ALLOWED_IPS` 在隧道场景下不生效（进来的地址是 Cloudflare 的），靠 token 兜底
- 建议在 Cloudflare Access 上再加一层（邮箱验证码 / Zero Trust 策略）
- 隧道只暴露 `/audio/transcriptions`、`/chat/completions`、`/audio/speech` 三个路径，`/health` 可以挡住

### 想更严：只监听本机

如果 gateway 不需要被局域网直接访问，把 compose 里的端口改成：

```yaml
ports:
  - "127.0.0.1:8000:8000"
```

这样只有本机能连，外部访问必须走隧道或 SSH 转发。

### 检查有没有被滥用

```bash
docker compose logs -f gateway | grep -E "rejected|Invalid gateway"
```

被拒绝的请求会打印来源 IP 和路径（不会打印 token 本身）。

---

## 1. 5070Ti Windows 机器：Docker 环境准备

### 1.1 安装 Docker Desktop

1. 下载安装 [Docker Desktop for Windows](https://www.docker.com/products/docker-desktop/)（选 WSL2 backend）。
2. 安装时勾选 **"Use WSL 2 instead of Hyper-V"**。
3. 重启 Windows。

### 1.2 装 NVIDIA Container Toolkit（关键，缺了容器看不到 GPU）

Docker Desktop 自带 NVIDIA 支持，**但 WSL2 backend 需要手动装一次 toolkit**：

在 **管理员 PowerShell** 里：

```powershell
# 1. 更新 WSL
wsl --update
wsl --shutdown

# 2. 装 CUDA Toolkit 的 WSL 运行时（如果已装 NVIDIA 驱动可跳过这步，
#    只保证机器重启后 nvidia-smi 在 WSL 里能用）
#    驱动下载：https://www.nvidia.com/Download/index.aspx

# 3. 安装 NVIDIA Container Toolkit
#    （Docker Desktop 用户通常可以跳过这步，直接用 Settings → General → "Use the WSL 2 based engine"）
```

**Docker Desktop 用户的最简路径**：
Settings → General → 勾选 **"Use the WSL 2 based engine"** → Apply & Restart。
这会让 Docker Desktop 自动配置好 GPU 支持，不需要手动装 toolkit。

> 只有在用裸 Docker Engine（不是 Docker Desktop）时才需要手动装 NVIDIA Container Toolkit。

### 1.3 验证 GPU 可见

```powershell
docker run --rm --gpus all nvidia/cuda:12.8.1-base-ubuntu22.04 nvidia-smi
```

应该能看到 RTX 5070Ti。**如果这一步失败，后面全都白搭**，先解决它。

---

## 2. 部署网关

### 2.1 复制目录

把整个 `lumeo-selfhost/` 目录拷到 5070Ti（例如 `D:\lumeo-selfhost`）。

### 2.2 配置 `.env`

```bash
cp .env.example .env
```

必填两项：

```ini
TRANSLATE_API_KEY=你的_minimax_key
TRANSLATE_BASE_URL=https://api.minimaxi.com/v1     # 国内站
TRANSLATE_MODEL_OVERRIDE=MiniMax-M3.1-Flash

GATEWAY_TOKEN=用 openssl rand -hex 32 生成
```

> ⚠️ **国内站 `api.minimaxi.com` 和国际站 `api.minimax.io` 的 key 不通用**，别填错。
>
> ⚠️ `GATEWAY_TOKEN` **必须填**，否则 `docker compose up` 会直接报错退出（这是故意的，避免网关裸奔）。

> ⚠️ **国内站 `api.minimaxi.com` 和国际站 `api.minimax.io` 的 key 不通用**，别填错。

**想完全离线**（不填 key）：把 `TRANSLATE_BASE_URL` 指向你本机 Ollama，例如
`http://host.docker.internal:11434/v1`，并把 `TRANSLATE_MODEL` 改成 `qwen2.5:7b`。
网关是纯 OpenAI 兼容透传，Ollama / LM Studio / vLLM 都能接。

其他可调项见 `.env.example` 注释，其中最常改的：

| 变量 | 默认 | 说明 |
|---|---|---|
| `WHISPER_MODEL` | `large-v3` | 显存紧张改 `medium`；更小改 `small` |
| `INDEXTTS_LANG` | `ZH` | 配音语言，中文填 `ZH` |
| `INDEXTTS_BF16` | `1` | 5070Ti 是 Ampere+ 架构，用 BF16 |
| `REQUIRE_AUTH` | `0` | 设 `1` 则需要 Bearer token |
| `DEFAULT_VOICE` | `default` | 默认音色 id |

### 2.3 下载 IndexTTS-2.5 模型（约 3GB）

在 **Git Bash** 或 **WSL2** 里：

```bash
cd lumeo-selfhost
bash scripts/download-models.sh
```

脚本默认用 `HF_ENDPOINT=https://hf-mirror.com`（国内镜像）。国内拉不动的话手动下载：
<https://huggingface.co/IndexTeam/IndexTTS-2.5> → 把文件放进 `models/index-tts-2.5/`。

**目录里必须有 `config.yaml`**，否则 IndexTTS 起不来。

> IndexTTS-2（旧版）请下载 `IndexTeam/IndexTTS-2` 到 `models/index-tts-2/`，然后设
> `INDEXTTS_VERSION=2` 和 `INDEXTTS_CHECKPOINTS=/models/index-tts-2`。

### 2.4 准备音色（这一步决定配音像不像）

IndexTTS 没有内置音色：**每一个音色都是一段参考音频的零样本克隆**，所以「装哪些音色」完全等于「放哪些参考片段」。

先让脚本把官方样例拉下来（中文 11 个 + 英文/日文/西文/阿语 16 个）：

```bash
bash scripts/fetch-voices.sh          # 下载
bash scripts/fetch-voices.sh --list   # 先看看有什么
```

拉下来的文件长这样：

```
models/voices/default.wav        ← 默认音色
models/voices/zh_female_1.wav    ← 中文女声
models/voices/en_male_1.wav      ← 英文男声
models/voices/ja_female_2.wav    ← 日文女声
```

文件名就是 **voice id**，插件里显示的名字由网关按 `zh_female_1` 这种约定翻译成「中文女声」。

> ⚠️ **参考片段的语言决定配音的口音**。用中文参考片段去念英文，会有中式口音；想要纯正的英文配音，就得用英文参考片段。官方样例里中文片段最多，英/日/西/阿各有几个。

自己录的效果最好：

```
models/voices/default.wav        ← 默认音色
models/voices/my_voice.wav       ← 其它音色，文件名就是 voice id
```

要求：单人、无背景音乐、无混响、语速正常，**10–30 秒**最稳（IndexTTS 在 15 秒处截断）。随时把自己的 `.wav` 丢进去，网关下次启动就会自动列出来。

情绪参考片段单独放一个目录，音色不变、只换语气：

```
models/emotions/sad.wav
models/emotions/happy.wav
```

IndexTTS 会用这段音频克隆音色，所以这一步是「自然语音」的关键。

### 2.5 起服务

```bash
docker compose up -d --build
```

首次 build 会拉 CUDA 基础镜像 + 装 PyTorch，**大概 10–20 分钟**。

看日志：

```bash
docker compose logs -f gateway
```

看到这些就成功了：

```
gateway starting: whisper=large-v3/cuda indextts=True translate=https://api.minimaxi.com/v1
voices available: ['default', 'zh_female_1']
```

### 2.6 验证

```bash
# 健康检查
curl http://localhost:8000/health

# 音色列表
curl http://localhost:8000/v1/voices

# 跨域预检（浏览器里的扩展要靠它）
curl -i -X OPTIONS http://localhost:8000/v1/voices \
  -H "Origin: https://www.bilibili.com" \
  -H "Access-Control-Request-Method: GET"
```

**最后一条应该回 200，带 `access-control-allow-origin`。**

**为什么这条重要**：扩展的内容脚本跑在视频页上，浏览器规定页面不能读另一个源的
响应。**网关一个跨域头都不发的时候，请求确实发出去了、服务端也确实返回了 200，
但扩展永远收不到响应** —— promise 既不 resolve 也不 reject，就那么挂着。看起来像
网络问题，其实是跨域。

改扩展让它走 background 可以绕开这个限制（background 持有 host permissions），
网关这边发跨域头是双保险，也让别的客户端能直接用。

**跨域来源可以收紧**，默认是 `*`：

```ini
CORS_ORIGINS=https://www.bilibili.com,https://www.youtube.com
```

**收紧之后，不匹配的来源会被拒。** 实测（`CORS_ORIGINS` 只写
`https://www.bilibili.com`）：

```
OPTIONS /v1/voices   Origin: https://www.bilibili.com
  HTTP/1.1 200 OK
  access-control-allow-origin: https://www.bilibili.com

OPTIONS /v1/voices   Origin: http://127.0.0.1:8478
  HTTP/1.1 400 Bad Request
  （没有 access-control-allow-origin）
```

**⚠️ 把 `CORS_ORIGINS` 写空等于没写。** 代码读的是
`os.environ.get("CORS_ORIGINS", "*")` —— 变量存在但值为空时，拿到的是空字符串，
切分后是空列表，中间件不会被加载，于是**又回到默认的 `*`**。

**要关掉跨域，得把这一行整个删掉，或者写一个不匹配任何来源的值。**

**注意 `allow_credentials` 是关的**（`false`）。浏览器不允许 `*` 和带凭据的请求
同时存在，而网关用的是 `Authorization` 头而不是 cookie，所以不影响。

### 2.7 这个头真的有用吗

**有用，而且可以用浏览器直接验证。** 光看响应头不够 —— 页��能不能读到响应是另一回事。

`scripts/` 下面那个探测脚本做的是：起一个 http 服务发一页，那页用 `fetch` 去读网关
（另一个源），然后在真实浏览器里看结果：

```bash
GATEWAY_URL=http://192.168.31.188:8000 GATEWAY_TOKEN=<token> node cors_browser.mjs
```

```
gateway : http://192.168.31.188:8000
page    : http://127.0.0.1:8478/  (a different origin)

  result: {"ok":true,"status":200,"ms":5,"voices":29}
```

**`ok:true` 就是页面真的读到了响应**（29 个音色），5 毫秒。

**没有这个头的时候是什么样**：请求确实发出去了，服务端也确实回了 200，
**但页面那边既不 resolve 也不 reject，就那么挂着** —— 没有报错、没有超时，
只有一条永远不settle的 promise。看起来像网络问题，其实是跨域。

---

### 2.8 接入凭据


当前部署在用的 token 记在 **docs/DEPLOY-TOKEN.md**。
**换 token 的时候那个文件要一起改** —— 对方靠它知道新的值，不用每次来问。


## 3. Mac 上安装改造版插件

### 3.1 加载扩展

直接用仓库里构建好的包：

```bash
unzip lumeo-selfhost/release/lumeo-v2.0.9-chrome.zip -d ~/lumeo-extension
```

Chrome 里：

1. 打开 `chrome://extensions`
2. 右上角开 **开发者模式**
3. 点 **加载已解压的扩展程序**，选 `~/lumeo-extension/` 目录
4. 完成。插件图标出现。

从源码构建（需要 Node 18+）：

```bash
cd lumeo-selfhost
bash scripts/build-extension.sh     # 跑测试 + 构建 + 刷新 release/
# 产物：lumeo/dist/lumeo-v2.0.9-chrome.zip 和 lumeo/dist/chrome/（未打包目录）
```

> 也可以直接解压 zip 后「加载已解压的扩展程序」选解压出来的文件夹。
>
> 校验下载的包：`cd release && shasum -a 256 -c SHA256SUMS.txt`

### 3.2 配置

插件选项页（点图标 → 齿轮）→ **Key Vault** 面板：

| 字段 | 填什么 |
|---|---|
| **Self-hosted Gateway URL** | `http://<5070Ti的局域网IP>:8000/v1` |
| **Token** | `.env` 里那个 `GATEWAY_TOKEN`（必填） |
| Translate model | `gemini-3.5-flash-lite`（占位符，网关会重写） |
| Speech model | `minimax-speech-turbo`（占位符） |
| STT model | `whisper-v3-turbo`（占位符） |

> Standard Dub 的 provider 默认已经是 **Self-hosted gateway**，不用切。

填完点 **Test** 按钮，应该弹出 `Gateway is up. 2 voice(s): default, zh_female_1`。

Token 填错的话 Test 会报 `Gateway error 401` —— 这说明网络是通的，只是凭证不对。

### 3.3 找到 5070Ti 的局域网 IP

在 5070Ti Windows 上：

```powershell
ipconfig
```

看「IPv4 地址」，例如 `192.168.1.23`。Mac 上验证：

```bash
curl http://192.168.1.23:8000/health
```

**Mac 和 5070Ti 必须在同一局域网**。不在同一网段的话需要：
- 把 compose 里的端口改成 `8000:8000`（默认就是，已对所有网卡监听）
- 用 macOS 的「网络 > 共享」或 Tailscale 做组网

---

### 3.5 在真实浏览器里验证（可选，但推荐）

四个脚本用 Playwright 打开真正的 bilibili.com，把扩展装进去跑。

**先装工具**（Playwright 自带的 Chromium 版本和缓存里的不一定一致，要按它的版本下）：

```bash
npm install
npx playwright install chromium
```

**四个脚本各管一段：**

| 脚本 | 查什么 |
|---|---|
| `scripts/bilibili_extension_test.mjs` | 扩展装进浏览器后，能不能认出版频页面 |
| `scripts/bilibili_e2e_browser.mjs` | 字幕路：拿播放器 API 的字幕轨 |
| `scripts/bilibili_capture_test.mjs` | 播放器能不能交出自己的音轨 |
| `scripts/bilibili_standard_dub_test.mjs` | 标准配音全链路 |

**字幕路的检查需要登录 B 站。** 脚本从本地 `bili-cli` 的凭据里读 `SESSDATA`：

```
~/.agent-reach/sessions/bili-cli/.bilibili-cli/credential.json
~/.bilibili-cli/credential.json
```

**没有这个文件，字幕那几项会报 0 条轨并失败** —— 那不是代码问题，是没登录。
（脚本只发 `SESSDATA`，不发整个 cookie jar —— 带上 `bili_jct` 反而会让播放器返回空
列表。）

**这不是脚本的毛病，是播放器的行为。** 实测过四种参数组合、两种 Referer，每种连问
四次，未登录时全部返回 0 条轨：

```
bvid + cid     no referer    code=0    tracks=[0, 0, 0, 0]
bvid + cid     video page    code=0    tracks=[0, 0, 0, 0]
aid  + cid     no referer    code=0    tracks=[0, 0, 0, 0]
aid  + cid     video page    code=0    tracks=[0, 0, 0, 0]
```

**响应本身是成功的**（`code=0`），只是 `subtitle.subtitles` 是空的。**所以字幕路的检查
必须在登录状态下跑** —— 没登录就让它跳过，别去追。

**⚠️ 标准配音那个脚本需要 mock 网关，而且日志路径要自己接上。**
`mock_gateway.py` 把请求打到 stdout，而测试读的是 `LUMEO_MOCK_LOG` 指向的文件 ——
两者靠 shell 重定向连起来。**直接跑会报「没有发出请求」，那是假失败。**

Linux / macOS：

```bash
python3 scripts/mock_gateway.py --port 8898 > /tmp/mock_gw_http.log 2>&1 &
export LUMEO_MOCK_LOG=/tmp/mock_gw_http.log
node scripts/bilibili_standard_dub_test.mjs
```

Windows（PowerShell）：

```powershell
Start-Process cmd.exe -ArgumentList "/c",
  "D:\path\to\python.exe scripts\mock_gateway.py --port 8898 > D:\tmp\mock_gw_http.log 2>&1"
$env:LUMEO_MOCK_LOG = "D:\tmp\mock_gw_http.log"
node scripts\bilibili_standard_dub_test.mjs
```

接对了会看到：

```
Gateway calls in 5261ms:
  GET /v1/voices
  POST /v1/audio/transcriptions
  POST /v1/chat/completions
  POST /v1/audio/speech
6/6 checks passed
```

**`bilibili_e2e_browser.mjs` 还能带真网关跑**，把整条链路走一遍：

```bash
node scripts/bilibili_e2e_browser.mjs \
  --base http://192.168.31.188:8000/v1 \
  --token <GATEWAY_TOKEN> \
  --audio path/to/clip.wav
```

---

## 4. 使用

1. 打开任意视频页（YouTube / B站 / 任何带 `<video>` 的页面）
2. 视频里点 **开始播放**
3. 点插件图标或播放器控制条上的 Lumeo 按钮 → **Start**
4. 选 **Standard Dub** 模式（不是 Caption Free）
5. 目标语言选 **Chinese**

大约 **5–8 秒延迟**（5 秒分块 + 识别 + 翻译 + 合成）。这是分块模式的固有延迟，不是配置问题。

### 字幕与原声

- **字幕**：中文译文显示在视频下方，原声字幕可同时显示（字幕显示预设里选「双语」）
- **原声**：默认压到 18% 保留环境感；想完全关掉在选项里勾 **Mute original**
- **配音音量**：单独可调

### 音色切换

插件的 Standard 档音色下拉框会自动读取网关 `/voices` 返回的列表，即你 `models/voices/` 里的文件名。

---

## 5. 卸载与迁移

### 卸载（干净）

```bash
docker compose down -v          # 停容器 + 删卷
docker image rm lumeo-gateway:latest
```

删 `lumeo-selfhost/` 目录即彻底清空。宿主机的 Python、CUDA、驱动**完全没被碰过**（全在容器里）。

### 迁移到另一台机器

```bash
docker compose config > compose.yml   # 导出最终配置
# 连同 Dockerfile、models/ 目录一起拷走
```

模型在宿主机的 `models/` 目录（卷挂载），跟着目录走就行，不用重新下载。

---

## 6. 排错

### 翻译 provider 的体检

```bash
python3 scripts/verify-translate.py
```

一次报出：provider 答了什么、实际用的是哪个模型（override 有没有生效）、
prompt 缓存命中了多少、模型有没有为一句话烧 reasoning token、翻译出来的是
不是只有一行。

### 缓存和成本的实测

测于 2026-12-11，**每个模型跑了十句不同的句子**：

| 模型 | reasoning tokens（中位数） | `<think>` 出现在输出里 | 每句成本（积分） |
|---|---|---|---|
| `MiniMax-M2.7` | 22（0–38） | 有时（10 句里 6 句） | **0.210** |
| `MiniMax-M3.1-Flash` | 36（25–222） | 无（0/10） | 0.254 |
| `MiniMax-M4` | 42 | 无（0/10） | 0.327 |
| `MiniMax-M2.5` | 16 | 是（4/4） | 0.288 |
| `MiniMax-M3` | 31 | 是（4/4） | — |

**成本是按公布的单价折算的**（输入 1.0、缓存输入 0.1、输出 4.0，每千 token）。
这一步很关键 —— **只看 token 总数会得出相反的结论**，因为缓存命中的部分按更低
价计费。

**这些数字随句子波动，所以要跑多句再下结论。** 单句采样说明不了任何问题 ——
M2.7 有一句是 0，下一句就是 38。

**`MiniMax-M2.7` 是该用的**：每句最便宜。思维链由网关兜底 —— 实测 10 句连打，
网关返回的 content 10/10 干净、全部单行、0 泄漏。

网关会把 `<think>...</think>` 从返回里去掉（只动思考部分，翻译不碰），所以就算
换了别的模型也不会把模型的内心独白念出来 —— 但钱已经付了。

**缓存的行为**（同一个 system prompt，连续请求）：

```
#1  prompt=269  cached=128
#2  prompt=269  cached=256
#3  prompt=269  cached=256
```

第一次要预热，之后稳定命中。**上下文每句都在变也不影响命中**：

```
#2  prompt=291  cached=189
#3  prompt=301  cached=256
#4  prompt=309  cached=128
```

变的部分（上下文）本来就要全价算，稳定的部分（system prompt）稳定命中。

**但注意**：cached 的 token 是按更低价计费的，所以「命中 93%」不等于「省了 93%」。
一次翻译的真实计费大约是「新增 prompt + completion + reasoning」。

**命中率会偶发掉到 0**（缓存驱逐或 TTL），所以别指望稳定的 100%。另外缓存有
一个最小长度（约 128 token），比这短的 prompt 只能命中一部分 —— 这也是为什么
改一改 user 消息的长度，命中数就会整个变样：分块位置变了，缓存就对不上。

**它不需要额度就能回答一部分问题。** provider 的检查顺序是「先验 key → 再验
model 名 → 再查额度」，所以：

| 现象 | 说明 |
|---|---|
| 401 | key 不对，后面的检查都做不了 |
| 400 (2013) unknown model | 这个 model id 不存在 |
| 404 (2069) | 这个 model 已下线 |
| 429 (2056) | 模型活着，但额度用完了 |

发一个不存在的 model 名（脚本里就是这么做的）：**收到 429 或 200 说明 override
把 body 里的 model 改写成了有效 id；收到 400 说明没改写**。

**⚠️ 不要靠 `/models` 列出来的清单选模型 —— 那个清单里有过期的 id。**

这个问题已经报给 MiniMax 了：
<https://github.com/MiniMax-AI/MiniMax-MCP/issues/111>

2026-12-11 实测：`GET /v1/models` 返回 10 个 id，其中包含 `MiniMax-M2` 和
`MiniMax-M2.1`，但这两个 id **每次调用都返回 404**（2069 "no longer
available"）。也就是说：

```
GET  /v1/models   ->  200, 列出 MiniMax-M2 / MiniMax-M2.1 / ... 共 10 个
POST /v1/chat/completions  model=MiniMax-M2   ->  404 no longer available
POST /v1/chat/completions  model=MiniMax-M2.1 ->  404 no longer available
POST /v1/chat/completions  model=MiniMax-M2.5 ->  200
```

**唯一可靠的判据是实际发一次请求**：429 = 活着但没额度，404 = 已经下线。
清单只能用来找候选，不能用来确认。

实测能用的（2026-12-11）：

```
MiniMax-M4, MiniMax-M3.1-Flash, MiniMax-M3,
MiniMax-M2.7, MiniMax-M2.7-highspeed, MiniMax-M2.5, MiniMax-M2.5-highspeed
```

已下线（清单里还有，但调用会 404）：`MiniMax-M2`、`MiniMax-M2.1`、
`MiniMax-M2.1-highspeed`、`MiniMax-M1`、`MiniMax-Text-01`。

**⚠️ M2.5 和 M2.7 也不该用了 —— 它们已经停止服务，只是还在应答。**

MiniMax 的官方公告（`platform.minimax.cn/docs/faq/models`）写得很清楚：

> MiniMax M2.5、M2.7 系列模型下线通知
> - 停止向新用户开放调用：**2026年10月19日**
> - 正式下线：**2026年11月18日**
> - 按量付费 API 用户：存量用户可继续调用至正式下线日，之后相关 API 调用不再可用
> - M Plan 和 Token Plan 用户：请求统一路由至 **M3.1 Flash**，原模型名称保留作为兼容入口

**但在这个账户上，那个「路由至 M3.1 Flash」并没有发生。** 同一句话、同样的参数：

| 请求的 model | 返回的 model | 思维链放在哪 | content 干净吗 |
|---|---|---|---|
| `MiniMax-M2.7` | `MiniMax-M2.7` | **塞在 `content` 里** | ❌ |
| `MiniMax-M2.5` | `MiniMax-M2.5` | **塞在 `content` 里** | ❌ |
| `MiniMax-M3.1-Flash` | `MiniMax-M3.1-Flash` | 独立的 `reasoning_content` 字段 | ✅ |
| `MiniMax-M4` | `MiniMax-M4` | 独立的 `reasoning_content` 字段 | ✅ |

**思维链放在哪个字段，是不同模型实现的差别** —— M3.1-Flash 和 M4 把它放进
`reasoning_content`，`content` 只有翻译；M2.5 和 M2.7 把它塞进 `content`，所以
网关的清洗必须处理它们。

**所以 M2.5 / M2.7 是「已经停止服务但还在应答」的模型：答案不一样、行为也不一样，
而且思维链更容易泄漏。** 用它们省下的那点钱不值得。

### 2.6 选翻译模型：实测能用的和会坏掉的

2026-12-11 在国内站实测了全部活着的模型。每个模型用 **10 句**不同的台词各测一次，
看 `choices[0].message.content` 原文里有没有思维链：

| 模型 | reasoning 中位数 | reasoning 范围 | 带 `<think>` | 每句成本 |
|---|---|---|---|---|
| **MiniMax-M2.7** | 22 | 0–38 | 6/10 | **0.210** |
| **MiniMax-M3.1-Flash** | 36 | 25–222 | **0/10** | 0.254 |
| MiniMax-M4 | 42 | — | 0/10 | — |
| MiniMax-M2.5 | 16 | 16–32 | 4/4 | — |
| MiniMax-M3 | 31 | 21–147 | 4/4 | — |

成本按公布的单价折算（输入 1.0、缓存输入 0.1、输出 4.0，每千 token），
**缓存命中的部分按更低价计费** —— 这一步很关键，只看 token 总数会得出相反的结论。

**⚠️ 带 `<think>` 的模型会让人念出模型的内心戏。** 它们的 content 是这样的：

```
<think>We need translate only last line, preserve context? Chinese. ...</think>

我们参观了寺庙，并在那里遇见了老师。
```

翻译质量没问题，问题是多出来的这一段会被原样送去 TTS。

**网关会剥掉这个块**（`_strip_thinking()`），所以选带思维链的模型也不会出事。实测
M2.7 连打 10 句，网关返回的 content **10/10 干净、全部单行、0 泄漏**。

**但默认还是用 `MiniMax-M3.1-Flash`。** 两个原因：

1. **M2.7 和 M2.5 已经停止服务**（见上一节），只是在兼容入口上继续应答。用一个
   已经退役的模型，省下的那 7% 不值得。
2. **M3.1-Flash 的缓存命中最好**（204 vs 148），折算后成本几乎持平。

十个句子的对比：

```
MiniMax-M3.1-Flash   total avg=306  reasoning avg=36  cached avg=204  think=0/10
MiniMax-M4           total avg=324  reasoning avg=62  cached avg=124  think=0/10
```

**M4 也干净**，但它推理多烧 62 个 token、缓存命中只有一半 —— 需要更稳定的输出
时才考虑它。

**注意这些数字会随句子变，单次抽样很容易得出相反的结论。** `MiniMax-M2.7` 有一次
测出 reasoning 是 0 且没有思维链，另有几次分别到 38；带思维链的比例在多轮测量里
出现过 3/4、6/10、9/10。**要下结论就得每个模型多测十句。**

**而且「第一次调用」本身就会偏低。** 同一个模型、同样的系统提示，第一句经常是
reasoning 最少的那个：M2.7 测出来的 0 / 21 / 22 / 21 / 24 里，第一个 0 正好是
第一句。**只测一句的话，测到的很可能就是那个偏低的值。**

已下线的（会返回 404 / 2069）：`MiniMax-M2`、`MiniMax-M2.1`、
`MiniMax-M2.1-highspeed`、`MiniMax-M1`、`MiniMax-Text-01`。

### 2.7 prompt 缓存：它覆盖整个 prompt

实测同一个请求发两次（第一次填缓存），改 system prompt 的长度：

| system prompt | prompt | cached |
|---|---|---|
| 没有 | 205 | 192 |
| 短（20 词） | 211 | 128 |
| 真实配音 prompt（60 词） | 263 | 262 |
| 超长（400 词） | 6605 | 6604 |

**缓存覆盖的是整个 prompt，包括自己的 system prompt** —— 不是只有 provider 的内部
前缀。长 prompt 几乎全命中，短 prompt 受最小长度限制（约 128）只命中一部分。

这正是把会变的上下文挪出 system prompt 的价值：system prompt 逐字节固定，那部分
就能稳定命中缓存而不是每次重新计费。

命中率会**偶发掉到 0**（缓存驱逐或 TTL），所以别指望稳定的 100%。

Windows 上还有一个更轻量的诊断，只测「能不能连上」不改任何配置：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\check-translate.ps1
```

### 2.8 端到端验证：拿一段真视频跑完整条链路

每个端点各自返回 200 只能证明它们活着，不能证明整条链路通。
`scripts/bilibili_e2e.py` 用一段真实的 B 站 TEDx 演讲
（BV1BJgC6yE3s）走完全程：

```
英文音频 -> /v1/audio/transcriptions -> /v1/chat/completions ->
/v1/audio/speech -> /v1/audio/transcriptions
```

**最后一步是回转写** —— 把合成出来的中文再识别一次。如果回来的是中文，
就说明翻译真的被带到了配音里，而不是每个端点各自 200 却互不相干。

准备音频（`yt-dlp` 和 `ffmpeg` 都要在 PATH 上）：

```powershell
yt-dlp -f bestaudio -o bili.%(ext)s "https://www.bilibili.com/video/BV1BJgC6yE3s"
ffmpeg -y -i bili.m4a -ss 30 -t 60 -ac 1 -ar 16000 -c:a pcm_s16le bili_60s.wav
```

跑起来：

```powershell
python scripts\bilibili_e2e.py --audio bili_60s.wav --outdir .
```

2026-12-11 在这台机器上的实测：

```
[0] health                 200 in 3.61s
[1] transcribe (English)   200 in 3.90s   802 characters
[2] translate              200 in 2.89s
[3] synthesise             200, 2 chunks, 24.46s
[4] round trip             200 in 2.93s   contains Chinese characters: True
```

**识别出的英文：**

> Because the way we're going with artificial intelligence and based on its
> current capabilities, it can solve some really complex business problems
> through data analysis and reasoning.

**翻译：**

> 鉴于目前人工智能的发展方向及其现有能力，它可以通过数据分析和推理解决一些
> 非常复杂的商业问题。

**回转写（把合成的中文再识别回来）：**

> 鉴于目前人工智能的发展方向极其先有能力,它可以通过数据分析和推理解决一些
> 非常复杂的商业问题……

**「极其先有能力」这个错字是验证手段自己的噪声，不是链路的问题**：

1. 演讲原文说的是 "its **present** capabilities"，ASR 听成了 "its **current**
   capabilities" —— 逐字对比过，`current capabilities` 命中、`present
   capabilities` 不命中
2. 翻译忠实地把 "current" 译成「现有」
3. 回转写时二次 ASR 又把「现有」听成了「先有」

也就是说，**两次 ASR 各错一次，误差叠加**。译文本身是对的。

**换 ASR 参数救不回来** —— 实测过四种组合：

| 参数 | 耗时 | 听成 present? |
|---|---|---|
| beam=5（当前默认）| 5.4s | ❌ current |
| beam=5, language=en | 4.7s | ❌ current |
| beam=10 | 13.9s | ❌ current |
| beam=10, language=en, initial_prompt | 3.9s | ❌ current |

**beam 从 5 加到 10 让耗时翻了三倍，一个字都没变准。** 这是 faster-whisper
large-v3 在这段音频上的固有精度，不是配置问题。

**所以：** 回转写出现个别错字是正常的，别拿它当 bug 追。**判断链路是否正常，看
「回转写里有没有中文」这个指标就够了** —— 那才是脚本要证明的事。

### 2.9 合成有多快，以及 `stream=true` 到底做了什么

**合成速度：比实时快 1.6 倍。**

| 文本长度 | 音频时长 | 合成耗时 | RTF |
|---|---|---|---|
| 56 字 | 9.42s | 5.74s | **0.61** |
| 35 字 | 5.91s | 3.61s | **0.61** |
| 25 字 | 4.91s | 3.05s | **0.62** |

RTF 0.61 意思是合成 10 秒音频要 6 秒。**配音场景够用。**

**`stream=true` 不是渐进式合成。** 测首字节延迟时发现的：

```
one-shot   first byte 11.78s  11.87s  11.89s
streamed   first byte  8.91s   9.26s   9.04s     <- 差值是噪声
```

直接看 chunk 到达时间就清楚了：

```
total chunks read : 163
first chunk at    : 6.54s
last chunk at     : 6.63s
spread over       : 0.10s
```

**163 个 chunk 全部在 0.1 秒内到达** —— 也就是说 `stream=true` 只是 HTTP 的
chunked transport，**合成完之后才分块推出去**，首字节延迟和 one-shot 一样。

**为什么不能做得更好：** IndexTTS 的 generator 确实逐段产出，但时间都花在
第一步：

```
gpt_gen_time  = 10.24s    <- 文本转语义，跑的是整段文本
s2mel_time    =  1.54s
bigvgan_time  =  0.56s
total         = 13.88s
```

generator 自己的 chunk 时间：

```
chunk 0   11.69s   348672 samples
chunk 1   11.69s     4410 samples   (silence)
chunk 2   13.88s    78336 samples
chunk 3   13.88s     4410 samples   (silence)
```

**GPT 那一步占 74%，而且它跑的是整段文本，在任何音频存在之前就完成了。** 所以第一个
chunk 最早也要 11.7 秒才拿得到。**真流式最多省下后面那 2.2 秒** —— 代价是容器格式
要边收边拼（WAV 的头要最后写），收益不值得。

**要缩短等待，得缩短文本长度或者接受这个延迟。** 把整段翻译一次性合成（而不是分块
多次调用）反而更快 —— 每块都要重跑一次 GPT。

**⚠️ 测延迟时记得绕开缓存。** 相同的文本和音色会命中 `TTS_CACHE_DIR` 里的文件，
第二次请求只要 0.03 秒。**每次用不同的文本**，否则量出来的是读盘速度。

### 常见症状

| 症状 | 原因 | 解决 |
|---|---|---|
| `docker compose up` 报 `GATEWAY_TOKEN` 未设置 | `.env` 里没填 token | 跑 `bash scripts/setup.sh` 自动生成 |
| `docker run --gpus all` 报错 | WSL2 GPU 未就绪 | 更新驱动 + `wsl --update`，Docker Desktop 开 WSL2 engine |
| 容器内 `nvidia-smi` 看不到卡 | 没装 NVIDIA Container Toolkit | 见 1.2；Docker Desktop 通常自动搞定 |
| `/health` 返回 200 但 `indextts.enabled` 为 false | `INDEXTTS_ENABLED` 被覆盖 | 检查 `.env` 里没有把它设成 `0` |
| 配音返回 404 | `models/voices/` 里没有对应 wav | 放 `default.wav`，见 2.4 |
| 配音 500，日志有 `IndexTTS failed` | 模型没下全 / CUDA 版本不对 | 重跑 `scripts/download-models.sh`，看 `docker compose logs` |
| 翻译 404 (2069) | 用了已下线的 model id | 换 `TRANSLATE_MODEL_OVERRIDE`，可用 id 见 `.env.example` |
| 翻译 429 (2056) | 套餐额度用完了 | 充值；或配 `TRANSLATE_FALLBACKS` 指向另一站 |

### 额度烧了多少

provider 不会告诉你套餐还剩多少，它只会突然不回答了。所以网关自己记：

```bash
curl -s http://localhost:8000/health | python3 -m json.tool | grep -A 10 '"usage"'
```

```json
"usage": {
  "requests": 1,
  "prompt_tokens": 269,
  "cached_tokens": 128,
  "completion_tokens": 23,
  "reasoning_tokens": 21,
  "billed_tokens_estimate": 185,
  "cost_estimate": 0.2458,
  "cost_per_request": 0.2458,
  "avg_tokens_per_request": 185,
  "since_restart": {
    "requests": 1,
    "cost_estimate": 0.2458
  }
}
```

**顶层是累计**（套餐一共花了多少），**`since_restart` 是本次运行**（这个进程花了
多少）。运维两个都要看 —— 累计用来判断要不要充值，本次运行用来判断这个进程有
没有异常。

**看 `cost_estimate`，不要只看 token 数。** 缓存命中的部分按十分之一计价，
而 reasoning 算输出（是输入的四倍），所以一个平的 token 总数会掩盖钱花在哪：

```
(141×1.0 + 128×0.1 + 23×4.0) / 1000 = 0.2458
```

单价可以改（`PRICE_INPUT_PER_K`、`PRICE_CACHED_INPUT_PER_K`、
`PRICE_OUTPUT_PER_K`），provider 调价或换一家就要跟着改。

**一次翻译大概 0.21~0.25。** 这个套餐的额度只够 40~75 句。

### 哪些模型真的能用

provider 的 `/models` 清单**不能直接照用** —— 里面还列着已经下线的 id。清单说有，
实际调用 404（2069「no longer available」），而那个错误看着像 key 或额度问题，不像
「这个模型被下线了」。

网关提供一个只读的诊断端点，**把清单和实际对照一遍**：

```bash
curl -s http://localhost:8000/v1/provider-models | python3 -m json.tool
```

```json
{
  "listed":  ["MiniMax-M2.7", "MiniMax-M2", "MiniMax-M2.1", "MiniMax-M3.1-Flash"],
  "alive":   ["MiniMax-M2.7", "MiniMax-M3.1-Flash"],
  "retired": ["MiniMax-M2", "MiniMax-M2.1"]
}
```

**照 `alive` 选，不要照 `listed` 选。**

**「还应答」不等于「还在用」。** 有些 id 已经正式下线，但通过兼容入口还能应答 ——
**光看状态码分不出来**（返回 429 而不是 404）。所以网关里带了一份已下线的清单：

```
MiniMax-M2, MiniMax-M2.1, MiniMax-M2.1-highspeed,
MiniMax-M2.5, MiniMax-M2.5-highspeed,
MiniMax-M2.7, MiniMax-M2.7-highspeed,
MiniMax-M1, MiniMax-Text-01
```

**这些即使应答也归到 `retired`**，因为公告说的是正式下线：
`platform.minimax.cn/docs/faq/models` 写明 M2.5、M2.7 系列
**2026-11-18 正式下线**。

公告里说 Token Plan 用户走兼容入口会被路由到 M3.1 Flash —— **实测没有发生**：
返回的 model 名字没变，思维链也仍然塞在 `content` 里。

每个 id 会发一次最小请求（`max_tokens: 1`）：**429 = 活着但额度用尽，404 = 已下线**。
被拒绝的请求不计费，所以额度用完的时候这个检查是免费的；额度正常时每个 id 花一个
token，所以**结果缓存一小时**（`MODELS_PROBE_TTL`），不会反复花。

### 还剩多少

provider 不会告诉你套餐还剩多少，它只会突然不回答。但套餐额度是付钱的人知道的，
把它写进 `.env` 就行：

```ini
PLAN_TOKEN_LIMIT=15000
```

> **⚠️ 上面这个数是错的 —— 不要照着填。**
>
> **它不是一个查出来的上限，是最早调试时自己编的一个数。**
> **provider 没有查询这个的接口**（`/v1/query/token_plan` 和 `/v1/token_plan` 都是 404），
> **所以网关算出来的「离上限还有多远」是假的。**
>
> **留空（默认 0）网关就不报这些 —— 网关不知道额度，就不会假装知道。**
> **要知道额度用没用完，看 `usage.plan_exhausted`：那是 provider 自己说的话。**

之后 `/health` 会多报这几项：

```json
"plan_limit_tokens": 15000,
"plan_used_fraction": 0.1233,
"plan_remaining_tokens": 13150,
"plan_estimated_translations_left": 81
```

**`plan_estimated_translations_left` 是最有用的一项** —— 直接告诉你还能翻多少句。
实测 10 句之后是 81 句，和「这个套餐只够 40~75 句」的实测对得上。

**留着 `PLAN_TOKEN_LIMIT=0`（默认）就不报这些** —— 网关不知道额度，就不会假装
知道。

**累计值跨重启保留。** 网关常为了拉新代码而重启，如果每次都清零，就永远看不到整张
账。总数写在 `CACHE_DIR/usage.json`（可用 `USAGE_STATE_FILE` 改路径），启动时读
回来：

```
usage carried over: 12 requests, 3600 billed tokens
```

**写盘不挡请求。** 落盘在后台线程做，请求不等磁盘；先写临时文件再 rename，所以
写一半被重启也不会留下半个坏文件。进程退出时会 flush 一次，把最后几笔补上。

这是进程启动以来的累计值，重启网关会清零。
| 插件 Test 报 `Gateway error 401` | token 填错或两端不一致 | 核对 `.env` 的 `GATEWAY_TOKEN` 与插件里的 Token |
| 插件 Test 报 `Gateway error 403` | 你的 IP 不在 `ALLOWED_IPS` 里 | 见 0.5；或先把 `ALLOWED_IPS` 清空确认是它 |
| 插件 Test 报 `Gateway error 429` | 超过每分钟请求上限 | 调大 `RATE_LIMIT_RPM`，或等一分钟 |
| 插件 Test 报 `Gateway error` | URL 写错或不在同一网段 | 用 `curl` 在 Mac 上验证 `/health` |
| 插件 Test 报 `Gateway is up. 0 voice(s)` | voices 目录空 | 见 2.4 |
| 翻译报 401 | MiniMax key 填错或站点搞混 | 国内站用 `api.minimaxi.com` |
| 字幕不出现 | 视频没有 `<video>` 元素 | 该页面不支持，换站点 |
| B站没有字幕轨 | B站字幕是 DOM 渲染不是 `<track>` | 用 Standard Dub 档（走 ASR，不依赖字幕轨） |
| 显存不够 | large-v3 + IndexTTS 同时占 | `WHISPER_MODEL=medium`，`INDEXTTS_BF16=1` |
| 延迟越来越大 | 翻译端点慢或超时 | 看网关日志的耗时；换更快的翻译模型 |

### 常用诊断命令

```bash
docker compose logs -f gateway             # 实时日志
docker compose logs -f gateway | grep -i rejected   # 有没有人乱试
docker compose exec gateway nvidia-smi     # 容器内看 GPU
docker compose exec gateway python -c "import torch; print(torch.cuda.is_available())"

# 带 token 的接口测试
TOKEN=$(grep GATEWAY_TOKEN .env | cut -d= -f2)
curl -H "Authorization: Bearer $TOKEN" http://localhost:8000/v1/voices
curl -X POST http://localhost:8000/v1/audio/speech \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"input":"你好","voice_id":"default"}' -o /tmp/t.mp3 && ls -la /tmp/t.mp3

# 流式合成（音频边生成边发）
curl -N -X POST http://localhost:8000/v1/audio/speech \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"input":"流式测试","voice_id":"default","stream":true}' -o /tmp/s.mp3 -D /tmp/h.txt
grep -i x-lumeo-stream /tmp/h.txt

# 格式与语速
curl -X POST http://localhost:8000/v1/audio/speech \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"input":"格式测试","voice_id":"default","response_format":"wav"}' -o /tmp/f.wav
```

### IndexTTS 2.5 的两个参数陷阱

网关调 IndexTTS 时有两个地方和直觉相反，改错了不会立刻报错，而是**效果悄悄不对**：

| 网关参数 | 传给 IndexTTS 的 | 注意 |
|---|---|---|
| `speed` | `duration_factor = 1.0 / speed` | **量纲相反**。`duration_factor` 缩放目标时长（2.0 = 两倍长），而 `speed` 是播放速度（2.0 = 两倍快），所以要取倒数 |
| `stream` | `stream_return=True` | 参数名不是 `stream` |

`duration_factor` 不是 `speed` —— 传 `speed=` 会掉进 `generation_kwargs` 然后直接报错。

另外，流式过程中 IndexTTS yield 的是 **int16 torch 张量（±32767）** 加一个 `None` 静音占位，而不是元组；元组只在不写文件时才出现。网关自己负责缩放到 [-1,1]、重采样和编码。

实测语速曲线（秒）：

| speed | duration_factor | 音频长度 |
|---|---|---|
| 0.75 | 1.33 | 1.90 |
| 1.0 | 1.0 | 1.03 |
| 1.5 | 0.67 | 0.51 |
| 2.0 | 0.5 | 0.27 |

---

## 7. 关于授权

- **Lumeo** 本体是 MIT 许可（Copyright 2026 Thanh Nguyen Tuan），本项目改动同样 MIT。
- **IndexTTS** 主仓库许可为 **NOASSERTION**（附带自有 License Agreement），**自用部署没问题**，商用或大规模分发前请自行阅读其许可条款。
- **faster-whisper / CTranslate2** MIT；**MiniMax** 走你自己的账号计费。

---

## 8. 文件清单

```
lumeo-selfhost/
├── docker-compose.yml          # 网关编排
├── .env.example                # 配置模板（复制成 .env）
├── gateway/
│   ├── Dockerfile              # CUDA 12.8 + IndexTTS + faster-whisper
│   ├── gateway.py              # FastAPI 网关（三个 OpenAI 形状端点 + 三道安全锁）
│   ├── requirements.txt
│   └── test_gateway.py         # 60 个契约测试（含流式 / 格式 / 语速 / 降级）
├── scripts/
│   ├── setup.sh                # 一键部署（5070Ti 上跑这个）
│   ├── download-models.sh      # IndexTTS-2.5 checkpoint 下载
│   ├── fetch-voices.sh         # 抓 29 个参考音色（macOS / Linux）
│   ├── fetch_voices.py         # 同一份清单的 Windows 原生版
│   ├── check-translate.ps1     # 翻译链路诊断（Windows）
│   ├── verify-translate.py     # 翻译 provider 的完整体检（跨平台）
│   └── run-native.ps1          # 不装 Docker 的启动方式（Windows）
├── models/                     # 卷挂载：checkpoint / 音色 / HF 缓存
│   ├── index-tts-2.5/
│   ├── voices/*.wav
│   └── hf/
├── cache/                      # 卷挂载：TTS mp3 缓存
├── lumeo/                      # 改造版插件源码（git 分支 feature/self-hosted-gateway）
│   └── dist/                   # 构建产物（含 lumeo-v2.0.9-chrome.zip）
├── lumeo-patch/
│   └── gateway-support.patch   # 相对上游 v2.0.9 的完整 diff
└── docs/DEPLOY.md              # 本文档
```

---

## 9. 在 5070Ti 上用 agent 部署

仓库推上 GitHub 后，5070Ti 机器上的 agent 可以这样跑：

```bash
git clone <repo-url> lumeo-selfhost
cd lumeo-selfhost

# 一键：检查工具链 → 生成 token → 下载模型 → 起容器 → 健康检查
bash scripts/setup.sh
```

`setup.sh` 是幂等的，可以重复执行。它会：

1. 检查 docker / docker compose 是否就位
2. 从 `.env.example` 生成 `.env`（已存在则保留）
3. 生成随机 `GATEWAY_TOKEN` 并打印出来
4. 检查 `TRANSLATE_API_KEY` 是否填了
5. 验证容器能否看到 GPU
6. 下载 IndexTTS-2.5 checkpoint（已存在则跳过）
7. 检查 `models/voices/` 里有没有音色
8. `docker compose up -d --build` 并轮询 `/health`

**agent 需要提供的两个输入**：翻译用的 API key，和一段 10–30 秒的干净人声录音（放到 `models/voices/default.wav`）。

如果 agent 有 bash 工具，直接让它读 `docs/DEPLOY.md` 就行 —— 文档里包含全部步骤和排错表。
