// SEGGER RTT Terminal channel 0. An existing session exposes a byte stream (normally
// localhost:19021). For standalone USB the installed Commander owns the probe and an
// ephemeral RTT socket. Its command input/output never shares the target data path.
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <iphlpapi.h>

#include <algorithm>
#include <filesystem>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "core/clock.h"
#include "core/strings.h"
#include "hal/rtt_internal.h"

namespace edt::hal {
namespace {

class Handle {
 public:
  Handle() = default;
  explicit Handle(HANDLE h) : h_(h) {}
  ~Handle() { reset(); }
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  HANDLE get() const { return h_; }
  void reset(HANDLE h = nullptr) {
    if (h_) CloseHandle(h_);
    h_ = h;
  }

 private:
  HANDLE h_ = nullptr;
};

Error osError(const char* what, DWORD code = GetLastError()) {
  return {"io_error", std::string(what) + "：" + str::systemMessage(code)};
}

Error connectionError() {
  return {"rtt_connect_failed", "J-Link 未能建立目标连接，请核对探针、目标供电、芯片型号和调试接口。IDE 已连接时可选择已有 RTT 会话"};
}

Error missingCommander() {
  return {"jlink_not_found", "未找到已安装的 J-Link Commander，请安装或修复 SEGGER J-Link Software and Documentation Pack"};
}

int msLeft(int64_t deadlineUs) {
  return static_cast<int>(std::max<int64_t>(0, (deadlineUs - clock::monotonicUs() + 999) / 1000));
}

// Only the vendor's machine-wide installation. Project files, PATH and the working
// directory cannot select an executable. Support both registry views on x64 Windows.
std::wstring registeredCommander() {
  for (const DWORD view : {RRF_SUBKEY_WOW6464KEY, RRF_SUBKEY_WOW6432KEY}) {
    wchar_t dir[32768]{};
    DWORD bytes = sizeof dir;
    if (RegGetValueW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\SEGGER\\J-Link", L"InstallPath", RRF_RT_REG_SZ | view,
                     nullptr, dir, &bytes) != ERROR_SUCCESS) continue;
    const std::filesystem::path path = std::filesystem::path(dir) / L"JLink.exe";
    if (!path.is_absolute()) continue;
    const DWORD attr = GetFileAttributesW(path.c_str());
    if (attr != INVALID_FILE_ATTRIBUTES && !(attr & FILE_ATTRIBUTE_DIRECTORY)) return path.native();
  }
  return {};
}

// A port selected by Winsock can be won by another process when we release it for
// Commander. Consequently allocation is only a hint. The established connection's
// server-side 4-tuple and owner PID are checked before starting I/O.
std::optional<Error> allocatePort(uint16_t& port) {
  if (!initNetworking()) return Error{"io_error", "无法初始化 J-Link RTT 的本机网络连接"};
  const SOCKET sock = WSASocketW(AF_INET, SOCK_STREAM, IPPROTO_TCP, nullptr, 0, WSA_FLAG_NO_HANDLE_INHERIT);
  if (sock == INVALID_SOCKET) return osError("无法分配 RTT 端口", WSAGetLastError());
  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int len = sizeof addr;
  const int rc = bind(sock, reinterpret_cast<sockaddr*>(&addr), len) == 0
                     ? getsockname(sock, reinterpret_cast<sockaddr*>(&addr), &len) : SOCKET_ERROR;
  const int err = rc == 0 ? 0 : WSAGetLastError();
  closesocket(sock);
  if (err) return osError("无法分配 RTT 端口", err);
  port = ntohs(addr.sin_port);
  return std::nullopt;
}

// nullopt while the kernel hasn't published the row yet, false on a foreign owner.
std::optional<bool> isCommanderConnection(DWORD pid, uint16_t serverPort, uint16_t clientPort) {
  DWORD size = 0;
  if (GetExtendedTcpTable(nullptr, &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_CONNECTIONS, 0) != ERROR_INSUFFICIENT_BUFFER)
    return false;
  std::vector<unsigned char> buf(size);
  const DWORD result = GetExtendedTcpTable(buf.data(), &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_CONNECTIONS, 0);
  if (result == ERROR_INSUFFICIENT_BUFFER) return std::nullopt;  // table grew, query again
  if (result != NO_ERROR) return false;
  const auto* table = reinterpret_cast<const MIB_TCPTABLE_OWNER_PID*>(buf.data());
  const DWORD loopback = htonl(INADDR_LOOPBACK);
  for (DWORD i = 0; i < table->dwNumEntries; ++i) {
    const auto& row = table->table[i];
    if (row.dwLocalAddr == loopback && row.dwRemoteAddr == loopback &&
        row.dwLocalPort == htons(serverPort) && row.dwRemotePort == htons(clientPort) &&
        row.dwState == MIB_TCP_STATE_ESTAB) return row.dwOwningPid == pid;
  }
  return std::nullopt;
}

bool makePipe(Handle& read, Handle& write, bool childReads) {
  SECURITY_ATTRIBUTES sa{sizeof sa, nullptr, TRUE};
  HANDLE r = nullptr, w = nullptr;
  if (!CreatePipe(&r, &w, &sa, 0)) return false;
  read.reset(r);
  write.reset(w);
  return SetHandleInformation(childReads ? w : r, HANDLE_FLAG_INHERIT, 0) != FALSE;
}

struct ProcessAttributes {
  LPPROC_THREAD_ATTRIBUTE_LIST list = nullptr;
  std::vector<unsigned char> storage;
  ~ProcessAttributes() { if (list) DeleteProcThreadAttributeList(list); }
  bool init() {
    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(nullptr, 2, 0, &bytes);
    if (!bytes) return false;
    storage.resize(bytes);
    auto* p = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
    if (!InitializeProcThreadAttributeList(p, 2, 0, &bytes)) return false;
    list = p;
    return true;
  }
  bool set(DWORD_PTR key, HANDLE* handles, size_t count) {
    return UpdateProcThreadAttribute(list, 0, key, handles, count * sizeof(HANDLE), nullptr, nullptr) != FALSE;
  }
};

// Trusted executable and validated, single-token target settings. No shell, project
// command strings or temporary scripts. stdin carries only our fixed control commands.
std::wstring arguments(const std::wstring& exe, const project::JLinkRttSettings& s, uint16_t port) {
  std::wstring args = L"\"" + exe + L"\" -NoGui 1 -ExitOnError 1 -Device " + str::widen(s.device) +
                      L" -If " + str::widen(s.targetInterface) + L" -Speed " + std::to_wstring(s.speedKHz);
  if (s.targetInterface == "JTAG") args += L" -JTAGConf -1,-1";
  if (!s.serialNumber.empty()) args += L" -SelectEmuBySN " + str::widen(s.serialNumber);
  return args + L" -RTTTelnetPort " + std::to_wstring(port) + L" -AutoConnect 1";
}

class Commander {
 public:
  ~Commander() { close(120, false); }

