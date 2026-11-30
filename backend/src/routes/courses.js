import { z } from 'zod';
import { query, tx } from '../db.js';
import { actionEndpoint, id, page, reqStr, str } from '../lib/actions.js';
import { audit } from '../lib/audit.js';
import {
  computeProgress, quizRules, emptyContent, findItem, lessonsOf, normaliseContent, outlineOf, quizzesOf, submissionProblems,
} from '../lib/content.js';
import { apiBase, currentTenant, settingsOf } from '../lib/tenant.js';
import { formatMoney, toMinor } from '../lib/money.js';
import { fail, notFound } from '../lib/errors.js';
import { notify, notifyAdmins } from '../lib/notify.js';
import { signedFileUrl } from '../lib/security.js';
import { learnerState } from '../lib/learning.js';
import { paymentAccount } from '../lib/payments.js';
import { unlockOf, unlockSchema } from '../lib/unlock.js';

const PAGE_SIZE = 12;
const fileUrl = (fid) => (fid ? `${apiBase()}/files/${fid}` : null);
const likeEscape = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export function lessonPayload(lesson) {
  return {
    id: lesson.id, title: lesson.title, type: lesson.type, body: lesson.body, videoUrl: lesson.videoUrl || null,
    fileUrl: lesson.fileId ? signedFileUrl(lesson.fileId) : null, fileName: lesson.fileName || null, durationMin: lesson.durationMin,
  };
}

/** A course's ID or its slug, e.g. "bookkeeping-for-small-businesses" (public pages use the slug in their web address). */
export const courseRef = z.string().trim().min(1).max(120);

export function courseMeta(c) {
  return {
    id: c.id, slug: c.slug, title: c.title, summary: c.summary, description: c.description, outline: c.outline, category: c.category,
    level: c.level, language: c.language, thumbnailFileId: c.thumbnail_file_id, thumbnailUrl: fileUrl(c.thumbnail_file_id),
    status: c.status, publishedAt: c.published_at, createdAt: c.created_at, updatedAt: c.updated_at, teacherId: c.teacher_id,
    // Prices in the smallest unit (kobo…). Every course is paid: price is what learners pay (set by the Admin); 0 = not priced yet.
    price: c.price_minor ?? 0, suggestedPrice: c.suggested_price_minor ?? 0, currency: settingsOf(currentTenant()).payments.currency,
  };
}

/** Load a course the current user may manage (owner, or Admin when allowAdmin). */
async function manageable(db, ctx, courseId, { allowAdmin = false, lock = false } = {}) {
  const { rows } = await db.query(`SELECT * FROM courses WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [courseId]);
  const c = rows[0];
  if (!c) notFound('Course');
  const isOwner = c.teacher_id === ctx.user.id;
  if (!isOwner && !(allowAdmin && ctx.user.role === 'admin')) fail(403, 'You can only manage your own courses');
  return c;
}

async function draftVersion(db, course, lock = false) {
  if (!course.draft_version_id) return null;
  const { rows } = await db.query(`SELECT * FROM course_versions WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [course.draft_version_id]);
  return rows[0] ?? null;
}

/** A new revision of an approved course, starting from its live content. Learners keep the live version until it is approved. */
async function createRevision(db, ctx, course) {
  const { rows: [live] } = await db.query(`SELECT content FROM course_versions WHERE id = $1`, [course.live_version_id]);
  const { rows: [{ n }] } = await db.query(`SELECT coalesce(max(version_no), 0) + 1 AS n FROM course_versions WHERE course_id = $1`, [course.id]);
  const { rows: [v] } = await db.query(`INSERT INTO course_versions (course_id, version_no, content) VALUES ($1,$2,$3) RETURNING *`, [course.id, n, live.content]);
  await db.query(`UPDATE courses SET draft_version_id = $2, updated_at = now() WHERE id = $1`, [course.id, v.id]);
  await audit(db, ctx, { action: 'course.revision_start', targetType: 'course', targetId: course.id, newValues: { versionNo: n } });
  return v;
}

