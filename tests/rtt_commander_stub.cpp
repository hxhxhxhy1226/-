// Test-only counterpart for a USB RTT session. Verifies Commander arguments and
// stdin commands, exposes its own loopback channel 0 and echoes bytes verbatim.
#include <winsock2.h>
#include <windows.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <string>
#include <thread>

namespace {

void serve(SOCKET listener, bool dropOnWrite, bool sendBanner) {
  const SOCKET peer = accept(listener, nullptr, nullptr);
  closesocket(listener);
  if (peer == INVALID_SOCKET) return;
  if (sendBanner) {
    constexpr char banner[] =
        "SEGGER J-Link V8.74 - Real time terminal output\r\n"
        "J-Link Pro V5.10, SN=12345678\r\n"
        "Process: JLink.exe\r\n\r\n";
    send(peer, banner, sizeof(banner) - 1, 0);
  }
  const DWORD pid = GetCurrentProcessId();
  send(peer, reinterpret_cast<const char*>(&pid), sizeof(pid), 0);
  char buf[2048];
  for (int n; (n = recv(peer, buf, sizeof(buf), 0)) > 0;) {
    if (dropOnWrite) break;
    // More than the control pipe capacity, after open(): make sure diagnostic
    // output is consumed while the RTT data socket remains usable.
    const std::string diagnostic(32768, 'X');
    std::fwrite(diagnostic.data(), 1, diagnostic.size(), stdout);
    std::fflush(stdout);
    for (int offset = 0; offset < n;) {
      const int written = send(peer, buf + offset, n - offset, 0);
      if (written <= 0) { closesocket(peer); return; }
      offset += written;
    }
  }
  closesocket(peer);
}

}  // namespace

int main(int argc, char** argv) {
  if (argc % 2 != 1) return 2;
  std::map<std::string, std::string> args;
  for (int i = 1; i + 1 < argc; i += 2) args.emplace(argv[i], argv[i + 1]);
  if (args["-NoGui"] != "1" || args["-AutoConnect"] != "1" || args["-ExitOnError"] != "1" ||
      args["-Speed"] != "4000" || args["-If"] != "SWD" || args["-SelectEmuBySN"] != "12345678") return 2;
  const std::string device = args["-Device"];
  if (device == "ProbeMissing") { std::puts("Connecting to J-Link via USB...FAILED: Cannot connect to J-Link."); std::fflush(stdout); return 1; }
  if (device == "UnknownChip") { std::puts("Unknown device \"UnknownChip\" selected."); std::fflush(stdout); return 1; }
  if (device == "UnpoweredMCU") { std::puts("VTref=0.000V\nCannot connect to target."); std::fflush(stdout); return 1; }
  if (device == "ProbeSlow") { Sleep(15000); return 1; }
  if (device != "TestMCU" && device != "ProbeLost" && device != "BannerMCU") return 2;
  WSADATA wsa{};
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return 3;
  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  const int port = std::atoi(args["-RTTTelnetPort"].c_str());
  if (port <= 0 || port > 65535) return 3;
  addr.sin_port = htons(static_cast<unsigned short>(port));
  SOCKET listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (listener == INVALID_SOCKET || bind(listener, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0 ||
      listen(listener, 1) != 0) return 3;
  std::thread(serve, listener, device == "ProbeLost", device == "BannerMCU").detach();

  bool restartDisabled = false;
  bool cpuGo = false;
  char line[256];
  while (std::fgets(line, sizeof(line), stdin)) {
    line[std::strcspn(line, "\r\n")] = 0;
    if (std::strcmp(line, "exec SetRestartOnClose = 0") == 0) restartDisabled = true;
    else if (std::strncmp(line, "exec SetRTTAddr = 0x", 20) == 0) {}
    else if (std::strncmp(line, "exec SetRTTSearchRanges = 0x", 28) == 0) {}
    else if (std::strcmp(line, "g") == 0 && restartDisabled) cpuGo = true;
    else if (std::strcmp(line, "?") == 0 && restartDisabled && cpuGo) {
      std::puts("Available commands are:"); std::fflush(stdout);
    } else if (std::strcmp(line, "exit") == 0) return 0;
    else return 4;
  }
  return 0;
}
