import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ToastProvider } from '../ui';
import type { Content } from '../api';
import { ModuleUnlockField, type ModuleUnlock, delayProblem, describeDelay, describeModuleUnlock } from '../components/UnlockSetting';
import { ContentPreview } from '../components/ContentPreview';

const api = vi.fn();
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: (...a: unknown[]) => api(...a) }));
vi.mock('../auth', () => ({ useAuth: () => ({ user: { id: 's1', role: 'student', emailVerified: true } }), useTenant: () => ({ slug: 'acme' }) }));
const { Player } = await import('../pages/student/Player');
const { ContentBuilder } = await import('../pages/teacher/ContentBuilder');

const lesson = (id: string, title: string, extra = {}) => ({ id, kind: 'lesson', title, type: 'text', required: true, done: false, locked: false, ...extra });
const playerData = (outline: unknown[]) => ({
  course: { id: 'c1', slug: 'algebra', title: 'Algebra', teacherName: 'Tunde', status: 'published' }, outline,
  progress: { total: 3, done: 0, percent: 0 }, resumeItemId: null, completedAt: null, certificate: null,
});
const openPlayer = (item?: string) => render(
  <ToastProvider><MemoryRouter initialEntries={[`/learn/algebra${item ? `?item=${item}` : ''}`]}><Routes><Route path="/learn/:courseRef" element={<Player />} /></Routes></MemoryRouter></ToastProvider>,
);
const textLesson = (id: string) => ({ lesson: { id, title: id, type: 'text', body: 'Hello.', videoUrl: null, fileUrl: null, fileName: null, durationMin: 1 }, completed: false, positionSec: 0, watch: null });

beforeEach(() => { api.mockReset(); });

describe("a module's opening time", () => {
  test('is described in plain words', () => {
    expect(describeDelay(48)).toBe('2 days');
    expect(describeDelay(36)).toBe('36 hours');
    expect(describeModuleUnlock(null)).toBeNull();
    expect(describeModuleUnlock({ afterHours: 72 })).toBe('This module opens 3 days after enrolling');
    expect(describeModuleUnlock({ at: '2027-01-15T08:00:00.000Z' })).toMatch(/^This module opens at .*2027/);
    expect(delayProblem('1.5', 'hours')).toMatch(/whole number/);
    expect(delayProblem('366', 'days')).toMatch(/under a year/);
    expect(delayProblem('2', 'days')).toBeNull();
  });

  test('the field sends nothing, a delay after enrolling, or a date and time', () => {
    const seen: (ModuleUnlock | null)[] = [];
    function Host() { const [v, setV] = useState<ModuleUnlock | null>(null); return <ModuleUnlockField name="m" value={v} onChange={(u) => { seen.push(u); setV(u); }} />; }
    render(<Host />);
    fireEvent.click(screen.getByLabelText('Unlocks after a set time after enrolling'));
    expect(seen.at(-1)).toEqual({ afterHours: 24 });   // starts at 1 day
    fireEvent.change(screen.getByLabelText('Unlocks after'), { target: { value: '3' } });
    expect(seen.at(-1)).toEqual({ afterHours: 72 });
    fireEvent.change(screen.getByLabelText('Unlocks after'), { target: { value: '0' } });
    expect(screen.getByText(/whole number of days/)).toBeInTheDocument();
    expect(seen.at(-1)).toEqual({ afterHours: 72 });   // invalid input isn't sent
    fireEvent.click(screen.getByLabelText('Unlocks after a set time or date'));
    fireEvent.change(screen.getByLabelText('Unlocks on'), { target: { value: '2027-01-15T09:00' } });
    expect(seen.at(-1)).toEqual({ at: new Date('2027-01-15T09:00').toISOString() });
    fireEvent.click(screen.getByLabelText('No set time'));
    expect(seen.at(-1)).toBeNull();
  });

  test('the teacher sets it under each module title in the editor', () => {
    let latest: Content = { sections: [{ id: 's1', title: 'Week one', items: [] }, { id: 's2', title: 'Week two', items: [] }], completion: { lessons: [], quizzes: [] } };
    function Host() { const [c, setC] = useState(latest); return <ContentBuilder value={c} onChange={(n) => { latest = n; setC(n); }} />; }
    render(<ToastProvider><MemoryRouter><Host /></MemoryRouter></ToastProvider>);
    expect(screen.getByText('No set unlock time')).toBeInTheDocument();   // module 1 has no previous module
    fireEvent.click(screen.getByText('Complete the previous module to open this module'));
    fireEvent.click(screen.getAllByLabelText('Unlocks after a set time after enrolling')[1]);
    fireEvent.change(screen.getByLabelText('Unlocks after'), { target: { value: '5' } });
    expect(latest.sections[1].unlock).toEqual({ afterHours: 120 });
    expect(latest.sections[0].unlock ?? null).toBeNull();
    expect(screen.getByText('This module opens 5 days after enrolling')).toBeInTheDocument();
  });

  test('the reviewer sees each module time in the course preview', () => {
    render(<ContentPreview content={{ sections: [{ id: 's1', title: 'Week two', items: [], unlock: { afterHours: 72 } }], completion: { lessons: [], quizzes: [] } }} />);
    expect(screen.getByText('This module opens 3 days after enrolling')).toBeInTheDocument();
  });
});

