#include "core/crypto.h"

#include <windows.h>
#include <bcrypt.h>

#include <algorithm>
#include <stdexcept>

namespace edt::crypto {
namespace {

bool ntSuccess(NTSTATUS status) { return status >= 0; }

[[noreturn]] void fail(const char* what) { throw std::runtime_error(what); }

// Algorithm handles may be shared between threads; hash objects may not, so each
// sha256() call creates its own.
BCRYPT_ALG_HANDLE sha256Provider() {
  static BCRYPT_ALG_HANDLE handle = [] {
    BCRYPT_ALG_HANDLE h = nullptr;
    if (!ntSuccess(BCryptOpenAlgorithmProvider(&h, BCRYPT_SHA256_ALGORITHM, nullptr, 0)))
      fail("系统哈希算法不可用");
    return h;
  }();
  return handle;
}

}  // namespace

void fill(uint8_t* out, size_t len) {
  while (len > 0) {
    const ULONG chunk = static_cast<ULONG>(std::min<size_t>(len, 1u << 20));
    if (!ntSuccess(BCryptGenRandom(nullptr, out, chunk, BCRYPT_USE_SYSTEM_PREFERRED_RNG)))
      fail("系统随机数源不可用");
    out += chunk;
    len -= chunk;
  }
}

uint64_t randomU64() {
  uint8_t b[8];
  fill(b, sizeof b);
  uint64_t v = 0;
  for (uint8_t x : b) v = (v << 8) | x;
  return v;
}

std::string randomBase64Url(size_t len) {
  static const char kAlphabet[] =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  std::vector<uint8_t> b(len);
  fill(b.data(), b.size());
  std::string out;
  out.reserve((len * 4 + 2) / 3);
  size_t i = 0;
  for (; i + 3 <= len; i += 3) {
    const uint32_t v = (uint32_t(b[i]) << 16) | (uint32_t(b[i + 1]) << 8) | b[i + 2];
    out += kAlphabet[(v >> 18) & 63];
    out += kAlphabet[(v >> 12) & 63];
    out += kAlphabet[(v >> 6) & 63];
    out += kAlphabet[v & 63];
  }
  if (len - i == 1) {
    const uint32_t v = uint32_t(b[i]) << 16;
    out += kAlphabet[(v >> 18) & 63];
    out += kAlphabet[(v >> 12) & 63];
  } else if (len - i == 2) {
    const uint32_t v = (uint32_t(b[i]) << 16) | (uint32_t(b[i + 1]) << 8);
    out += kAlphabet[(v >> 18) & 63];
    out += kAlphabet[(v >> 12) & 63];
    out += kAlphabet[(v >> 6) & 63];
  }
  SecureZeroMemory(b.data(), b.size());
  return out;
}

std::string randomHex(size_t len) {
  static const char kDigits[] = "0123456789abcdef";
  std::vector<uint8_t> b(len);
  fill(b.data(), b.size());
  std::string out;
  out.reserve(len * 2);
  for (uint8_t x : b) {
    out += kDigits[x >> 4];
    out += kDigits[x & 15];
  }
  return out;
}

std::string sha256(std::string_view data) {
  BCRYPT_HASH_HANDLE hash = nullptr;
  if (!ntSuccess(BCryptCreateHash(sha256Provider(), &hash, nullptr, 0, nullptr, 0, 0)))
    fail("系统哈希算法不可用");
  std::string digest(32, '\0');
  const bool ok =
      ntSuccess(BCryptHashData(hash, reinterpret_cast<PUCHAR>(const_cast<char*>(data.data())),
                               static_cast<ULONG>(data.size()), 0)) &&
      ntSuccess(BCryptFinishHash(hash, reinterpret_cast<PUCHAR>(digest.data()),
                                 static_cast<ULONG>(digest.size()), 0));
  BCryptDestroyHash(hash);
  if (!ok) fail("系统哈希算法不可用");
  return digest;
}

bool constantTimeEqual(std::string_view a, std::string_view b) {
  if (a.size() != b.size()) return false;
  unsigned char diff = 0;
  for (size_t i = 0; i < a.size(); ++i)
    diff |= static_cast<unsigned char>(a[i]) ^ static_cast<unsigned char>(b[i]);
  return diff == 0;
}

}  // namespace edt::crypto
