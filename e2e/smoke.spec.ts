/**
 * E2E 冒烟：真渲染 + wasm 加载路径。
 *
 * 覆盖 jsdom 冒烟测不到的三件事：
 *   1. wasm 真加载 + 真实例化（filter_wasm / cep_wasm 的 .wasm 响应 200 且
 *      `application/wasm`，并且 WebAssembly.instantiate* 真的被调用），
 *      而不是静默回退到 JS 实现 —— 这是最容易悄悄降级、且单测看不见的路径；
 *   2. 时间线画布（Canvas 2D）真的画出东西（尺寸 > 0 且有非背景像素）；
 *   3. ReactFlow 节点画布真的装配出节点（模板一键建分组 + 连边）。
 *
 * 日志通过**拖放**注入（与真实用户一致），不往生产代码里加测试后门。
 */
import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SAMPLE = readFileSync(path.join(ROOT, 'sample/sample.log'), 'utf8');

/** 收集页面 console error 与 pageerror，供各用例断言「没有静默崩溃」 */
function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  return errors;
}

/** 模拟用户把日志文件拖进窗口（App 根节点监听 drop） */
async function dropSampleLog(page: Page, name = 'sample.log'): Promise<void> {
  await page.evaluate(
    ({ text, fileName }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([text], fileName, { type: 'text/plain' }));
      // 目标必须是 React root 内的元素，事件才会冒泡到 root container 触发合成 onDrop。
      // （踩过：`document.querySelector('div')` 可能选中 root 之外的 div，drop 静默无效）
      const target =
        (document.querySelector('#root')?.firstElementChild as HTMLElement | null) ??
        document.body;
      target.dispatchEvent(
        new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }),
      );
      target.dispatchEvent(
        new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }),
      );
    },
    { text: SAMPLE, fileName: name },
  );
}

