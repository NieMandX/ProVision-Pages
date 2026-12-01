// Project coordinates are metres. The overlay uses the same CSS pixels as view.project().
window.ProVisionLightGizmo = (() => {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const axes = {x:[1,0,0], y:[0,1,0], z:[0,0,1]};
  const colors = {x:'#fa9488', y:'#8cdbb0', z:'#89bfff'};
  const add = (a,b) => a.map((v,i) => v+b[i]);
  const sub = (a,b) => a.map((v,i) => v-b[i]);
  const scale = (a,s) => a.map(v => v*s);
  const dot = (a,b) => a.reduce((s,v,i) => s+v*b[i],0);
  const cross = (a,b) => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  const unit = a => scale(a,1/(Math.hypot(...a)||1));
  const spotDirection = light => unit(light.direction || [0,-.5,.866]);
  const lampIcon = 'M-3.1 2.4C-3.1.5-5.3-.1-5.3-3.1a5.3 5.3 0 0 1 10.6 0c0 3-2.2 3.6-2.2 5.5ZM-2.7 5h5.4M-1.6 7.3h3.2';
  const spotIcon = 'm-6-4 6-2 2 6-6 2zM3-4l4-3M4-1l4 .5M-2 3l1 3h4';
  function svg(tag, attrs, parent) {
    const node = document.createElementNS(NS,tag);
    for (const [key,value] of Object.entries(attrs)) node.setAttribute(key,value);
    if (parent) parent.append(node);
    return node;
  }
  const transform = (el,p) => el.setAttribute('transform','translate('+p.x+' '+p.y+')');
  const show = (el,visible) => el.style.display = visible ? '' : 'none';
  const linePath = (a,b) => 'M'+a.x+' '+a.y+' L'+b.x+' '+b.y;

  function attach({view, select, preview, commit, cancel}) {
    const canvas = document.getElementById('model-canvas'), stage = canvas.parentElement;
    const overlay = svg('svg',{id:'light-gizmo', role:'group','aria-label':'Источники света в сцене'},stage);
    const guides = svg('g',{},overlay);
    const beam = svg('path',{class:'lg-beam'},guides);
    const cone = svg('path',{class:'lg-cone'},guides);
    const markers = svg('g',{},overlay);
    const controls = svg('g',{},overlay);
    const nodes = new Map(), handles = {};
    for (const [key,color] of Object.entries(colors)) {
      const track = svg('path',{class:'lg-track',stroke:color},guides);
      const handle = svg('g',{'data-light-handle':key,role:'button',tabindex:'0','aria-label':'Переместить по оси '+key.toUpperCase()},controls);
      svg('title',{},handle).textContent = 'Переместить по оси '+key.toUpperCase();
      svg('circle',{r:12,class:'lg-hit'},handle);
      svg('circle',{r:7.8,fill:color,class:'lg-axis'},handle);
      svg('text',{class:'lg-axis-label',y:0.6},handle).textContent=key.toUpperCase();
      handles[key]={track,handle};
    }
    const aim = svg('g',{'data-light-handle':'aim',role:'button',tabindex:'0','aria-label':'Повернуть прожектор'},controls);
    svg('title',{},aim).textContent='Потяните, чтобы повернуть прожектор';
    svg('circle',{r:14,class:'lg-hit'},aim);
    svg('circle',{r:8,class:'lg-target'},aim);
    svg('path',{d:'M-4 0h8M0-4v8',class:'lg-icon'},aim);
    const aimLeader = svg('path',{class:'lg-leader'},guides);
    let state={lights:{},selectedId:'',visible:false,editable:false,mode:'move'}, drag=null, queued=0;
    show(overlay,false);

    function marker(id) {
      if (nodes.has(id)) return nodes.get(id);
      const group=svg('g',{'data-light-id':id,'data-light-handle':'move',role:'button',tabindex:'0'},markers);
      const title=svg('title',{},group);
      svg('circle',{r:15,class:'lg-hit'},group);
      svg('circle',{r:11.5,class:'lg-marker'},group);
      const icon=svg('path',{class:'lg-icon'},group);
      const row={group,title,icon};nodes.set(id,row);return row;
    }
    function drawCone(light,origin,dir,metres) {
      const angle=Math.max(5,Math.min(85,light.angle||25))*Math.PI/180;
      const length=Math.min(light.range||25,metres*72,metres*62/Math.tan(angle));
      const center=add(light.position,scale(dir,length)), radius=length*Math.tan(angle);
      const a=unit(cross(dir,Math.abs(dir[1])<.9?axes.y:axes.x)), b=cross(dir,a);
      const ring=[];
      for (let i=0;i<32;i++) {
        const t=i*Math.PI/16;
        const p=view.project(add(center,add(scale(a,radius*Math.cos(t)),scale(b,radius*Math.sin(t)))));
        if (!p || p.depth<0 || p.depth>1) return '';
        ring.push(p);
      }
      // Draw the two tangents to the projected cross-section of the cone.
      const center2=view.project(center), dx=center2.x-origin.x,dy=center2.y-origin.y;
      const offsets=ring.map(p=>(p.x-origin.x)*dy-(p.y-origin.y)*dx);
      const left=ring[offsets.indexOf(Math.min(...offsets))],right=ring[offsets.indexOf(Math.max(...offsets))];
      return 'M'+ring.map(p=>p.x+' '+p.y).join(' L')+' Z '+linePath(origin,left)+' '+linePath(origin,right);
    }
    function draw() {
      if (!state.visible) return;
      const {lights,selectedId,editable,mode}=state;
      for (const [id,row] of nodes) if (!Object.hasOwn(lights,id)) { row.group.remove();nodes.delete(id); }
      for (const [id,light] of Object.entries(lights)) {
        const p=view.project(light.position), row=marker(id);
        show(row.group,p?.visible);
        if (!p?.visible) continue;
        transform(row.group,p);
        row.group.classList.toggle('lg-selected',id===selectedId);
        row.group.classList.toggle('lg-movable',editable && mode==='move');
        row.group.style.setProperty('--lg-color',/^#[0-9a-f]{6}$/i.test(light.color)?light.color:'#ffdeb3');
        row.title.textContent=light.name || 'Источник света';
        row.group.setAttribute('aria-label',row.title.textContent);
        row.group.setAttribute('aria-pressed',String(id===selectedId));
        row.icon.setAttribute('d',light.type==='spot'?spotIcon:lampIcon);
      }
      const light=lights[selectedId], origin=light && view.project(light.position);
      const active=!!origin?.visible, rotating=active && light.type==='spot' && mode==='rotate';
      const translating=active && editable && mode==='move', ends={};
      if (translating) for (const [key,axis] of Object.entries(axes)) {
        const end=view.project(add(light.position,scale(axis,view.worldSizeForPixels(light.position,64))));
        if (end && end.depth>=0 && end.depth<=1 && Math.hypot(end.x-origin.x,end.y-origin.y)>22) ends[key]=end;
      }
      for (const [key,control] of Object.entries(handles)) {
        const {track,handle}=control;
        if (translating) {
          let end=ends[key];
          control.depthDrag=null;
          if (!end) {
            // End-on axes collapse in plan/elevation views. Put a short dashed handle in a free sector.
            const others=Object.values(ends).map(p=>unit([p.x-origin.x,p.y-origin.y]));
            const offsets=[[-1,1],[1,1],[-1,-1],[1,-1]].map(unit);
            const score=v=>Math.max(-1,...others.map(other=>dot(other,v)));
            control.depthDrag=offsets.reduce((best,v)=>score(v)<score(best)?v:best);
            end={x:origin.x+control.depthDrag[0]*43,y:origin.y+control.depthDrag[1]*43};
          }
          track.classList.toggle('lg-depth',!!control.depthDrag);
          track.setAttribute('d',linePath(origin,end));transform(handle,end);handle.dataset.lightId=selectedId;
        }
        show(track,translating);show(handle,translating);
      }
      const showSpot=active && light.type==='spot', dir=showSpot && spotDirection(light);
      const metres=showSpot && view.worldSizeForPixels(light.position,1);
      const target=showSpot && view.project(add(light.position,scale(dir,metres*84)));
      const visibleTarget=target && target.depth>=0 && target.depth<=1;
      show(cone,showSpot);show(beam,visibleTarget);show(aim,editable && rotating && visibleTarget);
      show(aimLeader,false);
      if (showSpot) cone.setAttribute('d',drawCone(light,origin,dir,metres));
      if (visibleTarget) {
        beam.setAttribute('d',linePath(origin,target));
        if (editable && rotating) {
          const end={x:target.x,y:target.y};
          if (Math.hypot(end.x-origin.x,end.y-origin.y)<23) {
            // A spotlight aimed directly at the camera still needs a reachable handle.
            end.x=origin.x+32;end.y=origin.y-24;
            aimLeader.setAttribute('d',linePath(target,end));show(aimLeader,true);
          }
          transform(aim,end);aim.dataset.lightId=selectedId;
        }
      }
    }
    function schedule() {
      if (state.visible && !queued) queued=requestAnimationFrame(()=>{queued=0;draw();});
    }
    function point(ev) {
      const r=canvas.getBoundingClientRect();
      return {x:ev.clientX-r.left,y:ev.clientY-r.top};
    }
    function axisParameter(world,axis,pixel) {
      const ray=view.rayAt(pixel.x,pixel.y);
      if (!ray) return null;
      const delta=sub(ray.origin,world), cosine=dot(ray.direction,axis);
      return 1-cosine*cosine>.008 ? (dot(delta,axis)-cosine*dot(delta,ray.direction))/(1-cosine*cosine) : null;
    }
    function dragBasis(handle,id,pixel) {
      const lamp=state.lights[id], position=lamp.position.slice(), direction=spotDirection(lamp);
      const p=view.project(position);if (!p?.visible) return null;
      const start=view.unproject(pixel.x,pixel.y,p.depth);if (!start) return null;
      const data={id,handle,position,direction,pixel,depth:p.depth,start,patch:null};
      if (axes[handle]) {
        data.axisStart=axisParameter(position,axes[handle],pixel);
        data.depthDrag=handles[handle].depthDrag;
        if (data.axisStart===null && !data.depthDrag) return null;
        data.metresPerPixel=view.worldSizeForPixels(position,1);
      }
      if (handle==='aim') {
        const right=unit(sub(view.unproject(pixel.x+1,pixel.y,p.depth),start));
        const up=unit(sub(view.unproject(pixel.x,pixel.y-1,p.depth),start));
        const outward=unit(cross(right,up));
        const u=dot(direction,right), v=dot(direction,up), radius=Math.hypot(u,v);
        const theta=Math.atan2(radius,dot(direction,outward));
        // Azimuthal equidistant coordinates let a single gesture cross into the far hemisphere.
        data.ball={right,up,outward,u:theta*(radius>1e-6?u/radius:1),v:theta*(radius>1e-6?v/radius:0)};
      }
      return data;
    }
    function transformed(data,pixel) {
      if (data.handle==='aim') {
        const ball=data.ball, sensitivity=Math.PI/(2*84);
        const u=ball.u+(pixel.x-data.pixel.x)*sensitivity,v=ball.v-(pixel.y-data.pixel.y)*sensitivity;
        const theta=Math.hypot(u,v), factor=theta>1e-6?Math.sin(theta)/theta:1;
        return {direction:unit(add(add(scale(ball.right,u*factor),scale(ball.up,v*factor)),scale(ball.outward,Math.cos(theta))))};
      }
      let displacement;
      if (data.depthDrag) {
        const pixels=dot([pixel.x-data.pixel.x,pixel.y-data.pixel.y],data.depthDrag);
        displacement=scale(axes[data.handle],pixels*data.metresPerPixel);
      } else if (axes[data.handle]) {
        const t=axisParameter(data.position,axes[data.handle],pixel);
        if (t===null) return null;
        displacement=scale(axes[data.handle],t-data.axisStart);
      } else {
        const end=view.unproject(pixel.x,pixel.y,data.depth);if (!end) return null;
        displacement=sub(end,data.start);
      }
      return {position:add(data.position,displacement).map(n=>Math.max(-1e7,Math.min(1e7,n)))};
    }
    function release() {
      const old=drag;
      drag=null;overlay.classList.remove('lg-dragging');
      if (old && overlay.hasPointerCapture(old.pointer)) overlay.releasePointerCapture(old.pointer);
      return old;
    }
    function cancelDrag() {
      const old=release();
      if (old?.patch) cancel(old.id,old.handle==='aim'?{direction:old.direction}:{position:old.position});
    }
    function down(ev) {
      if (drag || !ev.isPrimary || ev.button!==0) return;
      const target=ev.target.closest('[data-light-handle]');if (!target) return;
      const id=target.dataset.lightId,handle=target.dataset.lightHandle;
      if (!state.visible || !state.lights[id]) return;
      ev.preventDefault();ev.stopPropagation();
      if (state.selectedId!==id) select(id);
      if (!state.editable || (handle==='move' && state.mode==='rotate')) return;
      const basis=dragBasis(handle,id,point(ev));if (!basis) return;
      drag={...basis,pointer:ev.pointerId};
      overlay.setPointerCapture(ev.pointerId);
    }
    function move(ev) {
      if (!drag || drag.pointer!==ev.pointerId) return;
      const p=point(ev);
      if (drag.last?.x===p.x && drag.last.y===p.y) return;
      if (!drag.patch && Math.hypot(p.x-drag.pixel.x,p.y-drag.pixel.y)<3) return;
      const patch=transformed(drag,p);if (!patch) return;
      drag.patch=patch;drag.last=p;overlay.classList.add('lg-dragging');
      preview(drag.id,patch);
    }
    function up(ev) {
      if (!drag || drag.pointer!==ev.pointerId) return;
      move(ev);
      const old=release();
      if (old?.patch) {
        const key=old.handle==='aim'?'direction':'position';
        if (Math.hypot(...sub(old.patch[key],old[key]))<1e-8) cancel(old.id,{[key]:old[key]});
        else commit(old.id,old.patch);
      }
    }
    function interrupted(ev) {if (drag && drag.pointer===ev.pointerId) cancelDrag();}
    function escape(ev) {
      if (drag && ev.key==='Escape') {ev.preventDefault();ev.stopImmediatePropagation();cancelDrag();}
    }
    function stageInput(ev) {
      if (drag && (ev.type==='wheel' || ev.pointerId!==drag.pointer)) {ev.preventDefault();ev.stopPropagation();}
    }
    function key(ev) {
      const el=ev.target.closest('[data-light-handle]');if (!el || !state.visible) return;
      const id=el.dataset.lightId,handle=el.dataset.lightHandle;
      if (ev.key==='Enter'||ev.key===' ') {ev.preventDefault();select(id);return;}
      const arrows={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
      if (!arrows[ev.key] || !state.editable || drag) return;
      if (state.selectedId!==id) select(id);
      if (handle==='move' && state.mode==='rotate') return;
      ev.preventDefault();ev.stopPropagation();
      const lamp=state.lights[id],p=view.project(lamp.position);if (!p?.visible) return;
      const delta=arrows[ev.key],pixels=ev.shiftKey?1:6;
      if (axes[handle]) {
        const distance=(delta[0]-delta[1])*view.worldSizeForPixels(lamp.position,pixels);
        commit(id,{position:add(lamp.position,scale(axes[handle],distance))});
      } else {
        const basis=dragBasis(handle,id,p);
        if (basis) commit(id,transformed(basis,{x:p.x+delta[0]*pixels,y:p.y+delta[1]*pixels}));
      }
    }
    overlay.addEventListener('pointerdown',down);
    overlay.addEventListener('pointermove',move);
    overlay.addEventListener('pointerup',up);
    overlay.addEventListener('pointercancel',interrupted);
    overlay.addEventListener('lostpointercapture',interrupted);
    overlay.addEventListener('keydown',key);
    stage.addEventListener('pointerdown',stageInput,true);
    stage.addEventListener('wheel',stageInput,{capture:true,passive:false});
    window.addEventListener('keydown',escape,true);
    window.addEventListener('blur',cancelDrag);
    window.addEventListener('ramenki:change',schedule);
    window.addEventListener('ramenki:ready',schedule);
    const resize=window.ResizeObserver && new ResizeObserver(schedule);resize?.observe(canvas);
    return {
      update(next) {
        const previous=state;
        state={...next,selectedId:String(next.selectedId??''),lights:next.lights||{}};
        if (drag && (!state.visible || !state.editable || state.selectedId!==drag.id ||
            !state.lights[drag.id] || state.mode!==previous.mode)) cancelDrag();
        show(overlay,state.visible);
        if (state.visible && (!previous.visible || previous.selectedId!==state.selectedId ||
            previous.mode!==state.mode || previous.editable!==state.editable)) draw();
        else schedule();
      },
      dispose() {
        cancelDrag();cancelAnimationFrame(queued);resize?.disconnect();overlay.remove();
        stage.removeEventListener('pointerdown',stageInput,true);stage.removeEventListener('wheel',stageInput,true);
        window.removeEventListener('keydown',escape,true);window.removeEventListener('blur',cancelDrag);
        window.removeEventListener('ramenki:change',schedule);window.removeEventListener('ramenki:ready',schedule);
      }
    };
  }
  return {attach};
})();
