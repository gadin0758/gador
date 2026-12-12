#ifndef CHROME_BROWSER_AGENT_KERNEL_CORE_PROCESS_TREE_MEMORY_H_
#define CHROME_BROWSER_AGENT_KERNEL_CORE_PROCESS_TREE_MEMORY_H_

#include <cstdint>
#include <filesystem>

namespace agent_kernel::core {

// Sums the Proportional Set Size (PSS) of |root_pid| and all of its descendant
// processes, in bytes, as reported by <proc_root>/<pid>/smaps_rollup ("Pss:"
// line, always in kB).
//
// |proc_root| is the proc filesystem root, normally "/proc"; it is a parameter
// so unit tests can point the walker at a synthetic tree.
//
// The process tree is walked with <proc_root>/<pid>/task/<pid>/children. When
// that file is unavailable for a process (kernel without CONFIG_PROC_CHILDREN,
// or a race with a dying process) the walker falls back to one scan of
// <proc_root>/*/stat and uses its ppid field instead.
//
// Returns -1 when no usable reading exists: |root_pid| <= 0, the root process
// directory is missing, or the root process' smaps_rollup cannot be read or
// carries no parsable "Pss:" line. A descendant whose smaps_rollup cannot be
// read (exited mid-scan, permission denied) contributes 0 instead of failing
// the whole reading. Cycles and repeated pids are visited once, and the sum
// saturates at INT64_MAX.
int64_t SumProcessTreePssBytes(const std::filesystem::path& proc_root,
                               int root_pid);

}  // namespace agent_kernel::core

#endif  // CHROME_BROWSER_AGENT_KERNEL_CORE_PROCESS_TREE_MEMORY_H_
