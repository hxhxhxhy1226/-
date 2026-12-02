#pragma once
#include <cstddef>
#include <string>
#include <string_view>

namespace edt::str {

// UTF-8 <-> UTF-16 for Win32 W APIs. Invalid input sequences become U+FFFD.
std::wstring widen(std::string_view utf8);
std::string narrow(std::wstring_view wide);

// Text of a Win32/Winsock error code (FormatMessageW, system language), trimmed and
// followed by " (错误码 N)". Never empty.
std::string systemMessage(unsigned long errorCode);

bool isValidUtf8(std::string_view s);
// Number of Unicode code points; only meaningful for valid UTF-8.
size_t utf8Length(std::string_view s);

}  // namespace edt::str
