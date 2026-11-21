import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TTLLRUCache } from './lru-cache-ttl.mjs';

/** 可控假时钟，方便推进时间。 */
function makeClock(initial = 0) {
  let t = initial;
  return {
    now: () => t,
    tick: (ms) => {
      t += ms;
    },
  };
}

test('基本读写', () => {
  const c = new TTLLRUCache({ ttlMs: 1000, now: makeClock().now });
  c.set('a', 1);
  assert.equal(c.get('a'), 1);
  assert.equal(c.get('missing'), undefined);
  assert.equal(c.size, 1);
});

test('LRU 淘汰：容量满时淘汰最久未使用项', () => {
  const c = new TTLLRUCache({ capacity: 3, ttlMs: 1000, now: makeClock().now });
  c.set('a', 1);
  c.set('b', 2);
  c.set('c', 3);
  c.get('a'); // a 变最近使用
  c.set('d', 4); // b 应被淘汰
  assert.deepEqual(c.keys().sort(), ['a', 'c', 'd']);
  assert.equal(c.get('b'), undefined);
});

test('重复 get 会刷新 LRU 顺序', () => {
  const c = new TTLLRUCache({ capacity: 2, ttlMs: 1000, now: makeClock().now });
  c.set('a', 1);
  c.set('b', 2);
  c.get('a');
  c.get('a'); // 再次访问 a
  c.set('c', 3); // b 被淘汰
  assert.equal(c.get('a'), 1);
  assert.equal(c.get('b'), undefined);
  assert.equal(c.get('c'), 3);
});

test('TTL 到期后 get 返回 undefined 并删除条目', () => {
  const clock = makeClock();
  const c = new TTLLRUCache({ ttlMs: 1000, now: clock.now });
  c.set('a', 1);
  clock.tick(999);
  assert.equal(c.get('a'), 1); // 尚未到期
  assert.equal(c.remainingTtlMs('a'), 1);
  clock.tick(1); // 恰好到期：t >= expiresAt 视为过期
  assert.equal(c.get('a'), undefined);
  assert.equal(c.size, 0);
});

test('支持每个条目独立的 TTL', () => {
  const clock = makeClock();
  const c = new TTLLRUCache({ ttlMs: 10_000, now: clock.now });
  c.set('short', 1, 100);
  c.set('long', 2, 10_000);
  clock.tick(100);
  assert.equal(c.get('short'), undefined);
  assert.equal(c.get('long'), 2);
});

test('set 覆盖已有键：更新值并重置 TTL', () => {
  const clock = makeClock();
  const c = new TTLLRUCache({ ttlMs: 100, now: clock.now });
  c.set('a', 1);
  clock.tick(60);
  c.set('a', 2); // TTL 从此刻重新计算
  clock.tick(60);
  assert.equal(c.get('a'), 2);
  clock.tick(41);
  assert.equal(c.get('a'), undefined);
});

test('peek 不改变 LRU 顺序', () => {
  const c = new TTLLRUCache({ capacity: 2, ttlMs: 1000, now: makeClock().now });
  c.set('a', 1);
  c.set('b', 2);
  assert.equal(c.peek('a'), 1); // 只读，不提升 a
  c.set('d', 3); // a 应被淘汰
  assert.equal(c.get('a'), undefined);
  assert.equal(c.get('b'), 2);
});

test('has / remainingTtlMs / delete / clear', () => {
  const clock = makeClock();
  const c = new TTLLRUCache({ ttlMs: 100, now: clock.now });
  c.set('a', 1);
  assert.equal(c.has('a'), true);
  assert.equal(c.has('nope'), false);
  assert.equal(c.remainingTtlMs('a'), 100);
  clock.tick(50);
  assert.equal(c.remainingTtlMs('a'), 50);
  assert.equal(c.delete('a'), true);
  assert.equal(c.delete('a'), false);
  c.set('b', 2);
  c.clear();
  assert.equal(c.size, 0);
});

test('sweep() 主动清理过期条目', () => {
  const clock = makeClock();
  const c = new TTLLRUCache({ ttlMs: 100, now: clock.now });
  c.set('a', 1);
  c.set('b', 2, 50);
  clock.tick(60);
  assert.equal(c.size, 2); // 惰性状态下尚未删除
  assert.equal(c.sweep(), 1); // 只删掉 b
  assert.equal(c.size, 1);
  assert.deepEqual(c.keys(), ['a']);
});

test('set 时先清扫过期条目再执行容量淘汰', () => {
  const clock = makeClock();
  const c = new TTLLRUCache({ capacity: 2, ttlMs: 100, now: clock.now });
  c.set('a', 1);
  c.set('b', 2);
  clock.tick(101); // a、b 都过期了
  c.set('c', 3);
  c.set('d', 4); // 过期的 a/b 不应挤掉 c
  assert.equal(c.get('c'), 3);
  assert.equal(c.get('d'), 4);
  assert.equal(c.size, 2);
});

test('Infinity TTL 表示永不过期', () => {
  const clock = makeClock();
  const c = new TTLLRUCache({ now: clock.now }); // 默认 ttlMs = Infinity
  c.set('a', 1);
  clock.tick(1e12);
  assert.equal(c.get('a'), 1);
  assert.equal(c.remainingTtlMs('a'), Number.POSITIVE_INFINITY);
});

test('构造函数参数校验', () => {
  assert.doesNotThrow(() => new TTLLRUCache({ capacity: 0 })); // 0 = 不限制
  assert.throws(() => new TTLLRUCache({ capacity: -1 }), TypeError);
  assert.throws(() => new TTLLRUCache({ capacity: 1.5 }), TypeError);
  assert.throws(() => new TTLLRUCache({ ttlMs: 0 }), RangeError);
  assert.throws(() => new TTLLRUCache({ ttlMs: -1 }), RangeError);
  assert.throws(() => new TTLLRUCache({ sweepIntervalMs: -5 }), RangeError);
  const c = new TTLLRUCache({ sweepIntervalMs: 1 });
  c.dispose(); // 幂等
  c.dispose();
});

test('set 传入的 ttlMs 非法时报错且不改变状态', () => {
  const c = new TTLLRUCache({ ttlMs: 100, now: makeClock().now });
  c.set('a', 1);
  assert.throws(() => c.set('b', 2, 0), RangeError);
  assert.throws(() => c.set('b', 2, -5), RangeError);
  assert.equal(c.size, 1);
});
