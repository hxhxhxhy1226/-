# 第三方依赖

构建只使用本目录中的头文件，不联网下载，也不查找 Qt。两个库都是单头文件、MIT 许可证，许可证原文随源码保存，构建时复制到可执行文件旁的 `licenses/`。

| 库 | 版本 | 文件 | SHA-256 |
|---|---|---|---|
| cpp-httplib | 0.24.0 | `cpp-httplib/httplib.h` | `c8879fc141c2cb18379d8f68d0d257720101b5f235addf02558182248a65ad4b` |
| cpp-httplib 许可证 | — | `cpp-httplib/LICENSE`（MIT，Copyright (c) 2017 yhirose） | `4b45cbe16d7b71b89ae6127e26e0d90a029198ca5e958ad8e3d0b8bbed364d8b` |
| nlohmann/json | 3.12.0 | `nlohmann/json.hpp` | `aaf127c04cb31c406e5b04a63f1ae89369fccde6d8fa7cdda1ed4f32dfc5de63` |
| nlohmann/json 许可证 | — | `nlohmann/LICENSE.MIT`（MIT，Copyright (c) 2013-2025 Niels Lohmann） | `46a65cffd1ea955132d95a8dd921640714a8d6b537d2e4e482d31145ae95b603` |

## 来源与核对情况

- 上游：[yhirose/cpp-httplib](https://github.com/yhirose/cpp-httplib)（标签 `v0.24.0`）、[nlohmann/json](https://github.com/nlohmann/json)（标签 `v3.12.0`）。
- 先前开发记录说明文件取自 Gitee 镜像 `gitee.com/mirrors_yhirose/cpp-httplib` 的 `v0.24.0` 标签和 `gitee.com/mirrors/JSON-for-Modern-CPP` 的 `v3.12.0` 标签。
- 已核对：`httplib.h` 内 `CPPHTTPLIB_VERSION "0.24.0"`；`json.hpp` 版本宏为 3.12.0；两份许可证文本完整。
- **2026-12-02 上游复核通过：** 已直接读取 GitHub 上游固定标签的四份原始文件，均为 HTTP 200；原始字节长度、SHA-256 与本地文件完全一致。各文件 URL、两侧哈希和可重复核对方法见 [第三方依赖上游核对](../docs/DEPENDENCY_VERIFICATION.md)。本次未替换依赖文件。

## 编译约定

- `httplib.h` 要求 64 位目标和 `_WIN32_WINNT >= 0x0602`，CMake 统一定义 `_WIN32_WINNT=0x0A00`。
- 包含方式：`#include <httplib.h>`（包含目录 `third_party/cpp-httplib`），`#include <nlohmann/json.hpp>`（包含目录 `third_party`）。
- 未启用 OpenSSL、zlib、brotli；服务只在 `127.0.0.1` 上提供明文 HTTP。
