/**
 * logStore 状态机切片测试（node 环境，mock 外部 IO/CEP/ui 模块）。
 *
 * 重点守护「实时 tail 增量」等价性（638f0b3 引入）的 store 层路由：
 *   - 纯追加 ⇒ appendTailEvents 走 FilterEngine.appendMatches 增量（O(Δ)）；
 *   - 时钟回拨/交错 ⇒ 判定非纯追加，回退全量 recomputeMatches（结果一致）。
 * 以及：addFilter → matches 一致性、hitTsByLine / selectEventCount 纯函数。
 *
 * 说明：logStore 顶层摸 window/localStorage，需在动态 import 前注入全局；
 *       recomputeSequences 依赖 cepWasm，统一 mock 为「就绪且结果为空」。
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { FilterEngine } from '../filters/FilterEngine';

// ---- mock 外部 IO / CEP / UI 模块（vi.mock 会被提升，工厂内不访问外部） ----

vi.mock('../io/dbStore', () => ({
  dbClose: () => {},
  runDbFiltersBatch: async () => new Map(),
  runDbSequences: async () => ({ results: {}, fallback: false }),
}));

vi.mock('../io/filterPersist', () => ({
  openWorkspaceDir: async () => null,
  readFilters: async () => null,
  writeFilters: async () => {},
  readLegacyPersistedFilters: async () => null,
  clearLegacyPersistDir: async () => {},
  isFSASupported: () => false,
}));

vi.mock('../io/dirLoader', () => ({
  pickLogDirectory: async () => null,
  getSavedLogDirectory: async () => null,
  ensureReadPermission: async () => true,
  isFSASupported: () => false,
}));

vi.mock('../io/recentProjects', () => ({
  recordOpenProject: async () => {},
}));

vi.mock('../sequence/cepWasm', () => ({
  ensureCepWasm: () => {},
  isCepWasmFailed: () => false,
  isCepWasmReady: () => true,
  onCepWasmSettled: () => {},
  retryCepWasm: () => {},
  runCepWasm: () => ({ kind: 'ok', results: {} }),
}));

vi.mock('./uiStore', () => ({
  toast: { warn: () => {}, success: () => {} },
}));

// ---- 动态 import（需先注入浏览器全局，再加载 logStore 顶层） ----

let useLogStore: any;
let hitTsByLine: any;
let selectEventCount: any;

beforeAll(async () => {
  const g = globalThis as any;
  g.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  g.window = { setTimeout: (fn: () => void) => setTimeout(fn, 0) };
  g.requestAnimationFrame = (fn: () => void) => fn();
  g.cancelAnimationFrame = () => {};
  ({ useLogStore, hitTsByLine, selectEventCount } = await import('./logStore'));
});

beforeEach(() => {
  useLogStore.setState({
    events: [],
    rawLines: [],
    meta: null,
    dbMode: false,
    filters: [],
    matches: [],
    groups: [],
    sequenceResults: {},
    cepEngineError: null,
    tail: null,
    sessionFiles: [],
    sessionEvents: [],
    viewRange: null,
    fullRange: null,
    selectedEventId: null,
    scrubberTs: null,
    correlatedEventIds: new Set(),
  });
});

const EV = (
  id: number,
  ts: number,
  raw: string,
): { id: number; ts: number; raw: string; message: string } => ({ id, ts, raw, message: raw });

describe('纯函数切片', () => {
  it('hitTsByLine：命中行返回 ts，非命中行返回 null', () => {
    const matches = [{ filterId: 'f1', events: [EV(5, 1000, 'a')] }];
    expect(hitTsByLine({ matches }, 5)).toBe(1000);
    expect(hitTsByLine({ matches }, 99)).toBeNull();
    expect(hitTsByLine({ matches: [] }, 1)).toBeNull();
  });

  it('selectEventCount：dbMode 走 totalLines，普通模式走 events.length', () => {
    expect(selectEventCount({ dbMode: true, meta: { totalLines: 42 }, events: [] })).toBe(42);
    expect(selectEventCount({ dbMode: false, meta: null, events: [1, 2, 3] })).toBe(3);
  });
});

describe('addFilter → matches 一致性', () => {
  it('添加过滤器后 matches 正确命中，顺序保持事件 ts 序', () => {
    const store = useLogStore.getState();
    store.setLog(
      [EV(0, 100, 'ERR a'), EV(1, 200, 'INFO b'), EV(2, 300, 'ERR c')],
      ['ERR a', 'INFO b', 'ERR c'],
      { fileName: 't.log', fileSize: 0, totalLines: 3, skipped: 0, timestampFormatId: null },
    );
    const fid = store.addFilter({ label: 'err', pattern: 'ERR', isRegex: true, caseSensitive: false, scope: 'raw' });
    const match = useLogStore.getState().matches.find((m: any) => m.filterId === fid);
    expect(match?.events.map((e: any) => e.id)).toEqual([0, 2]);
  });

  it('删除过滤器后 matches 移除对应项', () => {
    const store = useLogStore.getState();
    store.setLog(
      [EV(0, 100, 'ERR a'), EV(1, 200, 'INFO b')],
      ['ERR a', 'INFO b'],
      { fileName: 't.log', fileSize: 0, totalLines: 2, skipped: 0, timestampFormatId: null },
    );
    const fid = store.addFilter({ label: 'err', pattern: 'ERR', isRegex: true, caseSensitive: false, scope: 'raw' });
    expect(useLogStore.getState().matches.length).toBe(1);
    store.removeFilter(fid);
    expect(useLogStore.getState().matches.length).toBe(0);
  });
});

describe('实时 tail 增量等价性（store 层路由）', () => {
  /** 种子会话：事件 + 过滤器，返回 {store, filterId, events0} */
  function seed() {
    const store = useLogStore.getState();
    const events0 = [EV(0, 100, 'a'), EV(1, 200, 'ERR b')];
    store.setLog(events0, ['a', 'ERR b'], {
      fileName: 't.log', fileSize: 0, totalLines: 2, skipped: 0, timestampFormatId: null,
    });
    const filterId = store.addFilter({ label: 'err', pattern: 'ERR', isRegex: true, caseSensitive: false, scope: 'raw' });
    // setLog/addFilter 会清/建 tail；显式配置 tail 让 appendTailEvents 生效
    useLogStore.setState({ tail: { enabled: true, offsets: {}, newCount: 0 } });
    return { store, filterId, events0 };
  }

  const hitIds = (filterId: string) =>
    (useLogStore.getState().matches.find((m: any) => m.filterId === filterId)?.events ?? []).map((e: any) => e.id);

  it('纯追加：增量 matches 与全量重算逐项一致', () => {
    const { store, filterId, events0 } = seed();
    const before = hitIds(filterId); // [1]

    // 纯追加新段（ts 不早于尾部 200）
    const ev1 = [EV(0, 300, 'ERR c'), EV(1, 400, 'd')];
    store.appendTailEvents('/x.log', ev1, ['ERR c', 'd'], 400, 0);

    const inc = hitIds(filterId); // 增量路径结果
    // 全量重算参考：合并后整体跑一遍 FilterEngine.run
    const all = [...events0, ...ev1.map((e, i) => ({ ...e, id: events0.length + i }))];
    const filter = useLogStore.getState().filters.find((f: any) => f.id === filterId) as any;
    const full = FilterEngine.run(all, [filter]).find((m: any) => m.filterId === filterId)?.events.map((e: any) => e.id) ?? [];

    expect(before).toEqual([1]);
    expect(inc).toEqual([1, 2]); // 旧命中 + 新增 ERR 行，纯追加走增量
    expect(inc).toEqual(full); // 与全量重算逐项一致
  });

  it('纯追加但新段无命中：命中集原样保留，不回归', () => {
    const { store, filterId } = seed();
    store.appendTailEvents('/x.log', [EV(0, 300, 'zzz')], ['zzz'], 300, 0);
    expect(hitIds(filterId)).toEqual([1]);
  });

  it('时钟回拨（非纯追加）：不走增量，匹配结果由全量重算保证', () => {
    const { store, filterId } = seed();
    const before = hitIds(filterId); // [1]

    // 回拨：新段最早 ts(50) < 现有尾部(200) ⇒ isPureAppend=false ⇒ 回退全量
    store.appendTailEvents('/x.log', [EV(0, 50, 'ERR z')], ['ERR z'], 250, 0);

    // 同步阶段 matches 未被增量篡改（新事件尚未计入），证明走了全量回退而非 appendMatches
    expect(hitIds(filterId)).toEqual(before);
    expect(hitIds(filterId)).not.toContain(2);
  });
});

