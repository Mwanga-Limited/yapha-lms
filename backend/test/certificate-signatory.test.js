import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  agent, api, buy, call, correctAnswers, loginRoot, makeTeacher, pool, publishedCourse, registerStudent, resetDb, watchVideo,
} from './helpers.js';

// A real 1×1 PNG, so the PDF library can draw it.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==', 'base64');
const pdfBody = (r) => r.buffer(true).parse((res, cb) => { const d = []; res.on('data', (c) => d.push(c)); res.on('end', () => cb(null, Buffer.concat(d))); });

let root, teacher, courseId;
before(async () => {
  await resetDb();
  root = await loginRoot();
  teacher = await makeTeacher('Signatory Teacher', root);
  courseId = await publishedCourse(teacher.a, root, 'AI for Workplace Productivity & Business Process Outsourcing');
});
after(async () => { await pool.end(); });

const settings = async () => (await call(root, 'admin', 'settings').expect(200)).body;
async function saveCertificate(certificate, expect = 200) {
  const { settings: s, name } = await settings();
  return call(root, 'admin', 'updateSettings', { name, settings: { ...s, certificate: { ...s.certificate, ...certificate } } }).expect(expect);
}
async function finishCourse(name) {
  const s = await registerStudent(name);
  await buy(s, courseId);
  await call(s.a, 'learn', 'completeLesson', { courseId, lessonId: 'l1' }).expect(200);
  await call(s.a, 'learn', 'submitQuiz', { courseId, quizId: 'q1', answers: correctAnswers }).expect(200);
  const r = await watchVideo(s, courseId, 'l2');
  return r.body.certificate.code;
}

describe('Certificate signatory (Head of Faculty)', () => {
  test('defaults: no name, title "Head of Faculty", no signature', async () => {
    const { settings: s, signatureUrl } = await settings();
    assert.deepEqual(s.certificate, { facultyName: '', facultyTitle: 'Head of Faculty', signatureFileId: null });
    assert.equal(signatureUrl, null);
  });

  test('only Admins upload a signature; it is private, and Admins see it through a short-lived link', async () => {
    await teacher.a.post(api('upload') + '?purpose=signature').attach('file', PNG, { filename: 'sig.png', contentType: 'image/png' }).expect(403);
    await root.post(api('upload') + '?purpose=signature').attach('file', Buffer.from('%PDF'), { filename: 'sig.pdf', contentType: 'application/pdf' }).expect(400);
    const up = await root.post(api('upload') + '?purpose=signature').attach('file', PNG, { filename: 'sig.png', contentType: 'image/png' }).expect(200);
    assert.equal(up.body.file.url, null, 'private: no public address');
    await agent().get(`${api('files')}/${up.body.file.id}`).expect(403);

    await saveCertificate({ facultyName: 'Oghenetega Osuzoka', signatureFileId: up.body.file.id });
    const { settings: s, signatureUrl } = await settings();
    assert.equal(s.certificate.facultyName, 'Oghenetega Osuzoka');
    assert.match(signatureUrl, /sig=/);
    const img = await agent().get(signatureUrl).expect(200);
    assert.match(img.headers['content-type'], /image\/png/);
  });

  test('a file that is not an uploaded signature is refused', async () => {
    const logo = await root.post(api('upload') + '?purpose=logo').attach('file', PNG, { filename: 'logo.png', contentType: 'image/png' }).expect(200);
    const r = await saveCertificate({ signatureFileId: logo.body.file.id }, 400);
    assert.match(r.body.error, /Upload the signature first/);
    await saveCertificate({ signatureFileId: '00000000-0000-4000-8000-000000000000' }, 400);
    await saveCertificate({ facultyName: 'x'.repeat(81) }, 400);
  });

  test('the Head of Faculty is copied onto a certificate when issued; a later change does not alter it', async () => {
    const { settings: before } = await settings();
    const code = await finishCourse('Amara Okafor');
    const { rows: [c] } = await pool.query(`SELECT * FROM certificates WHERE code = $1`, [code]);
    assert.equal(c.signatory_name, 'Oghenetega Osuzoka');
    assert.equal(c.signatory_title, 'Head of Faculty');
    assert.equal(c.signature_file_id, before.certificate.signatureFileId);

    await saveCertificate({ facultyName: 'New Head', facultyTitle: 'Dean', signatureFileId: null });
    const { rows: [again] } = await pool.query(`SELECT * FROM certificates WHERE code = $1`, [code]);
    assert.equal(again.signatory_name, 'Oghenetega Osuzoka');
    assert.equal(again.signature_file_id, before.certificate.signatureFileId);

    const pdf = await pdfBody(agent().get(`${api('certificates')}/${code}?format=pdf`)).expect(200);
    assert.equal(pdf.body.subarray(0, 4).toString(), '%PDF');
    assert.ok(pdf.body.toString('latin1').includes('/Subtype /Image'), 'the signature is printed');

    const next = await finishCourse('Bola Ade');
    const { rows: [n] } = await pool.query(`SELECT signatory_name, signatory_title, signature_file_id FROM certificates WHERE code = $1`, [next]);
    assert.deepEqual(n, { signatory_name: 'New Head', signatory_title: 'Dean', signature_file_id: null });
  });

  test('certificates issued before this change still download (they use the current settings)', async () => {
    const code = await finishCourse('Older Learner');
    await pool.query(`UPDATE certificates SET signatory_name = NULL, signatory_title = NULL, signature_file_id = NULL WHERE code = $1`, [code]);
    const pdf = await pdfBody(agent().get(`${api('certificates')}/${code}?format=pdf`)).expect(200);
    assert.equal(pdf.body.subarray(0, 4).toString(), '%PDF');
  });

  test('preview: Admins only', async () => {
    await agent().get(`${api('certificates')}/preview`).expect(401);
    await teacher.a.get(`${api('certificates')}/preview`).expect(403);
    const r = await pdfBody(root.get(`${api('certificates')}/preview`)).expect(200);
    assert.equal(r.body.subarray(0, 4).toString(), '%PDF');
    assert.match(r.headers['content-type'], /application\/pdf/);
  });
});
