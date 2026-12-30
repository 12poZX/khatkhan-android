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
const HISTORY_KEY = 'khatkhan.history.v1'
const HISTORY_LIMIT = 20
const HISTORY_MAX_CHARS = 3500000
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
let historyEntries = loadHistory()
let currentDocId = null
let currentCreatedAt = null
let sessionValid = false     // worker still holds this document's page images
let draftDirty = false
let draftSaveTimer = null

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
function wireCopyError(e) {
  const b = $('copyErr')
  if (b) b.onclick = async () => {
    const report = `خط‌خوان ۱٫۲\n${(e && e.message) || e}\n${(e && e.stack) || ''}`
    try { await navigator.clipboard.writeText(report); b.textContent = 'کپی شد' }
    catch { b.textContent = report }
  }
}
function setBusy(on) {
  busy = on
  for (const id of ['camera', 'pick', 'nastaliq']) {
    $(id).disabled = on || !workerReady
  }
  for (const id of ['copy', 'shareText', 'editBtn', 'saveTxt']) {
    $(id).disabled = on || !pagesLines.length
  }
  for (const id of ['savePdf', 'saveDocx', 'sharePdf', 'saveSearchable']) {
    $(id).disabled = on || !workerReady || !sessionValid
  }
  $('cancel').style.display = on ? '' : 'none'
  if (!on) setBar(null)
  renderHistory()
}

