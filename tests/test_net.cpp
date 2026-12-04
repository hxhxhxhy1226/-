// HAL network transports (src/native/hal/net.cpp) against raw Winsock peers.
// Only 127.0.0.1 and system-assigned ports are used; every wait is bounded.

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <map>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "core/clock.h"
#include "hal/rtt_internal.h"
#include "hal/transport.h"
#include "testing.h"

using namespace edt;

namespace {

int64_t nowMs() { return edt::clock::monotonicUs() / 1000; }

void sleepMs(int ms) { std::this_thread::sleep_for(std::chrono::milliseconds(ms)); }

struct Event {
  std::string kind;  // rx, peer+, peer-, rejected, line, stopped
  hal::RxInfo info;
  std::vector<uint8_t> data;
  hal::Peer peer;
  uint64_t peerId = 0;
  hal::Error error;
  bool orderly = false;
};

class TestSink : public hal::Sink {
 public:
  void onReceive(const hal::RxInfo& info, const uint8_t* data, size_t len, int64_t) override {
    Event e;
    e.kind = "rx";
    e.info = info;
    e.peerId = info.peerId;
    if (len) e.data.assign(data, data + len);
    push(std::move(e));
  }
  void onTick(int64_t monoUs) override {
    std::lock_guard<std::mutex> lock(m_);
    ticks_.push_back(monoUs);
  }
  void onPeerConnected(const hal::Peer& peer, int64_t) override {
    Event e;
    e.kind = "peer+";
    e.peer = peer;
    e.peerId = peer.peerId;
    push(std::move(e));
  }
  void onPeerDisconnected(uint64_t peerId, const hal::Error& reason, int64_t) override {
    Event e;
    e.kind = "peer-";
    e.peerId = peerId;
    e.error = reason;
    push(std::move(e));
  }
  void onPeerRejected(const hal::Peer& peer, const hal::Error& reason, int64_t) override {
    Event e;
    e.kind = "rejected";
    e.peer = peer;
    e.error = reason;
    push(std::move(e));
  }
  void onLineError(const std::vector<std::string>&, int64_t) override {
    Event e;
    e.kind = "line";
    push(std::move(e));
  }
  void onStopped(bool orderly, const hal::Error& reason, int64_t) override {
    Event e;
    e.kind = "stopped";
    e.orderly = orderly;
    e.error = reason;
    push(std::move(e));
  }

  std::vector<Event> of(const std::string& kind) {
    std::lock_guard<std::mutex> lock(m_);
    return filter(kind);
  }
  // Waits until at least `n` events of `kind` arrived (bounded); returns all of them.
  std::vector<Event> waitKind(const std::string& kind, size_t n, int timeoutMs = 3000) {
    std::unique_lock<std::mutex> lock(m_);
    cv_.wait_for(lock, std::chrono::milliseconds(timeoutMs), [&] { return filter(kind).size() >= n; });
    return filter(kind);
  }
  // Concatenated stream bytes received for `peerId`, waiting until `n` bytes arrived.
  std::string waitText(uint64_t peerId, size_t n, int timeoutMs = 3000) {
    std::unique_lock<std::mutex> lock(m_);
    cv_.wait_for(lock, std::chrono::milliseconds(timeoutMs), [&] { return text(peerId).size() >= n; });
    return text(peerId);
  }
  std::vector<int64_t> ticks() {
    std::lock_guard<std::mutex> lock(m_);
    return ticks_;
  }

 private:
  void push(Event e) {
    {
      std::lock_guard<std::mutex> lock(m_);
      events_.push_back(std::move(e));
    }
    cv_.notify_all();
  }
  std::vector<Event> filter(const std::string& kind) const {
    std::vector<Event> out;
    for (const Event& e : events_)
      if (e.kind == kind) out.push_back(e);
    return out;
  }
  std::string text(uint64_t peerId) const {
    std::string s;
    for (const Event& e : events_)
      if (e.kind == "rx" && e.peerId == peerId) s.append(e.data.begin(), e.data.end());
    return s;
  }

