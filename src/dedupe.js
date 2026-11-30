/**
 * 最近见过的键集合（带 TTL 和容量上限）。
 *
 * QQ 开放平台在重连后可能重推同一条事件；没有去重就会重复回复同一条消息。
 * 这里用一个有界的 Map 记住 messageId，过期自动淘汰，避免内存无限涨。
 */
export class RecentKeys {
  constructor({ ttlMs = 10 * 60 * 1000, max = 2000 } = {}) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.seen = new Map();
  }

  /**
   * 第一次见到返回 true；重复（未过期）返回 false。
   * 无键值（undefined / ''）一律当作"没见过"，不去重。
   */
  add(key) {
    const id = String(key ?? '').trim();
    if (!id) return true;
    const now = Date.now();
    const at = this.seen.get(id);
    if (at !== undefined && now - at < this.ttlMs) return false;
    this.seen.set(id, now);
    this.trim(now);
    return true;
  }

  trim(now = Date.now()) {
    if (this.seen.size <= this.max) return;
    for (const [id, at] of this.seen) {
      if (this.seen.size <= this.max) break;
      if (now - at >= this.ttlMs) this.seen.delete(id);
    }
    // 全是新条目时按插入顺序丢最老的
    for (const id of this.seen.keys()) {
      if (this.seen.size <= this.max) break;
      this.seen.delete(id);
    }
  }

  get size() {
    return this.seen.size;
  }

  clear() {
    this.seen.clear();
  }
}
