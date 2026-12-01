import type { ExportBundle, TrainingRecord } from '../types';
import { DEFAULT_GEN_OPTIONS, generateSession, type GeneratorOptions } from '../core/generator';
import { storage } from '../db';
import { download, readFile, store, toast, uid } from '../app-state';
import { navigate } from '../router';
import { STANDARD_COURT } from '../core/court';

export async function renderRecords(): Promise<string> {
  const records = await storage.listRecords();
  records.sort((a, b) => b.createdAt - a.createdAt);
  store.set({ records });

  const rows = records.length
    ? records.map((r) => recordRow(r)).join('')
    : `<div class="empty">暂无训练记录。点击下方"生成测试数据"创建一场 200 拍的合成训练。</div>`;

  return `
    <h2 class="page-title">训练记录</h2>
    <p class="page-sub">管理训练场次; 合成数据按真实物理模型生成, 含像素噪声、丢帧、时钟偏移与真值标注。</p>
    <div class="card">
      <h3>创建 / 导入</h3>
      <div class="pill-row">
        <button id="gen-default">生成默认测试数据(200拍)</button>
        <button class="secondary" id="gen-custom">自定义参数生成…</button>
        <button class="ghost" id="import-bundle">导入训练包(JSON)</button>
      </div>
      <div id="gen-panel" style="display:none; margin-top:16px;">
        <div class="grid grid-4">
          <div class="field"><label>拍数</label><input id="opt-shots" type="number" value="200" min="10" max="1000"></div>
          <div class="field"><label>帧率 FPS</label><input id="opt-fps" type="number" value="120"></div>
          <div class="field"><label>像素噪声 σ(px)</label><input id="opt-noise" type="number" step="0.05" value="0.15"></div>
          <div class="field"><label>丢帧率</label><input id="opt-drop" type="number" step="0.01" value="0.05"></div>
        </div>
        <button id="gen-confirm">确认生成</button>
      </div>
    </div>
    <div class="card">
      <h3>记录列表 (${records.length})</h3>
      <div class="scroll-x"><table>
        <thead><tr><th>名称</th><th>状态</th><th>球员</th><th>创建时间</th><th>操作</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
    </div>`;
}

function recordRow(r: TrainingRecord): string {
  const date = new Date(r.createdAt).toLocaleString('zh-CN', { hour12: false });
  const status = r.status === 'solved'
    ? '<span class="badge in">已解算</span>'
    : '<span class="badge warn">待解算</span>';
  return `<tr data-id="${r.id}">
    <td><b>${r.name}</b>${r.notes ? `<div class="muted" style="font-size:12px">${r.notes}</div>` : ''}</td>
    <td>${status}</td>
    <td class="muted">${r.playerIds.length} 人</td>
    <td class="muted">${date}</td>
    <td>
      <button class="sm secondary" data-act="open">打开</button>
      <button class="sm ghost" data-act="export">导出</button>
      <button class="sm danger" data-act="delete">删除</button>
    </td>
  </tr>`;
}

export async function bindRecords(): Promise<void> {
  document.getElementById('gen-default')?.addEventListener('click', () => generateAndSave(DEFAULT_GEN_OPTIONS, '默认合成训练'));
  document.getElementById('gen-custom')?.addEventListener('click', () => {
    const p = document.getElementById('gen-panel')!;
    p.style.display = p.style.display === 'none' ? 'block' : 'none';
  });
  document.getElementById('gen-confirm')?.addEventListener('click', () => {
    const opts: GeneratorOptions = {
      ...DEFAULT_GEN_OPTIONS,
      shots: Number((document.getElementById('opt-shots') as HTMLInputElement).value),
      fps: Number((document.getElementById('opt-fps') as HTMLInputElement).value),
      noisePx: Number((document.getElementById('opt-noise') as HTMLInputElement).value),
      dropRate: Number((document.getElementById('opt-drop') as HTMLInputElement).value),
    };
    generateAndSave(opts, `自定义 ${opts.shots}拍 σ${opts.noisePx}px`);
  });
  document.getElementById('import-bundle')?.addEventListener('click', importBundle);

  document.querySelector('tbody')?.addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest('button');
    const tr = (e.target as HTMLElement).closest('tr');
    if (!btn || !tr) return;
    const id = tr.dataset.id!;
    const act = btn.dataset.act;
    const records = await storage.listRecords();
    const rec = records.find((x) => x.id === id)!;
    if (act === 'open') {
      store.set({ activeRecordId: id });
      navigate(rec.status === 'solved' ? 'replay' : 'solve');
    } else if (act === 'export') {
      await exportRecord(rec);
    } else if (act === 'delete') {
      if (!confirm(`确认删除记录"${rec.name}"?`)) return;
      await storage.deleteRecord(id);
      toast('记录已删除');
      location.reload();
    }
  });
}

async function generateAndSave(opts: GeneratorOptions, label: string): Promise<void> {
  try {
    toast('正在生成物理真值与四路观测…');
    const gen = generateSession(opts);
    const recordId = uid('rec');
    const sessionId = uid('sess');
    gen.session.id = sessionId;
    gen.session.recordId = recordId;

    await storage.saveCourt(gen.court);
    await storage.savePlayers(gen.players);
    await storage.saveCalibrations(gen.calibrationRaw);
    await storage.saveSession(gen.session);

    const record: TrainingRecord = {
      id: recordId,
      name: `${label} #${opts.seed}`,
      courtId: gen.court.id,
      calibrationId: gen.calibrationRaw[0].id.split('-').slice(0, 2).join('-'),
      playerIds: gen.players.map((p) => p.id),
      status: 'raw',
      sessionId,
      notes: `真值: ${opts.shots}拍, 噪声σ=${opts.noisePx}px, 丢帧${opts.dropRate * 100}%, 时钟抖动±${opts.clockJitter * 1000}ms`,
      createdAt: Date.now(),
    };
    await storage.saveRecord(record);
    toast('生成完成, 已存入 IndexedDB');
    location.reload();
  } catch (err) {
    toast(err instanceof Error ? err.message : '生成失败', 'error');
  }
}

async function exportRecord(rec: TrainingRecord): Promise<void> {
  if (!rec.sessionId) return;
  const [session, court, calibrations, players] = await Promise.all([
    storage.getSession(rec.sessionId),
    (await storage.listCourts()).find((c) => c.id === rec.courtId) ?? STANDARD_COURT,
    storage.listCalibrations(),
    storage.listPlayers(),
  ]);
  const result = rec.resultId ? await storage.getResult(rec.resultId) : undefined;
  const bundle: ExportBundle = {
    format: 'tennis-3d-replay', version: 1, exportedAt: Date.now(),
    court, calibration: calibrations, players, record: rec, session, result,
  };
  download(`${rec.name.replace(/\s/g, '_')}.json`, JSON.stringify(bundle));
  toast('训练包已导出');
}

async function importBundle(): Promise<void> {
  try {
    const file = await readFile('.json');
    const bundle = JSON.parse(file.text) as ExportBundle;
    if (bundle.format !== 'tennis-3d-replay') throw new Error('文件格式不匹配');
    await storage.saveCourt(bundle.court);
    await storage.savePlayers(bundle.players);
    await storage.saveCalibrations(bundle.calibration);
    await storage.saveSession(bundle.session);
    if (bundle.result) await storage.saveResult(bundle.result);
    const rec: TrainingRecord = { ...bundle.record, id: uid('rec'), createdAt: Date.now() };
    await storage.saveRecord(rec);
    toast('训练包导入成功');
    location.reload();
  } catch (err) {
    toast(err instanceof Error ? err.message : '导入失败', 'error');
  }
}
