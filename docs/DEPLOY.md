# Lumeo 自建配音网关 —— 完整部署手册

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

必填只有一项：

```ini
TRANSLATE_API_KEY=你的_minimax_key
TRANSLATE_BASE_URL=https://api.minimaxi.com/v1     # 国内站
TRANSLATE_MODEL_OVERRIDE=MiniMax-M2
```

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

把你想要的**参考音频**（一段清晰的真人说话录音，10–30 秒，WAV 格式）放进：

```
models/voices/default.wav        ← 默认音色
models/voices/zh_female_1.wav    ← 其它音色，文件名就是 voice id
```

要求：单人、无背景音乐、无混响、语速正常。**文件名 = 插件里显示的音色名**。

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
```

---

## 3. Mac 上安装改造版插件

### 3.1 加载扩展

```bash
cd lumeo-selfhost/lumeo
node scripts/build-targets.mjs --targets chrome --out dist --version 2.0.9
```

产物：`dist/lumeo-v2.0.9-chrome.zip` 和 `dist/chrome/`（未打包目录）。

Chrome 里：

1. 打开 `chrome://extensions`
2. 右上角开 **开发者模式**
3. 点 **加载已解压的扩展程序**，选 `lumeo-selfhost/lumeo/dist/chrome/` 目录
4. 完成。插件图标出现。

> 也可以直接解压 zip 后「加载已解压的扩展程序」选解压出来的文件夹。

### 3.2 配置

插件选项页（点图标 → 齿轮）→ **Key Vault** 面板：

| 字段 | 填什么 |
|---|---|
| **Self-hosted Gateway URL** | `http://<5070Ti的局域网IP>:8000/v1` |
| Token | `REQUIRE_AUTH=0` 就留空 |
| Translate model | `gemini-3.5-flash-lite`（占位符，网关会重写） |
| Speech model | `minimax-speech-turbo`（占位符） |
| STT model | `whisper-v3-turbo`（占位符） |

填完点 **Test** 按钮，应该弹出 `Gateway is up. 2 voice(s): default, zh_female_1`。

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

| 症状 | 原因 | 解决 |
|---|---|---|
| `docker run --gpus all` 报错 | WSL2 GPU 未就绪 | 更新驱动 + `wsl --update`，Docker Desktop 开 WSL2 engine |
| 容器内 `nvidia-smi` 看不到卡 | 没装 NVIDIA Container Toolkit | 见 1.2；Docker Desktop 通常自动搞定 |
| `/health` 返回 200 但 `indextts.enabled` 为 false | `INDEXTTS_ENABLED` 被覆盖 | 检查 `.env` 里没有把它设成 `0` |
| 配音返回 404 | `models/voices/` 里没有对应 wav | 放 `default.wav`，见 2.4 |
| 配音 500，日志有 `IndexTTS failed` | 模型没下全 / CUDA 版本不对 | 重跑 `scripts/download-models.sh`，看 `docker compose logs` |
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
docker compose exec gateway nvidia-smi     # 容器内看 GPU
docker compose exec gateway python -c "import torch; print(torch.cuda.is_available())"
curl -X POST http://localhost:8000/v1/audio/speech \
  -H 'Content-Type: application/json' \
  -d '{"input":"你好","voice_id":"default"}' -o /tmp/t.mp3 && ls -la /tmp/t.mp3
```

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
│   ├── gateway.py              # FastAPI 网关（三个 OpenAI 形状端点）
│   ├── requirements.txt
│   └── test_gateway.py         # 14 个契约测试
├── scripts/
│   └── download-models.sh      # IndexTTS-2.5 checkpoint 下载
├── models/                     # 卷挂载：checkpoint / 音色 / HF 缓存
│   ├── index-tts-2.5/
│   ├── voices/*.wav
│   └── hf/
├── cache/                      # 卷挂载：TTS mp3 缓存
├── lumeo/                      # 改造版插件源码（git 分支 feature/self-hosted-gateway）
│   └── dist/                   # 构建产物
├── lumeo-patch/
│   └── gateway-support.patch   # 相对上游 v2.0.9 的完整 diff
└── docs/DEPLOY.md              # 本文档
```