describe('tail 来源标记与初始加载一致（sourceFile 身份）', () => {
  /** 目录模式会话：sourceFile 用相对路径，tail 传入绝对路径 */
  function seedDirSession(files: { name: string; path: string }[]) {
    const store = useLogStore.getState();
    const events0 = [EV(0, 100, 'a')];
    store.setLog(events0, ['a'], {
      fileName: 'dir (2 文件)', fileSize: 0, totalLines: 1, skipped: 0, timestampFormatId: null,
    });
    useLogStore.setState({
      sessionFiles: files.map((f) => ({ ...f, id: f.path, size: 10, enabled: true })),
      sessionEvents: events0,
      tail: { enabled: true, offsets: {}, newCount: 0 },
    });
    return store;
  }

  const tailSourceFiles = () =>
    useLogStore.getState().events.map((e: any) => e.sourceFile);

  it('子目录文件：tail 事件保留相对路径，不退化成 basename', () => {
    const store = seedDirSession([
      { name: 'archive/2024-01.log', path: '/root/archive/2024-01.log' },
    ]);
    store.appendTailEvents('/root/archive/2024-01.log', [EV(0, 300, 'x')], ['x'], 300, 0);

    // 若退化成 basename（'2024-01.log'），勾选过滤 enabledNames 匹配不上 ⇒ 新增行被整批丢弃
    expect(tailSourceFiles()).toContain('archive/2024-01.log');
    expect(tailSourceFiles()).not.toContain('2024-01.log');
  });

  it('同名不同子目录：各归各的，不串台', () => {
    const store = seedDirSession([
      { name: 'a/app.log', path: '/root/a/app.log' },
      { name: 'b/app.log', path: '/root/b/app.log' },
    ]);
    store.appendTailEvents('/root/b/app.log', [EV(0, 300, 'x')], ['x'], 300, 0);

    const tailEv = useLogStore.getState().events.find((e: any) => e.ts === 300);
    expect(tailEv.sourceFile).toBe('b/app.log');
  });

  it('Windows 分隔符 + 大小写差异：仍按会话登记名匹配', () => {
    const store = seedDirSession([
      { name: 'archive/app.log', path: 'D:\\root\\archive\\app.log' },
    ]);
    store.appendTailEvents('d:/root/archive/app.log', [EV(0, 300, 'x')], ['x'], 300, 0);

    expect(tailSourceFiles()).toContain('archive/app.log');
  });

  it('未登记路径（浏览器拖入等）：回退 basename，不抛错', () => {
    const store = seedDirSession([{ name: 'a/app.log', path: '/root/a/app.log' }]);
    store.appendTailEvents('/elsewhere/other.log', [EV(0, 300, 'x')], ['x'], 300, 0);

    expect(tailSourceFiles()).toContain('other.log');
  });
});

