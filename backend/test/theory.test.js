import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { buy, call, loginRoot, makeTeacher, pool, registerStudent, resetDb } from './helpers.js';

let root, teacher, otherTeacher;
before(async () => {
  await resetDb();
  root = await loginRoot();
  teacher = (await makeTeacher('Marking Teacher', root)).a;
  otherTeacher = (await makeTeacher('Other Marker', root)).a;
});
after(async () => { await pool.end(); });

/** Two auto-marked questions (1 point each) and one theory question worth 8 marks: 10 points in all. */
const content = () => ({
  sections: [{ id: 's1', title: 'Basics', items: [
    { id: 't1', kind: 'lesson', title: 'Read me', type: 'text', body: 'Hi' },
    { id: 'q1', kind: 'quiz', title: 'Cash book check', questions: [
      { id: 'a', type: 'single', prompt: '2 + 2 = ?', options: [{ id: 'x', text: '4' }, { id: 'y', text: '5' }], correct: ['x'] },
      { id: 'b', type: 'truefalse', prompt: 'A cash book records money in and out', correct: ['true'] },
      { id: 'th', type: 'theory', prompt: 'Explain why a shop should keep a daily cash book.', marks: 8, guide: 'Mentions tracking cash; two examples.', wordLimit: 20,
        options: [{ id: 'junk', text: 'ignored' }], correct: ['junk'] },
    ] },
  ] }],
  completion: { lessons: ['t1'], quizzes: ['q1'] },
});
const answers = (text = 'It shows the money that comes in and goes out, so missing cash is spotted at once.') => ({ a: ['x'], b: ['true'], th: text });

async function course(title) {
  const { body: { id } } = await call(teacher, 'courses', 'create', { title }).expect(200);
  await call(teacher, 'courses', 'updateMeta', { id, title, summary: 's', category: 'Maths', outline: 'o', suggestedPrice: 5000 }).expect(200);
  const saved = (await call(teacher, 'courses', 'saveContent', { id, content: content() }).expect(200)).body.content;
  assert.deepEqual(saved.sections[0].items[1].questions[2].options, [], 'a theory question has no options');
  await call(teacher, 'courses', 'submit', { id }).expect(200);   // no "add options" problem for a theory question
  const q = (await call(root, 'admin', 'reviewQueue')).body.queue.find((x) => x.course.id === id);
  await call(root, 'admin', 'approveCourse', { versionId: q.versionId }).expect(200);
  await call(teacher, 'courses', 'publish', { id }).expect(200);
  return id;
}
const pendingFor = async (who, id) => (await call(who, 'marking', 'queue', { courseId: id }).expect(200)).body.attempts;
const mark = (attemptId, th, comment = '') => call(teacher, 'marking', 'mark', { attemptId, marks: { th: { score: th, comment } } });

