"""带 TTL 的线程安全 LRU 缓存（纯标准库实现，Python 3.8+）。

设计要点
--------
- 基于 ``collections.OrderedDict`` 维护访问顺序，``get``/``set`` 均摊 O(1)。
- 惰性过期：过期条目在「被再次访问」或「空间不足需要驱逐」时才回收；
  需要立即释放内存时调用 :meth:`TTLLRUCache.purge_expired`（O(n)），
  生产环境可挂一个周期任务定时清理。
- 固定 TTL：有效期从写入时刻起算，读命中只刷新 LRU 顺序、不续期；
  构造时传 ``sliding=True`` 切换为滑动窗口（每次读命中都续期）。
- 永不过期：``ttl=0``；默认 TTL 由 ``default_ttl`` 提供（None 即默认永久）。
- 全程持有同一把可重入锁，实例可直接在线程间共享。
"""

from __future__ import annotations

import threading
import time
from collections import OrderedDict
from typing import Any, Callable, Hashable, Iterator, List, Optional, Tuple

__all__ = ["TTLLRUCache"]

# 内部存储格式：key -> (value, ttl, expire_at)；ttl=0 或 expire_at=None 表示永不过期
_Entry = Tuple[Any, Optional[float], Optional[float]]


class TTLLRUCache:
    """TTL + LRU 双策略缓存。"""

    def __init__(
        self,
        capacity: int,
        default_ttl: Optional[float] = None,
        *,
        sliding: bool = False,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if capacity < 1:
            raise ValueError("capacity 必须 >= 1")
        if default_ttl is not None and default_ttl <= 0:
            raise ValueError("default_ttl 必须为正数（要默认永不过期请传 None）")
        self.capacity: int = capacity
        self.default_ttl: Optional[float] = default_ttl
        self.sliding: bool = sliding
        self._clock = clock
        self._lock = threading.RLock()
        self._data: "OrderedDict[Hashable, _Entry]" = OrderedDict()
        self._hits = 0
        self._misses = 0

    # ------------------------------------------------------------------ #
    # 公开 API
    # ------------------------------------------------------------------ #

    def set(self, key: Hashable, value: Any, ttl: Optional[float] = None) -> None:
        """写入或更新一个键。ttl 单位秒：None 用 default_ttl，0 表示永不过期。"""
        ttl = self._normalize_ttl(ttl)
        with self._lock:
            self._store(key, value, ttl)
            self._make_room()

    def get(self, key: Hashable, default: Any = None) -> Any:
        """读取；命中则刷新 LRU 顺序（sliding 时同时续期），未命中/已过期返回 default。"""
        with self._lock:
            found, value = self._lookup(key)
            return value if found else default

    def peek(self, key: Hashable, default: Any = None) -> Any:
        """查看值，但不改变 LRU 顺序、不刷新 TTL。"""
        with self._lock:
            entry = self._data.get(key)
            if entry is None:
                return default
            _value, _ttl, expire_at = entry
            if expire_at is not None and self._clock() >= expire_at:
                return default
            return entry[0]

    def get_or_load(self, key: Hashable, loader: Callable[[Any], Any],
                   ttl: Optional[float] = None) -> Any:
        """cache-aside 模式：命中直接返回；未命中则计算 ``loader(key)`` 后写入。

        并发下同一个 key 可能触发多次 loader，属于可接受的竞态。
        """
        with self._lock:
            found, value = self._lookup(key)
        if found:
            return value
        value = loader(key)
        self.set(key, value, ttl)
        return value

    def delete(self, key: Hashable) -> bool:
        """删除键，返回是否真的删掉了什么。"""
        with self._lock:
            return self._data.pop(key, None) is not None

    def purge_expired(self) -> int:
        """全量扫描回收所有过期项（O(n)），返回回收数量。"""
        with self._lock:
            now = self._clock()
            stale = [k for k, (_v, _t, e) in self._data.items()
                    if e is not None and now >= e]
            for k in stale:
                del self._data[k]
            return len(stale)

    def clear(self) -> None:
        with self._lock:
            self._data.clear()
            self._hits = self._misses = 0

    def keys(self) -> List[Hashable]:
        """快照：当前未过期的键（从旧到新），并顺带回收过期项。"""
        with self._lock:
            self._purge_all_expired_locked()
            return list(self._data)

    @property
    def stats(self) -> dict:
        """命中率统计：{'hits', 'misses', 'hit_rate'}。"""
        with self._lock:
            total = self._hits + self._misses
            return {
                "hits": self._hits,
                "misses": self._misses,
                "hit_rate": round(self._hits / total, 4) if total else 0.0,
            }

    def __contains__(self, key: Hashable) -> bool:
        with self._lock:
            found, _ = self._lookup(key)
            return found

    def __iter__(self) -> Iterator[Hashable]:
        return iter(self.keys())

    def __len__(self) -> int:
        """物理条目数（含尚未被回收的过期项），是上界。"""
        with self._lock:
            return len(self._data)

    # ------------------------------------------------------------------ #
    # 内部实现（调用方必须已持有 self._lock）
    # ------------------------------------------------------------------ #

    def _normalize_ttl(self, ttl: Optional[float]) -> Optional[float]:
        if ttl is None:
            return self.default_ttl
        if ttl < 0:
            raise ValueError("ttl 必须 >= 0")
        return ttl

    def _store(self, key: Hashable, value: Any, ttl: Optional[float]) -> None:
        now = self._clock()
        expire_at = now + ttl if ttl not in (None, 0) else None
        self._data[key] = (value, ttl, expire_at)
        self._data.move_to_end(key)

    def _lookup(self, key: Hashable) -> Tuple[bool, Any]:
        """返回 (是否命中, value)，处理过期回收与 LRU 顺序刷新。"""
        entry = self._data.get(key)
        if entry is None:
            self._misses += 1
            return False, None
        value, ttl, expire_at = entry
        now = self._clock()
        if expire_at is not None and now >= expire_at:
            del self._data[key]
            self._misses += 1
            return False, None
        if self.sliding and ttl:  # ttl 为 None/0 表示永久，无需续期
            self._data[key] = (value, ttl, now + ttl)
        self._data.move_to_end(key)
        self._hits += 1
        return True, value

    def _make_room(self) -> None:
        """保证长度不超过 capacity：先回收尾部过期项，再驱逐最久未用项。"""
        while len(self._data) > self.capacity:
            self._purge_expired_from_tail()
            if len(self._data) > self.capacity:
                self._data.popitem(last=False)

    def _purge_expired_from_tail(self) -> None:
        now = self._clock()
        while self._data:
            key = next(reversed(self._data))
            _v, _t, e = self._data[key]
            if e is not None and now >= e:
                del self._data[key]
            else:
                break

    def _purge_all_expired_locked(self) -> None:
        now = self._clock()
        for k, (_v, _t, e) in list(self._data.items()):
            if e is not None and now >= e:
                del self._data[k]
