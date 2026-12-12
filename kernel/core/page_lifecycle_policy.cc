#include "page_lifecycle_policy.h"

#include <algorithm>
#include <cstdint>
#include <string_view>

namespace agent_kernel::core {

namespace {

// Elapsed milliseconds between two monotonic timestamps, clamped at zero so
// that a clock rollback (later timestamp in the "past" position) reads as 0.
// The difference is taken in unsigned arithmetic, so extreme timestamps cannot
// trigger signed overflow UB, and saturates at INT64_MAX.
int64_t ElapsedMs(int64_t now_ms, int64_t earlier_ms) {
  if (now_ms <= earlier_ms) {
    return 0;
  }
  const uint64_t elapsed =
      static_cast<uint64_t>(now_ms) - static_cast<uint64_t>(earlier_ms);
  if (elapsed > static_cast<uint64_t>(INT64_MAX)) {
    return INT64_MAX;
  }
  return static_cast<int64_t>(elapsed);
}

}  // namespace

PageLifecycleAction DecidePageLifecycle(const PageLifecycleInput& input) {
  if (!input.discard_enabled) {
    return PageLifecycleAction::kKeep;
  }
  if (input.idle_threshold_ms <= 0) {
    return PageLifecycleAction::kKeep;
  }
  if (input.persistent_open || input.view_attached || input.user_active ||
      input.has_open_dialog || input.media_capturing || input.native_tab) {
    return PageLifecycleAction::kKeep;
  }
  const int64_t idle_ms = ElapsedMs(input.now_ms, input.last_activity_ms);
  if (idle_ms < input.idle_threshold_ms) {
    return PageLifecycleAction::kKeep;
  }
  return PageLifecycleAction::kDiscard;
}

MemoryPressureLevel DecideMemoryPressure(const MemoryBudgetInput& input) {
  // A budget without a positive hard limit is disabled, and a negative
  // reading (e.g. a failed PSS query) is not usable: never notify.
  if (input.hard_limit_bytes <= 0 || input.total_pss_bytes < 0) {
    return MemoryPressureLevel::kNone;
  }
  if (ElapsedMs(input.now_ms, input.last_notify_ms) < input.min_interval_ms) {
    return MemoryPressureLevel::kNone;
  }

  if (input.total_pss_bytes >= input.hard_limit_bytes) {
    return MemoryPressureLevel::kCritical;
  }
  // A non-positive soft limit means "no soft limit". A soft limit above the
  // hard limit is clamped down to it, so the moderate tier collapses into
  // the critical tier instead of raising the hard limit.
  const int64_t soft_limit =
      std::min(input.soft_limit_bytes, input.hard_limit_bytes);
  if (soft_limit > 0 && input.total_pss_bytes >= soft_limit) {
    return MemoryPressureLevel::kModerate;
  }
  return MemoryPressureLevel::kNone;
}

bool ParseIdleThresholdSeconds(std::string_view text, int64_t* out_seconds) {
  if (out_seconds == nullptr || text.empty()) {
    return false;
  }
  int64_t value = 0;
  for (const char c : text) {
    if (c < '0' || c > '9') {
      return false;
    }
    const int64_t digit = static_cast<int64_t>(c - '0');
    if (value > (kMaxIdleThresholdSeconds - digit) / 10) {
      // Would exceed the accepted maximum (also covers int64 overflow).
      return false;
    }
    value = value * 10 + digit;
  }
  // The loop guard keeps value <= kMaxIdleThresholdSeconds, so no range check
  // is needed here.
  *out_seconds = value;
  return true;
}

}  // namespace agent_kernel::core
