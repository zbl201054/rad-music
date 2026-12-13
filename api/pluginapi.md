# Rad Music 插件开发文档及插件api功能定义 #

*本文档为 Rad Music 插件的定义和规范（插件框架重构版）*

> **插件和主程序之间通过独立 pluginapi 服务进行交流，不能直接和宿主进行数据传输。**

| 项目 | 值 |
| --- | --- |
| 文档版本 | v2.1（插件框架重构草案） |
| 适用宿主 | Rad Music 1.x 及以后 |
| 插件协议版本 | `api_version = "1"` |
| 插件包格式 | `.rdp`（实质为 ZIP，见第 2 章） |
| 插件包加密 | 密码加密包（PBKDF2-HMAC-SHA256 + AES-256-GCM，`sec`/`secsha` 校验，见 2.4） |
| pluginapi 形态 | 宿主内独立线程 + 独立回环端口（见 8.1） |
| 文档状态 | 规范 v2.1；核心框架（.rdp 导入 / plugindefine.json / pluginapi）已在仓库落地，剩余差异见附录 D |

本文档在原始草案（见附录 F）的标题、文件结构、`plugindefine.json` 字段与 pluginapi 服务列表基础上补全：

1. `.rdp` 插件包（ZIP）的格式、打包与校验规则；
2. 插件导入（安装）、升级、卸载的完整流程与宿主接口；
3. `plugindefine.json` 全字段的语义、类型、校验规则与示例；
4. `pluginapi` 服务的通信协议、鉴权、报文格式与各服务定义；
5. 宿主与插件之间的 `op` 契约（音源能力、登录、设置、推荐、功能插件扩展）；
6. 权限（`access`）、音质（`musicversion`）、版本兼容、安全与生命周期；
7. `.rdp` 密码加密包（`sec`/`secsha`）的加密算法、打包与导入校验流程；
8. `pluginapi` 以宿主内独立线程运行、插件错误与宿主崩溃隔离的实现要求。

---

## 目录

