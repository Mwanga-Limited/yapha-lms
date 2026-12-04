import { useEffect, useState } from 'react';
import { api, type Progress, type QuizState } from '../../api';
import { Alert, Button, Loading, fmtDateTime, useAction, useLoad } from '../../ui';

interface LearnerQuestion {
  id: string; type: 'single' | 'multi' | 'truefalse' | 'theory'; prompt: string; options: { id: string; text: string }[];
  marks?: number; wordLimit?: number | null;   // theory questions only
}
/** The teacher's marks for one theory question (after marking). */
interface Mark { score: number; max: number; comment: string }
interface Attempt { score: number | null; passed: boolean; pending: boolean; marks: Record<string, Mark> | null; markedAt: string | null; created_at: string }
interface QuizData { quiz: { id: string; title: string; description: string; questions: LearnerQuestion[] }; state: QuizState; attempts: Attempt[] }
/** pending: the quiz has a theory answer, so the score comes when the teacher marks it. */
interface Result { score: number | null; passed: boolean; pending?: boolean; correct: number; total: number; questions: { questionId: string; correct: boolean }[] }
export interface QuizSubmitted { state: QuizState; progress: Progress; certificate: { code: string } | null; result: Result }

function Countdown({ until }: { until: string }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);
  const ms = new Date(until).getTime() - now;
  const h = Math.max(0, Math.floor(ms / 3600e3)), m = Math.max(0, Math.floor((ms % 3600e3) / 60e3));
  return <>{h} h {m} min</>;
}

export const wordCount = (t: string) => (t.trim().match(/\S+/g) ?? []).length;

/** The teacher's scores and comments on the learner's latest marked attempt. */
function Feedback({ attempt, questions }: { attempt: Attempt; questions: LearnerQuestion[] }) {
  const marked = questions.filter((q) => attempt.marks?.[q.id]);
  if (!marked.length) return null;
  return (
    <div className="panel teacher-feedback" data-testid="teacher-feedback">
      <h3>Your teacher's marks</h3>
      {marked.map((q) => {
        const m = attempt.marks![q.id];
        return (
          <div key={q.id} className="feedback-item">
            <p className="small muted">Question {questions.indexOf(q) + 1}: {q.prompt}</p>
            <p><strong>{m.score} of {m.max} {m.max === 1 ? 'mark' : 'marks'}</strong></p>
            {m.comment && <blockquote className="feedback-comment">{m.comment}</blockquote>}
          </div>
        );
      })}
    </div>
  );
}

