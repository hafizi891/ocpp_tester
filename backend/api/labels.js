'use strict';

// Printable A4 sticker sheet, 3 x 7 labels of 63.5 x 38.1 mm (Avery L7160 layout).
// The QR is `chg1:<serial>:<name>`: identification only, not a secret.
// The QR library is served by this server (/vendor/qrcode.js), not a CDN.

const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

function labelsHtml(rows) {
  const labels = rows.map(({ serial, name }) => `
    <div class="label">
      <div class="qr" data-text="chg1:${esc(serial)}:${esc(name)}"></div>
      <div class="text">
        <div class="kind">EV charger</div>
        <div class="name">${esc(name)}</div>
        <div class="serial">${esc(serial)}</div>
        <div class="hint">Scan with Charger Setup</div>
      </div>
    </div>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Charger Labels</title>
<style>
  @page { size: A4; margin: 0; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Arial, Helvetica, sans-serif; color: #000; background: #fff; }
  .help { padding: 12px 16px; font-size: 14px; background: #eef4fb; border-bottom: 1px solid #c8d6e5; }
  .sheet {
    width: 210mm; padding: 15.15mm 7.2mm 0;
    display: grid; grid-template-columns: repeat(3, 63.5mm); grid-auto-rows: 38.1mm; column-gap: 2.5mm;
  }
  .label { display: flex; align-items: center; gap: 3mm; padding: 3mm; overflow: hidden; break-inside: avoid; }
  .qr { width: 30mm; height: 30mm; flex: none; }
  .qr svg { width: 100%; height: 100%; display: block; }
  .text { min-width: 0; line-height: 1.2; }
  .kind { font-size: 7pt; text-transform: uppercase; letter-spacing: .06em; }
  .name { font-size: 15pt; font-weight: bold; margin: 1mm 0; }
  .serial { font-family: "Courier New", monospace; font-size: 7pt; word-break: break-all; }
  .hint { font-size: 6pt; margin-top: 1.5mm; }
  @media screen { .label { outline: 1px dashed #bbb; } }
  @media print { .help { display: none; } }
</style>
</head>
<body>
<div class="help">${rows.length} labels. Print at <b>100% / actual size</b> on A4 sticker sheets of 3 x 7 (63.5 x 38.1 mm).
  The QR only identifies the charger; it is not a password.</div>
<div class="sheet">${labels || '<p>No approved Pis yet.</p>'}
</div>
<script src="/vendor/qrcode.js"></script>
<script>
  for (const el of document.querySelectorAll('.qr')) {
    const qr = qrcode(0, 'M');
    qr.addData(el.dataset.text);
    qr.make();
    const n = qr.getModuleCount(), q = 2;
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += 'M' + (c + q) + ' ' + (r + q) + 'h1v1h-1z';
    el.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + (n + 2 * q) + ' ' + (n + 2 * q)
      + '" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="' + d + '" fill="#000"/></svg>';
  }
</script>
</body>
</html>
`;
}

module.exports = { labelsHtml };
