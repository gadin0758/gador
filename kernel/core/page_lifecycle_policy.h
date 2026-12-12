#ifndef CHROME_BROWSER_AGENT_KERNEL_CORE_PAGE_LIFECYCLE_POLICY_H_
#define CHROME_BROWSER_AGENT_KERNEL_CORE_PAGE_LIFECYCLE_POLICY_H_

#include <cstdint>
#include <string_view>

namespace agent_kernel::core {

// ---------------------------------------------------------------------------
// Page idle lifecycle (discard) policy.
// ---------------------------------------------------------------------------

struct PageLifecycleInput {
  int64_t now_ms = 0;
  int64_t last_activity_ms = 0;
  int64_t idle_threshold_ms = 0;
  bool persistent_open = false;
  bool view_attached = false;
  bool user_active = false;
  bool has_open_dialog = false;
  bool media_capturing = false;
  bool native_tab = false;
  bool discard_enabled = false;
};

enum class PageLifecycleAction { kKeep, kDiscard };

// Pure decision for "may this page be discarded right now?".
//  - kKeep whenever discarding is disabled, the idle threshold is non-positive,
//    the page has been idle for less than idle_threshold_ms, or any protection
//    condition holds (persistent always-open page, attached view, user active,
//    open JS dialog, media capture, native tab).
//  - kDiscard otherwise (idle time >= threshold and no protection holds).
// A last_activity_ms in the future (clock rollback) is treated as idle 0.
PageLifecycleAction DecidePageLifecycle(const PageLifecycleInput& input);

// ---------------------------------------------------------------------------
// Memory budget (pressure notification) policy.
// ---------------------------------------------------------------------------

enum class MemoryPressureLevel { kNone, kModerate, kCritical };

struct MemoryBudgetInput {
  int64_t now_ms = 0;
  int64_t last_notify_ms = 0;
  int64_t min_interval_ms = 0;
  int64_t total_pss_bytes = 0;
  int64_t soft_limit_bytes = 0;
  int64_t hard_limit_bytes = 0;
};

// Pure decision for "which memory pressure level should be emitted now?".
//  - kNone when the budget is disabled (hard_limit_bytes <= 0) or the reading
//    is not usable (total_pss_bytes < 0).
//  - kNone when less than min_interval_ms has elapsed since the last
//    notification (a last_notify_ms in the future counts as elapsed 0, and
//    elapsed time saturates at INT64_MAX).
//  - kCritical when total_pss_bytes >= hard_limit_bytes.
//  - kModerate when total_pss_bytes >= soft_limit_bytes.
//  - kNone otherwise.
// A non-positive soft_limit_bytes means "no soft limit": only the critical
// tier exists. When the limits are misconfigured (soft > hard) the soft limit
// is clamped down to the hard limit; the hard limit is never raised, so
// reaching it is always critical.
MemoryPressureLevel DecideMemoryPressure(const MemoryBudgetInput& input);

// ---------------------------------------------------------------------------
// Configuration.
// ---------------------------------------------------------------------------

struct PageLifecycleConfig {
  int64_t idle_threshold_ms = 10 * 60 * 1000;
  bool discard_enabled = true;
};

// Maximum accepted idle threshold, in seconds (24 hours).
inline constexpr int64_t kMaxIdleThresholdSeconds = 86400;

// Parses a configuration value expressed in whole seconds.
// Returns true and writes *out_seconds only for a non-empty run of ASCII
// digits whose value is in [0, 86400]. Every other input (empty view,
// whitespace, sign, decimal point, exponent, trailing garbage, negative
// numbers, overflow) returns false and leaves *out_seconds untouched.
// A null out_seconds is rejected with false and is never dereferenced.
bool ParseIdleThresholdSeconds(std::string_view text, int64_t* out_seconds);

}  // namespace agent_kernel::core

#endif  // CHROME_BROWSER_AGENT_KERNEL_CORE_PAGE_LIFECYCLE_POLICY_H_