export function QuizView({ courseId, quizId, onSubmitted }: { courseId: string; quizId: string; onSubmitted: (r: QuizSubmitted) => void }) {
  const { data, loading, error, reload } = useLoad(() => api<QuizData>('learn', 'quiz', { courseId, quizId }), [courseId, quizId]);
  const [answers, setAnswers] = useState<Record<string, string[] | string>>({});
  const [result, setResult] = useState<Result | null>(null);
  const { busy, run } = useAction();
  useEffect(() => { setAnswers({}); setResult(null); }, [quizId]);

  if (loading && !data) return <Loading />;
  if (error || !data) return <Alert tone="error">This quiz could not be loaded. <button className="link-btn" onClick={reload}>Try again</button></Alert>;
  const { quiz, state, attempts } = data;
  const locked = !!state.lockedUntil;
  const canAttempt = !state.passed && !locked && !state.pending && state.attemptsLeft > 0;
  const isAnswered = (q: LearnerQuestion) => {
    const a = answers[q.id];
    return q.type === 'theory' ? typeof a === 'string' && a.trim() !== '' : Array.isArray(a) && a.length > 0;
  };
  const tooLong = (q: LearnerQuestion) => q.type === 'theory' && !!q.wordLimit && wordCount(String(answers[q.id] ?? '')) > q.wordLimit;
  const answered = quiz.questions.filter(isAnswered).length;
  const anyTooLong = quiz.questions.some(tooLong);
  const lastMarked = attempts.find((a) => a.marks);
  const verdict = (qid: string) => result?.questions.find((x) => x.questionId === qid)?.correct;

  const pick = (q: LearnerQuestion, optionId: string, checked: boolean) => {
    if (result) setResult(null);
    setAnswers((a) => {
      const cur = Array.isArray(a[q.id]) ? (a[q.id] as string[]) : [];
      return { ...a, [q.id]: q.type === 'multi' ? (checked ? [...cur, optionId] : cur.filter((x) => x !== optionId)) : [optionId] };
    });
  };

  const submit = async () => {
    const r = await run(() => api<QuizSubmitted>('learn', 'submitQuiz', { courseId, quizId, answers }));
    if (!r) { void reload(); return; }
    setResult(r.result);
    onSubmitted(r);
    await reload();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <article className="quiz">
      {quiz.description && <p className="lede">{quiz.description}</p>}
      <div className="quiz-rules">
        <span>Pass mark <strong>{state.passMark}%</strong></span>
        <span>{state.passed ? 'Passed' : `${state.attemptsLeft} of ${state.maxAttempts} attempts left`}</span>
        {state.score != null && <span>Your score <strong>{state.score}%</strong></span>}
      </div>

      {state.pending && (
        <Alert tone="info" title="Waiting for marking">
          Your teacher will read your written answers and mark them. You'll get your score and any comments here, and a notification.
        </Alert>
      )}
      {result && !result.pending && (
        <Alert tone={result.passed ? 'ok' : 'warn'} title={result.passed ? `Passed with ${result.score}%` : `You scored ${result.score}%`}>
          {result.correct} of {result.total} correct.{' '}
          {!result.passed && (locked ? `You have used all ${state.maxAttempts} attempts.` : `You need ${state.passMark}% to pass. Review the questions marked below and try again.`)}
        </Alert>
      )}
      {state.passed && !result && <Alert tone="ok" title="You passed this quiz">You scored {state.score}%.</Alert>}
      {lastMarked && <Feedback attempt={lastMarked} questions={quiz.questions} />}
      {locked && (
        <Alert tone="warn" title="This quiz is locked for now">
          You used all {state.maxAttempts} attempts. It unlocks in <Countdown until={state.lockedUntil!} /> ({fmtDateTime(state.lockedUntil)}), then you get {state.maxAttempts} more.
          Your teacher can also reset your attempts.
        </Alert>
      )}

      {canAttempt && (
        <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <ol className="questions">
            {quiz.questions.map((q) => {
              const v = verdict(q.id);
              return (
                <li key={q.id} className={`question ${v === true ? 'q-right' : v === false ? 'q-wrong' : ''}`}>
                  <fieldset>
                    <legend>
                      {q.prompt}{q.type === 'multi' && <span className="muted small"> Choose all that apply.</span>}
                      {q.type === 'theory' && <span className="badge badge-draft theory-badge">Written answer · {q.marks} {q.marks === 1 ? 'mark' : 'marks'}</span>}
                    </legend>
                    {q.type === 'theory' && (
                      <div className="theory-answer">
                        <textarea aria-label={`Your answer to question ${quiz.questions.indexOf(q) + 1}`} rows={6} placeholder="Write your answer here"
                          value={String(answers[q.id] ?? '')} aria-invalid={tooLong(q) || undefined}
                          onChange={(e) => setAnswers((a) => ({ ...a, [q.id]: e.target.value }))} />
                        <small className={tooLong(q) ? 'field-error' : 'muted'}>
                          {wordCount(String(answers[q.id] ?? ''))}{q.wordLimit ? ` of ${q.wordLimit}` : ''} words{tooLong(q) ? '. Shorten your answer to submit.' : ''}
                        </small>
                      </div>
                    )}
                    {q.options.map((o) => (
                      <label key={o.id} className="option">
                        <input type={q.type === 'multi' ? 'checkbox' : 'radio'} name={q.id} checked={(answers[q.id] ?? []).includes(o.id)}
                          onChange={(e) => pick(q, o.id, e.target.checked)} />
                        <span>{o.text}</span>
                      </label>
                    ))}
                    {v === false && <small className="field-error">Not quite.</small>}
                    {v === true && <small className="ok-text">Correct.</small>}
                  </fieldset>
                </li>
              );
            })}
          </ol>
          <div className="quiz-submit">
            <span className="muted">{answered} of {quiz.questions.length} answered</span>
            <Button type="submit" busy={busy} disabled={answered < quiz.questions.length || anyTooLong}>Submit answers</Button>
          </div>
        </form>
      )}

      {attempts.length > 0 && (
        <details className="attempts">
          <summary>Your attempts ({attempts.length})</summary>
          <ul>{attempts.map((a, i) => <li key={i}>{fmtDateTime(a.created_at)}: {a.pending ? 'waiting for marking' : `${a.score}%${a.passed ? ' (passed)' : ''}`}</li>)}</ul>
        </details>
      )}
    </article>
  );
}
