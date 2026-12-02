// Serial transport tests that need no hardware.
//
// No virtual serial pair (e.g. com0com) is installed on the build machine and none may be
// installed for the tests, so data I/O, line errors, write timeouts, requestStop during a
// blocked write, a blocking CreateFileW (Bluetooth SPP) and device removal are not
// exercised here. Real enumerated ports are never opened (opening raises DTR, which can
// reset or disturb an attached device). Covered: enumeration, error mapping for missing
// ports and invalid names/settings, cancellation, the lifecycle without an open port and
// handle hygiene across failed opens.

#include <windows.h>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <string>
#include <thread>
#include <vector>

#include "core/clock.h"
#include "hal/transport.h"
#include "testing.h"

namespace {

using edt::hal::Endpoint;
using edt::hal::SerialPortInfo;
using edt::project::SerialSettings;

void note(const std::string& s) {
  std::printf("  %s\n", s.c_str());
  std::fflush(stdout);
}

// Same rule as the transport: "COM<n>", n in 1..9999 without a leading zero.
unsigned comNumberOf(const std::string& name) {
  if (name.size() < 4 || name.size() > 7 || name.compare(0, 3, "COM") != 0 || name[3] == '0') return 0;
  unsigned n = 0;
  for (size_t i = 3; i < name.size(); ++i) {
    if (name[i] < '0' || name[i] > '9') return 0;
    n = n * 10 + static_cast<unsigned>(name[i] - '0');
  }
  return n;
}

// A COM number from 200 up that no driver currently reports.
std::string unusedPort() {
  const auto list = edt::hal::enumerateSerialPorts();
  for (unsigned n = 200; n < 10000; ++n) {
    const std::string name = "COM" + std::to_string(n);
    bool used = false;
    for (const auto& p : list) used = used || p.portName == name;
    if (!used) return name;
  }
  return "COM9999";
}

SerialSettings settingsFor(const std::string& port) {
  SerialSettings s;
  s.portName = port;
  return s;
}

int64_t msSince(int64_t startUs) { return (edt::clock::monotonicUs() - startUs) / 1000; }

DWORD handleCount() {
  DWORD n = 0;
  GetProcessHandleCount(GetCurrentProcess(), &n);
  return n;
}

bool contains(const std::string& s, const std::string& part) { return s.find(part) != std::string::npos; }

std::string describe(const std::optional<edt::hal::Error>& err) {
  return err ? err->code + " " + err->message : std::string("ok");
}

}  // namespace

EDT_TEST(enumeration_sorted_unique_and_well_formed) {
  std::vector<SerialPortInfo> list;
  bool threw = false;
  try {
    list = edt::hal::enumerateSerialPorts();
  } catch (...) {
    threw = true;
  }
  CHECK(!threw);
  note(std::to_string(list.size()) + " port(s)");
  unsigned previous = 0;
  for (const auto& p : list) {
    note(p.portName + " | " + p.friendlyName);
    const unsigned n = comNumberOf(p.portName);
    CHECK(n != 0);
    CHECK_EQ(p.portName, "COM" + std::to_string(n));
    CHECK(n > previous);  // sorted by number and unique
    CHECK(!p.friendlyName.empty());
    previous = n;
  }
}

EDT_TEST(open_missing_port_reports_port_not_found) {
  const std::string port = unusedPort();
  note("using " + port);
  // Lower case is accepted and reported under the canonical name.
  std::string lower = port;
  for (char& c : lower) c = static_cast<char>(c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c);
  for (const std::string& name : {port, lower}) {
    auto t = edt::hal::makeSerialTransport(settingsFor(name));
    std::atomic<bool> cancel{false};
    Endpoint ep;
    const int64_t start = edt::clock::monotonicUs();
    const auto err = t->open(cancel, ep);
    const int64_t ms = msSince(start);
    note(name + " -> " + describe(err) + " (" + std::to_string(ms) + " ms)");
    CHECK(err.has_value());
    CHECK_EQ(err->code, std::string("port_not_found"));
    CHECK(contains(err->message, "不存在"));
    CHECK(contains(err->message, port));
    CHECK(ms < 2000);
    CHECK(t->shutdown(1000));
    CHECK(t->shutdown(1000));  // idempotent
  }
}

