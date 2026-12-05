/**
 * 性能门禁 —— 实时 tail 增量路径的扩展性红线。
 *
 * 守护 638f0b3「tail 长时 O(N²) 改造」不被回退。改造后每 tick 只对**新增事件**跑过滤
 * （`FilterEngine.appendMatches`，O(Δ)），而不是全量重扫（`FilterEngine.run`，O(N)）。
 *
 * 判定方式：**固定 tick 数与每 tick 新增段 Δ（模拟真实 tail），只放大基线规模 N**，
 * 且计时**只覆盖 tick 循环**（会话建立时的首次全量 run 是 O(N)，必须排除在计时外）。
 *   - 增量路径 ⇒ 累计成本只取决于 ΣΔ，与 N 无关，比值 ≈ 1；
 *   - 回退全量 ⇒ 每 tick 重扫 N，累计成本 ∝ N，比值 ≈ 10（20k → 200k）。
 * 红线取 2.5：高于机器噪声（实测抖动 < 1.5×），远低于回退信号（≈ 10×）。
 *
 * 两条踩过的坑（改这条门禁前必读）：
 *   1. Δ 必须取**真实 tick 量级**。第一版 Δ=5000 时红线对「回退全量重扫」是**失效**的
 *      ——新增段成本盖过基线规模差异，反向验证实测不红。改 Δ=200/tick 后能稳定变红。
 *   2. 计时不能含会话建立。首次 `FilterEngine.run(base)` 是 O(N)，算进去会让增量路径
 *      自己就超红线（实测比值 5.6 误报）。
 *
 * 主红线只用**零命中 filter**：appendMatches 尾部有 `prev.concat(added)`，命中集大小随 N
 * 线性增长，这部分 O(N) 是数据结构固有的、不属退化；零命中让 prev 为空，把它隔离掉。
 * 稀疏命中 filter 单独用绝对上限守护。
 *
 * 「对照」用例故意断言全量 run 随 N 增长 —— 若它也变平，说明基准失效或机器异常，
 * 上面的红线就是空转，必须先修基准再谈门禁。
 *
 * 取多次测量的**最小值**（min）而非平均值：min 对 GC / 调度抖动最不敏感。
 */
import { describe, it, expect } from 'vitest';
import { FilterEngine } from '../filters/FilterEngine';
import { mergeEventsByTs, isPureAppend } from '../store/eventMerge';
import type { Filter, FilterMatch, LogEvent } from '../types';

const f = (id: string, label: string, pattern: string): Filter => ({
  id,
  label,
  color: '#4ea2ff',
  pattern,
  isRegex: false,
  caseSensitive: false,
  enabled: true,
  scope: 'raw',
});

/** 零命中：prev 恒空 ⇒ appendMatches 成本只剩「对新增段跑过滤」，与 N 无关 */
const FILTERS_NONE: Filter[] = [f('f-none', '零命中', 'FATAL_NEVER_APPEARS')];
/** 1/100 稀疏命中：命中集随 N 线性增长（prev.concat 的固有 O(N)） */
const FILTERS_SPARSE: Filter[] = [f('f-sparse', '稀疏命中', 'status=fail')];

function makeEvents(n: number, startTs = 0): LogEvent[] {
  const out: LogEvent[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const raw =
      `2026-10-18 10:00:00.000 INFO [worker-${i % 8}] ` +
      `step=${i} status=${i % 100 === 0 ? 'fail' : 'ok'}`;
    out[i] = {
      id: i,
      ts: startTs + i,
      raw,
      message: raw,
      level: 'INFO',
      thread: `worker-${i % 8}`,
    };
  }
  return out;
}

/** 重复 reps 次取最小耗时（ms） */
function bestOf(reps: number, fn: () => void): number {
  let best = Infinity;
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    fn();
    const dt = performance.now() - t0;
    if (dt < best) best = dt;
  }
  return best;
}

/** 模拟真实 tail 会话：TICKS 个 tick，每 tick 追加 DELTA 个新事件 */
const TICKS = 50;
const DELTA = 200;

/** 只跑 tick 循环（首次全量 run 由调用方在计时外完成） */
function runTicks(base: LogEvent[], seedMatches: FilterMatch[], filters: Filter[]): void {
  let matches = seedMatches;
  let nextTs = base[base.length - 1].ts + 1;
  for (let t = 0; t < TICKS; t++) {
    const seg = makeEvents(DELTA, nextTs);
    nextTs += DELTA;
    matches = FilterEngine.appendMatches(matches, seg, filters);
  }
}

describe('性能门禁：tail filter 增量必须与基线规模无关', () => {
  it(`零命中 filter：基线 20k → 200k（×10），${TICKS} tick 累计耗时不随之增长`, () => {
    const small = makeEvents(20_000);
    const large = makeEvents(200_000);
    // 会话建立的首次全量 run 属 O(N)，排除在计时外
    const mSmall = FilterEngine.run(small, FILTERS_NONE);
    const mLarge = FilterEngine.run(large, FILTERS_NONE);

    const tSmall = bestOf(3, () => runTicks(small, mSmall, FILTERS_NONE));
    const tLarge = bestOf(3, () => runTicks(large, mLarge, FILTERS_NONE));

    const ratio = tLarge / Math.max(tSmall, 0.1);
    expect(ratio).toBeLessThan(2.5);
  });

  it('对照：全量 run 确实随 N 增长（证明上面的红线不是空转）', () => {
    const small = makeEvents(20_000);
    const large = makeEvents(200_000);

    const tSmall = bestOf(3, () => FilterEngine.run(small, FILTERS_NONE));
    const tLarge = bestOf(3, () => FilterEngine.run(large, FILTERS_NONE));

    expect(tLarge / Math.max(tSmall, 0.1)).toBeGreaterThan(3);
  });

  it('稀疏命中 filter：200k 基线 + 50 tick 单会话 < 3000ms（防灾难性退化）', () => {
    const base = makeEvents(200_000);
    const m = FilterEngine.run(base, FILTERS_SPARSE);

    const t = bestOf(2, () => runTicks(base, m, FILTERS_SPARSE));
    expect(t).toBeLessThan(3000);
  });
});

describe('性能门禁：纯追加 merge 走拼接快路径', () => {
  it('纯追加判定命中，且 200k+200 合并远低于全量重排量级', () => {
    const base = makeEvents(200_000);
    const seg = makeEvents(DELTA, base[base.length - 1].ts + 1);

    expect(isPureAppend(base, seg)).toBe(true);
    const t = bestOf(3, () => mergeEventsByTs(base, seg));
    // concat 快路径只是 200k 次引用复制；一旦退回「每 tick 全量排序」会高出数量级
    expect(t).toBeLessThan(500);
  });
});
