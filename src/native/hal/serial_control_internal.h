#pragma once
// Native-only serial control algorithm and its narrow Win32 seam. No public HAL,
// HTTP or project setting can select an injected implementation. SerialTransport
// always uses nativeSerialControlApi(); tests alone provide fake function pointers.
#include <windows.h>
#include <winioctl.h>

#include <atomic>

namespace edt::hal::detail {

// Documented ntddser.h IOCTL_SERIAL_SET/CLR_DTR/RTS values. Only user-mode
// Windows headers are needed; no kernel/WDK structures or runtime dependencies.
inline constexpr DWORD kSetDtrIoctl = CTL_CODE(FILE_DEVICE_SERIAL_PORT, 9, METHOD_BUFFERED, FILE_ANY_ACCESS);
inline constexpr DWORD kClearDtrIoctl = CTL_CODE(FILE_DEVICE_SERIAL_PORT, 10, METHOD_BUFFERED, FILE_ANY_ACCESS);
inline constexpr DWORD kSetRtsIoctl = CTL_CODE(FILE_DEVICE_SERIAL_PORT, 12, METHOD_BUFFERED, FILE_ANY_ACCESS);
inline constexpr DWORD kClearRtsIoctl = CTL_CODE(FILE_DEVICE_SERIAL_PORT, 13, METHOD_BUFFERED, FILE_ANY_ACCESS);
inline constexpr DWORD kControlWaitMs = 1000;
inline constexpr DWORD kControlCancelWaitMs = 1000;

// Owned by SerialShared, not by a stack frame. If cancellation is not completed,
// the transport keeps this storage and its event/handle alive even after shutdown.
// Never clear stuck or reset/reuse overlapped, even if the driver later completes.
struct SerialControlState {
  OVERLAPPED overlapped{};
  std::atomic<bool> stuck{false};
};

struct SerialControlApi {
  void* context = nullptr;
  bool (*resetEvent)(void*, HANDLE) = nullptr;
  bool (*issue)(void*, HANDLE, DWORD, OVERLAPPED*) = nullptr;
  DWORD (*waitControl)(void*, HANDLE, HANDLE, DWORD) = nullptr;
  bool (*cancel)(void*, HANDLE, OVERLAPPED*) = nullptr;
  DWORD (*waitCancellation)(void*, HANDLE, DWORD) = nullptr;
  bool (*collect)(void*, HANDLE, OVERLAPPED*) = nullptr;
  DWORD (*lastError)(void*) = nullptr;
};

enum class SerialControlStatus { Succeeded, Failed, Stopping, Stuck };
struct SerialControlResult {
  SerialControlStatus status = SerialControlStatus::Failed;
  DWORD error = 0;
  bool timedOut = false;
};

const SerialControlApi& nativeSerialControlApi();
// Called only on the channel worker. The caller guarantees that port/controlEvent/
// stopEvent remain live until return, and (when state.stuck) beyond shutdown.
// No engine/handle lock is held across any API call. A pending control waits at
// most 1 s, then requests cancellation and waits at most another 1 s. A final
// confirmed completion wins over stop/timeout; otherwise the physical pin is unknown.
SerialControlResult runSerialLineControl(SerialControlState& state, HANDLE port,
                                        HANDLE controlEvent, HANDLE stopEvent,
                                        const std::atomic<bool>& stopping, DWORD code,
                                        const SerialControlApi& api);

}  // namespace edt::hal::detail
