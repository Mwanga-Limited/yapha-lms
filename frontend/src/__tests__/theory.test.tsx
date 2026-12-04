import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ToastProvider } from '../ui';
import type { Content } from '../api';

const api = vi.fn();
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: (...a: unknown[]) => api(...a) }));
let user: Record<string, unknown> = { id: 't1', role: 'teacher' };
vi.mock('../auth', () => ({ useAuth: () => ({ user }), useTenant: () => ({ name: 'Acme', quiz: { passMark: 70, maxAttempts: 3, lockHours: 24 } }) }));
const { QuizView } = await import('../pages/student/QuizView');
const { Marking } = await import('../pages/Marking');
const { ContentBuilder } = await import('../pages/teacher/ContentBuilder');
const { ContentPreview } = await import('../components/ContentPreview');

beforeEach(() => { api.mockReset(); user = { id: 't1', role: 'teacher' }; });

const theoryQuiz = { id: 'q1', title: 'Cash book check', description: '', questions: [
  { id: 'a', type: 'single', prompt: '2 + 2 = ?', options: [{ id: 'x', text: '4' }, { id: 'y', text: '5' }] },
  { id: 'th', type: 'theory', prompt: 'Explain why a shop keeps a cash book.', options: [], marks: 8, wordLimit: 5 },
] };
const state = (over: object = {}) => ({ attemptsUsed: 0, attemptsLeft: 3, maxAttempts: 3, passMark: 70, lockedUntil: null, passed: false, score: null, pending: false, ...over });
const wrap = (el: React.ReactNode) => render(<ToastProvider><MemoryRouter>{el}</MemoryRouter></ToastProvider>);

