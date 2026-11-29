/* Picking and surface-aligned annotations for the original, metre-scale Ramenki geometry. */
(function () {
  'use strict';

  function dot(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  }
  function cross(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }
  function unit(v) {
    const length = Math.hypot(v[0], v[1], v[2]);
    return length > 1e-10 ? [v[0] / length, v[1] / length, v[2] / length] : null;
  }
  function finite3(v) {
    return v && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
  }
  const minus = (a, b) => [a[0]-b[0], a[1]-b[1], a[2]-b[2]];
  const vertex = (positions, i) => [positions[i*3], positions[i*3+1], positions[i*3+2]];
  function inPlane(vector, normal) {
    const along=dot(vector,normal);
    return vector.map((v,i)=>v-normal[i]*along);
  }

  // Older meshes without feature edges: weld UV/normal seams and discard edges shared
  // by two coplanar triangles. A roof's triangulation must not become a drawing grid.
  function perimeterEdges(mesh, signedDistance, eps) {
    const p=mesh.positions, idx=mesh.indices, count=p.length/3;
    const distances=new Float64Array(count), keys=new Array(count), boundary=new Map();
    for(let i=0;i<count;i++)distances[i]=signedDistance(vertex(p,i));
    function key(i) {
      if(keys[i]===undefined)keys[i]=vertex(p,i).map(x=>Math.round(x/eps)).join(',');
      return keys[i];
    }
    function visit(a,b) {
      const ka=key(a),kb=key(b),pair=ka<kb?ka+'/'+kb:kb+'/'+ka;
      if(boundary.has(pair))boundary.set(pair,null);else boundary.set(pair,[a,b]);
    }
    for(let j=0;j<idx.length;j+=3){
      const a=idx[j],b=idx[j+1],c=idx[j+2];
      if(Math.abs(distances[a])>eps||Math.abs(distances[b])>eps||Math.abs(distances[c])>eps)continue;
      visit(a,b);visit(b,c);visit(c,a);
    }
    const edges=[];
    for(const pair of boundary.values())if(pair)edges.push(pair[0],pair[1]);
    return edges;
  }

  function gridAxis(mesh, origin, normal, localScale) {
    const level=unit(cross([0,1,0],normal));
    const reference=Math.abs(normal[1])<.985&&level?level:unit(inPlane([1,0,0],normal));
    const second=cross(normal,reference), p=mesh.positions;
    const eps=Math.max(1e-7,localScale*1e-6,Math.max(...origin.map(Math.abs))*5e-8);
    const signedDistance=v=>dot(minus(v,origin),normal);
    const edges=mesh.edges?.length?mesh.edges:perimeterEdges(mesh,signedDistance,eps);
    // Vote modulo 90 degrees so both axes of a rectangular bay reinforce each other.
    // Distance weights favour this roof or ramp over a disconnected face on the same level.
    const bins=36, scores=new Float64Array(bins), strongest=new Float64Array(bins), representatives=new Array(bins);
    const scale2=localScale*localScale;
    for(let j=0;j<edges.length;j+=2){
      const a=vertex(p,edges[j]),b=vertex(p,edges[j+1]);
      if(Math.abs(signedDistance(a))>eps||Math.abs(signedDistance(b))>eps)continue;
      const edge=inPlane(minus(b,a),normal), len2=dot(edge,edge);if(len2<=eps*eps)continue;
      const delta=minus(origin,a), pos=Math.max(0,Math.min(1,dot(delta,edge)/len2));
      const residual=delta.map((x,i)=>x-pos*edge[i]);
      const weight=Math.min(Math.sqrt(len2),2*localScale)/Math.pow(1+dot(residual,residual)/scale2,2);
      if(weight<=localScale*1e-7)continue;
      const angle=Math.atan2(dot(edge,second),dot(edge,reference));
      const bin=((Math.round(angle*bins/(Math.PI/2))%bins)+bins)%bins;
      scores[bin]+=weight;
      if(weight>strongest[bin]){strongest[bin]=weight;representatives[bin]=edge;}
    }
    let best=-1,bestScore=0;
    for(let i=0;i<bins;i++){
      if(!representatives[i])continue;
      const score=scores[i]+.5*(scores[(i+1)%bins]+scores[(i+bins-1)%bins]);
      if(score>bestScore){bestScore=score;best=i;}
    }
    if(best<0)return reference;
    let chosen=unit(representatives[best]);
    const perpendicular=cross(normal,chosen);
    if(Math.abs(dot(perpendicular,reference))>Math.abs(dot(chosen,reference)))chosen=perpendicular;
    return dot(chosen,reference)<0?chosen.map(x=>-x):chosen;
  }

  function projectLine(plane, ray, options={}) {
    if(!plane||!finite3(plane.origin)||!finite3(plane.normal)||!finite3(plane.u)||!finite3(plane.v)||
       !finite3(ray?.origin)||!finite3(ray.direction))return null;
    const direction=unit(ray.direction);if(!direction)return null;
    const denominator=dot(plane.normal,direction);
    if(Math.abs(denominator)<1e-6)return null;
    const t=dot(plane.normal,minus(plane.origin,ray.origin))/denominator;
    if(!Number.isFinite(t)||t<0)return null;
    const displacement=minus(ray.origin,plane.origin).map((v,i)=>v+t*direction[i]);
    let x=dot(displacement,plane.u),y=dot(displacement,plane.v),axis=null;
    if(options.orthogonal){
      if(Math.abs(x)>=Math.abs(y)){axis='u';y=0;}else{axis='v';x=0;}
    }
    return {point:plane.origin.map((v,i)=>v+x*plane.u[i]+y*plane.v[i]),normal:[...plane.normal],group:plane.group,
      mesh:plane.mesh,meshIndex:plane.meshIndex,triangle:plane.triangle,axis,uv:[x,y]};
  }

  function buildIndex(mesh, box) {
    const count = mesh.indices.length / 3;
    const order = new Uint32Array(count);
    for (let t = 0; t < count; t++) order[t] = t;
    return { mesh, order, tree: { box, start: 0, end: count } };
  }

  function splitNode(node, entry) {
    const start = node.start, end = node.end;
    const box = node.box, order = entry.order, pos = entry.mesh.positions, idx = entry.mesh.indices;
    let axis = 0;
    for (let a = 1; a < 3; a++) {
      if (box[a + 3] - box[a] > box[axis + 3] - box[axis]) axis = a;
    }
    const pivot = (box[axis] + box[axis + 3]) * 1.5;
    let middle = start;
    for (let k = start; k < end; k++) {
      const face = order[k], corner = face * 3;
      const sum = pos[idx[corner] * 3 + axis] + pos[idx[corner + 1] * 3 + axis] + pos[idx[corner + 2] * 3 + axis];
      if (sum < pivot) {
        order[k] = order[middle];
        order[middle++] = face;
      }
    }
    // Coincident centroids and long outliers still produce a bounded depth.
    if (Math.min(middle - start, end - middle) < (end - start) / 8) middle = (start + end) >>> 1;
    function child(begin, stop) {
      const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (let k = begin; k < stop; k++) {
        const corner = order[k] * 3;
        for (let v = corner; v < corner + 3; v++) {
          const at = idx[v] * 3, x = pos[at], y = pos[at + 1], z = pos[at + 2];
          b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.min(b[2], z);
          b[3] = Math.max(b[3], x); b[4] = Math.max(b[4], y); b[5] = Math.max(b[5], z);
        }
      }
      return { box: b, start: begin, end: stop };
    }
    node.left = child(start, middle);
    node.right = child(middle, end);
  }

  // Parameter at entry, or Infinity for a box behind the camera or outside the ray.
  function boxEntry(box, origin, direction, far) {
    let near = 0;
    for (let axis = 0; axis < 3; axis++) {
      const d = direction[axis], o = origin[axis], low = box[axis], high = box[axis + 3];
      if (Math.abs(d) < 1e-12) {
        if (o < low || o > high) return Infinity;
        continue;
      }
      const t0 = (low - o) / d, t1 = (high - o) / d;
      near = Math.max(near, Math.min(t0, t1));
      far = Math.min(far, Math.max(t0, t1));
      if (near > far) return Infinity;
    }
    return near;
  }

  function create(meshes) {
    const entries = meshes.map(mesh => {
      const b = mesh.bounds;
      const box = finite3(b?.min) && finite3(b?.max) ? [...b.min, ...b.max] : null;
      return { mesh, box, index: null };
    });
    function meshBox(entry) {
      if (entry.box) return entry.box;
      // Older scene loaders supply just the decoded geometry. Derive its bounds on demand.
      const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], p = entry.mesh.positions;
      for (let i = 0; i < p.length; i += 3) {
        for (let axis = 0; axis < 3; axis++) {
          const v = p[i + axis];
          b[axis] = Math.min(b[axis], v);
          b[axis + 3] = Math.max(b[axis + 3], v);
        }
      }
      entry.box = b;
      return b;
    }
    function intersect(origin, rawDirection, visible) {
      if (!finite3(origin) || !finite3(rawDirection)) return null;
      const d = unit(rawDirection);
      if (!d) return null;
      let best = Infinity, hit = null;
      function visit(node, entry, meshIndex) {
        // Refine only boxes reached by a real ray. Children reuse the original mesh buffers
        // and persist for subsequent hits on this surface.
        if (!node.left && node.end - node.start > 16) splitNode(node, entry);
        if (node.left) {
          const dl = boxEntry(node.left.box, origin, d, best);
          const dr = boxEntry(node.right.box, origin, d, best);
          if (dl <= dr) {
            if (dl < best) visit(node.left, entry, meshIndex);
            if (dr < best) visit(node.right, entry, meshIndex);
          } else {
            if (dr < best) visit(node.right, entry, meshIndex);
            if (dl < best) visit(node.left, entry, meshIndex);
          }
          return;
        }
        const m = entry.mesh, p = m.positions, index = m.indices;
        for (let j = node.start; j < node.end; j++) {
          const t = entry.order[j];
          const i0 = index[t * 3] * 3, i1 = index[t * 3 + 1] * 3, i2 = index[t * 3 + 2] * 3;
          const ax = p[i0], ay = p[i0 + 1], az = p[i0 + 2];
          const bx = p[i1] - ax, by = p[i1 + 1] - ay, bz = p[i1 + 2] - az;
          const cx = p[i2] - ax, cy = p[i2 + 1] - ay, cz = p[i2 + 2] - az;
          const hx = d[1] * cz - d[2] * cy, hy = d[2] * cx - d[0] * cz, hz = d[0] * cy - d[1] * cx;
          const det = bx * hx + by * hy + bz * hz;
          if (Math.abs(det) < 1e-12) continue;
          const sx = origin[0] - ax, sy = origin[1] - ay, sz = origin[2] - az;
          const u = (sx * hx + sy * hy + sz * hz) / det;
          if (u < -1e-9 || u > 1 + 1e-9) continue;
          const qx = sy * bz - sz * by, qy = sz * bx - sx * bz, qz = sx * by - sy * bx;
          const v = (d[0] * qx + d[1] * qy + d[2] * qz) / det;
          if (v < -1e-9 || u + v > 1 + 1e-9) continue;
          const distance = (cx * qx + cy * qy + cz * qz) / det;
          if (distance < 1e-5 || distance >= best) continue;
          let normal = unit([by * cz - bz * cy, bz * cx - bx * cz, bx * cy - by * cx]);
          if (!normal) continue;
          best = distance;
          if (dot(normal, d) > 0) normal = normal.map(x => -x);
          hit = { point: [origin[0] + d[0] * best, origin[1] + d[1] * best, origin[2] + d[2] * best],
            normal, group: m.group, mesh: m.name, meshIndex, triangle: t, distance };
        }
      }
      const candidates = [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry.mesh.indices.length) continue;
        if (visible && !(typeof visible === 'function' ? visible(entry.mesh, i) : visible.has(entry.mesh.group))) continue;
        const dist = boxEntry(meshBox(entry), origin, d, Infinity);
        if (dist < Infinity) candidates.push([dist, i]);
      }
      candidates.sort((a, b) => a[0] - b[0]);
      for (const [dist, i] of candidates) {
        if (dist >= best) break;
        const entry = entries[i];
        if (!entry.index) entry.index = buildIndex(entry.mesh, entry.box);
        visit(entry.index.tree, entry.index, i);
      }
      return hit;
    }
    function drawingPlane(hit) {
      const mesh=entries[hit?.meshIndex]?.mesh;
      if(!mesh||!finite3(hit.point)||!Number.isInteger(hit.triangle)||hit.triangle<0||hit.triangle*3+2>=mesh.indices.length)return null;
      const start=hit.triangle*3,p=mesh.positions,idx=mesh.indices;
      const a=vertex(p,idx[start]),b=vertex(p,idx[start+1]),c=vertex(p,idx[start+2]);
      const ab=minus(b,a),ac=minus(c,a);
      let normal=unit(cross(ab,ac));if(!normal)return null;
      if(finite3(hit.normal)&&dot(normal,hit.normal)<0)normal=normal.map(x=>-x);
      const origin=inPlane(minus(hit.point,a),normal).map((x,i)=>x+a[i]);
      const localScale=Math.max(Math.hypot(...ab),Math.hypot(...ac),Math.hypot(...minus(b,c)),1e-6);
      // Vertical walls always have a true level line and a vertical line, also on a rotated building.
      const u=Math.abs(normal[1])<=.025?unit(cross([0,1,0],normal)):gridAxis(mesh,origin,normal,localScale);
      return {origin,normal,u,v:cross(normal,u),group:mesh.group,mesh:mesh.name,meshIndex:hit.meshIndex,triangle:hit.triangle};
    }
    return {intersect,drawingPlane};
  }

  function strokeGeometry(stroke) {
    const vertices = [], width = Number(stroke.width);
    if (!(width > 0 && Number.isFinite(width))) return new Float32Array(0);
    const radius = width / 2, offset = 0.045;
    function shift(p, v, amount) {
      return [p[0] + v[0] * amount, p[1] + v[1] * amount, p[2] + v[2] * amount];
    }
    function disk(p, n) {
      const helper = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
      const a = unit(cross(helper, n)), b = cross(n, a);
      let last = shift(p, a, radius);
      for (let i = 1; i <= 12; i++) {
        const theta = i * Math.PI / 6;
        const next = shift(shift(p, a, radius * Math.cos(theta)), b, radius * Math.sin(theta));
        vertices.push(...p, ...last, ...next);
        last = next;
      }
    }
    for (const path of stroke.paths || []) {
      let previous = null;
      for (const sample of path) {
        if (!sample || !finite3(sample.point) || !finite3(sample.normal)) { previous = null; continue; }
        const n = unit(sample.normal);
        if (!n) { previous = null; continue; }
        const p = shift(sample.point, n, offset);
        // Each cap lies on the actual hit plane. Separate paths and building groups never bridge.
        disk(p, n);
        if (previous && previous.group === sample.group) {
          const q = previous.p;
          const travel = [p[0] - q[0], p[1] - q[1], p[2] - q[2]];
          const side0 = unit(cross(previous.n, travel)), side1 = unit(cross(n, travel));
          if (side0 && side1 && dot(previous.n, n) >= -0.05) {
            const a = shift(q, side0, radius), b = shift(q, side0, -radius);
            const c = shift(p, side1, -radius), e = shift(p, side1, radius);
            vertices.push(...a, ...b, ...c, ...a, ...c, ...e);
          }
        }
        previous = { p, n, group: sample.group };
      }
    }
    return new Float32Array(vertices);
  }
  window.RamenkiSurface = {create,strokeGeometry,projectLine};
})();