  std::optional<Error> launch(const std::wstring& exe, const project::JLinkRttSettings& s, uint16_t port) {
    if (exe.empty()) return missingCommander();
    Handle childInput, childOutput;
    if (!makePipe(childInput, input_, true) || !makePipe(output_, childOutput, false))
      return osError("无法建立 J-Link Commander 控制管道");

    job_.reset(CreateJobObjectW(nullptr, nullptr));
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!job_.get() || !SetInformationJobObject(job_.get(), JobObjectExtendedLimitInformation, &limits, sizeof limits))
      return osError("无法创建 J-Link 会话的作业对象");
    ProcessAttributes attributes;
    HANDLE pipes[] = {childInput.get(), childOutput.get()};
    HANDLE job = job_.get();
    // Windows attaches the child to the job atomically at creation. Even a host crash
    // during launch releases the probe. Only the listed pipe ends are inherited.
    if (!attributes.init() || !attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, pipes, 2) ||
        !attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &job, 1))
      return osError("无法配置 J-Link Commander 的进程句柄");
    STARTUPINFOEXW si{};
    si.StartupInfo.cb = sizeof si;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.StartupInfo.wShowWindow = SW_HIDE;
    si.StartupInfo.hStdInput = childInput.get();
    si.StartupInfo.hStdOutput = si.StartupInfo.hStdError = childOutput.get();
    si.lpAttributeList = attributes.list;
    PROCESS_INFORMATION pi{};
    std::wstring cmd = arguments(exe, s, port);
    const auto dir = std::filesystem::path(exe).parent_path();
    if (!CreateProcessW(exe.c_str(), cmd.data(), nullptr, nullptr, TRUE, EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW,
                        nullptr, dir.c_str(), &si.StartupInfo, &pi)) {
      const DWORD e = GetLastError();
      if (e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND) return missingCommander();
      return osError("启动 J-Link Commander 失败", e);
    }
    CloseHandle(pi.hThread);
    process_.reset(pi.hProcess);
    pid_ = pi.dwProcessId;
    childInput.reset();
    childOutput.reset();

    // Commander processes stdin only after -AutoConnect, and -ExitOnError exits on a
    // failed target connect. Its redirected stdout is block-buffered. The help listing
    // reliably flushes its heading even while the process stays in interactive mode.
    constexpr char commands[] = "exec SetRestartOnClose = 0\r\n?\r\n";
    DWORD n = 0;
    if (!WriteFile(input_.get(), commands, sizeof commands - 1, &n, nullptr) || n != sizeof commands - 1)
      return connectionError();
    return std::nullopt;
  }

  HANDLE process() const { return process_.get(); }
  DWORD pid() const { return pid_; }
  void stopJob() { job_.reset(); }

  // A byte budget per call keeps cancellation bounded even on verbose driver output.
  // Startup diagnostics are confined to this pipe and never enter the target log.
  void drain(bool* ready = nullptr) {
    constexpr std::string_view marker("Available commands are:");
    char chunk[4096];
    for (int i = 0; i < 8; ++i) {
      DWORD available = 0, n = 0;
      if (!PeekNamedPipe(output_.get(), nullptr, 0, nullptr, &available, nullptr) || !available ||
          !ReadFile(output_.get(), chunk, std::min<DWORD>(sizeof chunk, available), &n, nullptr) || !n) break;
      if (!ready || *ready) continue;
      tail_.append(chunk, n);
      *ready = tail_.find(marker) != std::string::npos;
      if (tail_.size() >= marker.size()) tail_.erase(0, tail_.size() - (marker.size() - 1));
    }
  }

  // First request a clean exit so the driver can disconnect. If opening was cancelled
  // or a driver is stuck, closing the last job handle also kills descendants.
  bool close(int waitMs, bool graceful) {
    bool done = true;
    if (process_.get()) {
      const int64_t deadline = clock::monotonicUs() + int64_t{waitMs} * 1000;
      if (graceful && WaitForSingleObject(process_.get(), 0) == WAIT_TIMEOUT) {
        constexpr char exit[] = "exit\r\n";
        DWORD n;
        WriteFile(input_.get(), exit, sizeof exit - 1, &n, nullptr);
        input_.reset();
        // Drain pending diagnostics while waiting, so a full stdout pipe cannot keep
        // Commander from reaching its exit command.
        const int64_t grace = std::min<int64_t>(deadline, clock::monotonicUs() + 300'000);
        do { drain(); } while (WaitForSingleObject(process_.get(), 10) == WAIT_TIMEOUT && msLeft(grace) > 0);
      }
      job_.reset();
      done = WaitForSingleObject(process_.get(), msLeft(deadline)) == WAIT_OBJECT_0;
      process_.reset();
    }
    job_.reset();
    input_.reset();
    output_.reset();
    return done;
  }

 private:
  Handle job_, process_, input_, output_;
  DWORD pid_ = 0;
  std::string tail_;
};