describe('唯一文件身份：id 与 tail offsets 同源，显示名保持不变', () => {
  /** 同名但来自不同根目录：显示名相同，身份必须不同（旧实现按 name 当键会串台） */
  function seedSameName() {
    const store = useLogStore.getState();
    store.setLog([EV(0, 100, 'a')], ['a'], {
      fileName: 'dir (2 文件)', fileSize: 0, totalLines: 1, skipped: 0, timestampFormatId: null,
    });
    const files = [
      { id: '/root/a/app.log', name: 'app.log', path: '/root/a/app.log', size: 10, enabled: true },
      { id: '/root/b/app.log', name: 'app.log', path: '/root/b/app.log', size: 10, enabled: true },
    ];
    useLogStore.setState({
      sessionFiles: files,
      sessionEvents: [],
      tail: { enabled: true, offsets: {}, newCount: 0 },
    });
    return store;
  }

  it('同名不同根：id 唯一，tail 事件按 id 归属且 sourceFile 仍是用户可见名', () => {
    const store = seedSameName();
    const files = useLogStore.getState().sessionFiles;
    expect(new Set(files.map((f: any) => f.id)).size).toBe(2);
    expect(files.every((f: any) => f.name === 'app.log')).toBe(true);

    store.appendTailEvents('/root/b/app.log', [EV(0, 300, 'x')], ['x'], 300, 0);
    const ev = useLogStore.getState().events.find((e: any) => e.ts === 300);
    expect(ev.sourceFile).toBe('app.log'); // 显示名不变：file 表达式/导出不受影响
    expect(ev.fileId).toBe('/root/b/app.log'); // 身份精确指向 b
  });

  it('tail offsets 的键 === 事件 fileId === sessionFiles[].id', () => {
    const store = seedSameName();
    store.appendTailEvents('/root/a/app.log', [EV(0, 300, 'x')], ['x'], 777, 0);

    const s = useLogStore.getState();
    expect(s.tail.offsets['/root/a/app.log']).toBe(777);
    expect(s.tail.offsets['/root/b/app.log']).toBeUndefined();
    expect(s.events.find((e: any) => e.ts === 300)!.fileId).toBe('/root/a/app.log');
    expect(Object.keys(s.tail.offsets)).toEqual(s.sessionFiles.map((f: any) => f.id).filter((id: string) => id === '/root/a/app.log'));
  });

  it('按 id 启用/失效：同名文件互不牵连', () => {
    const store = seedSameName();
    const evs = [
      { ...EV(0, 100, 'a'), sourceFile: 'app.log', fileId: '/root/a/app.log' },
      { ...EV(1, 200, 'b'), sourceFile: 'app.log', fileId: '/root/b/app.log' },
    ];
    useLogStore.setState({ sessionEvents: evs, events: evs, rawLines: ['a', 'b'] });

    store.toggleSessionFile('/root/a/app.log');
    const s = useLogStore.getState();
    expect(s.sessionFiles.find((f: any) => f.id === '/root/a/app.log')!.enabled).toBe(false);
    expect(s.sessionFiles.find((f: any) => f.id === '/root/b/app.log')!.enabled).toBe(true);
    expect(s.events.map((e: any) => e.fileId)).toEqual(['/root/b/app.log']);
  });

  it('浏览器拖入（无路径）：id 用 name: 前缀，不拿 basename 当身份', async () => {
    const store = useLogStore.getState();
    await store.ingestSingleFile(
      { name: 'app.log', size: 10, text: 'a' },
      { events: [EV(0, 100, 'a')], rawLines: ['a'], totalLines: 1, skipped: 0, timestampFormatId: null } as any,
    );
    const s = useLogStore.getState();
    expect(s.sessionFiles[0].id).toBe('name:app.log');
    expect(s.sessionFiles[0].name).toBe('app.log');
    expect(s.events[0].fileId).toBe('name:app.log');
    expect(s.tail).toBeNull(); // 无路径 ⇒ 不跟随，也不该有 offsets
  });
});

