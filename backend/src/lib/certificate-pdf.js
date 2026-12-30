import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { settingsOf, tenantName } from './tenant.js';

const font = (name) => fileURLToPath(new URL(`../../assets/fonts/${name}`, import.meta.url));
export const FONTS = {
  display: font('PlayfairDisplay_700Bold.ttf'),               // title
  displayItalic: font('PlayfairDisplay_400Regular_Italic.ttf'), // learner's name, date
  body: font('Inter_400Regular.ttf'),
  bodyBold: font('Inter_600SemiBold.ttf'),
};
const INK = '#1c1c24', MUTED = '#5b5b6b', LINE = '#9a9aa6', PAPER = '#fffdf8';

/** The largest size (down to min) at which text fits on one line of the given width. */
function fitSize(doc, text, width, max, min) {
  let size = max;
  while (size > min && doc.fontSize(size).widthOfString(text) > width) size -= 1;
  return size;
}

/** Use the preferred font only if it has every letter in the text (Playfair lacks some Yoruba letters, e.g. ṣ); otherwise the fallback. */
export function fontFor(doc, text, preferred, fallback) {
  doc.font(preferred);
  const f = doc._font?.font;
  const ok = !f?.hasGlyphForCodePoint || [...text].every((ch) => /\s/.test(ch) || f.hasGlyphForCodePoint(ch.codePointAt(0)));
  return ok ? preferred : fallback;
}

/** Corner ornament: two L-shaped lines and a diamond. sx/sy (±1) point it into the page. */
function corner(doc, x, y, sx, sy, color) {
  doc.save().lineWidth(1.2).strokeColor(color);
  doc.moveTo(x, y + sy * 46).lineTo(x, y).lineTo(x + sx * 46, y).stroke();
  doc.moveTo(x + sx * 8, y + sy * 30).lineTo(x + sx * 8, y + sy * 8).lineTo(x + sx * 30, y + sy * 8).stroke();
  doc.polygon([x + sx * 8, y + sy * 2], [x + sx * 14, y + sy * 8], [x + sx * 8, y + sy * 14], [x + sx * 2, y + sy * 8]).fill(color);
  doc.restore();
}

/** Divider under the title: line, diamond, line. */
function divider(doc, cx, y, half, color) {
  doc.save().lineWidth(0.9).strokeColor(color);
  doc.moveTo(cx - half, y).lineTo(cx - 8, y).stroke();
  doc.moveTo(cx + 8, y).lineTo(cx + half, y).stroke();
  doc.polygon([cx, y - 4], [cx + 4, y], [cx, y + 4], [cx - 4, y]).fill(color);
  doc.restore();
}

/** Rosette seal reading "CERTIFIED", centred on (0, 0): serrated accent disc, primary centre, ribbon tails. */
function seal(doc, { primary, accent }) {
  for (const [dx, rot] of [[-14, 1], [14, -1]]) {
    doc.polygon([dx - 11, 20], [dx + 11, 20], [dx + 11 + rot * 6, 86], [dx + rot * 3, 74], [dx - 11 + rot * 6, 86]).fill(accent);
  }
  const pts = [];
  for (let i = 0; i < 64; i++) {
    const r = i % 2 ? 50 : 55, a = (Math.PI * i) / 32;
    pts.push([r * Math.cos(a), r * Math.sin(a)]);
  }
  doc.polygon(...pts).fill(accent);
  doc.circle(0, 0, 44).fill(primary);
  doc.circle(0, 0, 39).lineWidth(0.8).stroke(accent);
  doc.fillColor('#ffffff').font(FONTS.bodyBold).fontSize(10).text('CERTIFIED', -40, -6, { width: 80, align: 'center', characterSpacing: 1.5 });
}

/**
 * The Head of Faculty's space: the signature image (when uploaded) above the line, then name and title under it.
 * Without a signature the space stays blank. An unreadable image is skipped, so the certificate still downloads.
 */
function signatureBlock(doc, left, width, lineY, { image, name, title }) {
  if (image) {
    try { doc.image(image, left + width / 2 - 80, lineY - 50, { fit: [160, 46], align: 'center', valign: 'bottom' }); } catch { /* unreadable image */ }
  }
  doc.moveTo(left, lineY).lineTo(left + width, lineY).lineWidth(0.8).stroke(LINE);
  if (name) doc.fillColor(INK).font(FONTS.bodyBold).fontSize(11).text(name, left, lineY + 6, { width, align: 'center', lineBreak: false, ellipsis: true });
  doc.fillColor(MUTED).font(FONTS.body).fontSize(9).text(title, left, lineY + (name ? 21 : 6), { width, align: 'center', lineBreak: false, ellipsis: true });
}

/**
 * Render a certificate as a landscape A4 PDF in the organisation's colours: framed page; logo, title, learner, course
 * centred; the Head of Faculty's signature, the seal and the issue date along the bottom.
 * signatory: { name, title, image } (image: a Buffer or file path, or null).
 */
