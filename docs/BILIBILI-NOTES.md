# 在 B站 上跑这个扩展:踩过的坑

这份记录写的是**只有在真实浏览器里才会暴露**的问题。

模块级的测试全绿,扩展在真实 B站页面上却一点动静都没有 —— 这种时候,先怀疑下面这几条。

---

## 一、内容脚本的世界和页面的世界不是一回事

Chrome 扩展的内容脚本跑在**扩展自己的隔离世界**里。页面世界的东西,隔离世界看不见。

具体到 B站:

```js
// 页面世界
window.__INITIAL_STATE__   // { aid: 117660964619528, cid: 43836311409, ... }

// 隔离世界(内容脚本里)
window.__INITIAL_STATE__   // undefined
```

而且**两个方向都不通**:

- 内容脚本往 document 里插 `<script>`,那个脚本跑在**页面世界**,所以它看不见隔离世界的变量
- 页面世界也看不见隔离世界的变量

所以隔离世界要拿到页面的数据,只能靠**一段跑在页面世界里的代码**把数据递出来。

本项目的做法是新增 `extension/services/bilibili-state.js`,注册成 `world: "MAIN"`:

```json
{
  "matches": ["https://*.bilibili.com/*"],
  "js": ["services/bilibili-state.js"],
  "run_at": "document_start",
  "world": "MAIN"
}
```

它在页面世界读到 aid/cid,写到两处:

- `window.__lumeoBilibiliIds`(页面世界的全局)
- 一个 `id="lumeo-bilibili-ids"` 的 DOM 元素(**隔离世界读得到**)

内容脚本读 DOM 那个。

后台还要补注入已经打开的标签页(`ensureBilibiliState`),跟 `ensureSniffer` 一个套路。

### 顺带一句:B站是单页应用

标签页不刷新,播放器下面的视频就换了,页面的 state 也换了。所以那个 helper **不能读到一次就停** —— 它得一直读,变了就重新发布。停了的话,切到下一个视频之后扩展还以为在处理上一个。

### 页面里还有别的视频

`__INITIAL_STATE__` 那个 script 标签里还有推荐视频、评论区的视频。**"第一个 aid"和"第一个 cid"可能不是同一个视频的。** 要按对读:

```js
/"aid"\s*:\s*(\d+)\s*,\s*"bvid"\s*:\s*"[^"]*"\s*,\s*"cid"\s*:\s*(\d+)/
```

---

## 二、页面上的播放器 API 不可靠

`https://api.bilibili.com/x/player/v2?aid=..&cid=..` 这个接口,**同一个请求连续发多次,答案可能不一样**。

实测:连发 12 次,只有大约四分之一返回的是这个视频自己的字幕轨,其余返回**别的视频的**字幕轨。

判断"这个轨是不是本视频的"有个可靠的办法 —— 字幕文件地址里的路径形如:

```
/bfs/ai_subtitle/prod/<aid><cid><hash>
```

aid 和 cid 是**连在一起**的。所以:

```js
const marker = `${aid}${cid}`;
url.includes(`/prod/${marker}`)
```

注意 `marker` **前面没有斜杠** —— 那段是路径的一段,不是独立的一段。

### 两个请求头的坑

1. **`Referer` 是禁止的头名**,不能放进 `headers`。要用 fetch 的选项:

```js
fetch(url, { referrer: location.href })
```

2. 字幕文件在 `aisubtitle.hdslb.com`,它回的是 `Access-Control-Allow-Origin: *`。
   **通配符 + 凭据 = CORS 违规**,所以请求不能带凭据:

```js
fetch(url, { credentials: "omit" })
```

### 什么时候可以断定"这视频没有字幕轨"

两种答案都**不能**断定:

- 空列表
- 别的视频的轨

**连续两次空列表**才能断定 —— 承载字幕轨的后端会返回那条轨,不承载的返回空列表。
中间夹一条别的视频的轨要**重新计数**,因为那是"后端确实知道有轨"的证据。

---

## 三、网关没有跨域响应头,扩展读不到

网关是给"不是网页的程序"调的,所以**一个跨域响应头都不发**。

内容脚本在 B站页面上,浏览器规定它不能读另一个源(没有跨域头的源)的响应。实际表现:

- 请求**发出去了**,服务端**收到了**,也**返回了 200**
- **但扩展永远收不到响应** —— promise 既不 resolve 也不 reject