describe('answering a theory question', () => {
  test('the learner writes an answer within the word limit; it is sent as text', async () => {
    api.mockImplementation(async (_e: string, action: string) => {
      if (action === 'quiz') return { quiz: theoryQuiz, state: state(), attempts: [] };
      return { result: { pending: true, score: null, passed: false, correct: 1, total: 1, questions: [] }, state: state({ pending: true, attemptsUsed: 1 }), progress: { total: 1, done: 0, percent: 0 }, certificate: null };
    });
    wrap(<QuizView courseId="c1" quizId="q1" onSubmitted={() => {}} />);
    expect(await screen.findByText('Written answer · 8 marks')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('4'));
    const box = screen.getByLabelText('Your answer to question 2');
    fireEvent.change(box, { target: { value: 'one two three four five six' } });
    expect(screen.getByText(/6 of 5 words. Shorten your answer to submit./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit answers' })).toBeDisabled();
    fireEvent.change(box, { target: { value: 'It tracks the cash.' } });
    expect(screen.getByText('4 of 5 words')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Submit answers' })); });
    expect(api).toHaveBeenCalledWith('learn', 'submitQuiz', { courseId: 'c1', quizId: 'q1', answers: { a: ['x'], th: 'It tracks the cash.' } });
  });

  test('while waiting for marking the learner is told, and cannot answer again', async () => {
    api.mockImplementation(async () => ({ quiz: theoryQuiz, state: state({ pending: true, attemptsUsed: 1, attemptsLeft: 2 }),
      attempts: [{ score: null, passed: false, pending: true, marks: null, markedAt: null, created_at: '2026-12-03T10:00:00Z' }] }));
    wrap(<QuizView courseId="c1" quizId="q1" onSubmitted={() => {}} />);
    expect(await screen.findByText('Waiting for marking')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Submit answers' })).toBeNull();
  });

  test("once marked, the learner sees the teacher's score and comment", async () => {
    api.mockImplementation(async () => ({ quiz: theoryQuiz, state: state({ passed: true, score: 78, attemptsUsed: 1, attemptsLeft: 0 }),
      attempts: [{ score: 78, passed: true, pending: false, marks: { th: { score: 6, max: 8, comment: 'Good. Add a second example.' } }, markedAt: '2026-12-03T12:00:00Z', created_at: '2026-12-03T10:00:00Z' }] }));
    wrap(<QuizView courseId="c1" quizId="q1" onSubmitted={() => {}} />);
    const fb = await screen.findByTestId('teacher-feedback');
    expect(fb).toHaveTextContent('6 of 8 marks');
    expect(fb).toHaveTextContent('Good. Add a second example.');
  });
});

describe('marking', () => {
  const row = { attemptId: 'at1', status: 'pending', submittedAt: '2026-12-03T10:00:00Z', markedAt: null, markedBy: null, score: null, passed: null, canMark: true,
    course: { id: 'c1', title: 'Bookkeeping', slug: 'bookkeeping' }, quiz: { id: 'q1', title: 'Cash book check' }, learner: { name: 'Amaka Obi', memberCode: 'ACME-000042' } };
  const detail = (over: object = {}) => ({ ...row, passMark: 70, auto: { correct: 1, total: 1 }, questions: [
    { id: 'th', number: 2, prompt: 'Explain why a shop keeps a cash book.', marks: 8, guide: 'Two examples.', wordLimit: null, answer: 'It tracks the cash.', words: 4, score: null, comment: '' },
  ], ...over });

  test('the teacher opens an answer, awards a score and leaves a comment', async () => {
    api.mockImplementation(async (_e: string, action: string) => (action === 'queue' ? { attempts: [row] } : action === 'get' ? detail() : { score: 77.78, passed: true }));
    wrap(<Marking />);
    fireEvent.click(await screen.findByRole('button', { name: 'Mark' }));
    const panel = await screen.findByTestId('marking-panel');
    expect(panel).toHaveTextContent('It tracks the cash.');
    expect(panel).toHaveTextContent('Marking guide: Two examples.');
    const score = within(panel).getByLabelText('Score (out of 8)');
    fireEvent.change(score, { target: { value: '9' } });
    expect(within(panel).getByText('This question is worth at most 8.')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Save marks' })).toBeDisabled();
    fireEvent.change(score, { target: { value: '6' } });
    fireEvent.change(within(panel).getByLabelText('Comment for the learner (optional)'), { target: { value: 'Good. Add a second example.' } });
    await act(async () => { fireEvent.click(within(panel).getByRole('button', { name: 'Save marks' })); });
    expect(api).toHaveBeenCalledWith('marking', 'mark', { attemptId: 'at1', marks: { th: { score: 6, comment: 'Good. Add a second example.' } } });
  });

  test('an Admin sees the same answers but cannot mark them', async () => {
    user = { id: 'a1', role: 'admin' };
    api.mockImplementation(async (_e: string, action: string) => (action === 'queue' ? { attempts: [{ ...row, canMark: false }] } : action === 'get' ? detail({ canMark: false }) : { stats: {}, daily: [] }));
    wrap(<Marking />);
    fireEvent.click(await screen.findByRole('button', { name: 'View' }));
    expect(await screen.findByText("Only the course's teacher can mark this answer.")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save marks' })).toBeNull();
  });
});

describe('writing a theory question', () => {
  const content = (): Content => ({ sections: [{ id: 's1', title: 'Basics', items: [
    { id: 'q1', kind: 'quiz', title: 'Check', description: '', questions: [{ id: 'qa', type: 'single', prompt: 'Why?', options: [{ id: 'o1', text: 'A' }, { id: 'o2', text: 'B' }], correct: ['o1'] }] },
  ] }], completion: { lessons: [], quizzes: [] } });

  test('choosing Theory replaces the options with marks, a word limit and a marking guide', () => {
    let latest = content();
    function Host() { const [c, setC] = useState(content()); latest = c; return <ContentBuilder value={c} onChange={(n) => { latest = n; setC(n); }} />; }
    render(<ToastProvider><MemoryRouter><Host /></MemoryRouter></ToastProvider>);
    fireEvent.click(screen.getByRole('button', { name: /Check/ }));
    fireEvent.change(screen.getByLabelText('Question type'), { target: { value: 'theory' } });
    expect(screen.queryByLabelText('Option 1')).toBeNull();
    fireEvent.change(screen.getByLabelText('Marks'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('Marking guide (only teachers and Admins see this)'), { target: { value: 'Two examples.' } });
    const q = (latest.sections[0].items[0] as { questions: { type: string; marks?: number; guide?: string; options: unknown[] }[] }).questions[0];
    expect(q).toMatchObject({ type: 'theory', marks: 10, guide: 'Two examples.', options: [] });
  });

  test('the reviewer sees a theory question with its marks and marking guide', () => {
    render(<ContentPreview content={{ sections: [{ id: 's1', title: 'Basics', items: [{ id: 'q1', kind: 'quiz', title: 'Check', description: '', questions: [
      { id: 'th', type: 'theory', prompt: 'Explain.', options: [], correct: [], marks: 8, guide: 'Two examples.', wordLimit: 200 },
    ] }] }], completion: { lessons: [], quizzes: [] } }} />);
    expect(screen.getByText('(written answer, 8 marks, up to 200 words)')).toBeInTheDocument();
    expect(screen.getByText('Marking guide: Two examples.')).toBeInTheDocument();
  });
});