  std::mutex m_;
  std::condition_variable cv_;
  std::vector<Event> events_;
  std::vector<int64_t> ticks_;
};

// ---------------------------------------------------------- raw test peers ----

struct Raw {
  SOCKET s = INVALID_SOCKET;
  Raw() = default;
  explicit Raw(SOCKET x) : s(x) {}
  Raw(Raw&& o) noexcept : s(o.s) { o.s = INVALID_SOCKET; }
  Raw& operator=(Raw&& o) noexcept {
    std::swap(s, o.s);
    return *this;
  }
  ~Raw() { close(); }
  void close() {
    if (s != INVALID_SOCKET) closesocket(s);
    s = INVALID_SOCKET;
  }
  bool valid() const { return s != INVALID_SOCKET; }
};

sockaddr_in loopback(uint16_t port) {
  sockaddr_in a{};
  a.sin_family = AF_INET;
  a.sin_port = htons(port);
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return a;
}
uint16_t localPortOf(SOCKET s) {
  sockaddr_in a{};
  int len = sizeof a;
  getsockname(s, reinterpret_cast<sockaddr*>(&a), &len);
  return ntohs(a.sin_port);
}

uint16_t peerPortOf(SOCKET s) {
  sockaddr_in a{};
  int len = sizeof a;
  getpeername(s, reinterpret_cast<sockaddr*>(&a), &len);
  return ntohs(a.sin_port);
}

Raw tcpListen(int receiveBuffer = 0) {
  Raw l(socket(AF_INET, SOCK_STREAM, IPPROTO_TCP));
  if (receiveBuffer > 0)
    setsockopt(l.s, SOL_SOCKET, SO_RCVBUF, reinterpret_cast<const char*>(&receiveBuffer), sizeof receiveBuffer);
  sockaddr_in a = loopback(0);
  if (bind(l.s, reinterpret_cast<sockaddr*>(&a), sizeof a) != 0 || listen(l.s, 8) != 0) l.close();
  return l;
}

Raw tcpConnect(uint16_t port) {
  Raw c(socket(AF_INET, SOCK_STREAM, IPPROTO_TCP));
  sockaddr_in a = loopback(port);
  if (connect(c.s, reinterpret_cast<sockaddr*>(&a), sizeof a) != 0) c.close();
  return c;
}

bool readable(SOCKET s, int timeoutMs) {
  fd_set rd;
  FD_ZERO(&rd);
  FD_SET(s, &rd);
  timeval tv{timeoutMs / 1000, (timeoutMs % 1000) * 1000};
  return select(0, &rd, nullptr, nullptr, &tv) > 0;
}

Raw acceptOne(SOCKET listener, int timeoutMs = 3000) {
  if (!readable(listener, timeoutMs)) return Raw();
  return Raw(accept(listener, nullptr, nullptr));
}

bool sendText(SOCKET s, const std::string& text) {
  return send(s, text.data(), static_cast<int>(text.size()), 0) == static_cast<int>(text.size());
}

enum class Got { Data, Eof, Timeout, Error };
struct Received {
  Got status = Got::Timeout;
  std::string data;
};
Received recvSome(SOCKET s, int timeoutMs) {
  Received r;
  if (!readable(s, timeoutMs)) return r;
  char buf[8192];
  const int got = recv(s, buf, sizeof buf, 0);
  if (got > 0) {
    r.status = Got::Data;
    r.data.assign(buf, static_cast<size_t>(got));
  } else {
    r.status = got == 0 ? Got::Eof : Got::Error;
  }
  return r;
}

// Stream bytes until `n` arrived, the peer closed, or the timeout passed.
std::string recvText(SOCKET s, size_t n, int timeoutMs = 3000) {
  std::string out;
  const int64_t end = nowMs() + timeoutMs;
  while (out.size() < n && nowMs() < end) {
    Received r = recvSome(s, static_cast<int>(std::max<int64_t>(1, end - nowMs())));
    if (r.status != Got::Data) break;
    out += r.data;
  }
  return out;
}

Raw udpSocket() {
  Raw u(socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP));
  sockaddr_in a = loopback(0);
  if (bind(u.s, reinterpret_cast<sockaddr*>(&a), sizeof a) != 0) u.close();
  return u;
}

bool sendDatagram(SOCKET s, uint16_t port, const std::string& payload) {
  sockaddr_in a = loopback(port);
  return sendto(s, payload.data(), static_cast<int>(payload.size()), 0, reinterpret_cast<sockaddr*>(&a), sizeof a) ==
         static_cast<int>(payload.size());
}

// One datagram (payload, -1 length on timeout).
std::pair<int, std::string> recvDatagram(SOCKET s, int timeoutMs = 2000) {
  if (!readable(s, timeoutMs)) return {-1, {}};
  char buf[2048];
  const int got = recv(s, buf, sizeof buf, 0);
  if (got < 0) return {-1, {}};
  return {got, std::string(buf, static_cast<size_t>(got))};
}

// A loopback port nobody listens on: bound once by the OS, then released.
uint16_t closedPort() {
  Raw l = tcpListen();
  return localPortOf(l.s);
}
project::TcpServerSettings serverSettings(uint16_t port = 0) {
  project::TcpServerSettings s;
  s.localAddress = "127.0.0.1";
  s.localPort = port;
  return s;
}

project::TcpClientSettings clientSettings(uint16_t port, uint32_t timeoutMs = 3000) {
  project::TcpClientSettings s;
  s.host = "127.0.0.1";
  s.port = port;
  s.connectTimeoutMs = timeoutMs;
  return s;
}

project::UdpSettings udpSettings(uint16_t remotePort = 0) {
  project::UdpSettings s;
  s.localAddress = "127.0.0.1";
  if (remotePort) {
    s.remoteAddress = "127.0.0.1";
    s.remotePort = remotePort;
  }
  return s;
}

std::string codeOf(const std::optional<hal::Error>& e) { return e ? e->code : std::string("(none)"); }

// open() that must succeed.
hal::Endpoint openOk(hal::Transport& t) {
  std::atomic<bool> cancel{false};
  hal::Endpoint ep;
  const auto err = t.open(cancel, ep);
  if (err) FAIL("open failed: " + err->code + " " + err->message);
  return ep;
}

const uint8_t* bytesOf(const std::string& s) { return reinterpret_cast<const uint8_t*>(s.data()); }

std::string textOf(const Event& e) { return std::string(e.data.begin(), e.data.end()); }

void note(const std::string& s) {
  std::printf("  %s\n", s.c_str());
  std::fflush(stdout);
}

DWORD handleCount() {
  DWORD n = 0;
  GetProcessHandleCount(GetCurrentProcess(), &n);
  return n;
}

std::wstring mockCommander() {
  std::wstring path(32768, L'\0');
  const DWORD length = GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
  if (!length || length >= path.size()) FAIL("cannot locate test executable");
  path.resize(path.rfind(L'\\', length - 1) + 1);
  return path + L"edt_mock_commander.exe";
}

project::JLinkRttSettings usbRtt(const char* device, uint32_t timeoutMs = 4000) {
  project::JLinkRttSettings s;
  s.mode = "usb";
  s.device = device;
  s.targetInterface = "SWD";
  s.speedKHz = 4000;
  s.serialNumber = "12345678";
  s.connectTimeoutMs = timeoutMs;
  return s;
}

}  // namespace

// ------------------------------------------------------------------ RTT ----

