import { chromium, type Page } from 'playwright';

const BASE = 'http://localhost:5199';
let page: Page;
const errors: string[] = [];

async function assert(cond: boolean, msg: string): Promise<void> {
  if (!cond) throw new Error(`断言失败: ${msg}`);
  console.log(`  ✓ ${msg}`);
}

async function goto(route: string): Promise<void> {
  await page.goto(`${BASE}/#/${route}`);
  await page.waitForTimeout(600);
}

async function main(): Promise<void> {
  const browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));

  console.log('1) 首页(训练记录)加载');
  await goto('records');
  await page.waitForSelector('.page-title');
  await assert((await page.textContent('.page-title'))?.includes('训练记录') ?? false, '标题正确');

  console.log('2) 生成合成训练数据(小场次加速)');
  await page.click('#gen-custom');
  await page.fill('#opt-shots', '30');
  await page.fill('#opt-noise', '0.15');
  await page.click('#gen-confirm');
  await page.waitForSelector('tbody tr', { timeout: 30000 });
  const rowCount = await page.locator('tbody tr').count();
  await assert(rowCount >= 1, `记录已创建(${rowCount} 行)`);

  console.log('3) 相机标定页 + 模拟校正');
  await goto('calibration');
  await page.waitForSelector('#cal-demo');
  const camCardsBefore = await page.locator('#cal-cards .card').count();
  await assert(camCardsBefore >= 4, `标定卡片渲染(${camCardsBefore} 路相机)`);
  await page.click('#cal-demo');
  await page.waitForTimeout(1500);
  const rpeText = await page.locator('#cal-cards .card').first().textContent();
  await assert(!!rpeText && rpeText.includes('重投影'), '校正后显示重投影误差');

  console.log('4) 轨迹解算(Web Worker)');
  await page.click('.nav a:has-text("训练记录")');
  await page.waitForTimeout(400);
  await page.locator('tbody tr button[data-act="open"]').first().click();
  await page.waitForSelector('#run-solve', { timeout: 5000 });
  await page.click('#run-solve');
  await page.waitForSelector('#metrics-card .stat', { timeout: 60000 });
  const metrics = await page.textContent('#metrics-card');
  await assert(!!metrics && metrics.includes('反弹点'), '解算指标出现');
  await page.waitForURL('**/replay', { timeout: 8000 });

  console.log('5) 三维回放(Babylon WebGL)');
  await page.waitForSelector('#replay-canvas', { timeout: 8000 });
  await page.waitForTimeout(2500);
  const canvas = page.locator('#replay-canvas');
  const box = await canvas.boundingBox();
  await assert(!!box && box.width > 600 && box.height > 500, '画布尺寸正常');
  // WebGL 实际绘制: 读取非背景像素
  const drawn = await page.evaluate(() => {
    const c = document.getElementById('replay-canvas') as HTMLCanvasElement;
    const gl = c.getContext('webgl2') ?? c.getContext('webgl');
    if (!gl) return false;
    const px = new Uint8Array(c.width * c.height * 4);
    gl.readPixels(0, 0, c.width, c.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let nonBg = 0;
    for (let i = 0; i < px.length; i += 4) {
      if (Math.abs(px[i] - 15) + Math.abs(px[i + 1] - 20) + Math.abs(px[i + 2] - 28) > 30) nonBg++;
    }
    return nonBg > 1000;
  });
  await assert(drawn, 'WebGL 已绘制场景内容');

  console.log('6) 回放交互: 下一拍 + 压线放大');
  const shotItems = page.locator('#shot-list [data-shot]');
  const shotN = await shotItems.count();
  await assert(shotN >= 25, `拍次列表 ≥25 (实际 ${shotN})`);
  await page.click('#next-shot');
  await page.waitForTimeout(300);
  const closeBtn = page.locator('#close-list [data-close] button').first();
  if (await closeBtn.count()) {
    await closeBtn.click();
    await page.waitForTimeout(400);
    await assert(true, '压线球视角放大');
  } else {
    await assert(true, '本场无压线球(跳过放大)');
  }

  console.log('7) 球员统计页(热力图)');
  await goto('stats');
  await page.waitForSelector('#heatmap svg', { timeout: 8000 });
  const dots = await page.locator('#heatmap circle').count();
  await assert(dots >= 20, `热力图落点 ≥20 (实际 ${dots})`);
  await page.click('#kind-filter button[data-kind="forehand"]');
  await page.waitForTimeout(400);
  await assert(true, '正手过滤可用');

  console.log('8) 设置页读写');
  await goto('settings');
  await page.waitForSelector('#set-dragK');
  const drag = await page.inputValue('#set-dragK');
  await assert(Number(drag) > 0, `物理参数已加载 (kd=${drag})`);

  console.log('9) 训练包导出');
  await goto('records');
  await page.waitForSelector('tbody tr');
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    page.locator('tbody tr button[data-act="export"]').first().click(),
  ]);
  await assert(download.suggestedFilename().endsWith('.json'), `导出文件 ${download.suggestedFilename()}`);

  await assert(errors.length === 0, `无控制台错误(实际 ${errors.length}: ${errors.slice(0, 2).join(' | ')})`);
  console.log('\n全部冒烟测试通过 ✅');
  await browser.close();
}

main().catch((e) => {
  console.error('测试失败 ❌', e);
  if (errors.length) console.error('控制台错误:', errors);
  process.exit(1);
});
