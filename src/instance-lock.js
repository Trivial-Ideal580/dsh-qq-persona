/**
 * 单实例锁：同一个 profile 只允许一个机器人进程连网关。
 *
 * 两个进程用同一个 AppID 连接时，QQ 会反复把连接踢掉（WebSocket 1006），
 * 看起来就像“机器人老是自动停止”。这里用 PID 文件挡住第二个实例。
 *
 * 两个细节：
 *   - 用 `wx` 原子创建，先查后写会让两个进程同时启动时都拿到锁；
 *   - 持锁进程每分钟刷新一次 mtime，超过 staleMs 没刷新才算陈旧，
 *     避免 PID 被系统复用后把锁误判成“还活着”，白等 24 小时。
 */
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, utimesSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

const HEARTBEAT_MS = 60_000;
const DEFAULT_STALE_MS = 5 * 60_000;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readHolder(file) {
  try {
    const raw = readFileSync(file, 'utf8').trim();
    const pid = Number(raw.split(/\s+/)[0]);
    return Number.isFinite(pid) && pid > 0 ? { pid, raw } : undefined;
  } catch {
    return undefined;
  }
}

function ageMs(file) {
  try {
    return Date.now() - statSync(file).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * @param {string} file
 * @param {object} [logger]
 * @param {{staleMs?: number, heartbeatMs?: number, now?: () => number}} [options]
 */
export function acquireInstanceLock(file, logger, options = {}) {
  const staleMs = Number(options.staleMs) > 0 ? Number(options.staleMs) : DEFAULT_STALE_MS;
  const heartbeatMs = Number(options.heartbeatMs) > 0 ? Number(options.heartbeatMs) : HEARTBEAT_MS;

  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch {
    // 目录建不了，下面写入也会失败，走降级路径
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      // wx：文件已存在就抛 EEXIST，天然互斥
      const fd = openSync(file, 'wx');
      try {
        writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      } finally {
        closeSync(fd);
      }
      return { ok: true, pid: process.pid, release: releaseFactory(file, heartbeatMs) };
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        logger?.warn?.(`写入实例锁失败：${error instanceof Error ? error.message : String(error)}`);
        return { ok: true, release() {} };
      }
    }

    const holder = readHolder(file);
    if (!holder) {
      // 文件存在但读不出 PID：多半是崩溃时留下的空文件，直接接管
      removeQuietly(file);
      continue;
    }
    if (holder.pid === process.pid) return { ok: true, pid: process.pid, release: releaseFactory(file, heartbeatMs) };
    if (alive(holder.pid) && ageMs(file) < staleMs) return { ok: false, pid: holder.pid };
    removeQuietly(file);
  }

  // 抢了三次都失败：当作拿不到锁，让上层提示用户
  const holder = readHolder(file);
  return { ok: false, pid: holder?.pid };
}

function removeQuietly(file) {
  try {
    unlinkSync(file);
  } catch {
    // 别人先删掉了
  }
}

function releaseFactory(file, heartbeatMs) {
  const timer = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(file, now, now);
    } catch {
      // 锁文件被别人接管了，停止心跳
      clearInterval(timer);
    }
  }, heartbeatMs);
  timer.unref?.();

  let released = false;
  return function release() {
    if (released) return;
    released = true;
    clearInterval(timer);
    try {
      const holder = readHolder(file);
      if (holder?.pid === process.pid) unlinkSync(file);
    } catch {
      // 文件已经不在或没权限，忽略
    }
  };
}
