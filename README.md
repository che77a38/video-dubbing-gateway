# Lumeo 自建配音网关

在你自己的一台 GPU 机器上跑**本地语音识别 + 本地 AI 配音**，云端只用来翻台词。
浏览器插件在 YouTube / B站 / 本地视频上输出**中文配音 + 中文字幕**，效果接近 YouTube Dubbing。

```
Mac Chrome 插件  ──LAN──▶  5070Ti Docker 网关  ──▶  MiniMax（仅翻译文本）
```

## 快速开始

**5070Ti (Windows)**

```bash
git clone <repo-url> lumeo-selfhost
cd lumeo-selfhost
bash scripts/setup.sh        # 检查工具链、生成 token、下模型、起服务
```

脚本会打印生成的 `GATEWAY_TOKEN`，把它填进 Mac 上的插件设置。
另外把一段 10–30 秒的干净人声录音放到 `models/voices/default.wav`（IndexTTS 用它克隆音色）。

**Mac**

```bash
cd lumeo && node scripts/build-targets.mjs --targets chrome --out dist --version 2.0.9
# chrome://extensions → 开发者模式 → 加载已解压 → 选 lumeo/dist/chrome
```

插件选项里把 **Self-hosted Gateway URL** 填成 `http://<5070Ti_IP>:8000/v1`，
**Token** 填 `.env` 里那个值，点 **Test** 验证。

## 安全

网关跑在你的显卡上，同一局域网里任何设备都能扫到 8000 端口。默认开了三道锁：

| 锁 | 默认 | 防的是什么 |
|---|---|---|
| Bearer token（`GATEWAY_TOKEN`） | **开** | 别人猜到地址也调不动接口 |
| IP 白名单（`ALLOWED_IPS`） | 关（建议开） | 局域网里别人的设备连都连不上 |
| 速率限制（`RATE_LIMIT_RPM`） | 60/min | 即使 token 泄露也刷不爆显卡 |

细节见 [docs/DEPLOY.md](docs/DEPLOY.md) 的「安全」章节。走 Cloudflare 隧道时 **token 依然要开着**。

## 文档

完整部署手册（Docker/GPU 配置、音色准备、插件配置、排错、卸载迁移、agent 部署）：
**[docs/DEPLOY.md](docs/DEPLOY.md)**

## 组成

- `gateway/` — FastAPI 网关，暴露 OpenAI 形状的 `/audio/transcriptions`、`/chat/completions`、`/audio/speech`
- `lumeo/` — Lumeo v2.0.9 改造版（新增自建网关 provider、任意站点支持、可配置音色列表）
- `lumeo-patch/gateway-support.patch` — 相对上游的完整 diff
- `scripts/setup.sh` — 幂等的一键部署脚本
- `docker-compose.yml` — GPU 直通 + 卷挂载（模型/音色/缓存），`down -v` 即干净卸载

## 测试

```bash
cd gateway && python -m pytest test_gateway.py -q   # 22 passed
cd lumeo && npm test                                   # 383 passed
```

## 许可

Lumeo 本体 MIT（改动同）。IndexTTS 主仓库为 NOASSERTION 许可，自用无碍，商用请自行核对条款。
