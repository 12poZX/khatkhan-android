// Khatkhan Android UI (Persian, RTL). The reading itself runs in worker.js
// on the upstream Khatkhan browser modules; this file only feeds it pages
// (camera / gallery / shared files / PDF pages) and shows the result.
import './polyfill.js'
import { LINE_CONF, DIGIT_CONF } from './khatkhan.js'
import { raisedIn } from './numbers.js'

const $ = (id) => document.getElementById(id)
const fa = (n) => Number(n).toLocaleString('fa-IR')
const MAX_SIDE = 2560        // larger pictures are shrunk before reading, as upstream's demo
const MAX_PDF_PAGES = 200
const Android = window.Android || null

let worker = null
let readyPromise = null
let waiter = null            // the one outstanding worker request
let busy = false
let sources = []             // [{blob, name}] kept so Nastaliq toggle can re-read
let pagesLines = []          // lines per page, as the worker returned them
let title = 'خط‌خوان'
let pageCtx = ''             // "صفحهٔ ۲ از ۵ · " prefix for progress
let editedText = null
let exportNotes = []

function setStatus(html, err = false) {
  const s = $('status')
  s.innerHTML = html
  s.className = err ? 'err' : ''
}
function setBar(frac) {
  const bar = $('bar')
  if (frac === null) { bar.style.display = 'none'; return }
  bar.style.display = 'block'
  $('barFill').style.width = `${Math.round(100 * Math.min(1, Math.max(0, frac)))}%`
}
function setBusy(on) {
  busy = on
  for (const id of ['camera', 'pick', 'nastaliq', 'copy', 'shareText', 'editBtn',
                    'saveTxt', 'savePdf', 'saveDocx', 'sharePdf', 'saveSearchable']) {
    $(id).disabled = on || !workerReady
  }
  $('cancel').style.display = on ? '' : 'none'
  if (!on) setBar(null)
}

let workerReady = false
function makeWorker() {
  workerReady = false
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
  readyPromise = new Promise((resolve, reject) => { worker._ready = { resolve, reject } })
  worker.onerror = (e) => {
    setStatus(`خطا: ${e.message || 'کارگر خواندن از کار افتاد'}`, true)
    if (waiter) { waiter.reject(new Error(e.message || 'worker error')); waiter = null }
    worker._ready.reject(new Error(e.message || 'worker error'))
  }
  worker.onmessage = ({ data: m }) => {
    if (m.type === 'ready') {
      workerReady = true
      worker._ready.resolve(m)
      if (!busy) {
        setStatus('آماده‌ام. یه عکس از صفحهٔ چاپی بده تا بخونمش.')
        setBusy(false)
      }
    } else if (m.type === 'progress') {
      const stages = {
        detect: 'پیدا کردن خط‌ها', read: `خواندن خط‌ها (${fa(m.done)} از ${fa(m.total)})`,
        order: 'مرتب‌سازی خط‌ها', export: `ساخت فایل، صفحهٔ ${fa(m.done + 1)} از ${fa(m.total)}`,
        'nastaliq-load': 'آماده‌سازی خوانندهٔ نستعلیق',
      }
      setStatus(`<span class="spin"></span>${pageCtx}${stages[m.stage] || m.stage}…`)
      if (m.total > 1) setBar(m.done / m.total)
    } else if (m.type === 'note') {
      exportNotes.push(m.message)
    } else if (m.type === 'error') {
      if (waiter) { waiter.reject(new Error(m.message)); waiter = null }
      else setStatus(`خطا: ${m.message}`, true)
    } else if (waiter && waiter.types.has(m.type)) {
      const w = waiter; waiter = null; w.resolve(m)
    }
  }
  return readyPromise
}
function ask(msg, types, transfer = []) {
  return new Promise((resolve, reject) => {
    waiter = { types: new Set(types), resolve, reject }
    worker.postMessage(msg, transfer)
  })
}