EDT_TEST(rtt_usb_commander_child_duplex_and_release) {
  TestSink sink;
  auto t = hal::detail::makeUsbRttTransport(usbRtt("TestMCU"), mockCommander());
  openOk(*t);
  t->start(&sink);
  const std::string pidBytes = sink.waitText(0, sizeof(DWORD));
  CHECK_EQ(pidBytes.size(), sizeof(DWORD));
  DWORD pid;
  std::memcpy(&pid, pidBytes.data(), sizeof(pid));
  HANDLE child = OpenProcess(SYNCHRONIZE, FALSE, pid);
  CHECK(child != nullptr);
  const std::string command("\0\xFF\x41\r\n", 5);
  const auto written = t->write(0, bytesOf(command), command.size());
  CHECK(!written.error);
  CHECK_EQ(written.bytesWritten, command.size());
  CHECK_EQ(sink.waitText(0, sizeof(pid) + command.size()).substr(sizeof(pid)), command);
  t->requestStop();
  const bool closed = t->shutdown(3000);
  const DWORD ended = WaitForSingleObject(child, 500);
  CloseHandle(child);
  CHECK(closed);
  CHECK_EQ(ended, DWORD{WAIT_OBJECT_0});
  CHECK(t->shutdown(3000));
}

EDT_TEST(rtt_usb_detects_failed_target_timeout_and_cancel) {
  const auto exe = mockCommander();
  hal::Endpoint ep;
  std::atomic<bool> cancel{false};
  auto noTool = hal::detail::makeUsbRttTransport(usbRtt("TestMCU"), L"");
  CHECK_EQ(codeOf(noTool->open(cancel, ep)), std::string("jlink_not_found"));
  auto missing = hal::detail::makeUsbRttTransport(usbRtt("ProbeMissing"), exe);
  CHECK_EQ(codeOf(missing->open(cancel, ep)), std::string("rtt_connect_failed"));
  auto slow = hal::detail::makeUsbRttTransport(usbRtt("ProbeSlow", 400), exe);
  CHECK_EQ(codeOf(slow->open(cancel, ep)), std::string("connect_timeout"));
  auto interrupted = hal::detail::makeUsbRttTransport(usbRtt("ProbeSlow", 10000), exe);
  std::thread trigger([&] { sleepMs(200); cancel.store(true); });
  const int64_t start = nowMs();
  const auto err = interrupted->open(cancel, ep);
  trigger.join();
  CHECK_EQ(codeOf(err), std::string("cancelled"));
  CHECK(nowMs() - start < 2000);
  CHECK(interrupted->shutdown(1000));
}

EDT_TEST(rtt_usb_reports_a_lost_session) {
  TestSink sink;
  auto t = hal::detail::makeUsbRttTransport(usbRtt("ProbeLost"), mockCommander());
  openOk(*t);
  t->start(&sink);
  CHECK_EQ(sink.waitText(0, sizeof(DWORD)).size(), sizeof(DWORD));
  const std::string message("ping");
  CHECK(!t->write(0, bytesOf(message), message.size()).error);
  const auto stopped = sink.waitKind("stopped", 1);
  CHECK_EQ(stopped.size(), size_t{1});
  CHECK(!stopped[0].orderly);
  CHECK_EQ(stopped[0].error.code, std::string("device_lost"));
  CHECK(t->shutdown(3000));
}

EDT_TEST(rtt_segger_banner_stripping_busy_conflict_and_diagnostics) {
  CHECK(hal::initNetworking());
  const auto exe = mockCommander();
  hal::Endpoint ep;
  std::atomic<bool> cancel{false};

  // 1. Specific Commander diagnostic classification
  auto noProbe = hal::detail::makeUsbRttTransport(usbRtt("ProbeMissing"), exe);
  const auto errNoProbe = noProbe->open(cancel, ep);
  CHECK_EQ(codeOf(errNoProbe), std::string("rtt_connect_failed"));
  CHECK(errNoProbe->message.find("探针") != std::string::npos);

  auto badChip = hal::detail::makeUsbRttTransport(usbRtt("UnknownChip"), exe);
  const auto errBadChip = badChip->open(cancel, ep);
  CHECK_EQ(codeOf(errBadChip), std::string("rtt_connect_failed"));
  CHECK(errBadChip->message.find("UnknownChip") != std::string::npos);

  auto noPower = hal::detail::makeUsbRttTransport(usbRtt("UnpoweredMCU"), exe);
  const auto errNoPower = noPower->open(cancel, ep);
  CHECK_EQ(codeOf(errNoPower), std::string("rtt_connect_failed"));
  CHECK(errNoPower->message.find("VTref") != std::string::npos);

  // 2. USB SEGGER Telnet banner stripped cleanly + SetRTTAddr forwarded + Go issued
  TestSink usbSink;
  project::JLinkRttSettings bannerCfg = usbRtt("BannerMCU");
  bannerCfg.rttAddress = "0x20000400";
  auto usbT = hal::detail::makeUsbRttTransport(bannerCfg, exe);
  openOk(*usbT);
  usbT->start(&usbSink);
  const std::string pidBytes = usbSink.waitText(0, sizeof(DWORD));
  CHECK_EQ(pidBytes.size(), sizeof(DWORD));
  const std::string payload("RTT-OK\r\n");
  CHECK(!usbT->write(0, bytesOf(payload), payload.size()).error);
  CHECK_EQ(usbSink.waitText(0, sizeof(DWORD) + payload.size()).substr(sizeof(DWORD)), payload);
  usbT->requestStop();
  CHECK(usbT->shutdown(3000));

  // 3. Bridge mode: chunked SEGGER banner stripped + Telnet ConfigStr sent when rttAddress set
  Raw bridgeSrv = tcpListen();
  CHECK(bridgeSrv.valid());
  project::JLinkRttSettings bridgeCfg;
  bridgeCfg.mode = "bridge";
  bridgeCfg.host = "127.0.0.1";
  bridgeCfg.port = localPortOf(bridgeSrv.s);
  bridgeCfg.rttAddress = "0x24000000 0x80000";
  bridgeCfg.connectTimeoutMs = 3000;
  TestSink bridgeSink;
  auto bridgeT = hal::makeJLinkRttTransport(bridgeCfg);
  openOk(*bridgeT);
  Raw bridgePeer = acceptOne(bridgeSrv.s);
  CHECK(bridgePeer.valid());
  bridgeT->start(&bridgeSink);
  CHECK(sendText(bridgePeer.s, "SEGGER J-Link V8.74 - Real time terminal output\r\nJ-Link OB\r\n"));
  sleepMs(15);
  CHECK(sendText(bridgePeer.s, "Process: JLink.exe\r\n\r\nMCU_BOOT_READY\r\n"));
  CHECK_EQ(bridgeSink.waitText(0, 16), std::string("MCU_BOOT_READY\r\n"));
  const std::string expectedCfg = "$$SEGGER_TELNET_ConfigStr=SetRTTSearchRanges;0x24000000 0x80000$$";
  CHECK_EQ(recvText(bridgePeer.s, expectedCfg.size()), expectedCfg);
  bridgeT->requestStop();
  CHECK(bridgeT->shutdown(3000));

  // 4. Bridge mode: SEGGER "ERROR: Connection refused - There already is an active connection." -> rtt_busy
  Raw busySrv = tcpListen();
  CHECK(busySrv.valid());
  bridgeCfg.port = localPortOf(busySrv.s);
  bridgeCfg.rttAddress.clear();
  TestSink busySink;
  auto busyT = hal::makeJLinkRttTransport(bridgeCfg);
  openOk(*busyT);
  Raw busyPeer = acceptOne(busySrv.s);
  CHECK(busyPeer.valid());
  busyT->start(&busySink);
  CHECK(sendText(busyPeer.s, "ERROR: Connection refused - There already is an active connection.\r\n"));
  busyPeer.close();
  const auto busyStopped = busySink.waitKind("stopped", 1);
  CHECK_EQ(busyStopped.size(), size_t{1});
  CHECK(!busyStopped[0].orderly);
  CHECK_EQ(busyStopped[0].error.code, std::string("rtt_busy"));
  CHECK(busySink.of("rx").empty());
  CHECK(busyT->shutdown(3000));
}

