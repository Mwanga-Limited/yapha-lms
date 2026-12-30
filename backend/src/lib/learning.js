import crypto from 'node:crypto';
import { audit } from './audit.js';
import { computeProgress } from './content.js';
import { emails } from './mailer.js';
import { notify } from './notify.js';
import { currentTenant, settingsOf, tenantName } from './tenant.js';

/** courseRef: the course's ID or its slug (the readable name in its web address). */
export async function loadCourseWithLive(db, courseRef) {
  const { rows } = await db.query(
    `SELECT c.*, v.content AS live_content, u.name AS teacher_name
       FROM courses c LEFT JOIN course_versions v ON v.id = c.live_version_id
       JOIN users u ON u.id = c.teacher_id
      WHERE c.id::text = $1 OR c.slug = $1`, [courseRef]);
  return rows[0] ?? null;
}

export async function activeEnrollment(db, userId, courseId, lock = false) {
  const { rows } = await db.query(
    `SELECT * FROM enrollments WHERE user_id = $1 AND course_id = $2 AND status = 'active' ${lock ? 'FOR UPDATE' : ''}`,
    [userId, courseId]);
  return rows[0] ?? null;
}

export async function learnerState(db, enrollmentId) {
  const [lp, qs] = await Promise.all([
    db.query(`SELECT lesson_id, completed_at, position_sec FROM lesson_progress WHERE enrollment_id = $1`, [enrollmentId]),
    db.query(`SELECT * FROM quiz_states WHERE enrollment_id = $1`, [enrollmentId]),
  ]);
  const completed = new Set(lp.rows.filter((r) => r.completed_at).map((r) => r.lesson_id));
  const passed = new Set(qs.rows.filter((r) => r.passed_at).map((r) => r.quiz_id));
  return {
    completed, passed,
    positions: Object.fromEntries(lp.rows.map((r) => [r.lesson_id, r.position_sec])),
    quizStates: Object.fromEntries(qs.rows.map((r) => [r.quiz_id, r])),
  };
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function certificateCode() {
  const bytes = crypto.randomBytes(12);
  const chars = [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  return `EL-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

/**
 * CC-01/CC-02: when every required lesson is done and every required quiz passed,
 * mark the enrolment complete and issue exactly one certificate.
 */
export async function checkCompletion(db, ctx, enrollment, course) {
  if (enrollment.completed_at) return null;
  const state = await learnerState(db, enrollment.id);
  const progress = computeProgress(course.live_content, state.completed, state.passed);
  if (!progress.ruleMet) return null;

  const { rows: [learner] } = await db.query(`SELECT * FROM users WHERE id = $1`, [enrollment.user_id]);
  if (learner.role !== 'student') return null;   // certificates are issued to Students only
  await db.query(`UPDATE enrollments SET completed_at = now() WHERE id = $1`, [enrollment.id]);
  // The Head of Faculty is copied onto the certificate, so later changes in settings don't alter it.
  const signer = settingsOf(currentTenant()).certificate;
  let cert = null;
  for (let i = 0; i < 5 && !cert; i++) {
    const { rows } = await db.query(
      `INSERT INTO certificates (enrollment_id, user_id, course_id, code, recipient_name, course_title, teacher_name, issuer_name, member_code,
                                 signatory_name, signatory_title, signature_file_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (code) DO NOTHING RETURNING *`,
      [enrollment.id, learner.id, course.id, certificateCode(), learner.name, course.title, course.teacher_name, tenantName(currentTenant()), learner.member_code,
        signer.facultyName, signer.facultyTitle, signer.signatureFileId]);
    cert = rows[0] ?? null;
  }
  await audit(db, ctx, { action: 'certificate.issue', targetType: 'certificate', targetId: cert.id, newValues: { code: cert.code, course: course.title, learner: learner.email } });
  await notify(db, learner.id, { type: 'certificate', title: 'Certificate issued', body: `You completed ${course.title}. Your certificate is ready.`, link: '/dashboard' });
  ctx.after(() => emails.certificate(learner, cert));
  return cert;
}

/** CC-03 (Phase 2 hook): call when an enrolment is refunded or lost to a dispute. */
export async function revokeCertificateForEnrollment(db, ctx, enrollmentId, reason) {
  const { rows } = await db.query(
    `UPDATE certificates SET revoked_at = now(), revoke_reason = $2 WHERE enrollment_id = $1 AND revoked_at IS NULL RETURNING *`,
    [enrollmentId, reason]);
  if (rows[0]) await audit(db, ctx, { action: 'certificate.revoke', targetType: 'certificate', targetId: rows[0].id, newValues: { reason, automatic: true } });
  return rows[0] ?? null;
}

export { certificatePdf } from './certificate-pdf.js';