// ---------- page feeding ----------
async function imageToPage(blob) {
  let bmp
  try { bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' }) }
  catch { bmp = await createImageBitmap(blob) }
  const s = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height))
  const w = Math.round(bmp.width * s), h = Math.round(bmp.height * s)
  const c = document.createElement('canvas'); c.width = w; c.height = h
  const g = c.getContext('2d', { willReadFrequently: true })
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h)
  g.imageSmoothingQuality = 'high'; g.drawImage(bmp, 0, 0, w, h)
  bmp.close && bmp.close()
  return canvasToPage(c)
}
function canvasToPage(c) {
  const g = c.getContext('2d', { willReadFrequently: true })
  const rgba = g.getImageData(0, 0, c.width, c.height).data
  const data = new Uint8Array(c.width * c.height * 3)
  for (let i = 0, k = 0; i < rgba.length; i += 4) {
    data[k++] = rgba[i]; data[k++] = rgba[i + 1]; data[k++] = rgba[i + 2]
  }
  return { w: c.width, h: c.height, c: 3, data }
}

let pdfjs = null
async function pdfPages(blob, onPage) {
  if (!pdfjs) {
    pdfjs = await import('./vendor/pdfjs/pdf.min.mjs')
    pdfjs.GlobalWorkerOptions.workerSrc =
      new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href
  }
  const base = new URL('./vendor/pdfjs/', import.meta.url).href
  const task = pdfjs.getDocument({
    data: new Uint8Array(await blob.arrayBuffer()),
    cMapUrl: `${base}cmaps/`, cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    wasmUrl: `${base}wasm/`, iccUrl: `${base}iccs/`,
    verbosity: 0,
  })
  const doc = await task.promise
  const total = Math.min(doc.numPages, MAX_PDF_PAGES)
  if (doc.numPages > MAX_PDF_PAGES) {
    exportNotes.push(`PDF ${fa(doc.numPages)} صفحه داشت؛ ${fa(MAX_PDF_PAGES)} صفحهٔ اولش خوانده شد.`)
  }
  for (let i = 1; i <= total; i++) {
    const page = await doc.getPage(i)
    const v1 = page.getViewport({ scale: 1 })
    const scale = Math.max(0.5, Math.min(4, 2400 / Math.max(v1.width, v1.height)))
    const viewport = page.getViewport({ scale })
    const c = document.createElement('canvas')
    c.width = Math.round(viewport.width); c.height = Math.round(viewport.height)
    const g = c.getContext('2d', { willReadFrequently: true })
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height)
    await page.render({
      canvasContext: g, viewport, background: 'rgb(255,255,255)',
      annotationMode: pdfjs.AnnotationMode ? pdfjs.AnnotationMode.DISABLE : undefined,
    }).promise
    await onPage(canvasToPage(c), i, total, c)
    page.cleanup()
  }
  await task.destroy()
  return total
}

const isPdf = (s) => s.blob.type === 'application/pdf' || /\.pdf$/i.test(s.name || '')

async function processSources(list) {
  if (busy) return
  sources = list
  title = (list[0].name || 'خط‌خوان').replace(/\.[^.]*$/, '') || 'خط‌خوان'
  pagesLines = []; editedText = null; exportNotes = []
  $('edit').style.display = 'none'; $('result').style.display = ''
  $('editBtn').textContent = '✏️ ویرایش متن'
  $('previews').replaceChildren()
  setBusy(true)
  const t0 = performance.now()
  try {
    await readyPromise
    await ask({ type: 'begin', title }, ['begun'])
    let pageNo = 0
    for (const src of list) {
      if (isPdf(src)) {
        await pdfPages(src.blob, async (img, i, total, canvas) => {
          pageNo++
          pageCtx = total > 1 || list.length > 1 ? `صفحهٔ ${fa(i)} از ${fa(total)} · ` : ''
          if (i === 1) addPreview(canvas.toDataURL('image/jpeg', 0.7))
          setStatus(`<span class="spin"></span>${pageCtx}دارم می‌خونم…`)
          const m = await ask({ type: 'page', image: img }, ['lines'], [img.data.buffer])
          pagesLines.push(m.lines)
          showResult()
        })
      } else {
        pageNo++
        pageCtx = list.length > 1 ? `عکس ${fa(pageNo)} از ${fa(list.length)} · ` : ''
        addPreview(URL.createObjectURL(src.blob))
        setStatus(`<span class="spin"></span>${pageCtx}دارم می‌خونم…`)
        const img = await imageToPage(src.blob)
        const m = await ask({ type: 'page', image: img }, ['lines'], [img.data.buffer])
        pagesLines.push(m.lines)
        showResult()
      }
    }
    pageCtx = ''
    const lines = pagesLines.reduce((a, p) => a + p.length, 0)
    const secs = ((performance.now() - t0) / 1000).toFixed(1)
    setStatus(lines
      ? `تموم شد: ${fa(pagesLines.length)} صفحه، ${fa(lines)} خط، در ${fa(secs)} ثانیه.`
        + (exportNotes.length ? ' ' + exportNotes.join(' ') : '')
      : 'متنی پیدا نکردم. عکس رو نزدیک‌تر و صاف‌تر بگیر؛ متن باید چاپی باشه، نه دست‌خط.',
      !lines)
    $('resultCard').style.display = lines ? 'block' : 'none'
    if (lines) $('resultCard').scrollIntoView({ behavior: 'smooth', block: 'start' })
  } catch (e) {
    pageCtx = ''
    if (String(e.message).includes('password') || String(e.message).includes('Password')) {
      setStatus('این PDF رمز داره و نمی‌تونم بازش کنم.', true)
    } else if (!cancelled) {
      setStatus(`نشد: ${e.message}`, true)
    }
  } finally {
    cancelled = false
    setBusy(false)
  }
}