describe('tail 不得回退全量重扫（性能门禁·行为断言）', () => {
  /**
   * `src/perf/tailScaling.test.ts` 的计时红线只能证明「appendMatches 自身没退化」，
   * 证明不了「调用方没改回全量」。store 层若把每 tick 改回 recomputeMatches（O(N)），
   * 长时 tail 会重新累积成 O(N²) —— 这里用 spy 把这条路径钉死。
   */
  function seedForGuard() {
    const store = useLogStore.getState();
    store.setLog([EV(0, 100, 'a'), EV(1, 200, 'ERR b')], ['a', 'ERR b'], {
      fileName: 't.log', fileSize: 0, totalLines: 2, skipped: 0, timestampFormatId: null,
    });
    store.addFilter({ label: 'err', pattern: 'ERR', isRegex: true, caseSensitive: false, scope: 'raw' });
    useLogStore.setState({ tail: { enabled: true, offsets: {}, newCount: 0 } });
    return store;
  }

  it('纯追加 tick：走 appendMatches 增量，不触发全量 recomputeMatches', () => {
    const store = seedForGuard();
    const appendSpy = vi.spyOn(FilterEngine, 'appendMatches');
    const fullSpy = vi.spyOn(useLogStore.getState(), 'recomputeMatches');
    try {
      store.appendTailEvents('/x.log', [EV(0, 300, 'ERR c')], ['ERR c'], 400, 0);
      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect(fullSpy).not.toHaveBeenCalled();
    } finally {
      appendSpy.mockRestore();
      fullSpy.mockRestore();
    }
  });

  it('对照：非纯追加（时钟回拨）才回退全量（证明上面的断言不是空转）', async () => {
    const store = seedForGuard();
    const fullSpy = vi.spyOn(useLogStore.getState(), 'recomputeMatches');
    try {
      store.appendTailEvents('/x.log', [EV(0, 50, 'ERR z')], ['ERR z'], 250, 0);
      await new Promise((r) => setTimeout(r, 260)); // 等 200ms 防抖 flush
      expect(fullSpy).toHaveBeenCalled();
    } finally {
      fullSpy.mockRestore();
    }
  });
});