EDT_TEST(open_invalid_port_name_reports_port_not_found) {
  const char* const names[] = {"", "COM0", "COM01", "LPT1", "COM3X", "\\\\.\\COM3", "COM12345", "NUL", "COM 3"};
  for (const char* name : names) {
    auto t = edt::hal::makeSerialTransport(settingsFor(name));
    std::atomic<bool> cancel{false};
    Endpoint ep;
    const auto err = t->open(cancel, ep);
    note(std::string("\"") + name + "\" -> " + describe(err));
    CHECK(err.has_value());
    CHECK_EQ(err->code, std::string("port_not_found"));
    CHECK(contains(err->message, "串口名称无效"));
    CHECK(t->shutdown(1000));
  }
}

EDT_TEST(invalid_settings_rejected_before_opening) {
  // On a missing port: unsupported_settings (not port_not_found) proves the settings are
  // checked before CreateFileW.
  const std::string port = unusedPort();
  std::vector<SerialSettings> bad(8, settingsFor(port));
  bad[0].dataBits = 9;
  bad[1].dataBits = 4;
  bad[2].baudRate = 0;
  bad[3].parity = static_cast<edt::project::Parity>(9);
  bad[4].stopBits = static_cast<edt::project::StopBits>(7);
  bad[5].dataBits = 5;
  bad[5].stopBits = edt::project::StopBits::Two;
  bad[6].dataBits = 8;
  bad[6].stopBits = edt::project::StopBits::OnePointFive;
  bad[7].flowControl = static_cast<edt::project::FlowControl>(7);
  for (const auto& s : bad) {
    auto t = edt::hal::makeSerialTransport(s);
    std::atomic<bool> cancel{false};
    Endpoint ep;
    const auto err = t->open(cancel, ep);
    note(describe(err));
    CHECK(err.has_value());
    CHECK_EQ(err->code, std::string("unsupported_settings"));
    CHECK(contains(err->message, port));
    CHECK(t->shutdown(1000));
  }
}

EDT_TEST(preset_cancel_returns_cancelled) {
  auto t = edt::hal::makeSerialTransport(settingsFor(unusedPort()));
  std::atomic<bool> cancel{true};
  Endpoint ep;
  const int64_t start = edt::clock::monotonicUs();
  const auto err = t->open(cancel, ep);
  const int64_t ms = msSince(start);
  CHECK(err.has_value());
  CHECK_EQ(err->code, std::string("cancelled"));
  CHECK(ms < 50);
  CHECK(t->shutdown(1000));
}

// CreateFileW on a missing port returns at once, so this races the cancel against the
// failure: either outcome is fine, but open() must return promptly and clean up.
EDT_TEST(cancel_during_open_returns_promptly) {
  const std::string port = unusedPort();
  for (int i = 0; i < 5; ++i) {
    auto t = edt::hal::makeSerialTransport(settingsFor(port));
    std::atomic<bool> cancel{false};
    Endpoint ep;
    std::thread canceller([&cancel] {
      std::this_thread::sleep_for(std::chrono::milliseconds(1));
      cancel = true;
    });
    const int64_t start = edt::clock::monotonicUs();
    const auto err = t->open(cancel, ep);
    const int64_t ms = msSince(start);
    canceller.join();
    note(describe(err) + " (" + std::to_string(ms) + " ms)");
    CHECK(err.has_value());
    CHECK(err->code == "cancelled" || err->code == "port_not_found");
    CHECK(ms < 300);
    CHECK(t->shutdown(1000));
  }
}

