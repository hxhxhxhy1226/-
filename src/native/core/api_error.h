#pragma once
// Error and result values shared by the engine and the HTTP layer (docs/API.md "错误").
// Every error body has the form
//   {"error": {"code", "message", "timestampUs", "channelId", "field", ...extras}}
// where message is Chinese and never contains credentials.

#include <string>
#include <utility>

#include "core/clock.h"
#include "core/json.h"

namespace edt {

struct ApiError {
  int status = 500;
  std::string code;
  std::string message;
  std::string channelId;         // "" -> null
  std::string field;             // "" -> null
  Json extras = Json::object();  // projectRevision, state, reason, exceptionCode, ...
};

struct ApiResult {
  int status = 200;
  Json body = Json::object();
};

inline ApiError makeError(int status, std::string code, std::string message,
                          std::string field = {}, std::string channelId = {}) {
  ApiError e;
  e.status = status;
  e.code = std::move(code);
  e.message = std::move(message);
  e.field = std::move(field);
  e.channelId = std::move(channelId);
  return e;
}

inline Json errorObject(const ApiError& e, int64_t timestampUs) {
  Json o = Json::object();
  o["code"] = e.code;
  o["message"] = e.message;
  o["timestampUs"] = std::to_string(timestampUs);
  o["channelId"] = e.channelId.empty() ? Json(nullptr) : Json(e.channelId);
  o["field"] = e.field.empty() ? Json(nullptr) : Json(e.field);
  if (e.extras.is_object()) {
    for (auto it = e.extras.begin(); it != e.extras.end(); ++it) o[it.key()] = it.value();
  }
  return o;
}

inline ApiResult toResult(const ApiError& e) {
  ApiResult r;
  r.status = e.status;
  r.body = Json::object();
  r.body["error"] = errorObject(e, clock::wallUs());
  return r;
}

inline ApiResult okResult(Json body, int status = 200) {
  ApiResult r;
  r.status = status;
  r.body = std::move(body);
  return r;
}

}  // namespace edt