function addPreview(src) {
  if ($('previews').children.length >= 12) return
  const img = document.createElement('img')
  img.src = src; img.alt = ''
  $('previews').append(img)
}

// ---------- result ----------
function lineText(l) {
  const said = l.edition || l.text
  return raisedIn(said, l.raised, [])[0]
}
function plainText() {
  if (editedText !== null) return editedText
  return pagesLines.map((p) => p.map(lineText).join('\n')).join('\n\n')
}
function lineShown(l) {
  const p = document.createElement('p')
  const said = l.edition || l.text
  const spans = l.unsure.map((s) => [...s])
  if (l.weakestDigit !== null && l.weakestDigit < DIGIT_CONF) {
    for (const m of said.matchAll(/\S*\p{Nd}\S*/gu)) spans.push([m.index, m.index + m[0].length])
  }
  const [text, moved] = raisedIn(said, l.raised, spans)
  let last = 0
  for (const [a, b] of moved.sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    if (a < last) continue
    const mark = document.createElement('mark')
    mark.textContent = text.slice(a, b)
    p.append(text.slice(last, a), mark); last = b
  }
  p.append(text.slice(last))
  if (l.conf < LINE_CONF || l.nastaliq) p.className = 'doubt'
  return p
}
function showResult() {
  const box = $('result')
  box.replaceChildren()
  pagesLines.forEach((lines, i) => {
    if (pagesLines.length > 1) {
      const sep = document.createElement('div')
      sep.className = 'pageSep'; sep.textContent = `صفحهٔ ${fa(i + 1)}`
      box.append(sep)
    }
    box.append(...lines.map(lineShown))
  })
  if (pagesLines.length) $('resultCard').style.display = 'block'
}