EDT_TEST(lifecycle_without_open) {
  const uint8_t data[4] = {1, 2, 3, 4};
  auto t = edt::hal::makeSerialTransport(settingsFor(unusedPort()));
  const auto before = t->write(0, data, sizeof(data));
  CHECK(before.error.has_value());
  CHECK_EQ(before.error->code, std::string("io_error"));
  CHECK_EQ(before.bytesWritten, size_t{0});
  t->requestStop();
  t->requestStop();  // repeatable, never blocks
  const auto after = t->write(0, data, sizeof(data));
  CHECK(after.error.has_value());
  CHECK_EQ(after.error->code, std::string("stopping"));
  CHECK_EQ(after.bytesWritten, size_t{0});
  std::atomic<bool> cancel{false};
  Endpoint ep;
  const auto err = t->open(cancel, ep);  // a stopped transport does not open
  CHECK(err.has_value());
  CHECK_EQ(err->code, std::string("cancelled"));
  CHECK(t->shutdown(0));
  CHECK(t->shutdown(0));
}

EDT_TEST(failed_opens_do_not_leak_handles) {
  const std::string port = unusedPort();
  auto cycle = [&port] {
    auto t = edt::hal::makeSerialTransport(settingsFor(port));
    std::atomic<bool> cancel{false};
    Endpoint ep;
    const auto err = t->open(cancel, ep);
    const bool expected = err && err->code == "port_not_found";
    return t->shutdown(1000) && expected;
  };
  cycle();  // warm up lazily created process state
  Sleep(200);
  const DWORD before = handleCount();
  int good = 0;
  for (int i = 0; i < 20; ++i) good += cycle() ? 1 : 0;
  Sleep(200);  // let the detached open helpers exit
  const DWORD after = handleCount();
  note("handles before " + std::to_string(before) + ", after " + std::to_string(after));
  CHECK_EQ(good, 20);
  CHECK(after <= before + 4);
}

EDT_TEST(read_timeouts_scale_with_baud_and_clamp_safely) {
  auto make = [](uint32_t baud, int dataBits = 8,
                 edt::project::Parity parity = edt::project::Parity::None,
                 edt::project::StopBits stop = edt::project::StopBits::One) {
    SerialSettings s;
    s.portName = "COM3";
    s.baudRate = baud;
    s.dataBits = dataBits;
    s.parity = parity;
    s.stopBits = stop;
    return edt::hal::computeSerialReadTimeouts(s);
  };

  // High baud rates clamp at lower bound 4 ms and never use Win32 MAXDWORD immediate-1B return.
  for (uint32_t baud : {19200u, 115200u, 921600u, 1000000u, 2000000u}) {
    const auto t = make(baud);
    CHECK(t.intervalMs != MAXDWORD);
    CHECK(t.totalMultiplierMs == 0);
    CHECK(t.intervalMs == 4);
    CHECK(t.totalConstantMs >= 40 && t.totalConstantMs <= 50);
  }

  // 9600 8N1 (10 bits): 10000/9600 * 3.5 = 3.65 ms -> ceil 4 ms.
  CHECK_EQ(make(9600).intervalMs, uint32_t{4});
  // 9600 8E1 (11 bits): 11000/9600 * 3.5 = 4.01 ms -> ceil 5 ms.
  CHECK_EQ(make(9600, 8, edt::project::Parity::Even, edt::project::StopBits::One).intervalMs, uint32_t{5});
  // 4800 8N1 (10 bits): 10000/4800 * 3.5 = 7.29 ms -> ceil 8 ms.
  CHECK_EQ(make(4800).intervalMs, uint32_t{8});
  // 2400 8N1 (10 bits): 10000/2400 * 3.5 = 14.58 ms -> ceil 15 ms.
  CHECK_EQ(make(2400).intervalMs, uint32_t{15});
  // 1200 8N1 (10 bits): 29.17 ms -> clamped at upper bound 20 ms (still > 2x char time at 1200 8E2).
  const auto slow = make(1200);
  CHECK_EQ(slow.intervalMs, uint32_t{20});
  CHECK(slow.intervalMs < slow.totalConstantMs);
  // Defensive extreme low / zero baud rate never overflows or exceeds upper clamp.
  CHECK_EQ(make(300).intervalMs, uint32_t{20});
  CHECK_EQ(make(0).intervalMs, uint32_t{20});
  CHECK_EQ(make(0).totalMultiplierMs, uint32_t{0});
}

EDT_TEST_MAIN()
