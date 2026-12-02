#pragma once
// One JSON type for the whole backend. ordered_json keeps member order, so saved
// project files and API bodies read top-down in the documented order.

#include <nlohmann/json.hpp>

namespace edt {
using Json = nlohmann::ordered_json;
}  // namespace edt
