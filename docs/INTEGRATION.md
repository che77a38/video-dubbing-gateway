# 对接参考

对接方需要的全部信息：地址、鉴权、请求格式、响应格式、可直接抄的调用示例。

所有响应示例都是从**运行中的服务实测抓取**的，不是手写的。

---

## 服务总览

| 服务 | 地址 | 设备 | 用途 | 状态 |
|---|---|---|---|---|
| **gateway** | `http://127.0.0.1:8000` | GPU | 插件配音流水线：识别 + 翻译 + 合成 | 必开 |
| **asr** | `http://127.0.0.1:8010` | **CPU** | 机器人对话：识别 + LLM 回复 | 可选 |
| **GPT-SoVITS** | `http://127.0.0.1:9880` | GPU | 另一套声音克隆（独立项目） | 可选 |

跨设备访问时把 `127.0.0.1` 换成这台机器的局域网 IP，例如
`http://192.168.31.188:8000`。

---

## 鉴权

两个服务都用同一种方式：

```http
Authorization: Bearer <GATEWAY_TOKEN>
```

| 服务 | Token 来源 |
|---|---|
| gateway | `.env` 的 `GATEWAY_TOKEN` |
| asr | `.env` 的 `ASR_TOKEN`，留空则回退用 `GATEWAY_TOKEN` |

**不带头会返回 401。**

`ALLOWED_IPS` 留空表示允许所有来源；填了就只允许名单里的地址。

---

# 一、gateway :8000

## 1.1 `POST /audio/transcriptions` — 语音识别

插件实际调用的就是这个（`/v1/audio/transcriptions` 是同一个函数的别名）。

**请求**：`multipart/form-data`

| 字段 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `file` | 文件 | **是** | — | 音频文件 |
| `tail` | 文件 | 否 | — | 上一次的音频尾巴，拼在前面一起识别 |
| `model` | string | 否 | `whisper-v3-turbo` | 只是个占位，引擎由服务端 `ASR_ENGINE` 决定 |
| `response_format` | string | 否 | `json` | |
| `language` | string | 否 | 空 | 留空为自动检测 |

**响应**：

```json
{"text": "大家好，今天我们来说说光纤组网和宽带的区别。"}
```

```bash
curl -X POST http://127.0.0.1:8000/audio/transcriptions \
  -H "Authorization: Bearer $TOKEN" \
  -F file=@audio.wav
```

## 1.2 `POST /audio/transcriptions/segments` — 识别 + 时间戳

**请求**：`multipart/form-data`

| 字段 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `file` | 文件 | **是** | — | |
| `language` | string | 否 | 空 | |
| `granularity` | string | 否 | `sentence` | `word` 时返回逐词时间戳 |
| `boundary` | string | 否 | 空 | 在指定的毫秒数处截断 |
| `word_text` | string | 否 | `yes` | `no` 时每个词不再重复整段文本 |

**`word_text` 为什么存在：**

`granularity=word` 时，每个词都带着一段 `"text"`，那是**所有词拼起来的
整段话**。二十八个词就是同一段话重复二十八遍 —— 占整个回答的七成，
而回答要穿过隧道，每一字节都要付钱。

已经拿到了整段文本的调用方（比如扩展，它用的是网关切好的 `text`）不需要
它重复，可以传 `word_text=no`：

```
带重复：6368 字节
不带  ：1535 字节      （省 76%）
```

**切分不受影响**：整段文本仍然在顶层的 `text` 里，第一个词仍然带着它 ——
**切的时候要从那里读规则**（这个语言有没有空格、「1500」是一个数还是四个数字）。

**⚠️ 顶层的 `text` 只有在给了 `boundary` 的时候才有。**
**没有 `boundary` 时，顶层没有 `text` 这个字段（不是空的，是没有）——
**因为那时候没有切，任何一个词都没被切过，调用方要的「整段文字」
**只能从词里自己拼。**

```
boundary=1250  ->  {"text": "切掉之后剩下的整段", "words": [...], "duration_ms": ...}
没有 boundary   ->  {"words": [...], "duration_ms": ...}
```