class UsbRttTransport final : public Transport, private Sink {
 public:
  UsbRttTransport(const project::JLinkRttSettings& s, std::wstring exe) : settings_(s), exe_(std::move(exe)) {}
  ~UsbRttTransport() override { shutdown(2000); }

  std::optional<Error> open(const std::atomic<bool>& cancel, Endpoint& endpoint) override {
    if (cancel.load()) return Error{"cancelled", "已取消"};
    const int64_t deadline = clock::monotonicUs() + int64_t{settings_.connectTimeoutMs} * 1000;
    uint16_t port = 0;
    if (auto err = allocatePort(port)) return err;
    // Locals release all resources on every early return, including allocation failure.
    auto child = std::make_unique<Commander>();
    if (auto err = child->launch(exe_, settings_, port)) return err;
    bool ready = false, connected = false;
    std::unique_ptr<Transport> stream;
    Endpoint peer;
    while (!cancel.load() && msLeft(deadline) > 0) {
      child->drain(&ready);
      if (WaitForSingleObject(child->process(), 0) == WAIT_OBJECT_0) return connectionError();
      if (ready && !connected) {
        stream = makeTcpClientTransport({"127.0.0.1", port, static_cast<uint32_t>(std::max(1, std::min(80, msLeft(deadline))))});
        if (auto err = stream->open(cancel, peer)) {
          if (err->code != "connect_timeout" && err->code != "connection_refused") return err;
        } else {
          connected = true;
        }
      }
      if (connected) {
        const auto owned = isCommanderConnection(child->pid(), port, peer.localPort);
        if (owned) {
          if (!*owned) return Error{"rtt_connect_failed", "本机 RTT 端口不属于当前 J-Link 会话，请重新打开通道"};
          commander_ = std::move(child);
          stream_ = std::move(stream);
          endpoint = {};  // USB has no user-facing network endpoint
          return std::nullopt;
        }
      }
      WaitForSingleObject(child->process(), std::min(20, msLeft(deadline)));
    }
    child->close(120, false);
    if (cancel.load()) return Error{"cancelled", "已取消"};
    return Error{"connect_timeout", "连接 J-Link 或等待 RTT 端口超时，请核对目标供电、芯片和接口，或增加连接超时"};
  }

