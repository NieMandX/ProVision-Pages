/* World coordinates are in metres. Areas are measured on the least-squares plane. */
(function () {
  'use strict';

  function point3(p) {
    return p && [0, 1, 2].every(i => Number.isFinite(p[i]));
  }

  function distance(a, b) {
    return point3(a) && point3(b) ? Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) : NaN;
  }

  function dot(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  }

  function cross(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }

  // Orthogonal Jacobi rotations preserve the eigenvectors of this 3x3 covariance matrix.
  // The eigenvector of the smallest eigenvalue is the least-squares plane normal.
  function fitPlane(offsets) {
    const c = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    for (const d of offsets) {
      for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) c[i][j] += d[i] * d[j];
      }
    }
    const scale = c[0][0] + c[1][1] + c[2][2];
    for (let sweep = 0; sweep < 24; sweep++) {
      let p = 0, q = 1;
      if (Math.abs(c[0][2]) > Math.abs(c[p][q])) q = 2;
      if (Math.abs(c[1][2]) > Math.abs(c[p][q])) { p = 1; q = 2; }
      const off = c[p][q];
      if (Math.abs(off) <= scale * 1e-15) break;
      const a = c[p][p], b = c[q][q];
      const theta = Math.atan2(2 * off, b - a) / 2;
      const co = Math.cos(theta), si = Math.sin(theta);
      for (let k = 0; k < 3; k++) {
        if (k !== p && k !== q) {
          const u = c[k][p], v = c[k][q];
          c[p][k] = c[k][p] = co * u - si * v;
          c[q][k] = c[k][q] = si * u + co * v;
        }
        const u = axes[k][p], v = axes[k][q];
        axes[k][p] = co * u - si * v;
        axes[k][q] = si * u + co * v;
      }
      c[p][p] = co * co * a - 2 * co * si * off + si * si * b;
      c[q][q] = si * si * a + 2 * co * si * off + co * co * b;
      c[p][q] = c[q][p] = 0;
    }
    const order = [0, 1, 2].sort((a, b) => c[a][a] - c[b][b]);
    const column = i => axes.map(row => row[i]);
    return { normal: column(order[0]), axis: column(order[2]), secondVariance: c[order[1]][order[1]] };
  }

  function orientation(a, b, p, epsilon) {
    const x = b[0] - a[0], y = b[1] - a[1];
    const signed = x * (p[1] - a[1]) - y * (p[0] - a[0]);
    return Math.abs(signed) <= epsilon * Math.hypot(x, y) ? 0 : Math.sign(signed);
  }

  function contains(a, b, p, epsilon) {
    return [0, 1].every(i => p[i] >= Math.min(a[i], b[i]) - epsilon && p[i] <= Math.max(a[i], b[i]) + epsilon);
  }

  function intersects(a, b, c, d, epsilon) {
    const ac = orientation(a, b, c, epsilon), ad = orientation(a, b, d, epsilon);
    const ca = orientation(c, d, a, epsilon), cb = orientation(c, d, b, epsilon);
    return (ac * ad < 0 && ca * cb < 0) ||
      (ac === 0 && contains(a, b, c, epsilon)) || (ad === 0 && contains(a, b, d, epsilon)) ||
      (ca === 0 && contains(c, d, a, epsilon)) || (cb === 0 && contains(c, d, b, epsilon));
  }

  function polygon(input) {
    const result = { valid: false, value: 0, perimeter: 0, center: [0, 0, 0], normal: [0, 0, 0],
      reason: '', deviation: 0, tolerance: 0.015 };
    function fail(reason) { result.reason = reason; return result; }
    if (!Array.isArray(input) || input.length < 3) return fail('Укажите как минимум три точки.');
    if (!input.every(point3)) return fail('Одна из точек содержит некорректные координаты.');
    const points = input.slice();
    const low = Array.from(points[0]), high = Array.from(points[0]);
    for (const p of points) {
      for (let i = 0; i < 3; i++) {
        low[i] = Math.min(low[i], p[i]);
        high[i] = Math.max(high[i], p[i]);
      }
    }
    const size = distance(low, high);
    const epsilon = Math.max(0.00001, size * 1e-8);
    result.tolerance = Math.min(0.08, Math.max(0.015, size * 0.0005));
    // Accept the usual explicit closing vertex, but reject revisits inside the loop.
    if (distance(points[0], points[points.length - 1]) <= epsilon) points.pop();
    const n = points.length;
    if (n < 3) return fail('Нужны три различные точки.');
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (distance(points[i], points[j]) <= epsilon) return fail('Две вершины контура совпадают. Уберите повторную точку.');
      }
      result.perimeter += distance(points[i], points[(i + 1) % n]);
    }
    const anchor = points[0], mean = [0, 0, 0];
    for (const p of points) for (let i = 0; i < 3; i++) mean[i] += (p[i] - anchor[i]) / n;
    result.center = mean.map((v, i) => anchor[i] + v);
    const offsets = points.map(p => mean.map((v, i) => (p[i] - anchor[i]) - v));
    const fit = fitPlane(offsets);
    if (fit.secondVariance <= epsilon * epsilon) return fail('Точки лежат на одной прямой. Выберите участок с шириной и высотой.');
    result.normal = fit.normal;
    for (const p of offsets) result.deviation = Math.max(result.deviation, Math.abs(dot(p, fit.normal)));
    if (result.deviation > result.tolerance) {
      const cm = metres => (metres * 100).toLocaleString('ru-RU', { maximumFractionDigits: 1 });
      return fail('Контур выходит из одной плоскости на ' + cm(result.deviation) + ' см при допуске ' + cm(result.tolerance) + ' см. Выберите точки на одной грани.');
    }
    const u = fit.axis, v = cross(fit.normal, u);
    const xy = offsets.map(d => [dot(d, u), dot(d, v)]);
    for (let i = 0; i < n; i++) {
      const a = xy[i], b = xy[(i + 1) % n], next = xy[(i + 2) % n];
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) <= epsilon) return fail('Две соседние вершины совпадают в плоскости измерения.');
      if (orientation(a, b, next, epsilon) === 0 &&
          (b[0] - a[0]) * (next[0] - b[0]) + (b[1] - a[1]) * (next[1] - b[1]) < 0) {
        return fail('Соседние стороны накладываются. Укажите точки по порядку вдоль границы.');
      }
      for (let j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue;
        if (intersects(a, b, xy[j], xy[(j + 1) % n], epsilon)) return fail('Контур пересекает сам себя. Обойдите границу последовательно.');
      }
    }
    let doubleArea = 0, centerX = 0, centerY = 0;
    for (let i = 0; i < n; i++) {
      const a = xy[i], b = xy[(i + 1) % n], weight = a[0] * b[1] - a[1] * b[0];
      doubleArea += weight;
      centerX += (a[0] + b[0]) * weight;
      centerY += (a[1] + b[1]) * weight;
    }
    result.value = Math.abs(doubleArea) / 2;
    if (result.value <= epsilon * epsilon) return fail('Площадь слишком мала. Разнесите вершины контура.');
    centerX /= 3 * doubleArea;
    centerY /= 3 * doubleArea;
    result.center = result.center.map((v0, i) => v0 + u[i] * centerX + v[i] * centerY);
    if (doubleArea < 0) result.normal = result.normal.map(x => -x);
    result.valid = true;
    return result;
  }

  window.RamenkiMeasureMath = { distance, polygon };
})();
