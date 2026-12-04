// Project settings, load and save (docs/API.md section 11). The project worker shows the
// file dialogs and reads or writes project files without the engine lock; a loaded file
// is validated into a separate model and committed only after the request's checks pass
// again.
#include <cwchar>
#include <string>
#include <utility>

#include "core/engine_internal.h"
#include "core/strings.h"
#include "project/project_file.h"

namespace edt::engine {
namespace {

ops::OpError opError(const char* code, std::string message) {
  ops::OpError o;
  o.code = code;
  o.message = std::move(message);
  return o;
}

ops::OpError opError(const ApiError& e) {
  ops::OpError o;
  o.code = e.code;
  o.message = e.message;
  o.extras = e.extras;
  return o;
}

ops::OpError fileError(const project::FileError& e) {
  ops::OpError o;
  o.code = e.code;
  o.message = e.message;
  if (e.code == "invalid_project")
    o.extras["field"] = e.fieldPath.empty() ? Json(nullptr) : Json(e.fieldPath);
  return o;
}

ops::OpError userCancelled() { return opError("cancelled", "已取消选择文件"); }

ApiError projectBusyError() {
  return makeError(409, "busy", "另一个工程对话框或文件读写尚未结束");
}

// docs/API.md "加载": every channel stopped with no unfinished channel operation.
// Returns the first channel that is not, or nullptr.
const ChannelRuntime* firstBusyChannel(const Engine::Impl& d) {
  for (const auto& entry : d.runtimes)
    if (entry.second->state != ChState::Stopped || d.ops.pendingFor(entry.first) != 0)
      return entry.second.get();
  return nullptr;
}

constexpr const char* kLoadNeedsIdle = "所有通道停止且没有未完成的操作后才能加载工程";
constexpr const char* kNoDialog = "无法显示文件对话框";

// A Windows file name for the save dialog from the project name; "project.json" when
// nothing usable is left.
std::wstring suggestedFileName(const std::string& projectName) {
  std::wstring name;
  for (const wchar_t c : str::widen(projectName))
    if (c >= 0x20 && !std::wcschr(L"<>:\"/\\|?*", c)) name.push_back(c);
  const auto trimEnd = [](std::wstring& s) {
    while (!s.empty() && (s.back() == L' ' || s.back() == L'.')) s.pop_back();
  };
  const size_t first = name.find_first_not_of(L' ');
  name.erase(0, first == std::wstring::npos ? name.size() : first);
  trimEnd(name);
  if (name.size() > 100) {
    name.resize(100);
    if (name.back() >= 0xD800 && name.back() <= 0xDBFF) name.pop_back();  // split surrogate
    trimEnd(name);
  }
  if (name.empty()) name = L"project";
  return name + L".json";
}

}  // namespace

// ---------------------------------------------------------------- worker ----

void Engine::Impl::projectLoop() {
  std::unique_lock<std::mutex> lock(mu);
  for (;;) {
    projectCv.wait(lock, [this] { return projectQuit || !projectJobs.empty(); });
    if (projectQuit) {
      for (const ProjectJob& job : projectJobs)
        opFinish(job.opSeq, ops::State::Cancelled, nullptr, cancelledError(), std::nullopt);
      projectJobs.clear();
      projectBusy = false;
      return;
    }
    ProjectJob job = std::move(projectJobs.front());
    projectJobs.pop_front();
    try {
      if (job.type == ProjectJob::Type::Load)
        runLoad(job, lock);
      else
        runSave(job, lock);
    } catch (...) {
      if (!lock.owns_lock()) lock.lock();
      opFinish(job.opSeq, ops::State::Failed, nullptr,
               opError("internal_error", "工程文件操作失败"), std::nullopt);
    }
    projectBusy = !projectJobs.empty();
  }
}

void Engine::Impl::runLoad(ProjectJob& job, std::unique_lock<std::mutex>& lock) {
  opRunning(job.opSeq);
  const std::shared_ptr<PathPicker> picker = opt.picker;
  const std::wstring currentPath = projectFile ? projectFile->path : std::wstring();
  lock.unlock();
  std::string dialogError;
  std::optional<std::wstring> path;
  if (picker)
    path = picker->pickOpen(currentPath, &dialogError);
  else
    dialogError = kNoDialog;
  project::Project loaded;
  std::optional<project::FileError> fileErr;
  if (path) fileErr = project::loadProjectFile(*path, loaded);
  lock.lock();
  const auto fail = [&](ops::State s, ops::OpError e) {
    opFinish(job.opSeq, s, nullptr, std::move(e), std::nullopt);
  };
  if (shuttingDown) return fail(ops::State::Cancelled, cancelledError());
  if (!path) {
    if (dialogError.empty()) return fail(ops::State::Cancelled, userCancelled());
    return fail(ops::State::Failed, opError("io_error", dialogError));
  }
  if (fileErr) return fail(ops::State::Failed, fileError(*fileErr));
  if (loaded.channels.size() > kMaxChannels) {
    ops::OpError e = opError("invalid_project", "工程最多只能有 32 个通道");
    e.extras["field"] = "channels";
    return fail(ops::State::Failed, std::move(e));
  }
  // The project or the channels may have changed while the dialog was open.
  if (revision != job.expectedRevision) return fail(ops::State::Failed, opError(revisionConflict()));
  if (const ChannelRuntime* busy = firstBusyChannel(*this)) {
    ops::OpError e = opError("invalid_state", kLoadNeedsIdle);
    e.extras["state"] = toString(busy->state);
    return fail(ops::State::Failed, std::move(e));
  }
  // Reserved first: a failed push_back while retiring would destroy a joinable worker.
  retired.reserve(retired.size() + runtimes.size() + loaded.channels.size());
  ProjectFileInfo info = makeProjectFileInfo(*path);
  RuntimeMap next;
  try {
    for (const project::Channel& ch : loaded.channels) addRuntime(next, ch.id);
  } catch (...) {
    for (auto& entry : next) retire(std::move(entry.second));
    return fail(ops::State::Failed, opError("internal_error", "无法创建通道线程"));
  }
  for (auto& entry : runtimes) retire(std::move(entry.second));
  runtimes = std::move(next);
  project = std::move(loaded);
  ++revision;
  ++projectGeneration;
  savedRevision = baseline = revision;
  projectFile = std::move(info);
  emit("project.updated", projectUpdated("load", ""));
  Json result = Json::object();
  result["projectFile"] = toJson(projectFile);
  result["projectRevision"] = std::to_string(revision);
  opFinish(job.opSeq, ops::State::Succeeded, std::move(result), std::nullopt, std::nullopt);
}

// The snapshot taken by the request is written; configuration changed meanwhile keeps the
// project dirty. A write that completes during shutdown is still reported as written.
void Engine::Impl::runSave(ProjectJob& job, std::unique_lock<std::mutex>& lock) {
  opRunning(job.opSeq);
  const std::shared_ptr<PathPicker> picker = opt.picker;
  lock.unlock();
  std::string dialogError;
  std::optional<std::wstring> path;
  if (!job.saveAs && !job.currentPath.empty())
    path = job.currentPath;
  else if (picker)
    path = picker->pickSave(job.suggestedName, job.currentPath, &dialogError);
  else
    dialogError = kNoDialog;
  std::optional<project::FileError> fileErr;
  if (path) fileErr = project::saveProjectFile(*path, job.snapshot);
  lock.lock();
  const auto fail = [&](ops::State s, ops::OpError e) {
    opFinish(job.opSeq, s, nullptr, std::move(e), std::nullopt);
  };
  if (!path) {
    if (shuttingDown) return fail(ops::State::Cancelled, cancelledError());
    if (dialogError.empty()) return fail(ops::State::Cancelled, userCancelled());
    return fail(ops::State::Failed, opError("io_error", dialogError));
  }
  if (fileErr) return fail(ops::State::Failed, fileError(*fileErr));
  ProjectFileInfo info = makeProjectFileInfo(*path);
  savedRevision = baseline = job.expectedRevision;
  projectFile = std::move(info);
  Json saved = Json::object();
  saved["projectRevision"] = std::to_string(revision);
  saved["savedRevision"] = std::to_string(savedRevision);
  saved["dirty"] = revision != baseline;
  saved["projectFile"] = toJson(projectFile);
  emit("project.saved", std::move(saved));
  Json result = Json::object();
  result["projectFile"] = toJson(projectFile);
  result["savedRevision"] = std::to_string(savedRevision);
  opFinish(job.opSeq, ops::State::Succeeded, std::move(result), std::nullopt, std::nullopt);
}

// ---------------------------------------------------------------- requests ----

ApiResult Engine::updateSettings(const Json& body) {
  Impl& d = *impl_;
  std::lock_guard<std::mutex> lock(d.mu);
  if (d.shuttingDown) return toResult(shuttingDownError());
  if (!body.is_object()) return toResult(invalidRequest("", "请求体应为 JSON 对象"));
  if (auto k = firstUnknown(body, {"expectedRevision", "projectName", "presets", "filters",
                                   "parsers", "multiSend", "uiState"}))
    return toResult(invalidRequest(*k, *k + "：未知字段"));
  if (auto e = d.checkRevision(body)) return toResult(*e);
  if (body.size() < 2)
    return toResult(invalidRequest(
        "", "至少需要修改 projectName、presets、filters、parsers、multiSend、uiState 中的一项"));
  // applySettingsUpdate() validates the lists and their references to the channels and
  // changes `next` only when everything is valid. Running channels read parser bindings
  // from the project, so a binding change applies to the next frame.
  project::Project next = d.project;
  if (auto e = project::applySettingsUpdate(body, next)) return toResult(validationApiError(*e));
  d.project = std::move(next);
  ++d.revision;
  d.emit("project.updated", d.projectUpdated("settings", ""));
  Json out = Json::object();
  out["projectRevision"] = std::to_string(d.revision);
  return okResult(std::move(out));
}

ApiResult Engine::loadProject(const Json& body) {
  Impl& d = *impl_;
  Joiner joiner;
  std::unique_lock<std::mutex> lock(d.mu);
  if (d.shuttingDown) return toResult(shuttingDownError());
  if (!body.is_object()) return toResult(invalidRequest("", "请求体应为 JSON 对象"));
  if (auto k = firstUnknown(body, {"expectedRevision"}))
    return toResult(invalidRequest(*k, *k + "：未知字段"));
  uint64_t expected = 0;
  if (auto e = d.checkRevision(body, &expected)) return toResult(*e);
  if (const ChannelRuntime* busy = firstBusyChannel(d))
    return toResult(invalidState(*busy, kLoadNeedsIdle));
  if (d.projectBusy) return toResult(projectBusyError());
  if (!d.ops.canCreate("")) return toResult(quotaError("操作队列已满，请等待已有操作完成"));
  joiner.list = d.takeFinished();
  ProjectJob job;
  job.type = ProjectJob::Type::Load;
  job.expectedRevision = expected;
  const uint64_t seq = d.newOp(ops::Kind::ProjectLoad, "").seq;
  job.opSeq = seq;
  d.projectJobs.push_back(std::move(job));
  d.projectBusy = true;
  d.projectCv.notify_all();
  return d.waitOp(lock, seq);
}

ApiResult Engine::saveProject(const Json& body) {
  Impl& d = *impl_;
  std::unique_lock<std::mutex> lock(d.mu);
  if (d.shuttingDown) return toResult(shuttingDownError());
  if (!body.is_object()) return toResult(invalidRequest("", "请求体应为 JSON 对象"));
  if (auto k = firstUnknown(body, {"expectedRevision", "saveAs"}))
    return toResult(invalidRequest(*k, *k + "：未知字段"));
  bool saveAs = false;
  if (const auto it = body.find("saveAs"); it != body.end()) {
    if (!it->is_boolean()) return toResult(invalidRequest("saveAs", "saveAs 应为布尔值"));
    saveAs = it->get<bool>();
  }
  uint64_t expected = 0;
  if (auto e = d.checkRevision(body, &expected)) return toResult(*e);
  if (d.projectBusy) return toResult(projectBusyError());
  if (!d.ops.canCreate("")) return toResult(quotaError("操作队列已满，请等待已有操作完成"));
  ProjectJob job;
  job.type = ProjectJob::Type::Save;
  job.expectedRevision = expected;
  job.snapshot = d.project;
  job.saveAs = saveAs;
  if (d.projectFile) job.currentPath = d.projectFile->path;
  job.suggestedName = suggestedFileName(d.project.projectName);
  const uint64_t seq = d.newOp(ops::Kind::ProjectSave, "").seq;
  job.opSeq = seq;
  d.projectJobs.push_back(std::move(job));
  d.projectBusy = true;
  d.projectCv.notify_all();
  return d.waitOp(lock, seq);
}

}  // namespace edt::engine
