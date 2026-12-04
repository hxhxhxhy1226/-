// DTR/RTS changes run on the channel worker, never concurrently with destruction.
#include "core/clock.h"
#include "core/engine_internal.h"

namespace edt::engine {
void Engine::Impl::runLines(ChannelRuntime& rt, Job& job, std::unique_lock<std::mutex>& lock) {
  if (rt.state != ChState::Running || !rt.inst || !rt.inst->transport) {
    opFinish(job.opSeq, ops::State::Cancelled, nullptr, cancelledError(), std::nullopt);
    return;
  }
  Instance* inst = rt.inst.get();
  const auto current = [&] {
    return runtime(rt.id) == &rt && rt.inst.get() == inst && rt.state == ChState::Running;
  };
  const auto publishLines = [&] {
    if (!current()) return;
    Json event = Json::object();
    event["channelId"] = rt.id;
    event["modemLines"] = modemLinesJson(*inst);
    emit("channel.lines", std::move(event));
  };
  const auto finishError = [&](const hal::Error& error) {
    // A reader callback or close may already have moved/stopped this instance. Never
    // overwrite that newer state. onStopped queues a Reap, so the old instance stays
    // alive until this worker job has returned, including while it is unlocked.
    if ((error.code == "device_lost" || error.code == "control_timeout") && current())
      onStopped(rt, *inst, false, error, clock::monotonicUs());
    const bool cancelled = error.code == "stopping" || error.code == "cancelled";
    ops::OpError e;
    e.code = error.code;
    e.message = error.message;
    opFinish(job.opSeq, cancelled ? ops::State::Cancelled : ops::State::Failed,
             nullptr, cancelled ? cancelledError() : e, std::nullopt);
  };
  // Reject the whole combined request before touching DTR under hardware flow control.
  if (job.rts.has_value() && !inst->rtsControllable) {
    finishError(hal::Error{"unsupported_settings",
                         "当前串口启用了 RTS/CTS 硬件流控，无法手动切换 RTS 电平"});
    return;
  }
  opRunning(job.opSeq);
  const auto applyLine = [&](bool isDtr, bool level) {
    if (!current()) {
      if (rt.state == ChState::Error && rt.reason)
        finishError(*rt.reason);
      else
        opFinish(job.opSeq, ops::State::Cancelled, nullptr, cancelledError(), std::nullopt);
      return false;
    }
    auto& line = isDtr ? inst->dtr : inst->rts;
    // The driver may change the physical pin before returning. Do not advertise the
    // old level in snapshots while the call is pending, or after an uncertain error.
    line.reset();
    publishLines();
    std::optional<hal::Error> error;
    lock.unlock();
    try {
      error = inst->transport->setModemLines(isDtr ? std::optional<bool>(level) : std::nullopt,
                                           isDtr ? std::nullopt : std::optional<bool>(level));
    } catch (...) {
      error = hal::Error{"io_error", "引脚控制结果未知，请核对设备"};
    }
    lock.lock();
    if (!error) line = level;  // only this pin has been confirmed; never infer the other
    publishLines();
    if (error) {
      finishError(*error);
      return false;
    }
    return true;
  };
  // Reacquire the engine lock between the two controls: close or device loss must
  // prevent a second physical change, but a confirmed first change is not rolled back.
  if (job.dtr.has_value() && !applyLine(true, *job.dtr)) return;
  if (job.rts.has_value() && !applyLine(false, *job.rts)) return;
  Json result = Json::object();
  // All requested controls really completed. Preserve that success if close won the
  // race, but never return stale live line levels for a closing/lost/replaced channel.
  result["modemLines"] = current() ? modemLinesJson(*inst) : Json(nullptr);
  opFinish(job.opSeq, ops::State::Succeeded, std::move(result), std::nullopt, std::nullopt);
}
}  // namespace edt::engine
