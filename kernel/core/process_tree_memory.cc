#include "process_tree_memory.h"

#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace agent_kernel::core {

namespace {

constexpr int64_t kUnreadable = -1;
// Largest PSS value, in kB, that still fits in int64 bytes.
constexpr int64_t kMaxPssKilobytes = INT64_MAX / 1024;

// Parses a /proc directory entry name into a pid. Only all-digit names are
// accepted; anything else ("self", "net", "meminfo", ...) is not a process.
bool ParsePidDirName(std::string_view name, int* out_pid) {
  if (name.empty() || name.size() > 10) {
    return false;
  }
  int64_t value = 0;
  for (const char c : name) {
    if (c < '0' || c > '9') {
      return false;
    }
    value = value * 10 + (c - '0');
    if (value > INT32_MAX) {
      return false;
    }
  }
  *out_pid = static_cast<int>(value);
  return true;
}

bool ReadWholeFile(const std::filesystem::path& path, std::string* out) {
  std::ifstream file(path, std::ios::in | std::ios::binary);
  if (!file.is_open()) {
    return false;
  }
  out->assign(std::istreambuf_iterator<char>(file),
              std::istreambuf_iterator<char>());
  return !file.bad();
}

// Parses the kB value of a "Pss:" line tail (e.g. "\t   1234 kB"). Returns -1
// when the line carries no parsable value or the value would overflow int64
// bytes.
int64_t ParsePssKilobytes(std::string_view tail) {
  int64_t kilobytes = 0;
  bool saw_digit = false;
  for (const char c : tail) {
    if (c >= '0' && c <= '9') {
      saw_digit = true;
      const int64_t digit = c - '0';
      if (kilobytes > (kMaxPssKilobytes - digit) / 10) {
        return kUnreadable;
      }
      kilobytes = kilobytes * 10 + digit;
    } else if (saw_digit) {
      break;  // end of the number, e.g. the " kB" unit
    } else if (c != ' ' && c != '\t') {
      return kUnreadable;  // junk before the number
    }
  }
  return saw_digit ? kilobytes * 1024 : kUnreadable;
}

// Reads <proc_root>/<pid>/smaps_rollup and returns its Pss value in bytes, or
// -1 when the file is unreadable or has no parsable "Pss:" line.
int64_t ReadPssBytes(const std::filesystem::path& proc_root, int pid) {
  std::string content;
  if (!ReadWholeFile(proc_root / std::to_string(pid) / "smaps_rollup",
                     &content)) {
    return kUnreadable;
  }
  const std::string_view view(content);
  size_t pos = 0;
  while (pos <= view.size()) {
    const size_t eol = view.find('\n', pos);
    const std::string_view line = view.substr(
        pos, eol == std::string_view::npos ? std::string_view::npos : eol - pos);
    if (line.substr(0, 4) == "Pss:") {
      return ParsePssKilobytes(line.substr(4));
    }
    if (eol == std::string_view::npos) {
      break;
    }
    pos = eol + 1;
  }
  return kUnreadable;
}

// Parses a whitespace separated pid list as found in
// <proc>/<pid>/task/<pid>/children.
std::vector<int> ParsePidList(std::string_view text) {
  std::vector<int> pids;
  size_t i = 0;
  while (i < text.size()) {
    while (i < text.size() && (text[i] == ' ' || text[i] == '\t' ||
                               text[i] == '\n' || text[i] == '\r')) {
      ++i;
    }
    const size_t start = i;
    while (i < text.size() && text[i] >= '0' && text[i] <= '9') {
      ++i;
    }
    if (i == start) {
      // Non-digit junk: skip the token and keep looking.
      while (i < text.size() && text[i] != ' ' && text[i] != '\t' &&
             text[i] != '\n' && text[i] != '\r') {
        ++i;
      }
      continue;
    }
    int pid = 0;
    if (ParsePidDirName(text.substr(start, i - start), &pid) && pid > 0) {
      pids.push_back(pid);
    }
  }
  return pids;
}

// Children of |pid| aggregated from all <proc_root>/<pid>/task/<tid>/children
// files. Linux tracks children per spawning thread, and Chromium launches child
// processes from worker threads (tid != pid). std::nullopt means "task/ or
// children files unavailable", asking the caller for the ppid fallback.
std::optional<std::vector<int>> ReadChildrenFile(
    const std::filesystem::path& proc_root, int pid) {
  const std::filesystem::path task_dir =
      proc_root / std::to_string(pid) / "task";
  std::error_code ec;
  std::filesystem::directory_iterator it(task_dir, ec);
  if (ec) {
    return std::nullopt;
  }
  std::vector<int> merged;
  bool read_any = false;
  const std::filesystem::directory_iterator end;
  for (; it != end; it.increment(ec)) {
    if (ec) {
      break;
    }
    const std::string name = it->path().filename().string();
    int tid = 0;
    if (!ParsePidDirName(name, &tid) || tid <= 0) {
      continue;
    }
    std::string content;
    if (!ReadWholeFile(it->path() / "children", &content)) {
      continue;
    }
    read_any = true;
    std::vector<int> part = ParsePidList(content);
    merged.insert(merged.end(), part.begin(), part.end());
  }
  if (!read_any) {
    return std::nullopt;
  }
  return merged;
}

// Reads the ppid (field 4) of <proc_root>/<pid>/stat. The comm field may
// contain spaces and parentheses, so parsing starts after the last ')'.
bool ReadParentPid(const std::filesystem::path& proc_root, int pid,
                   int* out_ppid) {
  std::string content;
  if (!ReadWholeFile(proc_root / std::to_string(pid) / "stat", &content)) {
    return false;
  }
  const size_t close_paren = content.rfind(')');
  if (close_paren == std::string::npos) {
    return false;
  }
  const std::string_view rest =
      std::string_view(content).substr(close_paren + 1);
  // Fields after comm: state, ppid, ...
  size_t i = 0;
  const auto skip_blanks = [&rest, &i]() {
    while (i < rest.size() && (rest[i] == ' ' || rest[i] == '\t')) {
      ++i;
    }
  };
  skip_blanks();
  const size_t state_start = i;
  while (i < rest.size() && rest[i] != ' ' && rest[i] != '\t') {
    ++i;
  }
  if (i == state_start) {
    return false;  // no state field
  }
  skip_blanks();
  const size_t ppid_start = i;
  while (i < rest.size() && rest[i] >= '0' && rest[i] <= '9') {
    ++i;
  }
  if (i == ppid_start) {
    return false;
  }
  int ppid = 0;
  if (!ParsePidDirName(rest.substr(ppid_start, i - ppid_start), &ppid)) {
    return false;
  }
  *out_ppid = ppid;
  return true;
}

using ChildrenMap = std::unordered_map<int, std::vector<int>>;

// One scan of <proc_root> building parent -> children from every process'
// ppid. The caller caches it, so a whole tree costs at most one scan.
ChildrenMap ScanChildrenByPpid(const std::filesystem::path& proc_root) {
  ChildrenMap map;
  std::error_code ec;
  std::filesystem::directory_iterator it(proc_root, ec);
  if (ec) {
    return map;
  }
  const std::filesystem::directory_iterator end;
  for (; it != end; it.increment(ec)) {
    if (ec) {
      break;
    }
    const std::string name = it->path().filename().string();
    int pid = 0;
    if (!ParsePidDirName(name, &pid) || pid <= 0) {
      continue;
    }
    int ppid = 0;
    if (!ReadParentPid(proc_root, pid, &ppid)) {
      continue;
    }
    map[ppid].push_back(pid);
  }
  return map;
}

int64_t SaturatingAdd(int64_t lhs, int64_t rhs) {
  if (rhs > 0 && lhs > INT64_MAX - rhs) {
    return INT64_MAX;
  }
  return lhs + rhs;
}

}  // namespace