// ---------- autosaved draft + document history (on this phone only) ----------
function cleanLine(l) {
  if (!l || typeof l !== 'object') return null
  return {
    text: String(l.text || ''),
    edition: l.edition ? String(l.edition) : undefined,
    conf: Number.isFinite(l.conf) ? l.conf : 1,
    weakestDigit: Number.isFinite(l.weakestDigit) ? l.weakestDigit : null,
    unsure: Array.isArray(l.unsure)
      ? l.unsure.filter((s) => Array.isArray(s) && s.length >= 2)
          .map((s) => [Number(s[0]) || 0, Number(s[1]) || 0])
      : [],
    nastaliq: !!l.nastaliq,
    raised: Array.isArray(l.raised) ? l.raised : [],
  }
}
function cleanPages(pages) {
  if (!Array.isArray(pages)) return []
  return pages.map((page) => Array.isArray(page)
    ? page.map(cleanLine).filter(Boolean) : [])
}
function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return []
    return parsed.filter((e) => e && e.id && Array.isArray(e.pagesLines))
      .map((e) => ({
        id: String(e.id),
        title: String(e.title || 'خط‌خوان'),
        createdAt: Number(e.createdAt) || Date.now(),
        updatedAt: Number(e.updatedAt) || Number(e.createdAt) || Date.now(),
        pagesLines: cleanPages(e.pagesLines),
        editedText: typeof e.editedText === 'string' ? e.editedText : null,
      }))
      .filter((e) => e.pagesLines.some((p) => p.length)
        || (e.editedText && e.editedText.trim()))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, HISTORY_LIMIT)
  } catch {
    return []
  }
}
function persistHistory() {
  historyEntries = historyEntries.slice(0, HISTORY_LIMIT)
  for (;;) {
    const json = JSON.stringify(historyEntries)
    if (json.length > HISTORY_MAX_CHARS && historyEntries.length > 1) {
      historyEntries.pop()
      continue
    }
    try {
      localStorage.setItem(HISTORY_KEY, json)
      return true
    } catch {
      if (historyEntries.length <= 1) return false
      historyEntries.pop()   // make room by dropping the oldest document
    }
  }
}
function setDraftStatus(text) {
  const el = $('draftStatus')
  if (el) el.textContent = text || ''
}
function saveCurrentDocument() {
  if (!currentDocId || !pagesLines.some((p) => p.length)) return false
  const now = Date.now()
  const entry = {
    id: currentDocId,
    title,
    createdAt: currentCreatedAt || now,
    updatedAt: now,
    pagesLines: cleanPages(pagesLines),
    editedText,
  }
  historyEntries = [entry, ...historyEntries.filter((e) => e.id !== currentDocId)]
  const saved = persistHistory()
  draftDirty = !saved
  if (saved) {
    const time = new Intl.DateTimeFormat('fa-IR',
      { hour: '2-digit', minute: '2-digit' }).format(now)
    setDraftStatus(`پیش‌نویس خودکار روی همین گوشی ذخیره شد · ${time}`)
  } else {
    setDraftStatus('ذخیرهٔ خودکار نشد؛ حافظهٔ داخلی برنامه پر است. متن را همین حالا کپی یا ذخیره کن.')
  }
  renderHistory()
  return saved
}
function scheduleDraftSave() {
  draftDirty = true
  clearTimeout(draftSaveTimer)
  draftSaveTimer = setTimeout(() => saveCurrentDocument(), 500)
}
function flushDraftSave() {
  clearTimeout(draftSaveTimer)
  if (draftDirty) saveCurrentDocument()
}
function entryPreview(entry) {
  const text = entry.editedText !== null
    ? entry.editedText
    : entry.pagesLines.map((p) => p.map(lineText).join('\n')).join('\n')
  return text.split('\n').map((s) => s.trim()).find(Boolean) || ''
}
function renderHistory() {
  const card = $('historyCard'), list = $('historyList')
  if (!card || !list) return
  card.style.display = historyEntries.length ? 'block' : 'none'
  list.replaceChildren()
  for (const entry of historyEntries) {
    const item = document.createElement('div')
    item.className = 'historyItem'
    const head = document.createElement('div')
    head.className = 'historyTitle'
    head.textContent = entry.title || 'خط‌خوان'
    if (entry.id === currentDocId) {
      const badge = document.createElement('span')
      badge.className = 'currentBadge'
      badge.textContent = 'پیش‌نویس فعلی'
      head.append(badge)
    }
    const lines = entry.pagesLines.reduce((a, p) => a + p.length, 0)
    const when = new Intl.DateTimeFormat('fa-IR',
      { dateStyle: 'medium', timeStyle: 'short' }).format(entry.updatedAt)
    const meta = document.createElement('div')
    meta.className = 'historyMeta'
    meta.textContent = `${when} · ${fa(entry.pagesLines.length)} صفحه · ${fa(lines)} خط`
      + (entry.editedText !== null ? ' · ویرایش‌شده' : '')
    const preview = document.createElement('div')
    preview.className = 'historyPreview'
    preview.textContent = entryPreview(entry)
    const actions = document.createElement('div')
    actions.className = 'historyActions'
    const open = document.createElement('button')
    open.textContent = entry.id === currentDocId ? 'همین سند باز است' : 'باز کن'
    open.disabled = busy || entry.id === currentDocId
    open.onclick = () => openHistoryEntry(entry.id)
    const remove = document.createElement('button')
    remove.className = 'ghost'
    remove.textContent = 'حذف از تاریخچه'
    remove.disabled = busy
    remove.onclick = () => deleteHistoryEntry(entry.id)
    actions.append(open, remove)
    item.append(head, meta, preview, actions)
    list.append(item)
  }
}
function openHistoryEntry(id, options = {}) {
  if (busy) return
  flushDraftSave()
  const entry = historyEntries.find((e) => e.id === id)
  if (!entry) return
  currentDocId = entry.id
  currentCreatedAt = entry.createdAt
  title = entry.title || 'خط‌خوان'
  pagesLines = cleanPages(entry.pagesLines)
  editedText = entry.editedText
  sources = []
  sessionValid = false
  draftDirty = false
  $('edit').style.display = 'none'
  $('result').style.display = ''
  $('editBtn').textContent = '✏️ ویرایش متن'
  $('previews').replaceChildren()
  showResult()
  setDraftStatus('این سند از تاریخچهٔ روی گوشی باز شد و پیش‌نویسش نگه داشته می‌شود.')
  setStatus('سند قبلی برگشت. کپی، ویرایش و ذخیرهٔ متن آماده است؛ '
    + 'برای PDF و ورد، عکس یا PDF اصلی را دوباره بخوان.')
  setBusy(false)
  if (options.scroll !== false) {
    $('resultCard').scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
}
function deleteHistoryEntry(id) {
  if (busy) return
  historyEntries = historyEntries.filter((e) => e.id !== id)
  persistHistory()
  if (id === currentDocId) {
    currentDocId = null
    currentCreatedAt = null
    pagesLines = []
    editedText = null
    sources = []
    sessionValid = false
    draftDirty = false
    $('resultCard').style.display = 'none'
    setDraftStatus('')
    setStatus('از تاریخچه حذف شد.')
  } else {
    setStatus('از تاریخچه حذف شد.')
  }
  setBusy(false)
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
        setStatus(pagesLines.length
          ? 'پیش‌نویس قبلی برگشته و خواننده هم آماده است. می‌تونی همین سند رو ادامه بدی یا عکس تازه‌ای بدی.'
          : 'آماده‌ام. یه عکس از صفحهٔ چاپی بده تا بخونمش.')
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
      if (waiter) { const err = new Error(m.message); err.stack = m.stack || err.stack; waiter.reject(err); waiter = null }
      else setStatus('یک خطا پیش آمد. دوباره تلاش کن.', true)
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

async function processSources(list, options = {}) {
  if (busy) return
  flushDraftSave()
  sources = list
  title = (list[0].name || 'خط‌خوان').replace(/\.[^.]*$/, '') || 'خط‌خوان'
  if (!options.reuseCurrent || !currentDocId) {
    currentDocId = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
    currentCreatedAt = Date.now()
  }
  sessionValid = false
  draftDirty = false
  setDraftStatus('')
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
          scheduleDraftSave()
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
        scheduleDraftSave()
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
    sessionValid = lines > 0
    if (lines) {
      clearTimeout(draftSaveTimer)
      saveCurrentDocument()
      $('resultCard').scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  } catch (e) {
    pageCtx = ''
    sessionValid = !cancelled && pagesLines.some((p) => p.length)
    if (pagesLines.some((p) => p.length)) {
      clearTimeout(draftSaveTimer)
      saveCurrentDocument()
    }
    if (String(e.message).includes('password') || String(e.message).includes('Password')) {
      setStatus('این PDF رمز داره و نمی‌تونم بازش کنم.', true)
    } else if (!cancelled) {
      setStatus('خواندن نشد. عکس را نزدیک‌تر و صاف‌تر بگیر و دوباره تلاش کن؛ اگر باز هم نشد، گزارش خطا را کپی کن و بفرست. <button id="copyErr" type="button">کپی گزارش خطا</button>', true); wireCopyError(e)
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
  if (!sessionValid) {
    setStatus('این سند از تاریخچه باز شده؛ برای PDF و ورد، عکس یا PDF اصلی را دوباره بخوان.', true)
    return
  }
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
    if (!cancelled) setStatus('ساخت فایل نشد. دوباره تلاش کن؛ اگر باز هم نشد، گزارش خطا را کپی کن و بفرست. <button id="copyErr" type="button">کپی گزارش خطا</button>', true); wireCopyError(e)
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
  clearTimeout(draftSaveTimer)
  if (pagesLines.some((p) => p.length)) saveCurrentDocument()
  if (waiter) { waiter.reject(new Error('cancelled')); waiter = null }
  worker.terminate()
  pagesLines = []
  sessionValid = false
  $('resultCard').style.display = 'none'
  setStatus('<span class="spin"></span>لغو شد؛ دارم خواننده رو دوباره آماده می‌کنم…')
  makeWorker()
  try {
    await readyPromise
    setStatus(historyEntries.length
      ? 'آماده‌ام. متن خوانده‌شده در تاریخچه مانده و می‌تونی دوباره بازش کنی.'
      : 'آماده‌ام. یه عکس از صفحهٔ چاپی بده تا بخونمش.')
  } catch {}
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
    setStatus('خواندن نشد. عکس را نزدیک‌تر و صاف‌تر بگیر و دوباره تلاش کن؛ اگر باز هم نشد، گزارش خطا را کپی کن و بفرست. <button id="copyErr" type="button">کپی گزارش خطا</button>', true); wireCopyError(e)
    setBusy(false)
    return
  }
  setBusy(false)
  if (sources.length && pagesLines.length) {
    processSources(sources, { reuseCurrent: true })
  }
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
    clearTimeout(draftSaveTimer)
    saveCurrentDocument()
    ed.style.display = 'none'; res.style.display = ''
    $('editBtn').textContent = '✏️ ویرایش متن'
    setStatus('ویرایشت نگه داشته شد؛ کپی و ذخیرهٔ متن از همین نسخه‌ست.')
  }
}
$('edit').addEventListener('input', () => {
  editedText = $('edit').value
  scheduleDraftSave()
})
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushDraftSave()
})
window.addEventListener('pagehide', flushDraftSave)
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
  } catch (e) { setStatus('فایل ورودی باز نشد. فایل دیگری را انتخاب کن.', true) }
}

renderHistory()
if (historyEntries.length) {
  openHistoryEntry(historyEntries[0].id, { scroll: false })
}
makeWorker()
setBusy(false)
readyPromise.then(() => setBusy(false)).catch(() => setBusy(false))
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
