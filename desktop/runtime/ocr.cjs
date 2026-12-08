'use strict';
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const failure = message => Object.assign(new Error(message), { code: 'EQUIPMENT_PDF_OCR_REVIEW', statusCode: 400 });

function parseTsv(tsv,{pageNumber=1,dpi=200,pageHeight=800}={}) {
  const rows = String(tsv).split(/\r?\n/), words = [], uncertain = [];
  const headings = rows.shift()?.split('\t') || [];
  const at = Object.fromEntries(headings.map((name,index)=>[name,index]));
  if (!['level','page_num','block_num','par_num','line_num','word_num','left','top','width','height','conf','text'].every(name=>Number.isInteger(at[name]))) throw failure('La lectura OCR no devolvió posiciones verificables. Use un PDF digital o el Excel original.');
  for (const row of rows) {
    const fields=row.split('\t'), value=fields.slice(at.text).join('\t').trim();
    if(Number(fields[at.level])!==5 || !value)continue;
    const [left,top,width,height,confidence]=['left','top','width','height','conf'].map(name=>Number(fields[at[name]]));
    if(![left,top,width,height,confidence].every(Number.isFinite)||left<0||top<0||width<0||height<=0)throw failure('Hay posiciones OCR incompletas. No se cargaron cantidades inferidas.');
    const [page,block,paragraph,line,word]=['page_num','block_num','par_num','line_num','word_num'].map(name=>Number(fields[at[name]]));
    if(![page,block,paragraph,line,word].every(value=>Number.isInteger(value)&&value>0))throw failure('La lectura OCR no devolvió líneas verificables. Use un PDF digital o el Excel original.');
    // Tesseract identifies complete text lines. Glyph bottoms differ for accents,
    // capitals and descenders; keep their exact geometry while retaining this key.
    const scale=72/dpi, item={str:value,transform:[1,0,0,height*scale,left*scale,pageHeight-(top+height)*scale],width:width*scale,height:height*scale,ocrConfidence:confidence,
      ocrLineId:`ocr:${pageNumber}:${page}:${block}:${paragraph}:${line}`,ocrPosition:{page,block,paragraph,line,word,left,top,width,height}};
    words.push(item);
    if(words.length>10000)throw failure('La página supera el límite de seguridad de 10,000 fragmentos OCR. Divida el documento sin eliminar información.');
    if(confidence<90)uncertain.push({page:pageNumber,text:value,confidence,left,top,width,height});
  }
  if(!words.length)throw failure(`Página ${pageNumber}: no se pudo reconocer texto legible. Use un escaneo más claro, un PDF digital o el Excel original.`);
  return {items:words,uncertain,minimumConfidence:Math.min(...words.map(word=>word.ocrConfidence)),requiresReview:true};
}


function validateOptions(buffer, options = {}) {
  if (!(Buffer.isBuffer(buffer) || buffer instanceof Uint8Array) || !buffer.length || buffer.length > 64 * 1024 * 1024) throw failure('No se recibió un PDF válido dentro del límite de 64 MB para OCR.');
  const { pageNumber = 1, dpi = 200, timeoutMs = 20000 } = options;
  if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > 100 || !Number.isFinite(dpi) || dpi <= 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw failure('No se recibió una página PDF válida para OCR.');
  return { pageNumber, dpi: Math.min(dpi, 200), timeoutMs: Math.min(timeoutMs, 120000) };
}

function pdfResourceDirectories(packageRoot, pathApi = path) {
  // PDFJS requires a literal trailing slash, including on Windows. Its Node
  // factories read these filesystem paths directly; file: URLs are not accepted.
  const directory = name => pathApi.join(packageRoot, name).split(pathApi.sep).join('/') + '/';
  return { cMapUrl: directory('cmaps'), standardFontDataUrl: directory('standard_fonts'), wasmUrl: directory('wasm') };
}

async function recognizePdfPage(buffer, options) {
  // The worker is terminated on timeout, including rendering and its OCR worker.
  // No source PDFs or recognized text are written to disk.
  const worker = new Worker(__filename, { workerData: { kind: 'live-offline-ocr', bytes: new Uint8Array(buffer), options }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 512 } });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(failure('La lectura OCR excedió el tiempo de seguridad. Use un escaneo más claro o el Excel original.')), options.timeoutMs);
      const finish = callback => value => { clearTimeout(timer); callback(value); };
      worker.once('message', finish(message => message.error ? reject(failure(message.error)) : resolve(message.result)));
      worker.once('error', finish(() => reject(failure('No se pudo iniciar el lector OCR local.'))));
      worker.once('exit', finish(() => reject(failure('El lector OCR local terminó antes de completar la página.'))));
    });
  } finally { await worker.terminate(); }
}

