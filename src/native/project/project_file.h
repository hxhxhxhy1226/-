#pragma once
// Project file load and atomic save (docs/ARCHITECTURE.md "加载"/"保存").

#include <optional>
#include <string>

#include "project/project.h"

namespace edt::project {

constexpr size_t kMaxProjectFileBytes = 8 * 1024 * 1024;

struct FileError {
  // "io_error"            reading/writing/renaming failed (message includes the system text)
  // "too_large"           file larger than kMaxProjectFileBytes
  // "invalid_json"        not UTF-8 JSON (message includes the byte offset)
  // "invalid_project"     JSON is valid but parseProject() rejected it (fieldPath set)
  // "unsupported_filesystem"  target volume is not NTFS or ReFS, so atomic replace is unavailable
  std::string code;
  std::string message;    // Chinese, user-facing
  std::string fieldPath;  // only for invalid_project
};

// Reads at most kMaxProjectFileBytes, accepts an optional UTF-8 BOM, parses strictly
// (no comments, no trailing garbage) and validates with parseProject().
std::optional<FileError> loadProjectFile(const std::wstring& filePath, Project& out);

// Serializes toJson(p) with 2-space indentation and a final "\n", then atomicWriteFile().
// Writes nothing and refuses a model that parseProject() would reject (invalid_project,
// fieldPath set) or text larger than kMaxProjectFileBytes (too_large), so every saved
// file loads again.
std::optional<FileError> saveProjectFile(const std::wstring& filePath, const Project& p);

// Atomic write in the target's directory:
//  1. Reject volumes whose file system is not NTFS or ReFS (GetVolumePathNameW +
//     GetVolumeInformationW) with "unsupported_filesystem"; nothing is written.
//  2. Create ".<name>.<random>.tmp" next to the target with CREATE_NEW, write all bytes,
//     FlushFileBuffers, CloseHandle.
//  3. Target absent: MoveFileExW(tmp, target, MOVEFILE_WRITE_THROUGH) (no replace flag).
//     Target present: ReplaceFileW(target, tmp, backup, REPLACEFILE_IGNORE_MERGE_ERRORS...)
//     with a backup name next to it; delete the backup on success. If ReplaceFileW reports
//     ERROR_UNABLE_TO_MOVE_REPLACEMENT_2 the backup is moved back to the target name.
//  4. On any failure the temp file is deleted and the old target is left as it was.
// The old file is never deleted before the new one is in place.
std::optional<FileError> atomicWriteFile(const std::wstring& filePath, const std::string& bytes);

}  // namespace edt::project
