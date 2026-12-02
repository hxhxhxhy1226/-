#pragma once
// Randomness and hashing from the Windows system provider (BCrypt). Used for launch
// codes, session tokens, event-stream tickets and instance/channel IDs.

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace edt::crypto {

// BCryptGenRandom(BCRYPT_USE_SYSTEM_PREFERRED_RNG). Throws std::runtime_error
// ("系统随机数源不可用") if the system source fails; callers never fall back.
void fill(uint8_t* out, size_t len);
uint64_t randomU64();

// base64url (RFC 4648 §5) without padding of `len` random bytes.
std::string randomBase64Url(size_t len);
// 32 random bytes = 256 bits, 43 characters. Launch codes, tokens and tickets.
inline std::string token() { return randomBase64Url(32); }
// Lower-case hex of `len` random bytes (instanceId: 16 bytes -> 32 characters).
std::string randomHex(size_t len);

// SHA-256 digest (32 raw bytes) of `data`.
std::string sha256(std::string_view data);

// Comparison whose duration does not depend on where the inputs differ.
bool constantTimeEqual(std::string_view a, std::string_view b);

}  // namespace edt::crypto
