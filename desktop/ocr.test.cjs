'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { readPage, parseTsv, validateOptions, pdfResourceDirectories } = require('./runtime/ocr.cjs');

function scannedPdf() {
  const { createCanvas } = require('@napi-rs/canvas');
  const canvas = createCanvas(1600, 400), context = canvas.getContext('2d');
  context.fillStyle = 'white'; context.fillRect(0, 0, 1600, 400);
  context.fillStyle = 'black'; context.font = 'bold 80px sans-serif';
  context.fillText('LIVE EQUIPO 12345', 80, 210);
  const jpeg = canvas.toBuffer('image/jpeg');
  const content = Buffer.from('q 800 0 0 200 0 0 cm /Im1 Do Q');
  const objects = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 800 200] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>'),
    Buffer.concat([Buffer.from('<< /Type /XObject /Subtype /Image /Width 1600 /Height 400 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length '+jpeg.length+' >>\nstream\n'), jpeg, Buffer.from('\nendstream')]),
    Buffer.concat([Buffer.from('<< /Length '+content.length+' >>\nstream\n'),content,Buffer.from('\nendstream')])
  ];
  const chunks = [Buffer.from('%PDF-1.4\n')], offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(chunks.reduce((n, chunk) => n + chunk.length, 0));
    chunks.push(Buffer.from((i+1)+' 0 obj\n'), objects[i], Buffer.from('\nendobj\n'));
  }
  const xref = chunks.reduce((n, chunk) => n + chunk.length, 0);
  chunks.push(Buffer.from('xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF'));
  return Buffer.concat(chunks);
}

test('OCR valida entradas antes de crear un worker', async () => {
  await assert.rejects(readPage(Buffer.alloc(0)), { code: 'EQUIPMENT_PDF_OCR_REVIEW' });
  assert.throws(() => validateOptions(Buffer.from('pdf'), { pageNumber: 0 }), /página PDF válida/);
  assert.throws(() => validateOptions(Buffer.from('pdf'), { timeoutMs: Infinity }), /página PDF válida/);
});

test('PDFJS recibe rutas locales con barra final válida en Windows y macOS', () => {
  assert.deepEqual(pdfResourceDirectories('D:\\Aplicaciones\\Equipo Live\\node_modules\\pdfjs-dist', path.win32), {
    cMapUrl: 'D:/Aplicaciones/Equipo Live/node_modules/pdfjs-dist/cmaps/',
    standardFontDataUrl: 'D:/Aplicaciones/Equipo Live/node_modules/pdfjs-dist/standard_fonts/',
    wasmUrl: 'D:/Aplicaciones/Equipo Live/node_modules/pdfjs-dist/wasm/'
  });
  assert.deepEqual(pdfResourceDirectories('/Applications/Equipo Live/node_modules/pdfjs-dist', path.posix), {
    cMapUrl: '/Applications/Equipo Live/node_modules/pdfjs-dist/cmaps/',
    standardFontDataUrl: '/Applications/Equipo Live/node_modules/pdfjs-dist/standard_fonts/',
    wasmUrl: '/Applications/Equipo Live/node_modules/pdfjs-dist/wasm/'
  });
});

test('OCR mantiene coordenadas, confianza y revisión obligatoria', () => {
  const header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
  const parsed = parseTsv(header+'\n5\t1\t1\t1\t1\t1\t100\t200\t80\t20\t82\tEquipo', { dpi: 200, pageHeight: 800, pageNumber: 3 });
  assert.equal(parsed.requiresReview, true);
  assert.equal(parsed.minimumConfidence, 82);
  assert.equal(parsed.uncertain.length, 1);
  assert.equal(parsed.items[0].ocrLineId, 'ocr:3:1:1:1:1');
  assert.equal(parsed.items[0].transform[4], 36);
});

test('OCR termina un trabajo vencido sin procesos externos', { timeout: 10000 }, async () => {
  await assert.rejects(readPage(scannedPdf(), { timeoutMs: 1 }), /tiempo de seguridad/);
});

test('OCR real reconoce un PDF escaneado usando WASM e idiomas incluidos', { timeout: 90000 }, async () => {
  const result = await readPage(scannedPdf(), { timeoutMs: 60000 });
  assert.match(result.items.map(item => item.str).join(' '), /LIVE EQUIPO 12345/);
  assert.equal(result.requiresReview, true);
  assert.ok(result.items.every(item => Number.isFinite(item.ocrConfidence) && item.ocrPosition.width > 0));
});