不是超时,不是报错,就是**挂着**。这一点很难查,因为服务端日志里一切正常。

**两个修法,两边都做:**

1. **扩展**:网关请求走 **background**。background 持有 host permissions,不受页面的跨域限制。
   本项目新增 `extension/services/gateway-client.js` + 后台的 `gatewayFetch` 消息处理。
2. **网关**:加 CORS 中间件,这样直连也能通。

```python
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],       # 可用 CORS_ORIGINS 环境变量收紧
    allow_credentials=False,    # 用的是 bearer token,不是 cookie
    allow_methods=["*"],
    allow_headers=["*"],
    allow_private_network=True,
)
```

> `allow_private_network=True` 是给"页面在公网、网关在局域网"这种情况用的。
> 浏览器会先发一个预检,没有这个头就不过。

### 一个坑:同一个对象里两个同名属性

```js
return {
  fetch: gatewayBase ? gatewayClient.fetch : fetch,   // 新加的
  ...
  fetch,                                               // 原本就有的,把上面覆盖了!
};
```

JS 里同名属性**后者胜出**,而且静态检查一般不报。改的时候要 grep 一下这个对象里有没有重复的键。

---

### 一个例子:为什么必须走 background

在真实部署上测的时候,同一个网关,两种调用方式,结果完全不同:

| 调用方 | 320KB 上传 | 1.9MB 上传 |
|---|---|---|
| **background**(扩展走这条) | 200,转写 147 字符 | **200,转写 802 字符** |
| 页面里的 `fetch` | 被跨域拦 | 被跨域拦 |

页面里的 `fetch` 被拦的原因有两层:

1. **跨域** —— 网关要带 `Access-Control-Allow-Origin`,而且带 `Authorization` 头会触发预检
2. **HTTP/2 协议错误** —— 通过隧道上传大 body 时,HTTP/2 的流会被重置:
   ```
   net::ERR_HTTP2_PROTOCOL_ERROR
   net::ERR_CONNECTION_CLOSED
   ```

curl 用 `--http1.1` 时 8/8 成功,用 HTTP/2 时会断 —— 但**浏览器不能用 HTTP/1.1 强制降级**。

**background 不受这些限制**:它持有 host 权限,不受页面的跨域规则约束,也不走页面的 HTTP/2 栈。

所以「网关请求走 background」这个决定不是可有可无的 —— **没有它,扩展在 B站 上根本用不了**。

### 还有一个更常见的原因:隧道的超时

上面那条是页面的 HTTP/2 栈。**但同一个上传从命令行走公网地址,还有另一个失败模式**,
而且它更常见 —— **Cloudflare 的等待上限**。

实测 1.9MB 的文件走隧道:

```
第一次(冷启动,识别模型还没加载)  ->  524, 127 秒
之后每次(模型已经热了)          ->  200,  6 秒
```

`524` 是 Cloudflare 的「源站没有在时限内响应」。**冷启动那一次要先把 whisper 模型
加载进显存**,再加上传 1.9MB 和识别,总时间超过了隧道等的时限。

**局域网同一个文件 5/5 全过**(6–17 秒)—— 因为中间没有隧道。

**所以:**

- **第一次用会失败,重试就好。** 用户看到 524 不要以为坏了,再点一次。
- **调试时从公网传大文件,加 `--http1.1` 或者干脆用局域网地址**,别把超时误读成
  上传坏了。
- **扩展不受影响**,因为它走 background,而且标准配音本来就是 5 秒一块 —— 块小,
  传得快。

### 想区分「超时」和「上传失败」

看状态码:

| 现象 | 是什么 |
|---|---|
| `524` | 隧道等了太久(冷启动、或者文件太大)—— **重试即可** |
| `ERR_HTTP2_PROTOCOL_ERROR` | 页面的 HTTP/2 栈被重置 —— 走 background 就没事 |
| `413` | 真的太大了 |
| `401` | token 不对 |

## 四、暂停的画面会录到静音

标准配音的缓冲模式是"先让配音跑在前面,画面再放行"。原来的实现是:

```js
videoEl.pause();                      // 暂停画面
```

而录制循环里:

```js
if (isVideoPaused()) { setTimer(cycle, retryPausedMs); return; }   // 等画面播起来
```

**三步互相等:**

1. 扩展自己暂停了画面 → 录制循环干等
2. 录制不出块(静音,只有 110 字节,低于 2000 字节的阈值)→ 没有配音
3. 配音追不上画面 → 缓冲永远不放行

