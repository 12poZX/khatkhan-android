// Khatkhan Android worker: runs the upstream Khatkhan browser reader
// (khatkhan.js and friends, Apache-2.0) off the UI thread, fully offline.
// Models and vendor files are served from inside the APK.
//
// In:
//   { type:'begin', title }                    start a new document session
//   { type:'page', image:{w,h,c:3,data} }      read one page (data transferred)
//   { type:'nastaliq', on }                    load/enable the Nastaliq reader
//   { type:'export', format }                  'pdf' | 'docx' | 'searchable'
// Out:
//   { type:'ready', threads } { type:'progress', ... } { type:'lines', lines, ms }
//   { type:'nastaliq', on } { type:'file', format, bytes, ms } { type:'error', message }
import './polyfill.js'
import * as ort from './vendor/ort.wasm.min.mjs'
import bidiFactory from './vendor/bidi.min.mjs'
import { Reader } from './khatkhan.js'

ort.env.wasm.wasmPaths = new URL('./vendor/', import.meta.url).href
// Several threads only where the page is cross-origin isolated (the app
// serves COOP/COEP headers); otherwise one thread, as upstream does.
// One thread only: threaded WASM in an Android WebView worker can fail
// mid-run on real phones (undefined tensors), breaking every read.
ort.env.wasm.numThreads = 1
ort.env.logLevel = 'error'

async function bytes(path) {
  const r = await fetch(new URL(path, import.meta.url))
  if (!r.ok) throw new Error(`${path}: ${r.status}`)
  return new Uint8Array(await r.arrayBuffer())
}
const text = (b) => new TextDecoder().decode(b)
const gunzip = (b) => new Response(
  new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).text()

async function makeReader() {
  const { files, detPP } = JSON.parse(text(await bytes('./models/manifest.json')))
  const get = (f) => (files[f] ? bytes(`./models/${f}`) : null)
  const [det, rec, dict, lexicon, words, numbers, finder, meta] = await Promise.all(
    ['det.onnx', 'rec.onnx', 'rec.dict.txt', 'lexicon.txt.gz', 'words.tsv.gz',
     'numbers.onnx', 'nastaliq.onnx', 'rec.json'].map(get))
  return Reader.create({
    ort, bidi: bidiFactory(), det, rec, dict: text(dict),
    lexicon: await gunzip(lexicon), words: await gunzip(words),
    detPP, numbers, finder,
    recMeta: meta && JSON.parse(text(meta)),
    sessionOptions: { executionProviders: ['wasm'] },
  })
}

let typeset = null
async function loadTypeset() {
  const [hb, ts, cv, naskh400, naskh700, vazirmatn] = await Promise.all([
    import('./vendor/harfbuzz/index.mjs'), import('./typeset.js'), import('./convert.js'),
    ...['NotoNaskhArabic-Regular.ttf', 'NotoNaskhArabic-Bold.ttf', 'Vazirmatn-Variable.ttf']
      .map((f) => bytes(`./vendor/${f}`))])
  ts.useBidi(bidiFactory())
  return { Book: cv.Book, ...(await cv.faces(hb, { naskh400, naskh700, vazirmatn })) }
}

// A piece of a page as JPEG, for what stays a picture in the PDF/Word file.
async function encode(img, [x0, y0, x1, y1], quality = 88) {
  const w = x1 - x0, h = y1 - y0, rgba = new Uint8ClampedArray(w * h * 4)
  for (let y = 0; y < h; y++) {
    let s = 3 * ((y0 + y) * img.w + x0), d = 4 * y * w
    for (let x = 0; x < w; x++, s += 3, d += 4) {
      rgba[d] = img.data[s]; rgba[d + 1] = img.data[s + 1]
      rgba[d + 2] = img.data[s + 2]; rgba[d + 3] = 255
    }
  }
  const c = new OffscreenCanvas(w, h)
  c.getContext('2d').putImageData(new ImageData(rgba, w, h), 0, 0)
  return new Uint8Array(await (await c.convertToBlob(
    { type: 'image/jpeg', quality: quality / 100 })).arrayBuffer())
}

// Whole page -> JPEG bytes, so a long document does not hold every page's
// raw pixels in memory while waiting for an export.
async function pageJpeg(img) {
  const rgba = new Uint8ClampedArray(img.w * img.h * 4)
  for (let i = 0, k = 0; i < img.data.length; i += 3, k += 4) {
    rgba[k] = img.data[i]; rgba[k + 1] = img.data[i + 1]
    rgba[k + 2] = img.data[i + 2]; rgba[k + 3] = 255
  }
  const c = new OffscreenCanvas(img.w, img.h)
  c.getContext('2d').putImageData(new ImageData(rgba, img.w, img.h), 0, 0)
  return new Uint8Array(await (await c.convertToBlob(
    { type: 'image/jpeg', quality: 0.92 })).arrayBuffer())
}