  void start(Sink* sink) override {
    sink_ = sink;
    stream_->start(this);
  }
  WriteResult write(uint64_t peerId, const uint8_t* data, size_t len) override {
    return stream_->write(peerId, data, len);
  }
  void requestStop() override { if (stream_) stream_->requestStop(); }

  bool shutdown(int timeoutMs) override {
    const int64_t deadline = clock::monotonicUs() + int64_t{std::max(0, timeoutMs)} * 1000;
    if (stream_) streamOk_ = stream_->shutdown(msLeft(deadline));
    if (commander_) {
      if (streamOk_) {
        processOk_ = commander_->close(msLeft(deadline), true);
        commander_.reset();
      } else {
        // A stuck callback might still use the pipe. The engine retains this instance
        // in that case. End the child without releasing its handles under the callback.
        commander_->stopJob();
      }
    }
    return streamOk_ && processOk_;
  }

 private:
  // All callbacks run on the TCP reader. Commander stderr/stdout can contain driver
  // diagnostics at any time. Drain them on the reader tick without emitting RX data.
  void onReceive(const RxInfo& info, const uint8_t* data, size_t len, int64_t us) override {
    sink_->onReceive(info, data, len, us);
  }
  void onTick(int64_t us) override {
    commander_->drain();
    sink_->onTick(us);
  }
  void onStopped(bool, const Error& reason, int64_t us) override {
    sink_->onStopped(false, {"device_lost", "J-Link RTT 会话已中断，请检查探针和目标板。" + reason.message}, us);
  }
  // A client byte stream has no incoming peers or serial line status.
  void onPeerConnected(const Peer&, int64_t) override {}
  void onPeerDisconnected(uint64_t, const Error&, int64_t) override {}
  void onPeerRejected(const Peer&, const Error&, int64_t) override {}
  void onLineError(const std::vector<std::string>&, int64_t) override {}

  project::JLinkRttSettings settings_;
  std::wstring exe_;
  std::unique_ptr<Commander> commander_;
  std::unique_ptr<Transport> stream_;
  Sink* sink_ = nullptr;
  bool streamOk_ = true, processOk_ = true;
};

}  // namespace

std::unique_ptr<Transport> detail::makeUsbRttTransport(const project::JLinkRttSettings& s, const std::wstring& path) {
  return std::make_unique<UsbRttTransport>(s, path);
}

std::unique_ptr<Transport> makeJLinkRttTransport(const project::JLinkRttSettings& s) {
  if (s.mode == "bridge") return makeTcpClientTransport({s.host, s.port, s.connectTimeoutMs});
  return detail::makeUsbRttTransport(s, registeredCommander());
}

}  // namespace edt::hal
