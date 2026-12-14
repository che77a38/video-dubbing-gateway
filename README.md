# Lumeo 自建配音网关

在你自己的一台 GPU 机器上跑**本地语音识别 + 本地 AI 配音**，云端只用来翻台词。
浏览器插件在 YouTube / B站 / 本地视频上输出**中文配音 + 中文字幕**，效果接近 YouTube Dubbing。

```
Mac Chrome 插件  ──LAN──▶  5070Ti Docker 网关  ──▶  MiniMax（仅翻译文本）
机器人           ──LAN──▶  5070Ti ASR 服务（CPU，不抢显存）
```

语音识别用的是阿里达摩院开源的 FunASR 工具包（SenseVoice + FSMN-VAD + CT-Punc），
中文效果和速度都优于 Whisper，且可一键切回。详见 [docs/ASR-DEPLOY.md](docs/ASR-DEPLOY.md)。

## 快速开始

**5070Ti (Windows)**

```bash
git clone <repo-url> lumeo-selfhost
cd lumeo-selfhost
bash scripts/setup.sh        # 检查工具链、生成 token、下模型、起服务
```

新机器的 Windows 一键部署：

```powershell
git clone https://github.com/che77a38/video-dubbing-gateway.git
cd video-dubbing-gateway
powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1
```

脚本会打印生成的 `GATEWAY_TOKEN`，把它填进 Mac 上的插件设置。

音色不用自己准备：`scripts/setup.sh` 会自动拉来官方参考片段（中文 11 个 + 英文/日文/西语/阿语 16 个）。想自己录也行 —— 一段 10–30 秒的干净人声放到 `models/voices/default.wav`（IndexTTS 用它克隆音色）。**参考片段的语言决定配音的口音**，想配英文就用英文片段。

**Mac**

直接用仓库里构建好的包：

```bash
# 解压 release/lumeo-v2.0.9-chrome.zip
# chrome://extensions → 开发者模式 → 加载已解压 → 选解压出来的文件夹
```

或者从源码构建（需要 Node 18+）：

```bash
bash scripts/build-extension.sh     # 跑测试 + 构建 + 刷新 release/
```

插件选项里把 **Self-hosted Gateway URL** 填成 `http://<5070Ti_IP>:8000/v1`，
**Token** 填 `.env` 里那个值，点 **Test** 验证。

> 插件设置里有两个跟延迟有关的开关：
> - **缓冲配音（画面等配音，保证音画同步）** —— 默认开启。开头会等几秒首批配音，
>   之后画面跟着配音走。本地语音识别 + 语音合成必然有延迟，这是唯一能保证音画同步的做法。
> - **网关流式合成（更快拿到首批配音）** —— 默认开启。需要网关那侧支持流式推理，
>   不支持时网关自动回退，不影响使用。

## 网关接口

| 端点 | 说明 |
|---|---|
| `POST /v1/audio/transcriptions` | 语音识别（multipart，`file` + `model` + `response_format`） |
| `POST /v1/audio/transcriptions/segments` | 语音识别 + 每句时间戳 |
| `POST /v1/chat/completions` | 翻译代理（OpenAI 形状） |
| `POST /v1/audio/speech` | 配音合成 |
| `GET /v1/voices` | 列出可用音色 |
| `GET /health` | 状态与配置 |

`/v1/audio/transcriptions` 的响应形状与之前完全一致，插件无需改动。

### 机器人对话服务（端口 8010）

另有一个独立进程给机器人用，跑在 **CPU** 上，因此不会和网关的配音抢显存：

| 端点 | 说明 |
|---|---|
| `POST /v1/audio/transcriptions` | 语音识别 |
| `POST /v1/audio/transcriptions/segments` | 识别 + 时间戳 |
| `POST /v1/dialogue` | 识别 → 转给机器人自己的 LLM → 返回回复 |

详见 [docs/ASR-DEPLOY.md](docs/ASR-DEPLOY.md)。

