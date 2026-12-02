#pragma once
// Launch codes, sessions and event-stream tickets (docs/API.md "会话",
// docs/ARCHITECTURE.md "本机服务与安全").
//  * Launch code: 256 random bits, single use, 60 s, at most 8 unredeemed.
//  * Session token: 256 random bits, 8 h from issue, no renewal, at most 16 (the oldest is
//    revoked). A process restart invalidates everything because nothing is persisted.
//  * Ticket: 256 random bits, single use, 15 s, bound to one session and one cursor.
// Only SHA-256 digests of credentials are stored. A credential is expired once either
// the monotonic clock or the wall clock says so, so neither sleep nor clock changes
// extend it. Thread-safe.

#include <cstddef>
#include <cstdint>
#include <deque>
#include <map>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>

namespace edt::auth {

struct Limits {
  int64_t codeTtlUs = 60LL * 1000000;
  int64_t ticketTtlUs = 15LL * 1000000;
  int64_t sessionTtlUs = 8LL * 3600 * 1000000;
  size_t maxCodes = 8;
  size_t maxSessions = 16;
  size_t maxTickets = 32;
  size_t maxRememberedExpired = 64;
};

enum class Check { Ok, Unauthorized, Expired };

struct SessionInfo {
  uint64_t sessionId = 0;
  int64_t expiresAtUs = 0;  // wall clock (reported to the page)
};

struct Exchanged {
  std::string token;
  SessionInfo session;
};

struct Ticket {
  std::string ticket;
  int64_t expiresAtUs = 0;  // wall clock
};

struct TicketClaim {
  SessionInfo session;
  uint64_t afterEventId = 0;
};

class SessionManager {
 public:
  explicit SessionManager(Limits limits = {});

  std::string issueLaunchCode();
  // Redeems a launch code (single use, also when it turns out to be expired).
  std::optional<Exchanged> exchange(std::string_view code);
  // `authorization` is the raw Authorization header value ("Bearer <token>").
  Check authorize(std::string_view authorization, SessionInfo* out);
  Ticket issueTicket(const SessionInfo& session, uint64_t afterEventId);
  // Single use; fails if the ticket is unknown or expired or its session ended.
  std::optional<TicketClaim> redeemTicket(std::string_view ticket);
  bool sessionValid(uint64_t sessionId);
  void revokeAll();
  size_t sessionCount();

 private:
  struct Expiry {
    int64_t monoUs = 0;
    int64_t wallUs = 0;
    bool passed(int64_t nowMono, int64_t nowWall) const {
      return nowMono >= monoUs || nowWall >= wallUs;
    }
  };
  struct Code { uint64_t seq; Expiry expiry; };
  struct Session { uint64_t id; Expiry expiry; };
  struct PendingTicket { uint64_t seq; uint64_t sessionId; uint64_t afterEventId; Expiry expiry; };

  Expiry expiryIn(int64_t ttlUs) const;
  void rememberExpired(const std::string& digest);
  void dropExpiredLocked(int64_t nowMono, int64_t nowWall);

  Limits limits_;
  std::mutex mu_;
  uint64_t seq_ = 0;
  std::map<std::string, Code> codes_;            // digest -> code
  std::map<std::string, Session> sessions_;      // digest -> session
  std::map<std::string, PendingTicket> tickets_; // digest -> ticket
  std::deque<std::string> expired_;              // digests of ended sessions
};

}  // namespace edt::auth
