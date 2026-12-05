/**
 * 实时 tail 轮询器（C 阶段一：单文件实时跟随）。
 *
 * 一个全局定时器（默认 1s）轮询当前跟随文件的字节大小：
 * - 大小未增长 → 跳过；
 * - 增长 → 调 parse_log_incremental 仅取完整新行，写回 store 追加。
 * 仅当 store.tail.enabled 为真时真正干活；其余时间空转（web 模式 / 多文件 / 关闭状态
 * 均不触发任何 IO）。
 *
 * 字节边界由 Rust 端 find_complete_segment 保证（残行留给下个轮询），本模块不解析半行。
 */

import { loadFs } from '../lib/tauri';
import { parseLogIncremental } from '../parser/parseBridge';
import { useLogStore } from '../store/logStore';

const POLL_MS = 1000;

let timer: ReturnType<typeof setInterval> | null = null;

async function pollTail(): Promise<void> {
  const st = useLogStore.getState();
  const tail = st.tail;
  if (!tail || !tail.enabled || st.dbMode) return;
  // 可跟随文件 = 启用中且有绝对路径的会话文件（单/多文件皆可）
  const followable = st.sessionFiles.filter((f) => f.enabled && f.path);
  if (followable.length === 0) return;
  try {
    const fs = await loadFs();
    for (const f of followable) {
      const path = f.path as string;
      // 偏移键 = 文件唯一身份（桌面端即绝对路径），与 LogEvent.fileId 同源
      const fileId = f.id;
      const stat = await fs.stat(path);
      if (typeof stat.size !== 'number') continue;
      const cur = useLogStore.getState().tail;
      if (!cur || !cur.enabled) return; // 轮询中被关闭
      const offset = cur.offsets[fileId];
      if (offset === undefined) {
        // 首次见到该文件：以当前大小为起点 priming（从现在跟随），不回溯历史
        useLogStore.setState({
          tail: { ...cur, offsets: { ...cur.offsets, [fileId]: stat.size } },
        });
        continue;
      }
      if (stat.size <= offset) continue; // 无增长
      const res = await parseLogIncremental(path, offset);
      if (!res || res.events.length === 0) continue; // 暂无完整新行（写入中）
      useLogStore.getState().appendTailEvents(
        path,
        res.events as never,
        res.rawLines,
        res.newOffset,
        res.skipped,
      );
    }
  } catch (err) {
    // 文件被移动/删除/权限变化：静默停止跟随，避免每轮抛错刷屏
    console.warn('[tailWatcher] 轮询失败，停止跟随:', err);
    useLogStore.getState().setTailEnabled(false);
  }
}

/** 启动全局轮询（幂等；App 挂载时调用一次即可） */
export function startTailWatcher(): void {
  if (timer !== null) return;
  timer = setInterval(() => {
    void pollTail();
  }, POLL_MS);
}

/** 停止全局轮询（App 卸载时调用） */
export function stopTailWatcher(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}