**（`word_text` 的意思跟这个是两件事：`word_text` 说的是「每个词要不要重复整段文字」，
**而顶层 `text` 说的是「有没有被切过」。**）

**⚠️ 两个端点在这一条上不一样：**
`
/audio/transcriptions/segments    ->  顶层 text 只在有 boundary 时才有
/audio/transcribe-and-translate   ->  顶层 text 一直都在（有没 boundary 都在）
`

**（插件用的是后者，所以它读 text 一直读得到。**
**而用前者的人要知道：不给 boundary，就没有 text。）**

**响应**（`start`/`end` 单位是**毫秒**，起点是音频开头）：

```json
{
  "segments": [
    {"start": 150,  "end": 750,  "text": "大家好，",                        "speaker": null},
    {"start": 1110, "end": 5610, "text": "今天我们来说说光纤组网和宽带的区别。", "speaker": null}
  ]
}
```

`speaker` 是匿名编号，只在单条录音内有效。**当前未启用说话人分离，恒为 `null`。**

## 1.3 `POST /audio/transcribe-and-translate` — 识别 + 翻译一次完成

慢网络下分两次请求要付两次握手开销。这个端点一次做完。

**请求**：`multipart/form-data`

| 字段 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `file` | 文件 | **是** | — | |
| `tail` | 文件 | 否 | — | |
| `model` | string | 否 | `whisper-v3-turbo` | |
| `response_format` | string | 否 | `json` | |
| `language` | string | 否 | 空 | 源语言 |
| `target_language` | string | 否 | 空 | 目标语言，如 `English` |
| `system_prompt` | string | 否 | 空 | 翻译指令 |
| `context` | string | 否 | 空 | 上下文，供消歧 |
| `granularity` | string | 否 | `sentence` | `word` 时额外返回 `words` |
| `boundary` | string | 否 | 空 | 翻译前在第 N 毫秒处截断 |
| `word_text` | string | 否 | `yes` | `no` 时每个词不再重复整段文本 |

**响应**：

```json
{
  "text": "大家好，今天我们来说说光纤组网和宽带的区别。",
  "translation": "Hello everyone, today we're going to talk about the differences between fiber-optic networking and broadband."
}
```

### 翻译这一步要花多少

**翻译一行字幕不需要推理，但模型会自己推理一遍，而那些 token 按答案的价算。**
**实测（本网关自己的提示词）：**
```
不加 reasoning_effort：completion 346，推理 317
加了 reasoning_effort=low：completion 162，推理 132
```
**省一半多，而译文没有变**（数字照抄、简体、编号行都在）。

**由 `TRANSLATE_REASONING_EFFORT` 控制，默认 `low`。**
**只能用 `low`：`none`、`disable`、`off` 这个模型听不懂，会返回空。**
**调用方自己在请求里指定了的时候，用调用方的 —— 网关是默认，不是强制。**

## 1.4 `POST /audio/speech` — 配音合成

**请求**：`application/json`

| 字段 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `input` | string | **是** | — | 要念的文本。也接受 `text` |
| `voice_id` | string | 否 | `default` | 音色。也接受 `voice` |
| `response_format` | string | 否 | `mp3` | `mp3`/`wav`/`opus`/`flac`/`pcm` |
| `speed` | number | 否 | `1.0` | 0.5–2.0。也接受 `rate` |
| `pitch` | number | 否 | `0` | ±12 半音 |
| `stream` | bool | 否 | `false` | `true` 时边合成边发 |
| `emotion_id` | string | 否 | 空 | 情感参考音频的 id。也接受 `emotion` |
| `emotion_alpha` | number | 否 | `1.0` | 情感强度 |
| `bitrate` | number | 否 | 空 | 也接受 `audio_bitrate` |

**响应**：音频二进制流（不是 JSON）。

```bash
curl -X POST http://127.0.0.1:8000/audio/speech \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"input":"你好","voice_id":"zh_female_1","response_format":"mp3"}' \
  --output out.mp3
```

> `mp3` + `speed=1.0` + `pitch=0` 走缓存，重复请求几乎瞬时返回。

