# Lumeo 自建配音网关

在你自己的一台 GPU 机器上跑**本地语音识别 + 本地 AI 配音**，云端只用来翻台词。
浏览器插件在 YouTube / B站 / 本地视频上输出**中文配音 + 中文字幕**，效果接近 YouTube Dubbing。

```
Mac Chrome 插件  ──LAN──▶  5070Ti Docker 网关  ──▶  MiniMax（仅翻译文本）
```

## 快速开始

**5070Ti (Windows)**

```bash
cp .env.example .env          # 填 TRANSLATE_API_KEY
bash scripts/download-models.sh
# 把参考音频放到 models/voices/default.wav
docker compose up -d --build
curl http://localhost:8000/health
```

**Mac**

```bash
cd lumeo && node scripts/build-targets.mjs --targets chrome --out dist --version 2.0.9
# chrome://extensions → 开发者模式 → 加载已解压 → 选 lumeo/dist/chrome
```

插件选项里把 **Self-hosted Gateway URL** 填成 `http://<5070Ti_IP>:8000/v1`，点 **Test** 验证。

## 文档

完整部署手册（Docker/GPU 配置、音色准备、排错、卸载迁移）：
**[docs/DEPLOY.md](docs/DEPLOY.md)**

## 组成

- `gateway/` — FastAPI 网关，暴露 OpenAI 形状的 `/audio/transcriptions`、`/chat/completions`、`/audio/speech`
- `lumeo/` — Lumeo v2.0.9 改造版（新增自建网关 provider、任意站点支持、可配置音色列表）
- `lumeo-patch/gateway-support.patch` — 相对上游的完整 diff
- `docker-compose.yml` — GPU 直通 + 卷挂载（模型/音色/缓存），`down -v` 即干净卸载

## 测试

```bash
cd gateway && .venv-test/bin/python -m pytest test_gateway.py -q   # 14 passed
cd lumeo && npm test                                               # 383 passed
```

## 许可

Lumeo 本体 MIT（改动同）。IndexTTS 主仓库为 NOASSERTION 许可，自用无碍，商用请自行核对条款。
