(() => {
  "use strict";

  const {shared,cloudRoom,storageScope,readLocal}=window.ProVisionRuntime;
  const model = () => window.RAMENKI_MODEL;
  const viewer = () => window.RamenkiViewer;
  const room = () => window.ProVisionRoom;
  const groupNames = {tall:"Высокая башня", short:"Низкая башня", podium:"Стилобат", site:"Участок"};
  const projections = {orthographic:"Ортография", perspective:"Перспектива", "two-point":"Двухточечная перспектива"};
  const own = (object,key) => Object.prototype.hasOwnProperty.call(object,key);
  let materials = {}, assignments = {}, cameras = [], user = null, applied = "";
  let ui = null, localKey = "", picking = null, previousTool = null, pickPointer = null, savedListKey = "";
  let returnToDrawer = false, editor = null;
  const pickContacts = new Set();
  let deferredState = null;
  const localAuthor = {id:"local",name:"На этом устройстве"};
  function currentLocalAuthor() {
    const name=room()?.user?.name?.trim();
    return name?{id:localAuthor.id,name}:localAuthor;
  }

  function element(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  function field(section, title, control) {
    const label = element("label","pv-ins-field");
    label.append(element("span","pv-ins-label",title), control);
    section.append(label);
    return label;
  }
  function section(panel, title) {
    const block = element("section","side-section pv-ins-section");
    block.append(element("h2","",title)); panel.append(block); return block;
  }
  function select(id, entries) {
    const menu = element("select","pv-ins-select"); menu.id=id;
    for (const [value,label] of entries) menu.add(new Option(label,String(value)));
    return menu;
  }
  function button(id, label, cls="pv-ins-button") {
    const b = element("button",cls,label); b.type="button"; b.id=id; return b;
  }
  function status(area, message) {
    if (ui) ui[area+"Status"].textContent = message || "";
  }
  function statusField(section) {
    const s=element("p","pv-ins-status"); s.setAttribute("role","status");section.append(s);return s;
  }
  function slider(parent,id,name,minimum,maximum,step,format) {
    const block=element("div","pv-ins-slider"), header=element("div","pv-ins-row"), label=element("label","pv-ins-label",name);
    const output=element("output","pv-ins-output"), input=element("input");
    input.type="range"; input.id=id; input.min=String(minimum); input.max=String(maximum); input.step=String(step);
    label.htmlFor=id; output.setAttribute("for",id);
    header.append(label,output);block.append(header,input);parent.append(block);
    const update = value => {
      input.value=String(value);output.value=format(Number(input.value));
      input.setAttribute("aria-valuetext",output.value);
    };
    input.addEventListener("input",()=>update(input.value));
    return {input,update};
  }
  function toHex(color) {
    return "#"+color.map(v=>Math.round(Math.max(0,Math.min(1,v))*255).toString(16).padStart(2,"0")).join("");
  }
  function snapshot() {return {materials,assignments,cameras};}
  function store() { localStorage.setItem(localKey,JSON.stringify(snapshot())); }
  function restore() {
    const key=JSON.stringify([materials,assignments]);
    if(key!==applied && viewer()?.getState()?.ready) {
      viewer().restoreMaterials({overrides:materials,assignments});
      applied=key; updateMaterial(); updateAssigned();
    }
  }
  function accept(state) {
    if (!state || typeof state!=="object") return;
    if (!ui) {deferredState={...deferredState,...state};return;}
    if(state.reset){applied="";ui.name.value="";status("mat","");status("cam","");}
    if(own(state,"user")) user=state.user;
    if (own(state,"materials") && state.materials) materials=state.materials;
    if (own(state,"assignments") && state.assignments) assignments=state.assignments;
    if (Array.isArray(state.cameras)) cameras=state.cameras;
    restore(); renderCameras();
  }
  function applyAction(data) {
    const id=data.materialId;
    if(data.kind==="material") materials={...materials,[id]:{...materials[id],...data.patch}};
    if(data.kind==="assign") assignments={...assignments,[data.meshIndex]:id};
    if(data.kind==="camera-save") {
      const item={id:data.id,name:data.name,pose:data.pose,author:shared?(user||room()?.user):currentLocalAuthor(),createdAt:Date.now()};
      cameras=[...cameras.filter(c=>c.id!==item.id),item];
    }
    if(data.kind==="camera-delete") cameras=cameras.filter(c=>c.id!==data.id);
    restore(); renderCameras();
  }
  async function commit(data, area, message) {
    try {
      if (!shared) {
        const before=snapshot();
        applyAction(data);
        try { store(); } catch(error) {accept(before);throw error;}
      } else {
        const service=room();
        if (!service || !service.online || !service.action) throw new Error("Нет соединения с проектом.");
        if(cloudRoom && !service.canEdit()){service.askName();throw new Error("Редактирование доступно приглашённым участникам.");}
        if (!cloudRoom && service.named && !service.named()) {
          await service.askName?.();
          if(!service.named()) throw new Error("Для сохранения укажите имя.");
        }
        const state=await service.action(data);
        if (state === false) throw new Error("Изменение не сохранено.");
        if(state && (own(state,"materials")||own(state,"cameras")||own(state,"assignments"))) accept(state);
        else if(data.kind!=="camera-save"||!cameras.some(c=>c.id===data.id)) applyAction(data);
      }
      status(area,message);return true;
    } catch (e) {
      applied="";restore();status(area,e.message||"Изменение не сохранено.");return false;
    }
  }

  function selectedMaterial() {return viewer().getMaterials().find(m=>String(m.id)===ui.material.value);}
  function updateMaterial() {
    if(!ui) return;
    const m=selectedMaterial();if(!m) return;
    const hex=toHex(m.color);
    ui.color.value=hex;ui.hex.textContent=hex.toUpperCase();
    ui.rough.update(Math.round(m.roughness*100));ui.metal.update(Math.round(m.metalness*100));
    ui.opacity.update(Math.round(m.opacity*100));
    editor?.select(m.id);
  }
  function updateAssigned() {
    if(!ui) return;
    const index=Number(ui.mesh.value), mesh=model().meshes[index];
    const id=viewer().getAssignedMaterialId(index) ?? mesh?.material;
    const name=viewer().getMaterials().find(m=>String(m.id)===String(id))?.name;
    ui.assigned.textContent=name?"Назначен: "+name:"";
  }
  function setPicking(mode,reopen=true) {
    const activeTool=viewer().getState().tool;
    if(mode && !picking) previousTool=activeTool;
    const drawer=document.getElementById("inspector-toggle");
    const mobileDrawer=window.matchMedia("(max-width: 800px)").matches;
    if(mode && !picking && mobileDrawer && drawer?.getAttribute("aria-expanded")==="true"){
      returnToDrawer=true;drawer.click();
    }
    picking=mode;
    pickPointer=null;pickContacts.clear();
    ui.pick.setAttribute("aria-pressed",String(mode==="object"));
    ui.materialPicker.setAttribute("aria-pressed",String(mode==="material"));
    ui.canvas.classList.toggle("pv-ins-pick",!!mode);
    ui.cancelPick.hidden=!mode||!returnToDrawer;
    status("mat",mode==="object"?"Нажмите на поверхность объекта. Escape — отменить.":"");
    ui.pickStatus.textContent=mode==="material"?"Нажмите на поверхность модели. Чтобы повернуть вид, потяните. Escape — отменить.":"";
    if(mode) window.dispatchEvent(new CustomEvent("provision:tool",{detail:"material-picker"}));
    else {
      if(activeTool==="material-picker") window.dispatchEvent(new CustomEvent("provision:tool",{detail:previousTool||"orbit"}));
      previousTool=null;
      if(returnToDrawer && reopen && mobileDrawer && drawer?.getAttribute("aria-expanded")==="false")drawer.click();
      returnToDrawer=false;
    }
  }
  function configurePicking() {
    const canvas=ui.canvas;
    canvas.addEventListener("pointerdown",e=>{
      if(!picking)return;
      pickContacts.add(e.pointerId);
      if(pickContacts.size!==1 || !e.isPrimary || e.button!==0 || e.shiftKey){pickPointer=null;return;}
      pickPointer={id:e.pointerId,x:e.clientX,y:e.clientY,limit:e.pointerType==="touch"?7:4};
      try{canvas.setPointerCapture(e.pointerId);}catch{pickPointer=null;}
    },true);
    canvas.addEventListener("pointermove",e=>{
      if(pickPointer?.id!==e.pointerId)return;
      if(e.buttons!==1||e.shiftKey||Math.hypot(e.clientX-pickPointer.x,e.clientY-pickPointer.y)>=pickPointer.limit)pickPointer=null;
    },true);
    canvas.addEventListener("pointerup",e=>{
      pickContacts.delete(e.pointerId);
      if(!picking || pickPointer?.id!==e.pointerId)return;
      const start=pickPointer, mode=picking; pickPointer=null;
      if(e.shiftKey || Math.hypot(e.clientX-start.x,e.clientY-start.y)>=start.limit)return;
      const rect=canvas.getBoundingClientRect();
      const hit=viewer().hitTest(e.clientX-rect.left,e.clientY-rect.top);
      const material=hit && viewer().getMaterials().find(m=>String(m.id)===String(hit.materialId));
      if(hit?.meshIndex==null || (mode==="material" && !material)){
        if(mode==="light"||mode==="light-aim")editor?.missLight();
        else if(mode==="material")ui.pickStatus.textContent="Здесь нет материала. Нажмите на поверхность модели.";
        else status("mat","Здесь нет поверхности объекта.");
        return;
      }
      // The viewer and markup must finish this same pointerup in picker mode.
      setTimeout(()=>{
        if(picking!==mode || viewer().getState().tool!=="material-picker")return;
        setPicking(null);
        if(mode==="light"||mode==="light-aim"){editor?.placeLight(hit,mode);return;}
        ui.mesh.value=String(hit.meshIndex);updateAssigned();
        if(mode==="material"){
          ui.material.value=String(material.id);updateMaterial();
          ui.pickStatus.textContent="Выбран материал «"+material.name+"».";
        }else status("mat","Выбран объект «"+(model().meshes[hit.meshIndex]?.name||String(hit.meshIndex+1))+"».");
      },0);
    },true);
    for(const name of ["pointercancel","lostpointercapture"])canvas.addEventListener(name,e=>{
      pickContacts.delete(e.pointerId);if(pickPointer?.id===e.pointerId)pickPointer=null;
    },true);
    window.addEventListener("blur",()=>{pickPointer=null;pickContacts.clear();});
    document.addEventListener("keydown",e=>{
      if(picking&&e.key==="Escape"){setPicking(null);e.preventDefault();e.stopImmediatePropagation();}
    },true);
    const lightPanel=document.getElementById("light-panel");
    const tabObserver=new MutationObserver(()=>{
      if(!picking)return;
      const owner=picking==="light"||picking==="light-aim"?lightPanel:ui.pbrPanel;
      if(owner?.hidden)setPicking(null,false);
    });
    for(const panel of [ui.pbrPanel,lightPanel])if(panel)tabObserver.observe(panel,{attributes:true,attributeFilter:["hidden"]});
    new MutationObserver(()=>{if(picking&&viewer().getState().tool!=="material-picker")setPicking(null,false);}).observe(canvas,{attributes:true,attributeFilter:["data-tool"]});
  }
  function renderCameras() {
    if(!ui)return;
    const author=shared?(user?.id??room()?.user?.id):localAuthor.id;
    const key=JSON.stringify([author,cameras,viewer().getState().cameraControl]);
    if(key===savedListKey)return;
    savedListKey=key;ui.saved.replaceChildren();
    if(!cameras.length){ui.saved.append(element("p","pv-ins-empty","Сохранённых видов пока нет."));return;}
    for (const c of cameras) {
      const row=element("div","pv-ins-camrow"), apply=element("button","pv-ins-view"), title=element("strong","",c.name);
      apply.type="button";apply.append(title,element("small","",[projections[c.pose?.projection]||"Вид",c.author?.name].filter(Boolean).join(" · ")));
      apply.title="Открыть вид «"+c.name+"»";
      apply.disabled=viewer().getState().cameraControl===false;
      apply.addEventListener("click",()=>{if(viewer().getState().cameraControl!==false){viewer().setCamera(c.pose);syncCamera();status("cam","Открыт вид «"+c.name+"».");}});
      row.append(apply);
      if(author && c.author?.id===author) {
        const remove=element("button","pv-ins-remove");remove.type="button";
        remove.setAttribute("aria-label","Удалить вид «"+c.name+"»");remove.title=remove.getAttribute("aria-label");
        remove.innerHTML='<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 7h16M9 7V4h6v3m-9 0 1 13h10l1-13M10 10v7m4-7v7"/></svg>';
        remove.addEventListener("click",()=>commit({kind:"camera-delete",id:c.id},"cam","Вид удалён."));
        row.append(remove);
      }
      ui.saved.append(row);
    }
  }
  let lastOptics=null;
  function syncCamera(event) {
    if(!ui)return;
    const state=event?.type==="ramenki:change"?event.detail:viewer().getState(),locked=state.cameraControl===false;
    if(lastOptics&&state.projection===lastOptics.projection&&state.fov===lastOptics.fov&&state.shift===lastOptics.shift&&state.cameraControl===lastOptics.cameraControl)return;
    lastOptics=state;
    ui.projection.value=state.projection;ui.projection.disabled=locked;
    ui.fov.update(state.fov);ui.fov.input.disabled=locked||state.projection==="orthographic";
    ui.shift.update(Math.round(state.shift*100));ui.shift.input.disabled=locked;
    renderCameras();
  }
  function connectMaterial(el, property, read) {
    const preview=()=>{
      if(!room().canEdit())return;
      const mat=selectedMaterial();if(!mat)return;
      const value=read();viewer().setMaterial(mat.id,{[property]:value});
      if(property==="color") ui.hex.textContent=value.toUpperCase();
    };
    el.addEventListener("input",preview);
    el.addEventListener("change",()=>{
      const mat=selectedMaterial();if(!mat)return;
      if(mat.custom)editor.patchMaterial(mat.id,{[property]:read()});
      else commit({kind:"material",materialId:mat.id,patch:{[property]:read()}},"mat","Параметры материала сохранены.");
    });
  }
  function syncAccess(){
    editor?.syncAccess();
    if(!ui || !cloudRoom)return;
    const locked=!room().canEdit();
    for(const input of [ui.color,ui.rough.input,ui.metal.input,ui.opacity.input,ui.assign,ui.name,ui.save])input.disabled=locked;
    ui.matAccess.hidden=ui.camAccess.hidden=!locked;
  }

  function init() {
    if(ui || !viewer()?.getState()?.ready) return;
    const pbrPanel=document.getElementById("pbr-panel"),cameraPanel=document.getElementById("camera-panel"),canvas=document.getElementById("model-canvas");
    if(!pbrPanel||!cameraPanel||!canvas)return;
    const scene=model(), catalog=viewer().getMaterials(), keyMeta=scene.metadata||{};
    const modelKey=JSON.stringify([keyMeta.sourceHash||keyMeta.sourceFile||"",scene.bounds,catalog.map(m=>m.name),scene.meshes.length]);
    localKey="provision:inspector:v2:"+storageScope+":"+modelKey;
    const oldFileKey="provision:inspector:v1:"+location.pathname+":"+modelKey;
    const style=section(pbrPanel,"Свойства материала");
    const material=select("pv-material",catalog.map(m=>[m.id,m.name]));
    const glass=catalog.find(m=>m.role==="glass");
    if(glass)material.value=String(glass.id);
    field(style,"Материал",material);
    const materialPicker=button("pv-material-picker","Пипетка материала");
    materialPicker.insertAdjacentHTML("afterbegin",'<svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="m14.5 5.5 3-3a2.8 2.8 0 0 1 4 4l-3 3m-6-5 7 7m-4.9-4.9-10 10-.8 3.8 3.8-.8 10-10"/></svg>');
    materialPicker.setAttribute("aria-pressed","false");style.append(materialPicker);
    const pickStatus=statusField(style);pickStatus.id="pv-material-pick-status";
    materialPicker.setAttribute("aria-describedby",pickStatus.id);
    const cancelPick=button("pv-cancel-pick","Отменить выбор");cancelPick.hidden=true;
    canvas.parentElement.append(cancelPick);cancelPick.addEventListener("click",()=>setPicking(null));
    const color=element("input");color.type="color";color.id="pv-color";color.setAttribute("aria-label","Базовый цвет");
    const hex=element("span","pv-ins-hex"), chip=element("div","pv-ins-swatch");
    const colorLabel=element("label","pv-ins-label","Базовый цвет");colorLabel.htmlFor=color.id;
    chip.append(color,hex);const colorRow=element("div","pv-ins-row pv-ins-color");colorRow.append(colorLabel,chip);style.append(colorRow);
    const percentage=v=>v+" %";
    const rough=slider(style,"pv-rough","Шероховатость",0,100,1,percentage);
    const metal=slider(style,"pv-metal","Металличность",0,100,1,percentage);
    const opacity=slider(style,"pv-opacity","Непрозрачность",0,100,1,percentage);
    const objects=section(pbrPanel,"Назначение");
    const mesh=select("pv-mesh",scene.meshes.map((m,i)=>[i,(m.name||"Объект")+" · "+(groupNames[m.group]||m.group||"Сцена")+" · "+(i+1)]));
    field(objects,"Объект",mesh);const assigned=element("p","pv-ins-assigned");objects.append(assigned);
    const pick=button("pv-pick","Указать в сцене");pick.setAttribute("aria-pressed","false");
    const assign=button("pv-assign","Назначить материал","pv-ins-button pv-ins-primary");
    const actions=element("div","pv-ins-actions");actions.append(pick,assign);objects.append(actions);
    const matStatus=statusField(objects);
    const optics=section(cameraPanel,"Оптика");
    const projection=select("pv-projection",Object.entries(projections));field(optics,"Проекция",projection);
    const fov=slider(optics,"pv-fov","Угол обзора",20,90,1,v=>v+"°");
    const shift=slider(optics,"pv-shift","Вертикальный сдвиг",-100,100,1,v=>(v>0?"+":"")+v+" %");
    const library=section(cameraPanel,"Сохранённые виды"), form=element("form","pv-ins-save");
    const name=element("input","pv-ins-name");name.id="pv-camera-name";name.type="text";name.placeholder="Например, северный фасад";name.maxLength=120;name.required=true;
    field(form,"Название вида",name);const save=button("pv-save","Сохранить текущий вид","pv-ins-button pv-ins-primary");save.type="submit";
    form.append(save);library.append(form);const camStatus=statusField(library),saved=element("div","pv-ins-saved");library.append(saved);
    const accessLink=parent=>{
      const b=button("","Доступ к редактированию");b.hidden=true;
      b.addEventListener("click",()=>room().askName());parent.append(b);return b;
    };
    const matAccess=accessLink(style),camAccess=accessLink(library);
    ui={pbrPanel,cameraPanel,canvas,material,materialPicker,pickStatus,cancelPick,color,hex,rough,metal,opacity,mesh,assigned,pick,assign,matStatus,projection,fov,shift,camStatus,saved,name,save,matAccess,camAccess};
    syncAccess();
    material.addEventListener("change",()=>{if(picking)setPicking(null);updateMaterial();status("mat","");ui.pickStatus.textContent="";});
    materialPicker.addEventListener("click",()=>setPicking(picking==="material"?null:"material"));
    connectMaterial(color,"color",()=>color.value);connectMaterial(rough.input,"roughness",()=>Number(rough.input.value)/100);connectMaterial(metal.input,"metalness",()=>Number(metal.input.value)/100);
    connectMaterial(opacity.input,"opacity",()=>Number(opacity.input.value)/100);
    mesh.addEventListener("change",updateAssigned);pick.addEventListener("click",()=>setPicking(picking==="object"?null:"object"));configurePicking();
    assign.addEventListener("click",()=>{
      const mat=selectedMaterial(),index=Number(mesh.value);if(!mat)return;
      if(mat.custom||editor?.hasAssignment(index))editor.assign(index,mat.id);
      else commit({kind:"assign",meshIndex:index,materialId:mat.id},"mat","Материал назначен.");
    });
    projection.addEventListener("change",()=>{viewer().setProjection(projection.value);syncCamera();});
    fov.input.addEventListener("input",()=>viewer().setFov(Number(fov.input.value)));
    shift.input.addEventListener("input",()=>viewer().setShift(Number(shift.input.value)/100));
    form.addEventListener("submit",async e=>{
      e.preventDefault();const title=name.value.trim();
      if(!title){name.setCustomValidity("Введите название вида.");name.reportValidity();return;}
      const pose=viewer().getCamera();if(!pose)return;
      save.disabled=true;
      const id=globalThis.crypto?.randomUUID?.()||"view-"+Date.now().toString(36)+Math.random().toString(36).slice(2,10);
      if(await commit({kind:"camera-save",id,name:title,pose},"cam","Вид сохранён."))name.value="";
      save.disabled=!room().canEdit();
    });
    name.addEventListener("input",()=>name.setCustomValidity(""));
    if(!shared) {
      try{const data=JSON.parse(readLocal(localKey,oldFileKey)||"null");if(data)accept(data);}catch(_){status("mat","Не удалось открыть сохранённые настройки.");}
      window.addEventListener("storage",e=>{if(e.key===localKey && e.newValue)try{accept(JSON.parse(e.newValue));}catch(_){}});
    }else if(deferredState)accept(deferredState);
    deferredState=null;restore();updateMaterial();updateAssigned();syncCamera();
    editor=window.ProVisionPBREditor.attach({ui,style,setPicking,refresh(wanted){
      const selected=String(wanted??material.value),catalog=viewer().getMaterials();
      material.replaceChildren(...catalog.map(m=>new Option(m.name,String(m.id))));
      if(catalog.some(m=>String(m.id)===selected))material.value=selected;
      updateAssigned();updateMaterial();
    }});
  }
  window.addEventListener("provision:state",e=>{if(shared)accept(e.detail);});
  window.addEventListener("provision:access",syncAccess);
  window.addEventListener("ramenki:ready",init);
  window.addEventListener("ramenki:change",syncCamera);
  if(document.readyState==="loading") document.addEventListener("DOMContentLoaded",init,{once:true});else init();
})();