async function readPage(buffer, options = {}) {
  const settings = validateOptions(buffer, options);
  // Both language files must share one langPath. Copy only the included public
  // models; a parent-owned directory can be removed even after worker timeout.
  const languageDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'live-offline-ocr-'));
  try {
    for (const code of ['spa', 'eng']) {
      const packageRoot = path.dirname(require.resolve('@tesseract.js-data/' + code + '/package.json'));
      await fs.copyFile(path.join(packageRoot, '4.0.0_best_int', code + '.traineddata.gz'), path.join(languageDirectory, code + '.traineddata.gz'));
    }
    const result = await recognizePdfPage(buffer, { ...settings, languageDirectory });
    return parseTsv(result.tsv, { pageNumber: settings.pageNumber, dpi: result.dpi, pageHeight: result.pageHeight });
  } catch (error) {
    if (error.code === 'EQUIPMENT_PDF_OCR_REVIEW') throw error;
    throw failure('No se pudieron abrir los idiomas incluidos del lector OCR local.');
  } finally { await fs.rm(languageDirectory, { recursive: true, force: true }); }
}

async function executeOcr() {
  const canvasModule = require('@napi-rs/canvas');
  for (const name of ['DOMMatrix', 'ImageData', 'Path2D']) if (!globalThis[name]) globalThis[name] = canvasModule[name];
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdfRoot = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const loading = getDocument({ data: workerData.bytes, isEvalSupported: false, disableFontFace: true, useSystemFonts: true, useWorkerFetch: false, stopAtErrors: true, maxImageSize: 16000000, ...pdfResourceDirectories(pdfRoot), cMapPacked: true });
  let document, ocr;
  try {
    document = await loading.promise;
    if (workerData.options.pageNumber > document.numPages || document.numPages > 100) throw failure('El PDF no contiene una página válida o supera el límite de 100 páginas.');
    const page = await document.getPage(workerData.options.pageNumber);
    const base = page.getViewport({ scale: 1 });
    if (![base.width, base.height].every(value => Number.isFinite(value) && value > 0)) throw failure('El PDF no contiene dimensiones de página válidas para OCR.');
    const dpi = Math.min(workerData.options.dpi, 72 * Math.sqrt(16000000 / (base.width * base.height)));
    if (dpi < 50) throw failure('La página es demasiado grande para reconocerla dentro del límite de memoria. Use el Excel original o divida la página.');
    const viewport = page.getViewport({ scale: dpi / 72 });
    const canvas = canvasModule.createCanvas(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)));
    await page.render({ canvasContext: canvas.getContext('2d'), viewport, canvas }).promise;
    const image = await canvas.encode('png');
    page.cleanup();
    const { createWorker, PSM } = require('tesseract.js');
    ocr = await createWorker('spa+eng', 1, { workerPath: __filename, langPath: workerData.options.languageDirectory, cacheMethod: 'none', gzip: true, errorHandler: () => {} });
    await ocr.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK, user_defined_dpi: String(Math.round(dpi)) });
    const result = await ocr.recognize(image, {}, { tsv: true, text: false });
    if (typeof result.data.tsv !== 'string') throw failure('El lector OCR local no devolvió posiciones verificables.');
    // The WASM API emits TSV rows; the command-line program adds this header.
    const header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
    const tsv = result.data.tsv.startsWith('level\t') ? result.data.tsv : header + '\n' + result.data.tsv;
    return { tsv, dpi, pageHeight: base.height, pageWidth: base.width };
  } finally {
    if (ocr) await ocr.terminate();
    await loading.destroy();
  }
}

if (!isMainThread) {
  // Worker threads have independent globals; guard both rasterization and the
  // nested Tesseract worker before loading any third-party module.
  require('./backend-entry.cjs').installNetworkGuard();
  if (workerData?.kind === 'live-offline-ocr') {
    executeOcr().then(result => parentPort.postMessage({ result }), error => parentPort.postMessage({ error: error.code === 'EQUIPMENT_PDF_OCR_REVIEW' ? error.message : 'No se pudo verificar el texto del escaneo con el lector local. Use un PDF digital o el Excel original.' }));
  } else if (workerData == null) {
    require('tesseract.js/src/worker-script/node/index.js');
  }
}

module.exports = { readPage, parseTsv, validateOptions, pdfResourceDirectories };
