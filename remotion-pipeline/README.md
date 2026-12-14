# Remotion 视频配音流水线

用**你自己的声音**驱动 Remotion 生成的视频。全本地运行，不调用云端 TTS。

这个目录是这套脚本的**规范副本**。工作目录里放它们，加上 git 装不下的大件：

| 大件 | 说明 |
|---|---|
| GPT-SoVITS 检出 + 权重 | 6.9GB，**只有用备选后端时才需要** |
| Python 环境 | 8.8GB，含 torch |
| remotion node_modules | 748MB |

---

## 快速开始

```powershell
# 1. 把脚本装到工作目录
cd D:\project\FORai\video-dubbing-gateway
powershell -ExecutionPolicy Bypass -File remotion-pipeline\install.ps1

# 2. 装 remotion 依赖
cd D:\project\FORai\voice-clone\remotion-video
npm install

# 3. 起配音网关（IndexTTS-2.5 在里面）
cd D:\project\FORai\video-dubbing-gateway
.\scripts\run-native.ps1 -Background

# 4. 录 5–15 秒自己的声音
cd D:\project\FORai\voice-clone
.\use_my_voice.ps1 -File "C:\path\to\my_voice.wav" `
                  -PromptText "你在这段录音里实际说的话，要一字不差"

# 5. 生成 + 渲染
.\generate.ps1
.\render.ps1
```

---

## 两个后端

| 后端 | 引擎 | 相似度 | 额外显存 |
|---|---|---|---|
| **gateway**（默认） | IndexTTS-2.5 | **0.86–0.89** | 0（网关已在跑） |
| gptsovits | GPT-SoVITS v2 | 0.76–0.81 | +4.5GB |

同一个参考音频、同一句话的实测值（ERes2NetV2 余弦相似度）。

```powershell
.\generate.ps1                    # 默认 gateway
.\generate.ps1 -Backend gptsovits # 切回 GPT-SoVITS
```

**为什么默认走网关**：IndexTTS-2.5 音色更像，而且不额外占 4.5GB 显存，
也不用多维护一个服务和一套依赖。

---

## 脚本说明

| 文件 | 作用 |
|---|---|
| `install.ps1` | 把这套脚本装到工作目录 |
| `use_my_voice.ps1` | 登记参考音频（克隆用） |
| `synthesize.py` | 合成各分镜 + 写 `audioConfig.ts` |
| `generate.ps1` | 调 `synthesize.py` 的包装 |
| `render.ps1` | Remotion 渲染 |
| `verify_speaker.py` | 说话人相似度检测（客观评分） |

### `synthesize.py` 的后端参数

```bash
# 走网关（默认）
python synthesize.py scenes.json --ref ref.wav --out public/audio

# 走 GPT-SoVITS
python synthesize.py scenes.json --ref ref.wav --backend gptsovits

# 换网关地址 / token
python synthesize.py scenes.json --ref ref.wav --gateway http://192.168.31.188:8000
```

token 从环境变量 `GATEWAY_TOKEN` 读，`generate.ps1` 会自动从网关的
`.env` 里取。

---

## 分镜脚本格式

```json
[
  {
    "id": "01-intro",
    "title": "开场",
    "text": "要合成的台词",
    "prompt_text": "参考音频里你实际说的一句话"
  }
]
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 否 | 缺省 `scene-01`、`scene-02`… |
| `title` | 否 | |
| `text` | **是** | 要念的台词 |
| `prompt_text` | 否 | 参考音频里实际说的话，**GPT-SoVITS 后端才用** |

> `prompt_text` 必须与参考音频内容**一字不差** —— 模型靠它对齐音素，
> 填错会导致音色漂移。走网关后端时这个字段被忽略。

---

## 场景时长怎么来的

`audioConfig.ts` 是自动生成的，**场景帧数 = 生成的音频时长**，
末尾留 60 帧（2 秒）缓冲，避免首尾被切掉。

```
01-intro: 5.63s -> 179 frames
02-point: 6.19s -> 196 frames
03-outro: 5.27s -> 169 frames
```

改了台词就重新跑 `generate.ps1`，时长会跟着变。

---

## 排查

### 相似度掉了

```powershell
.\use_my_voice.ps1 -File ... -PromptText "..."
```

先检查参考音频：5–15 秒、干净、无背景音、无混响、连续自然语句。
`verify_speaker.py` 能给出客观分数：

```powershell
python verify_speaker.py ref_sample.wav out/01-intro.wav
```

判读标准（脚本自带）：

| 分数 | 结论 |
|---|---|
| > 0.75 | STRONG match |
| > 0.5 | same speaker |
| > 0.3 | weak match |
| 更低 | different speaker |

### 渲染出来没声音

```powershell
# 音频生成了吗
Get-ChildItem remotion-video\public\audio

# audioConfig.ts 是新的吗
Get-Content remotion-video\src\audioConfig.ts | Select-Object -First 10
```

### npm install 失败

`node_modules` 有 748MB，是 `npm install` 装的，不在 git 里。

---

## 许可

- GPT-SoVITS 上游仓库：MIT
- IndexTTS：NOASSERTION，自用无碍，商用请自行核对条款