// --------------------------------------------------------------- tcpServer ----

EDT_TEST(tcp_server_tags_data_by_peer_and_writes_to_one_peer) {
  CHECK(hal::initNetworking());
  TestSink sink;
  std::atomic<uint64_t> ids{100};
  auto t = hal::makeTcpServerTransport(serverSettings(), &ids, 16);
  const hal::Endpoint ep = openOk(*t);
  CHECK_EQ(ep.localAddress, std::string("127.0.0.1"));
  CHECK(ep.localPort != 0);
  CHECK(ep.remoteAddress.empty());
  t->start(&sink);
  Raw c1 = tcpConnect(ep.localPort);
  Raw c2 = tcpConnect(ep.localPort);
  CHECK(c1.valid() && c2.valid());
  const auto conns = sink.waitKind("peer+", 2);
  CHECK_EQ(conns.size(), size_t{2});
  std::map<uint16_t, uint64_t> idByPort;
  for (const Event& e : conns) {
    CHECK_EQ(e.peer.remoteAddress, std::string("127.0.0.1"));
    idByPort[e.peer.remotePort] = e.peer.peerId;
  }
  const uint64_t id1 = idByPort[localPortOf(c1.s)];
  const uint64_t id2 = idByPort[localPortOf(c2.s)];
  CHECK(id1 > 100 && id2 > 100 && id1 != id2);
  CHECK_EQ(ids.load(), uint64_t{102});

  CHECK(sendText(c1.s, "from-one"));
  CHECK(sendText(c2.s, "from-two"));
  CHECK_EQ(sink.waitText(id1, 8), std::string("from-one"));
  CHECK_EQ(sink.waitText(id2, 8), std::string("from-two"));
  for (const Event& e : sink.of("rx")) {
    CHECK_EQ(e.info.remoteAddress, std::string("127.0.0.1"));
    CHECK_EQ(e.info.remotePort, e.peerId == id1 ? localPortOf(c1.s) : localPortOf(c2.s));
    CHECK(!e.data.empty());
  }

  const std::string reply = "only-two";
  const hal::WriteResult r = t->write(id2, bytesOf(reply), reply.size());
  CHECK(!r.error);
  CHECK_EQ(r.bytesWritten, reply.size());
  CHECK_EQ(r.remoteAddress, std::string("127.0.0.1"));
  CHECK_EQ(r.remotePort, localPortOf(c2.s));
  CHECK_EQ(recvText(c2.s, reply.size()), reply);
  CHECK(recvSome(c1.s, 200).status == Got::Timeout);  // nothing reached the other peer

  const hal::WriteResult unknown = t->write(999999, bytesOf(reply), reply.size());
  CHECK_EQ(codeOf(unknown.error), std::string("peer_not_connected"));
  CHECK_EQ(unknown.bytesWritten, size_t{0});

  t->requestStop();
  CHECK(t->shutdown(2000));
  const auto gone = sink.of("peer-");
  CHECK_EQ(gone.size(), size_t{2});
  for (const Event& e : gone) CHECK_EQ(e.error.code, std::string("stopping"));
  CHECK(sink.of("stopped").empty());
  CHECK(recvSome(c1.s, 1000).status == Got::Eof);
  CHECK(recvSome(c2.s, 1000).status == Got::Eof);
  CHECK(t->shutdown(2000));  // idempotent
}