## 1.5 `POST /chat/completions` — 翻译代理

OpenAI 形状，透传给 MiniMax。

**请求**：`application/json`

```json
{
  "model": "MiniMax-M3.1-Flash",
  "messages": [{"role": "user", "content": "今天天气怎么样"}]
}
```

**响应**：OpenAI 形状原样返回。

```json
{"choices": [{"message": {"role": "assistant", "content": "..."}}]}
```

## 1.6 `GET /v1/voices` — 音色列表

也可用 `/voices`（插件用的是这个）。

**响应**：

```json
{"voices": [{"id": "zh_female_1", "name": "中文女声"},
            {"id": "en_male_1",   "name": "英文男声"}]}
```

## 1.7 `GET /health` — 状态

```json
{
  "ok": true,
  "commit": "0038ed2",
  "started_at": 1797269820.01753,
  "started_at_readable": "2025-12-15 05:37:00 CST",
  "reachable_at": ["http://192.168.31.188:8000/v1"],
  "same_network": true,
  "preferred_base": "http://192.168.31.188:8000/v1",
  "can": {
    "boundary": true, "duration_ms": true, "words_by_reference": true,
    "numbers_copied": true, "simplified_characters": true
  },
  "whisper": {"model": "...", "device": "cuda:0", "compute_type": "float16"},
  "asr": {
    "engine": "funasr",
    "funasr": {"model": "iic/SenseVoiceSmall", "vad_model": "fsmn-vad",
               "punc_model": "ct-punc", "device": "cuda:0"}
  },
  "indextts": {"enabled": true, "version": "2.5"},
  "concurrency": {"translation": 8},
  "warmup": {"ready": true},
  "translate": {"status": "ok", "provider_status": 200},
  "voices": ["zh_female_1", "..."],
  "cache_mb": 101.7,
  "cache_hits": 120,
  "cache_misses": 45,
  "cache_not_applicable": 8,
  "usage": {"plan_exhausted": false, "billed_tokens_estimate": 1432494}
}
```

### 缓存和倍速

**缓存的键是「音色 + 文字」。倍速和音高不在键里 —— 它们是被下面那个判断挡在缓存外面的：**
```
只有 speed 正好是 1.0、并且 pitch 是 0 的时候，才去查缓存、也才写缓存。
```

**—— 所以带倍速的请求永远不进缓存。**

**扩展那边：**
```
自动倍速 -> 不带 speed（倍速是播放时决定的）-> 缓存能命中
手动倍速 -> 带 speed -> 缓存永远不命中，每句都重新合成
```

**手动倍速这样是对的，不要改：**
```
选项页写的是「手动（固定速度，绝不超过）」。
把倍速烘进合成里，那一句听起来才是那个速度。
如果改成「读缓存之后在播放时套上倍速」，
那手动模式就变成了自动模式 —— 用户听到的速度会变，而他明确选的是「绝不超过」。
```

### 缓存对第一次观看没有用，对同一个视频再看一遍也没有用

**这不是缓存没做好，是前面的东西每次都不一样：**
```
识别 -> 边界位置 -> 发给翻译的原文 -> 译文 -> 缓存的键
```
**识别出来的文字每次略有不同（FunASR 有随机性），所以边界落在不同的地方，
所以发给翻译的原文不同，所以译文不同，所以缓存的键每次都是新的。**

**实测：同一个视频跑两次，句子数不同（13 句 vs 10 句），时间区间不同（13.201 vs 13.674），译文不同。**

**所以缓存救的是：**
```
① 同一段文字在同一次运行里被说了两次（相邻块的重叠 —— 但那个在翻译之前就被切掉了，所以没有）
② 手工拿同一句话去问两次
```

**它救不了「同一个视频再看一遍」—— 因为那一次的每个字都跟这一次的不一样。**

### 缓存有没有在用

| 字段 | 意思 |
|---|---|
| `cache_mb` | 缓存里存了多少东西 |
| `cache_hits` | 有多少次是从缓存里拿的 |
| `cache_misses` | 有多少次是重新做的，而且本来是可以从缓存里拿的 |
| `cache_not_applicable` | 有多少次是重新做的，而那本来就不在缓存的范围内 |