describe('locked modules in the course player', () => {
  test('a module locked until the one before it is complete shows why, and its lessons are not loaded', async () => {
    api.mockImplementation(async (_e: string, action: string, data: { lessonId?: string }) => {
      if (action === 'player') return playerData([
        { id: 's1', title: 'Basics', locked: null, items: [lesson('t1', 'Read me')] },
        { id: 's2', title: 'Watch', locked: { reason: 'completion', opensAt: null, after: 'Basics' }, items: [lesson('t2', 'Next lesson', { locked: true })] },
      ]);
      if (action === 'lesson') return textLesson(data.lessonId!);
      throw new Error(action);
    });
    openPlayer('t2');
    expect(await screen.findByTestId('locked-panel')).toHaveTextContent('Complete the previous module to open this module (“Basics”).');
    expect(screen.getByText('Complete the previous module to open this module')).toBeInTheDocument();
    expect(api).not.toHaveBeenCalledWith('learn', 'lesson', expect.anything());
  });

  test('the player starts at the first open lesson', async () => {
    api.mockImplementation(async (_e: string, action: string, data: { lessonId?: string }) => {
      if (action === 'player') return playerData([
        { id: 's1', title: 'Basics', locked: null, items: [lesson('t1', 'Read me')] },
        { id: 's2', title: 'Watch', locked: { reason: 'completion', opensAt: null, after: 'Basics' }, items: [lesson('t2', 'Next lesson', { locked: true })] },
      ]);
      if (action === 'lesson') return textLesson(data.lessonId!);
      throw new Error(action);
    });
    openPlayer();
    expect(await screen.findByText('Hello.')).toBeInTheDocument();
    expect(api).toHaveBeenCalledWith('learn', 'lesson', { courseId: 'c1', lessonId: 't1' });
  });

  test('a module waiting for its time says when it opens', async () => {
    api.mockImplementation(async (_e: string, action: string, data: { lessonId?: string }) => {
      if (action === 'player') return playerData([
        { id: 's1', title: 'Basics', locked: null, items: [lesson('t1', 'Read me', { done: true })] },
        { id: 's2', title: 'Week two', locked: { reason: 'time', opensAt: '2027-01-15T08:00:00.000Z', after: null }, items: [lesson('t2', 'Next', { locked: true })] },
      ]);
      if (action === 'lesson') return textLesson(data.lessonId!);
      throw new Error(action);
    });
    openPlayer('t2');
    expect(await screen.findByText(/^This module opens at .*2027/, { selector: 'h2' })).toBeInTheDocument();
    expect(screen.getByText(/^This module opens at /, { selector: ':not(h2)' })).toBeInTheDocument();
  });
});
