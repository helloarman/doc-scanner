/* Finds the sheet of paper in a photo. Works on plain pixels, no DOM.

   1. Shrink the photo and wipe out the writing, so mostly real edges are left.
   2. Find the strongest straight lines (Hough transform).
   3. Try every four-sided shape those lines can make and keep the one whose
      sides are best backed by real edges in the photo.
   4. Go back to the detailed photo and fit each side to the exact edge. */
const EdgeFinder = (() => {
  const COARSE = 340;      // longest side used for steps 1-3
  const MAX_LINES = 26;
  const ANGLES = 180;
  const RAD = Math.PI / ANGLES;
  const SURE = 0.78;       // score from which a result needs no second look
  const USABLE = 0.64;     // below this, better to offer the whole photo

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const whole = () => [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];

  /* image: { width, height, data: RGBA }
     -> { corners: [TL, TR, BR, BL] as fractions, found, sure } */
  function find(image) {
    const small = shrink(image, COARSE);
    const { w, h } = small;
    const clean = small.planes.map((p) => removeWriting(p, w, h));
    const edges = gradient(clean.map((p) => blur(p, w, h)), w, h);
    const lines = findLines(edges, w, h);
    const ranked = rankQuads(lines, w, h);

    let best = null;
    for (const c of ranked) {
      const score = c.score + 0.25 * stepScore(small, c.quad);
      if (!best || score > best.score) best = { quad: c.quad, score };
    }
    if (!best || best.score < USABLE) return { corners: whole(), found: false, sure: false };

    let corners = best.quad.map((p) => ({ x: clamp(p.x / w, 0, 1), y: clamp(p.y / h, 0, 1) }));
    corners = refine(image, corners, 0.014);
    corners = refine(image, corners, 0.005);
    return { corners, found: true, sure: best.score >= SURE };
  }

  /* ---------- Preparing the photo ---------- */

  function shrink({ width, height, data }, longest) {
    const f = Math.max(1, Math.max(width, height) / longest);
    const w = Math.max(8, Math.round(width / f)), h = Math.max(8, Math.round(height / f));
    const planes = [0, 1, 2].map(() => new Float32Array(w * h));
    for (let y = 0; y < h; y++) {
      const y0 = Math.floor((y * height) / h), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / h));
      for (let x = 0; x < w; x++) {
        const x0 = Math.floor((x * width) / w), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / w));
        let r = 0, g = 0, b = 0;
        for (let j = y0; j < y1; j++) {
          for (let i = (j * width + x0) * 4, end = (j * width + x1) * 4; i < end; i += 4) { r += data[i]; g += data[i + 1]; b += data[i + 2]; }
        }
        const n = (y1 - y0) * (x1 - x0), at = y * w + x;
        planes[0][at] = r / n; planes[1][at] = g / n; planes[2][at] = b / n;
      }
    }
    return { w, h, planes };
  }

  /* Largest value in a square around each point. */
  function widen(src, w, h, r) {
    const across = new Float32Array(w * h), out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let v = -Infinity;
        for (let i = y * w + Math.max(0, x - r), end = y * w + Math.min(w - 1, x + r); i <= end; i++) if (src[i] > v) v = src[i];
        across[y * w + x] = v;
      }
    }
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
      for (let x = 0; x < w; x++) {
        let v = -Infinity;
        for (let i = y0 * w + x, end = y1 * w + x; i <= end; i += w) if (across[i] > v) v = across[i];
        out[y * w + x] = v;
      }
    }
    return out;
  }

  /* Light areas grow, then shrink back. Dark writing on light paper disappears
     on the way; the paper's outline returns to where it was. */
  function removeWriting(plane, w, h) {
    const negative = (p) => p.map((v) => -v);
    return negative(widen(negative(widen(plane, w, h, 3)), w, h, 3));
  }

  function blur(src, w, h) {
    const pass = (input, len, count, step, lineStep) => {
      const out = new Float32Array(input.length);
      for (let l = 0; l < count; l++) {
        for (let i = 0; i < len; i++) {
          const at = l * lineStep + i * step;
          out[at] = (input[i ? at - step : at] + 2 * input[at] + input[i < len - 1 ? at + step : at]) / 4;
        }
      }
      return out;
    };
    return pass(pass(src, w, h, 1, w), h, w, w, 1);
  }

  /* Edge strength (0..1, so faint edges still count) and direction. Uses the
     colour channel with the clearest edge at each point. */
  function gradient(planes, w, h) {
    const force = new Float32Array(w * h), nx = new Float32Array(w * h), ny = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        let best = 0, gx = 0, gy = 0;
        for (const p of planes) {
          const a = p[i - w - 1], b = p[i - w], c = p[i - w + 1], d = p[i - 1], e = p[i + 1], f = p[i + w - 1], g = p[i + w], k = p[i + w + 1];
          const dx = (c + 2 * e + k - a - 2 * d - f) / 8, dy = (f + 2 * g + k - a - 2 * b - c) / 8;
          const m = dx * dx + dy * dy;
          if (m > best) { best = m; gx = dx; gy = dy; }
        }
        const m = Math.sqrt(best);
        if (m < 0.9) continue;
        force[i] = m / (m + 3);
        nx[i] = gx / m;
        ny[i] = gy / m;
      }
    }
    return { force, nx, ny };
  }

  /* ---------- Straight lines ---------- */

  /* A line is every point where x*cos + y*sin = rho. */
  function findLines({ force, nx, ny }, w, h) {
    const reach = Math.ceil(Math.hypot(w, h)) + 2, rows = reach * 2 + 1;
    const votes = new Float32Array(ANGLES * rows);
    const cos = [], sin = [];
    for (let t = 0; t < ANGLES; t++) { cos.push(Math.cos(t * RAD)); sin.push(Math.sin(t * RAD)); }
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (!force[i]) continue;
        const t0 = Math.round(Math.atan2(ny[i], nx[i]) / RAD);
        for (let d = -4; d <= 4; d++) {
          const t = (((t0 + d) % ANGLES) + ANGLES) % ANGLES;
          votes[t * rows + Math.round(x * cos[t] + y * sin[t]) + reach] += force[i];
        }
      }
    }
    const lines = [];
    // Strongest line first; then hide its neighbours and look again.
    while (lines.length < MAX_LINES) {
      let top = 0, at = -1;
      for (let i = 0; i < votes.length; i++) if (votes[i] > top) { top = votes[i]; at = i; }
      if (top < Math.min(w, h) * 0.07) break;
      const t = Math.floor(at / rows), rho = (at % rows) - reach;
      lines.push(measure({ cos: cos[t], sin: sin[t], rho }, force, nx, ny, w, h));
      for (let d = -5; d <= 5; d++) {
        const wrapped = (((t + d) % ANGLES) + ANGLES) % ANGLES;
        // Past 0 or 180 degrees the same line has the opposite sign.
        const mid = (t + d < 0 || t + d >= ANGLES ? -rho : rho) + reach;
        for (let r = Math.max(0, mid - 4); r <= Math.min(rows - 1, mid + 4); r++) votes[wrapped * rows + r] = 0;
      }
    }
    // The photo's own borders, for sheets that run out of the picture.
    for (const [c, s, rho] of [[1, 0, 0], [1, 0, w - 1], [0, 1, 0], [0, 1, h - 1]]) lines.push({ cos: c, sin: s, rho, border: true });
    return lines;
  }

  /* Walk along a line and add up how much edge lies under it, separately for
     edges that get lighter and darker across it: one side of a sheet doesn't
     switch between the two. */
  function measure(line, force, nx, ny, w, h) {
    const { cos, sin, rho } = line;
    const reach = Math.ceil(Math.hypot(w, h));
    const up = new Float32Array(reach * 2 + 2), down = new Float32Array(reach * 2 + 2);
    for (let k = 0; k <= reach * 2; k++) {
      const t = k - reach;
      let a = 0, b = 0;
      for (let off = -2; off <= 2; off++) {
        const x = Math.round((rho + off) * cos - t * sin), y = Math.round((rho + off) * sin + t * cos);
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const i = y * w + x, along = nx[i] * cos + ny[i] * sin;
        if (along > 0.9) a = Math.max(a, force[i]);
        else if (along < -0.9) b = Math.max(b, force[i]);
      }
      up[k + 1] = up[k] + a;
      down[k + 1] = down[k] + b;
    }
    return { ...line, reach, up, down };
  }

  /* How well real edges back the stretch of line from p to q, 0..1. */
  function support(line, p, q) {
    if (line.border) return 0.3;
    const along = (s) => clamp(Math.round(s.y * line.cos - s.x * line.sin) + line.reach, 0, line.reach * 2);
    let a = along(p), b = along(q);
    if (a > b) [a, b] = [b, a];
    const len = b - a;
    if (len < 8) return 0;
    const sums = line.up[b] - line.up[a] > line.down[b] - line.down[a] ? line.up : line.down;
    const inside = (sums[b] - sums[a]) / len;
    // A sheet's side stops at its corners. A line that carries on is more
    // likely to belong to the table, a tile or a stripe.
    const extra = Math.round(len * 0.12);
    const a0 = Math.max(0, a - 4 - extra), a1 = Math.max(0, a - 4), b0 = Math.min(line.reach * 2, b + 4), b1 = Math.min(line.reach * 2, b + 4 + extra);
    const outside = (sums[a1] - sums[a0] + sums[b1] - sums[b0]) / (extra * 2);
    return inside - 0.22 * outside;
  }

  /* ---------- Four-sided shapes ---------- */

  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  function meet(m, n) {
    const det = m.cos * n.sin - m.sin * n.cos;
    if (Math.abs(det) < 0.5) return null; // sides meet at 30 degrees or more
    return { x: (m.rho * n.sin - n.rho * m.sin) / det, y: (n.rho * m.cos - m.rho * n.cos) / det };
  }

  function rankQuads(lines, w, h) {
    const pairs = [];
    for (let i = 0; i < lines.length; i++) {
      for (let j = i + 1; j < lines.length; j++) {
        const same = lines[i].cos * lines[j].cos + lines[i].sin * lines[j].sin;
        if (Math.abs(same) > 0.82) pairs.push([lines[i], lines[j]]); // roughly opposite sides
      }
    }
    const n = lines.length, index = new Map(lines.map((l, i) => [l, i]));
    const points = lines.map((a) => lines.map((b) => (a === b ? null : meet(a, b))));
    const spill = Math.max(w, h) * 0.03;
    const at = (a, b) => {
      const p = points[index.get(a)][index.get(b)];
      return p && p.x > -spill && p.y > -spill && p.x < w + spill && p.y < h + spill ? p : null;
    };
    const found = [];
    for (let i = 0; i < pairs.length && n; i++) {
      const [a, b] = pairs[i];
      for (let j = i + 1; j < pairs.length; j++) {
        const [c, d] = pairs[j];
        const borders = (a.border ? 1 : 0) + (b.border ? 1 : 0) + (c.border ? 1 : 0) + (d.border ? 1 : 0);
        if (borders > 2) continue;
        const p = at(a, c), q = p && at(a, d), r = q && at(b, d), s = r && at(b, c);
        if (!s) continue;
        const turns = [cross(p, q, r), cross(q, r, s), cross(r, s, p), cross(s, p, q)];
        if (!(turns.every((t) => t > 0) || turns.every((t) => t < 0))) continue;
        const area = (Math.abs(turns[0]) + Math.abs(turns[2])) / 2 / (w * h);
        if (area < 0.08) continue;
        const ab = [Math.hypot(p.x - q.x, p.y - q.y), Math.hypot(r.x - s.x, r.y - s.y)];
        const cd = [Math.hypot(q.x - r.x, q.y - r.y), Math.hypot(s.x - p.x, s.y - p.y)];
        // Opposite sides of a sheet are of similar length, even at an angle.
        const even = Math.min(...ab) / Math.max(...ab) * (Math.min(...cd) / Math.max(...cd));
        const longest = Math.max(...ab, ...cd), shortest = Math.min(...ab, ...cd);
        if (even < 0.3 || shortest < longest * 0.2) continue;
        const sides = [support(a, p, q), support(d, q, r), support(b, r, s), support(c, s, p)];
        const weakest = Math.min(...sides), mean = (sides[0] + sides[1] + sides[2] + sides[3]) / 4;
        const score = 0.55 * mean + 0.25 * weakest + 0.22 * Math.sqrt(area) + 0.08 * even - 0.05 * borders;
        if (score > 0.25) found.push({ quad: [p, q, r, s], score });
      }
    }
    found.sort((x, y) => y.score - x.score);
    return found.slice(0, 40).map((f) => ({ quad: orderCorners(f.quad), score: f.score }));
  }

  /* Compare narrow strips just inside and just outside each side. A sheet has
     the same kind of colour all round its inner edge, and the change across
     each side is clear. Returns 0..1. */
  function stepScore({ w, h, planes }, quad) {
    const inner = [], steps = [];
    quad.forEach((a, i) => {
      const b = quad[(i + 1) % 4];
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len; // towards the inside
      for (let k = 1; k < 16; k++) {
        const x = a.x + ((b.x - a.x) * k) / 16, y = a.y + ((b.y - a.y) * k) / 16;
        const color = (off) => {
          const cx = Math.round(x + nx * off), cy = Math.round(y + ny * off);
          return cx < 0 || cy < 0 || cx >= w || cy >= h ? null : planes.map((p) => p[cy * w + cx]);
        };
        const inside = color(4), outside = color(-4);
        if (!inside) continue;
        inner.push(inside);
        if (outside) steps.push(Math.abs(inside[0] - outside[0]) + Math.abs(inside[1] - outside[1]) + Math.abs(inside[2] - outside[2]));
      }
    });
    if (inner.length < 12) return 0;
    const middle = (list) => list.slice().sort((x, y) => x - y)[list.length >> 1];
    const mid = [0, 1, 2].map((c) => middle(inner.map((p) => p[c])));
    const spread = middle(inner.map((p) => Math.abs(p[0] - mid[0]) + Math.abs(p[1] - mid[1]) + Math.abs(p[2] - mid[2])));
    const clear = steps.length ? steps.filter((s) => s > 14 + spread * 0.5).length / steps.length : 0;
    return 0.6 * clear + 0.4 * (1 / (1 + spread / 40));
  }

  function orderCorners(quad) {
    const cx = quad.reduce((s, p) => s + p.x, 0) / 4;
    const cy = quad.reduce((s, p) => s + p.y, 0) / 4;
    const q = quad.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    let first = 0;
    q.forEach((p, i) => { if (p.x + p.y < q[first].x + q[first].y) first = i; });
    return [0, 1, 2, 3].map((i) => q[(first + i) % 4]);
  }

  /* ---------- Exact position, on the detailed photo ---------- */

  function refine({ width: w, height: h, data }, corners, range) {
    const quad = corners.map((c) => ({ x: c.x * w, y: c.y * h }));
    const size = Math.max(w, h), reach = Math.max(3, Math.round(size * range));
    const band = Math.max(2, Math.round(size * 0.003)); // width of the strips compared
    const onBorder = (a, b) => (a.x < 1.5 && b.x < 1.5) || (a.y < 1.5 && b.y < 1.5) || (a.x > w - 2.5 && b.x > w - 2.5) || (a.y > h - 2.5 && b.y > h - 2.5);

    const sides = quad.map((a, i) => {
      const b = quad[(i + 1) % 4];
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const ux = (b.x - a.x) / len, uy = (b.y - a.y) / len, nx = -uy, ny = ux;
      const straight = { x: a.x, y: a.y, dx: ux, dy: uy };
      if (onBorder(a, b)) return straight;

      // Colour along short lines that cross the side.
      const span = reach + band, width = span * 2 + 1, rows = [];
      for (let k = 0; k < 72; k++) {
        const along = len * (0.04 + (0.92 * k) / 71), row = new Float32Array(width * 3);
        let ok = true;
        for (let o = 0; o < width && ok; o++) {
          for (const shift of [-1, 0, 1]) {
            const x = Math.round(a.x + ux * (along + shift) + nx * (o - span)), y = Math.round(a.y + uy * (along + shift) + ny * (o - span));
            if (x < 0 || y < 0 || x >= w || y >= h) { ok = false; break; }
            const at = (y * w + x) * 4;
            for (let c = 0; c < 3; c++) row[o * 3 + c] += data[at + c] / 3;
          }
        }
        if (ok) rows.push({ along, row });
      }
      if (rows.length < 16) return straight;

      const stepAt = (row, o, c) => {
        let s = 0;
        for (let j = 1; j <= band; j++) s += row[(o + j) * 3 + c] - row[(o - j) * 3 + c];
        return s / band;
      };
      // Colour change that the whole side agrees on: ignores writing and grain.
      let dir = [0, 0, 0], strongest = 0;
      for (let o = band; o < width - band; o++) {
        const sum = [0, 1, 2].map((c) => rows.reduce((s, r) => s + clamp(stepAt(r.row, o, c), -40, 40), 0) / rows.length);
        const m = Math.hypot(...sum) * (1 - 0.3 * (Math.abs(o - span) / reach));
        if (m > strongest) { strongest = m; dir = sum; }
      }
      if (strongest < 1.5) return straight;
      const norm = Math.hypot(...dir);
      let pts = [];
      for (const { along, row } of rows) {
        let top = 0, at = 0, weight = 0;
        const vals = [];
        for (let o = band; o < width - band; o++) {
          const v = (stepAt(row, o, 0) * dir[0] + stepAt(row, o, 1) * dir[1] + stepAt(row, o, 2) * dir[2]) / norm;
          vals.push(v);
          if (v > top) { top = v; at = o; }
        }
        if (top < norm * 0.35) continue;
        // Centre of the peak, for better than one-pixel precision.
        let sum = 0;
        for (let o = Math.max(band, at - band); o <= Math.min(width - band - 1, at + band); o++) {
          const v = Math.max(0, vals[o - band] - top * 0.5);
          sum += v * o; weight += v;
        }
        pts.push([along, (weight ? sum / weight : at) - span]);
      }
      const fit = fitLine(pts, len, Math.max(1.2, size * 0.0016));
      if (!fit) return straight;
      return { x: a.x + nx * fit.base, y: a.y + ny * fit.base, dx: ux + nx * fit.slope, dy: uy + ny * fit.slope };
    });

    const result = quad.map((corner, i) => {
      const m = sides[(i + 3) % 4], n = sides[i];
      const den = m.dx * n.dy - m.dy * n.dx;
      if (Math.abs(den) < 0.2) return corner;
      const t = ((n.x - m.x) * n.dy - (n.y - m.y) * n.dx) / den;
      const p = { x: m.x + m.dx * t, y: m.y + m.dy * t };
      return Math.hypot(p.x - corner.x, p.y - corner.y) < reach * 3 ? p : corner;
    }).map((p) => ({ x: clamp(p.x / w, 0, 1), y: clamp(p.y / h, 0, 1) }));
    const convex = result.every((p, i) => cross(p, result[(i + 1) % 4], result[(i + 2) % 4]) > 0.0005);
    return convex ? result : corners;
  }

  /* The line most points agree on, so a finger or a fold can't pull it away. */
  function fitLine(pts, len, tolerance) {
    if (pts.length < 14) return null;
    let best = null, most = 0;
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 6; j < pts.length; j += 3) {
        const slope = (pts[j][1] - pts[i][1]) / (pts[j][0] - pts[i][0] || 1);
        if (Math.abs(slope) > 0.06) continue;
        const base = pts[i][1] - slope * pts[i][0];
        let count = 0;
        for (const p of pts) if (Math.abs(p[1] - base - slope * p[0]) < tolerance) count++;
        if (count > most) { most = count; best = { slope, base }; }
      }
    }
    if (!best || most < pts.length * 0.3) return null;
    for (let round = 0; round < 2; round++) {
      const near = pts.filter((p) => Math.abs(p[1] - best.base - best.slope * p[0]) < tolerance * 1.3);
      const mx = near.reduce((s, p) => s + p[0], 0) / near.length, my = near.reduce((s, p) => s + p[1], 0) / near.length;
      let xy = 0, xx = 0;
      for (const p of near) { xy += (p[0] - mx) * (p[1] - my); xx += (p[0] - mx) ** 2; }
      if (near.length < 8 || xx < len) break;
      best = { slope: xy / xx, base: my - (xy / xx) * mx };
    }
    return best;
  }

  return { find, orderCorners };
})();