// ---------- export / share ----------
function b64(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(s)
}
function deliver(name, mime, bytes, share) {
  if (Android) {
    if (share) Android.shareFile(name, mime, b64(bytes))
    else Android.saveFile(name, mime, b64(bytes))
  } else {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([bytes], { type: mime }))
    a.download = name; a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 60000)
  }
}
async function exportFile(format, share = false) {
  if (busy || !pagesLines.length) return
  setBusy(true); exportNotes = []
  pageCtx = ''
  setStatus('<span class="spin"></span>دارم فایل رو می‌سازم…')
  try {
    const m = await ask({ type: 'export', format }, ['file'])
    const names = {
      pdf: [`${title}-تایپی.pdf`, 'application/pdf'],
      searchable: [`${title}-جست‌وجوپذیر.pdf`, 'application/pdf'],
      docx: [`${title}.docx`,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    }
    const [name, mime] = names[format]
    deliver(name, mime, m.bytes, share)
    setStatus(`فایل آماده شد (${fa((m.bytes.length / 1024).toFixed(0))} کیلوبایت).`
      + (editedText !== null ? ' توجه: PDF و ورد از متن اصلی خوانده‌شده ساخته می‌شن، نه ویرایش تو.' : '')
      + (exportNotes.length ? ' ' + exportNotes.join(' ') : ''))
  } catch (e) {
    if (!cancelled) setStatus(`ساخت فایل نشد: ${e.message}`, true)
  } finally {
    cancelled = false
    setBusy(false)
  }
}

// ---------- wiring ----------
let cancelled = false
$('pick').onclick = () => $('file').click()
$('file').onchange = () => {
  const files = [...$('file').files]
  $('file').value = ''
  if (files.length) processSources(files.map((f) => ({ blob: f, name: f.name })))
}
$('camera').onclick = () => {
  if (Android && Android.takePhoto) Android.takePhoto()
  else $('file').click()
}
$('cancel').onclick = async () => {
  cancelled = true
  if (waiter) { waiter.reject(new Error('cancelled')); waiter = null }
  worker.terminate()
  pagesLines = []
  $('resultCard').style.display = 'none'
  setStatus('<span class="spin"></span>لغو شد؛ دارم خواننده رو دوباره آماده می‌کنم…')
  makeWorker()
  try { await readyPromise; setStatus('آماده‌ام. یه عکس از صفحهٔ چاپی بده تا بخونمش.') } catch {}
  setBusy(false)
}
$('nastaliq').onchange = async () => {
  const on = $('nastaliq').checked
  setBusy(true)
  try {
    await readyPromise
    await ask({ type: 'nastaliq', on }, ['nastaliq'])
    setStatus(on ? 'خوانندهٔ نستعلیق روشن شد.' : 'خوانندهٔ نستعلیق خاموش شد.')
  } catch (e) {
    $('nastaliq').checked = !on
    setStatus(`نشد: ${e.message}`, true)
    setBusy(false)
    return
  }
  setBusy(false)
  if (sources.length && pagesLines.length) processSources(sources)
}
$('copy').onclick = async () => {
  const t = plainText()
  if (Android && Android.copyText) { Android.copyText(t); setStatus('متن کپی شد.') }
  else { await navigator.clipboard.writeText(t); setStatus('متن کپی شد.') }
}
$('shareText').onclick = () => {
  const t = plainText()
  if (Android && Android.shareText) Android.shareText(t)
  else if (navigator.share) navigator.share({ text: t })
}
$('editBtn').onclick = () => {
  const ed = $('edit'), res = $('result')
  if (ed.style.display === 'none' || !ed.style.display) {
    ed.value = plainText()
    ed.style.display = 'block'; res.style.display = 'none'
    $('editBtn').textContent = '✔ تموم شد'
    ed.focus()
  } else {
    editedText = ed.value
    ed.style.display = 'none'; res.style.display = ''
    $('editBtn').textContent = '✏️ ویرایش متن'
    setStatus('ویرایشت نگه داشته شد؛ کپی و ذخیرهٔ متن از همین نسخه‌ست.')
  }
}
$('saveTxt').onclick = () => {
  deliver(`${title}.txt`, 'text/plain;charset=utf-8',
    new TextEncoder().encode(plainText()), false)
}
$('savePdf').onclick = () => exportFile('pdf')
$('sharePdf').onclick = () => exportFile('pdf', true)
$('saveDocx').onclick = () => exportFile('docx')
$('saveSearchable').onclick = () => exportFile('searchable')
const openExt = (url) => (e) => {
  e.preventDefault()
  if (Android && Android.openUrl) Android.openUrl(url)
  else window.open(url, '_blank')
}
$('siteLink').onclick = openExt('https://khatkhan.app/')
$('repoLink').onclick = openExt('https://github.com/RezaRoustaei/khatkhan')

// Files shared/opened into the app, or a camera photo, arrive from Android.
window.__incomingMany = async (items) => {
  try {
    const list = []
    for (const { url, name, mime } of items) {
      const blob = await (await fetch(url)).blob()
      list.push({ blob: new Blob([blob], { type: mime || blob.type }), name })
    }
    if (list.length) processSources(list)
  } catch (e) { setStatus(`فایل ورودی باز نشد: ${e.message}`, true) }
}

makeWorker()
setBusy(true)
readyPromise.then(() => setBusy(false)).catch(() => {})
{
  let pending = window.__pendingIncoming || null
  if (!pending && Android && Android.consumeIncoming) {
    try {
      const s = Android.consumeIncoming()
      if (s) pending = JSON.parse(s)
    } catch {}
  }
  if (pending) readyPromise.then(() => window.__incomingMany(pending))
}