**`cache_mb` 只说存了多少，不说有没有被找到。**
**一个从来不会被找到的缓存占着地方却什么都不省 —— 那从大小看不出来。**

**`cache_misses` 和 `cache_not_applicable` 分开，是因为它们不是一回事：**
```
cache_misses          找过，没找到 -> 要查
cache_not_applicable  根本没找    -> 规则照着做，不是问题
```
**（带倍速或带音高的渲染本来就不进缓存 —— 那是规则在照着做，
**不是缓存不好使。所以把它们算成 miss，是把一件正常的事说成了毛病。）**

### started_at

**服务是什么时候起来的。**
**started_at 是「从 1970 年算起的秒数」（给代码算速率用的），
started_at_readable 是同一个时间的「人能读的写法」。**

**（一个数没有单位，就等于没有数 —— 那一串秒数谁都要自己换算，
**而换算错了也不知道。）**

### 该用哪个地址

| 字段 | 意思 |
|---|---|
| `reachable_at` | 这台机器在局域网上能被用到的地址清单 |
| `same_network` | 问它的那台机器是不是跟它在同一个网段 |
| `preferred_base` | 它认为该用的地址；不在同一网段时是空字符串 |

**穿隧道过来的请求，来源地址是隧道那台机器的地址 —— 所以网关能判断出
「问我的这台就在我旁边」。** 一条走隧道的请求比一条直连的慢好几秒，
而每一块配音都要走一遍。调用方拿到 `preferred_base` 就可以改走直连。

**不在同一个网段时 `preferred_base` 是空的 —— 因为给了也连不上，
给一个用不了的地址比不给更坏。**

**而且它给的那个地址，一定是问它的那台机器用得上的那个：**

```
这台机器有不止一个地址。有些地址只在一个虚拟网络里面好用
（这台机器上有一个 Tailscale 网卡，它的地址只对同一个虚拟网络里的机器有用）。

问它的机器如果就在那个虚拟网络里，给的是那个地址；
如果它在这台机器的局域网上，给的是局域网上的那个地址。
```

**（2025-12-15 修过一个这里的 bug：给的地址是「列表里的第一个」，
而列表是一个集合，所以第一个不是任何东西决定的 —— 那天恰好是那个只有
虚拟网络里能用的地址。**测试在本机跑是通的，因为本机就在那个虚拟网络里。）

### ⚠️ 隔着隧道问的时候，`same_network` 说的不是「问的那台」

**这是 2025-12-16 弄明白的：**
```
网关只能看到请求的来源地址。
一条走隧道的请求，来源地址是隧道那台机器的（192.168.31.20），
所以网关以为「问我的这台在我旁边」——
而它其实在 192.168.8.x，离得很远。
```

**所以：**

| 字段 | 它能保证的 | 它不能保证的 |
|---|---|---|
| `same_network` | **问它的那个连接**是不是在本机这个网段上 | 问它的**那个人**是不是在这个网段上 |
| `preferred_base` | 那个连接能用 | 那个人能用 |

**—— 而这就是为什么「问网关有哪些地址」和「在我这儿哪些能用」是两个问题，
而清单**只回答第一个**。**

**调用方该怎么用这个清单：**
```
**问每一个，自己试。** 连不上的说出来。
（连不上的那个在清单里，看着像能用，而不说是骗人。）
```

**（2025-12-16 另一头就是这么改的：逐个问 /health，
把能回答的那个填进去，把连不上的那条列出来。**）**

**调用方该怎么做：**
```
if (health.same_network && health.preferred_base) {
    用 health.preferred_base     // 同网段，直接连，快好几秒
} else {
    用你现在的地址                // 跨网段，只有隧道那条路
}
```

**（`reachable_at` 是清单，不是建议 —— 它不知道哪个对问它的那台机器好用。**
**`preferred_base` 才是那个建议。）

### `usage.plan_exhausted`

