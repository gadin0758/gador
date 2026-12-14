/**
 * Exp-2 进程树指标采集与进程组回收工具 (proc-metrics.mjs)
 *
 * 职责：
 * - 读取 /proc/<pid>/cmdline、/proc/<pid>/stat、/proc/<pid>/smaps_rollup 与 /proc/<pid>/fd。
 * - 遍历 rootPid 整棵子孙进程树与所属进程组 (pgid)，统计总 PSS/RSS 与 FD 句柄数。
 * - 提供单进程 / 进程组 (-pgid) 优雅终止与 ESRCH 存活校验。
 */

import fs from "node:fs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 读取进程命令行字符串（将 \0 替换为空格）
 */
export function readProcCmdline(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`);
    return raw.toString("utf8").replace(/\0+/g, " ").trim();
  } catch {
    return "";
  }
}

/**
 * 解析 /proc/<pid>/stat 获取 ppid 与 pgrp
 */
export function readProcStat(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = raw.lastIndexOf(")");
    if (closeIdx < 0) return null;
    const comm = raw.slice(raw.indexOf("(") + 1, closeIdx);
    const fields = raw.slice(closeIdx + 2).trim().split(/\s+/);
    const ppid = Number(fields[1]);
    const pgrp = Number(fields[2]);
    if (!Number.isFinite(ppid) || !Number.isFinite(pgrp)) return null;
    return { pid, comm, ppid, pgrp };
  } catch {
    return null;
  }
}

/**
 * 读取单个进程的 PSS / RSS (KiB)，优先读取 /proc/<pid>/smaps_rollup
 */
export function readPidMemoryKiB(pid) {
  let pssKiB = 0;
  let rssKiB = 0;
  try {
    const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    for (const line of rollup.split("\n")) {
      if (line.startsWith("Pss:")) {
        pssKiB = Number(line.split(/\s+/)[1] || 0);
      } else if (line.startsWith("Rss:")) {
        rssKiB = Number(line.split(/\s+/)[1] || 0);
      }
    }
    return { pssKiB, rssKiB };
  } catch {
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      for (const line of status.split("\n")) {
        if (line.startsWith("VmRSS:")) {
          rssKiB = Number(line.split(/\s+/)[1] || 0);
          pssKiB = rssKiB;
          break;
        }
      }
      return { pssKiB, rssKiB };
    } catch {
      return null;
    }
  }
}

/**
 * 读取单个进程打开的文件描述符数量 (/proc/<pid>/fd)
 */
export function readPidFdCount(pid) {
  try {
    return fs.readdirSync(`/proc/${pid}/fd`).length;
  } catch {
    return 0;
  }
}

/**
 * 遍历目标 rootPid 的整棵子孙进程树 + 所属进程组 (pgid)，统计总 PSS / RSS 与 FD 数
 */
export function measureProcessTreeMetrics(rootPid) {
  const entries = fs.readdirSync("/proc");
  const allStats = new Map();
  const childrenMap = new Map();

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const st = readProcStat(pid);
    if (!st) continue;
    allStats.set(pid, st);
    if (!childrenMap.has(st.ppid)) {
      childrenMap.set(st.ppid, []);
    }
    childrenMap.get(st.ppid).push(pid);
  }

  const rootStat = allStats.get(rootPid);
  if (!rootStat) {
    return {
      processCount: 0,
      pids: [],
      pssKiB: 0,
      rssKiB: 0,
      pssMiB: 0,
      rssMiB: 0,
      totalFds: 0,
    };
  }

  const targetPgrp = rootStat.pgrp;
  const collected = new Set([rootPid]);
  const queue = [rootPid];

  while (queue.length > 0) {
    const cur = queue.shift();
    const kids = childrenMap.get(cur) || [];
    for (const k of kids) {
      if (!collected.has(k)) {
        collected.add(k);
        queue.push(k);
      }
    }
  }

  for (const [pid, st] of allStats.entries()) {
    if (st.pgrp === targetPgrp) {
      collected.add(pid);
    }
  }

  let totalPssKiB = 0;
  let totalRssKiB = 0;
  let totalFds = 0;
  const alivePids = [];

  for (const pid of collected) {
    const mem = readPidMemoryKiB(pid);
    if (!mem) continue;
    alivePids.push(pid);
    totalPssKiB += mem.pssKiB;
    totalRssKiB += mem.rssKiB;
    totalFds += readPidFdCount(pid);
  }

  return {
    processCount: alivePids.length,
    pids: alivePids.sort((a, b) => a - b),
    pssKiB: totalPssKiB,
    rssKiB: totalRssKiB,
    pssMiB: Number((totalPssKiB / 1024).toFixed(2)),
    rssMiB: Number((totalRssKiB / 1024).toFixed(2)),
    totalFds,
  };
}

/**
 * 检测单个 PID 是否已彻底不存在 (ESRCH)
 */
export function isPidGone(pid) {
  if (!pid || pid <= 1) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return Boolean(err && err.code === "ESRCH");
  }
}

/**
 * 检测整个进程组 (-pgid) 是否已彻底不存在 (ESRCH)
 */
export function isProcessGroupGone(pgid) {
  if (!pgid || pgid <= 1) return true;
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (err) {
    return Boolean(err && err.code === "ESRCH");
  }
}

/**
 * 终止独立进程组 (-pgid)：SIGTERM -> 最多等待 3s -> SIGKILL -> 复验 ESRCH
 */
export async function terminateProcessGroup(pgid) {
  if (!pgid || pgid <= 1) return true;
  try {
    process.kill(-pgid, "SIGTERM");
  } catch (err) {
    if (err?.code === "ESRCH") return true;
  }

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (isProcessGroupGone(pgid)) return true;
    await sleep(100);
  }

  try {
    process.kill(-pgid, "SIGKILL");
  } catch (err) {
    if (err?.code === "ESRCH") return true;
  }

  const killDeadline = Date.now() + 1500;
  while (Date.now() < killDeadline) {
    if (isProcessGroupGone(pgid)) return true;
    await sleep(80);
  }
  return isProcessGroupGone(pgid);
}

/**
 * 终止单个子进程：SIGTERM -> 最多等待 3s -> SIGKILL -> 复验 ESRCH
 */
export async function terminateSinglePid(pid) {
  if (!pid || pid <= 1) return true;
  try {
    process.kill(pid, "SIGTERM");
  } catch (err) {
    if (err?.code === "ESRCH") return true;
  }

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (isPidGone(pid)) return true;
    await sleep(80);
  }

  try {
    process.kill(pid, "SIGKILL");
  } catch (err) {
    if (err?.code === "ESRCH") return true;
  }

  const killDeadline = Date.now() + 1000;
  while (Date.now() < killDeadline) {
    if (isPidGone(pid)) return true;
    await sleep(60);
  }
  return isPidGone(pid);
}