async function jpegImage(jpeg) {
  const bmp = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' }))
  const g = new OffscreenCanvas(bmp.width, bmp.height)
    .getContext('2d', { willReadFrequently: true })
  g.fillStyle = '#fff'; g.fillRect(0, 0, bmp.width, bmp.height)
  g.drawImage(bmp, 0, 0)
  const rgba = g.getImageData(0, 0, bmp.width, bmp.height).data
  const data = new Uint8Array(bmp.width * bmp.height * 3)
  for (let i = 0, k = 0; i < rgba.length; i += 4) {
    data[k++] = rgba[i]; data[k++] = rgba[i + 1]; data[k++] = rgba[i + 2]
  }
  return { w: bmp.width, h: bmp.height, c: 3, data }
}

function shrink(img) {
  if (!img || img.w < 800 || img.h < 800) return null
  const w = Math.floor(img.w / 2), h = Math.floor(img.h / 2)
  const data = new Uint8Array(w * h * 3)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = ((2 * y) * img.w + 2 * x) * 3, d = (y * w + x) * 3
    data[d] = img.data[s]; data[d + 1] = img.data[s + 1]; data[d + 2] = img.data[s + 2]
  }
  return { w, h, c: 3, data }
}
const failed = (e) => postMessage({ type: 'error', message: String((e && e.message) || e), stack: String((e && e.stack) || '') })
const making = makeReader()
making.then(() => postMessage({
  type: 'ready', threads: ort.env.wasm.numThreads,
  isolated: !!self.crossOriginIsolated,
}), failed)

// Session: pages kept as JPEG + their reading, for the exports.
let session = { title: '', pages: [] }
let nastaliqLoaded = false

self.onmessage = async ({ data: m }) => {
  try {
    const reader = await making
    if (m.type === 'begin') {
      session = { title: m.title || '', pages: [] }
      postMessage({ type: 'begun' })
    } else if (m.type === 'nastaliq') {
      if (m.on && !nastaliqLoaded) {
        postMessage({ type: 'progress', stage: 'nastaliq-load', done: 0, total: 1 })
        const [rec, dict, meta] = await Promise.all([
          bytes('./models/nastaliq-rec.onnx'),
          bytes('./models/nastaliq-rec.dict.txt'),
          bytes('./models/nastaliq-rec.json').catch(() => null),
        ])
        await reader.addNastaliq({
          rec, dict: text(dict),
          recMeta: meta && JSON.parse(text(meta)),
          sessionOptions: { executionProviders: ['wasm'] },
        })
        nastaliqLoaded = true
      }
      reader.useNastaliq(!!m.on)
      postMessage({ type: 'nastaliq', on: !!m.on })
    } else if (m.type === 'page') {
      const t = performance.now()
      let lines
      try {
        lines = await reader.readPage(m.image,
          (stage, done, total) => postMessage({ type: 'progress', stage, done, total }))
      } catch (e) {
        // One retry at half size: large photos can exhaust the WebView
        // worker's memory and surface as undefined tensors.
        const small = shrink(m.image)
        if (!small) throw e
        lines = await reader.readPage(small,
          (stage, done, total) => postMessage({ type: 'progress', stage, done, total }))
      }
      const jpeg = await pageJpeg(m.image)
      session.pages.push({ jpeg, w: m.image.w, h: m.image.h })
      postMessage({
        type: 'lines', ms: performance.now() - t, page: session.pages.length,
        lines: lines.map(({ box, text, conf, weakestDigit, unsure, nastaliq, edition, raised }) =>
          ({ box, text, conf, weakestDigit, unsure, nastaliq, edition, raised })),
      })
    } else if (m.type === 'export') {
      if (!session.pages.length) throw new Error('no page read yet')
      const t = performance.now()
      typeset = typeset || await loadTypeset()
      const book = new typeset.Book({
        reader, regular: typeset.regular, bold: typeset.bold, encode,
        title: session.title, word: m.format === 'docx',
        searchable: m.format === 'searchable',
      })
      // Book reads each page again itself, with table-finding on, so the
      // laid-out document gets the full document pipeline (as upstream).
      for (let i = 0; i < session.pages.length; i++) {
        postMessage({ type: 'progress', stage: 'export', done: i, total: session.pages.length })
        const img = await jpegImage(session.pages[i].jpeg)
        const { error } = await book.add(img)
        if (error) postMessage({ type: 'note', message: `page ${i + 1}: ${error.message || error}` })
      }
      postMessage({ type: 'progress', stage: 'export', done: session.pages.length, total: session.pages.length })
      let out
      if (m.format === 'docx') {
        out = (await book.finishDocx()).bytes
      } else {
        const { parts } = await book.finish()
        out = new Uint8Array(await new Blob(parts).arrayBuffer())
      }
      postMessage({ type: 'file', format: m.format, bytes: out, ms: performance.now() - t },
        [out.buffer])
    }
  } catch (e) { failed(e) }
}
