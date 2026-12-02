#pragma once
#include <cstdint>

namespace edt::clock {

// Monotonic microseconds (QueryPerformanceCounter). Use for every timeout, deadline and
// RTU silence measurement. Never use for timestamps shown to the user.
int64_t monotonicUs();

// UTC microseconds since 1970-01-01 (GetSystemTimePreciseAsFileTime). Used only for
// event/operation timestamps; may jump when the system clock is changed.
int64_t wallUs();

}  // namespace edt::clock
