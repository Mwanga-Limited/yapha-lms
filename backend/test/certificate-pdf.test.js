import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import PDFDocument from 'pdfkit';
import { FONTS, certificatePdf, fontFor } from '../src/lib/certificate-pdf.js';

const base = {
  code: 'EL-7K2M-Q9XD-4HTR', recipient_name: 'Amara Okafor', member_code: 'YP-00427', course_title: 'Introduction to Digital Marketing',
  teacher_name: 'Tunde Bakare', issuer_name: 'Yapha Academy', issued_at: '2026-12-29T10:00:00Z',
};
const tenant = { slug: 'yapha', name: 'Yapha Academy', settings: {} };

/** Render to a Buffer. */
const render = (cert, opts = {}) => new Promise((resolve, reject) => {
  const doc = certificatePdf({ ...base, ...cert }, { tenant, ...opts });
  const parts = [];
  doc.on('data', (c) => parts.push(c)).on('end', () => resolve(Buffer.concat(parts))).on('error', reject);
});
const pages = (pdf) => (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;

describe('Certificate PDF design', () => {
  test('renders one landscape page with the brand fonts', async () => {
    const pdf = await render({});
    assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
    assert.equal(pages(pdf), 1);
    const s = pdf.toString('latin1');
    assert.match(s, /PlayfairDisplay-Bold/);
    assert.match(s, /Inter/);
    assert.match(s, /\/MediaBox \[0 0 841\.89 595\.28\]/);
  });

  test('very long names and course titles still fit on one page', async () => {
    const pdf = await render({
      recipient_name: 'Oluwaseyifunmi Adebayo-Okonkwo Chukwuemeka Babatunde',
      course_title: 'Advanced Financial Planning, Budgeting and Investment Strategies for Small and Medium Businesses in West Africa and Beyond',
    });
    assert.equal(pages(pdf), 1);
  });

  test('a name with Yoruba letters Playfair lacks (ṣ) is set in Inter, which has them', async () => {
    const doc = new PDFDocument();
    assert.equal(fontFor(doc, 'Adé Ọlágúnjú', FONTS.display, FONTS.bodyBold), FONTS.display);
    assert.equal(fontFor(doc, 'Ṣadé Ọlágúnjú', FONTS.display, FONTS.bodyBold), FONTS.bodyBold);
    assert.equal(pages(await render({ recipient_name: 'Ṣadé Ọlágúnjú' })), 1);
  });

  test('no logo, or a logo that cannot be read, still renders', async () => {
    assert.equal(pages(await render({}, { logo: null })), 1);
    assert.equal(pages(await render({}, { logo: Buffer.from('not an image') })), 1);
  });

  test('the Head of Faculty: with a signature image, without one, and with an unreadable one', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==', 'base64');
    const withSig = (await render({}, { signatory: { name: 'Oghenetega Osuzoka', title: 'Head of Faculty', image: png } })).toString('latin1');
    assert.match(withSig, /\/Subtype \/Image/);
    const without = (await render({}, { signatory: { name: 'Oghenetega Osuzoka' } })).toString('latin1');
    assert.doesNotMatch(without, /\/Subtype \/Image/);
    assert.equal(pages(await render({}, { signatory: { name: 'X', image: Buffer.from('nope') } })), 1);
  });
});