test.describe('真渲染冒烟', () => {
  test('首屏加载：无 console error，wasm 双引擎真加载并实例化', async ({ page }) => {
    const errors = collectErrors(page);
    const warnings: string[] = [];
    page.on('console', (m) => {
      if (m.type() === 'warning') warnings.push(m.text());
    });

    // 只断言「.wasm 被下载」还不够：二进制拿到但 init 抛错时，应用会静默回退 JS。
    // 钩住浏览器 WebAssembly 的两个实例化入口，要求 glue 真的编译了 wasm 模块。
    // 这是浏览器层探针，不往生产代码里加任何测试后门。
    await page.addInitScript(() => {
      const rec = { streaming: 0, bytes: 0 };
      (window as any).__wasmInit = rec;
      const WA = WebAssembly as any;
      const origStreaming = WA.instantiateStreaming;
      if (typeof origStreaming === 'function') {
        WA.instantiateStreaming = function (...args: unknown[]) {
          rec.streaming++;
          return origStreaming.apply(WA, args);
        };
      }
      const origInstantiate = WA.instantiate;
      WA.instantiate = function (...args: unknown[]) {
        rec.bytes++;
        return origInstantiate.apply(WA, args);
      };
    });

    // 记录所有 .wasm 响应：必须真的取到二进制，而不是回退 JS。
    // ⚠️ 必须校验 content-type：vite 对不存在的路径会返回 200 text/html（SPA fallback），
    // 只看 status 200 会把「wasm 根本没加载」误判为通过。
    const wasmResponses: { url: string; status: number; contentType: string }[] = [];
    page.on('response', (res) => {
      if (res.url().endsWith('.wasm')) {
        wasmResponses.push({
          url: res.url(),
          status: res.status(),
          contentType: res.headers()['content-type'] ?? '',
        });
      }
    });

    await page.goto('/');
    await expect(page.getByText('logGraph')).toBeVisible();

    // 触发 wasm 加载：filter wasm 在首次过滤时加载，cep wasm 在 App 启动时预热
    await dropSampleLog(page);
    await expect(page.locator('body')).toContainText('sample.log', { timeout: 15_000 });

    const realWasm = () =>
      wasmResponses.filter((r) => r.status === 200 && r.contentType.includes('wasm'));

    // 等 wasm 响应到位（dev server 首次编译可能较慢）
    await expect
      .poll(() => realWasm().length, { timeout: 20_000 })
      .toBeGreaterThanOrEqual(2);

    const names = realWasm().map((r) => r.url.split('/').pop());
    expect(names.some((n) => n?.includes('filter_wasm'))).toBe(true);
    expect(names.some((n) => n?.includes('cep_wasm'))).toBe(true);

    // 两套 wasm glue 都必须真的实例化过（instantiateStreaming 或 fallback 到 instantiate）
    const instantiated = await page.evaluate(() => (window as any).__wasmInit);
    expect(
      instantiated.streaming + instantiated.bytes,
      'wasm 二进制下载了但没有被实例化（可能静默回退 JS）',
    ).toBeGreaterThanOrEqual(2);

    // 回退日志是 console.warn 而非 error，单靠 collectErrors 抓不到
    expect(
      warnings.filter((w) => /\[(regex-wasm|cep[^\]]*)\].*(失败|回退)/.test(w)),
      'wasm 加载出现回退警告',
    ).toEqual([]);

    // 加载失败会走 toast / 横幅 + cepEngineError；这里要求干净
    expect(errors, `页面出现 console error：\n${errors.join('\n')}`).toEqual([]);
  });

  test('时间线画布：切到时间线后 Canvas 真画出内容', async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto('/');
    await dropSampleLog(page);
    await expect(page.locator('body')).toContainText('sample.log', { timeout: 15_000 });

    // 必须先有过滤器：没有 lane 时时间线只显示空状态，不渲染 canvas。
    // 「过滤 ERROR」快捷按钮会先开编辑弹窗，需点「完成」才真正创建。
    await page.getByRole('button', { name: /过滤 ERROR/ }).click();
    await page.getByRole('button', { name: '完成' }).click();

    await page.getByTitle('时间线画布（TimelineCanvas）').click();

    const canvas = page.locator('canvas').first();
    await expect(canvas).toBeVisible();

    // 真渲染断言：尺寸非零，且像素不是纯色（jsdom 下 canvas 永远是空的）
    const info = await canvas.evaluate((el: HTMLCanvasElement) => {
      const ctx = el.getContext('2d');
      if (!ctx) return { w: el.width, h: el.height, nonUniform: false };
      const { width, height } = el;
      const data = ctx.getImageData(0, 0, Math.min(width, 400), Math.min(height, 200)).data;
      const seen = new Set<string>();
      for (let i = 0; i < data.length; i += 4) {
        seen.add(`${data[i]},${data[i + 1]},${data[i + 2]}`);
        if (seen.size > 3) break;
      }
      return { w: width, h: height, nonUniform: seen.size > 1 };
    });

    expect(info.w).toBeGreaterThan(0);
    expect(info.h).toBeGreaterThan(0);
    expect(info.nonUniform, '时间线画布看起来是空白（纯色）').toBe(true);
    expect(errors, `页面出现 console error：\n${errors.join('\n')}`).toEqual([]);
  });

  test('节点画布：用模板建分组后 ReactFlow 装配出节点', async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto('/');
    await dropSampleLog(page);
    await expect(page.locator('body')).toContainText('sample.log', { timeout: 15_000 });

    // 空状态里的「用模板建序列规则」会打开命令面板并筛出模板组；
    // 第一条已高亮，直接 Enter 执行（面板项不是 button role，别用 getByRole 点）
    await page.getByRole('button', { name: /用模板建序列规则/ }).click();
    await expect(page.getByPlaceholder('搜索命令、切换视图、快速过滤…')).toBeVisible();
    await page.keyboard.press('Enter');

    // 模板只创建分组与连边，不自动进编辑页；点分组行的「编辑」进入节点画布。
    // 该按钮在 .rowActions 里默认 display:none，只有 hover 整行才显现；
    // 且必须 hover 行容器 —— hover 行内 label 会被 rowActions 的图标拦截指针事件。
    await page.locator('[class*="groupRow"]').first().hover();
    await page.getByTitle('编辑分组（节点与序列编排）').first().click();

    // 进入分组编辑页（activeGroupId 存在时挂载 GroupEditorPage）
    await expect(page.locator('.react-flow').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.react-flow__node').first()).toBeVisible();

    expect(errors, `页面出现 console error：\n${errors.join('\n')}`).toEqual([]);
  });
});