// ------------------------------------------------------------- details of a published course (held on the revision until approved)
/** The course's current details, as stored on the course. */
export const detailsOf = (c) => Object.fromEntries(META_COLS.map((k) => [k, c[k] ?? null]));
/** The details a revision will apply when approved: its changed details, else the course's current ones. */
export const pendingDetails = (course, version) => ({ ...detailsOf(course), ...(version?.meta ?? {}) });
/** Only the details that differ, as { old, new } pairs (for the audit log and the reviewer). */
export function detailChanges(from, to) {
  const oldV = {}, newV = {};
  for (const k of META_COLS) if (String(from[k] ?? '') !== String(to[k] ?? '')) { oldV[k] = from[k] ?? null; newV[k] = to[k] ?? null; }
  return { oldV, newV, changed: Object.keys(newV).length > 0 };
}
/** Details in the API's shape (camelCase, prices in the smallest unit). */
export const detailsView = (m) => ({
  title: m.title, summary: m.summary ?? '', description: m.description ?? '', outline: m.outline ?? '', category: m.category ?? '',
  level: m.level, language: m.language, thumbnailFileId: m.thumbnail_file_id ?? null, thumbnailUrl: fileUrl(m.thumbnail_file_id),
  suggestedPrice: m.suggested_price_minor ?? 0,
});

async function setStatus(db, ctx, course, status, action, extra = '') {
  const { rows } = await db.query(`UPDATE courses SET status = $2, updated_at = now() ${extra} WHERE id = $1 RETURNING *`, [course.id, status]);
  await audit(db, ctx, { action, targetType: 'course', targetId: course.id, oldValues: { status: course.status }, newValues: { status } });
  return rows[0];
}

/** Lesson files must belong to the course's teacher; file names come from the server. */
async function checkContentFiles(db, ownerIds, content) {
  const ids = [...new Set(lessonsOf(content).map((l) => l.fileId).filter(Boolean))];
  if (!ids.length) return;
  const { rows } = await db.query(`SELECT id, original_name, purpose FROM files WHERE id = ANY($1) AND owner_id = ANY($2) AND status = 'ready'`, [ids, ownerIds]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const s of content.sections) for (const it of s.items) {
    if (it.kind !== 'lesson' || !it.fileId) continue;
    const f = byId.get(it.fileId);
    if (!f || !['lesson_file', 'lesson_video'].includes(f.purpose)) fail(400, `Lesson "${it.title}" refers to a file you did not upload`);
    it.fileName = f.original_name;
  }
}

const metaSchema = z.object({
  id,
  title: reqStr(200),
  summary: str(500).default(''),
  description: str(10_000).default(''),
  outline: str(10_000).default(''),
  category: str(80).default(''),
  level: z.enum(['beginner', 'intermediate', 'advanced']).default('beginner'),
  language: str(60).default('English'),
  thumbnailFileId: id.nullable().optional(),
  suggestedPrice: z.number().min(0).max(10_000_000).optional(),   // the teacher's suggested price, in naira (or the organisation's currency); needed before submitting
});
const META_COLS = ['title', 'summary', 'description', 'outline', 'category', 'level', 'language', 'thumbnail_file_id', 'suggested_price_minor'];
/** Every course is paid. The Admin sets the price learners pay, in the organisation's currency (e.g. 15000 = ₦15,000). */
export const priceSchema = z.number().positive('Every course needs a price above 0').max(10_000_000, 'The price is too high');

