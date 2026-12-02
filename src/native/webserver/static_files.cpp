#include "webserver/static_files.h"

#include <windows.h>

#include <cstring>

#include "core/strings.h"
#include "web_manifest.h"

namespace edt::web {
namespace {

constexpr LONGLONG kMaxFileBytes = 4 * 1024 * 1024;

bool endsWith(const std::string& s, const char* suffix) {
  const size_t n = std::strlen(suffix);
  return s.size() >= n && s.compare(s.size() - n, n, suffix) == 0;
}

}  // namespace

const char* findStaticFile(const std::string& name) {
  const std::string wanted = name.empty() ? std::string("index.html") : name;
  for (const char* const* f = kStaticFiles; *f; ++f)
    if (wanted == *f) return *f;
  return nullptr;
}

const char* contentTypeFor(const std::string& name) {
  if (endsWith(name, ".html")) return "text/html; charset=utf-8";
  if (endsWith(name, ".css")) return "text/css; charset=utf-8";
  if (endsWith(name, ".js")) return "text/javascript; charset=utf-8";
  if (endsWith(name, ".svg")) return "image/svg+xml";
  if (endsWith(name, ".ico")) return "image/x-icon";
  return "application/octet-stream";
}

std::optional<std::string> readStaticFile(const std::wstring& root, const char* name) {
  if (root.empty() || !name) return std::nullopt;
  std::wstring path = root;
  if (path.back() != L'\\' && path.back() != L'/') path += L'\\';
  path += str::widen(name);
  const HANDLE h = CreateFileW(path.c_str(), GENERIC_READ,
                               FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                               OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return std::nullopt;
  std::optional<std::string> result;
  LARGE_INTEGER size{};
  if (GetFileSizeEx(h, &size) && size.QuadPart >= 0 && size.QuadPart <= kMaxFileBytes) {
    std::string body(static_cast<size_t>(size.QuadPart), '\0');
    size_t total = 0;
    bool ok = true;
    while (ok && total < body.size()) {
      DWORD got = 0;
      ok = ReadFile(h, &body[total], static_cast<DWORD>(body.size() - total), &got, nullptr) &&
           got > 0;
      total += got;
    }
    if (ok) result = std::move(body);
  }
  CloseHandle(h);
  return result;
}

std::wstring defaultWebRoot() {
  std::wstring buf(MAX_PATH, L'\0');
  for (;;) {
    const DWORD n = GetModuleFileNameW(nullptr, &buf[0], static_cast<DWORD>(buf.size()));
    if (n == 0) return std::wstring();
    if (n < buf.size()) {
      buf.resize(n);
      break;
    }
    if (buf.size() >= 32768) return std::wstring();
    buf.resize(buf.size() * 2);
  }
  const size_t slash = buf.find_last_of(L"\\/");
  if (slash == std::wstring::npos) return std::wstring();
  return buf.substr(0, slash + 1) + L"web";
}

}  // namespace edt::web
