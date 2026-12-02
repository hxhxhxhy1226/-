#include "core/clock.h"

#include <windows.h>

namespace edt::clock {

int64_t monotonicUs() {
  static const int64_t frequency = [] {
    LARGE_INTEGER f;
    QueryPerformanceFrequency(&f);
    return static_cast<int64_t>(f.QuadPart);
  }();
  LARGE_INTEGER now;
  QueryPerformanceCounter(&now);
  const int64_t ticks = now.QuadPart;
  // Split to avoid overflow of ticks * 1e6 on long uptimes.
  return ticks / frequency * 1000000 + ticks % frequency * 1000000 / frequency;
}

int64_t wallUs() {
  FILETIME ft;
  GetSystemTimePreciseAsFileTime(&ft);
  ULARGE_INTEGER v;
  v.LowPart = ft.dwLowDateTime;
  v.HighPart = ft.dwHighDateTime;
  // FILETIME counts 100 ns intervals since 1601-01-01.
  constexpr uint64_t kEpochDelta = 116444736000000000ULL;
  return static_cast<int64_t>((v.QuadPart - kEpochDelta) / 10);
}

}  // namespace edt::clock