1. [设计原则与总体架构](#1-设计原则与总体架构)
2. [`.rdp` 插件包](#2-rdp-插件包)
3. [导入（安装）、升级与卸载](#3-导入安装升级与卸载)
4. [插件文件基本结构](#4-插件文件基本结构)
5. [main 程序](#5-main-程序)
6. [`plugindefine.json`](#6-plugindefinejson)
7. [settings 设置项](#7-settings-设置项)
8. [`pluginapi` 服务](#8-pluginapi-服务)
9. [宿主与插件的 op 契约](#9-宿主与插件的-op-契约)
10. [音质（`musicversion`）](#10-音质musicversion)
11. [权限与安全](#11-权限与安全)
12. [生命周期](#12-生命周期)
13. [版本与兼容](#13-版本与兼容)
14. [宿主 HTTP API（插件管理）](#14-宿主-http-api插件管理)
15. [示例](#15-示例)
16. [附录](#16-附录)

---

## 1. 设计原则与总体架构

### 1.1 核心设计原则

| 原则 | 说明 |
| --- | --- |
| **唯一通道** | 插件与宿主之间的所有数据交换必须经过 `pluginapi` 服务；插件不得直接读写宿主内存、不得直连宿主内部接口、不得绕过权限校验。 |
| **声明式** | 插件的能力（`op`）、权限（`access`）、音质（`musicversion`）、设置项（`settings`）、界面入口（`sidebar` / `ui`）全部写进 `plugindefine.json`，宿主不猜测、不做隐式授权。 |
| **包式分发** | 插件以 `.rdp` 包分发与导入，包内自包含（依赖放 `reliance/`），解包即可运行，支持升级与卸载。 |
| **隔离运行** | 每个插件是独立进程（HTML 插件为宿主内嵌页面），崩溃不拖垮宿主；宿主按权限暴露能力。 |
| **默认拒绝** | 未声明的权限 / 能力一律拒绝；未声明的 `op` 返回 `1012`。 |
| **向后兼容** | 协议与清单字段一旦冻结，只新增可选字段、不改名不删除；破坏性变更提升 `api_version`。 |

### 1.2 架构图

```text
┌──────────────────────────────────────────────────────────────────┐
│                            Rad Music 宿主                          │
│                                                                  │
│  ┌────────────┐   ┌──────────────┐   ┌────────────────────────┐  │
│  │  界面/前端  │   │   核心服务    │   │      pluginapi 服务     │  │
│  │ (Web/桌面)  │◄─►│ 曲库/播放/下载 │◄─►│ 注册 / 转发 / 鉴权 / 限流 │  │
│  └────────────┘   └──────────────┘   └───────────┬────────────┘  │
└───────────────────────────────────────────────────┼──────────────┘
                        ▲                           │  HTTP (127.0.0.1)
                        │ 宿主内部调用                │  JSON 报文
                        │                           ▼
                ┌───────┴────────┐        ┌──────────────────────┐
                │  插件管理器     │        │  插件进程 (main)      │
                │ 安装/启停/清单  │        │  Python / Java /     │
                └────────────────┘        │  Native / HTML       │
                                          └──────────────────────┘
```

- 插件**只认识 `pluginapi` 服务**（本地回环 HTTP），不认识宿主其余部分。
- 插件管理器负责 `.rdp` 的导入、校验、解包、启用/禁用、版本与目录管理（第 3 章）。
- `pluginapi` 服务负责双向转发：插件 → 宿主（`GET`、`ACCESS`、`UPLOAD` 等），宿主 → 插件（`DISPATCH`，见 8.7）。
- `pluginapi` 运行在**宿主内独立线程**（独立监听线程 + 工作线程池），插件请求在转发线程内处理，不占用宿主主循环；插件崩溃、异常、协议错误被隔离在该插件范围内，不会导致宿主崩溃（见 8.1）。
- 插件本身是**独立进程**（HTML 插件为宿主内嵌页面），构成第一层隔离；`pluginapi` 独立线程是第二层隔离与统一错误边界。

### 1.3 术语

| 术语 | 含义 |
| --- | --- |
| 宿主 | Rad Music 主程序（含 `pluginapi` 服务与插件管理器） |
| 插件包 | `.rdp` 文件，ZIP 容器，内含 `plugindefine.json` 与插件资源 |
| 插件进程 | 由宿主启动的 `main` 程序（Python / Java / Native） |
| 音源插件 | 声明 `platform`，向宿主提供某平台搜索、播放地址、歌词等能力（无界面） |
| 功能插件 | 有界面，扩展/代理宿主功能（格式转换、均衡器、歌词面板等），不提供音乐平台 |
| `op` | 能力标识；宿主通过 `op` 调用插件，插件在 `plugindefine.json` 的 `op` 数组声明 |
| `access` | 插件请求的权限集合，控制其可调用的 pluginapi 服务与宿主能力 |
| 会话 | 插件进程向 `pluginapi` 注册后建立的连接上下文（`session`） |
| `package`/`pakagename` | 插件唯一标识（反向域名），同时作为安装目录名与设置存储键 |

### 1.4 数据流概览

- **导入**：用户选择 `.rdp` → 宿主读包内 `plugindefine.json` → 校验 → 解包到安装目录 → 注册 → 启动插件（第 3 章）。
- **播放请求**：宿主 UI → 宿主搜索/取地址 → `pluginapi` 把 `op` 转发给音源插件 → 插件调平台 API → 返回归一化数据。
- **插件界面**：插件 `web/` 页面由宿主以 iframe 托管，页面通过宿主注入的 `pluginapi.js` 桥调用服务（8.9）。

---

## 2. `.rdp` 插件包

### 2.1 定义

`.rdp` 是 Rad Music 插件包的文件扩展名，**实质是一个 ZIP 归档**（与 `.zip` 的容器格式完全相同，仅扩展名不同）。宿主通过文件签名、扩展名与清单文件识别它。

| 项目 | 规定 |
| --- | --- |
| 容器格式 | ZIP（ZIP64 可选支持），允许 Deflate 压缩或 Store 存储 |
| 扩展名 | `.rdp`（必须） |
| 文件命名 | `<pakagename>-<version>.rdp`，如 `com.example.music-1.0.0.rdp`（文件名仅用于展示，真实标识以清单为准） |
| 字符编码 | 所有条目名必须为 UTF-8，启用 ZIP 的 UTF-8 标志位；不得使用 DOS 代码页 |
| 清单文件 | 包根必须有 `plugindefine.json`（UTF-8，无 BOM 亦可） |
| 入口文件 | 包根必须有 `main.<ext>`（见第 5 章） |
| 加密 | ZIP 自身**不得**加密；加密包使用 `payload.rdpenc` 载荷（`sec`/`secsha`），见 2.4 |

### 2.2 包内结构

```text
com.example.music-1.0.0.rdp         # .rdp = ZIP
├── plugindefine.json               # 必需：插件定义（第 6 章）
├── main.py                         # 必需：插件入口程序（main.<ext>）
├── icon.png                        # 必需：插件图标（icon 字段指向）
├── web/                            # 可选：网页资源（前端页面、js、css）
│   ├── panel.html
│   ├── settings.html
│   └── style.css
├── settings/                       # 可选：设置项定义（settings/<key>.json，第 7 章）
│   └── qps.json
├── reliance/                       # 可选：依赖库、第三方组件
│   └── requirements.txt
├── pics/                           # 可选：图片素材
├── video/                          # 可选：视频素材
└── others/                         # 可选：其他杂项资源
```

- **包根即插件根目录**：解包后包根内容直接落到 `<曲库>/plugins/<pakagename>/`，**不允许**再套一层无关目录（如 `mysuperplugin/`）。
- `plugindefine.json` 与 `main.<ext>` 必须位于包根；其余目录可选。
- 空目录可以不打包（ZIP 不保留空目录是允许的）。
- 加密包结构不同：明文只保留 `plugindefine.json`、`icon.<ext>`、`payload.rdpenc` 三个条目，其余文件整体加密在载荷里（见 2.4）。

### 2.3 打包与解包约束

| 约束 | 规则 |
| --- | --- |
| 路径 | 条目名使用 `/` 分隔；禁止 `..`、绝对路径、盘符、NUL 字符、反斜杠；禁止符号链接与硬链接 |
| 大小 | 单包 ≤ 200 MB；解包后 ≤ 1 GB；条目数 ≤ 10000；单条目解包后 ≤ 200 MB |
| 压缩比 | 压缩比异常（> 200:1）视为疑似 ZIP 炸弹，拒绝安装（1042） |
| 顶层结构 | 包内不得出现第二个 `plugindefine.json`；根目录下一级内容与 2.2 一致 |
| 可执行文件 | 允许携带 `main.exe`、`reliance/` 下的动态库；宿主解包时**不保留** ZIP 中的 Unix 权限位，统一由宿主设置（见 3.5） |
| 只读性 | 安装目录视为**只读**（`settings/` 与日志除外）；可写数据放宿主提供的 `data` 目录（5.3） |

### 2.4 加密、密码校验与 `sec` / `secsha`

插件包支持**作者设密、导入时输入密钥**的加密分发：作者用密码加密插件内容，导入者输入作者提供的密码，宿主校验通过后解密安装。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `sec` | string / null | 加密盐（随包公开的随机校验串）。`null` 或缺失 = 未加密包；非空 = 加密包，`secsha` 必填。建议 16–64 个 `[A-Za-z0-9]` 字符（如 32 位小写十六进制），每次打包随机生成，**不是密码本身** |
| `secsha` | string | **密码校验哈希**：`SHA-256(UTF-8(密码原文) + UTF-8(sec))`，64 位小写十六进制 |
| `sec`（旧草案形式） | boolean | 过渡兼容：`true` 视为旧版"仅完整性"模式，此时 `secsha` 为 `main.<ext>` 的 SHA-256（无密码）；`false`/缺失 = 未加密。**新插件必须使用字符串形式** |

> 语义要点：`secsha` 不是任何文件的哈希，而是"**原密码 + `sec`**"的哈希。导入时用户输入密钥后，宿主计算 `SHA-256(输入密码 + sec)` 与 `secsha` 比对，一致才允许继续解密安装。

**加密包结构（明文只允许三项）**

```text
com.example.music-1.0.0.rdp         # .rdp = ZIP
├── plugindefine.json               # 明文：必须先读，用于展示插件信息、识别加密并提示输入密码
├── icon.png                        # 明文（可选）：便于导入对话框/插件列表展示
└── payload.rdpenc                  # 密文：其余全部文件打成内层 ZIP 后整体加密
```

- 加密包内**不得**出现除上述三项之外的明文条目（否则拒绝，`1042`），防止绕过加密直接读取 `main`/资源。
- `payload.rdpenc` 解密后的内层 ZIP 结构与 2.2 相同，宿主对它执行与普通包完全一致的安全校验（2.3）。
- 未加密包（`sec` 为空）结构即 2.2，没有 `payload.rdpenc`。

**`payload.rdpenc` 格式（版本 1）**

| 偏移 | 长度 | 字段 | 值/说明 |
| --- | --- | --- | --- |
| 0 | 4 | `magic` | ASCII `RDP1` |
| 4 | 1 | `version` | `0x01` |
| 5 | 1 | `kdf` | `0x01` = PBKDF2-HMAC-SHA256 |
| 6 | 4 | `iterations` | 大端 uint32，固定建议 `310000`；读取方接受 100000–1000000 |
| 10 | 12 | `nonce` | AES-GCM nonce，每次打包随机生成 |
| 22 | 变长 | `ciphertext` | 内层 ZIP 的密文 |
| 末尾 | 16 | `tag` | AES-GCM 认证标签 |

**密钥派生与加密算法**

- 密钥：`K = PBKDF2-HMAC-SHA256(UTF-8(密码原文), salt = UTF-8(sec), iterations, dkLen = 32)`；salt 直接使用 `sec` 的 UTF-8 字节。
- 加密：`AES-256-GCM`；`AAD = UTF-8("RDP1|" + pakagename + "|" + version)`，把密文绑定到清单身份，防止把 A 插件的载荷换给 B 插件使用。
- 密码正确但密文被篡改 → `1043`；`secsha` 不匹配（密码错误）→ `1043` 并允许重试。

**规则**

1. 导入器先读明文 `plugindefine.json`；`sec` 为非空字符串时进入"需要密码"状态。HTTP 导入接口返回 `1043` 且 `data.requires_password = true`；桌面导入对话框直接弹出密码输入框。
2. 用户输入密码后计算 `SHA-256(输入 + sec)` 与 `secsha` 比对；不一致 → `1043`。默认最多重试 5 次，超过后该包暂停导入 1 分钟（限制暴力尝试）。
3. 比对通过后派生密钥、解密 `payload.rdpenc`；解密出的内层 ZIP 再做路径/大小/压缩比/符号链接校验（2.3），通过后解包。
4. 密码只在导入会话内存中存在，**不写入磁盘、不写日志、不放进 URL**；导入结束后丢弃（内存清零尽力而为）。导入结果与失败次数写审计日志（不记录密码）。
5. 密码由作者保管并通过安全渠道告知用户；遗忘无法找回，只能重新打包发布（会生成新的 `sec`/`secsha`）。
6. 旧草案的 `sec: true`（无密码）只保留为过渡兼容：校验 `main.<ext>` 的 SHA-256 与 `secsha` 一致即可导入；新插件一律使用字符串 `sec` 的密码模式。
7. 升级到新版本需要重新输入**新包**的密码（宿主不缓存密码）：作者换密码时，用户必须拿到新密码才能升级。
8. **建议扩展**（未强制）：在密码模式上增加 Ed25519 发布者签名（`sig` 字段 + 公钥信任链），用于识别"同一作者的新版本"，与密码校验互补。

### 2.5 打包示例

**未加密包**

```bash
# 在插件目录内打包，确保 plugindefine.json 位于包根
cd com.example.music
zip -r ../com.example.music-1.0.0.rdp . -x ".git/*" -x "*.log"
```

**加密包（推荐用 2.7 的参考脚本）**

```bash
python tools/rdp_pack.py ./com.example.music com.example.music-1.0.0.rdp --password '作者设置的密码'
# 脚本会：随机生成 sec → 计算 secsha → 写入 plugindefine.json → 加密 payload.rdpenc → 输出 .rdp
# 并打印 sec 与 secsha，便于存档
```

手工计算 `sec` / `secsha`（脚本已自动完成，此处供核对）：

```powershell
# 1. 随机生成 sec（32 位 hex = 16 字节）
$sec = -join ((1..32) | ForEach-Object { '{0:x}' -f (Get-Random -Max 16) })
# 2. secsha = SHA-256(密码 + sec)
$pass = "作者设置的密码"
$bytes = [Text.Encoding]::UTF8.GetBytes($pass + $sec)
$sha = (Get-FileHash -InputStream ([IO.MemoryStream]::new($bytes)) -Algorithm SHA256).Hash.ToLower()
Write-Host "sec    = $sec"
Write-Host "secsha = $sha"
```

```bash
# Linux / macOS
SEC=<32位hex随机串>
printf '%s%s' '作者设置的密码' "$SEC" | sha256sum
```

> `sec` 是随包公开的盐，不是密码；密码由作者自行保管。`secsha` 覆盖"密码 + sec"，因此同一密码在不同插件包中不会产生相同 `secsha`。

### 2.6 校验清单（导入前）

| 检查项 | 失败错误码 |
| --- | --- |
| 文件存在、扩展名 `.rdp`、大小在限制内 | `1040` |
| ZIP 结构合法、条目名合法（无路径穿越等） | `1040` / `1042` |
| 包根存在 `plugindefine.json`，JSON 合法、字段完整 | `1041` |
| `sec` 为字符串：用户密码满足 `SHA-256(密码 + sec) == secsha`，且 `payload.rdpenc` 解密成功 | `1043` |
| `sec` 为旧 boolean `true`：`main.<ext>` 的 SHA-256 与 `secsha` 一致 | `1043` |
| `sec` 缺失：按未加密包导入（设置页可配置是否禁止未签名插件） | `1043` |
| `pakagename` 合法、未与已安装插件冲突（或可升级） | `1044` |
| `api_version` / `min_host_version` 与宿主兼容 | `1045` |
| `main.<ext>` 存在且运行时可用（python/java 等） | `1046` / `1045` |
| 包内 `icon` / `settings` 声明项对应的文件存在 | `1041` |

### 2.7 加密打包参考实现（Python）

以下脚本把插件目录打成加密 `.rdp`，可作为发布工具（`tools/rdp_pack.py`）的起点；依赖 `cryptography` 库（`pip install cryptography`）。

```python
#!/usr/bin/env python3
"""rdp_pack.py — 将插件目录打成 .rdp（可选密码加密）。

用法:
  python rdp_pack.py ./com.example.music out.rdp                  # 未加密
  python rdp_pack.py ./com.example.music out.rdp --password PWD   # 密码加密
"""
import argparse, hashlib, io, json, secrets, struct, zipfile
from pathlib import Path

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

ITERATIONS = 310_000
MAGIC = b"RDP1"


def files(root: Path):
    for p in sorted(root.rglob("*")):
        if p.is_file():
            yield p, p.relative_to(root).as_posix()


def inner_zip(root: Path, skip: set) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
        for p, rel in files(root):
            if rel not in skip:
                zf.write(p, rel)
    return buf.getvalue()


def derive_key(password: str, sec: str) -> bytes:
    return PBKDF2HMAC(algorithm=hashes.SHA256(), length=32,
                      salt=sec.encode("utf-8"),
                      iterations=ITERATIONS).derive(password.encode("utf-8"))


def secsha_of(password: str, sec: str) -> str:
    return hashlib.sha256((password + sec).encode("utf-8")).hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("out")
    ap.add_argument("--password")
    args = ap.parse_args()
    root = Path(args.src)
    manifest = json.loads((root / "plugindefine.json").read_text("utf-8"))

    if not args.password:
        manifest.pop("sec", None)
        manifest.pop("secsha", None)
        (root / "plugindefine.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2), "utf-8")
        with zipfile.ZipFile(args.out, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
            for p, rel in files(root):
                zf.write(p, rel)
        print("packed (unencrypted):", args.out)
        return

    sec = secrets.token_hex(16)
    manifest["sec"] = sec
    manifest["secsha"] = secsha_of(args.password, sec)
    (root / "plugindefine.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), "utf-8")

    icon = manifest.get("icon")
    skip = {"plugindefine.json", "payload.rdpenc"}
    if icon:
        skip.add(icon)
    inner = inner_zip(root, skip)

    nonce = secrets.token_bytes(12)
    aad = f"RDP1|{manifest['pakagename']}|{manifest['version']}".encode("utf-8")
    cipher = AESGCM(derive_key(args.password, sec)).encrypt(nonce, inner, aad)
    payload = (MAGIC + bytes([1, 1]) + struct.pack(">I", ITERATIONS)
               + nonce + cipher)

    with zipfile.ZipFile(args.out, "w", zipfile.ZIP_STORED, allowZip64=True) as zf:
        zf.write(root / "plugindefine.json", "plugindefine.json")
        if icon and (root / icon).is_file():
            zf.write(root / icon, icon)
        zf.writestr("payload.rdpenc", payload)

    print("packed (encrypted):", args.out)
    print("sec    =", sec)
    print("secsha =", manifest["secsha"])


if __name__ == "__main__":
    main()
```

宿主侧解密流程（伪代码）：

```text
读取 plugindefine.json → 取 sec/secsha
若 sec 为非空字符串：
  提示用户输入密码 → 校验 SHA-256(密码 + sec) == secsha（失败 1043，可重试）
  key = PBKDF2-HMAC-SHA256(密码, salt=sec, iterations=载荷头中的值, 32 字节)
  校验 magic/version/kdf，读取 nonce 与 ciphertext+tag
  inner = AES-256-GCM-Open(key, nonce, ciphertext, tag,
                           aad = "RDP1|" + pakagename + "|" + version)
  inner 即内层 ZIP → 按 2.3 校验条目 → 解包到 staging → 原子安装
```

> 说明：算法参数（PBKDF2/AES-GCM/310000 次）为本版固定值；未来换算法时通过载荷头 `version`/`kdf` 区分，旧版本继续可读。

---

## 3. 导入（安装）、升级与卸载

### 3.1 导入入口

| 入口 | 说明 |
| --- | --- |
| 设置 → 插件 → **导入插件（.rdp）** | 文件选择器，支持多选；也支持把 `.rdp` 拖入设置页 |
| 设置页空状态引导 | “没有安装插件？导入 `.rdp` 插件包即可开始” |
| HTTP API `POST /music/plugins/import` | 供桌面壳/自动化使用，multipart 上传文件，见 14.2 |
| 命令行（可选） | `radmusic-server --install-plugin <file.rdp>`（可选实现） |

> 重构后不再要求用户往设置页粘贴 `plugin.json`；该旧入口在过渡期可保留为“高级/开发者”折叠项，但 `.rdp` 导入是主入口。

### 3.2 导入流程（宿主视角）

```text
用户选择 .rdp
   │
   ▼
① 接收文件 → <曲库>/plugins/.incoming/<随机>.rdp
   │   校验扩展名、大小、可读性（失败 → 1040）
   ▼
② 以只读模式打开 ZIP → 读取根条目 plugindefine.json（≤ 1 MB）
   │   校验 JSON 合法、字段完整、pakagename 合法（失败 → 1041）
   ▼
③ 权限与兼容检查
   │   api_version 匹配宿主插件协议、min_host_version 满足（失败 → 1045）
   │   pakagename 是否已安装：无 → 新装；相同 → 重装/拒绝；更高 → 升级；更低 → 拒绝（1044）
   ▼
④ 安全校验（加密包先要密码）
   │   sec 为非空字符串 → 需要用户输入密钥（HTTP 返回 1043 + requires_password）
   │   校验 SHA-256(密码 + sec) == secsha（失败 → 1043，可重试）
   │   派生密钥 → 解密 payload.rdpenc → 得到内层 ZIP（失败 → 1043）
   │   sec 为旧 boolean true → 校验 main.<ext> 的 SHA-256 与 secsha
   │   条目路径/大小/压缩比/符号链接检查（失败 → 1042）
   ▼
⑤ 解包到暂存目录 <曲库>/plugins/.staging/<uuid>/
   │   逐条目写入，校验必需文件存在（main、icon、settings 声明项）
   ▼
⑥ 原子安装到 <曲库>/plugins/<pakagename>/
   │   旧版本存在 → 停进程 → 旧目录改名 .backup/<uuid>/ → 新目录就位 → 删旧版
   │   任一步骤失败 → 回滚旧目录，清理暂存（失败 → 1049）
   ▼
⑦ 写入插件注册表、启用插件、启动插件进程并等待注册/健康检查
   ▼
返回 { pakagename, version, enabled, started, sec_mode: "none" | "legacy" | "password", sec_verified }
```

### 3.3 安装目录与注册表

| 路径 | 用途 |
| --- | --- |
| `<曲库>/plugins/<pakagename>/` | 插件安装目录（只读，见 2.3） |
| `<曲库>/plugins/.incoming/` | 导入临时文件目录（导入结束清理） |
| `<曲库>/plugins/.staging/` | 解包暂存目录（失败/回滚后清理） |
| `<曲库>/plugins/.backup/` | 升级回滚备份（成功后清理） |
| `<曲库>/plugin-data/<pakagename>/` | 插件可写数据目录（日志、缓存、数据库；升级/卸载默认保留） |
| `<曲库>/settings.json` | 宿主设置：插件启用状态、设置值、权限授权记录（见 7.4） |
| `<曲库>/plugins/registry.json` | 插件注册表（建议实现）：已安装插件与版本索引 |

`registry.json` 建议结构：

```json
{
  "api_version": "1",
  "plugins": [
    {
      "pakagename": "com.example.music",
      "version": "1.0.0",
      "dir": "com.example.music",
      "enabled": true,
      "installed_at": "2026-12-12T03:20:00Z",
      "updated_at": "2026-12-12T03:20:00Z",
      "source": "local-rdp",
      "sec_mode": "none",
      "sec_verified": false
    }
  ]
}
```

### 3.4 冲突、重装与降级策略

| 情况 | 默认策略 |
| --- | --- |
| 未安装（`pakagename` 不存在） | 安装，默认启用 |
| 已安装同版本 | 拒绝，提示“相同版本已安装，可先卸载”（`1044`）；“强制重装”需二次确认 |
| 已安装更高版本（导入包版本更低） | 拒绝，提示降级风险（`1044`）；开发者模式下允许强制降级 |
| 已安装更低版本（导入包版本更高） | 进入升级流程（3.5） |
| `pakagename` 相同但来源不同 | 视为同一插件，遵循版本规则 |
| 音源 `platform` 与其它插件重复 | 警告并在插件页面提示冲突；默认允许安装但同一平台只有一个插件生效（优先级见 6.6） |

版本比较使用 `MAJOR.MINOR.PATCH` 语义化版本（允许 `1.2.3-beta.1` 预发布后缀，预发布版本低于同号正式版）。

### 3.5 升级

- **触发**：用户在插件页点“检查更新”；或插件声明 `update` 字段由宿主定时检查（默认 24h，可配置）。
- **检查**：宿主请求插件的 `update` URL（见 6.4.12），解析可用版本，与 `version` 比较。
- **应用**：下载新 `.rdp` → 走 3.2 的 ②–⑦（版本更新、保留数据）：

| 数据类型 | 升级时处理 |
| --- | --- |
| 插件安装目录（程序、web、icon） | 整体替换为新版本 |
| `settings/`（插件自带设置定义） | 默认使用新版本提供的定义；若旧版存在用户数据文件，保留覆盖到新目录（实现建议：白名单复制 `settings/`) |
| `<曲库>/plugin-data/<pakagename>/` | 保留（数据库/缓存/日志） |
| `settings.json` 中 `plugin_settings[pakagename]` | 保留；新增设置项取默认值，删除的设置项忽略（可清理） |
| `plugin_permissions[pakagename]` | 保留；新版本新增权限时，按 11.2 重新向用户申请 |
| 进程 | 升级前优雅停止（`DISPATCH shutdown`），安装完成后按原启用状态重启 |

- **失败回滚**：下载/校验/解包任一步失败，保留旧版本与数据，返回错误；已完成目录替换但启动失败时，回滚旧目录并重新启用旧版本。

### 3.6 卸载

1. 停止插件进程（`DISPATCH shutdown`，超时强杀，见 12.6）。
2. 从注册表移除，撤销 `pluginapi` 会话与 token。
3. 移除安装目录 `<曲库>/plugins/<pakagename>/`。
4. 询问是否保留用户数据：
   - 保留：`plugin-data/<pakagename>/` 与 `settings.json` 中的设置值保留（重新安装时恢复）；
   - 删除：一并清理设置值与数据目录。
5. 若为音源插件，宿主刷新可用音源列表；若为功能插件，移除界面入口。

### 3.7 导入 API 示例

见第 14 章（`POST /music/plugins/import`）。

---

## 4. 插件文件基本结构

### 4.1 目录树

```text
（插件名称）/
├── main(.jar/.py/.exe/.html)    # 插件主入口程序（必需，且必须位于包根）
├── plugindefine.json            # 插件定义配置文件（名称、版本、权限、描述等）
├── icon(.ico/.png/.gif/.jpg)    # 插件图标
├── web/                         # 网页资源目录（前端页面、js、css等）
├── settings/                    # 插件配置存放目录
├── reliance/                    # 依赖库、第三方组件
├── pics/                        # 图片素材
├── video/                       # 视频素材
└── others/                      # 其他杂项资源
```

### 4.2 各文件/目录职责

| 路径 | 必需 | 说明 |
| --- | --- | --- |
| `plugindefine.json` | 是 | 插件定义清单，宿主导入前只读它（第 6 章） |
| `main.<ext>` | 是 | 插件入口；扩展名决定运行方式（第 5 章） |
| `icon.*` | 是 | 插件图标，文件名由 `plugindefine.json` 的 `icon` 指定；推荐 256×256 PNG（透明底） |
| `web/` | 否 | 插件界面资源（`panel.html`、`settings.html`、`login.html`、js/css、静态资源）。HTML 由宿主以 iframe 托管，页面内的相对路径均相对插件根目录解析 |
| `settings/` | 否 | 设置项定义文件（`<key>.json`），见第 7 章；升级时保留用户数据 |
| `reliance/` | 否 | 第三方依赖；运行时宿主会把该目录加入插件运行时搜索路径（Python `sys.path`、Java classpath、Native DLL 搜索路径） |
| `pics/` | 否 | 插件用图片素材 |
| `video/` | 否 | 插件用视频素材 |
| `others/` | 否 | 其他资源；宿主不解析 |
| `data/`（不打包） | — | 宿主在安装目录外分配可写目录，通过 `RAD_PLUGIN_DATA_DIR` 提供 |

---

## 5. main 程序

> 提供基础的插件服务。开发语言可使用 Python、Java、C++、HTML 等。

### 5.1 入口识别与启动规则

宿主通过包根的 `main.<ext>` 识别运行方式；扩展名必须小写。

| 入口文件 | 运行方式 | 启动命令（示例） | 说明 |
| --- | --- | --- | --- |
| `main.py` | Python 3 | `python main.py` | 宿主查找 Python：设置项 `python_path` → 系统 `python`/`python3`；插件自身不得依赖宿主 Python 包 |
| `main.jar` | Java | `java -jar main.jar` | 需要 Java 11+（宿主检查版本，不满足报 `1045`） |
| `main.exe` | 原生可执行 | `main.exe` | Windows；也可放无扩展名的 `main`（Linux/macOS，宿主赋予可执行权限） |
| `main.html` | 无进程 | — | 纯网页插件，由宿主内嵌 iframe 托管，通过 `pluginapi.js` 桥通信（5.5） |

- 一个插件只能有一个入口文件；同时存在多个 `main.*` 时按上表优先级取第一个并告警。
- 入口文件必须在包根，不能在 `web/` 或子目录里。

### 5.2 启动参数与环境变量

宿主启动插件进程时提供以下环境变量（插件按需读取，不得假设宿主的其他内部环境）：

| 环境变量 | 说明 |
| --- | --- |
| `RAD_PLUGINAPI_URL` | pluginapi 服务地址，如 `http://127.0.0.1:8730` |
| `RAD_PLUGINAPI_TOKEN` | 本次会话的鉴权 token（随机、一次性；插件重启后更换） |
| `RAD_PLUGIN_PAKAGENAME` | 当前插件包名（如 `com.example.music`） |
| `RAD_PLUGIN_DIR` | 插件安装目录绝对路径（只读） |
| `RAD_PLUGIN_DATA_DIR` | 可写数据目录绝对路径（日志、缓存、数据库） |
| `RAD_PLUGIN_LOG_DIR` | 日志目录（通常与 data 相同目录下的 `logs/`） |
| `RAD_HOST_VERSION` | 宿主版本号（如 `1.2.0`） |
| `RAD_PLUGIN_API_VERSION` | 插件协议版本（`"1"`） |

启动参数建议（宿主可追加，插件应忽略未知参数）：`--data-dir <path>`。宿主**不**向插件暴露宿主监听端口、内部路径或凭据。

### 5.3 进程约定

1. **工作目录**：插件安装目录。
2. **输出**：`stdout` / `stderr` 被宿主重定向到 `<data>/logs/plugin.log`（滚动，单文件 ≤ 8 MB，保留 3 份）；插件应自行脱敏，不得输出用户 Cookie/Token 明文。
3. **单实例**：同一 `pakagename` 只能有一个运行进程。插件若发现已有实例（注册冲突），应退出并记录日志。
4. **禁止长驻孤儿进程**：插件启动后若连续 5 次（间隔 2s）无法连接 `pluginapi` 或注册失败，应自行退出，避免宿主异常退出后残留。
5. **退出**：收到 `DISPATCH shutdown` 后应保存状态并退出；宿主等待 2 秒，超时强杀（见 12.6）。
6. **崩溃**：进程非 0 退出、或 30 秒未心跳，宿主标记为 `crashed`，不自动无限重启（见 12.5）。
7. **网络**：插件若需访问互联网（音源平台 API），必须在 `access` 中声明 `network`；可以自行发请求，但**宿主数据**只能经 pluginapi 获取。
8. **文件**：只能写 `RAD_PLUGIN_DATA_DIR` 与 `RAD_PLUGIN_DIR/settings/`；其余安装目录视为只读。

### 5.4 Python 插件最小骨架

见 15.1 完整示例。

### 5.5 HTML 插件（无进程）

- 入口为 `main.html` 时，宿主不启动进程；界面由宿主打开（侧边栏/面板 iframe）。
- 宿主向 iframe 注入 `pluginapi.js`，页面这样调用宿主：

```js
// 只读获取宿主数据
const base = await pluginapi.call("GET", "music", { sha: "..." });
// 展示提示
await pluginapi.notice({ level: "info", message: "已添加 3 首歌曲" });
// 接收宿主调用（宿主 → 插件）
pluginapi.onDispatch = async (op, params) => {
  if (op === "search") return { items: [] };
  throw new Error("unsupported op: " + op);
};
```

- HTML 插件同样需要在 `plugindefine.json` 声明 `op`、`access`；`op` 只在宿主需要主动调用它时声明（如功能插件被其他插件调用），纯界面插件可为空。
- 安全限制：iframe 默认 `sandbox="allow-scripts allow-forms"`，不允许顶层跳转与弹窗；`OPEN` 服务是打开外链的唯一方式。

---

## 6. plugindefine.json

*用于声明插件的 `op`、信息、`developer` 等信息。*

### 6.1 完整示例：音源插件

```json
{
  "name": "示例音乐",
  "pakagename": "com.example.music",
  "api_version": "1",
  "version": "1.0.0",
  "developer": "Example",
  "devblog": "https://example.com",
  "factory": "https://github.com/example/rad-plugin-music",
  "update": "https://api.github.com/repos/example/rad-plugin-music/releases/latest",

  "op": ["search", "get_song", "get_url", "get_qualities", "get_lyric", "get_pic", "get_playlist", "get_album", "check_login", "settings"],
  "platform": ["example"],
  "musicversion": {
    "quality_levels": [
      { "id": "standard", "label": "标准", "level": "low", "codec": "mp3", "bitrate": 128, "lossless": false },
      { "id": "higher", "label": "较高", "level": "medium", "codec": "mp3", "bitrate": 192, "lossless": false },
      { "id": "exhigh", "label": "极高", "level": "high", "codec": "mp3", "bitrate": 320, "lossless": false },
      { "id": "lossless", "label": "无损", "level": "lossless", "codec": "flac", "bitrate": 1411, "sample_rate": 44100, "bit_depth": 16, "lossless": true },
      { "id": "hires", "label": "Hi-Res", "level": "hires", "codec": "flac", "sample_rate": 96000, "bit_depth": 24, "lossless": true }
    ]
  },

  "access": ["network", "account", "library_read"],
  "settings": ["qps", "timeout_seconds"],
  "sec": null,
  "icon": "icon.png",
  "sidebar": false,

  "limits": { "max_concurrency": 4, "qps": 6 },
  "description": "示例音乐平台的播放源插件"
}
```

### 6.2 完整示例：功能插件

```json
{
  "name": "示例工具",
  "pakagename": "com.example.tools",
  "api_version": "1",
  "version": "0.1.0",
  "developer": "Example",
  "op": ["convert_v2", "convert_status"],
  "functions": ["convert"],
  "access": ["filesystem", "network", "ui"],
  "settings": ["out_dir", "name_template"],
  "sec": null,
  "icon": "icon.png",
  "sidebar": {
    "enabled": true,
    "title": "示例工具",
    "icon": "icon.png",
    "order": 50
  },
  "ui": {
    "panel": "web/panel.html",
    "settings": "web/settings.html"
  },
  "limits": { "max_concurrency": 1, "qps": 20 }
}
```

### 6.3 字段总表

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `name` | string | 是 | 插件显示名称（1–64 字符），可在同语言下本地化（`name_localized` 建议扩展） |
| `pakagename` | string | 是 | 包名/唯一标识，反向域名，见 6.4.1 |
| `op` | string[] | 是（可空） | 声明插件能力及其支持的请求，见 6.4.2 |
| `musicversion` | object / string | 音源插件必需 | 音源插件声明支持的音乐音质版本，见第 10 章 |
| `version` | string | 是 | 插件版本号（语义化版本），见 13.1 |
| `developer` | string | 是 | 作者名称 |
| `devblog` | string | 否 | 作者网站 |
| `factory` | string | 否 | 插件项目地址 |
| `update` | string | 否 | 更新 API 地址；GitHub 仓库填 `releases/latest`，见 6.4.10 |
| `functions` | string[] | 功能插件可选 | 功能插件对宿主功能的修改/代理，见 6.4.9 |
| `platform` | string / string[] | 音源插件必需 | 音源插件支持的音乐平台标识，见 6.4.6 |
| `access` | string[] | 是（可空） | 声明请求的权限，见第 11 章 |
| `settings` | string[] | 否 | 设置有哪些条；每个键对应 `settings/<key>.json`，见第 7 章 |
| `sec` | string / null | 否 | 加密盐：`null`/缺失 = 未加密；字符串 = 密码加密包，见 2.4。旧 boolean `true` 仅过渡兼容 |
| `secsha` | string | `sec` 非空（或旧 `sec=true`）时必需 | 密码模式：`SHA-256(密码 + sec)`；旧模式：`main.<ext>` 的 SHA-256，见 2.4 |
| `icon` | string | 是 | 图标文件名（包根），支持 `.ico/.png/.gif/.jpg` |
| `sidebar` | boolean / object | 功能插件必需 | 是否占用侧边栏以及提供主界面的用户服务，见 6.4.11 |
| `api_version` | string | 否（默认 `"1"`） | 插件协议版本；与宿主不兼容时拒绝导入/加载（建议扩展字段） |
| `description` | string | 否 | 插件描述（建议扩展字段，展示在插件页） |
| `ui` | object | 功能插件可选 | 界面入口：`panel` / `settings` / `login` HTML 路径（建议扩展字段） |
| `limits` | object | 否 | 资源限制：`max_concurrency`、`qps`（建议扩展字段，宿主强制执行） |
| `min_host_version` | string | 否 | 最低宿主版本要求（建议扩展字段） |

> 标「建议扩展字段」的项在原草案中没有，但重构实现需要。宿主必须对未知/缺失字段保持容错（忽略未知字段，缺失按默认值处理），以便渐进落地。

### 6.4 字段详解

#### 6.4.1 `pakagename`（包名）

- 唯一标识插件，同时是**安装目录名**、`pluginapi` 会话键、`settings.json` 设置存储键。
- 格式：反向域名，建议 3 段：`com.<制作者>.<插件名>`，如 `com.example.music`。
- 语法：`^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$`；总长度 ≤ 96；不得包含大写、空格、`/`、`\`、`..`。
- **不能重复**：与已安装插件重复时按 3.4 处理；注册表内若有重复，后导入者拒绝。
- 发布后**不应改名**（改名视为新插件，设置与权限不会迁移）。

#### 6.4.2 `op`（能力与请求）

声明插件能力以及其支持的请求。宿主按 `op` 路由调用，未声明一律返回 `1012`。

```json
"op": ["search", "get_song", "get_url", "get_qualities", "get_lyric", "get_pic"]
```

- `op` 为字符串数组；允许空数组（纯界面插件）。
- 命名规范：`lower_snake_case`；框架内置 `op` 见第 9 章；插件自定义 `op`（如 `convert_v2`）必须带插件前缀或使用 `functions` 声明，避免与框架冲突；建议自定义 `op` 采用 `<功能域>.<动作>` 形式（如 `convert.start`）。
- 宿主调用插件 `op` 的参数/响应格式见第 9 章；插件必须对未知参数容错、对缺失参数报 `1007`。
- 音源插件的必备能力：`search`（可搜索）、`get_song`（元数据）、`get_url`（播放地址）；其余能力按平台实际情况声明。
- 功能插件的 `op` 用于「宿主或其他插件主动调用它」的场景；仅界面功能不需要声明 `op`。

#### 6.4.3 `musicversion`（音质版本）

仅音源插件声明，结构与规则见第 10 章。简写形式也允许：

```json
"musicversion": ["standard", "higher", "exhigh", "lossless", "hires"]
```

表示使用宿主的归一化音质等级，无平台自定义参数；完整写法（对象形式）见 6.1。

#### 6.4.4 `version`（插件版本号）

语义化版本 `MAJOR.MINOR.PATCH[-prerelease][+build]`；用于升级判断、更新服务与兼容性检查，见 13.1。

#### 6.4.5 `developer` / `devblog` / `factory`

| 字段 | 说明 |
| --- | --- |
| `developer` | 作者/团队名称，展示在插件页 |
| `devblog` | 作者网站（可选） |
| `factory` | 插件项目地址（可选，如 GitHub/Gitee 仓库） |

#### 6.4.6 `platform`（音源平台）

- 音源插件必填；标识其支持的音乐平台，如 `"netease"`、`"bilibili"`。推荐数组形式，单平台写单元素。
- 平台标识由宿主登记（内置平台见宿主版本说明）；新平台需在插件页登记，避免拼写冲突。
- 同一平台可安装多个插件，但同一时间只有一个生效（优先级规则见 6.6 与 12.4）；功能插件**不得**声明 `platform`（校验失败 `1041`）。

#### 6.4.7 `access`（权限）

声明插件请求的权限，宿主据此授权（用户确认）并校验 pluginapi 调用，见第 11 章。

#### 6.4.8 `settings`（设置项）

- 字符串数组，列出设置项键名（如 `["qps", "timeout_seconds"]`）。
- 每个键对应包内 `settings/<key>.json` 的设置项定义文件（第 7 章）。
- 宿主设置页按定义渲染；用户修改的值保存在宿主 `settings.json` 的 `plugin_settings[pakagename]`。

#### 6.4.9 `functions`（功能插件的功能修改/代理）

- 功能插件声明要扩展/代理的宿主功能 ID（枚举见附录 C），例如 `["convert"]` 表示接管格式转换。
- 宿主在对应功能被调用时，优先路由到声明该功能且已启用/运行中的功能插件；未安装插件时使用宿主内置实现（若有）。
- 多个插件声明同一功能 ID：按启用优先级（用户可设置）选定一个，其余禁用并提示冲突。
- 音源插件不得声明 `functions`（校验失败 `1041`）；功能插件必须至少声明 `functions` 或 `sidebar` 之一（否则没有入口，校验失败）。

#### 6.4.10 `update`（更新 API 地址）

- 用于宿主检查/拉取插件新版本。
- GitHub 仓库填写仓库的 `releases/latest` API 地址，如 `https://api.github.com/repos/<owner>/<repo>/releases/latest`。
- 也支持自定义更新接口（返回 JSON），协议见 6.5；宿主以 `version` 与接口返回的版本比较，不信任接口描述。
- 不声明 `update` 的插件只能手动升级（导入新 `.rdp`）。

#### 6.4.11 `sidebar`（侧边栏与主界面）

- `false`：不占用侧边栏（音源插件必须 `false` 或省略）。
- `true`：占用侧边栏，点击打开插件主界面（`ui.panel` 或 `main.html`）。
- 对象形式（建议扩展）：

```json
"sidebar": { "enabled": true, "title": "示例工具", "icon": "icon.png", "order": 50 }
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `enabled` | boolean | 是否显示入口 |
| `title` | string | 入口显示名，默认取 `name` |
| `icon` | string | 入口图标，默认取 `icon` |
| `order` | number | 排序值，越小越靠上；相同按名称排序 |

#### 6.4.12 `ui`（界面入口，建议扩展）

| 字段 | 说明 |
| --- | --- |
| `panel` | 主界面 HTML 路径（相对包根），如 `web/panel.html`；缺省时宿主尝试 `main.html` |
| `settings` | 自定义设置页 HTML（相对包根）；缺省时宿主用声明式设置页（第 7 章） |
| `login` | 登录页 HTML（相对包根）；音源插件提供登录能力时建议声明，宿主在插件页提供“登录”入口 |

#### 6.4.13 `limits`（资源限制，建议扩展）

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `max_concurrency` | integer | 4 | 插件同时处理宿主请求的最大并发（pluginapi 与 dispatch 共用） |
| `qps` | integer | 10 | 插件对宿主请求的每秒配额；超限返回 `1014` |

#### 6.4.14 `icon`（图标）

- 包根的文件名，支持 `.ico`、`.png`、`.gif`、`.jpg`。
- 推荐 256×256 PNG（透明底），≤ 1 MB；列表/侧边栏使用 32×32 缩略图，由宿主按需缩放。

#### 6.4.15 `sec` / `secsha`（加密与密码校验）

- `sec` 是**随包公开的随机盐**，不是密码；密码模式下的校验关系为 `secsha = SHA-256(密码原文 + sec)`。
- 加密包只把 `plugindefine.json`、`icon` 与 `payload.rdpenc` 放在明文层，其余文件整体加密（见 2.4）。
- 导入时用户输入密钥，宿主按 `SHA-256(输入 + sec) == secsha` 校验后解密；密码不落盘（2.4 规则 4）。
- 旧草案的 `sec: true` 只做 `main` 完整性校验（`secsha` = main 的 SHA-256），仅过渡兼容；新插件请使用字符串 `sec` 的密码模式。

### 6.5 更新接口协议

`update` URL 返回以下两种格式之一：

**A. GitHub Releases API（兼容）**

```json
{
  "tag_name": "v1.1.0",
  "name": "1.1.0",
  "body": "更新说明",
  "assets": [
    { "name": "com.example.music-1.1.0.rdp", "browser_download_url": "https://example.com/...rdp", "size": 123456 }
  ]
}
```

宿主规则：版本取 `tag_name`（去掉前缀 `v`）并与 `version` 比较；下载地址选文件名匹配 `<pakagename>-*.rdp` 的资源，找不到时选任意 `.rdp` 资源。

**B. 自定义 JSON**

```json
{
  "version": "1.1.0",
  "download": "https://example.com/com.example.music-1.1.0.rdp",
  "sha256": "可选：下载文件的 SHA-256（小写 hex）",
  "notes": "更新说明",
  "min_host_version": "1.0.0"
}
```

宿主规则：`version` 必须高于当前版本；`download` 必须为 `https`（本地回环允许 `http`）；若提供 `sha256` 则下载后校验，校验失败 `1043`；下载的包仍需通过 2.6 的全部校验。

### 6.6 校验规则（导入/加载时）

| 规则 | 错误码 |
| --- | --- |
| 包根存在 `plugindefine.json` 且为合法 JSON | `1041` |
| `name` 非空、1–64 字符 | `1041` |
| `pakagename` 符合语法、不与已安装冲突（或可升级） | `1041` / `1044` |
| `version` 为合法语义化版本 | `1041` |
| `api_version` 与宿主兼容（默认 `"1"`） | `1045` |
| `min_host_version` ≤ 宿主版本 | `1045` |
| `sec` 为字符串时 `secsha` 为 64 位小写 hex，且可由用户密码校验通过（`SHA-256(密码 + sec)`） | `1041` / `1043` |
| `sec` 为字符串时存在 `payload.rdpenc`，且明文条目只有 `plugindefine.json` / `icon` / `payload.rdpenc` | `1042` |
| 旧 boolean `true` 时 `secsha` 为 `main.<ext>` 的 SHA-256 | `1041` / `1043` |
| 音源插件：`platform` 非空、`musicversion` 合法、未声明 `functions` / `sidebar=true` / `ui` | `1041` |
| 功能插件：未声明 `platform`、`musicversion`；至少声明 `functions` 或 `sidebar` | `1041` |
| `op` 项为合法字符串、不重复（重复项忽略并告警） | `1041` |
| `access` 项为合法权限枚举（未知权限拒绝安装或告警，建议拒绝） | `1041` |
| `settings` 每个键都有对应 `settings/<key>.json` 定义文件 | `1041` |
| `icon` / `ui.*` 指向的文件存在于包内 | `1041` |
| `main.<ext>` 存在且运行时可满足（如系统无 Python/Java） | `1046` |

---

## 7. settings 设置项

*设置项以（设置项）.json 存储于 settings 文件夹。*

### 7.1 设置项定义文件

包内 `settings/<key>.json` 描述一个设置项；`plugindefine.json` 的 `settings` 数组列出键名。

```json
// settings/qps.json
{
  "key": "qps",
  "label": "限流 QPS",
  "type": "int",
  "min": 1,
  "max": 30,
  "default": 6,
  "hint": "每秒最多发出多少请求（避免平台风控）"
}
```

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `key` | string | 是 | 设置键，必须与文件名一致（`settings/qps.json` → `qps`） |
| `label` | string | 是 | 宿主设置页展示名 |
| `type` | string | 是 | `bool` / `int` / `float` / `string` / `enum` / `path` / `secret` |
| `default` | any | 是 | 默认值（未保存过时使用） |
| `min` / `max` | number | 否 | `int` / `float` 的取值范围，宿主保存时钳制 |
| `options` | array | `enum` 时必需 | 枚举项：`[{ "value": "a", "label": "选项 A" }]` 或字符串数组 |
| `hint` | string | 否 | 帮助文字 |
| `advanced` | boolean | 否 | 是否折叠进“高级设置”，默认 false |
| `requires_restart` | boolean | 否 | 修改后是否提示重启插件，默认 false |
| `secret` | boolean | 否 | 值是否需要打码显示（如 Token）；对应 `type: "secret"` |
| `placeholder` | string | 否 | 输入框占位文字 |

### 7.2 设置类型与宿主渲染

| `type` | 控件 | 保存值 |
| --- | --- | --- |
| `bool` | 开关 | boolean |
| `int` | 数字输入（整数，`step=1`） | number（整数） |
| `float` | 数字输入 | number |
| `string` | 文本框 | string |
| `enum` | 下拉选择 | string（或数字，按 options） |
| `path` | 路径选择（目录/文件，可由宿主提供选择按钮） | string |
| `secret` | 密码框（打码） | string |

> 落地注意：过渡版宿主设置页曾把所有设置项都渲染为数字输入，重构后必须按 `type` 渲染；`string`/`path`/`secret` 类设置需插件确认可编辑，否则应放到插件自定义设置页（`ui.settings`）。

### 7.3 设置值存储与读取

| 项 | 说明 |
| --- | --- |
| 存储位置 | 宿主 `settings.json`：`plugin_settings[pakagename][key] = value` |
| 默认值 | `settings/<key>.json` 的 `default`；`settings.json` 无值时生效 |
| 下发方式 | 插件注册（8.4）的响应中 `settings` 字段携带全部当前值 |
| 修改 | 宿主设置页保存 → 写 `settings.json` → 通过 `DISPATCH settings_changed` 通知插件（可选，`requires_restart` 时提示重启） |
| 迁移 | 新增键取默认值；删除键保留但不再展示（可清理）；类型变化的键按新默认值重置 |

### 7.4 插件侧读取

```python
# 注册时拿到 settings
session = register(...)
qps = session["settings"].get("qps", 6)
```

插件不得直接读写宿主 `settings.json`；需要运行时改自己的配置时，写 `RAD_PLUGIN_DATA_DIR` 下的私有文件，或通过 `settings_changed` 事件更新内存。

---

## 8. pluginapi 服务

### 8.1 定义

`pluginapi` 是宿主提供的**独立本地服务**，是插件与宿主之间唯一的数据通道。对插件而言，它就是一个监听回环地址的 HTTP/JSON 服务。

| 项目 | 规定 |
| --- | --- |
| 监听地址 | `127.0.0.1`（绑定回环，不得监听 `0.0.0.0`/局域网） |
| 默认端口 | `8730`；配置项 `settings.json → pluginapi.port`，命令行 `--pluginapi-port`；被占用时宿主自动递增并写回配置 |
| 协议 | HTTP/1.1，`Content-Type: application/json; charset=utf-8`，`Connection: close` |
| 路径前缀 | `/v1/` |
| 鉴权 | 每插件每会话一个 token（环境变量下发），请求必须携带 |
| 并发 | 每插件受 `limits.max_concurrency` / `limits.qps` 限制，超限 `1014` |
| 实现形态 | 宿主进程内**独立线程**：一个 HTTP 监听线程 + 一组工作线程，不占用宿主主循环；线程中**不执行插件代码**，只做鉴权、校验、转发、限流与错误包装 |
| 隔离边界 | 插件 = 独立进程（第一层隔离，崩溃/死循环不波及宿主）；pluginapi = 宿主内独立线程（第二层隔离，转发层异常、超时、协议错误不会让宿主崩溃，也不阻塞 UI/播放/扫描线程） |
| 监督与恢复 | 监听线程由宿主监督，异常退出自动重建；重建期间请求返回 `1010`，已注册插件重新注册后恢复 |
| 日志 | 调用与错误写宿主日志；不记录 Token、用户密码与用户凭据明文 |

**为什么用独立线程（而不是宿主主循环）**

- 插件请求的解析、等待下游进程、超时与错误处理都可能耗时或抛异常；放进宿主主循环会卡界面，异常会拖垮宿主。
- `pluginapi` 线程与宿主业务线程之间只通过队列/回调交互；插件崩溃、未响应被转换为错误码返回调用方，宿主继续运行。
- 线程内每个请求都有超时（8.10）与异常边界（未捕获异常统一转 `1050`），任何单个请求失败都不会结束线程。
- 进程级隔离仍在：插件本体在单独进程中运行（5.3），插件自己的死循环/内存问题由操作系统回收，宿主只负责标记 crashed 或按策略重启。

### 8.2 报文格式

**请求 envelope（插件 → pluginapi）**

```json
{
  "api_version": "1",
  "id": "req-9f2c1a",
  "session": "sess-7f3a9c",
  "service": "GET",
  "op": "music",
  "params": { "action": "get", "sha": "..." }
}
```

**响应 envelope（pluginapi → 插件）**

```json
{
  "api_version": "1",
  "id": "req-9f2c1a",
  "code": 0,
  "message": "ok",
  "data": { }
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `api_version` | string | 固定 `"1"`；不匹配返回 `1045` |
| `id` | string | 请求 ID（建议 UUID/随机串），响应原样带回，用于并发匹配 |
| `session` | string | 注册后获得；`register` 接口不需要 |
| `service` | string | 服务名：`GET` / `ACCESS` / `UPLOAD` / `DOWNLOAD` / `UPDATE` / `PUSH` / `NOTICE` / `OPEN` / `RUN` |
| `op` | string | 服务内的操作名（如 `GET` 的 `music`/`lyrics`/`pics`/`userdata`） |
| `params` | object | 服务参数，见 8.6 |
| `code`/`message`/`data` | — | 统一响应结构，错误码见附录 B |

### 8.3 鉴权

- 宿主启动插件进程时生成 32 字节随机 token，写入环境变量 `RAD_PLUGINAPI_TOKEN`。
- 插件所有请求以 `Authorization: Bearer <token>` 或 envelope 的 `token` 字段携带；两者都提供时以 Header 为准。
- token 与 `pakagename`、会话绑定：注册成功后 token 绑定该会话；插件重启由宿主重新生成。
- 鉴权失败返回 `1051`；会话失效返回 `1052`。pluginapi **不**向未注册会话提供任何数据（`register` 除外）。

### 8.4 会话：注册、心跳、注销

**注册** `POST /v1/register`

```json
{
  "api_version": "1",
  "pakagename": "com.example.music",
  "pid": 12345,
  "callback": "http://127.0.0.1:41000/dispatch",
  "runtime": { "language": "python", "version": "3.11" },
  "token": "<RAD_PLUGINAPI_TOKEN>"
}
```

响应：

```json
{
  "api_version": "1",
  "code": 0,
  "message": "ok",
  "data": {
    "session": "sess-7f3a9c",
    "host_version": "1.2.0",
    "api_version": "1",
    "permissions": ["network", "account", "library_read"],
    "settings": { "qps": 6, "timeout_seconds": 20 },
    "ui": { "sidebar": false, "panel": null },
    "dirs": { "plugin": "...", "data": "..." }
  }
}
```

规则：

- 宿主校验 `pakagename` 与 `token`（token 是该次进程启动时分配的），不匹配 `1051`。
- `callback` 必须是 `http://127.0.0.1:<port>/...` 或 `http://localhost:<port>/...`；宿主校验后保存，用于 8.7 dispatch。
- 同一 `pakagename` 重复注册：以最新会话替换旧会话，旧会话之后请求返回 `1052`。
- 注册成功后宿主把该插件置为「运行中」，并记录 `host_version`。

**心跳** `POST /v1/ping`：`{ "session": "..." }` → `{"code":0}`；建议每 10 秒一次。宿主 30 秒未收到心跳标记插件未响应（12.5）。

**注销** `POST /v1/unregister`：`{ "session": "..." }` → 宿主清理会话；插件退出前调用（可选，宿主退出/强杀时也会清理）。

### 8.5 服务总表

| `service` | 用途 | 需要的 `access` 权限 | 详细 |
| --- | --- | --- | --- |
| `GET` | 读取宿主数据（音乐、歌词、图片、用户数据） | `library_read` / `userdata` 等（按 op） | 8.6.1 |
| `ACCESS` | 请求/检查权限 | 无（任何插件可请求） | 8.6.2 |
| `UPLOAD` | 请求用户选择文件上传 | `upload` | 8.6.3 |
| `DOWNLOAD` | 调用宿主下载功能 | `download` | 8.6.4 |
| `UPDATE` | 请求更新服务 | `update` | 8.6.5 |
| `PUSH` | 向宿主传入数据 | 按 `type` 要求（如 `library_write`） | 8.6.6 |
| `NOTICE` | 公告、提示框、消息提示 | `notify` | 8.6.7 |
| `OPEN` | 打开网页 | `open_url` | 8.6.8 |
| `RUN` | 执行 shell 命令（严格权限） | `shell` | 8.6.9 |
| `DISPATCH`（反向） | 宿主调用插件 op | — | 8.7 |

### 8.6 服务详解

#### 8.6.1 `GET`（读取宿主数据）

`op` 取值：`music` / `lyrics` / `pics` / `userdata`。所有 `GET` 操作**只读**，不得改变宿主状态。

**GET music**

| `params.action` | 参数 | 返回 `data` |
| --- | --- | --- |
| `get` | `sha` 或 `source` + `item_id` | 曲目对象（`BaseInfo`，见 9.0） |
| `status` | — | `{ "state": "idle|playing|paused", "sha", "position_ms", "duration_ms", "volume", "quality": {...} }` |
| `search` | `keyword`、`type`（可选）、`page`、`page_size` | 宿主聚合搜索结果（只读；`library_read`） |

**GET lyrics**：`{ "sha" }` 或 `{ "source", "item_id" }` → `{ "lyric", "format", "timed", "offset_ms", "source" }`；无歌词返回 `1015`，`data` 中给 `{ "lyric": null }`。

**GET pics**：`{ "sha" }` 或 `{ "source", "item_id" }`、`size`（如 `300`）→ `{ "url", "path" }`（`path` 为宿主缓存路径，可能为空）。

**GET userdata**：`{ "kind": "favorites|playlists|history|settings|play_stats", "key": "可选" }` → 对应数据；写操作见 `PUSH`。

#### 8.6.2 `ACCESS`（请求通过权限）

- `params`：`{ "permission": "account", "reason": "登录后可获取会员音质" }`
- 返回：`{ "granted": true, "mode": "always|session|denied" }`
- 宿主首次请求时弹窗让用户确认；结果持久化到 `settings.json → plugin_permissions[pakagename][permission]`（`session` 不持久化）。
- 未在 `access` 中声明的权限，返回 `granted = false` 并附 `1053`（或 `code=0, granted=false`，由宿主 UI 提示）。
- 需要权限的服务若未获授权：返回 `1053`。

#### 8.6.3 `UPLOAD`（向宿主请求用户上传）

- `params`：`{ "accept": ["audio/*", ".mp3"], "multiple": true, "purpose": "选择本地音频导入" }`
- 返回：`{ "files": [{ "path": "...", "name": "a.mp3", "size": 123, "mime": "audio/mpeg" }] }`
- 宿主打开系统文件选择器；用户取消返回 `{ "files": [] }`。
- 无界面环境（服务器模式）返回 `1054`。

#### 8.6.4 `DOWNLOAD`（调用宿主 download 功能）

- 创建任务：`{ "source": "example", "item_id": "...", "quality": "lossless", "filename": "可选", "target_dir": "可选", "metadata": { "name": "...", "author": "..." } }` → `{ "task_id": "..." }`
- 查询进度：`{ "action": "status", "task_id": "..." }` → `{ "task_id", "state": "queued|downloading|done|failed", "progress": 0-100, "path", "error" }`
- 取消：`{ "action": "cancel", "task_id": "..." }`。
- 宿主负责路径、并发、校验（sha）、空间检查；插件不直接写宿主曲库目录。

#### 8.6.5 `UPDATE`（请求更新服务）

- `params`：`{ "action": "check", "target": "self", "url": "可选：覆盖 update 字段" }`
- 返回：`{ "available": true, "current_version": "1.0.0", "version": "1.1.0", "download_url": "...", "notes": "...", "sha256": "..." }`
- `action: "apply"` 由宿主下载并安装（等价于宿主 `POST /music/plugins/<pakagename>/update/apply`），返回安装结果。
- 插件不得自行下载宿主升级包；宿主自身更新由宿主界面/设置触发。

#### 8.6.6 `PUSH`（向宿主传入数据）

- `params`：`{ "type": "<类型>", "payload": { }, "idempotency_key": "可选" }`
- 返回：`{ "accepted": true, "id": "可选" }`

| `type` | 说明 | 需要的权限 |
| --- | --- | --- |
| `playlist.import` | 导入歌单：`payload = { "name", "description", "pic", "tracks": [{ "title", "artists", "album", "duration", "source", "item_id" }] }` | `library_write` |
| `track.import` | 导入单曲（同上单曲字段） | `library_write` |
| `library.changed` | 通知宿主曲库数据有变（宿主刷新） | `library_write` |
| `player.command` | 控制播放：`payload = { "command": "play|pause|next|prev|seek", "position_ms" }` | `player` |
| `menu.items` | 向宿主注册菜单项：`payload = { "items": [{ "id", "label", "icon" }] }` | `ui` |
| `log` | 写插件日志：`payload = { "level", "message" }` | 无 |

- 宿主对 `type` 不认识时返回 `1012`；对 payload 非法返回 `1007`。
- `PUSH` 必须幂等：携带 `idempotency_key` 的重复推送宿主只处理一次。

#### 8.6.7 `NOTICE`（公告、提示框、消息提示）

- `params`：`{ "level": "info|success|warning|error", "title": "可选", "message": "必填", "timeout_ms": 5000, "actions": [{ "label": "查看", "url": "https://..." }] }`
- 返回：`{ "shown": true }`
- 宿主以消息提示（toast）或对话框展示；`level=error` 且 `actions` 含按钮时可用对话框。
- 插件不得用它做高频刷屏（宿主可限频）。

#### 8.6.8 `OPEN`（打开网页）

- `params`：`{ "url": "https://example.com/login", "target": "browser|internal" }`
- 返回：`{ "opened": true }`
- 仅允许 `http` / `https` / `mailto`；`javascript:`、`data:`、`file:` 一律拒绝（`1007`）。
- `target=internal` 表示宿主内置浏览器/弹窗打开，缺省走系统默认浏览器。

#### 8.6.9 `RUN`（执行 shell 命令，需严格权限管理）

- `params`：`{ "command": "ffmpeg", "args": ["-version"], "cwd": "可选（相对插件目录）", "timeout_ms": 30000, "capture": true }`
- 返回：`{ "exit_code": 0, "stdout": "...", "stderr": "...", "timed_out": false }`
- 约束（宿主强制）：
  1. 必须声明 `access: ["shell"]`；
  2. 首次使用弹窗授权，并可配置“每次确认/始终允许”；
  3. 不做 shell 解释：`command` + `args` 直接 `exec`，不拼接字符串、不经过 `/bin/sh`；
  4. `command` 为相对路径时只能指向插件目录内可执行文件；绝对路径与系统命令（如 `python`、`java`、`ffmpeg`）需用户授权后放行；
  5. 超时（默认 30 秒，最大 300 秒）强杀进程树；stdout/stderr 截断到各 1 MB；
  6. 输出写入宿主审计日志（命令、参数、退出码，不含敏感环境变量）。
- 未声明 `shell` 时调用返回 `1053`。

### 8.7 宿主 → 插件 `DISPATCH`

宿主调用插件 `op` 时，pluginapi 把请求转发到插件注册的 `callback`：

```http
POST http://127.0.0.1:<插件端口>/dispatch
Content-Type: application/json

{
  "api_version": "1",
  "id": "req-123",
  "service": "DISPATCH",
  "op": "search",
  "params": { "keyword": "晴天", "page": 1, "page_size": 20 },
  "session": "sess-7f3a9c"
}
```

插件响应同样的 envelope（`code/message/data`）。规则：

- 宿主只向注册过的 `callback` 发送请求（禁止 SSRF）；
- 未声明的 `op` 宿主侧直接返回 `1012`，不会 dispatch；
- 单个 dispatch 超时按 op 设定（见 8.10），超时返回 `1010`；
- 插件返回非 JSON / envelope 非法 → `1050`；
- 插件可在 `callback` 中实现 `shutdown` op 用于优雅退出（宿主停止插件时先发 `DISPATCH shutdown`）。

### 8.8 宿主调用插件的内置 op（框架）

| `op` | 用途 |
| --- | --- |
| `search` / `get_song` / `get_url` / `get_qualities` / `get_lyric` / `get_pic` | 音源基础能力（第 9 章） |
| `get_playlist` / `search_playlist` / `get_album` / `search_album` / `get_artist` / `search_artist` | 歌单/专辑/歌手（第 9 章） |
| `search_mv` / `get_mv` | MV 搜索与打开（9.8） |
| `check_login` / `login_qr_start` / `login_qr_check` / `login_cookie` / `login_phone` / `logout` / `export_cookie` | 账号与登录（9.9） |
| `settings` | 可选：插件返回设置页数据（动态 schema/登录态）；声明式设置无需实现 |
| `shutdown` | 宿主停止插件前调用（可选；插件也需处理进程信号） |
| `ping` | 健康检查（宿主探活；插件返回 `{ "ok": true }`） |

### 8.9 插件 UI 与 `pluginapi.js`

- 插件界面（`web/` 或 `main.html`）由宿主以 iframe 托管，iframe 加载完成后宿主注入 `pluginapi.js`：
  - `pluginapi.call(service, op, params)` → `Promise<data>`（内部转 `/v1/call` 并带会话 token）；
  - `pluginapi.onDispatch = async (op, params) => data`：宿主事件/调用入口；
  - `pluginapi.notice({ level, message })`、`pluginapi.open(url)` 等便捷方法（分别对应 `NOTICE` / `OPEN`）。
- iframe 与宿主页面**不同源**（插件资源由宿主以隔离域托管），通信只通过 `postMessage` 桥，插件页面不接触宿主 DOM 与脚本上下文。
- 面板内资源路径相对插件根目录解析；`ui.panel` 缺省 `main.html`。
- 禁止在面板里直接 `fetch` 宿主内部接口；需要数据一律用 `pluginapi.call`。

### 8.10 超时、限流与错误

| 场景 | 超时 |
| --- | --- |
| 插件 → pluginapi 普通服务（`GET`/`ACCESS`/`NOTICE` 等） | 5 秒 |
| `UPLOAD` / `RUN` | `RUN` 按 `timeout_ms`（默认 30s，上限 300s）；`UPLOAD` 不超时（用户操作） |
| `DOWNLOAD` 创建/查询 | 30 秒 |
| `UPDATE` 检查 | 30 秒 |
| 宿主 → 插件 `search` / `get_song` / `get_url` / `get_*` | 15 秒 |
| 宿主 → 插件 `get_playlist` / `get_album` / `search_artist` 等重操作 | 180 秒 |
| 宿主 → 插件 `ping` / `shutdown` | 2 秒 |

- 插件侧超时：宿主返回 `1010`，插件应自行终止对应平台请求。
- 限流：每插件 `limits.qps` 与 `max_concurrency` 由 pluginapi 计数，超限 `1014`。
- 错误映射：插件返回的 `code` 若为 `1001–1032` 原样透传；未知 code 视为 `1011`，`message` 空时补“插件请求失败: <op>”。

---

## 9. 宿主与插件的 op 契约

### 9.0 通用约定

- 所有 `op` 的 `params` 为 JSON 对象；未知字段忽略，缺失必填字段返回 `1007`（`InvalidMetadata`），并给出可读的 `message`。
- `data` 为对象（个别 op 允许数组/字符串，见各小节）；`code != 0` 时可无 `data`。
- **`BaseInfo`（曲目对象）**：

```json
{
  "platform": "example",
  "version": "1.0.0",
  "location": "https://cdn.example.com/song/123.mp3",
  "sha": "64位小写hex，内容哈希；缺失时宿主按 platform:item_id 计算占位值",
  "name": "歌曲名",
  "author": "歌手",
  "pic": "https://.../cover.jpg",
  "secret": 0,
  "quality": { "quality_id": "lossless", "level": "lossless", "codec": "flac", "bitrate": 999, "sample_rate": 44100, "bit_depth": 16, "lossless": true },
  "album": "专辑名",
  "duration_seconds": 240,
  "track_no": 1,
  "item_id": "平台内 ID"
}
```

- **搜索条目（SearchItem）**：在 `BaseInfo` 基础上增加 `available`（boolean）、`reason`（不可用原因）、`qualities`（该源支持音质列表）、`quality`（最高可用音质）；`duration_seconds` 缺失时兼容 `duration`（>1000 视为毫秒）。
- 时间：秒为单位的浮点数（`duration_seconds`）；时间戳用 ISO-8601（`expires_at`）。
- 折叠键：`group_key = normalize(title) + "|" + normalize(主作者) + "|" + round(duration)`；`normalize` = 小写、全角转半角、去首尾/连续空白、去非字母数字与汉字、去括号内容；时长 ±3 秒视为同曲。

### 9.1 `search`（搜索）

**params**

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `keyword` | string | 是 | 关键词（不得为空） |
| `page` | integer | 否 | 页码，从 1 开始，默认 1 |
| `page_size` | integer | 否 | 每页条数，默认 20，上限 100 |
| `type` | string | 否 | `song`（默认）/ `album` / `artist` / `playlist` / `mv`；音源可只支持子集，不支持时报 `1012` |
| `quality_min` | string | 否 | 最低音质等级（归一化 `low/medium/high/lossless/hires`），宿主可按需过滤 |

**data**

```json
{
  "items": [
    {
      "id": "123456",
      "title": "歌曲名",
      "artists": ["歌手"],
      "album": "专辑",
      "duration_seconds": 240,
      "pic": "https://.../cover.jpg",
      "available": true,
      "reason": null,
      "quality": { "quality_id": "lossless", "level": "lossless", "codec": "flac", "bitrate": 999, "lossless": true },
      "qualities": [ { "quality_id": "standard", "level": "low", "codec": "mp3", "bitrate": 128, "lossless": false } ]
    }
  ],
  "has_more": false
}
```

- 兼容别名：返回数组本身，或 `{ "songs": [...] }` / `{ "results": [...] }`；宿主优先取 `items`。
- 每个源条目用 `quality`（最高可用）+ `qualities`（全部可用）表达，**不得**把同一源不同音质拆成多条。

### 9.2 `get_song`（取元数据）

- `params`：`{ "id": "<item_id>" }`
- `data`：`BaseInfo`，或 `{ "song": BaseInfo }`（宿主两种都接受）。
- 元数据应完整（名称、作者、专辑、时长、封面、音质）；缺失字段由宿主用搜索条目兜底。

### 9.3 `get_url`（取播放地址）

- `params`：`{ "id": "<item_id>", "quality": "可选" }`
  - `quality` 可传平台 `quality_id`（如 `lossless`）或归一化 level；缺省取最高可用。
- `data`：字符串（播放地址），或 `{ "url": "...", "location": "...", "quality": {...}, "expires_at": "ISO-8601", "downgraded": true }`
- 规则：
  1. 返回地址必须可被宿主直接播放（或经插件本地媒体代理转发，见下）；
  2. 实际音质可能与请求不同，必须在 `quality` 中**回传真实音质**，降级时给 `downgraded: true`；
  3. 地址有效期尽量回传 `expires_at`；宿主缓存不超过有效期；
  4. 需要鉴权的地址由插件自行处理（如带签名/Referer），不得把用户 Cookie 放到 URL 中。
- 本地媒体代理：若平台音轨需要特殊请求头/分片，插件可在本地开代理（127.0.0.1 随机端口），把代理地址作为 `url` 返回，并在退出时关闭；代理只服务宿主，不对外监听。

### 9.4 `get_qualities`（曲目可用音质）

- `params`：`{ "id": "<item_id>" }`
- `data`：`{ "qualities": [ { "quality_id", "label", "level", "codec", "bitrate", "sample_rate", "bit_depth", "channels", "lossless", "available": true, "reason": null } ] }`
- 音质定义来自插件 `musicversion`，不得运行时编造；账号不可用的音质也列出并标 `available: false` + `reason`（如“需要会员”）。

### 9.5 `get_lyric`（歌词）

- `params`：`{ "id": "<item_id>" }`
- `data`：字符串（LRC 文本）或对象：

```json
{
  "format": "lrc",
  "timed": true,
  "offset_ms": 0,
  "lyric": "[00:12.34]...",
  "lines": [ { "time_ms": 12340, "text": "...", "tr": null, "roma": null } ]
}
```

- 宿主优先使用 `lines`（结构化），其次 `lyric`/`lrc` 字符串（按 LRC 解析）。
- 无歌词返回 `1015`（非致命）；不要返回空字符串冒充成功。

### 9.6 `get_pic`（封面）

- `params`：`{ "id": "...", "item_id": "可选", "size": "可选（如 300）" }`
- `data`：字符串 URL 或 `{ "url": "...", "pic": "..." }`。
- 宿主会下载并缓存封面（失败退回远程 URL）。

### 9.7 歌单 / 专辑 / 歌手

| op | params | data |
| --- | --- | --- |
| `get_playlist` | `{ "id": "歌单ID或URL", "limit": 可选 }` | `{ "name", "description", "pic", "tracks": [SearchItem...] }` |
| `get_album` | `{ "id": "专辑ID" }` | `{ "name", "artist", "pic", "year", "tracks": [SearchItem...] }` |
| `get_artist` | `{ "id": "歌手ID", "song_limit": 可选, "album_limit": 可选 }` | `{ "id", "name", "alias", "pic", "hot_songs": [SearchItem...], "albums": [...] }` |
| `search_playlist` | `{ "keyword", "page", "page_size" }` | `{ "items": [{ "id", "name", "creator", "pic", "track_count" }] }` |
| `search_album` | `{ "keyword", "page", "page_size" }` | `{ "items": [{ "id", "name", "artist", "pic", "size", "year" }] }` |
| `search_artist` | `{ "keyword", "page", "page_size" }` | `{ "items": [{ "id", "name", "alias", "pic", "music_count" }] }` |

- `get_playlist` 的 `id` 支持平台 ID 或完整 URL（由插件解析）。
- 返回的 `tracks` 元素建议带 `id`/`item_id`、`title`/`name`、`artists`、`duration_seconds`、`available`。
- 重操作（`get_playlist`/`get_album`/`get_artist`）宿主超时放宽到 180 秒。

### 9.8 MV

| op | params | data |
| --- | --- | --- |
| `search_mv` | `{ "keyword", "page", "page_size" }` | `{ "items": [{ "id", "title", "artist", "cover", "duration_seconds", "resolutions": [...] }] }` |
| `get_mv` | `{ "id", "qn": 可选（清晰度） }` | `{ "url", "title", "artist", "cover", "duration_seconds", "quality", "resolutions": [{ "id", "label", "url", "width", "height" }] }` |

- MV 播放地址同样遵循“回传真实清晰度”的要求。
- 音源插件若不支持 MV，不要声明对应 op；宿主会自动选择支持 MV 的插件。

### 9.9 登录与账号

音源插件可声明下列 op 提供账号能力；宿主在插件页/登录页调用。

| op | params | data / 说明 |
| --- | --- | --- |
| `check_login` | `{ "refresh": 可选 }` | 登录态对象（见下） |
| `login_qr_start` | `{}` | `{ "key", "qr_url", "qr_image_url", "expires_in" }` |
| `login_qr_check` | `{ "key" }` | `{ "status": "waiting|scanned|expired|success", "hint", "login": {...} }` |
| `login_cookie` | `{ "cookie": "整行 Cookie 或关键字段" }` | 登录态对象；失败返回 `1007`/`1014` 并附原因 |
| `login_phone` | `{ "phone", "password" 或 "captcha", "country_code": 可选 }` | 登录态对象（部分平台不支持，失败时提示改用扫码） |
| `logout` | `{}` | `{ "logged_in": false }`；同时清空插件保存的凭据 |
| `export_cookie` | `{}` | `{ "cookie", "cookie_names", "cookie_source", "filename" }`（谨慎：需用户确认） |

**登录态对象（`login`）**：

```json
{
  "logged_in": true,
  "nickname": "用户昵称",
  "user_id": "123456",
  "vip": true,
  "vip_label": "会员",
  "cookie_present": true,
  "cookie_masked": "MUSIC_U=****",
  "hint": "登录后可解锁会员音质"
}
```

- 凭据（Cookie/Token）由插件自行保存（建议存 `RAD_PLUGIN_DATA_DIR` 或 `settings/`），不得通过 `PUSH`/面板接口回传宿主；宿主只展示 `cookie_masked`。
- 宿主 UI 依据 `check_login`/`settings` 返回的 `login` 展示账号卡片；扫码流程宿主轮询 `login_qr_check`（间隔 2 秒）。

### 9.10 `settings`（可选）

- `params`：`{ "refresh": true|false }`
- `data`：`{ "values": {...}, "login": {...}, "schema": 可选（动态覆盖声明式设置）, "login_page": "web/login.html", "settings_page": "web/settings.html", "version": 可选 }`
- 声明式设置（第 7 章）不需要实现本 op；插件需要动态设置/登录态时才实现。
- 宿主把 `values` 与 `settings.json` 中的值合并：宿主值优先，插件值作为补充/展示。

### 9.11 推荐类扩展 op

推荐类插件（如 `recommend`）声明以下扩展 op，宿主/界面通过 `DISPATCH` 调用：

| op | params | data |
| --- | --- | --- |
| `recommend_daily` | `{ "limit", "sources" 可选 }` | 统一推荐结果（见下） |
| `roam` | `{ "limit", "seed" 可选, "sources" }` | 同上 |
| `explore` | `{ "keyword" 可选, "mood" 可选, "limit", "sources" }` | 同上 |
| `similar` | `{ "artist" 或 "title", "limit", "sources" }` | 同上 |
| `mood` | `{ "mood": "chill|focus|energetic|nostalgia|fresh|happy|sad|sleep", "limit", "sources" }` | 同上 |
| `recommend_feed` | `{ "limit", "sources" }` | 同上（可带日内缓存） |
| `preferences_get` / `preferences_set` / `feedback` / `modes` | 见插件文档 | 偏好/反馈 |

统一推荐结果：

```json
{
  "mode": "daily",
  "items": [
    { "platform": "example", "item_id": "1", "sha": "...", "title": "...", "artists": ["..."], "album": "...", "duration_seconds": 240, "pic": "...", "available": true, "quality": {...}, "qualities": [...], "score": 82.5 }
  ],
  "count": 1,
  "seeds": [],
  "generated_at": "2026-12-12T03:00:00Z",
  "platforms": ["example"],
  "meta": {}
}
```

- 推荐插件可直接读取兄弟插件的 `plugindefine.json`，但**与其它插件/宿主的数据交换仍须经过 pluginapi**（可经宿主 `GET music/search` 聚合，或由宿主编排）；不得绕过 pluginapi 直连其它插件进程。

### 9.12 功能插件扩展 op 与代理

- 功能插件自定义 `op`（如 `convert`、`formats`、`status`、`install`、`cancel`、`settings`）用于代理宿主功能；命名建议 `<功能域>.<动作>`。
- `functions` 声明后，宿主在对应功能入口把请求路由给该插件（`DISPATCH`）。
- 示例：格式转换插件

| op | params | data |
| --- | --- | --- |
| `convert` | `{ "tracks": [{ "path", "title", "artist", "album", "sha" }], "format", "bitrate", "sample_rate", "channels", "out_dir", "name_template", "overwrite", "copy_tags", "copy_cover", "normalize", "gain_db" }` | `{ "job_id" }`（后台任务） |
| `status` | `{}` 或 `{ "job_id" }` | `{ "ready", "version", "job": { "items": [{ "state", "percent", "error" }] } }` |
| `formats` | `{}` | `{ "formats": ["mp3", "flac", ...] }` |
| `install` | `{ "mirror" 可选 }` | `{ "started": true }` |
| `cancel` | `{ "job_id" 可选 }` | `{ "cancelled": true }` |
| `settings` | `{}` | 插件设置/运行状态 |

- 宿主只把用户选择的本地文件路径交给**声明了 `functions: ["convert"]` 且已授权 `filesystem`** 的插件；插件不得自行扫描曲库。

### 9.13 op 与宿主调用点对照

| 宿主行为 | 调用的 op |
| --- | --- |
| 搜索歌曲/歌单/专辑/歌手/MV | `search` / `search_playlist` / `search_album` / `search_artist` / `search_mv` |
| 播放前取元数据 | `get_song` |
| 播放/下载取地址 | `get_url` |
| 音质选择面板 | `get_qualities` |
| 歌词面板 | `get_lyric` |
| 封面补齐 | `get_pic` |
| 歌单导入、专辑导入 | `get_playlist` / `get_album` |
| 歌手页 | `get_artist` |
| MV 打开 | `get_mv` |
| 账号/登录/设置页 | `check_login` / `login_*` / `settings` |
| 每日推荐/漫游等 | 推荐类扩展 op |
| 格式转换页 | `functions: ["convert"]` 对应 op |

---

## 10. 音质（`musicversion`）

### 10.1 归一化音质等级

宿主用统一等级比较不同平台的音质，**音质定义的唯一来源是插件的 `musicversion`**。

| `level` | 含义 | 排序 |
| --- | --- | --- |
| `unknown` | 未声明/无法判断 | 0（最低，不可比较） |
| `low` | 标准/流畅 | 1 |
| `medium` | 较高 | 2 |
| `high` | 极高/高品 | 3 |
| `lossless` | 无损（CD 级） | 4 |
| `hires` | Hi-Res（高解析） | 5 |

- 比较顺序：`level` → 采样率 → 位深 → 码率 → 编码；同 level 的可多条（如 Hi-Res 96kHz/192kHz）。
- 音源插件未声明 `musicversion` 时其曲目 level 记为 `unknown`（可播放但不可跨源比较）。

### 10.2 `quality_levels` 结构

```json
{
  "quality_levels": [
    {
      "id": "lossless",
      "label": "无损",
      "level": "lossless",
      "codec": "flac",
      "bitrate": 1411,
      "sample_rate": 44100,
      "bit_depth": 16,
      "channels": 2,
      "lossless": true
    }
  ]
}
```

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 是 | 平台音质 ID（插件内唯一），如 `standard`/`hires`/`a192` |
| `label` | string | 是 | 展示名，如“无损”“Hi-Res” |
| `level` | string | 是 | 归一化等级（10.1） |
| `codec` | string | 否 | 编码，如 `mp3`/`flac`/`aac`/`ec3` |
| `bitrate` | number | 否 | 码率（kbps） |
| `sample_rate` | number | 否 | 采样率（Hz） |
| `bit_depth` | number | 否 | 位深 |
| `channels` | number | 否 | 声道数 |
| `lossless` | boolean | 否 | 是否无损 |

### 10.3 音质协商

1. 宿主按用户偏好/设置请求目标音质（`quality` 可传 `quality_id` 或归一化 `level`）。
2. 插件校验目标音质是否在 `quality_levels` 中声明；未声明返回 `1021`（不支持）或 `1027`（未定义）。
3. 插件向平台请求，实际音质可能降级：`get_url` 必须回传真实 `quality`，并置 `downgraded`。
4. 降级策略由插件决定：先尝试不高于目标的最高可用音质；可向上兜底时回传真实音质。
5. 宿主展示以插件回传的真实音质为准，不假设用户选择即实际获得。

### 10.4 示例

```json
"musicversion": {
  "quality_levels": [
    { "id": "standard", "label": "标准", "level": "low", "codec": "mp3", "bitrate": 128, "lossless": false },
    { "id": "hires", "label": "Hi-Res", "level": "hires", "codec": "flac", "bitrate": 1500, "sample_rate": 96000, "bit_depth": 24, "lossless": true }
  ]
}
```

---

## 11. 权限与安全

### 11.1 `access` 权限枚举

| 权限 | 含义 | 关联服务/能力 | 风险 |
| --- | --- | --- | --- |
| `network` | 允许插件进程访问互联网（音源平台 API） | 无（插件自行请求） | 中 |
| `account` | 访问/保存平台账号凭据，展示登录态 | `check_login` / `login_*` | 高 |
| `library_read` | 只读宿主曲库/播放状态 | `GET music` / `GET lyrics` / `GET pics` | 中 |
| `library_write` | 写入宿主曲库（导入歌曲、歌单、标记） | `PUSH library_write` | 高 |
| `userdata` | 读取用户数据（收藏/歌单/历史/偏好） | `GET userdata` | 中 |
| `filesystem` | 通过宿主读写用户文件（导入/导出/转码） | `UPLOAD` / `DOWNLOAD` / 功能插件转换 | 高 |
| `download` | 调用宿主下载功能 | `DOWNLOAD` | 中 |
| `upload` | 请求用户选择文件 | `UPLOAD` | 中 |
| `audio_dsp` | 接入宿主音频链（均衡器/音效） | 宿主 DSP 接口 | 中 |
| `ui` | 占用侧边栏/界面入口、注册菜单 | `sidebar` / `PUSH menu.items` | 低 |
| `notify` | 弹出公告/提示/消息 | `NOTICE` | 低 |
| `open_url` | 打开网页 | `OPEN` | 低 |
| `update` | 使用更新服务检查/安装插件更新 | `UPDATE` | 中 |
| `shell` | 执行本地命令 | `RUN` | 极高 |
| `player` | 控制宿主播放器 | `PUSH player.command` | 中 |

- 权限必须在 `access` 中声明；未声明的服务调用返回 `1053`。
- 未声明 `network` 时宿主可阻断插件进程的出站网络（实现方式：进程级限制或平台 API 白名单），HTML 插件默认不能直接发网络请求，只能走 pluginapi。
- 未知权限项：拒绝安装并提示（避免拼写错误导致误授权）。

### 11.2 授权流程

1. 插件首次调用受限服务时，宿主弹窗：插件名、请求的权限、用途（插件提供 `reason`）。
2. 用户选择：**仅本次**（`session`）/ **始终允许**（`always`）/ **拒绝**（`denied`）。
3. 授权结果写入 `settings.json → plugin_permissions[pakagename][permission]`；`session` 只在本次宿主进程内有效。
4. 插件升级新增权限时，旧授权不自动继承新增项，需重新申请。
5. 用户可在插件详情页随时撤销权限；撤销后调用返回 `1053`，已运行进程可继续运行但受限服务被阻断（建议提示重启插件）。

### 11.3 数据传输边界

- “不能直接和宿主进行数据传输”的具体含义：
  1. 插件不得读写宿主的数据库、配置文件、内部 HTTP 端口；
  2. 插件与宿主的信息交换只经 pluginapi 服务；
  3. 插件自己的界面只能通过 `pluginapi.js` 桥调用服务；
  4. 插件访问互联网（平台 API）不属于宿主数据传输，但必须声明 `network`，且不得把宿主数据转发到第三方（除用户明确发起的平台操作，如登录、搜索）。
- 宿主在每个接口上做权限校验，**不信任**插件声明的 `pakagename` 之外的任何身份信息。

### 11.4 安全要求（导入与运行）

| 场景 | 要求 |
| --- | --- |
| 导入 | 路径穿越、ZIP 炸弹、符号链接、超大文件校验（2.3/3.2）；密码校验（`SHA-256(密码 + sec)`）与 `payload.rdpenc` 解密校验（2.4） |
| 加密导入 | 密码只在导入会话内存中存在，不落盘、不写日志、不放进 URL；错误次数限流；解密在宿主侧完成，插件进程接触不到密码 |
| 进程 | 插件进程以当前用户身份运行（不额外提权）；宿主退出时清理；孤儿进程自退（5.3） |
| 文件 | 插件只能写 `RAD_PLUGIN_DATA_DIR` 与自身 `settings/`；写其它路径由宿主检测/告警 |
| 凭据 | 插件保存的 Cookie/Token 不得回传宿主或第三方；宿主日志脱敏 |
| 命令 | `RUN` 严格授权、不做 shell 拼接、超时强杀、审计日志 |
| 界面 | iframe 隔离，禁止顶层跳转、禁止访问宿主 DOM；外链只走 `OPEN` |
| 审计 | 导入/卸载/权限变更/`RUN` 调用写宿主审计日志（时间、插件、操作、结果） |

### 11.5 插件开发者安全清单

- [ ] 只申请真正需要的权限，`reason` 写清楚
- [ ] Cookie/Token 只存 `RAD_PLUGIN_DATA_DIR`，不写日志
- [ ] 加密包密码通过安全渠道告知用户；不使用弱密码；密码泄露后重新打包（生成新 `sec`/`secsha`）并通知用户升级
- [ ] 不用 `eval` 执行远程内容；不加载未校验的远程脚本
- [ ] 对外部输入（平台返回数据）做类型/长度校验再展示
- [ ] `RUN` 只执行必要命令，参数与路径白名单
- [ ] 处理宿主 `1010` 超时与 `1014` 限流，做退避重试
- [ ] 面板内不直接 `fetch` 宿主接口，统一走 `pluginapi.call`

---

## 12. 生命周期

### 12.1 状态机

```text
未安装 ──导入──► 已安装(禁用) ──启用──► 已启用 ──启动──► 运行中
   ▲                │                                        │
   │                │◄──────────────禁用/停止─────────────────┤
   │                │                                        │
   └────卸载────────┴───────────────崩溃/未响应◄──────────────┘
```

| 状态 | 含义 |
| --- | --- |
| 已安装（禁用） | 包已解包，`enabled = false`，不启动 |
| 已启用 | 允许启动，宿主启动时自动拉起 |
| 运行中 | 进程已注册 pluginapi，心跳正常 |
| 崩溃/未响应 | 进程异常退出或心跳超时；标记 `crashed`，可手动/自动重启 |
| 卸载中 | 停止进程、清理目录与会话 |

### 12.2 宿主启动顺序

1. 加载 `settings.json` 与插件注册表；
2. 启动 `pluginapi` 服务（宿主内独立线程 + 独立监听端口，绑定 127.0.0.1；监听失败时降级为无插件模式并提示）；
3. 扫描 `<曲库>/plugins/*/plugindefine.json`，校验并登记（不启动进程）；
4. 宿主界面就绪（服务端口先可用，避免插件拖慢启动）；
5. 按启用列表逐个启动插件进程：
   - 生成 token → 启动 `main.<ext>` → 等待 `register`（默认 15 秒）→ 成功则标记运行中；失败标记 crashed 并告警；
6. 启动完成后开始周期性心跳检查与更新检查。

### 12.3 运行中

- 心跳：插件每 10 秒 `POST /v1/ping`；宿主 30 秒无心跳判定未响应。
- 重操作（歌单/专辑/歌手）允许长时间执行，不因心跳暂停而中断（进程仍在运行即可）。
- 宿主 UI 显示插件状态：运行中 / 已停止 / 已崩溃（可重启）。

### 12.4 崩溃与未响应

1. 进程非 0 退出或心跳超时 → 标记 `crashed`，清理会话。
2. 宿主不影响其它插件与主功能；调用该插件的能力返回 `1013`。
3. 自动重启策略（默认关闭，可配置）：5 分钟内最多重启 3 次，指数退避；仍失败则保持 crashed 并提示用户。
4. 重启后重新生成 token，插件重新注册。
5. `pluginapi` 转发线程异常由宿主监督线程自动重建；重建期间插件请求返回 `1010`，宿主 UI/播放/扫描不受影响。

### 12.5 宿主重启 / 数据迁移

- 宿主正常重启（`/music/restart`、数据迁移）时：
  - 先通知插件 `DISPATCH shutdown`，等待 2 秒；
  - 未退出的插件可继续运行（新宿主实例会重新生成 token 并注册，旧会话失效）；
  - 若实现为“停止所有插件再重启”，需保证使用中的插件数据不丢（建议保留运行）。
- 数据迁移时，插件安装目录与 `plugin-data/` 一并迁移（或迁移后重新发现），避免重复安装。

### 12.6 宿主退出

1. 逐插件发送 `DISPATCH shutdown`（2 秒超时）；
2. 未退出则强制终止进程树；
3. 清理会话与临时文件；
4. 保存注册表与设置。

### 12.7 卸载清理

- 见 3.6；卸载后宿主刷新音源/功能入口，并清理 `plugin_permissions`（保留设置时只保留 `plugin_settings`）。

---

## 13. 版本与兼容

### 13.1 版本号

| 版本 | 例子 | 规则 |
| --- | --- | --- |
| 文档版本 | v2.1 | 本文档自身的版本，用于追溯规范变化 |
| 插件协议版本 `api_version` | `"1"` | 宿主与 pluginapi 的协议版本；不匹配拒绝加载（`1045`） |
| 插件版本 `version` | `1.0.0` | 插件自身版本，语义化版本；用于升级与更新检查 |
| 宿主版本 | `1.2.0` | `min_host_version` 校验依据 |

- 版本比较：`MAJOR` 不同则不兼容（除非声明兼容规则）；`MINOR`/`PATCH` 兼容。

### 13.2 兼容规则

1. `api_version` 匹配：宿主支持 `"1"`，插件声明其他版本拒绝导入（`1045`）。
2. `min_host_version`：插件要求的最低宿主版本，宿主低于该版本拒绝导入并提示升级宿主。
3. 字段兼容：新增字段必须可选（宿主缺省容错）；不得删除/改名字段，破坏性变更提升 `api_version`。
4. `op` 兼容：新增 op 向后兼容；删除/语义变更需提升 `api_version`。
5. 数据兼容：升级保留用户数据（3.5）；设置项新增取默认、删除忽略。
6. 多版本共存：同一 `pakagename` 同时只安装一个版本。

### 13.3 废弃策略

- 字段/op 标记 `deprecated` 后至少保留两个宿主 `MINOR` 版本，随后移除并提升协议版本。
- 旧插件通过 `api_version` 被拒绝时，宿主提示“插件需要更新，请导入新版本 .rdp”。

---

## 14. 宿主 HTTP API（插件管理）

### 14.1 统一响应

所有接口返回：

```json
{ "code": 0, "message": "ok", "data": { } }
```

- `code` 非 0 表示失败，`data` 可省略；HTTP 状态码仅表示传输层（通常 200）。
- 错误码见附录 B。

### 14.2 接口表

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/music/plugins/import` | 导入 `.rdp`（multipart：文件字段 `file`、加密包密码字段 `password`；桌面模式也可 JSON `{"path": "...", "password": "..."}`）。加密包缺少密码时返回 `1043` 且 `data.requires_password = true` |
| `GET` | `/music/plugins` | 插件列表 `{ total, plugins: [...] }` |
| `GET` | `/music/plugins/{pakagename}` | 插件详情（含清单、状态、权限、版本） |
| `POST` | `/music/plugins/{pakagename}/enabled` | 启用/禁用：`{ "enabled": true }` |
| `POST` | `/music/plugins/{pakagename}/restart` | 重启插件进程（可选） |
| `DELETE` | `/music/plugins/{pakagename}?keep_settings=true` | 卸载；`keep_settings` 保留设置与数据 |
| `POST` | `/music/plugins/{pakagename}/update/check` | 检查更新（可选 `{ "url" }` 覆盖） |
| `POST` | `/music/plugins/{pakagename}/update/apply` | 下载并安装更新 |
| `GET` | `/music/plugins/{pakagename}/settings` | 读取设置定义与当前值 |
| `POST` | `/music/plugins/{pakagename}/settings` | 保存设置：`{ "values": { } }` |
| `GET` | `/music/plugins/{pakagename}/panel` | 以 HTML 返回插件面板（iframe 用） |
| `GET` | `/music/plugins/{pakagename}/icon` | 返回插件图标 |
| `GET` | `/music/plugins/{pakagename}/permissions` | 读取已授权权限（可选） |
| `POST` | `/music/plugins/{pakagename}/permissions` | 修改权限授权（可选，`{ "permission", "mode" }`） |

### 14.3 导入示例

```bash
# 未加密包
curl -X POST http://127.0.0.1:8080/music/plugins/import \
  -F "file=@com.example.music-1.0.0.rdp"

# 加密包：附带作者提供的密码
curl -X POST http://127.0.0.1:8080/music/plugins/import \
  -F "file=@com.example.music-1.0.0.rdp" \
  -F "password=作者提供的密码"
```

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "pakagename": "com.example.music",
    "name": "示例音乐",
    "version": "1.0.0",
    "enabled": true,
    "started": true,
    "sec_mode": "password",
    "sec_verified": true
  }
}
```

失败示例 1（加密包未给密码，宿主应弹出密码输入框）：

```json
{
  "code": 1043,
  "message": "插件包已加密，请输入密钥",
  "data": { "requires_password": true, "pakagename": "com.example.music" }
}
```

失败示例 2（密码错误，可重试）：

```json
{
  "code": 1043,
  "message": "密钥校验失败：SHA-256(密码 + sec) 与 secsha 不一致",
  "data": { "requires_password": true, "remaining_attempts": 4 }
}
```

### 14.4 更新检查示例

```bash
curl -X POST http://127.0.0.1:8080/music/plugins/com.example.music/update/check
```

```json
{
  "code": 0,
  "data": {
    "available": true,
    "current_version": "1.0.0",
    "version": "1.1.0",
    "download_url": "https://example.com/com.example.music-1.1.0.rdp",
    "notes": "修复了搜索分页",
    "min_host_version": "1.0.0"
  }
}
```

### 14.5 面板托管

- `GET /music/plugins/{pakagename}/panel` 读取插件包内 `ui.panel`（缺省 `main.html`）并以 `text/html` 返回；
- 路径必须相对包根、禁止 `..` 与绝对路径；文件不存在返回 `1007` 并提示“插件包缺少面板文件”；
- 面板在 iframe 中加载，宿主注入 `pluginapi.js`（8.9）。

---

## 15. 示例

### 15.1 最小音源插件

**目录**

```text
com.example.music/
├── plugindefine.json
├── main.py
├── icon.png
├── settings/
│   └── qps.json
└── web/
    └── login.html        # 可选：登录页
```

**plugindefine.json**

```json
{
  "name": "示例音乐",
  "pakagename": "com.example.music",
  "api_version": "1",
  "version": "1.0.0",
  "developer": "Example",
  "op": ["search", "get_song", "get_url", "get_qualities", "get_lyric", "get_pic"],
  "platform": ["example"],
  "musicversion": {
    "quality_levels": [
      { "id": "standard", "label": "标准", "level": "low", "codec": "mp3", "bitrate": 128, "lossless": false },
      { "id": "lossless", "label": "无损", "level": "lossless", "codec": "flac", "bitrate": 999, "lossless": true }
    ]
  },
  "access": ["network", "account"],
  "settings": ["qps"],
  "sec": null,
  "icon": "icon.png",
  "sidebar": false
}
```

**settings/qps.json**

```json
{
  "key": "qps",
  "label": "请求频率（QPS）",
  "type": "int",
  "min": 1,
  "max": 20,
  "default": 5,
  "hint": "每秒最多请求平台接口的次数"
}
```

**main.py（骨架，含 pluginapi 注册与 dispatch）**

```python
#!/usr/bin/env python3
import json, os, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import Request, urlopen

API_URL = os.environ["RAD_PLUGINAPI_URL"]
TOKEN = os.environ["RAD_PLUGINAPI_TOKEN"]
PAKAGENAME = os.environ.get("RAD_PLUGIN_PAKAGENAME", "com.example.music")

session = None

def pluginapi_call(service, op, params):
    req = Request(
        API_URL + "/v1/call",
        data=json.dumps({
            "api_version": "1", "session": session, "id": "p-" + os.urandom(4).hex(),
            "service": service, "op": op, "params": params,
        }).encode(),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + TOKEN},
        method="POST",
    )
    with urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode())

def ping():
    body = json.dumps({"session": session}).encode()
    req = Request(API_URL + "/v1/ping", data=body, method="POST",
                  headers={"Content-Type": "application/json", "Authorization": "Bearer " + TOKEN})
    with urlopen(req, timeout=5) as resp:
        return json.loads(resp.read().decode())

def register():
    global session
    body = json.dumps({
        "api_version": "1", "pakagename": PAKAGENAME, "pid": os.getpid(),
        "callback": f"http://127.0.0.1:{PORT}/dispatch",
        "runtime": {"language": "python"},
        "token": TOKEN,
    }).encode()
    req = Request(API_URL + "/v1/register", data=body, method="POST",
                  headers={"Content-Type": "application/json"})
    with urlopen(req, timeout=10) as resp:
        data = json.loads(resp.read().decode())["data"]
    session = data["session"]
    return data

def handle(op, params):
    if op == "search":
        # TODO: 请求平台 API，返回归一化条目
        return {"code": 0, "data": {"items": [], "has_more": False}}
    if op == "get_song":
        return {"code": 1004, "message": "not found"}
    if op == "get_url":
        return {"code": 1004, "message": "not found"}
    if op == "get_qualities":
        return {"code": 0, "data": {"qualities": []}}
    if op == "get_lyric":
        return {"code": 1015, "message": "无歌词", "data": {"lyric": None}}
    if op == "get_pic":
        return {"code": 1004, "message": "not found"}
    if op == "shutdown":
        threading.Thread(target=lambda: os._exit(0), daemon=True).start()
        return {"code": 0, "data": {}}
    return {"code": 1012, "message": "unsupported op: " + op}

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass
    def do_POST(self):
        if self.path != "/dispatch":
            self.send_error(404); return
        length = int(self.headers.get("Content-Length", "0"))
        req = json.loads(self.rfile.read(length).decode())
        result = handle(req.get("op"), req.get("params") or {})
        payload = json.dumps({
            "api_version": "1", "id": req.get("id"),
            "code": result.get("code", 0),
            "message": result.get("message", "ok"),
            "data": result.get("data", {}),
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

if __name__ == "__main__":
    # 0 = 由系统分配随机端口；注册时把实际端口写进 callback
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    PORT = server.server_address[1]
    info = register()
    print("registered:", info.get("session"), flush=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    # 心跳：每 10 秒一次（宿主 30 秒收不到判定未响应）
    while True:
        try:
            ping()
            time.sleep(10)
        except Exception:
            time.sleep(2)
```

**打包**

```powershell
Compress-Archive -Path "com.example.music\*" -DestinationPath "com.example.music-1.0.0.zip" -Force
Rename-Item "com.example.music-1.0.0.zip" "com.example.music-1.0.0.rdp"
```

### 15.2 功能插件（侧边栏面板）

```json
{
  "name": "示例工具",
  "pakagename": "com.example.tools",
  "api_version": "1",
  "version": "0.1.0",
  "developer": "Example",
  "op": ["convert_v2", "convert_status"],
  "functions": ["convert"],
  "access": ["filesystem", "shell", "ui"],
  "settings": ["out_dir"],
  "sec": null,
  "icon": "icon.png",
  "sidebar": { "enabled": true, "title": "示例工具", "order": 50 },
  "ui": { "panel": "web/panel.html", "settings": "web/settings.html" }
}
```

面板 `web/panel.html` 中：

```html
<script>
async function refresh() {
  const data = await pluginapi.call("GET", "music", { action: "status" });
  document.getElementById("status").textContent = data.state;
}
// 宿主或其他插件调用本插件 op 时进入（由 pluginapi 转发到 onDispatch）
pluginapi.onDispatch = async (op, params) => {
  if (op === "convert_v2") {
    // 执行转换（可调用 pluginapi.call("RUN", ...) 启动 ffmpeg）
    return { code: 0, data: {} };
  }
  return { code: 1012, message: "unsupported op: " + op };
};
</script>
```

### 15.3 调试

- 查看宿主日志与 `<曲库>/plugin-data/<pakagename>/logs/plugin.log`；
- 用 `curl` 直接调 pluginapi（需带有效 token，仅开发模式）；
- 导入失败时按错误码定位（附录 B）：`1041` 清单问题、`1042` 包结构、`1043` 签名、`1044` 冲突、`1045` 兼容、`1046` 依赖/运行时；
- 面板调试：宿主开发者模式可打开 iframe 控制台（不记录 token）。

---

## 16. 附录

### 附录 A：字段速查

| `plugindefine.json` 字段 | 类型 | 必需性 | 章节 |
| --- | --- | --- | --- |
| `name` | string | 是 | 6.3 |
| `pakagename` | string | 是 | 6.4.1 |
| `op` | string[] | 是（可空） | 6.4.2 |
| `musicversion` | object/string[] | 音源必需 | 6.4.3 / 10 |
| `version` | string | 是 | 6.4.4 |
| `developer` | string | 是 | 6.4.5 |
| `devblog` | string | 否 | 6.4.5 |
| `factory` | string | 否 | 6.4.5 |
| `update` | string | 否 | 6.4.10 |
| `functions` | string[] | 功能插件 | 6.4.9 |
| `platform` | string/string[] | 音源必需 | 6.4.6 |
| `access` | string[] | 是（可空） | 6.4.7 / 11.1 |
| `settings` | string[] | 否 | 6.4.8 / 7 |
| `sec` | string / null | 否 | 2.4 |
| `secsha` | string | `sec` 非空时 | 2.4 |
| `icon` | string | 是 | 6.4.14 |
| `sidebar` | boolean/object | 功能插件 | 6.4.11 |
| `api_version`* | string | 否 | 6.3 |
| `description`* | string | 否 | 6.3 |
| `ui`* | object | 否 | 6.4.12 |
| `limits`* | object | 否 | 6.4.13 |
| `min_host_version`* | string | 否 | 6.3 |

\* 为重构落地建议扩展字段。

### 附录 B：错误码

**通用**

| code | 常量 | 含义 |
| --- | --- | --- |
| `0` | `Ok` | 成功 |
| `1001` | `PlatformError` | 平台未知或无可用插件 |
| `1002` | `ShaError` | 版本/哈希与元数据不一致（非致命警告） |
| `1003` | `UsecError` | 密钥缺失或校验失败 |
| `1004` | `FileNotFound` | 目标文件不存在 |
| `1005` | `NotLoaded` | 未加载即调用播放 |
| `1006` | `DecryptFailed` | 解密失败 |
| `1007` | `InvalidMetadata` | 字段缺失/JSON 非法/清单矛盾/参数错误 |
| `1008` | `UnsupportedVersion` | 版本超出支持范围 |
| `1009` | `SearchNoSource` | 无可用播放源或全部失败 |
| `1010` | `SourceTimeout` | 源超时 |
| `1011` | `RequestFailed` | 请求执行失败 |
| `1012` | `UnsupportedCapability` | 未声明该 op/能力 |
| `1013` | `PluginDisabled` | 插件被禁用/未加载/崩溃隔离 |
| `1014` | `RateLimited` | 并发或 QPS 超限 |
| `1015` | `LyricUnavailable` | 无歌词（非致命） |
| `1016` | `SmtcUnavailable` | 系统媒体控件失败（非致命） |
| `1017` | `DspInitFailed` | 调音链初始化失败（非致命） |
| `1018` | `DownloadFailed` | 下载失败 |
| `1019` | `InsufficientSpace` | 空间不足 |
| `1020` | `TaskNotFound` | 任务不存在 |
| `1021` | `QualityUnsupported` | 该源不支持目标音质 |
| `1022` | `ChecksumMismatch` | 下载校验失败 |
| `1023` | `BaseConflict` | 元数据唯一性冲突 |
| `1024` | `TagParseFailed` | 标签解析失败已回退（非致命） |
| `1025` | `UnsupportedFormat` | 不支持的格式 |
| `1026` | `LibraryLocked` | 曲库被锁定 |
| `1027` | `QualityUndefined` | 插件未声明该音质 |
| `1028` | `BaseRebuildFailed` | 元数据重建失败 |
| `1029` | `MetaPathMismatch` | 元数据路径不匹配 |
| `1030` | `PlaylistNotFound` | 歌单不存在 |
| `1031` | `AlbumNotFound` | 专辑不存在 |
| `1032` | `MvNotFound` | MV 不存在 |

**插件框架/导入相关（本版新增）**

| code | 常量 | 含义 |
| --- | --- | --- |
| `1040` | `InvalidPackage` | 包损坏或不是合法 ZIP |
| `1041` | `InvalidManifest` | `plugindefine.json` 缺失/非法/字段不完整 |
| `1042` | `UnsafePackage` | 包结构不安全（路径穿越、超大、符号链接等） |
| `1043` | `SignatureMismatch` | 密码校验（`secsha`）失败、解密失败，或未签名被策略拒绝 |
| `1044` | `PackageConflict` | `pakagename` 重复、同版本重装或版本降级 |
| `1045` | `Incompatible` | `api_version`/`min_host_version` 不兼容 |
| `1046` | `MissingDependency` | 依赖或运行时缺失（Python/Java/依赖库） |
| `1047` | `PluginBusy` | 插件运行中，无法覆盖/卸载 |
| `1048` | `PluginNotFound` | 插件不存在（卸载/查询） |
| `1049` | `InstallFailed` | 解包/安装/回滚失败 |
| `1050` | `PluginProtocolError` | 插件响应不符合 pluginapi 协议 |
| `1051` | `Unauthorized` | pluginapi 鉴权失败/未注册 |
| `1052` | `SessionExpired` | 会话失效（插件重启或旧会话被替换） |
| `1053` | `PermissionDenied` | 未声明权限或用户拒绝 |
| `1054` | `UnsupportedInMode` | 当前运行模式不支持（如服务器模式无文件选择器） |
| `1055` | `NotReady` | 插件进程未就绪 |

**非致命集合**：`1002`、`1005`、`1015`、`1016`、`1017`、`1024`。

### 附录 C：`functions` 功能 ID 枚举（建议）

| 功能 ID | 说明 |
| --- | --- |
| `convert` | 格式转换 |
| `eq` / `audio_dsp` | 均衡器/音效 |
| `download` | 下载管理 |
| `lyrics` | 歌词面板 |
| `player_ui` | 播放器界面扩展 |
| `library_view` | 曲库视图扩展 |
| `theme` | 主题/皮肤 |
| `shortcuts` | 快捷键 |
| `mv` | MV 面板 |
| `search` | 搜索扩展（如推荐结果注入） |
| `recommend` | 推荐功能 |
| `sidebar` | 侧边栏容器（与 `sidebar` 字段配合） |

### 附录 D：与当前仓库实现的差异与迁移映射

> **实现状态（2026-12-12 重构后）**：`.rdp` 导入、`plugindefine.json`、`pluginapi` 服务与插件 SDK 已在仓库落地；
> 旧的 `plugin.json` 与插件自带 `POST /request` 端点保留为**过渡兼容**（安卓内置 Java 音源、未迁移插件、面板里的直接 fetch）。
> 下表仍是旧清单与本规范的字段映射，保留用于迁移与排障。

**已落地（`api/` C++17 后端 + `plugins/` 下 5 个插件）**

| 能力 | 实现位置 | 说明 |
| --- | --- | --- |
| `.rdp` 导入 / 升级 / 回滚 | `api/src/rdp.cpp` | ZIP 校验、staging、`.backup` 原子替换；同版本 `1044`、降级默认拒绝 |
| 密码加密包 | `api/src/rdp.cpp` + `api/src/crypto.cpp` | `SHA-256(密码+sec)` 校验，PBKDF2-HMAC-SHA256(310000) + AES-256-GCM，AAD 绑定包名/版本；明文层仅三项 |
| 清单 `plugindefine.json` | `api/src/plugin.cpp` | `op`/`platform`/`musicversion`/`access`/`functions`/`sidebar`/`ui`/`limits`/`sec` 全字段；旧 `plugin.json` 自动映射 |
| `pluginapi` 服务 | `api/src/pluginapi.cpp` | 独立线程 + 回环端口（默认 8730，占用自动递增）；`/v1/register|ping|unregister|call`、Bearer token、每会话 QPS/并发限制 |
| 宿主 → 插件 `DISPATCH` | `pluginapi.cpp` + `remote_source.cpp` | 优先发 `callback`，未注册会话退回 `endpoint` 直连（过渡） |
| 权限同意流程 | `radmusic_server.cpp` + `settings.cpp` + `web/settings.js` | 三档授权 `always`/`session`/`denied`，未授权 `1053` 且回包带 `requires_consent`/`reason`；`plugin_permissions[pkg][perm]` 落盘，`session` 只在进程内；设置页可随时改/撤销 |
| 插件 → 宿主服务 | `radmusic_server.cpp`（`make_host_handler`） | `GET music/lyrics/pics`（走宿主只读接口）、`ACCESS`、`PUSH log/player.command/library.changed`、`NOTICE`；`UPLOAD`/`DOWNLOAD`/`UPDATE`/`RUN`/`OPEN` 明确返回 `1054` |
| 插件进程启动 | `remote_source.cpp` | 环境变量（`RAD_PLUGINAPI_URL/TOKEN/PAKAGENAME/DIR/DATA_DIR/LOG_DIR/HOST_VERSION`）、`CREATE_NO_WINDOW`、stdout/stderr 落 `plugin-data/<pkg>/logs/` |
| 数据目录 | `storage.hpp` `plugin_data()` | `<root>/plugin-data/<pakagename>/`，升级/卸载默认保留 |
| 设置迁移 | `settings.cpp` | 旧 id（`netease.source` → `com.radmusic.netease`）自动补一份新键 |
| 宿主 HTTP 接口 | `api.cpp` / `http.cpp` | `POST /music/plugins/import`、`GET /music/plugins`、`/enabled`、`/settings`、`/panel`、`/icon`、`DELETE /music/plugins/{pkg}` |
| 插件 SDK | `plugins/_sdk/radplugin.py`（复制到各插件 `reliance/`） | 注册、心跳、`call/notice/open`、DISPATCH 服务、`shutdown`；失败自动退回旧协议 |
| 设置页 | `web/settings.js` | `.rdp` 文件导入（含密钥输入）、图标、包名/作者/权限展示 |

**仍为过渡 / 待落地**

| 项 | 现状 |
| --- | --- |
| 插件自带 `/request` | 保留（旧宿主、面板 `fetch`、未注册窗口期兜底）；新代码一律走 pluginapi |
| `GET userdata`、`PUSH playlist.import/track.import/menu.items` | 返回 `1054`（需要宿主侧用户数据写接口，后续接入） |
| `UPLOAD` / `DOWNLOAD` / `UPDATE` / `RUN` / `OPEN` | 返回 `1054` / `1053`（桌面壳尚未提供系统文件选择器、执行器与内嵌浏览器） |
| 插件内 `op` 归一化（BaseInfo/SearchItem 字段别名） | 仍由宿主 `remote_source.cpp` 在接收侧兜底 |
| `.rdp` 打包工具（`tools/rdp_pack.py`） | 文档已给出参考实现，仓库尚未内置脚本 |
| 插件 `update` 自更新 | `/update/check`、`/update/apply` 返回 `1054`（当前用导入新包升级） |
| `registry.json` | 在安装/卸载时写入；启动扫描仍以目录为准 |

> 差异仅作迁移参考，不是本规范的例外。

**字段映射**

| 当前 `plugin.json` | 重构后 `plugindefine.json` |
| --- | --- |
| `id` | `pakagename`（旧 id 如 `netease.source` 需改为反向域名，如 `com.radmusic.netease`） |
| `name` | `name` |
| `type: "source"` | 声明 `platform` + `musicversion`（无界面） |
| `type: "function"` | 声明 `functions` / `sidebar` / `ui`（不得声明 `platform`） |
| `platforms[]` | `platform`（数组） |
| `capabilities[]` | `op` |
| `permissions[]` | `access` |
| `quality_levels[]` | `musicversion.quality_levels[]` |
| `settings_schema` | `settings/<key>.json` 定义文件 |
| `limits`/`api_version` | `limits` / `api_version`（建议扩展字段） |
| `entry` + `command` + `endpoint` | `main.<ext>` + 按 5.1 启动 + 注册 pluginapi（不再直连端口） |
| `ui.panel` | `ui.panel` 或改名为 `web/panel.html` |
| `version` / `version_range` | `version`；`version_range` 由 `min_host_version` 与兼容规则替代 |

**现有 5 个插件对应改造**

| 旧插件 | 建议 `pakagename` | 类型 | 备注 |
| --- | --- | --- | --- |
| `netease.source` | `com.radmusic.netease` | 音源 | 22 个能力 → `op`；5 档音质 → `musicversion`；扫码/手机号/Cookie 登录 |
| `bilibili.source` | `com.radmusic.bilibili` | 音源 | 18 个能力；含 MV 与媒体代理（代理改为本地端口，经 `get_url` 返回） |
| `recommend.assistant` | `com.radmusic.recommend` | 音源 | 推荐类扩展 op；`permissions: ["network"]` → `access` |
| `ffmpeg.tools` | `com.radmusic.ffmpeg` | 功能 | `functions: ["convert"]`；面板 `web/panel.html` |
| `equalizer.dsp` | `com.radmusic.equalizer` | 功能 | 纯面板 `web/panel.html`；`access: ["audio_dsp","ui"]` |

**重构落地清单（实现侧）**

1. 定义 `plugindefine.json` 解析/校验（C++，替换/兼容 `plugin.json` 读取）；
2. 实现 `.rdp` 导入器：ZIP 读取、安全校验、密码校验（`SHA-256(密码 + sec)`）、AES-256-GCM 解密 `payload.rdpenc`、staging/回滚、注册表；
3. 实现 `pluginapi` 服务（宿主内独立线程 + 独立监听端口）：`/v1/register`、`/v1/call`、`/v1/ping`、双向转发、token 与限流；
4. 实现插件进程启动器：按 `main.<ext>` 启动、环境变量、日志、退出/强杀；
5. 宿主侧 `dispatch` 客户端替换当前 `RemoteSourcePlugin` 直连 HTTP 的逻辑；
6. 设置页改造：`.rdp` 导入按钮/拖拽、插件列表（版本/作者/权限/状态）、更新与卸载、设置渲染按类型；
7. 内置 5 插件改写：`plugin.json` → `plugindefine.json`，`main.py` 增加 pluginapi 注册/dispatch 适配层（可提供 Python SDK）；
8. 迁移工具（建议）：`radmusic-plugin pack/unpack/validate` 与旧插件转换命令；
9. 兼容期策略（可选）：同时读取 `plugin.json`，日志提示迁移；
10. 测试：损坏包、签名失败、升级/回滚、崩溃恢复、权限拒绝、限流。

### 附录 E：待确认事项

以下为作者已确认的设计决定（✅）与仍需落地时确认的事项：

| # | 事项 | 本版说明 |
| --- | --- | --- |
| 1 | ✅ `secsha` 语义（已确认） | 是"**原密码 + `sec`**"的 SHA-256：`secsha = SHA-256(密码原文 + sec)`；导入时用户输入密钥后计算 `SHA-256(输入 + sec)` 与 `secsha` 比对，一致才解密安装（2.4） |
| 2 | ✅ 加密算法（已确认） | 加密载荷 `payload.rdpenc`：PBKDF2-HMAC-SHA256（310000 次，salt=`sec`）+ AES-256-GCM（AAD 绑定 `pakagename` 与 `version`），明文为内层 ZIP；算法升级通过载荷头 `version`/`kdf` 演进（2.4/2.7） |
| 3 | ✅ pluginapi 形态（已确认） | 宿主内**独立线程** + 独立回环端口：独立监听线程与工作线程池，插件错误/协议异常只影响对应插件，不导致宿主崩溃（8.1） |
| 4 | `access` 权限枚举是否覆盖全部服务 | 见 11.1，后续可扩展 |
| 5 | `functions` 功能 ID 全集与路由优先级 | 见附录 C，推荐功能需与推荐插件作者对齐 |
| 6 | 设置值存储位置（`settings.json` vs 插件 `settings/` 目录） | 声明式设置值存 `settings.json`；插件私有配置存 `data` |
| 7 | 旧 `plugin.json` 是否兼容读取 | 建议过渡期兼容并提示迁移，之后移除 |
| 8 | `update` 接口格式（GitHub Releases vs 自定义 JSON） | 两者都支持，见 6.5 |
| 9 | 多插件同平台/同功能的优先级 | 用户可配置，默认按启用顺序；详见 6.6/3.4 |
| 10 | `RUN` 的允许范围（插件目录内 vs 系统命令） | 默认仅插件目录内可执行文件；系统命令需显式授权 |
| 11 | 密码遗忘/找回策略 | 不支持找回；作者重新打包（生成新 `sec`/`secsha`）并以新版本发布，用户导入时输入新密码 |

### 附录 F：原始草案存档（v0，56 行）

> 为保留设计来源，以下为重构前 `api/pluginapi.md` 的原始内容（仅用于追溯，规范以本文正文为准）。

~~~text
# Rad Music 插件开发文档及插件api功能定义 #
*本文档为Rad Music 插件的定义和规范*
#### *插件和主程序之间通过独立pluginapi服务进行交流，不能直接和宿主进行数据传输* ####
## 插件文件基本结构 ##
```
（插件名称）
├── main(.jar/.py/.exe/.html)    # 插件主入口程序
├── plugindefine.json            # 插件定义配置文件（名称、版本、权限、描述等）
├── icon(.ico/.png/.gif/.jpg)    # 插件图标
├── web/                         # 网页资源目录（前端页面、js、css等）
├── settings/                    # 插件配置存放目录
├── reliance/                    # 依赖库、第三方组件
├── pics/                        # 图片素材
├── video/                       # 视频素材
└── others/                      # 其他杂项资源
```
## main程序 ##
*提供基础的插件服务*
* 开发语言可使用python、java、cpp、html等

## plugindefine.json ##
*用于声明插件的op,信息,developer等信息*
### 字段定义 ###
* name(名称)
* pakagename(包名)(一般写为 com.(制作者名称).(插件name))(包名不能重复)
* op(声明插件能力，以及其支持的请求)
* musicversion(音源插件声明支持的音乐音质版本)
* version(插件版本号)
* developer(作者名称)
* devblog(作者网站，可不声明)
* factory(插件项目地址，可不声明)
* update(项目的更新api地址，github仓库填releases/latest)
* functions(功能插件对宿主那些功能的修改和代理)
* platform(音源插件支持的音乐平台)
* access(声明请求的权限)
* settings(设置有哪些条)
* sec(是否加密)
* secsha(sec为true时声明，是sec的sha256值)
* icon(图标名称)
* sidebar(是否占用侧边栏以及提供主界面的用户服务)

## settings
*设置项以（设置项）.json存储于settings文件夹*

## pluginapi服务
### 提供的api服务定义
* GET(music/lyrics/pics/userdata)
* ACCESS(请求通过权限)
* UPLOAD(向宿主请求用户上传)
* DOWNLOAD(调用宿主download功能)
* UPDATE(请求更新服务)
* PUSH(向宿主传入数据)
* NOTICE(公告、提示框、消息提示)
* OPEN(打开网页)
* RUN(执行shell命令，需严格权限管理)
~~~

### 附录 G：变更记录

| 版本 | 日期 | 说明 |
| --- | --- | --- |
| v2.1 | 2026-12-12 | 按作者确认补全：`secsha = SHA-256(原密码 + sec)` 的密码校验；`.rdp` 加密包格式（PBKDF2-HMAC-SHA256 + AES-256-GCM，`payload.rdpenc`）与参考打包脚本；`pluginapi` 改为宿主内独立线程并补充隔离/监督要求 |
| v2.0 | 2026-12-12 | 依据原始草案补全插件框架重构规范：`.rdp` 插件包与导入/升级/卸载、`plugindefine.json` 全字段、`pluginapi` 服务协议、`op` 契约、音质、权限、生命周期、版本兼容、宿主接口、示例与迁移映射 |
| v0（原始草案） | — | 文件结构、`main`、`plugindefine.json` 字段列表、`settings` 存放、`pluginapi` 服务列表（见附录 F） |
