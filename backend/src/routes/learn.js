import { z } from 'zod';
import { query, tx } from '../db.js';
import { actionEndpoint, id } from '../lib/actions.js';
import { audit } from '../lib/audit.js';
import {
  computeProgress, quizRules, findItem, gradeQuiz, isTheory, learnerQuiz, outlineOf, wordCount,
} from '../lib/content.js';
import { fail, notFound } from '../lib/errors.js';
import { activeEnrollment, checkCompletion, learnerState, loadCourseWithLive } from '../lib/learning.js';
import { emails } from '../lib/mailer.js';
import { notify } from '../lib/notify.js';
import { requireUnlocked, sectionAccess, unlockOf } from '../lib/unlock.js';
import { findReferrer } from '../lib/referrals.js';
import { courseMeta, courseRef, lessonPayload } from './courses.js';

const itemRef = z.string().trim().min(1).max(64);

/** EN-02: only an enrolled learner can open lessons or quizzes. */
async function requireEnrollment(db, ctx, courseId, lock = false) {
  const course = await loadCourseWithLive(db, courseId);
  if (!course || !course.live_content) notFound('Course');
  const enrollment = await activeEnrollment(db, ctx.user.id, course.id, lock);
  if (!enrollment) fail(403, 'Enrol in this course to open its lessons and quizzes', { code: 'NOT_ENROLLED' });
  return { course, enrollment };
}

/**
 * A quiz with a theory question: the attempt waits for the course's teacher to mark it (see routes/marking.js). It counts as an
 * attempt now; its score, pass or fail (and any lock after the last failed attempt) come when it is marked.
 */
async function submitForMarking(db, ctx, { course, enrollment, quiz, used, autoCorrect }) {
  const { rows: [a] } = await db.query(
    `INSERT INTO quiz_attempts (enrollment_id, quiz_id, score, passed, answers, status, auto_correct) VALUES ($1,$2,NULL,false,$3,'pending',$4) RETURNING id`,
    [enrollment.id, quiz.id, ctx.data.answers, autoCorrect]);
  const { rows: [ns] } = await db.query(
    `UPDATE quiz_states SET attempts_used = $3, locked_until = NULL, pending_attempt_id = $4, updated_at = now()
      WHERE enrollment_id = $1 AND quiz_id = $2 RETURNING *`, [enrollment.id, quiz.id, used, a.id]);
  await audit(db, ctx, { action: 'quiz.attempt', targetType: 'enrollment', targetId: enrollment.id,
    newValues: { quizId: quiz.id, attempt: used, pending: true, attemptId: a.id } });
  await notify(db, ctx.user.id, { type: 'quiz', title: `Submitted for marking: ${quiz.title}`,
    body: 'Your teacher will mark your written answers. You will see your score and their comments here.', link: `/learn/${course.slug}` });
  await notify(db, course.teacher_id, { type: 'marking', title: `Waiting for marking: ${quiz.title}`,
    body: `${ctx.user.name} submitted written answers in ${course.title}.`, link: '/marking' });
  const st = await learnerState(db, enrollment.id);
  return {
    result: { pending: true, score: null, passed: false, correct: autoCorrect, total: quiz.questions.filter((q) => !isTheory(q)).length, questions: [] },
    state: quizStateView(ns), progress: computeProgress(course.live_content, st.completed, st.passed), certificate: null,
  };
}

export function quizStateView(s) {
  const now = new Date();
  let used = s?.attempts_used ?? 0;
  let lockedUntil = s?.locked_until ? new Date(s.locked_until) : null;
  if (lockedUntil && lockedUntil <= now) { used = 0; lockedUntil = null; }  // QZ-02: lock over → 3 more attempts
  const passed = !!s?.passed_at;
  return {
    attemptsUsed: used, attemptsLeft: passed ? 0 : Math.max(0, quizRules().maxAttempts - used), maxAttempts: quizRules().maxAttempts, passMark: quizRules().passMark,
    lockedUntil: lockedUntil ? lockedUntil.toISOString() : null, passed, score: s?.last_score ?? null,
    pending: !!s?.pending_attempt_id,   // the last attempt has a theory answer waiting for the teacher to mark it
  };
}

async function touch(db, enrollmentId, itemId) {
  await db.query(`UPDATE enrollments SET last_item_id = $2, last_accessed_at = now() WHERE id = $1`, [enrollmentId, itemId]);
}