EDT_TEST(tcp_server_peer_ids_unique_across_reconnect) {
  CHECK(hal::initNetworking());
  TestSink sink;
  std::atomic<uint64_t> ids{0};
  auto t = hal::makeTcpServerTransport(serverSettings(), &ids, 16);
  const hal::Endpoint ep = openOk(*t);
  t->start(&sink);
  Raw c1 = tcpConnect(ep.localPort);
  CHECK(c1.valid());
  const auto first = sink.waitKind("peer+", 1);
  CHECK_EQ(first.size(), size_t{1});
  const uint64_t oldId = first[0].peerId;
  c1.close();
  const auto gone = sink.waitKind("peer-", 1);
  CHECK_EQ(gone.size(), size_t{1});
  CHECK_EQ(gone[0].peerId, oldId);
  CHECK_EQ(gone[0].error.code, std::string("connection_closed"));

  Raw c2 = tcpConnect(ep.localPort);
  CHECK(c2.valid());
  const auto again = sink.waitKind("peer+", 2);
  CHECK_EQ(again.size(), size_t{2});
  const uint64_t newId = again[1].peerId;
  CHECK(newId > oldId);
  const std::string x = "x";
  CHECK_EQ(codeOf(t->write(oldId, bytesOf(x), 1).error), std::string("peer_not_connected"));
  CHECK(!t->write(newId, bytesOf(x), 1).error);
  CHECK_EQ(recvText(c2.s, 1), x);

  // A second server sharing the process-wide counter continues the sequence.
  TestSink sink2;
  auto t2 = hal::makeTcpServerTransport(serverSettings(), &ids, 16);
  const hal::Endpoint ep2 = openOk(*t2);
  t2->start(&sink2);
  Raw c3 = tcpConnect(ep2.localPort);
  const auto third = sink2.waitKind("peer+", 1);
  CHECK_EQ(third.size(), size_t{1});
  CHECK(third[0].peerId > newId);
  CHECK_EQ(ids.load(), third[0].peerId);
  t->requestStop();
  t2->requestStop();
  CHECK(t->shutdown(2000));
  CHECK(t2->shutdown(2000));
}

EDT_TEST(tcp_server_rejects_over_max_peers) {
  CHECK(hal::initNetworking());
  TestSink sink;
  std::atomic<uint64_t> ids{0};
  auto t = hal::makeTcpServerTransport(serverSettings(), &ids, 1);
  const hal::Endpoint ep = openOk(*t);
  t->start(&sink);
  Raw c1 = tcpConnect(ep.localPort);
  CHECK(c1.valid());
  const auto conns = sink.waitKind("peer+", 1);
  CHECK_EQ(conns.size(), size_t{1});

  Raw c2 = tcpConnect(ep.localPort);  // the OS completes the handshake; the transport closes it
  CHECK(c2.valid());
  const auto rejected = sink.waitKind("rejected", 1);
  CHECK_EQ(rejected.size(), size_t{1});
  CHECK_EQ(rejected[0].error.code, std::string("peer_limit"));
  CHECK_EQ(rejected[0].peer.peerId, uint64_t{0});
  CHECK_EQ(rejected[0].peer.remoteAddress, std::string("127.0.0.1"));
  CHECK_EQ(rejected[0].peer.remotePort, localPortOf(c2.s));
  const Got closed = recvSome(c2.s, 2000).status;
  CHECK(closed == Got::Eof || closed == Got::Error);
  CHECK_EQ(ids.load(), uint64_t{1});  // rejected connections take no id
  CHECK_EQ(sink.of("peer+").size(), size_t{1});

  const std::string text = "still";
  const hal::WriteResult r = t->write(conns[0].peerId, bytesOf(text), text.size());
  CHECK(!r.error);
  CHECK_EQ(recvText(c1.s, text.size()), text);

  c1.close();  // the slot becomes free again
  CHECK_EQ(sink.waitKind("peer-", 1).size(), size_t{1});
  Raw c3 = tcpConnect(ep.localPort);
  CHECK_EQ(sink.waitKind("peer+", 2).size(), size_t{2});
  CHECK_EQ(sink.of("rejected").size(), size_t{1});
  t->requestStop();
  CHECK(t->shutdown(2000));
}

EDT_TEST(tcp_server_bind_errors) {
  CHECK(hal::initNetworking());
  Raw holder = tcpListen();
  CHECK(holder.valid());
  std::atomic<uint64_t> ids{0};
  std::atomic<bool> cancel{false};
  hal::Endpoint ep;
  auto busy = hal::makeTcpServerTransport(serverSettings(localPortOf(holder.s)), &ids, 16);
  const auto err = busy->open(cancel, ep);
  CHECK_EQ(codeOf(err), std::string("address_in_use"));
  note(err ? err->message : std::string());
  CHECK(busy->shutdown(2000));

  project::TcpServerSettings bad = serverSettings();
  bad.localAddress = "not-an-address";
  auto invalid = hal::makeTcpServerTransport(bad, &ids, 16);
  CHECK_EQ(codeOf(invalid->open(cancel, ep)), std::string("address_not_available"));
  CHECK(invalid->shutdown(2000));

  // Opened but never started: shutdown releases the listening port.
  auto idle = hal::makeTcpServerTransport(serverSettings(), &ids, 16);
  const hal::Endpoint idleEp = openOk(*idle);
  CHECK(idle->shutdown(2000));
  Raw rebind(socket(AF_INET, SOCK_STREAM, IPPROTO_TCP));
  sockaddr_in a = loopback(idleEp.localPort);
  CHECK_EQ(bind(rebind.s, reinterpret_cast<sockaddr*>(&a), sizeof a), 0);
}

// --------------------------------------------------------------- tcpClient ----

