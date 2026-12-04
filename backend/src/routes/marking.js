// Marking theory answers. A quiz attempt with a written (theory) answer waits for marking: the course's teacher reads it,
// awards a score for each theory question (up to its marks) and can leave a comment for the learner. Only then does the
// attempt get its score and pass or fail. Teachers see their own courses' answers; Admins see every course's (to follow up).
import { z } from 'zod';
import { query, tx } from '../db.js';
import { actionEndpoint, id } from '../lib/actions.js';
import { audit } from '../lib/audit.js';
import { finalScore, isTheory, quizRules, findItem, wordCount } from '../lib/content.js';
import { fail, notFound } from '../lib/errors.js';
import { checkCompletion, loadCourseWithLive } from '../lib/learning.js';
import { emails } from '../lib/mailer.js';
import { notify } from '../lib/notify.js';
import { quizStateView } from './learn.js';

const ATTEMPT_SQL = `
  SELECT a.*, e.user_id AS learner_id, e.course_id, u.name AS learner_name, u.email AS learner_email, u.member_code,
         c.title AS course_title, c.slug AS course_slug, c.teacher_id, m.name AS marked_by_name
    FROM quiz_attempts a
    JOIN enrollments e ON e.id = a.enrollment_id
    JOIN users u ON u.id = e.user_id
    JOIN courses c ON c.id = e.course_id
    LEFT JOIN users m ON m.id = a.marked_by`;

/** Teachers reach their own courses' attempts; Admins reach every course in the organisation. */
function visibleTo(ctx, row) {
  if (!row) notFound('Answer');
  if (ctx.user.role !== 'admin' && row.teacher_id !== ctx.user.id) fail(403, 'You can only see answers in your own courses');
  return row;
}

async function quizOf(db, row) {
  const course = await loadCourseWithLive(db, row.course_id);
  const quiz = course?.live_content ? findItem(course.live_content, row.quiz_id, 'quiz') : null;
  return { course, quiz };
}

const listView = (r, quiz, ctx) => ({
  attemptId: r.id, status: r.status, submittedAt: r.created_at, markedAt: r.marked_at, markedBy: r.marked_by_name ?? null,
  score: r.score === null ? null : Number(r.score), passed: r.status === 'graded' ? r.passed : null,
  course: { id: r.course_id, title: r.course_title, slug: r.course_slug },
  quiz: { id: r.quiz_id, title: quiz?.title ?? 'Removed quiz' },
  learner: { name: r.learner_name, memberCode: r.member_code },
  canMark: r.status === 'pending' && r.teacher_id === ctx.user.id,
});

