/* Image work: loading, perspective correction, scan effects.
   Corners are always [TL, TR, BR, BL] as fractions (0..1) of the source photo. */
const Imaging = (() => {
  const SOURCE_MAX = 2600; // longest side kept from an uploaded photo
  const DETECT_MAX = 1200; // enough detail to place edges precisely

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const fullFrame = () => [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];

  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }

  const context = (c) => c.getContext('2d', { willReadFrequently: true });

  function toJpeg(canvas, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode image'))), 'image/jpeg', quality);
    });
  }

  /* Decode a file/blob to a canvas no larger than maxSide. Browsers apply the
     photo's EXIF rotation when an <img> is drawn. */
  function toCanvas(blob, maxSide) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
        const c = makeCanvas(img.naturalWidth * scale, img.naturalHeight * scale);
        const ctx = context(c);
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('This image format is not supported'));
      };
      img.src = url;
    });
  }

  /* Shrink a photo once so that many pages fit in memory. */
  async function importPhoto(file) {
    const canvas = await toCanvas(file, SOURCE_MAX);
    const { corners, sure } = detectPage(canvas);
    return { blob: await toJpeg(canvas, 0.92), corners, check: !sure };
  }

  /* ---------- Page-edge detection ---------- */

  /* -> { corners, found, sure }. Corners are the whole photo when not found. */
  function detectPage(source) {
    const scale = Math.min(1, DETECT_MAX / Math.max(source.width, source.height));
    const copy = makeCanvas(source.width * scale, source.height * scale);
    const ctx = context(copy);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, copy.width, copy.height);
    return EdgeFinder.find(ctx.getImageData(0, 0, copy.width, copy.height));
  }

  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  function isConvex(q) {
    return [0, 1, 2, 3].every((i) => cross(q[i], q[(i + 1) % 4], q[(i + 2) % 4]) > 0.0005);
  }

  /* ---------- Perspective correction ---------- */

  function flatten(source, corners, maxSide) {
    const sw = source.width, sh = source.height;
    const p = corners.map((c) => ({ x: c.x * sw, y: c.y * sh }));
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    let w = Math.max(dist(p[0], p[1]), dist(p[3], p[2]));
    let h = Math.max(dist(p[0], p[3]), dist(p[1], p[2]));
    const scale = Math.min(1, maxSide / Math.max(w, h));
    w = Math.max(1, Math.round(w * scale));
    h = Math.max(1, Math.round(h * scale));
    const out = makeCanvas(w, h);
    const octx = context(out);

    const frame = fullFrame();
    if (corners.every((c, i) => Math.abs(c.x - frame[i].x) + Math.abs(c.y - frame[i].y) < 0.002)) {
      octx.imageSmoothingQuality = 'high';
      octx.drawImage(source, 0, 0, w, h);
      return out;
    }

    // Transform that maps the output rectangle onto the four corners.
    const [p0, p1, p2, p3] = p;
    const dx1 = p1.x - p2.x, dx2 = p3.x - p2.x, sx = p0.x - p1.x + p2.x - p3.x;
    const dy1 = p1.y - p2.y, dy2 = p3.y - p2.y, sy = p0.y - p1.y + p2.y - p3.y;
    const den = dx1 * dy2 - dx2 * dy1 || 1e-9;
    const g = (sx * dy2 - dx2 * sy) / den, k = (dx1 * sy - sx * dy1) / den;
    const a = p1.x - p0.x + g * p1.x, b = p3.x - p0.x + k * p3.x;
    const d = p1.y - p0.y + g * p1.y, e = p3.y - p0.y + k * p3.y;

    const src = context(source).getImageData(0, 0, sw, sh).data;
    const image = octx.createImageData(w, h);
    const dst = image.data;
    let o = 0;
    for (let y = 0; y < h; y++) {
      const v = (y + 0.5) / h;
      for (let x = 0; x < w; x++) {
        const u = (x + 0.5) / w;
        const z = g * u + k * v + 1;
        const fx = clamp((a * u + b * v + p0.x) / z - 0.5, 0, sw - 1);
        const fy = clamp((d * u + e * v + p0.y) / z - 0.5, 0, sh - 1);
        const x0 = fx | 0, y0 = fy | 0;
        const tx = fx - x0, ty = fy - y0;
        const i00 = (y0 * sw + x0) * 4;
        const i10 = x0 < sw - 1 ? i00 + 4 : i00;
        const down = y0 < sh - 1 ? sw * 4 : 0;
        const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
        for (let c = 0; c < 3; c++) {
          dst[o + c] = src[i00 + c] * w00 + src[i10 + c] * w10 + src[i00 + down + c] * w01 + src[i10 + down + c] * w11;
        }
        dst[o + 3] = 255;
        o += 4;
      }
    }
    octx.putImageData(image, 0, 0);
    return out;
  }

  function rotate(canvas, quarterTurns) {
    const turns = ((quarterTurns % 4) + 4) % 4;
    if (!turns) return canvas;
    const swap = turns % 2 === 1;
    const out = makeCanvas(swap ? canvas.height : canvas.width, swap ? canvas.width : canvas.height);
    const ctx = context(out);
    ctx.translate(out.width / 2, out.height / 2);
    ctx.rotate((turns * Math.PI) / 2);
    ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
    return out;
  }

  /* ---------- Scan effects ---------- */

  function boxBlur(src, w, h, r) {
    const pass = (input, len, lines, step, lineStep) => {
      const out = new Float32Array(input.length);
      for (let l = 0; l < lines; l++) {
        const start = l * lineStep;
        for (let i = 0; i < len; i++) {
          let sum = 0, count = 0;
          for (let j = Math.max(0, i - r); j <= Math.min(len - 1, i + r); j++) { sum += input[start + j * step]; count++; }
          out[start + i * step] = sum / count;
        }
      }
      return out;
    };
    return pass(pass(src, w, h, 1, w), h, w, w, 1);
  }

  function maxFilter(src, w, h, r) {
    const pass = (input, len, lines, step, lineStep) => {
      const out = new Float32Array(input.length);
      for (let l = 0; l < lines; l++) {
        const start = l * lineStep;
        for (let i = 0; i < len; i++) {
          let max = 0;
          for (let j = Math.max(0, i - r); j <= Math.min(len - 1, i + r); j++) max = Math.max(max, input[start + j * step]);
          out[start + i * step] = max;
        }
      }
      return out;
    };
    return pass(pass(src, w, h, 1, w), h, w, w, 1);
  }

  /* Estimate what blank paper looks like at each point (shadows, yellow light),
     so dividing by it leaves evenly lit white paper. */
  function paperLight(canvas) {
    const scale = Math.min(1, 160 / Math.max(canvas.width, canvas.height));
    const small = makeCanvas(canvas.width * scale, canvas.height * scale);
    const sctx = context(small);
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(canvas, 0, 0, small.width, small.height);
    const w = small.width, h = small.height;
    const image = sctx.getImageData(0, 0, w, h);
    for (let c = 0; c < 3; c++) {
      let plane = new Float32Array(w * h);
      for (let i = 0; i < plane.length; i++) plane[i] = image.data[i * 4 + c];
      plane = maxFilter(plane, w, h, 5);
      // Areas much darker than the paper around them are pictures, not shadow:
      // use the surrounding paper's light there so they keep their own colour.
      const around = boxBlur(maxFilter(plane, w, h, 24), w, h, 8);
      for (let i = 0; i < plane.length; i++) if (plane[i] < around[i] * 0.5) plane[i] = around[i];
      plane = boxBlur(boxBlur(plane, w, h, 4), w, h, 4);
      for (let i = 0; i < plane.length; i++) image.data[i * 4 + c] = Math.max(plane[i], 1);
    }
    sctx.putImageData(image, 0, 0);
    const big = makeCanvas(canvas.width, canvas.height);
    const bctx = context(big);
    bctx.imageSmoothingQuality = 'high';
    bctx.drawImage(small, 0, 0, big.width, big.height);
    return bctx.getImageData(0, 0, big.width, big.height).data;
  }

  /* filter: original | light | magic | gray | bw.  brightness, contrast: -100..100 */
  function applyEffect(canvas, { filter, brightness = 0, contrast = 0 }) {
    const out = makeCanvas(canvas.width, canvas.height);
    const octx = context(out);
    if (filter === 'original' && !brightness && !contrast) {
      octx.drawImage(canvas, 0, 0);
      return out;
    }
    const image = context(canvas).getImageData(0, 0, canvas.width, canvas.height);
    const px = image.data;
    const light = filter === 'original' ? null : paperLight(canvas);

    const gain = contrast >= 0 ? 1 + contrast / 60 : 1 + contrast / 140;
    const tone = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) tone[i] = (i - 128) * gain + 128 + brightness * 0.9;

    // Black & white: brightness moves the ink cut-off, contrast hardens the edge.
    const cut = 0.7 - brightness * 0.0025;
    const soft = 0.11 / gain;

    for (let i = 0; i < px.length; i += 4) {
      let r = px[i], g = px[i + 1], b = px[i + 2];
      if (light) {
        const nr = r / light[i], ng = g / light[i + 1], nb = b / light[i + 2];
        if (filter === 'bw') {
          const lum = 0.3 * nr + 0.59 * ng + 0.11 * nb;
          const t = clamp((lum - cut + soft) / (2 * soft), 0, 1);
          px[i] = px[i + 1] = px[i + 2] = 255 * t * t * (3 - 2 * t);
          continue;
        }
        if (filter === 'gray') {
          r = g = b = clamp((0.3 * nr + 0.59 * ng + 0.11 * nb - 0.1) / 0.82, 0, 1) * 255;
        } else if (filter === 'magic') {
          r = clamp((nr - 0.16) / 0.75, 0, 1) * 255;
          g = clamp((ng - 0.16) / 0.75, 0, 1) * 255;
          b = clamp((nb - 0.16) / 0.75, 0, 1) * 255;
          const lum = 0.3 * r + 0.59 * g + 0.11 * b;
          r = clamp(lum + (r - lum) * 1.3, 0, 255);
          g = clamp(lum + (g - lum) * 1.3, 0, 255);
          b = clamp(lum + (b - lum) * 1.3, 0, 255);
        } else {
          r = Math.min(255, r * 0.4 + nr * 153);
          g = Math.min(255, g * 0.4 + ng * 153);
          b = Math.min(255, b * 0.4 + nb * 153);
        }
      }
      px[i] = tone[r | 0];
      px[i + 1] = tone[g | 0];
      px[i + 2] = tone[b | 0];
    }
    octx.putImageData(image, 0, 0);
    return out;
  }

  /* Photo -> finished page at the requested size. */
  async function renderPage(page, maxSide) {
    const source = await toCanvas(page.blob, Math.min(SOURCE_MAX, maxSide * 1.6));
    return applyEffect(rotate(flatten(source, page.corners, maxSide), page.rotation), page);
  }

  return { clamp, fullFrame, makeCanvas, toJpeg, toCanvas, importPhoto, detectPage, isConvex, flatten, rotate, applyEffect, renderPage };
})();