EDT_TEST(tcp_client_connect_receive_write_eof) {
  CHECK(hal::initNetworking());
  Raw listener = tcpListen();
  CHECK(listener.valid());
  const uint16_t port = localPortOf(listener.s);
  TestSink sink;
  auto t = hal::makeTcpClientTransport(clientSettings(port));
  const hal::Endpoint ep = openOk(*t);
  CHECK_EQ(ep.remoteAddress, std::string("127.0.0.1"));
  CHECK_EQ(ep.remotePort, port);
  CHECK_EQ(ep.localAddress, std::string("127.0.0.1"));
  CHECK(ep.localPort != 0);
  Raw server = acceptOne(listener.s);
  CHECK(server.valid());
  CHECK_EQ(peerPortOf(server.s), ep.localPort);
  t->start(&sink);

  CHECK(sendText(server.s, "hello"));
  CHECK_EQ(sink.waitText(0, 5), std::string("hello"));
  const std::string out = "world";
  const hal::WriteResult r = t->write(0, bytesOf(out), out.size());
  CHECK(!r.error);
  CHECK_EQ(r.bytesWritten, out.size());
  CHECK_EQ(recvText(server.s, out.size()), out);

  server.close();  // orderly FIN
  const auto stopped = sink.waitKind("stopped", 1);
  CHECK_EQ(stopped.size(), size_t{1});
  CHECK(stopped[0].orderly);
  CHECK_EQ(stopped[0].error.code, std::string("connection_closed"));
  CHECK_EQ(stopped[0].error.message, std::string("对方已关闭连接"));
  const hal::WriteResult after = t->write(0, bytesOf(out), out.size());
  CHECK_EQ(codeOf(after.error), std::string("connection_closed"));
  CHECK_EQ(after.bytesWritten, size_t{0});
  t->requestStop();
  CHECK(t->shutdown(2000));
  CHECK_EQ(sink.of("stopped").size(), size_t{1});
}

EDT_TEST(tcp_client_reset_by_peer) {
  CHECK(hal::initNetworking());
  Raw listener = tcpListen();
  TestSink sink;
  auto t = hal::makeTcpClientTransport(clientSettings(localPortOf(listener.s)));
  openOk(*t);
  Raw server = acceptOne(listener.s);
  CHECK(server.valid());
  t->start(&sink);
  linger hard{};
  hard.l_onoff = 1;
  hard.l_linger = 0;
  CHECK_EQ(setsockopt(server.s, SOL_SOCKET, SO_LINGER, reinterpret_cast<const char*>(&hard), sizeof hard), 0);
  server.close();  // RST
  const auto stopped = sink.waitKind("stopped", 1);
  CHECK_EQ(stopped.size(), size_t{1});
  CHECK(!stopped[0].orderly);
  CHECK_EQ(stopped[0].error.code, std::string("connection_reset"));
  note(stopped[0].error.message);
  t->requestStop();
  CHECK(t->shutdown(2000));
}

EDT_TEST(tcp_client_connection_refused) {
  CHECK(hal::initNetworking());
  auto t = hal::makeTcpClientTransport(clientSettings(closedPort(), 5000));
  std::atomic<bool> cancel{false};
  hal::Endpoint ep;
  const int64_t begin = nowMs();
  const auto err = t->open(cancel, ep);
  const int64_t took = nowMs() - begin;
  note("refused after " + std::to_string(took) + " ms: " + (err ? err->message : std::string()));
  CHECK_EQ(codeOf(err), std::string("connection_refused"));
  CHECK(took < 4500);
  CHECK(t->shutdown(2000));
}

EDT_TEST(tcp_client_cancel_during_connect) {
  CHECK(hal::initNetworking());
  const uint16_t port = closedPort();  // Windows retries refused SYNs for ~2 s
  auto t = hal::makeTcpClientTransport(clientSettings(port, 10000));
  std::atomic<bool> cancel{false};
  hal::Endpoint ep;
  int64_t cancelAt = 0;
  std::thread canceller([&] {
    sleepMs(50);
    cancelAt = nowMs();
    cancel = true;
  });
  const auto err = t->open(cancel, ep);
  const int64_t returned = nowMs();
  canceller.join();
  if (codeOf(err) == "cancelled") {
    note("cancel honoured " + std::to_string(returned - cancelAt) + " ms after it was set");
    CHECK(returned - cancelAt <= 300);
  } else {
    note("connect was refused before the cancel (" + codeOf(err) + "); timing not measurable");
    CHECK_EQ(codeOf(err), std::string("connection_refused"));
  }
  CHECK(t->shutdown(2000));

  std::atomic<bool> preset{true};
  auto t2 = hal::makeTcpClientTransport(clientSettings(port, 10000));
  const int64_t begin = nowMs();
  CHECK_EQ(codeOf(t2->open(preset, ep)), std::string("cancelled"));
  CHECK(nowMs() - begin < 50);
  CHECK(t2->shutdown(2000));
}

EDT_TEST(tcp_client_stop_during_blocked_write) {
  CHECK(hal::initNetworking());
  Raw listener = tcpListen(4096);
  TestSink sink;
  auto t = hal::makeTcpClientTransport(clientSettings(localPortOf(listener.s)));
  openOk(*t);
  Raw server = acceptOne(listener.s);  // never reads
  CHECK(server.valid());
  t->start(&sink);
  const std::vector<uint8_t> big(size_t{32} << 20, 0x5A);
  int64_t stopAt = 0;
  std::thread stopper([&] {
    sleepMs(300);
    stopAt = nowMs();
    t->requestStop();
  });
  const hal::WriteResult r = t->write(0, big.data(), big.size());
  const int64_t returned = nowMs();
  stopper.join();
  note("stopped write: " + std::to_string(r.bytesWritten) + " of " + std::to_string(big.size()) + " bytes, " +
       std::to_string(returned - stopAt) + " ms after requestStop");
  CHECK_EQ(codeOf(r.error), std::string("stopping"));
  CHECK(r.bytesWritten > 0 && r.bytesWritten < big.size());
  CHECK(returned - stopAt <= 500);
  const std::string more = "more";
  CHECK_EQ(codeOf(t->write(0, bytesOf(more), more.size()).error), std::string("stopping"));
  CHECK(t->shutdown(2000));
  CHECK(sink.of("stopped").empty());  // never reported after requestStop
}