**供应商的额度用完时为 `true`。** 供应商的套餐上限是多少，网关不知道
（它没有查询这个的接口），所以这里报的是供应商自己说的话，而不是一个
网关算出来的数。额度用完时翻译这一步会返回 **402**，而不是 429 ——
429 的意思是「等一等可能会好」，而额度用完等多久都没用。

### `can`

**这一份代码能做什么。** `commit` 说「是哪一版」，`can` 说「这一版能做什么」，
而实测的那一栏说「它实际上做不做得到」。三样都要看：一份自称支持
其实不支持的服务器，比一个什么都不说的更糟。

## 1.8 `GET /v1/translate-check` — 翻译链路自检

探测翻译供应商是否可用。

**响应**（成功）：

```json
{"base_url": "https://api.minimaxi.com/v1", "model": "MiniMax-M3.1-Flash",
 "proxy": null, "verify_tls": true, "fallbacks": [],
 "provider_status": 200, "ok": true}
```

**响应**（供应商过载时）：

```json
{"provider_status": 529, "ok": false,
 "error": "...当前服务集群负载较高，请稍后重试... (2064)"}
```

> MiniMax 偶尔返回 529 过载。这是**云端**的问题，重试即可，不影响本地识别和配音。

## 1.9 `GET /v1/provider-models` — 供应商模型清单

```json
{
  "ok": true,
  "base_url": "https://api.minimaxi.com/v1",
  "listed":  ["MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-M3", ...],
  "alive":   ["MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-M3"],
  "retired": ["MiniMax-M2.7", "MiniMax-M2.5", "MiniMax-M2.1", "MiniMax-M2"],
  "other":   {}
}
```

`alive` 才是能用的；`listed` 里的 `retired` 是已下线但仍兼容入口的。

---

# 二、asr :8010（机器人）

## 2.1 `POST /v1/audio/transcriptions`

**请求**：`multipart/form-data`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `file` | 文件 | **是** | |
| `model` | string | 否 | 忽略，固定 `sensevoice` |
| `response_format` | string | 否 | |
| `language` | string | 否 | 留空自动检测 |

**响应**：

```json
{"text": "大家好，今天我们来说说光纤组网和宽带的区别。"}
```

## 2.2 `POST /v1/audio/transcriptions/segments`

**响应**：

```json
{
  "segments": [
    {"start": 150,  "end": 750,  "text": "大家好，",                        "speaker": null},
    {"start": 1110, "end": 5610, "text": "今天我们来说说光纤组网和宽带的区别。", "speaker": null}
  ]
}
```

## 2.3 `POST /v1/dialogue` — 识别 + LLM 回复

**请求**：`multipart/form-data`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `file` | 文件 | **是** | |
| `language` | string | 否 | |
| `history` | string(JSON) | 否 | 之前的对话轮次 |
| `system` | string | 否 | 覆盖人格设定，仅本次生效 |

`history` 格式：

```json
[{"role": "user", "content": "你好"},
 {"role": "assistant", "content": "你好，有什么可以帮你？"}]
```

**响应**：

```json
{
  "text": "大家好，今天我们来说说光纤组网和宽带的区别。",
  "segments": [{"start": 150, "end": 750, "text": "大家好，", "speaker": null}],
  "reply": "光纤组网是传输方式，宽带是上网服务，二者不完全等同。",
  "elapsed_ms": 8729
}
```

`reply` 在没配 `DIALOGUE_URL` 时是 `null`。

**调用示例**：

```bash
curl -X POST http://127.0.0.1:8010/v1/dialogue \
  -H "Authorization: Bearer $TOKEN" \
  -F file=@speech.wav \
  -F 'history=[{"role":"user","content":"你好"}]'
```

## 2.4 `GET /v1/models`

```json
{"object": "list", "data": [{"id": "sensevoice", "object": "model", "owned_by": "funasr"}]}
```

## 2.5 `GET /health`

```json
{
  "ok": true, "service": "funasr",
  "model": "iic/SenseVoiceSmall", "vad_model": "fsmn-vad",
  "punc_model": null, "spk_model": null,
  "device": "cpu", "language": "auto", "require_auth": true,
  "dialogue_url": "https://api.minimaxi.com/v1/chat/completions",
  "dialogue_model": "MiniMax-M3.1-Flash", "dialogue_system": true
}
```

