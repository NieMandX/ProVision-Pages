(() => {
  'use strict';
  const presets = {
    glass: ['Фасадное стекло','#c1d5df',.08,0,.24,1.52],
    metal: ['Шлифованный алюминий','#c7cad0',.29,1,1,1.5],
    stone: ['Светлый известняк','#c7baa5',.68,0,1,1.53],
    water: ['Вода','#80b5bb',.07,0,.34,1.333],
    wood: ['Натуральное дерево','#ae8867',.51,0,1,1.47],
    paint: ['Окрашенная поверхность','#bcb7b1',.42,0,1,1.5]
  };
  const channels = {baseColor:'Базовый цвет',normal:'Нормали',roughness:'Шероховатость',metalness:'Металличность'};
  function node(tag,cls,text){
    const el=document.createElement(tag);if(cls)el.className=cls;if(text)el.textContent=text;return el;
  }
  function field(parent,label,input){
    const el=node('label','pv-ins-field');el.append(node('span','pv-ins-label',label),input);parent.append(el);return input;
  }
  function input(id,type,value){
    const el=node('input',type==='number'||type==='text'?'pv-ins-name':'');el.id='pbr-'+id;el.type=type;if(value!=null)el.value=value;return el;
  }
  function number(parent,id,label,min,max,step,value){
    const el=input(id,'number',value);el.min=min;el.max=max;el.step=step;return field(parent,label,el);
  }
  function button(parent,id,text){
    const el=node('button','pv-ins-button',text);el.type='button';el.id='pbr-'+id;parent.append(el);return el;
  }
  function fold(parent,title,open=false){
    const box=node('details','side-section render-settings pbr-fold');box.open=open;
    const body=node('div','pbr-fields');box.append(node('summary','',title),body);parent.append(box);return body;
  }
  function status(parent){
    const el=node('p','pv-ins-status');el.setAttribute('role','status');parent.append(el);return el;
  }
  function newId(){return 100000000+crypto.getRandomValues(new Uint32Array(1))[0];}
  function attach({ui,style,setPicking,refresh}){
    const store=window.ProVisionPBRStore, view=window.RamenkiViewer;
    const envPanel=document.getElementById('view-panel'),pbr=ui.pbrPanel;
    const library=fold(pbr,'Библиотека проекта',true);pbr.prepend(library.parentElement);
    const kind=field(library,'Основа материала',node('select','pv-ins-select'));kind.id='pbr-kind';
    for(const [key,preset] of Object.entries(presets))kind.add(new Option(preset[0],key));
    const title=field(library,'Название',input('name','text',''));title.placeholder=presets.glass[0];title.maxLength=160;
    const create=button(library,'create','Создать материал'), libStatus=status(library);
    const maps=fold(pbr,'Текстуры и оптика',true);style.after(maps.parentElement);
    const mapHint=node('p','pv-ins-empty','Чтобы подключить карты, создайте материал в библиотеке проекта.');
    const advanced=node('div','pbr-fields');maps.append(mapHint,advanced);
    const ior=number(advanced,'ior','Показатель преломления (IOR)',1,3,.001,1.52);
    const coatFields=node('div','pbr-fields'),glassFields=node('div','pbr-fields');
    advanced.append(coatFields,glassFields);
    function coatAmount(id,label){
      const el=input(id,'range');el.min='0';el.max='1';el.step='.01';
      const out=node('output','pv-ins-output');out.htmlFor=el.id;
      field(coatFields,label,el).parentElement.append(out);return {el,out};
    }
    const optics=[
      {key:'clearcoat',...coatAmount('clearcoat','Прозрачный лак'),fallback:0},
      {key:'clearcoatRoughness',...coatAmount('clearcoat-roughness','Шероховатость лака'),fallback:.1},
      {key:'thickness',el:number(glassFields,'thickness-mm','Толщина стекла, мм',0,2000,'any'),scale:1000,fallback:0},
      {key:'attenuationColor',el:field(glassFields,'Цвет пропускания',input('attenuation-color','color')),fallback:'#ffffff'},
      {key:'attenuationDistance',el:number(glassFields,'attenuation-distance','Дистанция поглощения, м',.001,10000,'any'),fallback:1}
    ];
    const repeat=number(advanced,'repeat','Повтор UV',.01,100,.01,1);
    const normalScale=number(advanced,'normal-strength','Сила карты нормалей',0,2,.01,1);
    const files={};
    for(const [key,label] of Object.entries(channels)){
      const row=node('div','pbr-map-row'),swatch=node('img','pbr-map-preview');swatch.alt='';swatch.hidden=true;
      const upload=input('map-'+key,'file');upload.accept='image/png,image/jpeg,image/webp';
      const remove=button(row,'clear-'+key,'Снять');remove.setAttribute('aria-label','Снять карту «'+label+'»');
      row.prepend(swatch);field(row,label,upload);row.append(remove);
      advanced.append(row);files[key]={upload,remove,swatch};
    }
    const mapStatus=status(maps);
    const environment=fold(envPanel,'HDRI и туман');
    const hdrFile=field(environment,'Панорама освещения · Radiance HDR',input('hdr','file'));hdrFile.accept='.hdr';
    const hdrInfo=node('span','pv-ins-empty');environment.append(hdrInfo);
    const exposure=number(environment,'ev','Экспозиция HDRI, EV',-8,8,.1,0);
    const rotation=number(environment,'rotation','Поворот HDRI, °',0,360,1,0);
    const clearHDR=button(environment,'hdr-clear','Снять HDRI');
    const atmosphere=window.ProVisionAtmosphere;
    const fogEnabled=field(environment,'Включить туман',input('fog-enabled','checkbox'));
    const fogPreset=field(environment,'Пресет тумана',node('select','pv-ins-select'));fogPreset.id='pbr-fog-preset';
    const customFog=new Option('Свои параметры','');customFog.disabled=true;fogPreset.add(customFog);
    for(const [key,preset] of Object.entries(atmosphere.presets))fogPreset.add(new Option(preset.label,key));
    const fogType=field(environment,'Тип тумана',node('select','pv-ins-select'));fogType.id='pbr-fog-type';
    for(const [key,label] of [['layered','Приземный'],['uniform','Равномерная дымка'],['patchy','Скопления'],['bands','Горизонтальные слои']]){
      fogType.add(new Option(label,key));
    }
    const fogColor=field(environment,'Цвет тумана',input('fog-color','color','#bfc9d3'));
    function fogSlider(key,label,min,max,scale,suffix){
      const el=input('fog-'+key,'range'),out=node('output','pv-ins-output');
      el.min=min;el.max=max;el.step='1';out.htmlFor=el.id;
      field(environment,label,el).parentElement.append(out);
      return {el,out,scale,suffix};
    }
    const fogSliders={
      density:fogSlider('density','Плотность тумана',0,100,100,' %'),
      height:fogSlider('height','Высота слоя',2,400,1,' м'),
      variation:fogSlider('variation','Неоднородность',0,100,100,' %'),
      anisotropy:fogSlider('anisotropy','Рассеяние вперёд',0,85,100,' %')
    };
    const noiseType=field(environment,'Тип неоднородности',node('select','pv-ins-select'));
    noiseType.id='pbr-fog-noise-type';
    for(const [key,label] of [['smooth','Плавный шум'],['billows','Клубы'],['cellular','Ячейки'],['streaks','Ветровые полосы']]){
      noiseType.add(new Option(label,key));
    }
    const noiseScale=number(environment,'fog-noise-scale','Масштаб неоднородности, м',5,2000,'any');
    const scaleSlider=input('fog-noise-scale-slider','range');
    scaleSlider.min='0';scaleSlider.max='300';scaleSlider.step='1';
    scaleSlider.setAttribute('aria-label','Масштаб неоднородности');
    // A logarithmic track gives street-sized banks as much precision as district-sized ones.
    const scaleLogSpan=Math.log(noiseScale.max/noiseScale.min);
    const sliderMetres=()=>Math.round(noiseScale.min*Math.exp(scaleLogSpan*scaleSlider.valueAsNumber/scaleSlider.max)*10)/10;
    fogSliders.anisotropy.el.parentElement.before(noiseType.parentElement,noiseScale.parentElement,scaleSlider);
    fogSliders.anisotropy.el.title='Усиливает свечение при взгляде в сторону источника света';
    const envStatus=status(environment);
    const lightPanel=document.getElementById('light-panel');
    const interiors=node('section','side-section pv-ins-section pbr-fields');
    const glow=input('interior-glow','range');glow.min='0';glow.max='400';glow.step='1';
    const glowValue=node('output','pv-ins-output');glowValue.htmlFor=glow.id;
    field(interiors,'Яркость интерьеров за стеклом',glow).parentElement.append(glowValue);
    const glowHint=node('p','pv-ins-empty','Интерьеры видны в ракурсе «Шоссе после дождя».');
    glowHint.id='pbr-interior-hint';glow.setAttribute('aria-describedby',glowHint.id);
    interiors.append(glowHint);const glowStatus=status(interiors);
    lightPanel.append(interiors);
    const lights=node('section','side-section pv-ins-section pbr-fields light-editor');
    lightPanel.append(lights);lights.append(node('h2','','Источники света'));
    const lightSelect=field(lights,'Источник',node('select','pv-ins-select'));lightSelect.id='pbr-light-select';
    const tools=node('div','light-tools');tools.setAttribute('role','group');tools.setAttribute('aria-label','Манипулятор источника');
    lights.append(tools);
    const move=button(tools,'light-move','Переместить'),rotate=button(tools,'light-rotate','Повернуть');
    move.title='Перетяните центр или одну из трёх осей источника';
    const stageEdit=button(lights,'light-stage','Редактировать на сцене');
    const stage=ui.canvas?.parentElement;
    const stageReturn=stage?button(stage,'light-return','К настройкам света'):null;
    if(stageReturn)stageReturn.hidden=true;
    const lightName=field(lights,'Название',input('light-name','text',''));lightName.maxLength=160;
    const lightType=field(lights,'Тип источника',node('select','pv-ins-select'));lightType.id='pbr-light-type';
    lightType.add(new Option('Точечный','point'));lightType.add(new Option('Прожектор','spot'));
    const lightColor=field(lights,'Цвет света',input('light-color','color','#ffd6ab'));
    const photometry=node('div','light-pair');lights.append(photometry);
    const power=number(photometry,'light-power','Мощность света',0,2000,1,200);
    const range=number(photometry,'light-range','Дальность, м',.1,2000,.1,25);
    const radius=number(lights,'light-radius','Радиус излучателя, м',.01,5,.01,.12);
    const coords=node('div','pbr-coordinates');lights.append(node('h3','','Положение, м'),coords);
    const axes=['X','Y','Z'].map(a=>number(coords,'light-'+a,a,-10000000,10000000,.01,0));
    const place=button(lights,'light-place','Указать положение на модели');
    const spotFields=node('div','pbr-fields');lights.append(spotFields);
    const angle=number(spotFields,'light-angle','Полуугол пучка, °',5,85,1,25);
    const angles=node('div','light-pair');spotFields.append(angles);
    const azimuth=number(angles,'light-azimuth','Азимут, °',-180,180,.1,0);
    const elevation=number(angles,'light-elevation','Наклон, °',-90,90,.1,-30);
    const aim=button(spotFields,'light-aim','Направить на точку модели');
    const volume=input('light-volume','range','0');volume.min='0';volume.max='100';volume.step='1';
    const volumeValue=node('output','pv-ins-output','0 %');
    field(lights,'Объёмный свет · рассеяние',volume).parentElement.append(volumeValue);
    const enableFog=button(lights,'light-fog','Включить лёгкий туман для луча');
    const actions=node('div','light-pair');lights.append(actions);
    const saveLight=button(actions,'light-save','Добавить источник');saveLight.classList.add('pv-ins-primary');
    const deleteLight=button(actions,'light-delete','Удалить источник'),lightStatus=status(lights);
    let doc={materials:{},assignments:{},lights:{},environment:null,fog:null}, activeMaterial,activeLight='',wantedMaterial;
    let revision=0,currentHDR=null,hasSnapshot=false,applying=Promise.resolve(),materialQueue=Promise.resolve(),materialEdit=0;
    let gizmo,transformMode='move',stageOnly=false,savingLight=false,lightEdits={},dragPatch=null;
    let fogDraft=null,fogQueue=Promise.resolve(),fogEdit=0,typingNoiseScale=false;
    let glowDraft=null,glowQueue=Promise.resolve(),glowEdit=0;
    const textures=new Map();
    const pendingEnvironments=new Map();
    const editable=()=>window.ProVisionRoom.canEdit()&&(!window.ProVisionRuntime.shared||window.ProVisionRoom.online);
    function message(area,error){area.textContent=error.message||String(error);}
    function syncAccess(){
      const locked=!editable(),hasMaterial=!!doc.materials[activeMaterial],hasHDR=!!doc.environment;
      if(locked)for(const optic of optics)if(optic.draft)restoreOptic(optic,optic.draft);
      if(locked&&typingNoiseScale){typingNoiseScale=false;syncFog();}
      glow.disabled=locked;
      if(locked && glowDraft!==null){glowEdit++;glowDraft=null;syncGlow();}
      if(locked && fogDraft){fogEdit++;fogDraft=null;syncFog();view.setProjectAtmosphere(renderedFog(),doc.lights);}
      if(locked && (Object.keys(lightEdits).length||dragPatch)){
        lightEdits={};dragPatch=null;fillLight();view.setProjectAtmosphere(renderedFog(),doc.lights);
      }
      for(const ctrl of [kind,title,create,hdrFile,fogEnabled,fogPreset,fogType,noiseType,noiseScale,scaleSlider,fogColor,...Object.values(fogSliders).map(s=>s.el)])ctrl.disabled=locked;
      fogSliders.height.el.disabled=locked||fogType.value==='uniform';
      for(const ctrl of [lightName,lightType,lightColor,power,range,radius,...axes,place,angle,azimuth,elevation,aim,volume,enableFog,saveLight])ctrl.disabled=locked||savingLight;
      for(const ctrl of [exposure,rotation,clearHDR])ctrl.disabled=locked||!hasHDR;
      for(const ctrl of advanced.querySelectorAll('input,button'))ctrl.disabled=locked||!hasMaterial;
      deleteLight.hidden=!activeLight;deleteLight.disabled=locked||savingLight||!activeLight;
      if(!activeLight&&Object.keys(doc.lights).length>=4)place.disabled=aim.disabled=saveLight.disabled=true;
      move.disabled=locked||savingLight||!activeLight;rotate.disabled=move.disabled||lightType.value!=='spot';
      rotate.title=lightType.value==='spot'?'Перетяните прицел, чтобы направить прожектор':'Поворот доступен для направленного прожектора';
      move.setAttribute('aria-pressed',String(!!activeLight&&transformMode==='move'));
      rotate.setAttribute('aria-pressed',String(!!activeLight&&transformMode==='rotate'&&lightType.value==='spot'));
      stageEdit.disabled=!Object.keys(doc.lights).length;syncGizmo();
    }
    function select(id){
      const next=String(id);
      if(next!==activeMaterial)for(const optic of optics){
        if(optic.draft&&!optic.draft.saving)restoreOptic(optic,optic.draft);
      }
      activeMaterial=next;const mat=doc.materials[id];
      advanced.hidden=!mat;mapHint.hidden=!!mat;
      if(mat){
        ior.value=mat.ior??1.5;repeat.value=mat.uvScale??1;normalScale.value=mat.normalScale??1;
        coatFields.hidden=['glass','water'].includes(mat.kind);glassFields.hidden=mat.kind!=='glass';
        for(const optic of optics)showOptic(optic,mat);
        for(const [key,{remove,swatch}] of Object.entries(files)){
          const asset=mat.maps[key],url=textures.get(asset)?.url;
          remove.hidden=!asset;swatch.hidden=!url;
          if(url)swatch.src=url;else swatch.removeAttribute('src');
        }
      }
      syncAccess();
    }
    function showOptic(optic,mat){
      const {el,out,key,fallback,scale=1,draft}=optic;
      const value=draft?.id===String(mat.id)?draft.value:mat[key]??fallback;
      if(el.type==='color')el.value=value;
      else if(el.valueAsNumber!==value*scale)el.value=value*scale;
      if(out){out.value=Math.round(value*100)+' %';el.setAttribute('aria-valuetext',out.value);}
    }
    function restoreOptic(optic,draft){
      if(optic.draft!==draft)return;
      optic.draft=null;
      const mat=doc.materials[draft.id];if(!mat)return;
      const saved=mat[optic.key]??optic.fallback;
      if(saved!==draft.value)view.setMaterial(mat.id,{[optic.key]:saved});
      if(activeMaterial===draft.id)showOptic(optic,mat);
    }
    function showTransform(value){
      if(value.position)axes.forEach((axis,i)=>axis.value=Number(value.position[i]).toFixed(2));
      if(value.direction){
        const d=value.direction,len=Math.hypot(...d)||1;
        azimuth.value=(Math.atan2(d[0],d[2])*180/Math.PI).toFixed(1);
        elevation.value=(Math.asin(Math.max(-1,Math.min(1,d[1]/len)))*180/Math.PI).toFixed(1);
      }
    }
    function fillLight(){
      const light=previewLights()[activeLight];
      lightName.value=light?.name||'Свет '+(Object.keys(doc.lights).length+1);lightColor.value=light?.color||'#ffd6ab';
      lightType.value=light?.type||'point';angle.value=light?.angle??25;
      if(lightType.value==='point')transformMode='move';
      showTransform({position:light?.position||[0,0,0],direction:light?.direction||[0,-.5,.8660254]});
      volume.value=Math.round((light?.volume||0)*100);updateVolumeControls();
      power.value=light?.intensity??200;range.value=light?.range??25;radius.value=light?.radius??.12;
      tools.hidden=!light;
      const placeAfter=light?coords:lightType.parentElement;
      if(placeAfter.nextElementSibling!==place)placeAfter.after(place);
      place.textContent=light?'Указать положение на модели':'Поставить на модели';
      saveLight.textContent=light?'Сохранить источник':'Добавить источник';syncAccess();
    }
    function fogSettings(){
      const current=fogDraft||doc.fog||{...atmosphere.presets.mist.fog,enabled:false};
      return {...atmosphere.defaults,...current,noiseScale:atmosphere.noiseScaleFor(current)};
    }
    function syncGlow(){
      const value=glowDraft??doc.interiorGlow??1;
      glow.value=Math.round(value*100);glowValue.value=glow.value+' %';
      glow.setAttribute('aria-valuetext',glowValue.value);
      view.setInteriorGlow(value);
    }
    function showGlowControls({hasInteriorCards,road5}){
      const hideControls=!hasInteriorCards,hideHint=!!road5;
      if(interiors.hidden!==hideControls)interiors.hidden=hideControls;
      if(glowHint.hidden!==hideHint){
        glowHint.hidden=hideHint;
        if(hideHint)glow.removeAttribute('aria-describedby');
        else glow.setAttribute('aria-describedby',glowHint.id);
      }
    }
    function renderedFog(){const f=fogDraft||doc.fog;return f?.enabled===false?null:f;}
    function syncFog(){
      const f=fogSettings();
      fogEnabled.checked=!!(fogDraft||doc.fog)&&f.enabled!==false&&f.density>0;
      fogColor.value=f.color;
      fogType.value=f.type;
      noiseType.value=f.noiseType;
      fogSliders.height.el.disabled=!editable()||f.type==='uniform';
      const displayedScale=Number(f.noiseScale.toFixed(6));
      if(!typingNoiseScale&&noiseScale.valueAsNumber!==displayedScale)noiseScale.value=displayedScale;
      scaleSlider.value=Math.round(scaleSlider.max*Math.log(f.noiseScale/noiseScale.min)/scaleLogSpan);
      scaleSlider.setAttribute('aria-valuetext',f.noiseScale.toLocaleString('ru-RU',{maximumFractionDigits:2})+' м');
      const preset=Object.entries(atmosphere.presets).find(([,p])=>Object.entries(p.fog).every(([k,v])=>
        typeof v==='number'?Math.abs(v-f[k])<.000001:v===(k==='color'?f.color.toLowerCase():f[k])));
      fogPreset.value=(fogDraft||doc.fog)&&preset?preset[0]:'';
      for(const [key,{el,out,scale,suffix}] of Object.entries(fogSliders)){
        el.value=Math.round(f[key]*scale);out.value=el.value+suffix;
      }
    }
    function syncEnvironment(){
      const e=doc.environment;hdrInfo.textContent=e?.name|| (e?'Панорама проекта':'Используется небо сцены');
      exposure.value=e?.exposure??0;rotation.value=e?.rotation??0;
      syncFog();
      updateVolumeControls();
      const entries=Object.values(doc.lights);
      const newLight=new Option(entries.length<4?'Новый источник':'Добавлены все 4 источника','');newLight.disabled=entries.length>=4;
      lightSelect.replaceChildren(newLight,...entries.map(l=>new Option(l.name,String(l.id))));
      if(!doc.lights[activeLight])activeLight='';
      lightSelect.value=activeLight;
    }
    async function texture(id){
      if(!textures.has(id)){
        const entry={};textures.set(id,entry);
        entry.promise=store.getAsset(id).then(blob=>{
          if(textures.get(id)!==entry)return null;
          return entry.url=URL.createObjectURL(blob);
        }).catch(e=>{if(textures.get(id)===entry)textures.delete(id);throw e;});
      }
      return textures.get(id).promise;
    }
    function apply(value,force=false){
      if(!force&&hasSnapshot&&JSON.stringify(doc)===JSON.stringify(value))return applying;
      const old=doc,previous=activeLight,first=!hasSnapshot;doc=value;hasSnapshot=true;
      if(first||old.interiorGlow!==value.interiorGlow)syncGlow();
      if((first&&!activeLight)||(activeLight&&!doc.lights[activeLight])){
        activeLight=Object.keys(doc.lights)[0]||'';lightEdits={};dragPatch=null;
      }
      syncEnvironment();
      if(previous!==activeLight||JSON.stringify(old.lights[activeLight])!==JSON.stringify(doc.lights[activeLight])||!lightName.value)fillLight();
      view.setProjectAtmosphere(renderedFog(),previewLights());syncAccess();
      // Editing a lamp must leave in-flight texture loads and the current HDRI in place.
      if(!first&&!force&&['materials','assignments','environment'].every(key=>
        JSON.stringify(old[key])===JSON.stringify(value[key])))return applying;
      const stamp=++revision;
      const matTask=async()=>{
        const live=new Set(Object.values(value.materials).flatMap(m=>Object.values(m.maps||{})));
        for(const [id,entry] of textures)if(!live.has(id)){if(entry.url)URL.revokeObjectURL(entry.url);textures.delete(id);}
        const defs={};
        for(const mat of Object.values(value.materials)){
          const resolved={};
          await Promise.all(Object.entries(mat.maps).map(async([key,id])=>{
            try{resolved[key]=await texture(id);}catch(e){if(stamp===revision)message(mapStatus,e);}
          }));
          if(stamp!==revision)return;
          defs[mat.id]={...mat,resolved};
          for(const {key,draft} of optics)if(draft?.id===String(mat.id))defs[mat.id][key]=draft.value;
        }
        if(stamp!==revision)return;
        view.setProjectLibrary(defs,value.assignments);refresh(wantedMaterial);wantedMaterial=null;
      };
      const envTask=async()=>{
        const env=value.environment;
        if(!env){if(currentHDR!==null)view.setHDRI(null);currentHDR=null;return;}
        if(currentHDR!==env.asset){
          const prepared=pendingEnvironments.get(env.asset);
          if(prepared)view.applyHDRI(prepared,env);
          else{
            const bytes=await(await store.getAsset(env.asset)).arrayBuffer();if(stamp!==revision)return;
            view.setHDRI(bytes,env);
          }
          currentHDR=env.asset;
        }else view.setHDRISettings(env);
      };
      applying=Promise.all([matTask().catch(e=>message(mapStatus,e)),envTask().catch(e=>message(envStatus,e))]);
      return applying;
    }
    async function save(op,area,text){
      try{
        const value=await store.write(op);await apply(value);
        if(text)area.textContent=text;return true;
      }catch(e){wantedMaterial=null;await apply(doc,true);message(area,e);return false;}
    }
    function patchMaterial(id,patch){
      if(!editable()||!doc.materials[id])return Promise.resolve(false);
      const edit=++materialEdit;mapStatus.textContent='Сохранение материала…';
      // Keep successive releases from this editor ordered even on a slow connection.
      async function persist(){
        if(!editable()||!doc.materials[id]){if(edit===materialEdit)mapStatus.textContent='';return false;}
        const ok=await save({kind:'material-patch',id:Number(id),patch},mapStatus);
        if(ok&&edit===materialEdit)mapStatus.textContent='Материал сохранён.';
        return ok;
      }
      materialQueue=materialQueue.then(persist,persist);
      return materialQueue;
    }
    kind.onchange=()=>title.placeholder=presets[kind.value][0];
    create.onclick=async()=>{
      const [name,color,roughness,metalness,opacity,ior]=presets[kind.value],id=newId();
      wantedMaterial=id;
      const glass=kind.value==='glass'?{thickness:.006,attenuationColor:'#b3ddca',attenuationDistance:1}:{};
      if(await save({kind:'material',material:{id,name:title.value.trim()||name,kind:kind.value,color,roughness,metalness,opacity,ior,normalScale:1,uvScale:1,maps:{},...glass}},libStatus,'Материал создан. Выберите поверхность для назначения.'))title.value='';
    };
    for(const optic of optics){
      const {el,key,scale=1}=optic;
      function preview(){
        const mat=doc.materials[activeMaterial];
        if(!editable()||!mat||el.closest('[hidden]')||el.value===''||!el.validity.valid)return null;
        const value=el.type==='color'?el.value:el.valueAsNumber/scale;
        const draft={id:activeMaterial,value};optic.draft=draft;
        view.setMaterial(mat.id,{[key]:value});showOptic(optic,mat);return draft;
      }
      el.oninput=preview;
      el.onchange=async()=>{
        const draft=preview();
        if(!draft){if(optic.draft)restoreOptic(optic,optic.draft);return;}
        draft.saving=true;
        try{await patchMaterial(draft.id,{[key]:draft.value});}
        finally{restoreOptic(optic,draft);}
      };
      el.onblur=()=>{
        if(optic.draft&&!optic.draft.saving)restoreOptic(optic,optic.draft);
        else if(!el.validity.valid||el.value===''){const mat=doc.materials[activeMaterial];if(mat)showOptic(optic,mat);}
      };
    }
    for(const [control,key] of [[ior,'ior'],[repeat,'uvScale'],[normalScale,'normalScale']])
      control.onchange=()=>{if(control.reportValidity()&&Number.isFinite(control.valueAsNumber))patchMaterial(activeMaterial,{[key]:control.valueAsNumber});};
    for(const [key,{upload,remove}] of Object.entries(files)){
      remove.onclick=()=>{const maps={...doc.materials[activeMaterial].maps};delete maps[key];patchMaterial(activeMaterial,{maps});};
      upload.onchange=async()=>{
        const file=upload.files[0],id=activeMaterial;upload.value='';if(!file)return;
        try{
          if(file.size>48*1024*1024)throw Error('Размер карты должен быть до 48 МиБ.');
          const preview=new Image(),url=URL.createObjectURL(file);
          try{preview.src=url;await preview.decode();}finally{URL.revokeObjectURL(url);}
          const asset=await store.putAsset(file);
          if(doc.materials[id])await patchMaterial(id,{maps:{...doc.materials[id].maps,[key]:asset}});
        }catch(e){message(mapStatus,e);}
      };
    }
    hdrFile.onchange=async()=>{
      const file=hdrFile.files[0];hdrFile.value='';if(!file)return;
      let asset;
      try{
        if(file.size>48*1024*1024)throw Error('Размер панорамы должен быть до 48 МиБ.');
        const prepared=view.prepareHDRI(await file.arrayBuffer());
        asset=await store.putAsset(file);pendingEnvironments.set(asset,prepared);
        await save({kind:'environment',environment:{asset,name:file.name.slice(0,160),exposure:0,rotation:0}},envStatus,'Панорама подключена.');
      }catch(e){message(envStatus,e);}finally{pendingEnvironments.delete(asset);}
    };
    clearHDR.onclick=()=>save({kind:'environment',environment:null},envStatus,'Восстановлено небо сцены.');
    for(const control of [exposure,rotation])control.onchange=()=>{
      if(doc.environment&&control.value!==''&&control.reportValidity())
        save({kind:'environment',environment:{...doc.environment,rotation:+rotation.value,exposure:+exposure.value}},envStatus,'Окружение сохранено.');
    };
    function previewFog(value){
      if(!editable())return;
      fogDraft=value;syncFog();updateVolumeControls();
      view.setProjectAtmosphere(renderedFog(),previewLights(),true);
    }
    glow.oninput=()=>{
      if(!editable())return;
      glowEdit++;glowDraft=glow.valueAsNumber/100;glowStatus.textContent='';syncGlow();
    };
    glow.onchange=()=>{
      if(!editable())return;
      const edit=++glowEdit,value=glow.valueAsNumber/100;glowDraft=value;syncGlow();
      glowQueue=glowQueue.then(async()=>{
        if(edit!==glowEdit||!editable())return;
        try{await save({kind:'interior-glow',value},glowStatus);}
        finally{if(edit===glowEdit){glowDraft=null;syncGlow();}}
      }).catch(e=>message(glowStatus,e));
    };
    function commitFog(value,area=envStatus){
      if(!editable())return;
      const edit=++fogEdit;previewFog(value);
      // Keep successive slider releases ordered on a slow project connection.
      fogQueue=fogQueue.then(async()=>{
        if(edit!==fogEdit||!editable())return;
        await save({kind:'fog',fog:value},area,value.enabled===false?'Туман выключен.':'Туман сохранён.');
        if(edit===fogEdit && fogDraft===value){
          fogDraft=null;syncFog();updateVolumeControls();
          view.setProjectAtmosphere(renderedFog(),previewLights());
        }
      }).catch(e=>message(area,e));
    }
    function fogChange(key,value){return {...fogSettings(),enabled:true,[key]:value};}
    fogEnabled.onchange=()=>{
      const f=fogSettings(),enabled=fogEnabled.checked;
      commitFog({...f,enabled,density:enabled&&!f.density?atmosphere.presets.mist.fog.density:f.density});
    };
    fogPreset.onchange=()=>{const p=atmosphere.presets[fogPreset.value];if(p)commitFog({...p.fog,enabled:true});};
    fogType.onchange=()=>commitFog({...fogSettings(),type:fogType.value});
    noiseType.onchange=()=>commitFog({...fogSettings(),noiseType:noiseType.value});
    scaleSlider.oninput=()=>previewFog({...fogSettings(),noiseScale:sliderMetres()});
    scaleSlider.onchange=()=>commitFog({...fogSettings(),noiseScale:sliderMetres()});
    // A project snapshot can arrive between typing a number and leaving the field.
    noiseScale.oninput=()=>{typingNoiseScale=editable();};
    noiseScale.onchange=()=>{
      typingNoiseScale=false;
      if(!Number.isFinite(noiseScale.valueAsNumber)||!noiseScale.reportValidity()){syncFog();return;}
      commitFog({...fogSettings(),noiseScale:noiseScale.valueAsNumber});
    };
    noiseScale.onblur=()=>{typingNoiseScale=false;syncFog();};
    fogColor.oninput=()=>previewFog(fogChange('color',fogColor.value));
    fogColor.onchange=()=>commitFog(fogChange('color',fogColor.value));
    for(const [key,{el,scale}] of Object.entries(fogSliders)){
      el.oninput=()=>previewFog(fogChange(key,el.valueAsNumber/scale));
      el.onchange=()=>commitFog(fogChange(key,el.valueAsNumber/scale));
    }
    function selectLight(id){
      const key=id==null?'':String(id);
      if(key&&!doc.lights[key])return;
      if(key!==activeLight){
        activeLight=key;lightEdits={};dragPatch=null;
        lightSelect.value=key;fillLight();lightStatus.textContent='';
        view.setProjectAtmosphere(renderedFog(),doc.lights);
      }
    }
    lightSelect.onchange=()=>selectLight(lightSelect.value);
    function updateVolumeControls(){
      spotFields.hidden=lightType.value!=='spot';volumeValue.value=volume.value+' %';
      enableFog.hidden=(renderedFog()?.density||0)>0||Number(volume.value)===0;
    }
    lightType.onchange=updateVolumeControls;volume.oninput=updateVolumeControls;
    enableFog.onclick=()=>{
      const f=fogSettings();commitFog({...f,enabled:true,density:f.density||atmosphere.presets.mist.fog.density},lightStatus);
    };
    aim.onclick=()=>{
      if(!editable())return;
      lightStatus.textContent='Укажите точку, к которой будет направлен пучок.';
      setPicking('light-aim');
    };
    function readLight(id){
      const yaw=+azimuth.value*Math.PI/180,pitch=+elevation.value*Math.PI/180;
      return {id,name:lightName.value.trim()||'Источник',position:axes.map(x=>+x.value),color:lightColor.value,
        intensity:+power.value,range:+range.value,radius:+radius.value,type:lightType.value,angle:+angle.value,volume:+volume.value/100,
        direction:[Math.sin(yaw)*Math.cos(pitch),Math.sin(pitch),Math.cos(yaw)*Math.cos(pitch)]};
    }
    const groups={name:[lightName],type:[lightType],color:[lightColor],intensity:[power],range:[range],
      radius:[radius],position:axes,angle:[angle],direction:[azimuth,elevation],volume:[volume]};
    function previewLights(){
      if(!doc.lights[activeLight]||!editable()||(!dragPatch&&!Object.keys(lightEdits).length))return doc.lights;
      return {...doc.lights,[activeLight]:{...doc.lights[activeLight],...lightEdits,...dragPatch}};
    }
    for(const [key,controls] of Object.entries(groups))for(const ctrl of controls)ctrl.addEventListener('input',()=>{
      if(key==='type'){updateVolumeControls();if(lightType.value==='point')transformMode='move';}
      if(!activeLight||!editable()||savingLight)return;
      if(controls.some(el=>el.value===''||!el.validity.valid))return;
      const value=readLight(Number(activeLight))[key];
      if(JSON.stringify(doc.lights[activeLight][key])===JSON.stringify(value))delete lightEdits[key];
      else lightEdits[key]=value;
      view.setProjectAtmosphere(renderedFog(),previewLights(),key!=='name');syncAccess();
      lightStatus.textContent='Предпросмотр. Нажмите «Сохранить источник», чтобы записать изменения.';
    });
    async function storeLight(patch){
      if(!editable()||savingLight)return;
      if(!(patch&&activeLight)&&![power,range,radius,...axes,...(lightType.value==='spot'?[azimuth,elevation,angle]:[])].every(el=>el.value!==''&&el.reportValidity()))return;
      const selected=activeLight,id=selected?Number(selected):newId();
      const changes=patch||lightEdits;
      if(selected&&!Object.keys(changes).length){lightStatus.textContent='Изменения сохранены.';return;}
      const op=selected?{kind:'light-patch',id,patch:changes}:{kind:'light',light:readLight(id)};
      savingLight=true;syncAccess();
      try{
        const ok=await save(op,lightStatus,'Источник сохранён.');
        if(selected===activeLight){
          if(ok){
            activeLight=String(id);for(const key of Object.keys(changes))delete lightEdits[key];
            if(Object.keys(lightEdits).length)lightStatus.textContent='Преобразование сохранено. Для остальных правок нажмите «Сохранить источник».';
          }
          dragPatch=null;syncEnvironment();fillLight();view.setProjectAtmosphere(renderedFog(),previewLights());
        }
      }finally{savingLight=false;syncAccess();}
    }
    saveLight.onclick=()=>storeLight();
    place.onclick=()=>{if(!editable())return;lightStatus.textContent='Щёлкните по поверхности модели. Escape отменяет выбор.';setPicking('light');};
    deleteLight.onclick=async()=>{
      if(!editable()||savingLight||!activeLight)return;
      savingLight=true;syncAccess();
      try{await save({kind:'light-delete',id:Number(activeLight)},lightStatus,'Источник удалён.');}
      finally{savingLight=false;syncAccess();}
    };
    function syncGizmo(){
      const open=document.getElementById('inspector-toggle')?.getAttribute('aria-expanded')==='true';
      const tool=ui.canvas?.dataset.tool;
      const editingHere=!lightPanel.hidden&&(open||stageOnly)&&!ui.canvas?.classList.contains('pv-ins-pick');
      const visible=editingHere&&(!tool||tool==='orbit'||tool==='pan');
      if(stageReturn)stageReturn.hidden=!(editingHere&&stageOnly&&!open);
      gizmo?.update({lights:previewLights(),selectedId:activeLight,mode:transformMode,visible,editable:editable()&&!savingLight});
    }
    function setMode(mode){
      transformMode=mode;
      if(ui.canvas&&!['orbit','pan'].includes(ui.canvas.dataset.tool))window.dispatchEvent(new CustomEvent('provision:tool',{detail:'orbit'}));
      syncAccess();
    }
    move.onclick=()=>setMode('move');rotate.onclick=()=>setMode('rotate');
    stageEdit.onclick=()=>{
      stageOnly=true;document.getElementById('close-inspector')?.click();syncGizmo();
      stageReturn?.focus({preventScroll:true});
    };
    if(stageReturn)stageReturn.onclick=()=>{
      stageOnly=false;document.getElementById('inspector-toggle')?.click();syncGizmo();stageEdit.focus({preventScroll:true});
    };
    window.addEventListener('provision:inspector',e=>{
      if(e.detail.tab!=='light-tab'||e.detail.open)stageOnly=false;
      if(e.detail.tab==='light-tab'&&e.detail.open&&['draw','erase','measure','area','comment'].includes(ui.canvas?.dataset.tool))
        window.dispatchEvent(new CustomEvent('provision:tool',{detail:'orbit'}));
      syncGizmo();
    });
    if(ui.canvas)new MutationObserver(syncGizmo).observe(ui.canvas,{attributes:true,attributeFilter:['class','data-tool']});
    function showDrag(id,patch){
      if(!patch||String(id)!==activeLight||!doc.lights[activeLight]||!editable()||savingLight)return false;
      dragPatch=patch;showTransform(patch);view.setProjectAtmosphere(renderedFog(),previewLights(),true);syncGizmo();return true;
    }
    if(ui.canvas&&window.ProVisionLightGizmo)gizmo=window.ProVisionLightGizmo.attach({
      view,select:selectLight,preview:showDrag,
      commit(id,patch){if(showDrag(id,patch))return storeLight(patch);},
      cancel(id){
        if(String(id)!==activeLight||!dragPatch||savingLight)return;
        dragPatch=null;fillLight();view.setProjectAtmosphere(renderedFog(),previewLights());
      }
    });
    store.subscribe(value=>apply(value).catch(e=>message(libStatus,e)));
    store.read().then(value=>apply(value)).catch(e=>message(libStatus,e));
    showGlowControls(view.getState());syncGlow();
    window.addEventListener('ramenki:change',({detail})=>showGlowControls(detail));
    syncFog();syncAccess();fillLight();select(ui.material.value);
    return {select,syncAccess,patchMaterial,missLight(){lightStatus.textContent='Здесь нет геометрии. Выберите поверхность на модели.';},hasAssignment:index=>Object.hasOwn(doc.assignments,index),
      assign:(meshIndex,materialId)=>save({kind:'assign',meshIndex,materialId},ui.matStatus,'Материал назначен.'),
      placeLight(hit,mode){
        if(!editable()||savingLight)return;
        if(mode==='light-aim'){
          const d=hit.point.map((v,i)=>v-Number(axes[i].value)),len=Math.hypot(...d);
          if(len<.01){lightStatus.textContent='Укажите точку дальше от источника.';return;}
          azimuth.value=(Math.atan2(d[0],d[2])*180/Math.PI).toFixed(1);
          elevation.value=(Math.asin(d[1]/len)*180/Math.PI).toFixed(1);
        }else axes.forEach((axis,i)=>axis.value=(hit.point[i]+(hit.normal?.[i]||0)*.35).toFixed(2));
        const key=mode==='light-aim'?'direction':'position';
        storeLight({[key]:readLight(Number(activeLight))[key]});
      }};
  }
  window.ProVisionPBREditor={attach};
})();
