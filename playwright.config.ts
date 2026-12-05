/**
 * Playwright E2E 配置（真渲染层）。
 *
 * 补的是测试体系唯一明确短板：jsdom 冒烟测不到的东西 ——
 *   - 时间线画布（Canvas 2D 实际绘制、尺寸与像素）
 *   - ReactFlow 节点画布（真实布局 / 节点装配）
 *   - wasm 加载路径（fetch .wasm → 实例化 → 引擎就绪，而非静默回退 JS）
 *
 * 只跑 Web 端：桌面 Tauri 需要 webkit2gtk 系统依赖，不进 CI（见 ci.yml 注释）。
 *
 * 用 dev server 而非 preview：wasm 是 `--target web` 产物，dev 下走 vite 的
 * transform，路径与开发态一致；且无需先 build，CI 步骤更短。
 */
import { defineConfig, devices } from '@playwright/test';

const PORT = 5199;

export default defineConfig({
  testDir: './e2e',
  // 性能相关断言不在这里；E2E 只做「真渲染不崩 + wasm 真加载」。
  // 超时给得宽：正常几秒跑完，但 dev server 冷编译（ReactFlow 等大模块）在
  // CI 的 2 核机器上可能吃掉几十秒 —— 实测遇到过 60s 偶发超时，放宽到 120s。
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? [['list']] : [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `npx vite --port ${PORT} --strictPort --host 127.0.0.1`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
