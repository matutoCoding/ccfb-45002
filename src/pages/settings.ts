import { DEFAULT_SOLVER_SETTINGS, type SolverSettings } from '../types';
import { storage } from '../db';
import { toast } from '../app-state';

export async function renderSettings(): Promise<string> {
  const s = await storage.getSettings();
  const rows: { key: keyof SolverSettings; label: string; hint: string; step: number }[] = [
    { key: 'maxFillGap', label: '最大补帧间隔 (s)', hint: '超过该时长的丢帧不插值', step: 0.01 },
    { key: 'minCameras', label: '最少交会相机数', hint: '低于该数的帧不三角化', step: 1 },
    { key: 'eventAccelThreshold', label: '事件加速度阈值 (m/s²)', hint: '反弹/击球检测灵敏度', step: 1 },
    { key: 'bounceMaxHeight', label: '反弹判定最大高度 (m)', hint: '近地事件的高度上限', step: 0.05 },
    { key: 'lowConfidenceCi', label: '低置信 CI 阈值 (m)', hint: '95% 半径超过它即标红', step: 0.001 },
    { key: 'mcSamples', label: 'MC 采样数', hint: '保留参数(当前用解析传播)', step: 50 },
    { key: 'ciLevel', label: '置信水平', hint: '通常 0.95', step: 0.01 },
    { key: 'gravity', label: '重力 (m/s²)', hint: '', step: 0.01 },
    { key: 'dragK', label: '空气阻力系数 kd', hint: '二次阻力 -kd·|v|·v', step: 0.0005 },
    { key: 'magnusK', label: '马格努斯系数 km', hint: '旋转升力 km·(ω×v)', step: 0.00002 },
  ];

  return `
    <h2 class="page-title">设置</h2>
    <p class="page-sub">调整解算流水线与物理模型参数; 参数保存在 IndexedDB, 重新解算时生效。</p>
    <div class="grid grid-2">
      <div class="card">
        <h3>解算参数</h3>
        ${rows.map((r) => `
          <div class="field">
            <label>${r.label} <span class="muted">— ${r.hint}</span></label>
            <input type="number" step="${r.step}" id="set-${r.key}" value="${s[r.key]}">
          </div>`).join('')}
        <div class="pill-row">
          <button id="save-settings">保存设置</button>
          <button class="secondary" id="reset-settings">恢复默认</button>
        </div>
      </div>
      <div>
        <div class="card">
          <h3>数据管理</h3>
          <p class="muted">清空浏览器内所有训练记录、标定和解算结果(不可恢复)。</p>
          <button class="danger" id="wipe-db">清空 IndexedDB</button>
        </div>
        <div class="card">
          <h3>系统信息</h3>
          <table>
            <tr><th>解算线程</th><td>Web Worker(Module 型, 不阻塞 UI)</td></tr>
            <tr><th>积分器</th><td>RK4 固定步长 5ms + 触地二分</td></tr>
            <tr><th>拟合方法</th><td>两阶段 LM(6参数→9参数) + 稳健修剪</td></tr>
            <tr><th>不确定性</th><td>参数协方差解析传播 + 95% χ² 置信圆</td></tr>
            <tr><th>渲染引擎</th><td>Babylon.js 7 (WebGL2)</td></tr>
          </table>
        </div>
      </div>
    </div>`;
}

export async function bindSettings(): Promise<void> {
  document.getElementById('save-settings')?.addEventListener('click', async () => {
    const current = await storage.getSettings();
    const next: SolverSettings = { ...current };
    (Object.keys(next) as (keyof SolverSettings)[]).forEach((k) => {
      const el = document.getElementById(`set-${k}`) as HTMLInputElement | null;
      if (el) (next[k] as number) = Number(el.value);
    });
    await storage.saveSettings(next);
    toast('设置已保存, 下次解算生效');
  });

  document.getElementById('reset-settings')?.addEventListener('click', async () => {
    await storage.saveSettings(DEFAULT_SOLVER_SETTINGS);
    toast('已恢复默认设置');
    location.reload();
  });

  document.getElementById('wipe-db')?.addEventListener('click', async () => {
    if (!confirm('确认清空全部本地数据?')) return;
    indexedDB.deleteDatabase('tennis-3d-replay');
    toast('数据库已清空, 即将刷新');
    setTimeout(() => location.reload(), 800);
  });
}
