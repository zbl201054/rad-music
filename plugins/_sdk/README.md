# Rad Music 插件 SDK（Python）

`plugins/_sdk/radplugin.py` 是插件侧的唯一依赖（纯 Python 3 标准库，无第三方依赖）。
每个插件把同一份文件复制到自己的 `reliance/radplugin.py`，然后 `from reliance import radplugin` 即可。

> 设计目标：**注册 op 只写业务函数，调宿主只写一行**。协议细节（注册、心跳、token、信封、兼容旧宿主）全部由 SDK 处理。

---

## 一、写一个新插件（推荐）

目录：

```text
com.example.music/
├── plugindefine.json          # 清单（name / pakagename / op / platform / access …）
├── main.py
├── icon.png
├── settings/qps.json          # 可选：声明式设置项
└── reliance/
    ├── __init__.py
    └── radplugin.py           # 从 plugins/_sdk/radplugin.py 复制
```

`plugindefine.json`：

```json
{
  "name": "示例音乐",
  "pakagename": "com.example.music",
  "api_version": "1",
  "version": "1.0.0",
  "developer": "Example",
  "op": ["search", "get_url"],
  "platform": ["example"],
  "musicversion": { "quality_levels": [
    { "id": "standard", "label": "标准", "level": "low", "codec": "mp3", "bitrate": 128, "lossless": false }
  ] },
  "access": ["network"],
  "settings": ["qps"],
  "icon": "icon.png",
  "sidebar": false,
  "transport": "http",
  "endpoint": "http://127.0.0.1:8853",
  "command": ["python", "main.py", "--port", "8853"]
}
```

`main.py`（完整可跑）：

```python
from reliance import radplugin

sdk = radplugin.SDK("com.example.music", version="1.0.0")


@sdk.op("search")
def search(p):                      # 每个 op 函数只收一个 dict 参数
    keyword = p.get("keyword", "")
    return {"items": [{"id": "1", "title": keyword, "artists": ["示例歌手"]}], "has_more": False}


@sdk.op("get_url")
def get_url(p):
    if not p.get("id"):
        raise radplugin.PluginApiError(1007, "缺少 id")
    return {"url": "https://cdn.example.com/%s.mp3" % p["id"]}


if __name__ == "__main__":
    sdk.run()                       # 自动读 --port；也可写 sdk.run(port=8853)
```

`sdk.run()` 做了四件事，插件不用自己写 HTTP 服务：

| 端点 | 用途 |
| --- | --- |
| `GET /health` | 探活：`{"ok": true, "plugin_id", "version", "ops"}`（旧宿主与调试用） |
| `POST /request`、`POST /dispatch` | 旧协议：`{"op": "...", "params": {...}}` → `{"code","message","data"}` |
| `POST /shutdown` | 宿主退出时收掉插件进程 |
| pluginapi | 宿主通过 `RAD_PLUGINAPI_URL` / `RAD_PLUGINAPI_TOKEN` 拉起时自动注册、心跳、接收 DISPATCH |

### op 处理函数约定

- 签名固定 `fn(params: dict)`；`params` 一定是 dict（缺省为 `{}`）。
- **成功直接 `return data`**（dict / list / 字符串都行；返回 `None` 视为空数据），不用自己包 `code/message`。
- **失败 `raise radplugin.PluginApiError(code, message)`**（可带第 3 个参数 `data`）。
- 未捕获异常自动回 `1011`；未注册的 op 自动回 `1012`；`ping` 自动回 `{"ok": true}`。
- 也可以注册非装饰器写法：`sdk.add_op("search", search)`。
- 兼容旧式完整信封：处理函数返回 `{"code": 0, "message": "ok", "data": ...}` 时原样透传。

---

## 二、在插件里直接调用宿主

接入之后，插件代码任何位置都可以用模块级函数直接调宿主（不必把 bridge 传来传去）：

