// @vitest-environment jsdom
import { describe, expect, it, beforeAll, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { useApp } from '../src/app/store.ts';
import { generateSession } from '../src/sim/generate.ts';
import { reconstructSession } from '../src/core/pipeline.ts';
import type { SessionData } from '../src/app/types.ts';
import type { PathSample } from '../src/app/types.ts';

// Babylon needs WebGL, which jsdom lacks; stub the scene module so the replay
// page mounts and we can verify its DOM without a GPU.
vi.mock('../src/app/ReplayScene.ts', () => ({
  ReplayScene: class {
    setRally() {}
    setTime() {}
    setView() {}
    focusLanding() {}
    resetTarget() {}
    resize() {}
    dispose() {}
  },
}));

// IndexedDB is not in jsdom; the app should degrade gracefully.
vi.mock('../src/app/storage.ts', () => ({
  listSessions: async () => [],
  saveSession: async () => {},
  deleteSession: async () => {},
  exportSessionJson: () => '{}',
  importSessionJson: () => {
    throw new Error('n/a');
  },
}));

import { App } from '../src/app/App.tsx';

let session: SessionData;
let shots: ReturnType<typeof reconstructSession>['shots'];
let rallies: ReturnType<typeof reconstructSession>['rallies'];
let paths: Record<string, PathSample[]>;

beforeAll(() => {
  const gen = generateSession({ seed: 7, shots: 10 });
  session = gen.session;
  session.truths = gen.shots.map((g) => g.truth);
  const res = reconstructSession(session, { cameras: session.cameras.map((c) => c.camera) });
  shots = res.shots;
  rallies = res.rallies;
  paths = {};
  for (const r of rallies) {
    paths[r.id] = [];
    for (const shot of r.shots) {
      paths[r.id].push({ t: shot.startT, p: shot.hit!.p as [number, number, number], shotIndex: shot.index });
      paths[r.id].push({ t: shot.bounce.t, p: shot.bounce.p as [number, number, number], shotIndex: shot.index });
    }
  }
}, 120000);

function setSolved(page: Parameters<typeof useApp.setState>[0] extends never ? never : string) {
  useApp.setState({ session, cameras: session.cameras, shots, rallies, paths, page: page as never });
  useApp.getState().computeStats();
}

describe('app renders without crashing', () => {
  beforeEach(() => {
    useApp.setState({ page: 'records', session: null, shots: [], rallies: [], paths: {}, cameras: [] });
  });

  it('renders the shell and records page', async () => {
    render(<App />);
    expect(screen.getByText('落点重建回放')).toBeTruthy();
    // the page heading (h2) plus the nav item both say 训练记录
    await waitFor(() => expect(screen.getAllByText('训练记录').length).toBeGreaterThanOrEqual(1));
    expect(screen.getAllByText(/生成/).length).toBeGreaterThan(0);
  });

  it('renders all six pages via navigation', async () => {
    render(<App />);
    for (const label of ['相机标定', '轨迹解算', '落点回放', '球员统计', '设置']) {
      screen.getAllByText(label)[0].click();
      await waitFor(() => expect(screen.getAllByText(label).length).toBeGreaterThan(0));
    }
  });

  it('renders the solve page with a reconstructed session', async () => {
    setSolved('solve');
    render(<App />);
    await waitFor(() => expect(screen.getAllByText('解算拍数').length).toBeGreaterThan(0));
    expect(screen.getAllByText(/界内|出界/).length).toBeGreaterThan(0);
  });

  it('renders the stats page with a reconstructed session', async () => {
    setSolved('stats');
    render(<App />);
    await waitFor(() => expect(screen.getAllByText('落点热力图').length).toBeGreaterThan(0));
    expect(screen.getAllByText(/落点误差 vs 真值/).length).toBeGreaterThan(0);
  });

  it('renders the replay page with reconstructed paths', async () => {
    setSolved('replay');
    render(<App />);
    await waitFor(() => expect(screen.getAllByText('回合列表').length).toBeGreaterThan(0));
    expect(screen.getAllByText(/压线特写/).length).toBeGreaterThan(0);
  });
});
