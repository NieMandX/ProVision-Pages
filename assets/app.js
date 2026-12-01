(() => {
  'use strict';
  const view=window.RamenkiViewer, marks=window.RamenkiMarkup;
  const el=id=>document.getElementById(id), all=s=>Array.from(document.querySelectorAll(s));
  const seed=window.provisionProjectId==='ramenki', stage=document.querySelector('.stage');
  if(seed){
    const meta=window.RAMENKI_MODEL?.metadata;
    for(const [group,top] of [['tall',meta?.tallTopM],['short',meta?.shortTopM]]){
      if(!Number.isFinite(top))continue;
      const value=top.toLocaleString('ru-RU',{maximumFractionDigits:2});
      for(const label of all('[data-anchor="'+group+'"],[data-group="'+group+'"] .part-meta'))label.textContent=(top>0?'+':'')+value+' м';
    }
  }
  let timer=0;
  function notice(text){const box=el('notice');box.textContent=text;box.hidden=false;clearTimeout(timer);timer=setTimeout(()=>{box.hidden=true;},4500);}
  window.provisionNotice=notice;addEventListener('provision:notice',e=>notice(e.detail));
  function notifyInspector(){
    const tab=document.querySelector('.tabs [aria-selected="true"]');
    window.dispatchEvent(new CustomEvent('provision:inspector',{detail:{
      tab:tab?.id,open:el('inspector').classList.contains('open')
    }}));
  }
  function tab(id){
    for(const b of all('.tabs [role=tab]')){
      const active=b.id===id; b.setAttribute('aria-selected',String(active));b.tabIndex=active?0:-1;
      el(b.getAttribute('aria-controls')).hidden=!active;
    }
    notifyInspector();
  }
  for(const b of all('.tabs [role=tab]')){
    b.onclick=()=>tab(b.id);
    b.onkeydown=e=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;
      e.preventDefault();const tabs=all('.tabs [role=tab]');let i=tabs.indexOf(b);
      i=e.key==='Home'?0:e.key==='End'?tabs.length-1:(i+(e.key==='ArrowLeft'?-1:1)+tabs.length)%tabs.length;
      tab(tabs[i].id);tabs[i].focus();
    };
  }
  const editingTools=new Set(['draw','erase','measure','area','comment']);
  function tool(name){
    if(editingTools.has(name) && !window.ProVisionRoom.canEdit()){window.ProVisionRoom.askName();return;}
    view.setTool(name);marks.setTool(name);stage.dataset.tool=name;
    for(const b of all('[data-tool].icon-btn'))b.setAttribute('aria-pressed',String(b.dataset.tool===name));
    const drawing=name==='draw',primary=el('nav-primary');
    if(primary){
      primary.textContent=drawing?'Провести отрезок':'Вращение';
      el('nav-shift').textContent=drawing?'По осям поверхности':'Перемещение';
      el('nav-wheel').textContent=drawing?'Толщина отрезка':'Масштаб';
    }
  }
  addEventListener('provision:tool', e=>tool(e.detail));
  function updateAccess(){
    const room=window.ProVisionRoom;
    for(const button of all('button[data-tool]')){
      if(editingTools.has(button.dataset.tool))button.disabled=!room.canEdit();
    }
    if(!room.canEdit() && editingTools.has(stage.dataset.tool))tool('orbit');
  }
  addEventListener('provision:access',updateAccess);
  updateAccess();
  all('button[data-tool]').forEach(b=>b.onclick=()=>tool(b.dataset.tool));
  all('[data-mode]').forEach(b=>b.onclick=()=>view.setMode(b.dataset.mode));
  all('[data-group]').forEach(b=>b.onclick=()=>view.focus(b.dataset.group));
  el('show-whole').onclick=()=>view.focus(null);el('fit').onclick=()=>view.setPreset('fit');
  el('zoom-in').onclick=()=>view.zoomBy(1.25);el('zoom-out').onclick=()=>view.zoomBy(.8);
  el('grid-toggle').onchange=e=>view.setGrid(e.target.checked);
  const rendererSelect=el('renderer-select'), qualitySelect=el('quality-select');
  const rendererNames={webgpu:'WebGPU',webgl2:'WebGL 2',webgl1:'WebGL 1'};
  const qualityNames={low:'экономичное',medium:'среднее',high:'высокое'};
  rendererSelect.onchange=()=>view.setBackend(rendererSelect.value);
  qualitySelect.onchange=()=>view.setQuality(qualitySelect.value);
  el('shadow-quality').onchange=e=>view.setShadowQuality(e.target.value);
  const skyEnabled=el('sky-enabled'), skyFields=el('sky-parameters');
  const skyControls=[
    ['sky-brightness','skyBrightness','%',100,true], ['sun-brightness','sunBrightness','%',100,true],
    ['sun-elevation','elevation','°'], ['sun-azimuth','azimuth','°'],
    ['sky-turbidity','turbidity',''], ['ground-albedo','albedo','']
  ].filter(([id])=>el(id));
  function skyReadout(id,unit) {
    const input=el(id), text=Number(input.value).toLocaleString('ru-RU')+unit;
    el('value-'+id).value=text;
    input.setAttribute('aria-valuetext',text);
  }
  function syncSky(settings,hdr={}) {
    if(!settings)return;
    skyEnabled.checked=settings.enabled;
    skyFields.disabled=!settings.enabled&&!hdr.enabled;
    const hint=el('sky-hdri-hint');
    hint.hidden=!hdr.enabled;
    if(hdr.enabled)hint.textContent=hdr.hasSun?'Направление солнца задаёт поворот HDRI.':'В этой HDRI нет отдельного солнца. Освещение меняется регулятором «Яркость неба».';
    for(const [id,key,unit,scale=1] of skyControls){
      const input=el(id);
      input.disabled=!!hdr.enabled && key!=='skyBrightness' && !(key==='sunBrightness'&&hdr.hasSun);
      if(document.activeElement!==input)input.value=Number.isFinite(settings[key])?settings[key]*scale:input.defaultValue;
      skyReadout(id,unit);
    }
  }
  if(skyEnabled&&typeof view.setSky==='function'){
    skyEnabled.onchange=()=>view.setSky({enabled:skyEnabled.checked});
    for(const [id,key,unit,scale=1,live=false] of skyControls){
      const input=el(id);
      const apply=()=>view.setSky({[key]:Number(input.value)/scale});
      input.oninput=()=>{skyReadout(id,unit);if(live)apply();};
      input.onchange=apply;
    }
  }
  function graphics(s){
    rendererSelect.disabled=typeof view.setBackend!=='function';qualitySelect.disabled=typeof view.setQuality!=='function';
    rendererSelect.value=s.backendPreference||'auto';qualitySelect.value=s.quality||'auto';
    el('shadow-quality').value=s.shadowQuality||'auto';
    const active=rendererNames[s.backend], level=qualityNames[s.qualityEffective];
    const line=[active,level&&('Качество — '+level)].filter(Boolean).join(' · ');
    const status=el('render-status'),reason=el('render-reason');
    if(status.textContent!==line)status.textContent=line;
    const message=s.backendReason||'';if(reason.textContent!==message)reason.textContent=message;reason.hidden=!message;
  }
  el('labels-toggle').onchange=()=>update(view.getState());
  const presetMenu=el('preset-menu'),presetButton=el('preset-button');
  const hasGlazingView=window.ProVisionReflections?.sourceHash && window.ProVisionReflections.sourceHash===window.RAMENKI_MODEL?.metadata?.sourceSHA256;
  const builtInViews=[];
  if(hasGlazingView)builtInViews.push(['glazing','Остекление башен']);
  if(seed&&window.ProVisionRoad5Interiors)builtInViews.push(['road5','Шоссе после дождя']);
  for(const [id,title] of builtInViews){
    const option=presetMenu.querySelector('[data-preset="front"]').cloneNode(true);
    option.dataset.preset=id;
    option.firstChild.textContent=title;
    option.setAttribute('aria-checked','false');
    presetMenu.append(option);
  }
  const presetNames=Object.fromEntries(all('[data-preset]').map(b=>[b.dataset.preset,b.textContent.trim()]));
  function menu(open){presetMenu.hidden=!open;presetButton.setAttribute('aria-expanded',String(open));}
  presetButton.onclick=()=>menu(presetMenu.hidden);
  all('[data-preset]').forEach(b=>b.onclick=()=>{
    const preset=b.dataset.preset;
    if(view.getState().cameraControl){
      view.setPreset(preset);
      if(seed&&location.protocol!=='file:'){
        const url=new URL(location.href);url.searchParams.set('view',preset);history.replaceState(null,'',url);
      }
    }
    menu(false);
  });
  document.addEventListener('pointerdown',e=>{if(!e.target.closest('.view-switch'))menu(false);});
  function panel(open){
    el('inspector').classList.toggle('open',open);
    el('inspector-toggle').setAttribute('aria-expanded',String(open));
    notifyInspector();
  }
  el('inspector-toggle').onclick=()=>panel(!el('inspector').classList.contains('open'));
  el('close-inspector').onclick=()=>panel(false);
  el('fullscreen').onclick=async()=>{try{if(document.fullscreenElement)await document.exitFullscreen();else await document.documentElement.requestFullscreen();}catch{notice('Браузер не разрешил полноэкранный режим.');}};
  document.addEventListener('fullscreenchange',()=>{const b=el('fullscreen'),on=!!document.fullscreenElement;b.title=on?'Выйти из полного экрана':'На весь экран';b.setAttribute('aria-label',b.title);b.querySelector('use').setAttribute('href',on?'#i-exitfull':'#i-fullscreen');});
  const modeButtons=all('[data-mode]'),groupButtons=all('[data-group]'),presetButtons=all('[data-preset]'),anchorLabels=all('[data-anchor]');
  let seenRoad5=false,previousLabels=true,lastDisplay={};
  function update(s){
    if(!!s.road5!==seenRoad5){
      const toggle=el('labels-toggle');
      if(s.road5){previousLabels=toggle.checked;toggle.checked=false;}else toggle.checked=previousLabels;
      seenRoad5=!!s.road5;
    }
    if(skyEnabled&&(s.sky?.enabled!==lastDisplay.sky?.enabled||s.hdri?.enabled!==lastDisplay.hdri?.enabled||
       s.hdri?.hasSun!==lastDisplay.hdri?.hasSun||skyControls.some(([,key])=>s.sky?.[key]!==lastDisplay.sky?.[key])))
      syncSky(s.sky,s.hdri);
    if(s.backend!==lastDisplay.backend||s.backendPreference!==lastDisplay.backendPreference||s.backendReason!==lastDisplay.backendReason||
       s.quality!==lastDisplay.quality||s.qualityEffective!==lastDisplay.qualityEffective||s.shadowQuality!==lastDisplay.shadowQuality)graphics(s);
    if(s.ready!==lastDisplay.ready)el('stage-state').hidden=!!s.ready;
    if(s.error&&s.error!==lastDisplay.error)el('stage-state').textContent=s.error;
    if(Math.round(s.zoom*100)!==Math.round(lastDisplay.zoom*100))el('zoom-value').textContent=Math.round(s.zoom*100)+'%';
    if(s.azimuth!==lastDisplay.azimuth)el('compass-axes').setAttribute('transform','rotate('+(-s.azimuth)+' 31 31)');
    if(s.mode!==lastDisplay.mode)for(const b of modeButtons)b.setAttribute('aria-pressed',String(s.mode===b.dataset.mode));
    if(s.selected!==lastDisplay.selected){
      for(const b of groupButtons)b.setAttribute('aria-pressed',String(s.selected===b.dataset.group));
      el('show-whole').hidden=!s.selected;
    }
    if(s.preset!==lastDisplay.preset){
      el('preset-label').textContent=presetNames[s.preset]||({focus:'Фрагмент',fit:'Вся модель',custom:'Свободный вид'}[s.preset]||'Обзор');
      for(const b of presetButtons)b.setAttribute('aria-checked',String(s.preset===b.dataset.preset));
    }
    if(s.grid!==lastDisplay.grid)el('grid-toggle').checked=!!s.grid;
    for(const lab of anchorLabels){
      const pos=s.anchors[lab.dataset.anchor];
      const visible=!!(seed&&pos?.visible&&el('labels-toggle').checked);
      lab.style.display=visible?'block':'none';
      if(visible){lab.style.left=pos.x+'px';lab.style.top=pos.y+'px';}
    }
    lastDisplay=s;
  }
  if(!seed){
    el('model-canvas').setAttribute('aria-label','Трёхмерная модель проекта');
    document.querySelector('.parts').parentElement.hidden=true;
    el('labels-toggle').closest('label').hidden=true;
  }
  function renderItems(){
    const records=marks.getItems(),list=el('mark-list');list.replaceChildren();
    el('empty-mark').hidden=!!records.length;el('mark-count').textContent=records.length;el('mark-count').hidden=!records.length;
    const fmt=n=>Number(n).toLocaleString('ru-RU',{maximumFractionDigits:2});
    for(const item of records.slice().reverse()){
      const row=document.createElement('li');row.className='mark-item';row.dataset.item=item.id;row.tabIndex=-1;
      const dot=document.createElement('span');dot.className='ink-dot';dot.style.backgroundColor=item.color||'#626c78';
      const text=document.createElement('span');const title=document.createElement('span');
      title.textContent=item.type==='comment'?item.text:item.type==='distance'?'Расстояние · '+fmt(item.value)+' м':item.type==='area'?'Площадь · '+fmt(item.value)+' м²':item.shape==='segment'?'Отрезок на модели':'Штрих на модели';
      const who=document.createElement('small');who.textContent=item.author?.name||'Локальный автор';text.append(title,who);row.append(dot,text);
      if(marks.own(item)){const b=document.createElement('button');b.title='Удалить пометку';b.setAttribute('aria-label',b.title);
        b.innerHTML='<svg class="ico" aria-hidden="true"><use href="#i-trash"/></svg>';b.onclick=()=>marks.remove(item.id);row.append(b);}
      list.append(row);
    }
  }
  addEventListener('provision:items',renderItems);
  addEventListener('provision:showmark',e=>{panel(true);tab('markup-tab');const row=all('#mark-list li').find(r=>r.dataset.item===e.detail);row?.focus();row?.scrollIntoView({block:'nearest'});});
  addEventListener('ramenki:change',e=>update(e.detail));addEventListener('ramenki:ready',e=>update(e.detail));
  addEventListener('ramenki:error',e=>{el('stage-state').hidden=false;el('stage-state').textContent=e.detail.message;});
  document.addEventListener('keydown',e=>{
    if(document.querySelector('dialog[open]')||e.target.closest('input,textarea,select,[contenteditable=true]'))return;
    if(e.key==='Escape'){marks.cancel();menu(false);return;}
    if(e.ctrlKey||e.metaKey){if(e.code==='KeyZ'){e.preventDefault();e.shiftKey?marks.redo():marks.undo();}return;}
    if(e.altKey)return;
    const name=({KeyV:'orbit',KeyH:'pan',KeyP:'draw',KeyE:'erase',KeyC:'comment',KeyM:'measure',KeyA:'area'})[e.code];
    if(name){e.preventDefault();tool(name);}
    else if(e.code==='KeyF')view.setPreset('fit');else if(e.key==='Enter'&&marks.getState().tool==='area')marks.finishArea();
  });
  tab('view-tab');tool('orbit');update(view.getState());renderItems();
  if(!window.ProVisionRoom.online)marks.replaceRemote(marks.getItems());
})();
