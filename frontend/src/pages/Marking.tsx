import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { AdminNav } from './admin/Dashboard';
import { Alert, Button, Empty, ErrorState, Field, Loading, Tabs, TextArea, fmtDateTime, useAction, useDocumentTitle, useLoad } from '../ui';

/** One quiz attempt in the marking lists. */
export interface MarkingRow {
  attemptId: string; status: 'pending' | 'graded'; submittedAt: string; markedAt: string | null; markedBy: string | null;
  score: number | null; passed: boolean | null; canMark: boolean;
  course: { id: string; title: string; slug: string }; quiz: { id: string; title: string }; learner: { name: string; memberCode: string };
}
interface MarkingDetail extends MarkingRow {
  passMark: number;
  auto: { correct: number | null; total: number };
  questions: { id: string; number: number; prompt: string; marks: number; guide: string; wordLimit: number | null; answer: string; words: number; score: number | null; comment: string }[];
}

/** Score and comment boxes for each theory answer; read-only unless this teacher can mark it. */
function AttemptPanel({ attemptId, onMarked }: { attemptId: string; onMarked: () => void }) {
  const { data: d, error, loading, reload } = useLoad(() => api<MarkingDetail>('marking', 'get', { attemptId }), [attemptId]);
  const [form, setForm] = useState<Record<string, { score: string; comment: string }>>({});
  const { busy, run } = useAction();
  if (loading && !d) return <Loading />;
  if (error || !d) return <ErrorState error={error} onRetry={reload} />;

  const value = (qid: string) => form[qid] ?? { score: '', comment: '' };
  const set = (qid: string, patch: Partial<{ score: string; comment: string }>) => setForm((f) => ({ ...f, [qid]: { ...value(qid), ...patch } }));
  const problem = (q: MarkingDetail['questions'][number]) => {
    const raw = value(q.id).score;
    if (raw === '') return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return 'Enter 0 or more.';
    if (n > q.marks) return `This question is worth at most ${q.marks}.`;
    if (Math.round(n * 2) !== n * 2) return 'Use whole or half marks.';
    return null;
  };
  const ready = d.questions.every((q) => value(q.id).score !== '' && !problem(q));
  const save = () => run(async () => {
    const marks = Object.fromEntries(d.questions.map((q) => [q.id, { score: Number(value(q.id).score), comment: value(q.id).comment }]));
    await api('marking', 'mark', { attemptId, marks });
    onMarked();
  }, 'Marks saved. The learner can see their score and your comments.');

  return (
    <section className="panel marking-panel" data-testid="marking-panel">
      <div className="marking-head">
        <div>
          <h2>{d.learner.name} <span className="muted small">{d.learner.memberCode}</span></h2>
          <p className="muted small">{d.quiz.title} · <Link to={`/courses/${d.course.slug}`}>{d.course.title}</Link> · submitted {fmtDateTime(d.submittedAt)}</p>
        </div>
        {d.status === 'graded'
          ? <span className={`badge ${d.passed ? 'badge-published' : 'badge-rejected'}`}>{d.score}% · {d.passed ? 'passed' : 'not passed'}</span>
          : <span className="badge badge-in_review">Waiting for marking</span>}
      </div>
      {d.auto.total > 0 && (
        <p className="small">Auto-marked questions: <strong>{d.auto.correct ?? 0} of {d.auto.total}</strong> correct (1 mark each). Pass mark {d.passMark}%.</p>
      )}
      {d.status === 'pending' && !d.canMark && <Alert tone="info">Only the course's teacher can mark this answer.</Alert>}

      {d.questions.map((q) => (
        <div key={q.id} className="marking-question">
          <p className="small muted">Question {q.number} · {q.marks} {q.marks === 1 ? 'mark' : 'marks'}{q.wordLimit ? ` · limit ${q.wordLimit} words` : ''}</p>
          <p className="marking-prompt">{q.prompt}</p>
          <blockquote className="marking-answer">{q.answer || <em className="muted">No answer written.</em>}</blockquote>
          <p className="small muted">{q.words} words</p>
          {q.guide && <p className="small marking-guide"><strong>Marking guide:</strong> {q.guide}</p>}
          {d.status === 'graded' ? (
            <div className="marked">
              <p><strong>{q.score} of {q.marks}</strong></p>
              {q.comment && <p className="feedback-comment">{q.comment}</p>}
            </div>
          ) : d.canMark ? (
            <div className="row-gap mark-inputs">
              <Field label={`Score (out of ${q.marks})`} type="number" min={0} max={q.marks} step={0.5} inputMode="decimal"
                value={value(q.id).score} onChange={(e) => set(q.id, { score: e.target.value })} error={problem(q) ?? undefined} />
              <TextArea label="Comment for the learner (optional)" rows={2} placeholder="What was good, and what to improve"
                value={value(q.id).comment} onChange={(e) => set(q.id, { comment: e.target.value })} />
            </div>
          ) : null}
        </div>
      ))}

      {d.status === 'graded' && d.markedBy && <p className="muted small">Marked by {d.markedBy} on {fmtDateTime(d.markedAt)}.</p>}
      {d.status === 'pending' && d.canMark && (
        <div className="row-gap"><Button busy={busy} disabled={!ready} onClick={() => void save()}>Save marks</Button>
          {!ready && <span className="muted small">Give a score for every answer.</span>}</div>
      )}
    </section>
  );
}

/** Theory answers: "Waiting for marking" and recently marked, for the course's teacher (who marks) and Admins (who follow up). */
export function Marking() {
  useDocumentTitle('Marking');
  const { user } = useAuth();
  const [tab, setTab] = useState<'pending' | 'graded'>('pending');
  const [open, setOpen] = useState<string | null>(null);
  const { data, error, loading, reload } = useLoad(() => api<{ attempts: MarkingRow[] }>('marking', 'queue', { status: tab }), [tab]);
  return (
    <div className="wrap page">
      {user?.role === 'admin' && <AdminNav />}
      <div className="page-head">
        <h1>Marking</h1>
        <p className="lede">{user?.role === 'admin'
          ? 'Written answers in every course. Each course’s teacher marks its answers.'
          : 'Written answers from your courses. Award a score and leave a comment; the learner sees both.'}</p>
      </div>
      <Tabs tabs={[{ id: 'pending', label: 'Waiting for marking' }, { id: 'graded', label: 'Marked' }]} value={tab} onChange={(t) => { setTab(t); setOpen(null); }} />
      {loading && !data ? <Loading /> : error ? <ErrorState error={error} onRetry={reload} /> : !data!.attempts.length ? (
        <Empty title={tab === 'pending' ? 'Nothing waiting for marking' : 'No marked answers yet'}>
          {tab === 'pending' ? 'When a learner submits a quiz with a written answer, it appears here.' : 'Answers you mark appear here.'}
        </Empty>
      ) : (
        <div className="marking-list">
          <table className="table">
            <thead><tr><th>Learner</th><th>Quiz</th><th>Course</th><th>{tab === 'pending' ? 'Submitted' : 'Score'}</th><th /></tr></thead>
            <tbody>{data!.attempts.map((a) => (
              <tr key={a.attemptId} className={open === a.attemptId ? 'row-open' : ''}>
                <td>{a.learner.name}</td><td>{a.quiz.title}</td><td>{a.course.title}</td>
                <td>{tab === 'pending' ? fmtDateTime(a.submittedAt) : `${a.score}%${a.passed ? ' · passed' : ''}`}</td>
                <td><Button small variant="secondary" onClick={() => setOpen(open === a.attemptId ? null : a.attemptId)}>
                  {open === a.attemptId ? 'Close' : a.canMark ? 'Mark' : 'View'}</Button></td>
              </tr>
            ))}</tbody>
          </table>
          {open && <AttemptPanel key={open} attemptId={open} onMarked={() => { setOpen(null); void reload(); }} />}
        </div>
      )}
    </div>
  );
}
