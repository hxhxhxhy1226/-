#include "project/project_file.h"

#include <windows.h>
#include <bcrypt.h>

#include <algorithm>
#include <cstddef>
#include <initializer_list>
#include <string>
#include <utility>

#include "core/strings.h"

namespace edt::project {
namespace {

constexpr DWORD kIoChunk = 1024 * 1024;

FileError ioError(const std::string& what, DWORD code) {
  return FileError{"io_error", what + "：" + str::systemMessage(code), ""};
}

class Handle {
 public:
  explicit Handle(HANDLE h) : h_(h) {}
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  ~Handle() { close(); }
  bool valid() const { return h_ != INVALID_HANDLE_VALUE; }
  HANDLE get() const { return h_; }
  bool close() {
    if (!valid()) return true;
    const bool ok = CloseHandle(h_) != 0;
    h_ = INVALID_HANDLE_VALUE;
    return ok;
  }

 private:
  HANDLE h_;
};

std::string tooLarge(const char* what, unsigned long long size) {
  const std::string limit = "超过 8 MiB（" + std::to_string(kMaxProjectFileBytes) + " 字节）上限";
  return std::string(what) + (size ? "为 " + std::to_string(size) + " 字节，" : "") + limit;
}

bool exists(const std::wstring& path) {
  return GetFileAttributesW(path.c_str()) != INVALID_FILE_ATTRIBUTES;
}

// 16 hex digits from the system RNG; empty if the RNG failed.
std::wstring randomSuffix() {
  unsigned char buf[8];
  if (!BCRYPT_SUCCESS(BCryptGenRandom(nullptr, buf, sizeof buf, BCRYPT_USE_SYSTEM_PREFERRED_RNG))) return {};
  static const wchar_t kHex[] = L"0123456789abcdef";
  std::wstring s;
  for (unsigned char b : buf) {
    s += kHex[b >> 4];
    s += kHex[b & 15];
  }
  return s;
}

// Absolute form of `filePath`, split into the directory (with its trailing separator)
// and the file name.
std::optional<FileError> splitPath(const std::wstring& filePath, std::wstring& full, std::wstring& dir,
                                   std::wstring& name) {
  const DWORD need = filePath.empty() ? 0 : GetFullPathNameW(filePath.c_str(), 0, nullptr, nullptr);
  if (need == 0) return ioError("无法解析保存路径", filePath.empty() ? ERROR_INVALID_NAME : GetLastError());
  full.assign(need, L'\0');
  const DWORD got = GetFullPathNameW(filePath.c_str(), need, full.data(), nullptr);
  if (got == 0 || got >= need) return ioError("无法解析保存路径", got == 0 ? GetLastError() : ERROR_INVALID_NAME);
  full.resize(got);
  const size_t sep = full.find_last_of(L"\\/");
  if (sep == std::wstring::npos || sep + 1 == full.size())
    return FileError{"io_error", "保存路径没有指向文件", ""};
  dir = full.substr(0, sep + 1);
  name = full.substr(sep + 1);
  return std::nullopt;
}

// Only NTFS and ReFS give ReplaceFileW/MoveFileExW the atomic behaviour saving relies on.
std::optional<FileError> checkFileSystem(const std::wstring& full) {
  std::wstring volume(full.size() + 2, L'\0');
  if (!GetVolumePathNameW(full.c_str(), volume.data(), static_cast<DWORD>(volume.size())))
    return ioError("无法确定保存位置所在的卷", GetLastError());
  wchar_t fs[MAX_PATH + 1] = {};
  if (!GetVolumeInformationW(volume.c_str(), nullptr, 0, nullptr, nullptr, nullptr, fs, MAX_PATH + 1))
    return ioError("无法读取保存位置所在卷的信息", GetLastError());
  for (const wchar_t* supported : {L"NTFS", L"ReFS"})
    if (CompareStringOrdinal(fs, -1, supported, -1, TRUE) == CSTR_EQUAL) return std::nullopt;
  const std::string fsName = fs[0] ? str::narrow(fs) : "未知";
  return FileError{"unsupported_filesystem",
                   "保存位置所在卷的文件系统是 " + fsName + "，不支持原子替换；请保存到 NTFS 或 ReFS 卷", ""};
}

std::optional<FileError> writeAll(HANDLE h, const std::string& bytes) {
  size_t done = 0;
  while (done < bytes.size()) {
    const DWORD chunk = static_cast<DWORD>(std::min<size_t>(bytes.size() - done, kIoChunk));
    DWORD written = 0;
    if (!WriteFile(h, bytes.data() + done, chunk, &written, nullptr))
      return ioError("写入临时文件失败", GetLastError());
    if (written == 0) return FileError{"io_error", "写入临时文件失败：系统没有接受任何数据", ""};
    done += written;
  }
  return std::nullopt;
}

// Step 2: ".<name>.<random>.tmp" next to the target, created with CREATE_NEW (a name
// collision picks a new random part), written, flushed and closed. On failure nothing is
// left behind. `suffix` returns the random part so the backup name can reuse it.
std::optional<FileError> writeTempFile(const std::wstring& dir, const std::wstring& name, const std::string& bytes,
                                       std::wstring& tmp, std::wstring& suffix) {
  for (int attempt = 0; attempt < 8; ++attempt) {
    suffix = randomSuffix();
    if (suffix.empty()) return FileError{"io_error", "无法生成临时文件名：系统随机数源不可用", ""};
    tmp = dir + L"." + name + L"." + suffix + L".tmp";
    Handle h(CreateFileW(tmp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr));
    if (!h.valid()) {
      const DWORD code = GetLastError();
      if (code == ERROR_FILE_EXISTS || code == ERROR_ALREADY_EXISTS) continue;
      return ioError("无法在保存位置创建临时文件", code);
    }
    std::optional<FileError> err = writeAll(h.get(), bytes);
    if (!err && !FlushFileBuffers(h.get())) err = ioError("无法把临时文件写入磁盘", GetLastError());
    if (!h.close() && !err) err = ioError("无法关闭临时文件", GetLastError());
    if (err) DeleteFileW(tmp.c_str());
    return err;
  }
  return FileError{"io_error", "无法创建临时文件：生成的文件名都已存在", ""};
}

}  // namespace

std::optional<FileError> atomicWriteFile(const std::wstring& filePath, const std::string& bytes) {
  std::wstring full, dir, name;
  if (auto err = splitPath(filePath, full, dir, name)) return err;
  if (auto err = checkFileSystem(full)) return err;

  bool replace = false;
  const DWORD attrs = GetFileAttributesW(full.c_str());
  if (attrs == INVALID_FILE_ATTRIBUTES) {
    const DWORD code = GetLastError();
    if (code != ERROR_FILE_NOT_FOUND) return ioError("无法访问保存位置", code);
  } else if (attrs & FILE_ATTRIBUTE_DIRECTORY) {
    return FileError{"io_error", "保存目标是文件夹，不是文件", ""};
  } else if (attrs & FILE_ATTRIBUTE_READONLY) {
    return FileError{"io_error", "目标文件是只读的，不能覆盖", ""};
  } else {
    replace = true;
  }

  std::wstring tmp, suffix;
  if (auto err = writeTempFile(dir, name, bytes, tmp, suffix)) return err;

  if (!replace) {
    // No replace flag: if a file appeared at the target meanwhile, it is not overwritten.
    if (MoveFileExW(tmp.c_str(), full.c_str(), MOVEFILE_WRITE_THROUGH)) return std::nullopt;
    const DWORD code = GetLastError();
    DeleteFileW(tmp.c_str());
    return ioError("无法把临时文件改名为工程文件", code);
  }

  const std::wstring backup = dir + L"." + name + L"." + suffix + L".bak";
  if (ReplaceFileW(full.c_str(), tmp.c_str(), backup.c_str(), REPLACEFILE_IGNORE_MERGE_ERRORS, nullptr, nullptr)) {
    DeleteFileW(backup.c_str());
    return std::nullopt;
  }
  const DWORD code = GetLastError();
  // ERROR_UNABLE_TO_MOVE_REPLACEMENT_2 leaves the old file under the backup name. The
  // check is by state rather than by code, so any such outcome is undone.
  if (!exists(full) && exists(backup) && !MoveFileExW(backup.c_str(), full.c_str(), MOVEFILE_WRITE_THROUGH)) {
    const DWORD moveCode = GetLastError();
    DeleteFileW(tmp.c_str());
    return ioError("替换工程文件失败（" + str::systemMessage(code) + "），原文件已改名为 " + str::narrow(backup) +
                       "，未能改回",
                   moveCode);
  }
  DeleteFileW(tmp.c_str());
  return ioError("无法替换原工程文件，原文件保持不变", code);
}

std::optional<FileError> loadProjectFile(const std::wstring& filePath, Project& out) {
  std::string bytes;
  {
    Handle h(CreateFileW(filePath.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                         FILE_FLAG_SEQUENTIAL_SCAN, nullptr));
    if (!h.valid()) return ioError("无法打开工程文件", GetLastError());
    if (GetFileType(h.get()) != FILE_TYPE_DISK) return FileError{"io_error", "所选路径不是普通文件", ""};
    LARGE_INTEGER size{};
    if (!GetFileSizeEx(h.get(), &size)) return ioError("无法读取工程文件的大小", GetLastError());
    if (static_cast<unsigned long long>(size.QuadPart) > kMaxProjectFileBytes)
      return FileError{"too_large", tooLarge("工程文件", static_cast<unsigned long long>(size.QuadPart)), ""};
    // Read to the end with a cap, in case the file grows while it is read.
    bytes.resize(static_cast<size_t>(size.QuadPart) + 1);
    size_t total = 0;
    while (true) {
      if (total == bytes.size()) {
        if (total > kMaxProjectFileBytes) return FileError{"too_large", tooLarge("工程文件", 0), ""};
        bytes.resize(std::min(bytes.size() * 2, kMaxProjectFileBytes + 1));
      }
      DWORD got = 0;
      const DWORD want = static_cast<DWORD>(std::min<size_t>(bytes.size() - total, kIoChunk));
      if (!ReadFile(h.get(), bytes.data() + total, want, &got, nullptr))
        return ioError("读取工程文件失败", GetLastError());
      if (got == 0) break;
      total += got;
    }
    bytes.resize(total);
  }

  if (bytes.compare(0, 2, "\xFF\xFE") == 0 || bytes.compare(0, 2, "\xFE\xFF") == 0)
    return FileError{"invalid_json", "工程文件是 UTF-16 编码，请另存为 UTF-8", ""};
  Json doc;
  try {
    // nlohmann::json skips one leading UTF-8 BOM itself (a second one is an error) and
    // counts the BOM bytes in the error offset.
    doc = Json::parse(bytes.cbegin(), bytes.cend());
  } catch (const Json::parse_error& e) {
    const size_t offset = static_cast<size_t>(e.byte);  // 1-based, counted from the file start
    const size_t before = std::min(offset > 0 ? offset - 1 : 0, bytes.size());
    const auto newlines = std::count(bytes.cbegin(), bytes.cbegin() + static_cast<std::ptrdiff_t>(before), '\n');
    return FileError{"invalid_json", "工程文件不是有效的 UTF-8 JSON：第 " + std::to_string(offset) + " 字节（第 " +
                                         std::to_string(newlines + 1) + " 行）附近出错", ""};
  } catch (const Json::exception&) {  // out_of_range 406: a number too large for a double
    return FileError{"invalid_json", "工程文件不是有效的 JSON：包含超出范围的数值", ""};
  }
  Project p;
  if (auto err = parseProject(doc, p)) return FileError{"invalid_project", "工程内容不合法：" + err->text(), err->path};
  out = std::move(p);
  return std::nullopt;
}

std::optional<FileError> saveProjectFile(const std::wstring& filePath, const Project& p) {
  // Validate before serialization: an empty multiSend is omitted for v1 compatibility,
  // so invalid/nondefault empty models must not silently disappear and overwrite a file.
  if (auto err = validate(p))
    return FileError{"invalid_project", "工程内容不合法，未保存：" + err->text(), err->path};
  const Json doc = toJson(p);
  // Only write what loadProjectFile() accepts, so a saved file always loads again.
  Project check;
  if (auto err = parseProject(doc, check))
    return FileError{"invalid_project", "工程内容不合法，未保存：" + err->text(), err->path};
  std::string text;
  try {
    text = doc.dump(2);
  } catch (const Json::exception&) {  // type_error 316 (invalid UTF-8); parseProject rejects it first
    return FileError{"invalid_project", "工程中有无效的 UTF-8 文本，未保存", ""};
  }
  text += '\n';
  if (text.size() > kMaxProjectFileBytes)
    return FileError{"too_large", tooLarge("工程文件", text.size()) + "，保存后将无法再加载，未保存", ""};
  return atomicWriteFile(filePath, text);
}

}  // namespace edt::project
