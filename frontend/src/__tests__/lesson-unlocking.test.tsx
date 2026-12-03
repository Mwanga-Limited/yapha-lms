import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ToastProvider } from '../ui';
import { ItemUnlockField, describeItemUnlock } from '../components/UnlockSetting';
import { ContentPreview } from '../components/ContentPreview';

const api = vi.fn();
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: (...a: unknown[]) => api(...a) }));
const { Player } = await import('../pages/student/Player');

beforeEach(() => { api.mockReset(); });

describe("a lesson's or quiz's own unlock time", () => {
  test('is described in plain words', () => {
    expect(describeItemUnlock(null)).toBeNull();
    expect(describeItemUnlock({ afterHours: 72 })).toBe('Opens 3 days after enrolling');
    expect(describeItemUnlock({ afterHours: 5 })).toBe('Opens 5 hours after enrolling');
    expect(describeItemUnlock({ at: '2027-01-15T08:00:00.000Z' })).toMatch(/^Opens .*2027/);
  });

  test('the editor sends nothing, a delay after enrolling, or a date and time', () => {
    const seen: unknown[] = [];
    function Host() {
      const [v, setV] = useState<{ afterHours: number } | { at: string } | null>(null);
      return <ItemUnlockField name="u" value={v} onChange={(u) => { seen.push(u); setV(u); }} />;
    }
    render(<Host />);
    fireEvent.click(screen.getByLabelText('A set time after enrolling'));
    expect(seen.at(-1)).toEqual({ afterHours: 24 });   // starts at 1 day
    fireEvent.change(screen.getByLabelText('Opens after'), { target: { value: '36' } });
    fireEvent.change(screen.getByLabelText('Opens after unit'), { target: { value: 'hours' } });
    expect(seen.at(-1)).toEqual({ afterHours: 36 });

    fireEvent.click(screen.getByLabelText('On a date and time'));
    expect(screen.getByText('Choose a date and time.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Opens on'), { target: { value: '2027-01-15T09:00' } });
    expect(seen.at(-1)).toEqual({ at: new Date('2027-01-15T09:00').toISOString() });   // the viewer's local time, sent as UTC

    fireEvent.click(screen.getByLabelText('With its section'));
    expect(seen.at(-1)).toBeNull();
  });

  test('the reviewer sees each timed item in the course preview', () => {
    render(<ContentPreview content={{
      sections: [{ id: 's1', title: 'Week one', items: [
        { id: 't1', kind: 'lesson', title: 'Day three', type: 'text', body: '', videoUrl: '', fileId: null, fileName: '', preview: false, durationMin: null, unlock: { afterHours: 72 } },
      ] }],
      completion: { lessons: ['t1'], quizzes: [] },
    }} />);
    expect(screen.getByText('Opens 3 days after enrolling')).toBeInTheDocument();
  });
});

describe('timed items in the course player', () => {
  const opensAt = '2027-01-15T08:00:00.000Z';
  beforeEach(() => {
    api.mockImplementation(async (_e: string, action: string) => {
      if (action === 'player') return {
        course: { id: 'c1', slug: 'algebra', title: 'Algebra', teacherName: 'Tunde', status: 'published' },
        outline: [{ id: 's1', title: 'Week one', locked: null, items: [
          { id: 't1', kind: 'lesson', title: 'Start here', type: 'text', required: true, done: false, locked: false, opensAt: null },
          { id: 'q1', kind: 'quiz', title: 'Weekly quiz', required: true, done: false, locked: true, opensAt },
        ] }],
        progress: { total: 2, done: 0, percent: 0 }, resumeItemId: null, completedAt: null, certificate: null, unlock: { afterHours: null, enrolledAt: '' },
      };
      if (action === 'lesson') return { lesson: { id: 't1', title: 'Start here', type: 'text', body: 'Hello.', videoUrl: null, fileUrl: null, fileName: null, durationMin: 1 }, completed: false, positionSec: 0, watch: null };
      throw new Error(action);
    });
  });
  const open = (item?: string) => render(
    <ToastProvider><MemoryRouter initialEntries={[`/learn/algebra${item ? `?item=${item}` : ''}`]}><Routes><Route path="/learn/:courseRef" element={<Player />} /></Routes></MemoryRouter></ToastProvider>,
  );

  test('the contents list shows when a timed item opens', async () => {
    open();
    expect(await screen.findByText(/Quiz · required · opens /)).toBeInTheDocument();
  });

  test('opening it early explains when it opens, without loading it', async () => {
    open('q1');
    expect(await screen.findByText('This quiz opens soon')).toBeInTheDocument();
    expect(screen.getByTestId('locked-panel')).toHaveTextContent('You can carry on with the rest of the section until then.');
    expect(api).not.toHaveBeenCalledWith('learn', 'quiz', expect.anything());
  });
});