**改法:用"爬行"代替"暂停"。**

```js
videoEl.playbackRate = 0.03;      // 画面几乎不动
if (videoEl.paused) videoEl.play().catch(() => {});
```

0.03 倍速时音频还是真实的。实测 5 秒的块从 **110 字节变成 80 KB**。

录制循环的等待条件也要跟着改:只等**用户**的暂停,不等缓冲自己造成的暂停。

---

## 五、诊断信息会串到下一个视频

诊断对象是模块级的,上一个视频写的 reason 会留到下一个视频。

症状:**先测无字幕的视频,再测有字幕的视频 —— 结果有字幕的也弹了"没有字幕轨"。**

每次会话开始重置。

---

## 六、怎么测才算测到了

**两种测试都要跑:**

| 脚本 | 测什么 | 数量 |
|---|---|---|
| `scripts/bilibili_e2e_browser.mjs` | 模块在页面世界里跑 | 11 项 |
| `scripts/bilibili_extension_test.mjs` | **整个扩展**装进浏览器,真实 B站页面 | 8 项 |
| `scripts/bilibili_standard_dub_test.mjs` | 标准配音全链路 | 6 项 |
| `scripts/bilibili_capture_test.mjs` | 音频能不能抓出来 | 2 项 |

**模块级测试会漏掉上面第二、三、四、五这四条** —— 它们全都在隔离世界才成立。

而扩展级测试要能装上扩展,得用**有头浏览器**,因为 Chrome 无头模式不装扩展:

```js
chromium.launchPersistentContext(userDataDir, {
  headless: false,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
});
```

### 从扩展的内容脚本里读东西

内容脚本的全局在 `page.evaluate` 里是看不到的。要从 service worker 绕进去:

```js
await worker.evaluate(async () => {
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find((t) => t.url.includes("bilibili"));
  const r = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "ISOLATED",
    func: () => window.LumeoCaptions.readBilibiliIds(),
  });
  return r[0].result;
});
```

**注意 service worker 的 CSP 不允许 `new Function`**,`executeScript` 的 `func` 必须是普通函数。

---

## 七、测试用的替身

真网关在另一台机器上,所以有一条路要用替身走通。

`scripts/mock_gateway.py` 回答三个调用(转写、翻译、配音),配音给的是一段**提示音**而不是人声 —— 这样整条链路能验,又不依赖真的模型。

```bash
python scripts/mock_gateway.py --port 8898
```

**替身和真网关有个区别要知道**:替身在本机 `127.0.0.1`,真网关在公网。
内容脚本**直连本机**会被浏览器拦(私网地址访问要预检 + 特定响应头),
但**走 background 就没问题** —— background 不受这个限制。

**替身要起在 HTTP 上,不要用 HTTPS 的自签证书** —— Chrome 对扩展发出的请求不认
`--ignore-certificate-errors`,自签证书会让请求直接进不去。

---

## 八、B站测试用的视频

| BV 号 | 说明 |
|---|---|
| `BV1BJgC6yE3s` | 15:11 TEDx,**有** `ai-zh` 字幕(279 条) |
| `BV18iyjzZEV8` | 7:48 全英文 vlog,**没有**字幕 |

登录态从本机的 bili-cli 凭据里读:

```
~/.agent-reach/sessions/bili-cli/.bilibili-cli/credential.json
```

**只带 `SESSDATA`。** 把 `bili_jct` 一起带上会让播放器返回空的字幕列表 —— 这一点是实测出来的,
会话本身是好的。

不登录的话,播放器不列字幕轨,字幕相关的检查会跳过。

## 九、隧道会挡「像脚本的请求」

**用命令行工具测公网地址时,一定要带浏览器的 User-Agent。**

```
带浏览器 UA      -> 200
脚本默认的 UA    -> 403,body 是 "error code: 1010"
```

**这不是网关拒的。** 网关自己不看 User-Agent,是隧道前面那层挡的。

**怎么认出它**: **403,而且网关的日志里根本没有这条请求** ——
**网关没收到,当然没有日志。** 这时候不要怀疑网关。

**浏览器扩展不受影响**: 扩展走 background 发请求,带的是 Chrome 自己的 UA。

**我们的脚本已经带上了**:

```
scripts/bilibili_e2e.py
scripts/audio_check.py
```

**下次谁再测公网,不用重新发现了。**
