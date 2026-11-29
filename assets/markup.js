(() => {
  'use strict';
  const canvas = document.querySelector('#model-canvas');
  const view = () => window.RamenkiViewer;
  const math = window.RamenkiMeasureMath;
  const {online,id,storageScope,readLocal}=window.ProVisionRuntime;
  const storageKey='provision.markup.v2:'+storageScope;
  const copy = x => JSON.parse(JSON.stringify(x));
  const uid = () => crypto.randomUUID?.() || Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  const fmt = n => Number(n).toLocaleString('ru-RU', {maximumFractionDigits:2});
  let records = [], undoStack = [], redoStack = [], points = [], active = null, down = null;
  let currentTool = 'orbit', color = '#ad4b33', width = 0.8, commentPoint = null, busy = false;
  let changeVersion = 0, overlayFrame = 0, draftStroke = null;
  const palette = ['#ad4b33','#252c2b','#3978c1','#418664','#d19a2c'];
  const overlay = document.querySelector('#measurement-overlay');
  const bar = document.querySelector('#context-bar');
  const seen = new Map();
  function tell(message) { window.dispatchEvent(new CustomEvent('provision:notice',{detail:message})); }
  function own(item) { return !online || item.author?.id === window.ProVisionRoom?.user?.id; }
  function localSave(){ if(!online)try{localStorage.setItem(storageKey,JSON.stringify(records));}catch{tell('Хранилище браузера заполнено. Последняя пометка не сохранена на диске.');} }
  function packet(hit){
    return {point:Array.from(hit.point),normal:Array.from(hit.normal || [0,1,0]),group:hit.group || 'site'};
  }
  function projected(p){return view()?.project(p);}
  function segmentDist(p,a,b) {
    const vec=b.map((x,i)=>x-a[i]), diff=p.map((x,i)=>x-a[i]);
    const dot=vec.reduce((acc,v,i)=>acc+v*diff[i],0), l2=vec.reduce((acc,v)=>acc+v*v,0);
    const t=l2 ? Math.max(0,Math.min(1,dot/l2)) : 0;
    return Math.hypot(...a.map((v,i)=>v+t*vec[i]-p[i]));
  }
  function addPathPoint(hit,xy) {
    if (!active) return;
    if (!hit) {active.cut=true;return;}
    const p=packet(hit), prev=active.last;
    if(prev && Math.hypot(xy.x-active.xy.x,xy.y-active.xy.y)<2) return;
    const jump=prev?math.distance(prev.point,p.point):0;
    const hop=prev?Math.hypot(xy.x-active.xy.x,xy.y-active.xy.y):0;
    const worldPerPixel=view().worldSizeForPixels?.(p.point,1)||0.4;
    const separate=active.cut||!prev||jump>Math.max(2.5*active.stroke.width,worldPerPixel*(hop*4+5));
    if(separate)active.stroke.paths.push([]);
    const last=active.stroke.paths.at(-1);
    if(!prev || separate || jump>0.005)last.push(p);
    active.xy=xy;active.last=p;active.cut=false;
  }
  function renderScene() {
    const engine=view();if(!engine?.getState().ready)return;
    const lines=[],fills=[];
    for(const rec of records) {
      if(rec.type==='stroke'){lines.push(rec);continue;}
      if(rec.type==='distance'||rec.type==='area'){
        lines.push({id:rec.id,color:rec.color || '#964b34',width:Math.max(.04,engine.worldSizeForPixels(rec.points[0].point,1.8)),measurement:true,paths:[rec.type==='area'?[...rec.points,rec.points[0]]:rec.points]});
        if(rec.type==='area')fills.push({id:rec.id,color:rec.color||'#ad4b33',points:rec.points.map(p=>p.point),opacity:.20});
      }
    }
    if(draftStroke)lines.push(draftStroke);
    if(points.length)lines.push({id:'preview-line',color:'#137b80',width:Math.max(.03,engine.worldSizeForPixels(points[0].point,2)),measurement:true,paths:[points]});
    engine.setStrokes(lines);engine.setAreas(fills);scheduleOverlay();
  }
  function labelElements(id) {
    if(seen.has(id))return seen.get(id);
    const ns='http://www.w3.org/2000/svg',make=t=>document.createElementNS(ns,t);
    const g=make('g'),r=make('rect'),text=make('text'),title=make('title');
    r.classList.add('metric-bg');text.classList.add('metric-text');r.setAttribute('height','22');r.setAttribute('y','-11');
    g.append(r,text,title);overlay.append(g); const obj={g,r,text,title};seen.set(id,obj);return obj;
  }
  function scheduleOverlay(){if(!overlayFrame)overlayFrame=requestAnimationFrame(drawOverlay);}
  function drawOverlay(){
    overlayFrame=0;if(!view()?.getState().ready)return;
    const labels=records.filter(it=>it.type==='distance'||it.type==='area'||it.type==='comment').map(it=>{
      let world,itText;
      if(it.type==='comment'){world=it.point.point;itText=(it.author?.name||'Автор')+' · '+it.text.slice(0,26)+(it.text.length>26?'…':'');}
      else {world=it.center||it.points[0].point.map((x,i)=>(x+it.points[1].point[i])/2);itText=fmt(it.value)+(it.type==='area'?' м²':' м');}
      return {id:it.id,world,text:itText,comment:it.type==='comment',title:it.type==='comment'?it.text:itText};
    });
    if(points.length)points.forEach((pt,i)=>labels.push({id:'draft'+i,world:pt.point,text:String(i+1),title:'Вершина '+(i+1)}));
    if(commentPoint)labels.push({id:'draft-comment',world:commentPoint.point,text:'Комментарий',title:'Новая точка'});
    const keep=new Set();
    for(const l of labels){
      keep.add(l.id);const point=projected(l.world),e=labelElements(l.id);
      if(!point?.visible){e.g.style.display='none';continue;}
      e.g.style.display='';e.g.setAttribute('transform','translate('+point.x+' '+(point.y-13)+')');
      if(e.text.textContent!==l.text){e.text.textContent=l.text;const w=Math.ceil(e.text.getComputedTextLength?.()||l.text.length*7)+14;e.r.setAttribute('width',w);e.r.setAttribute('x',-w/2);}
      e.title.textContent=l.title;
      if(l.comment){e.g.style.pointerEvents='auto';e.g.style.cursor='pointer';e.g.onclick=()=>window.dispatchEvent(new CustomEvent('provision:showmark',{detail:l.id}));}
    }
    for(const [id,e] of seen)if(!keep.has(id)){e.g.remove();seen.delete(id);}
  }
  function refresh(){changeVersion++;renderScene();context();window.dispatchEvent(new Event('provision:items'));}
  function replaceRemote(items){if(!Array.isArray(items))return;records=items;refresh();}
  async function mutate(kind,item) {
    if(online){
      if(!window.ProVisionRoom?.user)throw Error('Дождитесь подключения к проекту.');
      if(!window.ProVisionRoom.user.name?.trim())throw Error('Сначала укажите имя участника.');
      await window.ProVisionRoom.action(kind==='add'?{kind,item}:{kind,id:item.id});return;
    }
    if(kind==='add'){if(!records.some(i=>i.id===item.id))records.push({...item,author:item.author||{id:'local',name:window.ProVisionRoom.user?.name||'Локальный автор'},createdAt:item.createdAt||Date.now()});}
    else records=records.filter(x=>x.id!==item.id);
    localSave();refresh();
  }
  async function command(kind,item) {
    if(busy)return;busy=true;histButtons();
    try{await mutate(kind,item);undoStack.push({kind,item:copy(item)});redoStack=[];}
    catch(e){tell(e.message);}
    finally{busy=false;histButtons();}
  }
  function histButtons(){document.querySelector('#undo').disabled=busy||(!undoStack.length&&!points.length);document.querySelector('#redo').disabled=busy||!redoStack.length;}
  async function history(back) {
    if(busy)return;
    if(back&&points.length){points.pop();renderScene();context();return;}
    const from=back?undoStack:redoStack,to=back?redoStack:undoStack,entry=from.at(-1);if(!entry)return;
    busy=true;histButtons();
    try{await mutate(back?(entry.kind==='add'?'delete':'add'):entry.kind,entry.item);from.pop();to.push(entry);}
    catch(e){tell(e.message);}finally{busy=false;histButtons();}
  }
  function cancel(){active=null;down=null;draftStroke=null;points=[];commentPoint=null;renderScene();context();}
  function setTool(tool){if(tool===currentTool)return;currentTool=tool;cancel();}
  function finishArea(){
    if(currentTool!=='area')return;const res=math.polygon(points.map(p=>p.point));
    if(!res.valid){tell(res.reason);return;}
    const item={id:uid(),type:'area',points:copy(points),value:res.value,perimeter:res.perimeter,center:res.center,normal:res.normal,color:'#267c76'};
    points=[];renderScene();context();void command('add',item);
  }
  function pointClick(pos,hit){
    if(!hit){tell('Выберите точку на поверхности модели.');return;}
    const p=packet(hit);
    if(currentTool==='erase'){
      let best=null,dist=Infinity;
      for(const item of records.filter(v=>v.type==='stroke'&&own(v)))for(const path of item.paths)for(let i=0;i<path.length;i++){
        const d=segmentDist(p.point,path[Math.max(0,i-1)].point,path[i].point);if(d<dist&&d<=item.width+view().worldSizeForPixels(p.point,8)){best=item;dist=d;}
      }
      if(best)void command('delete',best);else tell('Здесь нет вашего штриха.');return;
    }
    if(currentTool==='comment'){commentPoint=p;context();scheduleOverlay();bar.querySelector('textarea')?.focus();return;}
    if(currentTool==='area'&&points.length>=3){
      const first=projected(points[0].point);if(first&&Math.hypot(first.x-pos.x,first.y-pos.y)<10){finishArea();return;}
    }
    if(points.length&&math.distance(points.at(-1).point,p.point)<.005)return;
    points.push(p);
    if(currentTool==='measure'&&points.length===2){
      const ps=points;points=[];
      const item={id:uid(),type:'distance',points:ps,value:math.distance(ps[0].point,ps[1].point),color:'#a65235'};
      void command('add',item);
    }
    renderScene();context();
  }
  const xy=e=>{const r=canvas.getBoundingClientRect();return{x:e.clientX-r.left,y:e.clientY-r.top};};
  function hit(x){return view()?.hitTest(x.x,x.y);}
  const editTools=new Set(['draw','erase','measure','area','comment']);
  canvas.addEventListener('pointerdown',e=>{
    if(!editTools.has(currentTool)||e.button!==0||!e.isPrimary||e.shiftKey||busy)return;
    if(online&&!window.ProVisionRoom?.named()){window.ProVisionRoom?.askName();return;}
    const pos=xy(e);down={pos,id:e.pointerId};
    if(currentTool==='draw'){
      const h=hit(pos);if(!h){down=null;return;}
      draftStroke={id:uid(),type:'stroke',color,width,paths:[]};
      active={stroke:draftStroke,last:null,cut:false};addPathPoint(h,pos);renderScene();
    }
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove',e=>{
    if(!down||e.pointerId!==down.id||!active)return;
    const pos=xy(e);addPathPoint(hit(pos),pos);renderScene();
  });
  canvas.addEventListener('pointerup',e=>{
    if(!down||e.pointerId!==down.id)return;
    const pos=xy(e),start=down.pos;down=null;
    if(active){addPathPoint(hit(pos),pos);const s=active.stroke;active=null;draftStroke=null;if(s.paths.length)void command('add',s);renderScene();}
    else if(Math.hypot(pos.x-start.x,pos.y-start.y)<8)pointClick(pos,hit(pos));
  });
  canvas.addEventListener('pointercancel',()=>{active=null;draftStroke=null;down=null;renderScene();});
  canvas.addEventListener('dblclick',e=>{if(currentTool==='area'&&points.length>=3){e.preventDefault();finishArea();}});
  function context(){
    if(currentTool==='comment'&&document.activeElement?.id==='comment-text'&&commentPoint){histButtons();return;}
    bar.replaceChildren();bar.hidden=!editTools.has(currentTool);histButtons();if(bar.hidden)return;
    const text=(s)=>{const span=document.createElement('span');span.className='context-message';span.textContent=s;bar.append(span);};
    const btn=(label,fn,id)=>{const b=document.createElement('button');b.className='action';b.id=id||'';b.textContent=label;b.onclick=fn;bar.append(b);return b;};
    if(currentTool==='draw'){
      const field=document.createElement('div');field.className='color-row';field.setAttribute('aria-label','Цвет штриха');
      palette.forEach((c,i)=>{const b=document.createElement('button');b.className='swatch';b.dataset.ink=c;b.style.setProperty('--color',c);b.title=['Терракотовый','Графитовый','Синий','Зелёный','Охра'][i];b.setAttribute('aria-label',b.title);b.setAttribute('aria-pressed',c===color);b.onclick=()=>{color=c;context();};field.append(b);});bar.append(field);
      const l=document.createElement('label');l.className='thin-label';l.textContent='Линия';
      const s=document.createElement('select');s.id='stroke-width';s.setAttribute('aria-label','Толщина линии в метрах');
      [.05,.15,.4,.8,1.6,3].forEach(v=>s.append(new Option(fmt(v)+' м',v,false,v===width)));s.onchange=()=>{width=Number(s.value);};l.append(s);bar.append(l);
    }else if(currentTool==='erase')text('Нажмите на свой штрих, чтобы удалить его.');
    else if(currentTool==='measure')text(points.length?'Укажите вторую точку':'Укажите первую точку рулетки');
    else if(currentTool==='area'){text(points.length?'Вершин: '+points.length:'Начните контур на поверхности');
      const b=btn('Замкнуть',finishArea,'finish-area');b.disabled=points.length<3;
      if(points.length)btn('Сбросить',cancel).className='quiet';
    }else if(currentTool==='comment'){
      if(!commentPoint)text('Укажите место для комментария.');
      else{const input=document.createElement('textarea');input.id='comment-text';input.rows=2;input.maxLength=2000;input.placeholder='Комментарий к этой точке';bar.append(input);
        const save=()=>{const message=input.value.trim();if(!message)return;const item={id:uid(),type:'comment',point:commentPoint,text:message};commentPoint=null;void command('add',item);context();};
        btn('Добавить',save,'post-comment');input.onkeydown=e=>{if(e.key==='Enter'&&(e.ctrlKey||e.metaKey))save();};}
    }
  }
  function remove(id){const item=records.find(i=>i.id===id);if(item&&own(item))void command('delete',item);}
  if(!online)try{records=JSON.parse(readLocal(storageKey,'provision.markup.v1.'+id)||'[]');if(!Array.isArray(records))records=[];}catch{records=[];}
  window.RamenkiMarkup={setTool,cancel,finishArea,remove,undo:()=>history(true),redo:()=>history(false),replaceRemote,
    getItems:()=>records.slice(),getStrokes:()=>records.filter(x=>x.type==='stroke'),getMeasurements:()=>records.filter(x=>x.type==='distance'||x.type==='area'),getState:()=>({tool:currentTool,pointCount:points.length,version:changeVersion}),own};
  addEventListener('ramenki:ready',()=>{renderScene();context();});
  addEventListener('ramenki:change',scheduleOverlay);
  document.querySelector('#undo').onclick=()=>history(true);document.querySelector('#redo').onclick=()=>history(false);
})();
