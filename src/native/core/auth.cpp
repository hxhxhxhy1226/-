#include "core/auth.h"

#include <algorithm>
#include <iterator>

#include "core/clock.h"
#include "core/crypto.h"

namespace edt::auth {
namespace {

template <class Map>
void dropOldest(Map& m) {
  auto oldest = m.begin();
  for (auto it = m.begin(); it != m.end(); ++it)
    if (it->second.seq < oldest->second.seq) oldest = it;
  if (oldest != m.end()) m.erase(oldest);
}

bool iequalsPrefix(std::string_view s, std::string_view prefix) {
  if (s.size() < prefix.size()) return false;
  for (size_t i = 0; i < prefix.size(); ++i) {
    char a = s[i], b = prefix[i];
    if (a >= 'A' && a <= 'Z') a = static_cast<char>(a - 'A' + 'a');
    if (b >= 'A' && b <= 'Z') b = static_cast<char>(b - 'A' + 'a');
    if (a != b) return false;
  }
  return true;
}

}  // namespace

SessionManager::SessionManager(Limits limits) : limits_(limits) {}

SessionManager::Expiry SessionManager::expiryIn(int64_t ttlUs) const {
  return Expiry{clock::monotonicUs() + ttlUs, clock::wallUs() + ttlUs};
}

void SessionManager::rememberExpired(const std::string& digest) {
  expired_.push_back(digest);
  while (expired_.size() > limits_.maxRememberedExpired) expired_.pop_front();
}

void SessionManager::dropExpiredLocked(int64_t nowMono, int64_t nowWall) {
  for (auto it = codes_.begin(); it != codes_.end();)
    it = it->second.expiry.passed(nowMono, nowWall) ? codes_.erase(it) : std::next(it);
  for (auto it = tickets_.begin(); it != tickets_.end();)
    it = it->second.expiry.passed(nowMono, nowWall) ? tickets_.erase(it) : std::next(it);
  for (auto it = sessions_.begin(); it != sessions_.end();) {
    if (it->second.expiry.passed(nowMono, nowWall)) {
      rememberExpired(it->first);
      it = sessions_.erase(it);
    } else {
      ++it;
    }
  }
}

std::string SessionManager::issueLaunchCode() {
  std::string code = crypto::token();
  std::lock_guard<std::mutex> lock(mu_);
  dropExpiredLocked(clock::monotonicUs(), clock::wallUs());
  while (!codes_.empty() && codes_.size() >= limits_.maxCodes) dropOldest(codes_);
  codes_[crypto::sha256(code)] = Code{++seq_, expiryIn(limits_.codeTtlUs)};
  return code;
}

std::optional<Exchanged> SessionManager::exchange(std::string_view code) {
  const std::string digest = crypto::sha256(code);
  std::string token = crypto::token();
  std::lock_guard<std::mutex> lock(mu_);
  const int64_t nowMono = clock::monotonicUs(), nowWall = clock::wallUs();
  auto it = codes_.find(digest);
  if (it == codes_.end()) return std::nullopt;
  const bool expired = it->second.expiry.passed(nowMono, nowWall);
  codes_.erase(it);
  if (expired) return std::nullopt;
  dropExpiredLocked(nowMono, nowWall);
  while (!sessions_.empty() && sessions_.size() >= limits_.maxSessions) {
    auto oldest = sessions_.begin();
    for (auto s = sessions_.begin(); s != sessions_.end(); ++s)
      if (s->second.id < oldest->second.id) oldest = s;
    rememberExpired(oldest->first);
    sessions_.erase(oldest);
  }
  Session s{++seq_, expiryIn(limits_.sessionTtlUs)};
  sessions_[crypto::sha256(token)] = s;
  Exchanged out;
  out.token = std::move(token);
  out.session = SessionInfo{s.id, s.expiry.wallUs};
  return out;
}

Check SessionManager::authorize(std::string_view authorization, SessionInfo* out) {
  constexpr std::string_view kScheme = "Bearer ";
  if (!iequalsPrefix(authorization, kScheme)) return Check::Unauthorized;
  std::string_view token = authorization.substr(kScheme.size());
  if (token.empty() || token.size() > 256) return Check::Unauthorized;
  const std::string digest = crypto::sha256(token);
  std::lock_guard<std::mutex> lock(mu_);
  auto it = sessions_.find(digest);
  if (it == sessions_.end()) {
    return std::find(expired_.begin(), expired_.end(), digest) != expired_.end()
               ? Check::Expired
               : Check::Unauthorized;
  }
  if (it->second.expiry.passed(clock::monotonicUs(), clock::wallUs())) {
    rememberExpired(it->first);
    sessions_.erase(it);
    return Check::Expired;
  }
  if (out) *out = SessionInfo{it->second.id, it->second.expiry.wallUs};
  return Check::Ok;
}

Ticket SessionManager::issueTicket(const SessionInfo& session, uint64_t afterEventId) {
  std::string ticket = crypto::token();
  std::lock_guard<std::mutex> lock(mu_);
  dropExpiredLocked(clock::monotonicUs(), clock::wallUs());
  while (!tickets_.empty() && tickets_.size() >= limits_.maxTickets) dropOldest(tickets_);
  PendingTicket t{++seq_, session.sessionId, afterEventId, expiryIn(limits_.ticketTtlUs)};
  tickets_[crypto::sha256(ticket)] = t;
  return Ticket{std::move(ticket), t.expiry.wallUs};
}

std::optional<TicketClaim> SessionManager::redeemTicket(std::string_view ticket) {
  if (ticket.empty() || ticket.size() > 256) return std::nullopt;
  const std::string digest = crypto::sha256(ticket);
  std::lock_guard<std::mutex> lock(mu_);
  const int64_t nowMono = clock::monotonicUs(), nowWall = clock::wallUs();
  auto it = tickets_.find(digest);
  if (it == tickets_.end()) return std::nullopt;
  const PendingTicket t = it->second;
  tickets_.erase(it);
  if (t.expiry.passed(nowMono, nowWall)) return std::nullopt;
  for (auto& [d, s] : sessions_) {
    if (s.id != t.sessionId) continue;
    if (s.expiry.passed(nowMono, nowWall)) return std::nullopt;
    return TicketClaim{SessionInfo{s.id, s.expiry.wallUs}, t.afterEventId};
  }
  return std::nullopt;
}

bool SessionManager::sessionValid(uint64_t sessionId) {
  std::lock_guard<std::mutex> lock(mu_);
  const int64_t nowMono = clock::monotonicUs(), nowWall = clock::wallUs();
  for (auto& [d, s] : sessions_)
    if (s.id == sessionId) return !s.expiry.passed(nowMono, nowWall);
  return false;
}

void SessionManager::revokeAll() {
  std::lock_guard<std::mutex> lock(mu_);
  for (auto& [d, s] : sessions_) rememberExpired(d);
  sessions_.clear();
  codes_.clear();
  tickets_.clear();
}

size_t SessionManager::sessionCount() {
  std::lock_guard<std::mutex> lock(mu_);
  return sessions_.size();
}

}  // namespace edt::auth
