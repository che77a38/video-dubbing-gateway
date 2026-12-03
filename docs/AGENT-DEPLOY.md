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
```

第 5 步能出音频，说明 ASR / 翻译 / TTS 三条链路都通了。

## 完成后要给用户的信息

1. **局域网 IP** —— `ipconfig` 里的 IPv4 地址
2. **网关 token** —— `.env` 里的 `GATEWAY_TOKEN`（用户要在插件里填同一个）
3. **是否建议开 IP 白名单** —— 问用户 Mac 的局域网 IP，填进 `ALLOWED_IPS`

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
| `docker run --gpus all` 报错 | Docker Desktop → Settings → General → 勾 WSL2 engine → 重启 |
| 容器里 `nvidia-smi` 看不到卡 | 更新 NVIDIA 驱动 + `wsl --update` |
| 配音 404 | `models/voices/` 里没有 `.wav` |
| 配音 500 | 模型没下全 → 重跑 `scripts/download-models.sh` → `docker compose logs` |
| 翻译 401 | MiniMax key 填错或国内/国际站搞混 |
| 显存不够 | `.env` 里 `WHISPER_MODEL=medium` |

完整排错表在 `docs/DEPLOY.md` 第 6 节。

## 不要做的事

- 不要把 `.env` 提交到 git（`.gitignore` 已经挡住了）
- 不要把 `models/` 里的 checkpoint 或音色提交到 git
- 不要为了「方便调试」把 `REQUIRE_AUTH` 关掉
- 不要 `docker compose down -v` 除非用户明确要清缓存（会删掉 TTS 缓存卷）
