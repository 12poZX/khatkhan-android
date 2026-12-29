// Small polyfills for older WebViews: pdf.js 6.5 calls Uint8Array.toHex()
// unguarded when fingerprinting a document, and Promise.withResolvers.
if (!Promise.withResolvers) {
  Promise.withResolvers = function () {
    let resolve, reject
    const promise = new Promise((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }
}
if (!Uint8Array.prototype.toHex) {
  Uint8Array.prototype.toHex = function () {
    let s = ''
    for (const b of this) s += b.toString(16).padStart(2, '0')
    return s
  }
}
if (!Uint8Array.fromHex) {
  Uint8Array.fromHex = function (s) {
    const out = new Uint8Array(s.length / 2)
    for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(2 * i, 2), 16)
    return out
  }
}
if (!Uint8Array.prototype.toBase64) {
  Uint8Array.prototype.toBase64 = function () {
    let s = ''
    for (let i = 0; i < this.length; i += 0x8000) {
      s += String.fromCharCode(...this.subarray(i, i + 0x8000))
    }
    return btoa(s)
  }
}
if (!Uint8Array.fromBase64) {
  Uint8Array.fromBase64 = function (s) {
    const bin = atob(s), out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  }
}
