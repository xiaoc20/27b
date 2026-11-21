/**
 * TTLLRUCache — 带 TTL（生存时间）的 LRU 缓存，零依赖。
 *
 * 特性：
 * - O(1) 的 get / set / delete（利用 Map 保持插入序的特性）；
 * - 每个条目可有独立 TTL：写入时确定过期时刻，读取不会续期；
 * - 过期条目惰性删除（访问到才删），set 时会先整体清扫，容量始终有效；
 * - 可选后台定期清扫（Node.js 下定时器自动 unref，不阻止进程退出）；
 * - 可注入 now() 时钟，便于单元测试。
 *
 * 用法：
 *   const cache = new TTLLRUCache({ capacity: 100, ttlMs: 60_000 });
 *   cache.set('k', 'v');            // 使用默认 TTL
 *   cache.set('k2', 'v2', 5_000);    // 该条目只存活 5 秒
 *   cache.get('k');                  // 已过期则返回 undefined 并删除
 *   cache.sweep();                   // 手动清理所有过期条目
 *   cache.dispose();                 // 停止后台清扫
 */
export class TTLLRUCache {
  #map = new Map(); // key -> { value, expiresAt }；Map 迭代序 = 从最久未使用到最近
  #capacity;
  #defaultTtlMs;
  #now;
  #timer = null;

  /**
   * @param {object} [options]
   * @param {number} [options.capacity=0] 最大条目数（正整数；0 表示不限制）。
   * @param {number} [options.ttlMs=Infinity] set() 未指定 TTL 时的默认值；Infinity 表示默认不过期。
   * @param {number} [options.sweepIntervalMs=0] 定期清扫间隔（毫秒），0 表示关闭。
   * @param {() => number} [options.now] 时钟函数，默认 Date.now。
   */
  constructor({
    capacity = 0, // 0 表示不限制条目数
    ttlMs = Number.POSITIVE_INFINITY,
    sweepIntervalMs = 0,
    now = () => Date.now(),
  } = {}) {
    if (capacity !== 0 && (!Number.isInteger(capacity) || capacity < 1)) {
      throw new TypeError('capacity 必须是正整数（或 0 表示不限制）');
    }
    if (!(ttlMs > 0)) {
      throw new RangeError('ttlMs 必须是正数或 Infinity');
    }
    if (sweepIntervalMs !== 0 && !(sweepIntervalMs > 0)) {
      throw new RangeError('sweepIntervalMs 必须是 0 或正数');
    }
    this.#capacity = capacity === 0 ? Number.POSITIVE_INFINITY : capacity;
    this.#defaultTtlMs = ttlMs;
    this.#now = now;
    if (sweepIntervalMs > 0) {
      this.#timer = setInterval(() => this.#sweepAll(), sweepIntervalMs);
      this.#timer.unref?.(); // Node.js：不阻止进程退出；浏览器环境无 unref 也无妨
    }
  }

  /** 当前存储的条目数（含尚未被清扫的过期条目）。 */
  get size() {
    return this.#map.size;
  }

  get capacity() {
    return this.#capacity;
  }

  /**
   * 读取并刷新该键的“最近使用”位置；TTL 不随之延长。
   * @returns {undefined|*} 已过期或不存在时返回 undefined。
   */
  get(key) {
    const entry = this.#map.get(key);
    if (!entry) return undefined;
    if (this.#expired(entry)) {
      this.#map.delete(key);
      return undefined;
    }
    // 移到队尾 = 标记为最近使用。
    this.#map.delete(key);
    this.#map.set(key, entry);
    return entry.value;
  }

  /** 只读查看，不改变 LRU 顺序（也不会删除过期条目）。 */
  peek(key) {
    const entry = this.#map.get(key);
    if (entry && !this.#expired(entry)) return entry.value;
    return undefined;
  }

  has(key) {
    const entry = this.#map.get(key);
    return !!entry && !this.#expired(entry);
  }

  /**
   * 写入（或覆盖）一个条目。
   * @param {*} key
   * @param {*} value
   * @param {number} [ttlMs] 该条目的 TTL，缺省用构造时的默认值。
   */
  set(key, value, ttlMs = this.#defaultTtlMs) {
    if (!(ttlMs > 0)) {
      throw new RangeError('ttlMs 必须是正数或 Infinity');
    }
    this.#sweepAll(); // 先清掉过期条目，避免它们占用容量
    if (this.#map.has(key)) this.#map.delete(key);
    const ts = this.#now();
    this.#map.set(key, { value, expiresAt: ts + ttlMs });
    while (this.#map.size > this.#capacity) {
      // 队首是最久未使用的条目。
      this.#map.delete(this.#map.keys().next().value);
    }
    return this;
  }

  delete(key) {
    return this.#map.delete(key);
  }

  clear() {
    this.#map.clear();
  }

  /** 立即删除所有已过期条目，返回删除的数量。 */
  sweep() {
    const before = this.#map.size;
    this.#sweepAll();
    return before - this.#map.size;
  }

  /** 某键剩余存活毫秒数；不存在或已过期返回 0。 */
  remainingTtlMs(key) {
    const entry = this.#map.get(key);
    if (!entry) return 0;
    const r = entry.expiresAt - this.#now();
    return r > 0 ? r : 0;
  }

  /** 所有已存储的键（可能包含尚未清扫的过期键）。 */
  keys() {
    return [...this.#map.keys()];
  }

  /** 停止后台清扫定时器（幂等）。 */
  dispose() {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  // ---- 内部实现 ----

  #expired(entry) {
    return this.#now() >= entry.expiresAt;
  }

  #sweepAll() {
    const ts = this.#now();
    for (const [key, entry] of this.#map) {
      if (ts >= entry.expiresAt) this.#map.delete(key);
    }
  }
}