// ------------------------------------------------------------- lifecycle ----

EDT_TEST(open_close_cycles_without_handle_growth) {
  CHECK(hal::initNetworking());
  Raw listener = tcpListen();
  CHECK(listener.valid());
  const uint16_t port = localPortOf(listener.s);
  std::atomic<uint64_t> ids{0};
  auto cycle = [&] {
    TestSink sink;
    {
      auto server = hal::makeTcpServerTransport(serverSettings(), &ids, 4);
      const hal::Endpoint ep = openOk(*server);
      server->start(&sink);
      Raw c = tcpConnect(ep.localPort);
      CHECK_EQ(sink.waitKind("peer+", 1).size(), size_t{1});
      server->requestStop();
      CHECK(server->shutdown(2000));
    }
    {
      auto client = hal::makeTcpClientTransport(clientSettings(port));
      openOk(*client);
      Raw accepted = acceptOne(listener.s);
      CHECK(accepted.valid());
      client->start(&sink);
      client->requestStop();
      CHECK(client->shutdown(2000));
    }
    {
      auto udp = hal::makeUdpTransport(udpSettings(port), 2048);
      openOk(*udp);
      udp->start(&sink);
      udp->requestStop();
      CHECK(udp->shutdown(2000));
    }
  };
  for (int i = 0; i < 3; ++i) cycle();  // warm up lazily created Winsock/CRT handles
  sleepMs(200);
  const DWORD before = handleCount();
  for (int i = 0; i < 20; ++i) cycle();
  sleepMs(200);
  const DWORD after = handleCount();
  note("handles before " + std::to_string(before) + ", after 20 cycles " + std::to_string(after));
  CHECK(after <= before + 4);
}

// --------------------------------------------------------------------- udp ----

EDT_TEST(udp_keeps_datagram_boundaries_and_source) {
  CHECK(hal::initNetworking());
  TestSink sink;
  auto t = hal::makeUdpTransport(udpSettings(), 2048);
  const hal::Endpoint ep = openOk(*t);
  CHECK_EQ(ep.localAddress, std::string("127.0.0.1"));
  CHECK(ep.localPort != 0);
  CHECK(ep.remoteAddress.empty());
  CHECK_EQ(ep.remotePort, uint16_t{0});
  t->start(&sink);
  Raw peer = udpSocket();
  CHECK(peer.valid());
  CHECK(sendDatagram(peer.s, ep.localPort, "one"));
  CHECK(sendDatagram(peer.s, ep.localPort, "second"));
  CHECK(sendDatagram(peer.s, ep.localPort, ""));
  const auto rx = sink.waitKind("rx", 3);
  CHECK_EQ(rx.size(), size_t{3});
  const std::string expected[] = {"one", "second", ""};
  for (size_t i = 0; i < 3; ++i) {
    CHECK_EQ(textOf(rx[i]), expected[i]);
    CHECK_EQ(rx[i].info.remoteAddress, std::string("127.0.0.1"));
    CHECK_EQ(rx[i].info.remotePort, localPortOf(peer.s));
    CHECK(!rx[i].info.truncated);
  }
  const std::string out = "x";
  const hal::WriteResult r = t->write(0, bytesOf(out), out.size());
  CHECK_EQ(codeOf(r.error), std::string("no_remote"));
  CHECK_EQ(r.bytesWritten, size_t{0});
  t->requestStop();
  CHECK(t->shutdown(2000));
  CHECK(sink.of("stopped").empty());
}

EDT_TEST(udp_truncation_and_send_limits) {
  CHECK(hal::initNetworking());
  Raw peer = udpSocket();
  CHECK(peer.valid());
  const uint16_t peerPort = localPortOf(peer.s);
  TestSink sink;
  auto t = hal::makeUdpTransport(udpSettings(peerPort), 8);
  const hal::Endpoint ep = openOk(*t);
  CHECK_EQ(ep.remoteAddress, std::string("127.0.0.1"));
  CHECK_EQ(ep.remotePort, peerPort);
  t->start(&sink);
  CHECK(sendDatagram(peer.s, ep.localPort, "0123456789abcdefghij"));
  CHECK(sendDatagram(peer.s, ep.localPort, "short"));
  const auto rx = sink.waitKind("rx", 2);
  CHECK_EQ(rx.size(), size_t{2});
  CHECK(rx[0].info.truncated);
  CHECK_EQ(textOf(rx[0]), std::string("01234567"));
  CHECK_EQ(rx[0].info.remotePort, peerPort);
  CHECK(!rx[1].info.truncated);
  CHECK_EQ(textOf(rx[1]), std::string("short"));

  const std::string ping = "ping";
  const hal::WriteResult r = t->write(0, bytesOf(ping), ping.size());
  CHECK(!r.error);
  CHECK_EQ(r.bytesWritten, ping.size());
  CHECK_EQ(r.remoteAddress, std::string("127.0.0.1"));
  CHECK_EQ(r.remotePort, peerPort);
  const auto got = recvDatagram(peer.s);
  CHECK_EQ(got.first, 4);
  CHECK_EQ(got.second, ping);

  const hal::WriteResult empty = t->write(0, nullptr, 0);  // a zero-length datagram is valid
  CHECK(!empty.error);
  CHECK_EQ(empty.bytesWritten, size_t{0});
  CHECK_EQ(recvDatagram(peer.s).first, 0);

  const std::string nine = "123456789";
  const hal::WriteResult big = t->write(0, bytesOf(nine), nine.size());
  CHECK_EQ(codeOf(big.error), std::string("datagram_too_large"));
  CHECK_EQ(big.bytesWritten, size_t{0});
  note(big.error ? big.error->message : std::string());
  CHECK_EQ(recvDatagram(peer.s, 200).first, -1);  // nothing was sent
  t->requestStop();
  CHECK(t->shutdown(2000));
}