describe('Theory questions', () => {
  test('learners see the question, its marks and word limit, but never the marking guide', async () => {
    const id = await course('Theory View');
    const s = await registerStudent('Theory Reader');
    await buy(s, id);
    const { quiz } = (await call(s.a, 'learn', 'quiz', { courseId: id, quizId: 'q1' }).expect(200)).body;
    const th = quiz.questions.find((q) => q.id === 'th');
    assert.deepEqual(th, { id: 'th', type: 'theory', prompt: 'Explain why a shop should keep a daily cash book.', options: [], marks: 8, wordLimit: 20 });
    assert.ok(!JSON.stringify(quiz).includes('two examples'), 'no marking guide');
  });

  test('a quiz with a theory answer waits for marking; the learner cannot try again meanwhile', async () => {
    const id = await course('Theory Pending');
    const s = await registerStudent('Pending Learner');
    await buy(s, id);
    await call(s.a, 'learn', 'submitQuiz', { courseId: id, quizId: 'q1', answers: answers('word '.repeat(21)) }).expect(400);   // over the word limit
    const r = await call(s.a, 'learn', 'submitQuiz', { courseId: id, quizId: 'q1', answers: answers() }).expect(200);
    assert.equal(r.body.result.pending, true);
    assert.equal(r.body.result.score, null);
    assert.equal(r.body.state.pending, true);
    assert.equal(r.body.state.passed, false);
    assert.equal(r.body.state.attemptsUsed, 1);
    assert.equal((await call(s.a, 'learn', 'submitQuiz', { courseId: id, quizId: 'q1', answers: answers() }).expect(409)).body.code, 'QUIZ_PENDING');
    const { attempts } = (await call(s.a, 'learn', 'quiz', { courseId: id, quizId: 'q1' })).body;
    assert.equal(attempts[0].pending, true);
    const { rows } = await pool.query(`SELECT n.title FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.name = 'Marking Teacher' AND n.type = 'marking'`);
    assert.ok(rows.some((n) => n.title === 'Waiting for marking: Cash book check'), 'the teacher is told');
  });

  test('"Waiting for marking": the teacher and Admins see it; only the teacher can mark; other teachers and learners cannot see it', async () => {
    const id = await course('Theory Queue');
    const s = await registerStudent('Queued Learner');
    await buy(s, id);
    await call(s.a, 'learn', 'submitQuiz', { courseId: id, quizId: 'q1', answers: answers() }).expect(200);
    const [mine] = await pendingFor(teacher, id);
    assert.equal(mine.learner.name, 'Queued Learner');
    assert.equal(mine.quiz.title, 'Cash book check');
    assert.equal(mine.canMark, true);
    const [adminView] = await pendingFor(root, id);
    assert.equal(adminView.attemptId, mine.attemptId);
    assert.equal(adminView.canMark, false);
    assert.equal((await pendingFor(otherTeacher, id)).length, 0);
    await call(s.a, 'marking', 'queue', {}).expect(403);

    const detail = (await call(teacher, 'marking', 'get', { attemptId: mine.attemptId }).expect(200)).body;
    assert.equal(detail.questions.length, 1);
    assert.equal(detail.questions[0].guide, 'Mentions tracking cash; two examples.');
    assert.match(detail.questions[0].answer, /missing cash is spotted/);
    assert.deepEqual(detail.auto, { correct: 2, total: 2 });
    await call(root, 'marking', 'get', { attemptId: mine.attemptId }).expect(200);
    await call(otherTeacher, 'marking', 'get', { attemptId: mine.attemptId }).expect(403);
    await call(root, 'marking', 'mark', { attemptId: mine.attemptId, marks: { th: { score: 8 } } }).expect(403);
    await call(otherTeacher, 'marking', 'mark', { attemptId: mine.attemptId, marks: { th: { score: 8 } } }).expect(403);
  });

  test('the teacher awards a score and a comment; the learner gets the result, the comment and the certificate', async () => {
    const id = await course('Theory Marked');
    const s = await registerStudent('Marked Learner');
    await buy(s, id);
    await call(s.a, 'learn', 'completeLesson', { courseId: id, lessonId: 't1' }).expect(200);
    await call(s.a, 'learn', 'submitQuiz', { courseId: id, quizId: 'q1', answers: answers() }).expect(200);
    const [a] = await pendingFor(teacher, id);
    await call(teacher, 'marking', 'mark', { attemptId: a.attemptId, marks: {} }).expect(400);   // every theory question needs a score
    await mark(a.attemptId, 9).expect(400);                                                        // worth at most 8
    await mark(a.attemptId, 5.3).expect(400);                                                      // whole or half marks
    const r = await mark(a.attemptId, 6, 'Good point on missing cash. Add a second example next time.').expect(200);
    assert.equal(r.body.score, 80, '2 auto points + 6 of 8 = 8 of 10');
    assert.equal(r.body.passed, true);
    assert.ok(r.body.certificate?.code, 'passing the last required quiz completes the course');
    await mark(a.attemptId, 6).expect(409);   // already marked

    const view = (await call(s.a, 'learn', 'quiz', { courseId: id, quizId: 'q1' })).body;
    assert.equal(view.state.passed, true);
    assert.equal(view.state.pending, false);
    assert.equal(view.attempts[0].score, 80);
    assert.deepEqual(view.attempts[0].marks.th, { score: 6, max: 8, comment: 'Good point on missing cash. Add a second example next time.' });
    assert.equal((await pendingFor(teacher, id)).length, 0);
    const marked = (await call(teacher, 'marking', 'queue', { courseId: id, status: 'graded' })).body.attempts;
    assert.equal(marked[0].score, 80);
    assert.equal(marked[0].markedBy, 'Marking Teacher');
    const { rows: [audit] } = await pool.query(`SELECT actor_role, new_values FROM audit_logs WHERE action = 'quiz.mark' ORDER BY created_at DESC LIMIT 1`);
    assert.equal(audit.actor_role, 'teacher');
    assert.equal(audit.new_values.score, 80);
  });

  test('a low mark fails the attempt; the learner tries again; the last failed attempt locks the quiz as usual', async () => {
    const id = await course('Theory Fails');
    const s = await registerStudent('Trying Learner');
    await buy(s, id);
    for (let i = 1; i <= 3; i++) {
      const sub = await call(s.a, 'learn', 'submitQuiz', { courseId: id, quizId: 'q1', answers: answers() }).expect(200);
      assert.equal(sub.body.state.attemptsUsed, i);
      const [a] = await pendingFor(teacher, id);
      const r = await mark(a.attemptId, 2, 'Too short.').expect(200);
      assert.equal(r.body.score, 40);
      assert.equal(r.body.passed, false);
    }
    const { state } = (await call(s.a, 'learn', 'quiz', { courseId: id, quizId: 'q1' })).body;
    assert.ok(state.lockedUntil, 'locked after the third failed attempt');
    await call(s.a, 'learn', 'submitQuiz', { courseId: id, quizId: 'q1', answers: answers() }).expect(423);
  });
});
