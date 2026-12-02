#pragma once
// Minimal self-contained test harness (no external framework).
//
//   #include "testing.h"
//   EDT_TEST(crc_matches_vector) { CHECK_EQ(edt::modbus::crc16(p, n), 0x0BC4); }
//   EDT_TEST_MAIN()
//
// A test binary fails when a check fails, a test throws, or nothing ran at all:
// an empty suite is not a pass. `test_x.exe <substring>` runs matching tests only.

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <exception>
#include <iomanip>
#include <ostream>
#include <sstream>
#include <string>
#include <type_traits>
#include <utility>
#include <vector>

namespace edt::test {

struct TestCase {
  const char* name;
  void (*fn)();
};

inline std::vector<TestCase>& registry() {
  static std::vector<TestCase> r;
  return r;
}

struct Registrar {
  Registrar(const char* name, void (*fn)()) { registry().push_back({name, fn}); }
};

struct CheckFailed : std::exception {
  std::string message;
  explicit CheckFailed(std::string m) : message(std::move(m)) {}
  const char* what() const noexcept override { return message.c_str(); }
};

inline long long& checksRun() {
  static long long n = 0;
  return n;
}

template <typename T, typename = void>
struct IsStreamable : std::false_type {};
template <typename T>
struct IsStreamable<T, std::void_t<decltype(std::declval<std::ostream&>() << std::declval<const T&>())>>
    : std::true_type {};

inline std::string show(const std::vector<uint8_t>& v) {
  std::ostringstream os;
  os << '[';
  for (size_t i = 0; i < v.size(); ++i) {
    if (i) os << ' ';
    os << std::hex << std::uppercase << std::setw(2) << std::setfill('0') << int(v[i]);
  }
  os << ']';
  return os.str();
}
inline std::string show(const std::string& s) { return "\"" + s + "\""; }
inline std::string show(const char* s) { return s ? show(std::string(s)) : std::string("(null)"); }
inline std::string show(bool b) { return b ? "true" : "false"; }
inline std::string show(uint8_t v) { return std::to_string(int(v)); }
template <typename T>
std::string show(const T& v);
template <typename T>
std::string show(const std::vector<T>& v) {
  std::string s = "[";
  for (size_t i = 0; i < v.size(); ++i) {
    if (i) s += ", ";
    s += show(static_cast<T>(v[i]));
  }
  return s + "]";
}
template <typename T>
std::string show(const T& v) {
  if constexpr (std::is_enum_v<T>) {
    return std::to_string(static_cast<long long>(v));
  } else if constexpr (IsStreamable<T>::value) {
    std::ostringstream os;
    os << v;
    return os.str();
  } else {
    return "(value)";
  }
}

inline int runAll(int argc, char** argv) {
  const char* filter = argc > 1 ? argv[1] : nullptr;
  int ran = 0;
  int failed = 0;
  for (const auto& tc : registry()) {
    if (filter && !std::strstr(tc.name, filter)) continue;
    ++ran;
    try {
      tc.fn();
      std::printf("[ PASS ] %s\n", tc.name);
    } catch (const CheckFailed& e) {
      ++failed;
      std::printf("[ FAIL ] %s\n         %s\n", tc.name, e.what());
    } catch (const std::exception& e) {
      ++failed;
      std::printf("[ FAIL ] %s\n         unexpected exception: %s\n", tc.name, e.what());
    } catch (...) {
      ++failed;
      std::printf("[ FAIL ] %s\n         unknown exception\n", tc.name);
    }
    std::fflush(stdout);
  }
  std::printf("%d test(s), %d failed, %lld check(s)\n", ran, failed, checksRun());
  if (ran == 0 || checksRun() == 0) {
    std::printf("no tests or checks ran: an empty suite is not a pass\n");
    return 2;
  }
  return failed ? 1 : 0;
}

}  // namespace edt::test

#define EDT_TEST(name)                                                             \
  static void edt_test_##name();                                                   \
  static ::edt::test::Registrar edt_test_reg_##name(#name, &edt_test_##name);      \
  static void edt_test_##name()

#define EDT_FAIL_AT(msg)                                                           \
  throw ::edt::test::CheckFailed(std::string(__FILE__) + ":" +                     \
                                 std::to_string(__LINE__) + ": " + (msg))

#define CHECK(cond)                                                                \
  do {                                                                             \
    ++::edt::test::checksRun();                                                    \
    if (!(cond)) EDT_FAIL_AT(std::string("CHECK(" #cond ")"));                     \
  } while (0)

#define CHECK_EQ(a, b)                                                             \
  do {                                                                             \
    ++::edt::test::checksRun();                                                    \
    /* Own the values: temporary.at() references expire at the semicolon. */       \
    const auto edt_a_ = (a);                                                       \
    const auto edt_b_ = (b);                                                       \
    if (!(edt_a_ == edt_b_))                                                       \
      EDT_FAIL_AT(std::string("CHECK_EQ(" #a ", " #b "): ") +                      \
                  ::edt::test::show(edt_a_) + " != " + ::edt::test::show(edt_b_)); \
  } while (0)

#define CHECK_NE(a, b)                                                             \
  do {                                                                             \
    ++::edt::test::checksRun();                                                    \
    const auto edt_a_ = (a);                                                       \
    const auto edt_b_ = (b);                                                       \
    if (edt_a_ == edt_b_)                                                          \
      EDT_FAIL_AT(std::string("CHECK_NE(" #a ", " #b "): both ") +                 \
                  ::edt::test::show(edt_a_));                                      \
  } while (0)

#define FAIL(msg) EDT_FAIL_AT(std::string(msg))

#define EDT_TEST_MAIN() \
  int main(int argc, char** argv) { return ::edt::test::runAll(argc, argv); }