/** Video watching rules. */
export const WATCH = {
  share: 0.9,      // a video completes once 90% of its length has been watched
  maxSpeed: 2,     // playback up to 2x speed counts
  slackSec: 3,     // allowance for timing between reports
};
const watchedEnough = (p) => !!p && p.duration_sec > 0 && p.watched_sec >= p.duration_sec * WATCH.share;
const watchView = (p) => ({
  watchedSec: Math.round((p?.watched_sec ?? 0) * 10) / 10,
  durationSec: Math.round((p?.duration_sec ?? 0) * 10) / 10,
  percent: p?.duration_sec > 0 ? Math.min(100, Math.round((p.watched_sec / p.duration_sec) * 100)) : 0,
  requiredPercent: Math.round(WATCH.share * 100),
});

async function markLessonComplete(db, ctx, course, enrollment, lesson) {
  await db.query(
    `INSERT INTO lesson_progress (enrollment_id, lesson_id, completed_at) VALUES ($1,$2, now())
     ON CONFLICT (enrollment_id, lesson_id) DO UPDATE SET completed_at = coalesce(lesson_progress.completed_at, now()), updated_at = now()`,
    [enrollment.id, lesson.id]);
  await touch(db, enrollment.id, lesson.id);
  const certificate = await checkCompletion(db, ctx, enrollment, course);
  const st = await learnerState(db, enrollment.id);
  return { progress: computeProgress(course.live_content, st.completed, st.passed), certificate: certificate ? { code: certificate.code } : null };
}