---

# 三、GPT-SoVITS :9880（另一套声音克隆）

独立项目，独立进程，和上面两个服务不共享状态。

**启动**：`D:\project\FORai\voice-clone\start_api.ps1`

## `POST /tts`

**请求**：`application/json`

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `text` | string | — | 要念的文本 |
| `text_lang` | string | — | `zh`/`en`/`auto` |
| `ref_audio_path` | string | — | 参考音频路径（决定音色） |
| `prompt_text` | string | `""` | 参考音频里实际说的话，**必须一字不差** |
| `prompt_lang` | string | — | 参考音频的语言 |
| `aux_ref_audio_paths` | list | — | 辅助参考 |
| `top_k` / `top_p` / `temperature` | number | 15 / 1 / 1 | 采样参数 |
| `text_split_method` | string | `cut5` | 切句方式 |
| `batch_size` / `batch_threshold` | number | 1 / 0.75 | 批处理 |
| `split_bucket` | bool | `True` | |
| `speed_factor` | number | 1.0 | 语速 |

**响应**：音频流。

也有 `GET /tts`（参数走 query string）。

## 其他管理端点

| 端点 | 用途 |
|---|---|
| `GET /control?command=...` | 启停推理 |
| `GET /set_refer_audio?refer_audio_path=...` | 换参考音频 |
| `GET /set_gpt_weights?weights_path=...` | 换 GPT 权重 |
| `GET /set_sovits_weights?weights_path=...` | 换 SoVITS 权重 |

> `prompt_text` 填错会导致**音色漂移**，这是 GPT-SoVITS 的固有问题。

---

# 四、客户端代码示例

## Python（识别 + 配音）

```python
import os, requests

BASE  = "http://192.168.31.188:8000"
TOKEN = os.environ["GATEWAY_TOKEN"]
H    = {"Authorization": f"Bearer {TOKEN}"}

# 识别
with open("a.wav", "rb") as f:
    r = requests.post(
        f"{BASE}/audio/transcriptions",
        headers=H,
        files={"file": ("a.wav", f, "audio/wav")},
        timeout=120,
    )
print(r.json()["text"])

# 配音
r = requests.post(
    f"{BASE}/audio/speech",
    headers={**H, "Content-Type": "application/json"},
    json={"input": "你好", "voice_id": "zh_female_1", "response_format": "mp3"},
    timeout=120,
)
open("out.mp3", "wb").write(r.content)
```

## Python（机器人对话）

```python
import os, requests

BASE  = "http://192.168.31.188:8010"
TOKEN = os.environ["GATEWAY_TOKEN"]

with open("speech.wav", "rb") as f:
    r = requests.post(
        f"{BASE}/v1/dialogue",
        headers={"Authorization": f"Bearer {TOKEN}"},
        files={"file": ("speech.wav", f, "audio/wav")},
        data={"history": '[{"role":"user","content":"你好"}]'},
        timeout=120,
    )
print(r.json()["reply"])
```

## JavaScript（插件同款）

```js
const BASE  = "http://192.168.31.188:8000";
const TOKEN = "<GATEWAY_TOKEN>";

// 识别
const fd = new FormData();
fd.append("file", blob, "chunk.wav");
const stt = await fetch(`${BASE}/audio/transcriptions`, {
  method: "POST",
  headers: { Authorization: `Bearer ${TOKEN}` },
  body: fd,
});
const { text } = await stt.json();

// 配音
const audio = await fetch(`${BASE}/audio/speech`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${TOKEN}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ input: "你好", voice_id: "zh_female_1" }),
});
const blob = await audio.blob();
```

---

# 五、现成的脚本

| 脚本 | 用途 |
|---|---|
| `scripts/tts_client.py` | 命令行调用配音 |
| `scripts/audio_check.py` | 音频质检 |
| `scripts/verify-translate.py` | 翻译链路验证 |
| `scripts/mock_gateway.py` | 假网关，调试插件用 |
| `scripts/probe_gateway_features.py` | 探测网关支持哪些端点 |

