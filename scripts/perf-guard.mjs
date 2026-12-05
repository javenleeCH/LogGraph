// 性能门禁（CLI 侧）：rg 内核直扫吞吐红线。
//
// 守护目标：引擎扫描路径出现灾难性退化（数量级级别）。前端 tail 的 O(N²) 红线在
// `src/perf/tailScaling.test.ts`（随 `npm test` 进 CI），本脚本覆盖 Rust 引擎侧。
//
// 设计取舍：
// - **绝对吞吐下限**而非相对比值：CI 机器性能波动大，相对比值需要两档语料与稳定机器，
//   绝对下限留足 10× 余量（本机 debug build 实测 ≈78 MB/s，红线取 8 MB/s），
//   只拦数量级退化，不拦常数级波动——避免 CI 随机变红。
// - 语料在**临时目录自生成**，绝不触碰 `perf-data/`（那是用户手工生成的大语料，
//   `scripts/gen-perf-data.mjs` 会先 rmSync 整个目录，不能在门禁里调用）。
// - 取 3 次最快值（min），对 GC / 调度抖动最不敏感。
//
// 用法：node scripts/perf-guard.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, statSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 吞吐下限（MB/s）。本机 debug 实测 ≈78，取约 1/10 只拦数量级退化 */
const MIN_MB_PER_SEC = 8;
/** 语料目标体积 */
const TARGET_MB = 16;
const RUNS = 3;

// ---- 定位 CLI（与 verify-samples.mjs 同一策略）----
function findCli() {
  for (const p of ['target/debug/loggraph.exe', 'target/debug/loggraph']) {
    const abs = path.join(ROOT, p);
    if (existsSync(abs)) return abs;
  }
  console.log('# 未找到已构建 CLI，执行 cargo build -p loggraph-cli ...');
  const env = { ...process.env };
  // Windows Git Bash 下 cargo 需 MSVC bin 前置（与 MEMORY.md 记载一致）
  const msvc = 'D:/ProgramData/msvc-kit/VC/Tools/MSVC/14.44.35207/bin/Hostx64/x64';
  if (process.platform === 'win32' && existsSync(msvc)) {
    env.PATH = `${msvc}${path.delimiter}${env.PATH ?? ''}`;
  }
  execFileSync('cargo', ['build', '-p', 'loggraph-cli'], { cwd: ROOT, env, stdio: 'inherit' });
  for (const p of ['target/debug/loggraph.exe', 'target/debug/loggraph']) {
    const abs = path.join(ROOT, p);
    if (existsSync(abs)) return abs;
  }
  throw new Error('CLI 构建后仍未找到 target/debug/loggraph[.exe]');
}

// ---- 自生成语料（临时目录，不碰 perf-data）----
function buildCorpus() {
  const dir = path.join(os.tmpdir(), 'loggraph-perf-guard');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'corpus.log');

  const tplPath = path.join(ROOT, 'sample/sample_large.log');
  let tpl = readFileSync(tplPath, 'utf8');
  if (!tpl.endsWith('\n')) tpl += '\n'; // 拼接不能把两行粘成一行
  const unit = Buffer.byteLength(tpl);
  const copies = Math.max(1, Math.ceil((TARGET_MB * 1024 * 1024) / unit));
  writeFileSync(file, tpl.repeat(copies), 'utf8');
  return { file, bytes: unit * copies, copies };
}

const cli = findCli();
const { file, bytes, copies } = buildCorpus();
const mb = bytes / 1024 / 1024;

console.log(`# 性能门禁：CLI 直扫吞吐（红线 ≥ ${MIN_MB_PER_SEC} MB/s）`);
console.log(`  语料：${path.basename(file)} ${mb.toFixed(1)} MB（sample_large × ${copies}，临时目录）`);

let best = Infinity;
for (let i = 0; i < RUNS; i++) {
  const t0 = performance.now();
  execFileSync(cli, ['search', file, 'ERROR'], { stdio: 'ignore' });
  const dt = (performance.now() - t0) / 1000;
  if (dt < best) best = dt;
  console.log(`  run${i + 1}: ${dt.toFixed(2)}s  ${(mb / dt).toFixed(1)} MB/s`);
}

const throughput = mb / best;
console.log(`  最快 ${best.toFixed(2)}s ⇒ ${throughput.toFixed(1)} MB/s`);

if (throughput < MIN_MB_PER_SEC) {
  console.error(
    `\nFAIL  吞吐 ${throughput.toFixed(1)} MB/s 低于红线 ${MIN_MB_PER_SEC} MB/s` +
      `（本机 debug 基线 ≈78 MB/s）。` +
      `\n      数量级退化通常是：直扫退化为逐行解释执行、误加全量读入内存、` +
      `\n      或每行重复编译正则。先在本机跑 node scripts/perf-guard.mjs 复现并定位。`,
  );
  process.exit(1);
}

console.log(`PASS  ${throughput.toFixed(1)} MB/s ≥ ${MIN_MB_PER_SEC} MB/s`);
rmSync(path.dirname(file), { recursive: true, force: true });