export const markingRoutes = actionEndpoint({
  /** "Waiting for marking" (status pending, oldest first) or recently marked answers. */
  queue: {
    auth: ['teacher', 'admin'],
    schema: z.object({ status: z.enum(['pending', 'graded']).default('pending'), courseId: id.optional() }),
    run: async (ctx) => {
      const params = [ctx.data.status];
      // marked = marked by a teacher (auto-marked attempts have no marked_at)
      let where = `a.status = $1 AND (a.status = 'pending' OR a.marked_at IS NOT NULL)`;
      if (ctx.user.role !== 'admin') { params.push(ctx.user.id); where += ` AND c.teacher_id = $${params.length}`; }
      if (ctx.data.courseId) { params.push(ctx.data.courseId); where += ` AND c.id = $${params.length}`; }
      const order = ctx.data.status === 'pending' ? 'a.created_at ASC' : 'a.marked_at DESC';
      const { rows } = await query(`${ATTEMPT_SQL} WHERE ${where} ORDER BY ${order} LIMIT 200`, params);
      const quizzes = new Map();
      const out = [];
      for (const r of rows) {
        if (!quizzes.has(r.course_id)) quizzes.set(r.course_id, (await loadCourseWithLive({ query }, r.course_id))?.live_content ?? null);
        out.push(listView(r, quizzes.get(r.course_id) ? findItem(quizzes.get(r.course_id), r.quiz_id, 'quiz') : null, ctx));
      }
      return { attempts: out, total: out.length };
    },
  },

  /** One attempt: each theory question with the learner's answer, its marks, the marking guide, and any marks given. */
  get: {
    auth: ['teacher', 'admin'],
    schema: z.object({ attemptId: id }),
    run: async (ctx) => {
      const { rows: [r] } = await query(`${ATTEMPT_SQL} WHERE a.id = $1`, [ctx.data.attemptId]);
      visibleTo(ctx, r);
      const { quiz } = await quizOf({ query }, r);
      if (!quiz) fail(409, 'This quiz is no longer in the course');
      const theory = quiz.questions.filter(isTheory);
      const autoTotal = quiz.questions.length - theory.length;
      return {
        ...listView(r, quiz, ctx),
        passMark: quizRules().passMark,
        auto: { correct: r.auto_correct ?? null, total: autoTotal },   // auto-marked questions: 1 point each
        questions: theory.map((q) => ({
          id: q.id, number: quiz.questions.indexOf(q) + 1, prompt: q.prompt, marks: q.marks, guide: q.guide, wordLimit: q.wordLimit,
          answer: typeof r.answers?.[q.id] === 'string' ? r.answers[q.id] : '', words: wordCount(r.answers?.[q.id]),
          score: r.marks?.[q.id]?.score ?? null, comment: r.marks?.[q.id]?.comment ?? '',
        })),
      };
    },
  },

  /**
   * The course's teacher marks an attempt: a score (0 up to the question's marks) and an optional comment for every theory
   * question. The attempt then gets its final score; passing can complete the course, and the last failed attempt locks the
   * quiz as usual. Audited as quiz.mark.
   */
  mark: {
    auth: ['teacher'],
    schema: z.object({
      attemptId: id,
      marks: z.record(z.string(), z.object({
        score: z.number().min(0, 'A score cannot be negative').multipleOf(0.5, 'Use whole or half marks'),
        comment: z.string().trim().max(2000, 'Keep the comment under 2,000 characters').default(''),
      })),
    }),
    run: async (ctx) => tx(async (db) => {
      const { rows: [r] } = await db.query(`${ATTEMPT_SQL} WHERE a.id = $1 FOR UPDATE OF a`, [ctx.data.attemptId]);
      if (!r) notFound('Answer');
      if (r.teacher_id !== ctx.user.id) fail(403, "Only the course's teacher can mark its answers");
      if (r.status !== 'pending') fail(409, 'This answer has already been marked');
      const { course, quiz } = await quizOf(db, r);
      if (!quiz) fail(409, 'This quiz is no longer in the course');

      const marks = {};
      for (const q of quiz.questions.filter(isTheory)) {
        const m = ctx.data.marks[q.id];
        const n = quiz.questions.indexOf(q) + 1;
        if (!m) fail(400, `Give a score for question ${n}`, { code: 'MARK_MISSING', questionId: q.id });
        if (m.score > q.marks) fail(400, `Question ${n} is worth at most ${q.marks} ${q.marks === 1 ? 'mark' : 'marks'}`, { code: 'MARK_TOO_HIGH', questionId: q.id });
        marks[q.id] = { score: m.score, max: q.marks, comment: m.comment };
      }
      const g = finalScore(quiz, r.auto_correct ?? 0, marks);

      await db.query(`UPDATE quiz_attempts SET status = 'graded', score = $2, passed = $3, marks = $4, marked_by = $5, marked_at = now() WHERE id = $1`,
        [r.id, g.score, g.passed, marks, ctx.user.id]);
      const { maxAttempts, lockHours } = quizRules();
      const { rows: [s] } = await db.query(`SELECT * FROM quiz_states WHERE enrollment_id = $1 AND quiz_id = $2 FOR UPDATE`, [r.enrollment_id, r.quiz_id]);
      const lockedUntil = !g.passed && s.attempts_used >= maxAttempts ? new Date(Date.now() + lockHours * 3600 * 1000) : null;
      const { rows: [ns] } = await db.query(
        `UPDATE quiz_states SET pending_attempt_id = NULL, locked_until = $3, passed_at = CASE WHEN $4 THEN now() ELSE passed_at END,
                best_score = greatest(coalesce(best_score, 0), $5), last_score = $5, updated_at = now()
          WHERE enrollment_id = $1 AND quiz_id = $2 RETURNING *`, [r.enrollment_id, r.quiz_id, lockedUntil, g.passed, g.score]);
      await audit(db, ctx, { action: 'quiz.mark', targetType: 'enrollment', targetId: r.enrollment_id,
        newValues: { attemptId: r.id, quizId: r.quiz_id, score: g.score, passed: g.passed, marks: Object.fromEntries(Object.entries(marks).map(([k, v]) => [k, v.score])) } });

      const state = quizStateView(ns);
      const commented = Object.values(marks).some((m) => m.comment);
      await notify(db, r.learner_id, { type: 'quiz', title: `Quiz marked: ${quiz.title}`,
        body: `You scored ${g.score}% (${g.passed ? 'passed' : 'not passed'}).${commented ? ' Your teacher left comments on your answers.' : ''}`, link: `/learn/${r.course_slug}?item=${r.quiz_id}` });
      const learner = { id: r.learner_id, name: r.learner_name, email: r.learner_email };
      ctx.after(() => emails.quizResult(learner, course, quiz, g.score, g.passed, state));

      let certificate = null;
      if (g.passed) {
        const { rows: [enrollment] } = await db.query(`SELECT * FROM enrollments WHERE id = $1 FOR UPDATE`, [r.enrollment_id]);
        certificate = await checkCompletion(db, ctx, enrollment, course);
      }
      return { score: g.score, passed: g.passed, earned: g.earned, total: g.total, certificate: certificate ? { code: certificate.code } : null };
    }),
  },
});
