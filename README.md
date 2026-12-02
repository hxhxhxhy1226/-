# 嵌入式多协议调试终端

面向 Windows 10/11 x64 的嵌入式设备调试工具。C++17 原生后端负责串口、J-Link RTT、TCP、UDP、Modbus 交易和本机工程文件，系统默认浏览器提供离线 HTML/CSS/JavaScript 页面。产品运行不依赖 Qt、Electron、WebView、Node.js 或 npm。

**当前版本为 0.2.0。** 点击通道栏底部的 **添加通道**，在两步式向导中选择 **串口**、**J-Link RTT**、**TCP 客户端/服务器** 或 **UDP** 并完成参数配置。RTT 支持 USB 直连 J-Link 与接入 IDE 已开启的 RTT 服务；终端提供全流式通道跨块 UTF-8 解码、15 ms 智能静默合包、自动 UTF-8/Hex 视图、关键字搜索、发送历史及实时字节计数。构建、回环测试及硬件验收状态见 [验证记录](docs/VERIFICATION.md)。

## 直接使用

完整解压 `EmbeddedDebugTerminal-0.2.0-win64.zip`，保留 EXE、`web/` 和 `licenses/` 的位置，双击 `EmbeddedDebugTerminal.exe`。升级时先从 Windows 通知区域退出旧版本，再启动新版 EXE。默认浏览器会打开调试页面。从通知区域图标可重新打开页面或退出程序。关闭标签和刷新页面不会自动关闭/重开设备，也不会重发上一条数据。

详细参数、收发、Modbus 和工程读写步骤见 [使用说明](docs/GETTING_STARTED.md)。源码工作区中的现成 EXE 位于 `build-release/EmbeddedDebugTerminal.exe`，页面与许可证在同一构建目录。

## 当前功能

| 工作流 | 当前行为 |
|---|---|
| 连接设备 | SetupAPI/注册表串口枚举和独占配置；TCP 客户端、服务端监听及独立对端；UDP 数据报来源和边界。 |
| J-Link RTT | 在两步式“添加通道”弹窗中选择 `J-Link RTT` 类型；USB 模式调用本机 SEGGER J-Link Commander，桥接模式连接已有 RTT Telnet 端口（通常为 `127.0.0.1:19021`）。使用 RTT 通道 0 双向收发，支持跨块 UTF-8 日志与 Hex 核对。 |
| 收发与分析 | Hex、UTF-8、Base64 手动发送与动态输入提示；`Alt+↑/↓` 发送历史；最终字节预览；流式通道跨包 UTF-8 解码与可控短时合包（UDP 严格保持独立报文边界）；按通道、方向和关键字筛选；状态栏与分析页 KPI 卡片实时统计 RX/TX 字节与帧数。终端最多 2000 行。 |
| Modbus | RTU/TCP 八种常用功能码的构造、分帧和手动请求；区分预览、正常匹配、异常、超时、迟到、重复、CRC/格式错误和归属不明。写请求先确认。 |
| 工程文件 | 名称、通道、预设、筛选和解析的校验、加载及原子保存。保存限定 NTFS/ReFS；失败保留旧文件，加载不会打开设备。 |
| 页面与桌面 | 默认跟随系统亮/暗主题并支持活动栏手动切换记忆、键盘焦点和窄窗菜单；Windows 原生文件对话框、通知区域入口、单实例及退出清理。 |

循环发送、周期轮询、通道自动重连、脚本化写入、广播、从站模拟、CAN、波形和无损磁盘抓包仍在当前版本范围之外。TCP 服务端只做原始收发/被动 Modbus 观察，UDP 只做原始数据报。

## 从源码构建

需要 Windows x64 C++17 工具链、CMake ≥3.20 和 Ninja。两个固定版本的头文件库及许可证已随源码提供，构建不会下载依赖。

```powershell
cmake -S . -B build-release -G Ninja -DCMAKE_CXX_COMPILER=g++ -DCMAKE_BUILD_TYPE=Release
cmake --build build-release --parallel 4
ctest --test-dir build-release --output-on-failure --no-tests=error --parallel 3
```

已验证工具组合为 MinGW-w64 GCC 13.1.0、CMake 4.2.2、Ninja 1.13.2。MSVC 分支使用静态 C/C++ 运行库，但本次未独立验证 MSVC 构建。

便携目录和 ZIP 使用同一组安装规则，包含 EXE、离线资源、许可证及文档，排除开发服务器和测试程序：

```powershell
cmake --install build-release --prefix release/EmbeddedDebugTerminal-0.2.0-win64
cpack --config build-release/CPackConfig.cmake -G ZIP -B release
```

前端行为回归可选用本机 Node.js，仅用于开发：

```powershell
node --test tests/test_web.mjs
```

完整浏览器验收脚本为 `tools/test_browser.mjs`。使用现有 Playwright Core 和 Chrome/Edge 的路径，不会自动安装依赖；先构建开发服务器，再指定库和浏览器执行：

```powershell
cmake --build build-release --target edt_dev_server --parallel 4
node tools/test_browser.mjs --playwright "<playwright-core/index.mjs>" --browser "<chrome.exe>" --server build-release/edt_dev_server.exe --web-root build-release/web --report-dir build-release/browser-verification
```

## 开发与验收依据

- [开发与架构说明](docs/ARCHITECTURE.md)：首版范围、模块职责、通信及页面要求。
- [本机 API 契约](docs/API.md)：认证、HTTP/SSE、通道、交易和工程接口。
- [项目开发流程规范](docs/DEVELOPMENT_PROCESS.md)：需求评审、开发自测、代码 Review、全量回归、发布校验与问题闭环标准。
- [验证记录](docs/VERIFICATION.md)：构建、测试、对端字节证据与剩余验收条件。
- [第三方上游核对](docs/DEPENDENCY_VERIFICATION.md)：固定标签的原始字节和 SHA-256。

真实串口验收须用虚拟串口对和独立工具双向核对 `00 FF 41 0D 0A`，再确认关闭后另一进程可独占同一端口。发布到现场前还须复测真实串口适配器、设备拔插、Windows 10/11 普通用户离线环境和通知区域退出行为。