export const learnRoutes = actionEndpoint({
  /**
   * EN-01 (one active enrolment) + EN-03 (verified email). A free course (price 0) enrols the learner here.
   * A paid course enrols them when the payment succeeds (payments checkout → verify / webhook).
   */
  enrol: {
    auth: 'user',
    verified: true,
    // referralCode: optional, someone's referral code entered when enrolling (or filled in from their referral link).
    schema: z.object({ courseId: id, referralCode: z.string().trim().max(40).optional() }),
    run: async (ctx) => tx(async (db) => {
      // Only Students enrol, so only Students can ever earn a certificate.
      if (ctx.user.role !== 'student') fail(403, 'Only student accounts can enrol in courses. Teachers and Admins can open courses they manage from the course editor.', { code: 'STUDENTS_ONLY' });
      const { rows: [c] } = await db.query(`SELECT * FROM courses WHERE id = $1`, [ctx.data.courseId]);
      if (!c) notFound('Course');
      if (c.status !== 'published') fail(409, 'This course is not open for enrolment');
      if (c.teacher_id === ctx.user.id) fail(409, 'You teach this course');
      const { rows: [e] } = await db.query(`SELECT 1 FROM enrollments WHERE user_id = $1 AND course_id = $2 AND status = 'active'`, [ctx.user.id, c.id]);
      if (e) return { ok: true, alreadyEnrolled: true };
      // A paid course: the enrolment is created when Paystack confirms the payment (see payments.js).
      if (c.price_minor > 0) fail(402, 'Pay for this course to get access', { code: 'PAYMENT_REQUIRED' });

      // A free course: enrol now.
      const referrer = await findReferrer(db, ctx.data.referralCode, ctx.user.id);
      const { rows: [created] } = await db.query(
        `INSERT INTO enrollments (user_id, course_id, referred_by) VALUES ($1,$2,$3)
         ON CONFLICT (user_id, course_id) WHERE status = 'active' DO NOTHING RETURNING *`, [ctx.user.id, c.id, referrer?.id ?? null]);
      if (!created) return { ok: true, alreadyEnrolled: true };   // a second click raced the first
      await audit(db, ctx, { action: 'enrollment.create', targetType: 'enrollment', targetId: created.id,
        newValues: { courseId: c.id, course: c.title, free: true, referredBy: referrer?.id ?? null } });
      await notify(db, ctx.user.id, { type: 'enrollment', title: `Enrolled: ${c.title}`, body: 'You now have full access to this free course.', link: `/learn/${c.slug}` });
      ctx.after(() => emails.enrolled(ctx.user, c));
      return { ok: true, enrolled: true };
    }),
  },

  /** Course player shell: outline with per-item progress, resume point, certificate. */
  player: {
    auth: ['student'],   // learning and certificates are for Student accounts only
    schema: z.object({ courseId: courseRef }),   // the course's ID or slug (the player's web address uses the slug)
    run: async (ctx) => {
      const db = { query };
      const { course, enrollment } = await requireEnrollment(db, ctx, ctx.data.courseId);
      const st = await learnerState(db, enrollment.id);
      const access = sectionAccess(course.live_content, enrollment, st);
      const outline = outlineOf(course.live_content).map((s, i) => ({
        ...s,
        // locked: why the learner can't open this section yet ({ reason: 'time', opensAt } or { reason: 'completion', after })
        locked: access[i].open ? null : { reason: access[i].reason, opensAt: access[i].opensAt ?? null, after: access[i].after ?? null },
        items: s.items.map((it) => ({
          ...it,
          done: it.kind === 'lesson' ? st.completed.has(it.id) : st.passed.has(it.id),
          locked: !access[i].open && !(it.kind === 'lesson' && it.preview),
          ...(it.kind === 'quiz' ? { state: quizStateView(st.quizStates[it.id]) } : {}),
        })),
      }));
      const openIds = new Set(outline.flatMap((s) => s.items).filter((it) => !it.locked).map((it) => it.id));
      const { rows: [cert] } = await query(`SELECT code, issued_at, revoked_at, revoke_reason FROM certificates WHERE enrollment_id = $1`, [enrollment.id]);
      return {
        course: { ...courseMeta(course), teacherName: course.teacher_name },
        outline,
        progress: computeProgress(course.live_content, st.completed, st.passed),
        unlock: { ...unlockOf(course.live_content), enrolledAt: enrollment.enrolled_at },
        resumeItemId: enrollment.last_item_id && openIds.has(enrollment.last_item_id) ? enrollment.last_item_id : null,
        completedAt: enrollment.completed_at,
        certificate: cert ? { code: cert.code, issuedAt: cert.issued_at, revoked: !!cert.revoked_at, revokeReason: cert.revoke_reason } : null,
      };
    },
  },

  lesson: {
    auth: ['student'],   // learning and certificates are for Student accounts only
    schema: z.object({ courseId: id, lessonId: itemRef }),
    run: async (ctx) => {
      const db = { query };
      const { course, enrollment } = await requireEnrollment(db, ctx, ctx.data.courseId);
      const lesson = findItem(course.live_content, ctx.data.lessonId, 'lesson');
      if (!lesson) notFound('Lesson');
      requireUnlocked(course.live_content, enrollment, await learnerState(db, enrollment.id), lesson.id);
      await touch(db, enrollment.id, lesson.id);
      const { rows: [p] } = await query(
        `SELECT completed_at, position_sec, watched_sec, duration_sec FROM lesson_progress WHERE enrollment_id = $1 AND lesson_id = $2`, [enrollment.id, lesson.id]);
      return {
        lesson: lessonPayload(lesson), completed: !!p?.completed_at, positionSec: p?.position_sec ?? 0,
        watch: lesson.type === 'video' ? watchView(p) : null,
      };
    },
  },

  /**
   * The player reports where the learner is in a lesson (every few seconds while a video plays, and on pause and end).
   * For videos it also reports the length. A stretch counts as watched only if the real time since the last report
   * could cover it, so skipping ahead doesn't count. When enough of a video is watched, the lesson completes itself.
   */
  savePosition: {
    auth: ['student'],   // learning and certificates are for Student accounts only
    schema: z.object({
      courseId: id, lessonId: itemRef, positionSec: z.number().min(0).max(1e7),
      durationSec: z.number().min(0).max(1e7).optional(),
    }),
    run: async (ctx) => tx(async (db) => {
      const { course, enrollment } = await requireEnrollment(db, ctx, ctx.data.courseId, true);
      const lesson = findItem(course.live_content, ctx.data.lessonId, 'lesson');
      if (!lesson) notFound('Lesson');
      requireUnlocked(course.live_content, enrollment, await learnerState(db, enrollment.id), lesson.id);
      const { rows: [prev] } = await db.query(
        `SELECT *, extract(epoch FROM now() - last_report_at)::float8 AS elapsed FROM lesson_progress
          WHERE enrollment_id = $1 AND lesson_id = $2 FOR UPDATE`, [enrollment.id, lesson.id]);
      const pos = ctx.data.positionSec;
      let watched = prev?.watched_sec ?? 0;
      let duration = Math.max(prev?.duration_sec ?? 0, ctx.data.durationSec ?? 0);
      if (lesson.type === 'video' && prev?.last_report_at) {
        const delta = pos - prev.position_sec;
        if (delta > 0 && delta <= prev.elapsed * WATCH.maxSpeed + WATCH.slackSec) watched += delta;
      }
      if (duration > 0) watched = Math.min(watched, duration);
      const { rows: [row] } = await db.query(
        `INSERT INTO lesson_progress (enrollment_id, lesson_id, position_sec, watched_sec, duration_sec, last_report_at)
         VALUES ($1,$2,$3,$4,$5, now())
         ON CONFLICT (enrollment_id, lesson_id) DO UPDATE SET position_sec = EXCLUDED.position_sec, watched_sec = EXCLUDED.watched_sec,
           duration_sec = EXCLUDED.duration_sec, last_report_at = now(), updated_at = now()
         RETURNING *`,
        [enrollment.id, lesson.id, pos, watched, duration]);
      if (lesson.type !== 'video') return { ok: true };

      // Watched enough: the lesson completes on its own (there is no "Mark as complete" for videos).
      if (!row.completed_at && watchedEnough(row)) {
        const done = await markLessonComplete(db, ctx, course, enrollment, lesson);
        return { ok: true, watch: watchView(row), completed: true, ...done };
      }
      return { ok: true, watch: watchView(row), completed: !!row.completed_at };
    }),
  },

  completeLesson: {
    auth: ['student'],   // learning and certificates are for Student accounts only
    schema: z.object({ courseId: id, lessonId: itemRef }),
    run: async (ctx) => tx(async (db) => {
      const { course, enrollment } = await requireEnrollment(db, ctx, ctx.data.courseId, true);
      const lesson = findItem(course.live_content, ctx.data.lessonId, 'lesson');
      if (!lesson) notFound('Lesson');
      requireUnlocked(course.live_content, enrollment, await learnerState(db, enrollment.id), lesson.id);
      if (lesson.type === 'video') {
        // Videos can't be ticked off by hand: only watching them completes them.
        const { rows: [p] } = await db.query(`SELECT * FROM lesson_progress WHERE enrollment_id = $1 AND lesson_id = $2`, [enrollment.id, lesson.id]);
        if (!p?.completed_at && !watchedEnough(p)) {
          fail(409, 'Watch the whole video to complete this lesson', { code: 'WATCH_VIDEO', watch: watchView(p) });
        }
      }
      return markLessonComplete(db, ctx, course, enrollment, lesson);
    }),
  },

  quiz: {
    auth: ['student'],   // learning and certificates are for Student accounts only
    schema: z.object({ courseId: id, quizId: itemRef }),
    run: async (ctx) => {
      const db = { query };
      const { course, enrollment } = await requireEnrollment(db, ctx, ctx.data.courseId);
      const quiz = findItem(course.live_content, ctx.data.quizId, 'quiz');
      if (!quiz) notFound('Quiz');
      requireUnlocked(course.live_content, enrollment, await learnerState(db, enrollment.id), quiz.id);
      await touch(db, enrollment.id, quiz.id);
      const [{ rows: [s] }, { rows: attempts }] = await Promise.all([
        query(`SELECT * FROM quiz_states WHERE enrollment_id = $1 AND quiz_id = $2`, [enrollment.id, quiz.id]),
        query(`SELECT score, passed, status, marks, marked_at, created_at FROM quiz_attempts WHERE enrollment_id = $1 AND quiz_id = $2 ORDER BY created_at DESC LIMIT 20`, [enrollment.id, quiz.id]),
      ]);
      // marks: per theory question, the teacher's score (out of max) and comment, once marked
      return { quiz: learnerQuiz(quiz), state: quizStateView(s),
        attempts: attempts.map((a) => ({ score: a.score === null ? null : Number(a.score), passed: a.passed, pending: a.status === 'pending',
          marks: a.marks ?? null, markedAt: a.marked_at, created_at: a.created_at })) };
    },
  },

  /** QZ-01/QZ-02: pass mark, attempts and lock time come from the organisation (default 70%, 3, 24h). */
  submitQuiz: {
    auth: ['student'],   // learning and certificates are for Student accounts only
    // answers: option ids for choice questions, or the written answer (text) for a theory question
    schema: z.object({ courseId: id, quizId: itemRef, answers: z.record(z.string(), z.union([z.array(z.string().max(64)).max(10), z.string().max(30_000)])) }),
    run: async (ctx) => tx(async (db) => {
      const { course, enrollment } = await requireEnrollment(db, ctx, ctx.data.courseId, true);
      const quiz = findItem(course.live_content, ctx.data.quizId, 'quiz');
      if (!quiz) notFound('Quiz');
      requireUnlocked(course.live_content, enrollment, await learnerState(db, enrollment.id), quiz.id);
      await db.query(`INSERT INTO quiz_states (enrollment_id, quiz_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [enrollment.id, quiz.id]);
      const { rows: [s] } = await db.query(`SELECT * FROM quiz_states WHERE enrollment_id = $1 AND quiz_id = $2 FOR UPDATE`, [enrollment.id, quiz.id]);
      if (s.passed_at) fail(409, 'You have already passed this quiz');
      if (s.pending_attempt_id) fail(409, 'Your last attempt is waiting for marking. You can try again once it is marked.', { code: 'QUIZ_PENDING' });
      for (const q of quiz.questions.filter(isTheory)) {
        const words = wordCount(ctx.data.answers[q.id]);
        if (q.wordLimit && words > q.wordLimit) fail(400, `Your answer to question ${quiz.questions.indexOf(q) + 1} is ${words} words; the limit is ${q.wordLimit}`, { code: 'TOO_LONG' });
      }
      const now = new Date();
      let used = s.attempts_used;
      if (s.locked_until && new Date(s.locked_until) > now) {
        fail(423, `This quiz is locked until ${new Date(s.locked_until).toISOString()}`, { lockedUntil: s.locked_until, code: 'QUIZ_LOCKED' });
      }
      const { maxAttempts, lockHours } = quizRules();   // this organisation's rules (default 3 attempts, 24h lock)
      if (s.locked_until || used >= maxAttempts) used = 0;  // the lock has passed: a new set of attempts

      const g = gradeQuiz(quiz, ctx.data.answers);
      used += 1;
      if (g.pending) return submitForMarking(db, ctx, { course, enrollment, quiz, used, autoCorrect: g.correct });
      const lockedUntil = !g.passed && used >= maxAttempts ? new Date(now.getTime() + lockHours * 3600 * 1000) : null;
      const { rows: [ns] } = await db.query(
        `UPDATE quiz_states SET attempts_used = $3, locked_until = $4, passed_at = CASE WHEN $5 THEN now() ELSE passed_at END,
                best_score = greatest(coalesce(best_score, 0), $6), last_score = $6, updated_at = now()
          WHERE enrollment_id = $1 AND quiz_id = $2 RETURNING *`,
        [enrollment.id, quiz.id, used, lockedUntil, g.passed, g.score]);
      await db.query(`INSERT INTO quiz_attempts (enrollment_id, quiz_id, score, passed, answers) VALUES ($1,$2,$3,$4,$5)`,
        [enrollment.id, quiz.id, g.score, g.passed, ctx.data.answers]);
      await audit(db, ctx, { action: 'quiz.attempt', targetType: 'enrollment', targetId: enrollment.id,
        newValues: { quizId: quiz.id, score: g.score, passed: g.passed, attempt: used, lockedUntil } });

      const state = quizStateView(ns);
      await notify(db, ctx.user.id, { type: 'quiz', title: g.passed ? `Quiz passed: ${quiz.title}` : `Quiz result: ${quiz.title}`,
        body: `You scored ${g.score}%.${!g.passed && state.lockedUntil ? ` The quiz is locked for ${lockHours} hours.` : ''}`, link: `/learn/${course.slug}` });
      const learner = ctx.user;
      ctx.after(() => emails.quizResult(learner, course, quiz, g.score, g.passed, state));

      const certificate = g.passed ? await checkCompletion(db, ctx, enrollment, course) : null;
      const st = await learnerState(db, enrollment.id);
      return {
        result: { score: g.score, passed: g.passed, correct: g.correct, total: g.total, questions: g.results },
        state, progress: computeProgress(course.live_content, st.completed, st.passed),
        certificate: certificate ? { code: certificate.code } : null,
      };
    }),
  },
});
