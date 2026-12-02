#pragma once
// Page resources (docs/API.md section 12). Only the top-level .html, .css, .js, .svg and
// .ico files that were in web/ at build time are served (web_manifest.h); every other
// path is 404. Files are read from a directory located from the executable, never from
// the working directory.

#include <optional>
#include <string>

namespace edt::web {

// The whitelisted file for a request path segment ("" names index.html), or nullptr.
// Names match exactly, case included.
const char* findStaticFile(const std::string& name);

// Content type by extension of a whitelisted name (docs/API.md section 12).
const char* contentTypeFor(const std::string& name);

// Reads `name` from directory `root`. nullopt if it is missing, unreadable or larger
// than 4 MiB.
std::optional<std::string> readStaticFile(const std::wstring& root, const char* name);

// "<directory of the executable>\web", or "" if the executable path is unavailable.
std::wstring defaultWebRoot();

}  // namespace edt::web