export const courseRoutes = actionEndpoint({
  // ------------------------------------------------------------- public catalogue
  catalog: {
    auth: 'public',
    schema: z.object({ q: str(100).default(''), category: str(80).default(''), level: z.enum(['', 'beginner', 'intermediate', 'advanced']).default(''), page }),
    run: async ({ data }) => {
      const q = likeEscape(data.q);
      const params = [q, data.category, data.level, PAGE_SIZE, (data.page - 1) * PAGE_SIZE];
      // Every course is paid: a course without a price (published before prices existed) stays out of the catalogue.
      const where = `c.status = 'published' AND c.price_minor > 0
        AND ($1 = '' OR c.title ILIKE '%'||$1||'%' OR c.summary ILIKE '%'||$1||'%' OR c.category ILIKE '%'||$1||'%' OR u.name ILIKE '%'||$1||'%')
        AND ($2 = '' OR c.category = $2) AND ($3 = '' OR c.level = $3)`;
      const [list, total, cats] = await Promise.all([
        query(`SELECT c.*, u.name AS teacher_name, v.content,
                      (SELECT count(*) FROM enrollments e WHERE e.course_id = c.id AND e.status = 'active') AS learners
                 FROM courses c JOIN users u ON u.id = c.teacher_id JOIN course_versions v ON v.id = c.live_version_id
                WHERE ${where} ORDER BY c.published_at DESC NULLS LAST LIMIT $4 OFFSET $5`, params),
        query(`SELECT count(*)::int AS n FROM courses c JOIN users u ON u.id = c.teacher_id WHERE ${where}`, params.slice(0, 3)),
        query(`SELECT DISTINCT category FROM courses WHERE status = 'published' AND price_minor > 0 AND category <> '' ORDER BY category`),
      ]);
      return {
        courses: list.rows.map((c) => ({
          ...courseMeta(c), teacherName: c.teacher_name, learners: c.learners,
          lessonCount: lessonsOf(c.content).length, quizCount: quizzesOf(c.content).length,
        })),
        total: total.rows[0].n, pageSize: PAGE_SIZE, categories: cats.rows.map((r) => r.category),
      };
    },
  },

  detail: {
    auth: 'public',
    schema: z.object({ id: courseRef }),   // ID or slug
    run: async ({ data, user }) => {
      const { rows } = await query(
        `SELECT c.*, v.content AS live_content, u.name AS t_name, u.bio AS t_bio, u.expertise AS t_expertise, u.photo_file_id AS t_photo,
                (SELECT count(*) FROM enrollments e WHERE e.course_id = c.id AND e.status = 'active') AS learners,
                (SELECT count(*) FROM courses c2 WHERE c2.teacher_id = c.teacher_id AND c2.status = 'published') AS t_courses
           FROM courses c JOIN users u ON u.id = c.teacher_id LEFT JOIN course_versions v ON v.id = c.live_version_id
          WHERE c.id::text = $1 OR c.slug = $1`, [data.id]);
      const c = rows[0];
      if (!c) notFound('Course');
      const enrollment = user ? (await query(`SELECT id, completed_at FROM enrollments WHERE user_id = $1 AND course_id = $2 AND status = 'active'`, [user.id, c.id])).rows[0] : null;
      const canManage = user && (user.id === c.teacher_id || user.role === 'admin');
      // Unpublished/archived courses are hidden from the catalog but existing learners keep access (CR-05).
      if (c.status !== 'published' && !enrollment && !canManage) notFound('Course');
      return {
        course: { ...courseMeta(c), learners: c.learners },
        outline: c.live_content ? outlineOf(c.live_content) : [],
        teacher: { id: c.teacher_id, name: c.t_name, bio: c.t_bio, expertise: c.t_expertise, photoUrl: fileUrl(c.t_photo), courses: c.t_courses },
        viewer: { enrolled: !!enrollment, completed: !!enrollment?.completed_at, canManage: !!canManage, signedIn: !!user, emailVerified: !!user?.email_verified_at },
        unlock: unlockOf(c.live_content),   // sections open in order; afterHours: the course opens this long after enrolling
        // Can learners pay here? (the organisation has connected Paystack)
        paymentsReady: !!(await paymentAccount({ query }))?.secretKey,
      };
    },
  },

  /** Free preview lessons can be opened by anyone. */
  preview: {
    auth: 'public',
    schema: z.object({ courseId: id, lessonId: z.string().max(64) }),
    run: async ({ data }) => {
      const { rows } = await query(`SELECT c.status, v.content FROM courses c JOIN course_versions v ON v.id = c.live_version_id WHERE c.id = $1`, [data.courseId]);
      const lesson = rows[0] && rows[0].status === 'published' ? findItem(rows[0].content, data.lessonId, 'lesson') : null;
      if (!lesson || !lesson.preview) fail(403, 'Enrol in this course to open this lesson');
      return { lesson: lessonPayload(lesson) };
    },
  },

  // ------------------------------------------------------------- teacher: authoring
  mine: {
    auth: ['teacher', 'admin'],
    run: async (ctx) => {
      const { rows } = await query(
        `SELECT c.*, d.status AS draft_status, d.version_no AS draft_no,
                (SELECT count(*) FROM enrollments e WHERE e.course_id = c.id AND e.status = 'active') AS learners,
                (SELECT reason FROM course_reviews r WHERE r.course_id = c.id ORDER BY created_at DESC LIMIT 1) AS last_reason,
                (SELECT decision FROM course_reviews r WHERE r.course_id = c.id ORDER BY created_at DESC LIMIT 1) AS last_decision
           FROM courses c LEFT JOIN course_versions d ON d.id = c.draft_version_id
          WHERE c.teacher_id = $1 ORDER BY c.updated_at DESC`, [ctx.user.id]);
      return {
        courses: rows.map((c) => ({
          ...courseMeta(c), learners: c.learners, revision: c.draft_status ? { status: c.draft_status, versionNo: c.draft_no } : null,
          hasLive: !!c.live_version_id, lastDecision: c.last_decision, lastReason: c.last_reason,
        })),
      };
    },
  },

  create: {
    auth: ['teacher', 'admin'],
    schema: z.object({ title: reqStr(200) }),
    run: async (ctx) => tx(async (db) => {
      const { rows: [c] } = await db.query(`INSERT INTO courses (teacher_id, title) VALUES ($1,$2) RETURNING *`, [ctx.user.id, ctx.data.title]);
      const { rows: [v] } = await db.query(`INSERT INTO course_versions (course_id, version_no, content) VALUES ($1, 1, $2) RETURNING id`, [c.id, emptyContent()]);
      await db.query(`UPDATE courses SET draft_version_id = $2 WHERE id = $1`, [c.id, v.id]);
      await audit(db, ctx, { action: 'course.create', targetType: 'course', targetId: c.id, newValues: { title: c.title } });
      return { id: c.id };
    }),
  },

  /** Full authoring view (owner or Admin): metadata, live + draft content, review history. */
  get: {
    auth: ['teacher', 'admin'],
    schema: z.object({ id }),
    run: async (ctx) => {
      const c = await manageable({ query }, ctx, ctx.data.id, { allowAdmin: true });
      const [live, draft, reviews, teacher, learners] = await Promise.all([
        c.live_version_id ? query(`SELECT * FROM course_versions WHERE id = $1`, [c.live_version_id]) : { rows: [] },
        draftVersion({ query }, c).then((v) => ({ rows: v ? [v] : [] })),
        query(`SELECT r.*, coalesce(u.name, 'Platform administrator') AS admin_name FROM course_reviews r LEFT JOIN users u ON u.id = r.admin_id WHERE r.course_id = $1 ORDER BY r.created_at DESC`, [c.id]),
        query(`SELECT id, name, email FROM users WHERE id = $1`, [c.teacher_id]),
        query(`SELECT count(*)::int AS n FROM enrollments WHERE course_id = $1`, [c.id]),
      ]);
      const d = draft.rows[0];
      // Signed links so the teacher and reviewing Admin can open uploaded lesson files.
      const fileIds = [...new Set([live.rows[0]?.content, d?.content].filter(Boolean).flatMap((x) => lessonsOf(x).map((l) => l.fileId)).filter(Boolean))];
      return {
        fileUrls: Object.fromEntries(fileIds.map((f) => [f, signedFileUrl(f)])),
        course: courseMeta(c),
        teacher: teacher.rows[0],
        enrollments: learners.rows[0].n,
        live: live.rows[0] ? { id: live.rows[0].id, versionNo: live.rows[0].version_no, content: live.rows[0].content, reviewedAt: live.rows[0].reviewed_at } : null,
        draft: d ? { id: d.id, versionNo: d.version_no, status: d.status, content: d.content, submittedAt: d.submitted_at, updatedAt: d.updated_at,
          // A revision of a published course: the details it will apply when approved (null = it doesn't change them).
          details: d.meta && c.live_version_id ? detailsView(pendingDetails(c, d)) : null } : null,
        problems: d ? submissionProblems({ ...c, ...pendingDetails(c, d) }, d.content) : [],
        reviews: reviews.rows.map((r) => ({ id: r.id, versionNo: r.version_no, decision: r.decision, reason: r.reason, adminName: r.admin_name, createdAt: r.created_at })),
      };
    },
  },

  /**
   * Course details (title, summary, outline…), by the course's teacher or an Admin.
   * Before the first approval they are saved on the course. Once the course has an approved version, they are saved on its
   * revision (started automatically) and only reach learners when an Admin approves it. Every change is audited (course.edit).
   */
  updateMeta: {
    auth: ['teacher', 'admin'],
    schema: metaSchema,
    run: async (ctx) => tx(async (db) => {
      const c = await manageable(db, ctx, ctx.data.id, { allowAdmin: true, lock: true });
      if (c.status === 'archived') fail(409, 'Archived courses cannot be edited');
      if (c.status === 'in_review') fail(409, 'This course is being reviewed. You can edit it again after the decision.');
      const d = ctx.data;
      if (d.thumbnailFileId) {
        const f = await db.query(`SELECT 1 FROM files WHERE id = $1 AND owner_id = ANY($2) AND purpose = 'thumbnail' AND status = 'ready'`, [d.thumbnailFileId, [ctx.user.id, c.teacher_id]]);
        if (!f.rowCount) fail(400, 'Upload the thumbnail first');
      }

      if (c.live_version_id) {
        // A published (or approved) course: the change waits on the revision for an Admin's approval.
        let v = await draftVersion(db, c, true);
        if (v?.status === 'in_review') fail(409, 'Your changes are being reviewed. You can edit the course again after the decision.');
        if (!v) v = await createRevision(db, ctx, c);
        const before = pendingDetails(c, v);
        const after = {
          title: d.title, summary: d.summary, description: d.description, outline: d.outline, category: d.category, level: d.level, language: d.language,
          thumbnail_file_id: d.thumbnailFileId === undefined ? before.thumbnail_file_id : d.thumbnailFileId,
          suggested_price_minor: d.suggestedPrice === undefined ? before.suggested_price_minor : toMinor(d.suggestedPrice),
        };
        const edit = detailChanges(before, after);
        if (edit.changed) {
          const meta = detailChanges(detailsOf(c), after).changed ? after : null;   // back to the live details = nothing to apply
          await db.query(`UPDATE course_versions SET meta = $2, updated_at = now() WHERE id = $1`, [v.id, meta]);
          await db.query(`UPDATE courses SET updated_at = now() WHERE id = $1`, [c.id]);
          await audit(db, ctx, { action: 'course.edit', targetType: 'course', targetId: c.id, oldValues: edit.oldV,
            newValues: { ...edit.newV, versionNo: v.version_no, awaitingApproval: true } });
        }
        return { course: courseMeta(c), details: detailsView(after), awaitingApproval: true };
      }

      const values = [d.title, d.summary, d.description, d.outline, d.category, d.level, d.language,
        d.thumbnailFileId === undefined ? c.thumbnail_file_id : d.thumbnailFileId,
        d.suggestedPrice === undefined ? c.suggested_price_minor : toMinor(d.suggestedPrice)];
      const { rows: [u] } = await db.query(
        `UPDATE courses SET title=$2, summary=$3, description=$4, outline=$5, category=$6, level=$7, language=$8, thumbnail_file_id=$9,
                suggested_price_minor=$10, updated_at=now()
          WHERE id = $1 RETURNING *`, [c.id, ...values]);
      const edit = detailChanges(c, u);
      if (edit.changed) await audit(db, ctx, { action: 'course.update', targetType: 'course', targetId: c.id, oldValues: edit.oldV, newValues: edit.newV });
      return { course: courseMeta(u) };
    }),
  },

  /** Lessons, quizzes and the completion rule are saved to the draft version only (CR-04). */
  saveContent: {
    auth: ['teacher', 'admin'],
    schema: z.object({ id, content: z.unknown() }),
    run: async (ctx) => tx(async (db) => {
      const c = await manageable(db, ctx, ctx.data.id, { allowAdmin: true, lock: true });
      const v = await draftVersion(db, c, true);
      if (!v) fail(409, c.live_version_id ? 'Start a new revision before changing lessons, quizzes or the completion rule' : 'No draft to edit');
      if (!['draft', 'rejected'].includes(v.status)) fail(409, 'This version is under review and cannot be changed');
      let content;
      try { content = normaliseContent(ctx.data.content); } catch (e) { fail(400, e.issues?.[0] ? `${e.issues[0].path.join('.')}: ${e.issues[0].message}` : e.message); }
      await checkContentFiles(db, [c.teacher_id, ctx.user.id], content);
      await db.query(`UPDATE course_versions SET content = $2, updated_at = now() WHERE id = $1`, [v.id, content]);
      await db.query(`UPDATE courses SET updated_at = now() WHERE id = $1`, [c.id]);
      const sum = (x) => ({ sections: x.sections.length, lessons: lessonsOf(x).length, quizzes: quizzesOf(x).length, required: x.completion.lessons.length + x.completion.quizzes.length });
      await audit(db, ctx, { action: 'course.content_saved', targetType: 'course', targetId: c.id, oldValues: sum(v.content), newValues: { ...sum(content), versionNo: v.version_no } });
      return { content, problems: submissionProblems(c, content) };
    }),
  },

  startRevision: {
    auth: ['teacher', 'admin'],
    schema: z.object({ id }),
    run: async (ctx) => tx(async (db) => {
      const c = await manageable(db, ctx, ctx.data.id, { allowAdmin: true, lock: true });
      if (!c.live_version_id) fail(409, 'This course has no approved version yet');
      if (c.draft_version_id) fail(409, 'A revision already exists');
      if (c.status === 'archived') fail(409, 'Archived courses cannot be edited');
      await createRevision(db, ctx, c);
      return { ok: true };
    }),
  },

  discardRevision: {
    auth: ['teacher', 'admin'],
    schema: z.object({ id }),
    run: async (ctx) => tx(async (db) => {
      const c = await manageable(db, ctx, ctx.data.id, { allowAdmin: true, lock: true });
      const v = await draftVersion(db, c, true);
      if (!v || !c.live_version_id) fail(409, 'There is no revision to discard');
      if (v.status === 'in_review') fail(409, 'This revision is being reviewed');
      await db.query(`UPDATE courses SET draft_version_id = NULL, updated_at = now() WHERE id = $1`, [c.id]);
      await db.query(`DELETE FROM course_versions WHERE id = $1`, [v.id]);
      await audit(db, ctx, { action: 'course.revision_discard', targetType: 'course', targetId: c.id, oldValues: { versionNo: v.version_no } });
      return { ok: true };
    }),
  },

  /** CR-01 checks + EN-03 (verified email) before review. */
  submit: {
    auth: ['teacher', 'admin'],
    verified: true,
    schema: z.object({ id }),
    run: async (ctx) => tx(async (db) => {
      const c = await manageable(db, ctx, ctx.data.id, { allowAdmin: true, lock: true });
      if (c.status === 'archived') fail(409, 'Archived courses cannot be submitted');
      const v = await draftVersion(db, c, true);
      if (!v || !['draft', 'rejected'].includes(v.status)) fail(409, 'Nothing to submit');
      const problems = submissionProblems({ ...c, ...pendingDetails(c, v) }, v.content);
      if (problems.length) fail(422, 'The course is not ready to submit', { problems });
      await db.query(`UPDATE course_versions SET status = 'in_review', submitted_at = now(), updated_at = now() WHERE id = $1`, [v.id]);
      if (!c.live_version_id) await db.query(`UPDATE courses SET status = 'in_review', updated_at = now() WHERE id = $1`, [c.id]);
      await audit(db, ctx, { action: v.status === 'rejected' ? 'course.resubmit' : 'course.submit', targetType: 'course', targetId: c.id,
        oldValues: { status: c.status, versionStatus: v.status }, newValues: { versionNo: v.version_no, revision: !!c.live_version_id, detailsChanged: !!v.meta } });
      await notifyAdmins(db, { type: 'review', title: c.live_version_id ? 'Course revision to review' : 'Course to review', body: c.title, link: '/admin/reviews' });
      return { ok: true };
    }),
  },

  /** The Admin sets the price learners pay (above 0: every course is paid), before or after publishing. Learners who already have access keep it. */
  setPrice: {
    auth: ['admin'],
    schema: z.object({ id, price: priceSchema }),
    run: async (ctx) => tx(async (db) => {
      const { rows: [c] } = await db.query(`SELECT * FROM courses WHERE id = $1 FOR UPDATE`, [ctx.data.id]);
      if (!c) notFound('Course');
      const price = toMinor(ctx.data.price);
      if (price === c.price_minor) return { course: courseMeta(c) };
      const { rows: [u] } = await db.query(`UPDATE courses SET price_minor = $2, updated_at = now() WHERE id = $1 RETURNING *`, [c.id, price]);
      const { currency } = courseMeta(u);
      await audit(db, ctx, { action: 'course.price_set', targetType: 'course', targetId: c.id, oldValues: { price: c.price_minor, currency }, newValues: { price, currency } });
      await notify(db, c.teacher_id, { type: 'course', title: `Price updated: ${c.title}`,
        body: `Learners now pay ${formatMoney(price, currency)}.`, link: `/teach/courses/${c.id}` });
      return { course: courseMeta(u) };
    }),
  },

  /**
   * The Admin sets the course's time-based unlocking directly (afterHours: null = no delay). It applies to the live course
   * straight away, and to the course's revision too so approving that later doesn't undo it. A teacher proposes a delay in the
   * course content instead, which takes effect when an Admin approves it.
   */
  setUnlock: {
    auth: ['admin'],
    schema: z.object({ id, unlock: unlockSchema }),
    run: async (ctx) => tx(async (db) => {
      const { rows: [c] } = await db.query(`SELECT * FROM courses WHERE id = $1 FOR UPDATE`, [ctx.data.id]);
      if (!c) notFound('Course');
      if (c.status === 'archived') fail(409, 'Archived courses cannot be changed');
      const ids = [c.live_version_id, c.draft_version_id].filter(Boolean);
      const { rows: versions } = await db.query(`SELECT id, content FROM course_versions WHERE id = ANY($1) FOR UPDATE`, [ids]);
      const current = unlockOf(versions.find((v) => v.id === (c.live_version_id ?? c.draft_version_id))?.content);
      const next = ctx.data.unlock;
      if (current.afterHours === next.afterHours) return { unlock: current };
      for (const v of versions) {
        await db.query(`UPDATE course_versions SET content = jsonb_set(content, '{unlock}', $2::jsonb), updated_at = now() WHERE id = $1`, [v.id, JSON.stringify(next)]);
      }
      await db.query(`UPDATE courses SET updated_at = now() WHERE id = $1`, [c.id]);
      await audit(db, ctx, { action: 'course.unlock_set', targetType: 'course', targetId: c.id, oldValues: current, newValues: next });
      const say = next.afterHours ? `The course now opens ${next.afterHours % 24 === 0 ? `${next.afterHours / 24} day(s)` : `${next.afterHours} hour(s)`} after a learner enrols.` : 'The course now opens as soon as a learner enrols.';
      await notify(db, c.teacher_id, { type: 'course', title: `Unlocking changed: ${c.title}`, body: say, link: `/teach/courses/${c.id}` });
      return { unlock: next };
    }),
  },

  /** CR-02: only an approved course can be published. */
  publish: {
    auth: ['teacher', 'admin'],
    schema: z.object({ id }),
    run: async (ctx) => tx(async (db) => {
      const c = await manageable(db, ctx, ctx.data.id, { allowAdmin: true, lock: true });
      if (!c.live_version_id || !['approved', 'unpublished'].includes(c.status)) fail(409, 'Only an approved course can be published');
      if (c.price_minor <= 0) fail(409, 'An Admin must set a price before this course can be published', { code: 'PRICE_REQUIRED' });
      await setStatus(db, ctx, c, 'published', 'course.publish', ', published_at = coalesce(published_at, now())');
      return { ok: true };
    }),
  },

  unpublish: {
    auth: ['teacher', 'admin'],
    schema: z.object({ id }),
    run: async (ctx) => tx(async (db) => {
      const c = await manageable(db, ctx, ctx.data.id, { allowAdmin: true, lock: true });
      if (c.status !== 'published') fail(409, 'Only a published course can be unpublished');
      await setStatus(db, ctx, c, 'unpublished', 'course.unpublish');
      return { ok: true };
    }),
  },

  archive: {
    auth: ['teacher', 'admin'],
    schema: z.object({ id }),
    run: async (ctx) => tx(async (db) => {
      const c = await manageable(db, ctx, ctx.data.id, { allowAdmin: true, lock: true });
      if (c.status === 'archived') fail(409, 'Already archived');
      const v = await draftVersion(db, c);
      if (v?.status === 'in_review') fail(409, 'Wait for the review decision before archiving');
      await setStatus(db, ctx, c, 'archived', 'course.archive', ', archived_at = now()');
      return { ok: true };
    }),
  },

  /** CR-05: a course with enrolments (or any review history) can only be archived. */
  remove: {
    auth: ['teacher', 'admin'],
    schema: z.object({ id }),
    run: async (ctx) => tx(async (db) => {
      const c = await manageable(db, ctx, ctx.data.id, { allowAdmin: true, lock: true });
      const { rows: [n] } = await db.query(
        `SELECT (SELECT count(*) FROM enrollments WHERE course_id = $1)::int AS e, (SELECT count(*) FROM course_reviews WHERE course_id = $1)::int AS r`, [c.id]);
      if (n.e > 0) fail(409, 'This course has enrolments, so it cannot be deleted. Archive it instead.');
      if (n.r > 0 || c.status !== 'draft') fail(409, 'This course has review history, so it cannot be deleted. Archive it instead.');
      await db.query(`UPDATE courses SET live_version_id = NULL, draft_version_id = NULL WHERE id = $1`, [c.id]);
      await db.query(`DELETE FROM courses WHERE id = $1`, [c.id]);
      await audit(db, ctx, { action: 'course.delete', targetType: 'course', targetId: c.id, oldValues: { title: c.title } });
      return { ok: true };
    }),
  },

  // ------------------------------------------------------------- teacher/admin: learners & quiz attempts
  learners: {
    auth: ['teacher', 'admin'],
    schema: z.object({ id }),
    run: async (ctx) => {
      const c = await manageable({ query }, ctx, ctx.data.id, { allowAdmin: true });
      const content = c.live_version_id ? (await query(`SELECT content FROM course_versions WHERE id = $1`, [c.live_version_id])).rows[0].content : emptyContent();
      const { rows } = await query(
        `SELECT e.*, u.name, u.email FROM enrollments e JOIN users u ON u.id = e.user_id WHERE e.course_id = $1 ORDER BY e.enrolled_at DESC`, [c.id]);
      const quizzes = quizzesOf(content);
      const learners = [];
      for (const e of rows) {
        const st = await learnerState({ query }, e.id);
        learners.push({
          enrollmentId: e.id, userId: e.user_id, name: e.name, email: e.email, status: e.status, enrolledAt: e.enrolled_at, completedAt: e.completed_at,
          progress: computeProgress(content, st.completed, st.passed).percent,
          quizzes: quizzes.map((q) => {
            const s = st.quizStates[q.id];
            const locked = s?.locked_until && new Date(s.locked_until) > new Date();
            return { quizId: q.id, title: q.title, attemptsUsed: s?.attempts_used ?? 0, maxAttempts: quizRules().maxAttempts, passed: !!s?.passed_at, score: s?.last_score ?? null, lockedUntil: locked ? s.locked_until : null };
          }),
        });
      }
      return { learners };
    },
  },

  /** QZ-02: a Teacher (of this course) or Admin can reset attempts. */
  resetAttempts: {
    auth: ['teacher', 'admin'],
    schema: z.object({ enrollmentId: id, quizId: z.string().max(64) }),
    run: async (ctx) => tx(async (db) => {
      const { rows: [e] } = await db.query(`SELECT * FROM enrollments WHERE id = $1`, [ctx.data.enrollmentId]);
      if (!e) notFound('Enrolment');
      const c = await manageable(db, ctx, e.course_id, { allowAdmin: true });
      const { rows: [old] } = await db.query(`SELECT * FROM quiz_states WHERE enrollment_id = $1 AND quiz_id = $2 FOR UPDATE`, [e.id, ctx.data.quizId]);
      if (!old) fail(404, 'This learner has not attempted that quiz');
      await db.query(`UPDATE quiz_states SET attempts_used = 0, locked_until = NULL, updated_at = now() WHERE enrollment_id = $1 AND quiz_id = $2`, [e.id, ctx.data.quizId]);
      await audit(db, ctx, { action: 'quiz.reset_attempts', targetType: 'enrollment', targetId: e.id,
        oldValues: { quizId: ctx.data.quizId, attemptsUsed: old.attempts_used, lockedUntil: old.locked_until }, newValues: { attemptsUsed: 0, lockedUntil: null } });
      await notify(db, e.user_id, { type: 'quiz', title: 'Quiz attempts reset', body: `You have ${quizRules().maxAttempts} new attempts in ${c.title}.`, link: `/learn/${c.slug}` });
      return { ok: true };
    }),
  },
});

