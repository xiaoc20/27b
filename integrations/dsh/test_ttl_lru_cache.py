import threading
import time

from ttl_lru_cache import TTLLRUCache


def test_lru_order():
    c = TTLLRUCache(3)
    for k in "abc":
        c.set(k, k.upper())
    assert c.get("a") == "A"          # a 变为最新使用
    c.set("d", "D")                    # 应驱逐最久未用的 b
    assert "a" in c and "b" not in c and "d" in c
    print("LRU 顺序驱逐 OK")


def test_expiration():
    c = TTLLRUCache(4, default_ttl=0.05)
    c.set("x", 1)
    assert c.get("x") == 1
    time.sleep(0.08)
    assert c.get("x") is None         # 已过期
    assert "x" not in c
    print("TTL 过期 OK")


def test_sliding():
    c = TTLLRUCache(4, default_ttl=0.05, sliding=True)
    c.set("s", 1)
    time.sleep(0.03)
    assert c.get("s") == 1            # 读命中，滑动续期
    time.sleep(0.03)
    assert c.get("s") == 1            # 距上次访问仅 0.03s，仍有效
    time.sleep(0.08)
    assert c.get("s") is None
    print("滑动 TTL OK")


def test_expired_does_not_block_capacity():
    c = TTLLRUCache(2, default_ttl=0.02)
    c.set("x", 1)
    time.sleep(0.03)
    c.set("y", 2)
    c.set("z", 3)                     # x 已被惰性回收
    assert "y" in c and "z" in c and "x" not in c
    print("过期项不占容量 OK")


def test_purge_and_stats():
    c = TTLLRUCache(4, default_ttl=0.02)
    for i in range(3):
        c.set(i, i)
    time.sleep(0.03)
    assert c.purge_expired() == 3
    assert len(c) == 0
    c.set("a", 1)
    c.get("a")
    c.get("missing")
    s = c.stats
    assert s["hits"] == 1 and s["misses"] == 1
    print("purge / stats OK")


def test_per_key_ttl_and_peek():
    c = TTLLRUCache(4, default_ttl=10)
    c.set("short", 1, ttl=0.02)
    c.set("long", 2)
    time.sleep(0.03)
    assert "short" not in c and "long" in c
    assert c.peek("long") == 2
    print("按键 TTL / peek OK")


def test_get_or_load():
    calls = []
    c = TTLLRUCache(2, default_ttl=1.0)
    v = c.get_or_load("k", lambda key: calls.append(key) or 42)
    assert v == 42 and calls == ["k"]
    assert c.get("k") == 42 and calls == ["k"]   # 第二次命中，不再调用 loader
    print("get_or_load OK")


def test_threads():
    c = TTLLRUCache(50, default_ttl=0.1)

    def worker(n):
        for i in range(1000):
            c.set(f"k{n}-{i % 5}", i)
            c.get(f"k{n}-{i % 5}")
            c.delete(f"k{n}-{i % 7}")

    ts = [threading.Thread(target=worker, args=(n,)) for n in range(8)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert len(c) <= 50
    print("并发 OK")


if __name__ == "__main__":
    test_lru_order()
    test_expiration()
    test_sliding()
    test_expired_does_not_block_capacity()
    test_purge_and_stats()
    test_per_key_ttl_and_peek()
    test_get_or_load()
    test_threads()
    print("全部通过")
