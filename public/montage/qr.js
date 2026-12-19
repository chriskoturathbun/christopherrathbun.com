// QR codes, drawn in the browser. The encoder (qrcode-generator, MIT) loads
// once from a CDN; callers get an SVG string or a PNG data URL.
const SRC = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js';
let loading = null;

function load() {
  if (window.qrcode) return Promise.resolve(window.qrcode);
  loading ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = SRC; s.async = true;
    s.onload = () => (window.qrcode ? resolve(window.qrcode) : reject(new Error('qr')));
    s.onerror = () => { loading = null; reject(new Error('qr')); };
    document.head.appendChild(s);
  });
  return loading;
}

async function make(text) {
  const qrcode = await load();
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr;
}

// Square SVG, dark modules on a light field, sized by its container.
export async function qrSvg(text, { dark = '#140a1c', light = '#ffffff', margin = 2 } = {}) {
  const qr = await make(text);
  const n = qr.getModuleCount();
  const size = n + margin * 2;
  let path = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) path += `M${c + margin} ${r + margin}h1v1h-1z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${size}" height="${size}" fill="${light}"/><path d="${path}" fill="${dark}"/></svg>`;
}

// High-resolution PNG for downloading and printing.
export async function qrPng(text, px = 1200) {
  const svg = await qrSvg(text);
  const img = new Image();
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  await img.decode();
  const c = document.createElement('canvas');
  c.width = c.height = px;
  const g = c.getContext('2d');
  g.imageSmoothingEnabled = false;
  g.drawImage(img, 0, 0, px, px);
  return c.toDataURL('image/png');
}