describe('自动发现关联键（store 集成）', () => {
  const traceRaws = [
    '2024-01-15 10:00:00.000 [nio-1] INFO  GET /api/orders traceId=4bf92f35 duration=42ms',
    '2024-01-15 10:00:00.050 [nio-1] ERROR response sent traceId=4bf92f35 status=502',
    '2024-01-15 10:00:00.400 [nio-3] ERROR response sent traceId=f00dcafe status=500',
    '2024-01-15 10:00:05.000 [nio-2] INFO  GET /api/orders traceId=a1b2c3d4 duration=610ms',
    '2024-01-15 10:00:10.000 [nio-1] INFO  GET /api/orders traceId=e5f6a7b8 duration=15ms',
    '2024-01-15 10:00:10.400 [nio-1] ERROR response sent traceId=e5f6a7b8 status=401',
  ];
  const traceEvents = traceRaws.map((r, i) => EV(i, i * 10, r));
  const seqGroup = {
    id: 'g1',
    label: 'g',
    color: '#000',
    collapsed: false,
    visible: true,
    filterIds: ['f1'],
    sequence: {
      edges: [{ id: 'e1', fromFilterId: 'f1', toFilterId: 'f2', maxGapMs: 1000 }],
      anomalyEnabled: false,
      scope: 'global' as const,
    },
  };

  beforeEach(() => {
    useLogStore.setState({
      sniffedAutoKey: null,
      autoDetectedKey: null,
      autoKeyDismissed: false,
      autoKeyAppliedTo: [],
      groups: [],
      filters: [],
      matches: [],
    });
  });

  it('setLog 后嗅探出关联键；global 组重算时自动注入 scope=key', () => {
    const store = useLogStore.getState();
    store.setLog(traceEvents, traceRaws, {
      fileName: 't.log',
      fileSize: 0,
      totalLines: traceRaws.length,
      skipped: 0,
      timestampFormatId: null,
    });
    expect(useLogStore.getState().sniffedAutoKey).not.toBeNull();

    useLogStore.setState({ groups: [seqGroup] });
    useLogStore.getState().recomputeSequences();
    const s = useLogStore.getState();
    expect(s.autoDetectedKey).not.toBeNull();
    expect(s.autoDetectedKey!.fieldName).toBe('traceId');
    expect(s.autoKeyAppliedTo).toContain('g1');
  });

  it('存在手配 scope=key 规则 ⇒ 不兜底注入（返回 null）', () => {
    const store = useLogStore.getState();
    store.setLog(traceEvents, traceRaws, {
      fileName: 't.log',
      fileSize: 0,
      totalLines: traceRaws.length,
      skipped: 0,
      timestampFormatId: null,
    });
    useLogStore.setState({
      groups: [{ ...seqGroup, sequence: { ...seqGroup.sequence, scope: 'key', keyPattern: 'traceId=([0-9a-f]{8})' } }],
    });
    useLogStore.getState().recomputeSequences();
    const s = useLogStore.getState();
    expect(s.autoDetectedKey).toBeNull();
    expect(s.autoKeyAppliedTo).toEqual([]);
  });

  it('用户手动关闭自动发现 ⇒ 不再注入', () => {
    const store = useLogStore.getState();
    store.setLog(traceEvents, traceRaws, {
      fileName: 't.log',
      fileSize: 0,
      totalLines: traceRaws.length,
      skipped: 0,
      timestampFormatId: null,
    });
    useLogStore.setState({ groups: [seqGroup] });
    useLogStore.getState().dismissAutoKey();
    const s = useLogStore.getState();
    expect(s.autoKeyDismissed).toBe(true);
    expect(s.autoDetectedKey).toBeNull();
    expect(s.autoKeyAppliedTo).toEqual([]);
  });

  it('一键转显式：写入被自动应用组的 keyPattern 并清除自动状态', () => {
    const store = useLogStore.getState();
    store.setLog(traceEvents, traceRaws, {
      fileName: 't.log',
      fileSize: 0,
      totalLines: traceRaws.length,
      skipped: 0,
      timestampFormatId: null,
    });
    useLogStore.setState({ groups: [seqGroup] });
    useLogStore.getState().recomputeSequences();
    expect(useLogStore.getState().autoKeyAppliedTo).toContain('g1');

    useLogStore.getState().acceptAutoKey();
    const s = useLogStore.getState();
    expect(s.sniffedAutoKey).toBeNull();
    expect(s.autoDetectedKey).toBeNull();
    expect(s.autoKeyAppliedTo).toEqual([]);
    expect(s.groups[0].sequence!.scope).toBe('key');
    expect(s.groups[0].sequence!.keyPattern).toBe('traceId=([^\\s,"\']+)');
  });
});
