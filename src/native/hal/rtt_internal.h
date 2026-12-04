#pragma once

#include "hal/transport.h"

namespace edt::hal::detail {

// The product supplies the registered SEGGER installation. Native tests can substitute
// a local Commander fixture to exercise process, pipe and socket lifetimes without USB.
std::unique_ptr<Transport> makeUsbRttTransport(const project::JLinkRttSettings& settings,
                                               const std::wstring& commanderPath);

// Locate SEGGER J-Link Commander (JLink.exe) from trusted machine/user registry keys or
// official Program Files directories. Never searches PATH, CWD or project files.
std::wstring findInstalledJLinkCommander();

}  // namespace edt::hal::detail
