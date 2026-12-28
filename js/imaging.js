/* Image work: loading, page-edge detection, perspective correction, scan effects.
   Corners are always [TL, TR, BR, BL] as fractions (0..1) of the source photo. */
const Imaging = (() => {
  const SOURCE_MAX = 2600; // longest side kept from an uploaded photo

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
    return { blob: await toJpeg(canvas, 0.92), corners: detectPage(canvas) };
  }

  /* ---------- Page-edge detection ---------- */

  function detectPage(source) {
    const scale = 320 / Math.max(source.width, source.height);
    const small = makeCanvas(source.width * scale, source.height * scale);
    const ctx = context(small);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, small.width, small.height);
    const w = small.width, h = small.height, n = w * h;
    const px = ctx.getImageData(0, 0, w, h).data;

    // min(R,G,B) keeps white paper bright but pushes coloured desks down.
    let map = new Float32Array(n);
    for (let i = 0; i < n; i++) map[i] = Math.min(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]);
    map = boxBlur(map, w, h, 1);

    const base = otsu(map);
    let best = null;
    for (const offset of [0, -18, 18, 34]) {
      const found = quadAtThreshold(map, w, h, base + offset);
      if (found && (!best || found.score > best.score)) best = found;
    }
    if (!best || best.area > 0.95 * n) return fullFrame();
    return best.quad.map((p) => ({ x: clamp(p.x / w, 0, 1), y: clamp(p.y / h, 0, 1) }));
  }

  function otsu(map) {
    const hist = new Uint32Array(256);
    for (const v of map) hist[v | 0]++;
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    let below = 0, sumBelow = 0, bestVar = -1, threshold = 127;
    for (let t = 0; t < 256; t++) {
      below += hist[t];
      sumBelow += t * hist[t];
      const above = map.length - below;
      if (!below || !above) continue;
      const diff = sumBelow / below - (sum - sumBelow) / above;
      const variance = below * above * diff * diff;
      if (variance > bestVar) { bestVar = variance; threshold = t; }
    }
    return threshold;
  }

  /* Largest bright region -> convex hull -> biggest four-sided shape inside it.
     Rejected when that shape doesn't really look like a sheet of paper. */
  function quadAtThreshold(map, w, h, threshold) {
    const n = w * h;
    const label = new Int32Array(n);
    const stack = new Int32Array(n);
    let next = 0, bestLabel = 0, bestSize = 0;
    for (let start = 0; start < n; start++) {
      if (label[start] || map[start] <= threshold) continue;
      label[start] = ++next;
      let top = 0, size = 0;
      stack[top++] = start;
      while (top) {
        const i = stack[--top], x = i % w;
        size++;
        if (x > 0 && !label[i - 1] && map[i - 1] > threshold) { label[i - 1] = next; stack[top++] = i - 1; }
        if (x < w - 1 && !label[i + 1] && map[i + 1] > threshold) { label[i + 1] = next; stack[top++] = i + 1; }
        if (i >= w && !label[i - w] && map[i - w] > threshold) { label[i - w] = next; stack[top++] = i - w; }
        if (i < n - w && !label[i + w] && map[i + w] > threshold) { label[i + w] = next; stack[top++] = i + w; }
      }
      if (size > bestSize) { bestSize = size; bestLabel = next; }
    }
    if (bestSize < 0.12 * n) return null;

    const points = [], edges = [];
    for (let y = 0; y < h; y++) {
      let left = -1, right = -1;
      for (let x = 0; x < w; x++) {
        if (label[y * w + x] === bestLabel) { if (left < 0) left = x; right = x; }
      }
      if (left >= 0) {
        points.push({ x: left, y }, { x: right + 1, y }, { x: left, y: y + 1 }, { x: right + 1, y: y + 1 });
        edges.push({ x: left, y: y + 0.5 }, { x: right + 1, y: y + 0.5 });
      }
    }
    for (let x = 0; x < w; x++) {
      let top = -1, bottom = -1;
      for (let y = 0; y < h; y++) {
        if (label[y * w + x] === bestLabel) { if (top < 0) top = y; bottom = y; }
      }
      if (top >= 0) edges.push({ x: x + 0.5, y: top }, { x: x + 0.5, y: bottom + 1 });
    }
    const hull = convexHull(points);
    const hullArea = polygonArea(hull);
    const quad = largestQuad(simplify(hull, 28));
    if (!quad) return null;
    const area = polygonArea(quad);
    const squareness = area / hullArea, solidity = bestSize / hullArea;
    if (area < 0.15 * n || squareness < 0.9 || solidity < 0.6) return null;
    return { quad: refineQuad(orderCorners(quad), edges, w, h), area, score: squareness + solidity * 0.5 };
  }

  /* The hull touches the outermost specks, so its corners sit slightly outside
     the paper. Fit a line along each side instead and use where they meet. */
  function refineQuad(quad, edges, w, h) {
    const near = Math.max(w, h) * 0.02;
    const lines = quad.map((a, i) => {
      const b = quad[(i + 1) % 4];
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const ux = (b.x - a.x) / len, uy = (b.y - a.y) / len;
      let pts = [];
      for (const p of edges) {
        const along = (p.x - a.x) * ux + (p.y - a.y) * uy;
        const off = (p.y - a.y) * ux - (p.x - a.x) * uy; // positive = towards the inside
        if (along > len * 0.06 && along < len * 0.94 && Math.abs(off) < near) pts.push([along, off]);
      }
      let slope = 0, base = 0;
      for (let round = 0; round < 3 && pts.length > 12; round++) {
        const mx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
        const my = pts.reduce((s, p) => s + p[1], 0) / pts.length;
        let xy = 0, xx = 0;
        for (const p of pts) { xy += (p[0] - mx) * (p[1] - my); xx += (p[0] - mx) ** 2; }
        slope = xx ? xy / xx : 0;
        base = my - slope * mx;
        pts = pts.filter((p) => Math.abs(p[1] - base - slope * p[0]) < near / (3 + round * 2));
      }
      base += 1.7; // step just inside the paper
      return { x: a.x - uy * base, y: a.y + ux * base, dx: ux - uy * slope, dy: uy + ux * slope };
    });
    const refined = quad.map((corner, i) => {
      const m = lines[(i + 3) % 4], n = lines[i];
      const den = m.dx * n.dy - m.dy * n.dx;
      if (Math.abs(den) < 0.1) return corner;
      const t = ((n.x - m.x) * n.dy - (n.y - m.y) * n.dx) / den;
      const p = { x: m.x + m.dx * t, y: m.y + m.dy * t };
      return Math.hypot(p.x - corner.x, p.y - corner.y) < near * 3 ? p : corner;
    });
    return isConvex(refined) ? refined : quad;
  }

  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  function convexHull(points) {
    const sorted = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
    const half = (list) => {
      const out = [];
      for (const p of list) {
        while (out.length > 1 && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop();
        out.push(p);
      }
      out.pop();
      return out;
    };
    return half(sorted).concat(half(sorted.reverse()));
  }

  function polygonArea(p) {
    let sum = 0;
    for (let i = 0; i < p.length; i++) {
      const q = p[(i + 1) % p.length];
      sum += p[i].x * q.y - q.x * p[i].y;
    }
    return Math.abs(sum) / 2;
  }

  /* Drop the hull points that matter least until only `max` are left. */
  function simplify(hull, max) {
    const p = hull.slice();
    while (p.length > max) {
      let least = Infinity, at = 0;
      for (let i = 0; i < p.length; i++) {
        const a = Math.abs(cross(p[(i + p.length - 1) % p.length], p[i], p[(i + 1) % p.length]));
        if (a < least) { least = a; at = i; }
      }
      p.splice(at, 1);
    }
    return p;
  }

  function largestQuad(p) {
    const n = p.length;
    let best = null, bestArea = 0;
    for (let a = 0; a < n - 3; a++)
      for (let b = a + 1; b < n - 2; b++)
        for (let c = b + 1; c < n - 1; c++) {
          const abc = Math.abs(cross(p[a], p[b], p[c]));
          for (let d = c + 1; d < n; d++) {
            const area = abc + Math.abs(cross(p[a], p[c], p[d]));
            if (area > bestArea) { bestArea = area; best = [p[a], p[b], p[c], p[d]]; }
          }
        }
    return best;
  }

  function orderCorners(quad) {
    const cx = quad.reduce((s, p) => s + p.x, 0) / 4;
    const cy = quad.reduce((s, p) => s + p.y, 0) / 4;
    const q = quad.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    let first = 0;
    q.forEach((p, i) => { if (p.x + p.y < q[first].x + q[first].y) first = i; });
    return [0, 1, 2, 3].map((i) => q[(first + i) % 4]);
  }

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

  return { clamp, fullFrame, makeCanvas, toJpeg, toCanvas, importPhoto, detectPage, orderCorners, isConvex, flatten, rotate, applyEffect, renderPage };
})();