| 写法 | 对应服务 | 权限（`access`） | 说明 |
| --- | --- | --- | --- |
| `radplugin.call("GET", "music", {"action": "status"})` | `GET` | `library_read` / `userdata` | 任意服务的通用入口，直接返回 `data` |
| `radplugin.get("music", action="status")` | `GET music` | `library_read` | 播放状态、搜索、曲目信息 |
| `radplugin.get("lyrics", sha="...")` | `GET lyrics` | `library_read` | 歌词 |
| `radplugin.get("pics", sha="...")` | `GET pics` | `library_read` | 封面 |
| `radplugin.get("userdata", kind="favorites")` | `GET userdata` | `userdata` | 收藏 / 歌单 / 历史等 |
| `radplugin.notice("同步完成")` | `NOTICE` | `notify` | 宿主提示（支持 `level`、`title`、`timeout_ms`） |
| `radplugin.log("调试信息")` | `PUSH log` | — | 写宿主日志 |
| `radplugin.push("player.command", {"command": "pause"})` | `PUSH` | `player` | 控制播放 / 曲库变更等 |
| `radplugin.open("https://example.com")` | `OPEN` | `open_url` | 打开外链（`open_url` 的别名） |
| `radplugin.request_permission("notify", "提示同步结果")` | `ACCESS` | — | 返回 `{granted, mode, requires_consent, ...}` |
| `radplugin.has_permission("notify")` | 本地判断 | — | 是否已授权（`always` / `session`） |
| `radplugin.setting("qps", 6)` | 本地 | — | 宿主设置值；未接入时返回默认值 6 |
| `radplugin.data_dir()` | 本地 | — | 宿主分配的可写数据目录 |
| `radplugin.attached()` | 本地 | — | 是否已接入 pluginapi |

失败统一抛 `radplugin.PluginApiError`，带 `code` / `message` / `data`：

```python
try:
    radplugin.notice("完成")
except radplugin.PluginApiError as error:
    if error.code == 1053:          # 未声明权限或用户尚未授权
        radplugin.log("需要到 设置 → 插件 → 权限授权 里允许 notify")
```

`1053` 时 `error.data` 里有 `permission / label / risk / requires_consent / mode` 等，可直接提示用户。
宿主未启用 pluginapi（旧宿主）时 `attached()` 为 `False`，`get/push/notice/open` 会抛 `RuntimeError`，
`setting()` 返回默认值；需要兼容旧宿主时先判断 `if radplugin.attached():`。

### 在 op 里直接用

```python
@sdk.op("publish")
def publish(p):
    status = radplugin.get("music", action="status")   # 读宿主播放状态
    radplugin.notice("已发布：" + status.get("state", ""))
    return {"ok": True}
```

---

## 三、接入已有独立进程的插件

像内置的 netease / bilibili / ffmpeg / recommend 那样自己管 HTTP 服务的插件，保留原有 `handle`，一行接入即可：

```python
from reliance import radplugin

bridge = radplugin.attach("com.radmusic.netease", handle_request, version=VERSION,
                          shutdown=lambda: server.shutdown(), log=log)
if bridge is not None:
    qps = bridge.settings.get("qps", 6)       # 等价于 radplugin.setting("qps", 6)
```

- `attach()` 失败（宿主未启用 pluginapi、注册被拒）返回 `None`，插件按旧的 `/request` 协议照常运行。
- `plugin_id` 可省略（取 `RAD_PLUGIN_PAKAGENAME`）；`handle` 可省略（该插件只调用宿主、不提供 op 时写 `radplugin.attach()` 即可）。
- `handle(payload)` 返回完整信封或直接返回 data 都可以；抛 `PluginApiError` 会转成对应错误码。
- 接入成功后模块级函数（`radplugin.notice/get/push/...`）自动可用。

---

## 四、调试

```bash
# 单独起插件（不依赖宿主；/health、/request 立即可用）
python main.py --port 8853
curl http://127.0.0.1:8853/health
curl -X POST http://127.0.0.1:8853/request -d '{"op":"search","params":{"keyword":"晴天"}}'
```

SDK 自身带离线自检（起一个假宿主，覆盖注册、DISPATCH、直接调用、兼容端点和退出）：

```bash
python plugins/_sdk/selftest.py
```

修改 SDK 后记得把 `plugins/_sdk/radplugin.py` 复制到各插件的 `reliance/radplugin.py`。

---

## 五、错误码速查（插件最常遇到）

| code | 含义 |
| --- | --- |
| `0` | 成功 |
| `1007` | 参数缺失 / 非法（插件自己校验参数时常用） |
| `1010` | 超时 |
| `1011` | 插件内部错误（未捕获异常） |
| `1012` | 未声明 / 未实现的 op |
| `1014` | 并发或 QPS 超限 |
| `1015` | 无歌词（非致命） |
| `1050` | 报文/响应不符合协议 |
| `1051` / `1052` | 鉴权失败 / 会话失效 |
| `1053` | 未声明权限或用户未同意（`data.requires_consent` 等） |
| `1054` | 当前宿主模式不支持（如服务端模式无文件选择器） |
| `1055` | 插件进程未就绪 |

完整规范见 `api/pluginapi.md`（第 8 章 pluginapi、第 9 章 op 契约、附录 B 错误码）。