EDT_TEST(udp_icmp_unreachable_does_not_break_receive) {
  CHECK(hal::initNetworking());
  uint16_t deadPort = 0;
  {
    Raw gone = udpSocket();
    deadPort = localPortOf(gone.s);
  }
  TestSink sink;
  auto t = hal::makeUdpTransport(udpSettings(deadPort), 2048);
  const hal::Endpoint ep = openOk(*t);
  t->start(&sink);
  const std::string out = "anyone?";
  for (int i = 0; i < 3; ++i) {
    CHECK(!t->write(0, bytesOf(out), out.size()).error);
    sleepMs(30);
  }
  Raw peer = udpSocket();
  CHECK(sendDatagram(peer.s, ep.localPort, "still-here"));
  const auto rx = sink.waitKind("rx", 1);
  CHECK_EQ(rx.size(), size_t{1});
  CHECK_EQ(textOf(rx[0]), std::string("still-here"));
  CHECK(sink.of("stopped").empty());
  t->requestStop();
  CHECK(t->shutdown(2000));
}

// ------------------------------------------------------------------- ticks ----

static int64_t largestGapUs(const std::vector<int64_t>& ticks) {
  int64_t worst = 0;
  for (size_t i = 1; i < ticks.size(); ++i) worst = std::max(worst, ticks[i] - ticks[i - 1]);
  return worst;
}

EDT_TEST(udp_ticks_while_data_flows_and_while_idle) {
  CHECK(hal::initNetworking());
  TestSink sink;
  auto t = hal::makeUdpTransport(udpSettings(), 2048);
  const hal::Endpoint ep = openOk(*t);
  const int64_t started = edt::clock::monotonicUs();
  t->start(&sink);
  Raw peer = udpSocket();
  const int64_t busyUntil = nowMs() + 600;
  while (nowMs() < busyUntil) {
    sendDatagram(peer.s, ep.localPort, "tick-test");
    sleepMs(5);
  }
  sleepMs(300);  // idle phase
  t->requestStop();
  CHECK(t->shutdown(2000));
  const auto ticks = sink.ticks();
  note("udp: " + std::to_string(ticks.size()) + " ticks, " + std::to_string(sink.of("rx").size()) +
       " datagrams, largest gap " + std::to_string(largestGapUs(ticks) / 1000) + " ms");
  CHECK(ticks.size() >= 8);
  CHECK(!ticks.empty() && ticks.front() - started <= 150'000);
  CHECK(largestGapUs(ticks) <= 150'000);
  CHECK(sink.of("rx").size() >= 20);
}

EDT_TEST(tcp_ticks_while_idle) {
  CHECK(hal::initNetworking());
  TestSink serverSink;
  TestSink clientSink;
  std::atomic<uint64_t> ids{0};
  auto server = hal::makeTcpServerTransport(serverSettings(), &ids, 16);
  const hal::Endpoint ep = openOk(*server);
  server->start(&serverSink);
  auto client = hal::makeTcpClientTransport(clientSettings(ep.localPort));
  openOk(*client);
  client->start(&clientSink);
  sleepMs(500);
  client->requestStop();
  server->requestStop();
  CHECK(client->shutdown(2000));
  CHECK(server->shutdown(2000));
  for (TestSink* s : {&serverSink, &clientSink}) {
    const auto ticks = s->ticks();
    note("idle tcp: " + std::to_string(ticks.size()) + " ticks, largest gap " +
         std::to_string(largestGapUs(ticks) / 1000) + " ms");
    CHECK(ticks.size() >= 4);
    CHECK(largestGapUs(ticks) <= 150'000);
  }
  CHECK_EQ(serverSink.of("peer+").size(), size_t{1});
}

EDT_TEST(lifecycle_edges_for_all_network_transports) {
  CHECK(hal::initNetworking());
  std::atomic<uint64_t> ids{0};
  const uint16_t port = closedPort();
  auto make = [&](int kind) -> std::unique_ptr<hal::Transport> {
    if (kind == 0) return hal::makeTcpServerTransport(serverSettings(), &ids, 16);
    if (kind == 1) return hal::makeTcpClientTransport(clientSettings(port));
    return hal::makeUdpTransport(udpSettings(port), 2048);
  };
  const std::string x = "x";
  for (int kind = 0; kind < 3; ++kind) {
    auto fresh = make(kind);  // never opened
    fresh->requestStop();
    CHECK_EQ(codeOf(fresh->write(1, bytesOf(x), 1).error), std::string("stopping"));
    CHECK(fresh->shutdown(0));
    CHECK(fresh->shutdown(0));  // idempotent

    auto preset = make(kind);
    std::atomic<bool> cancel{true};
    hal::Endpoint ep;
    const int64_t begin = nowMs();
    CHECK_EQ(codeOf(preset->open(cancel, ep)), std::string("cancelled"));
    CHECK(nowMs() - begin < 50);
    CHECK(preset->shutdown(2000));
  }
  // Destroying a running transport without shutdown() stops it (bounded destructor).
  TestSink sink;
  {
    auto udp = hal::makeUdpTransport(udpSettings(), 2048);
    openOk(*udp);
    udp->start(&sink);
    sleepMs(100);
  }
  CHECK(sink.of("stopped").empty());
  CHECK(!sink.ticks().empty());
}

EDT_TEST_MAIN()