export function certificatePdf(cert, { tenant, logo = null, signatory = {} } = {}) {
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 0, info: { Title: `Certificate ${cert.code}` } });
  const W = doc.page.width, H = doc.page.height, cx = W / 2;
  const { primaryColor: primary, accentColor: accent } = settingsOf(tenant).branding;
  const issuer = cert.issuer_name || tenantName(tenant);
  const issued = new Date(cert.issued_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });

  // Paper, frame, corners
  doc.rect(0, 0, W, H).fill(PAPER);
  doc.rect(18, 18, W - 36, H - 36).lineWidth(7).stroke(primary);
  doc.rect(30, 30, W - 60, H - 60).lineWidth(1).stroke(accent);
  const m = 40;
  corner(doc, m, m, 1, 1, accent); corner(doc, W - m, m, -1, 1, accent);
  corner(doc, m, H - m, 1, -1, accent); corner(doc, W - m, H - m, -1, -1, accent);

  // Logo (or the organisation's name), title
  const x = 100, w = W - 200;
  let logoDrawn = false;
  if (logo) {
    try { doc.image(logo, cx - 90, 58, { fit: [180, 44], align: 'center', valign: 'center' }); logoDrawn = true; } catch { /* unreadable image */ }
  }
  if (!logoDrawn) doc.fillColor(primary).font(FONTS.bodyBold).fontSize(16).text(issuer, x, 70, { width: w, align: 'center', lineBreak: false, ellipsis: true });
  doc.fillColor(primary).font(FONTS.display).fontSize(34).text('Certificate of Completion', x, 124, { width: w, align: 'center' });
  divider(doc, cx, 178, 110, accent);

  // Learner
  let y = 196;
  doc.fillColor(MUTED).font(FONTS.body).fontSize(12).text('This is to certify that', x, y, { width: w, align: 'center' });
  doc.font(fontFor(doc, cert.recipient_name, FONTS.displayItalic, FONTS.body));
  const nameW = W - 260;
  let nameSize = fitSize(doc, cert.recipient_name, nameW, 40, 26);
  if (doc.fontSize(nameSize).widthOfString(cert.recipient_name) <= nameW) {
    doc.fillColor(INK).text(cert.recipient_name, cx - nameW / 2, y + 22 + (40 - nameSize) / 2, { width: nameW, align: 'center', lineBreak: false });
    y += 76;
  } else {   // a very long name: two smaller lines
    nameSize = 28;
    while (nameSize > 16 && doc.fontSize(nameSize).heightOfString(cert.recipient_name, { width: nameW }) > nameSize * 1.35 * 2) nameSize -= 1;
    const h = Math.min(doc.heightOfString(cert.recipient_name, { width: nameW }), nameSize * 2.7);
    doc.fillColor(INK).text(cert.recipient_name, cx - nameW / 2, y + 22, { width: nameW, align: 'center', height: nameSize * 2.7, ellipsis: true });
    y += 28 + h;
  }
  doc.moveTo(cx - 190, y).lineTo(cx + 190, y).lineWidth(0.8).stroke(accent);

  // Course
  y += 24;
  doc.fillColor(MUTED).font(FONTS.body).fontSize(12).text('has successfully completed the online course', x, y, { width: w, align: 'center' });
  doc.font(FONTS.bodyBold);
  const tw = W - 240;
  let titleSize = 19;
  while (titleSize > 12 && doc.fontSize(titleSize).heightOfString(cert.course_title, { width: tw }) > titleSize * 1.25 * 2) titleSize -= 1;
  const titleH = Math.min(doc.heightOfString(cert.course_title, { width: tw, lineGap: 2 }), titleSize * 2.6);
  doc.fillColor(primary).text(cert.course_title, cx - tw / 2, y + 19, { width: tw, align: 'center', height: titleSize * 2.6, ellipsis: true, lineGap: 2 });
  doc.fillColor(MUTED).font(FONTS.body).fontSize(11).text(`offered by ${issuer}`, x, y + 25 + titleH, { width: w, align: 'center' });

  // Head of Faculty | seal | date
  const sy = H - 112, colW = 200, right = W - 110 - colW;
  signatureBlock(doc, 110, colW, sy, { image: signatory.image, name: signatory.name, title: signatory.title || 'Head of Faculty' });
  doc.fillColor(INK).font(FONTS.displayItalic).fontSize(15).text(issued, right, sy - 22, { width: colW, align: 'center', lineBreak: false });
  doc.moveTo(right, sy).lineTo(right + colW, sy).lineWidth(0.8).stroke(LINE);
  doc.fillColor(MUTED).font(FONTS.body).fontSize(9).text('Date issued', right, sy + 6, { width: colW, align: 'center' });
  doc.save().translate(cx, sy - 30).scale(0.85);
  seal(doc, { primary, accent });
  doc.restore();

  doc.fillColor(MUTED).font(FONTS.body).fontSize(8.5).text(`Certificate ID ${cert.code}`, x, H - 52, { width: w, align: 'center' });

  doc.end();
  return doc;
}