`scripts/tts_client.py` 的用法（实测 `--help`）：

```bash
# 合成并保存
python scripts/tts_client.py "hello" --voice zh_female_1 --out hello.mp3 --base http://192.168.31.188:8000

# 从文件读文本
python scripts/tts_client.py --file script.txt --voice zh_female_1 --out out.mp3

# 只列音色
python scripts/tts_client.py --list-voices --base http://192.168.31.188:8000
```

也支持 `GW_BASE` 环境变量指定地址。

---

# 六、插件实际怎么调

Mac 上的 Chrome 插件（`release/lumeo-v2.0.9-chrome.zip`）：

| 插件动作 | 调用的端点 |
|---|---|
| 识别字幕 | `POST ${BASE}/audio/transcriptions` |
| 翻译 | `POST ${BASE}/chat/completions` |
| 合成配音 | `POST ${BASE}/audio/speech` |
| 拉音色列表 | `GET ${BASE}/voices` |

> 插件的 `BASE` **不带 `/v1`**。`/audio/transcriptions` 这组是不带前缀的，
> `/v1/audio/transcriptions` 是同一函数的别名，两种都能用。

插件设置里要填：

| 字段 | 值 |
|---|---|
| Self-hosted Gateway URL | `http://<这台机器的IP>:8000` |
| Token | `.env` 里的 `GATEWAY_TOKEN` |

---

# 七、错误码

| 状态码 | 含义 | 怎么办 |
|---|---|---|
| 401 | token 缺失或不对 | 检查 `Authorization: Bearer` 头 |
| 403 | 来源 IP 不在白名单 | 改 `.env` 的 `ALLOWED_IPS` |
| 400 | 参数不对（空音频、缺 `input`） | 看返回体的 `detail` |
| 404 | 路径写错 | 注意 `/v1` 前缀可选 |
| 429 | 超过每分钟限额 | `RATE_LIMIT_RPM` 调大 |
| 502 | 翻译供应商挂了 | 看 `error` 字段；MiniMax 529 过载就重试 |
| 503 | IndexTTS 被禁用 | `INDEXTTS_ENABLED=1` |
| 504 | 合成超时 | `TTS_MAX_WAIT_SECONDS` 调大 |

错误响应体统一是 `{"detail": "..."}`。

---

# 八、实测延迟

RTX 5070 Ti + Ryzen 7 9700X，Windows 11 原生部署。

| 调用 | 耗时 |
|---|---|
| `POST /audio/transcriptions`（5.5s 音频） | 0.13–0.25s |
| `POST /audio/transcriptions/segments` | 0.14s |
| `POST /audio/speech`（mp3, 缓存命中） | ~0.05s |
| `POST /audio/speech`（mp3, 合成） | 1.7–2.3s |
| `POST /chat/completions` | 1.0–2.3s |
| `POST /v1/dialogue`（识别 + MiniMax） | 2.5–8.7s |

识别在 GPU 上是 0.13s，在 CPU（asr 服务）上是 0.29–0.44s。

---

# 九、最小可用对接示例

```bash
export TOKEN=$(grep GATEWAY_TOKEN /path/to/.env | cut -d= -f2)
export GW=http://192.168.31.188:8000

# 1) 健康检查
curl -s $GW/health | jq .ok

# 2) 识别
curl -s -X POST $GW/audio/transcriptions \
  -H "Authorization: Bearer $TOKEN" -F file=@a.wav | jq .text

# 3) 翻译
curl -s -X POST $GW/chat/completions \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"model":"MiniMax-M3.1-Flash","messages":[{"role":"user","content":"你好"}]}' \
  | jq -r '.choices[0].message.content'

# 4) 配音
curl -s -X POST $GW/audio/speech \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"input":"你好","voice_id":"zh_female_1"}' -o out.mp3

# 5) 机器人对话
curl -s -X POST http://192.168.31.188:8010/v1/dialogue \
  -H "Authorization: Bearer $TOKEN" -F file=@a.wav | jq -r .reply
```
