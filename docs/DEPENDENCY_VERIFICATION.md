# 第三方依赖上游核对

2026-12-02 已从 GitHub 上游的固定版本标签取得两份单头文件和两份 MIT 许可证。四次请求均返回 HTTP 200，未发生重定向；下载内容与当前 `third_party/` 文件的字节长度、SHA-256 和逐字节比较均一致。

本次核对只读取公开源码和许可证，以原始响应字节计算哈希，没有安装或执行上游软件，也没有替换本地依赖文件。读取 HTTP 响应时指定 `Accept-Encoding: identity`，未解码文本、转换换行或重新保存后再计算。

## 原始字节与 SHA-256

| 本地文件 | 版本标签 | 本地 / 上游字节数 | 本地 SHA-256 | 上游 SHA-256 | 结果 |
|---|---|---:|---|---|---|
| `third_party/cpp-httplib/httplib.h` | `v0.24.0` | 397591 / 397591 | `c8879fc141c2cb18379d8f68d0d257720101b5f235addf02558182248a65ad4b` | `c8879fc141c2cb18379d8f68d0d257720101b5f235addf02558182248a65ad4b` | 逐字节一致 |
| `third_party/cpp-httplib/LICENSE` | `v0.24.0` | 1075 / 1075 | `4b45cbe16d7b71b89ae6127e26e0d90a029198ca5e958ad8e3d0b8bbed364d8b` | `4b45cbe16d7b71b89ae6127e26e0d90a029198ca5e958ad8e3d0b8bbed364d8b` | 逐字节一致 |
| `third_party/nlohmann/json.hpp` | `v3.12.0` | 953436 / 953436 | `aaf127c04cb31c406e5b04a63f1ae89369fccde6d8fa7cdda1ed4f32dfc5de63` | `aaf127c04cb31c406e5b04a63f1ae89369fccde6d8fa7cdda1ed4f32dfc5de63` | 逐字节一致 |
| `third_party/nlohmann/LICENSE.MIT` | `v3.12.0` | 1076 / 1076 | `46a65cffd1ea955132d95a8dd921640714a8d6b537d2e4e482d31145ae95b603` | `46a65cffd1ea955132d95a8dd921640714a8d6b537d2e4e482d31145ae95b603` | 逐字节一致 |

## 上游原始文件 URL

| 文件 | 核对 URL | 日期与响应 |
|---|---|---|
| cpp-httplib 头文件 | [v0.24.0/httplib.h](https://raw.githubusercontent.com/yhirose/cpp-httplib/v0.24.0/httplib.h) | 2026-12-02 · HTTP 200 |
| cpp-httplib 许可证 | [v0.24.0/LICENSE](https://raw.githubusercontent.com/yhirose/cpp-httplib/v0.24.0/LICENSE) | 2026-12-02 · HTTP 200 |
| nlohmann/json 头文件 | [v3.12.0/single_include/nlohmann/json.hpp](https://raw.githubusercontent.com/nlohmann/json/v3.12.0/single_include/nlohmann/json.hpp) | 2026-12-02 · HTTP 200 |
| nlohmann/json 许可证 | [v3.12.0/LICENSE.MIT](https://raw.githubusercontent.com/nlohmann/json/v3.12.0/LICENSE.MIT) | 2026-12-02 · HTTP 200 |

## 复核方法

在仓库根目录运行以下 Python 脚本，可再次读取上游和本地原始字节并比对。Python 只用于开发核对，不是产品运行依赖。网络不可用或上游响应失败时脚本报错，不会将失败标记为一致。

```python
import hashlib
from pathlib import Path
from urllib.request import Request, urlopen

files = [
    ("third_party/cpp-httplib/httplib.h",
     "https://raw.githubusercontent.com/yhirose/cpp-httplib/v0.24.0/httplib.h"),
    ("third_party/cpp-httplib/LICENSE",
     "https://raw.githubusercontent.com/yhirose/cpp-httplib/v0.24.0/LICENSE"),
    ("third_party/nlohmann/json.hpp",
     "https://raw.githubusercontent.com/nlohmann/json/v3.12.0/single_include/nlohmann/json.hpp"),
    ("third_party/nlohmann/LICENSE.MIT",
     "https://raw.githubusercontent.com/nlohmann/json/v3.12.0/LICENSE.MIT"),
]

for path, url in files:
    local = Path(path).read_bytes()
    request = Request(url, headers={"Accept-Encoding": "identity"})
    with urlopen(request, timeout=30) as response:
        upstream = response.read()
    local_hash = hashlib.sha256(local).hexdigest()
    upstream_hash = hashlib.sha256(upstream).hexdigest()
    print(path, len(local), len(upstream), local_hash, upstream_hash,
          "一致" if local == upstream else "不一致")
    assert local == upstream, path
```

此记录证明当前文件与核对当天的上游版本标签内容相同；不代表依赖安全审计或产品功能验收。后续更换文件或版本后应重新核对。
