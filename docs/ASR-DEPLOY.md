# ASR 部署指南（FunASR / SenseVoice）

本文档说明语音识别（ASR）部分的部署：Alibaba DAMO 开源工具包在本地跑起来，
以及它与配音、翻译、插件、机器人对话之间怎么配合。

---

## 目录

- [一句话架构](#一句话架构)
- [两个服务](#两个服务)
- [快速开始（Windows 原生）](#快速开始windows-原生)
- [快速开始（Docker）](#快速开始docker)
- [新机器一键部署](#新机器一键部署)
- [模型选择](#模型选择)
- [接口](#接口)
- [机器人对话接入](#机器人对话接入)
- [故障排查](#故障排查)
- [性能实测](#性能实测)

---

## 一句话架构

```
                    ┌─────────────────────────────────────┐
  Mac 浏览器插件 ──▶│  gateway  :8000                     │
                    │   ASR  = FunASR SenseVoice (GPU)     │
                    │   TTS  = IndexTTS-2.5    (GPU)      │
                    │   翻译 = MiniMax        (云)         │
                    └─────────────────────────────────────┘

                    ┌─────────────────────────────────────┐
  机器人 ────────▶ │  asr     :8010                      │
                    │   ASR  = FunASR SenseVoice (CPU)     │
                    │   回复 = MiniMax-M3      (云)         │
                    └─────────────────────────────────────┘
```

**关键点：两个服务互不抢显存。** 机器人用的 ASR 跑在 CPU 上，
配音用的 GPU 独占给 IndexTTS，所以机器人说话时配音不会卡。

---

## 两个服务

| | gateway | asr |
|---|---|---|
| 端口 | 8000 | 8010 |
| 设备 | GPU | **CPU**（默认） |
| 用途 | 浏览器插件实时配音 | 机器人对话 |
| ASR 引擎 | FunASR / faster-whisper | FunASR |
| TTS | IndexTTS-2.5 | 无 |
| 翻译 | MiniMax 代理 | 无（转给机器人自己的 LLM） |
| 启动 | `scripts\run-native.ps1` | `scripts\run-asr.ps1` |

为什么要拆成两个进程：

1. **显存**。IndexTTS-2.5 需要约 4.3GB 显存，SenseVoice 再加 2.1GB。
   合成和识别同时发生时，机器人必须等。
2. **生命周期**。插件的配音任务可能跑几分钟，机器人的对话请求必须秒回。
3. **权限**。机器人不需要翻译代理，插件不需要对话端点。

---

## 快速开始（Windows 原生）

这台机器用的是原生 Windows 路径，不用 Docker。

```powershell
cd D:\project\FORai\video-dubbing-gateway

# 启动网关（插件用）
.\scripts\run-native.ps1 -Background

# 启动机器人 ASR 服务
.\scripts\run-asr.ps1 -Background
```

首次启动会加载模型，大约 60–90 秒。日志：

| 服务 | 日志 |
|---|---|
| gateway | `gateway-native.log` / `gateway-native.err.log` |
| asr | `asr-service.log` / `asr-service.err.log` |

> ⚠️ **不要同时启动两个实例**。`run-*.ps1` 用 `cmd /c start` 后台拉起，
> 重复执行会留下多个进程抢同一个端口。看到 `port already in use`
> 时先清掉旧进程。

---

## 快速开始（Docker）

需要 Docker Desktop + WSL2 + NVIDIA Container Toolkit。

```bash
docker compose up -d --build
docker compose ps
```

两个服务都会起来：

- `lumeo-gateway` → 8000（GPU）
- `lumeo-asr` → 8010（CPU，无 GPU 预留）

模型权重两个服务共用 `./models/hf` 卷，只下载一次。

---

## 新机器一键部署

```powershell
git clone https://github.com/che77a38/video-dubbing-gateway.git
cd video-dubbing-gateway
powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1
```

脚本做了这些事：

1. 装 `uv`（没有的话）和 Python 3.11
2. 建 `.venv`，装 torch(CUDA) + IndexTTS + faster-whisper + FunASR
3. 拉 IndexTTS 源码
4. 下模型权重
5. 生成 `.env`（从 `.env.example`）
6. 写入本机路径

**torch 轮子自动选择**：检测到 RTX 40/30/20 系用 cu124，其余（含 RTX 50 系 Blackwell）
用 cu128。

手动步骤剩下两件：

```powershell
# 1. 放 IndexTTS-2.5 权重
#    models\index-tts-2.5\gpt.pth / codec.pth / s2mel.pth / config.yaml
# 2. 放参考音色
#    models\voices\default.wav
# 3. 改 .env
#    GATEWAY_TOKEN=...
#    TRANSLATE_API_KEY=...
```

---

## 模型选择

### SenseVoiceSmall（默认）

| | |
|---|---|
| 参数量 | 234M |
| 语言 | 中、英、日、韩、粤 |
| 额外能力 | 情感标签、音频事件标签（背景音乐/掌声/笑声…） |
| 结构 | 非自回归，端到端 |
| 显存 | ~2.1GB |
| 许可 | FunASR Model Open Source License v1.1，允许商用（需遵守署名与命名条款） |

**重要**：SenseVoice 自带 ITN（逆文本正规化），**标点已经包含在内**。
再挂 CT-Punc 会让每个标点出现两次：

```
你好，世界      →  你好，，，世界     ← 两个引擎叠加的结果
```

所以 SenseVoice 搭配时**不自动加载 CT-Punc**。要强制加载就设
`FUNASR_FORCE_PUNC=1`。

### Paraformer-zh

需要标点时切到它（它没有 ITN，必须配 CT-Punc）：

```ini
FUNASR_MODEL=paraformer-zh
```

Paraformer 还支持**热词**（`hotword` 参数），适合公司名、产品名。

### 说话人分离

```ini
FUNASR_SPK_MODEL=cam++
```

CAM++ 产出说话人向量，FunASR 聚类后给出匿名说话人编号。
**编号只在单条录音内有效，不是注册身份。**

### 切回 Whisper

```ini
ASR_ENGINE=whisper
```

改一个环境变量重启即可，无需重新部署。`WHISPER_MODEL` 保持不变。

---

## 接口

### gateway（8000）

| 端点 | 说明 |
|---|---|
| `POST /v1/audio/transcriptions` | 识别，返回 `{"text": "..."}` |
| `POST /v1/audio/transcriptions/segments` | 识别 + 每句时间戳 |
| `POST /v1/chat/completions` | 翻译代理 |
| `POST /v1/audio/speech` | 配音 |
| `GET /health` | 状态（含 `asr` 段） |
| `GET /v1/voices` | 可用音色 |

`/v1/audio/transcriptions` 的响应形状**没有变**，
所以 Mac 上的插件**不需要改任何东西**。

### asr（8010）

| 端点 | 说明 |
|---|---|
| `POST /v1/audio/transcriptions` | 识别，返回 `{"text": "..."}` |
| `POST /v1/audio/transcriptions/segments` | 识别 + 时间戳 |
| `POST /v1/dialogue` | 识别 → 转给机器人 LLM → 返回回复 |
| `GET /health` | 状态 |
| `GET /v1/models` | 模型列表 |

鉴权用 Bearer token，默认复用 `GATEWAY_TOKEN`（也可以用 `ASR_TOKEN` 单独设）。

---

## 机器人对话接入

### 方式 A：只要文本

```bash
curl -X POST http://127.0.0.1:8010/v1/audio/transcriptions \
  -H "Authorization: Bearer $TOKEN" \
  -F file=@speech.wav
```

```json
{"text": "今天天气怎么样"}
```

### 方式 B：要时间戳

```bash
curl -X POST http://127.0.0.1:8010/v1/audio/transcriptions/segments \
  -H "Authorization: Bearer $TOKEN" \
  -F file=@speech.wav
```

```json
{
  "segments": [
    {"start": 150, "end": 750, "text": "今天", "speaker": null},
    {"start": 1110, "end": 5610, "text": "天气怎么样", "speaker": null}
  ]
}
```

时间戳单位是**毫秒**，起点是音频开头。
`start`/`end` 是句子的边界，机器人据此判断「用户说完了」。

### 方式 C：一步拿到回复

配置 `DIALOGUE_URL` 后，`/v1/dialogue` 会把转写文本 POST 给那个地址，
把返回内容放进 `reply` 字段：

```ini
DIALOGUE_URL=https://api.minimaxi.com/v1/chat/completions
DIALOGUE_TOKEN=sk-...
DIALOGUE_MODEL=MiniMax-M3.1-Flash
DIALOGUE_SYSTEM=你是一个语音助手机器人。请用一句不超过30个字的简体中文回答，不要用markdown、列表或表情符号，不要长篇解释。回答完可以加一句简短的追问。
```

```json
{
  "text": "今天天气怎么样",
  "segments": [...],
  "reply": "你想查哪个城市的天气？告诉我城市名。",
  "elapsed_ms": 120
}
```

没有配 `DIALOGUE_URL` 时 `reply` 是 `null`，只返回转写文本 ——
机器人自己做推理也一样用。

请求体是 OpenAI 形状：

```json
{
  "model": "your-model",
  "messages": [{"role": "user", "content": "转写文本"}],
  "segments": [...]
}
```

### 人格设定要写长度上限

回复是要**念出来**的，所以字数直接决定用户要等多久。

实测同一个问题（MiniMax-M3.1-Flash）：

| system prompt | 输出 | 耗时 |
|---|---|---|
| 「简洁口语化，两句话以内」 | 63 字 | 3.7s |
| 「一句不超过30字」 | 23–29 字 | 1.6–2.5s |

30 字大约是 8 秒的语音，正好是机器人的回答节奏。
「两句话以内」实测会到 82 字（≈20 秒），用户会等不下去。

### 对话的两个可选参数

`/v1/dialogue` 接受两个额外的 form 字段：

| 字段 | 说明 |
|---|---|
| `history` | JSON 数组，之前的对话轮次：`[{"role":"user","content":"..."}]` |
| `system` | 覆盖 `DIALOGUE_SYSTEM` 里的人格设定，仅本次生效 |

```bash
curl -X POST http://127.0.0.1:8010/v1/dialogue \
  -H "Authorization: Bearer $TOKEN" \
  -F file=@speech.wav \
  -F 'history=[{"role":"user","content":"你好"},{"role":"assistant","content="你好！"}]'
```

### ⚠️ 模型会把思考过程放进 content

`MiniMax-M3` 的回答把推理和答案都放在 `content` 里，推理部分用
`<think>` 标签包着：

```
<think>We need answer likely continue? User says ...</think>

简单说，光纤组网是用光纤连接设备……
```

**机器人的回复是被念出来的**，思考部分会被一起念出来。
服务会自动剥离 `<think>` 块，只返回答案。

`MiniMax-M3.1-Flash` 没有这个问题：它的 `content` 是干净的，
推理单独放在 `reasoning_content` 字段。当前配置用的就是它，
但剥离逻辑保留着，换回 `MiniMax-M3` 也能直接用。

---

## 故障排查

### `NotImplementedError: Cannot copy out of meta tensor`

识别和合成**同时**把权重搬到 GPU 上，PyTorch 的搬运被打断了。

已修：两个加载都走 `_gpu_placement_lock`，并且启动时预加载。

若仍遇到，检查是不是有旧版 gateway 进程还活着：

```powershell
Get-CimInstance Win32_Process -Filter "Name like '%python%'" |
  Where-Object { $_.CommandLine -match 'gateway.py|asr_service.py' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

### 标点重复（`，，，`）

SenseVoice 挂了 CT-Punc。清掉 `FUNASR_PUNC_MODEL` 或确认
`FUNASR_FORCE_PUNC` 没被设成 1。

### 输出里带 emoji 😡

FunASR 的后处理把情感标签转成 emoji。网关已剥离。
如果你要**用**情感信息，用 Python SDK 直接读原始 `text`，
那里保留的是 `<|ANGRY|>` 这样的标签，比 emoji 信息量更大。

### `Library cublas64_12.dll is not found`

CUDA DLL 在 torch 的 lib 目录里。`run-native.ps1` 会自动加到 PATH；
手动跑的时候要自己加：

```powershell
$env:PATH = "D:\...\torch\lib;$env:PATH"
```

### `InvalidURL: Invalid port: ':1]'`

`NO_PROXY` 里有带方括号的 IPv6 地址（`[::1]`），httpx 解析不了，
每个请求都在发出前就失败。Clash Verge 会往系统环境里写这种条目。

服务启动时会自动清洗，日志里会看到：

```
Rewrote NO_PROXY: httpx cannot parse a bracketed IPv6 entry in it ...
```

如果仍然出现，手动改一下：

```powershell
[Environment]::SetEnvironmentVariable("NO_PROXY", "localhost,127.0.0.1,::1", "User")
```

### 对话接口返回 502

`reply` 为空或报错时看 `asr-service.err.log`。常见原因：

- `DIALOGUE_TOKEN` 过期或填错
- `DIALOGUE_MODEL` 不存在（用 `/v1/models` 查可用模型）
- 网络不通（Clash 代理没开）

### `python` 是 2.7

这台机器默认 `python` 是 Miniconda 的 2.7.6。用完整路径或先激活 venv。

### 模型下载失败 / 权限拒绝

ModelScope 往 `MODELSCOPE_CACHE` 写。指向仓库里的目录：

```ini
FUNASR_CACHE=D:\project\FORai\video-dubbing-gateway\models\hf
```

---

## 性能实测

RTX 5070 Ti（16GB）+ Ryzen 7 9700X，Windows 11，原生路径。
### 识别速度

| 样本 | 时长 | GPU | CPU |
|---|---|---|---|
| `tts_test.wav` | 5.5s | 0.25s | 0.29s |
| `zh_female_1.wav` | 2.0s | 0.08s | 0.09s |
| `zh_long_2.wav` | 10.2s | 0.16s | 0.44s |

FunASR 自报 RTF 0.074–0.101（实时速度的 10 倍以上）。

### SenseVoice vs Whisper（同一批音频）

| 样本 | Whisper large-v3 | SenseVoice |
|---|---|---|
| `zh_female_1.wav` | `当然,我是你前男友` | `当然，我是你前男友。` |
| `tts_test.wav` | `大家好,今天我们来说说...` | `大家好，今天我们来说说...` |

SenseVoice 文本完全正确、标点为全角（Whisper 用半角逗号），
耗时约为 Whisper 的 1/2 ~ 1/15。

### 对话端到端（识别 + MiniMax-M3.1-Flash）

| 环节 | 耗时 |
|---|---|
| 识别（CPU） | 0.35s |
| MiniMax 回复 | 1.6–4.0s |
| **端到端** | **2.5–5.3s** |

回复长度由 `DIALOGUE_SYSTEM` 里的字数上限决定：
30 字上限实测 23–29 字（≈8 秒语音）。

| 模型 | content 干净 | 回复延迟 |
|---|---|---|
| `MiniMax-M3.1-Flash` | 是（推理在 `reasoning_content`） | 1.6–4.0s |
| `MiniMax-M3` | 否（推理混在 content 里，需剥离） | ~2.9s |

### 并发（ASR + TTS 同时）

```
两个请求同时发出 → 2.25s 内全部完成
ASR text : 大家好，今天我们来说说光纤组网和宽带的区别。
TTS bytes: 35757
```

无排队、无报错。ASR 在 CPU 上跑，GPU 归 IndexTTS 独占。

### 显存

```
nvidia-smi --query-gpu=memory.used,memory.total --format=csv
NVIDIA GeForce RTX 5070 Ti, 12266 MiB, 16303 MiB
```

gateway 跑着（SenseVoice 2.1GB + IndexTTS 4.3GB）时还有约 4GB 余量。

---

## 和 GPT-SoVITS 的关系

语音克隆这个功能有两个引擎在跑：

| | 位置 | 用途 |
|---|---|---|
| **IndexTTS-2.5** | 网关内（`:8000`） | 插件配音 + Remotion 视频配音 |
| GPT-SoVITS | 独立进程（`:9880`） | 备选 |

**用同一个参考音频、同一句话实测说话人相似度**（ERes2NetV2 余弦相似度）：

| 引擎 | 句 1 | 句 2 | 额外显存 |
|---|---|---|---|
| **IndexTTS-2.5（网关）** | **0.8625** | **0.8899** | 0 |
| GPT-SoVITS | 0.8056 | 0.7602 | +4.5GB |

可懂度两者相同（合成后用 ASR 转回文字，都与原句一致）。

所以 **Remotion 视频配音默认走网关**，GPT-SoVITS 保留为备选：

```powershell
cd D:\project\FORai\voice-clone
.\generate.ps1                    # 默认 gateway 后端
.\generate.ps1 -Backend gptsovits # 切回 GPT-SoVITS
```

好处：少一个 4.5GB 的模型、少一个要开机自启的服务、少一套要维护的依赖。

---

## 许可

- FunASR 工具包代码：MIT
- SenseVoiceSmall 权重：FunASR Model Open Source License v1.1
  （允许商用，但需要遵守署名与模型命名条款；微调后的衍生权重可保持私有）
- IndexTTS：NOASSERTION，自用无碍，商用请自行核对
- 详见仓库 `LICENSE` 与各模型卡片