int64_t SumProcessTreePssBytes(const std::filesystem::path& proc_root,
                               int root_pid) {
  if (root_pid <= 0) {
    return kUnreadable;
  }
  std::error_code ec;
  const bool root_exists = std::filesystem::is_directory(
      proc_root / std::to_string(root_pid), ec);
  if (ec || !root_exists) {
    return kUnreadable;
  }
  const int64_t root_pss = ReadPssBytes(proc_root, root_pid);
  if (root_pss < 0) {
    return kUnreadable;
  }

  int64_t total = root_pss;
  std::unordered_set<int> visited;
  visited.insert(root_pid);
  std::vector<int> pending{root_pid};
  std::optional<ChildrenMap> ppid_children;

  while (!pending.empty()) {
    const int pid = pending.back();
    pending.pop_back();

    std::vector<int> children;
    if (std::optional<std::vector<int>> from_file =
            ReadChildrenFile(proc_root, pid);
        from_file.has_value()) {
      children = std::move(*from_file);
    } else {
      if (!ppid_children.has_value()) {
        ppid_children = ScanChildrenByPpid(proc_root);
      }
      if (auto found = ppid_children->find(pid);
          found != ppid_children->end()) {
        children = found->second;
      }
    }

    for (const int child : children) {
      if (child <= 0 || !visited.insert(child).second) {
        continue;  // invalid or already counted
      }
      pending.push_back(child);
      // An unreadable descendant (exited mid-scan, permission denied) counts
      // as 0 instead of failing the whole reading.
      const int64_t pss = ReadPssBytes(proc_root, child);
      if (pss > 0) {
        total = SaturatingAdd(total, pss);
      }
    }
  }
  return total;
}

}  // namespace agent_kernel::core