`/v1/audio/speech` 的请求字段：

```json
{
  "input": "你好，世界",
  "voice_id": "zh_female_1",
  "response_format": "mp3",
  "speed": 1.0,
  "pitch": 0,
  "stream": false
}
```

- `voice_id`（也接受 OpenAI 形状的 `voice`）
- `response_format`：`mp3` / `wav` / `opus` / `flac` / `pcm`（裸 PCM16）
- `speed`：0.5–2.0，服务端重采样，语速与音调一起变
- `pitch`：±12 半音
- `stream`：`true` 时音频边合成边发（需要 IndexTTS 的流式分支，不支持时自动回退）

## 安全

网关跑在你的显卡上，同一局域网里任何设备都能扫到 8000 端口。默认开了三道锁：

| 锁 | 默认 | 防的是什么 |
|---|---|---|
| Bearer token（`GATEWAY_TOKEN`） | **开** | 别人猜到地址也调不动接口 |
| IP 白名单（`ALLOWED_IPS`） | 关（建议开） | 局域网里别人的设备连都连不上 |
| 速率限制（`RATE_LIMIT_RPM`） | 60/min | 即使 token 泄露也刷不爆显卡 |

细节见 [docs/DEPLOY.md](docs/DEPLOY.md) 的「安全」章节。走 Cloudflare 隧道时 **token 依然要开着**。

## 文档

- **对接参考**（地址、鉴权、请求/响应格式、可直接抄的调用示例）：
  **[docs/INTEGRATION.md](docs/INTEGRATION.md)**
- **Windows 部署**（局域网访问、开机自启、已修的坑）：
  **[docs/WINDOWS-SERVICE.md](docs/WINDOWS-SERVICE.md)**
- 完整部署手册（Docker/GPU 配置、音色准备、插件配置、排错、卸载迁移、agent 部署）：
  **[docs/DEPLOY.md](docs/DEPLOY.md)**
- 语音识别部署（FunASR / SenseVoice、机器人对话服务、模型选型、性能实测）：
  **[docs/ASR-DEPLOY.md](docs/ASR-DEPLOY.md)**

## 组成

- `gateway/` — FastAPI 网关，暴露 OpenAI 形状的 `/audio/transcriptions`、`/chat/completions`、`/audio/speech`，支持流式合成与多格式输出
- `gateway/asr_service.py` — 独立的机器人 ASR 服务（CPU，含 `/v1/dialogue`）
- `remotion-pipeline/` — Remotion 视频配音流水线（用你自己的声音配音，含安装脚本）
- `docs/INTEGRATION.md` — 对接参考：每个端点的参数、响应和调用示例
- `lumeo/` — Lumeo v2.0.9 改造版源码（自建网关 provider、缓冲配音、流式合成、可配置音色列表）
- `lumeo-patch/gateway-support.patch` — 相对上游 v2.0.9 的完整 diff
- `release/lumeo-v2.0.9-chrome.zip` — 构建好的扩展（直接加载即可）
- `scripts/build-extension.sh` — 从源码重建扩展并刷新 `release/`
- `scripts/setup.sh` — 幂等的一键部署脚本（Linux / Docker）
- `scripts/setup-windows.ps1` — Windows 原生一键部署（新机器用这个）
- `scripts/run-native.ps1` — 启动网关（原生 Windows）
- `scripts/run-asr.ps1` — 启动机器人 ASR 服务（原生 Windows）
- `docker-compose.yml` — GPU 直通 + 卷挂载（模型/音色/缓存），`down -v` 即干净卸载

## 测试

```bash
cd gateway && python -m pytest test_gateway.py -q   # 32 passed
cd lumeo && npm test                                   # 393 passed
```

## 许可

Lumeo 本体 MIT（改动同）。IndexTTS 主仓库为 NOASSERTION 许可，自用无碍，商用请自行核对条款。
