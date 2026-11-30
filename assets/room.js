(() => {
  'use strict';
  const {online,id,isFile,bundle,projectURL,storageScope,readLocal,roomURL,baseURL}=window.ProVisionRuntime;
  const base = '/api/project/' + id + '/';
  const el = id => document.getElementById(id);
  const view = () => window.RamenkiViewer;
  const event = (name, detail) => window.dispatchEvent(new CustomEvent('provision:' + name,{detail}));
  const notify = message => event('notice',message);
  const nameKey='provision.local-name.v2:'+storageScope;
  const localName = () => {try{return readLocal(nameKey,'provision.local-name')||'';}catch{return '';}};
  let user = online ? null : {id:'local',name:localName()};
  let state = {version:-1,items:[],materials:{},assignments:{},cameras:[],presence:[],camera:{}};
  let origins = [], queue = Promise.resolve(), pendingPose = null, poseTimer = 0, sendingPose = false, lastApplied = '';
  let connected = false, started = false, refreshing = false;
  const named = () => !!user?.name?.trim() && !/^Участник [0-9a-f]{4}$/.test(user.name);
  async function api(path,options={}) {
    const response = await fetch(new URL(path.replace(/^\/+/,''),baseURL),{credentials:'same-origin',cache:'no-store',...options});
    const data = await response.json();
    if(!response.ok) throw new Error(data.error || 'Ошибка сервера (' + response.status + ')');
    return data;
  }
  const post = body => ({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  function apply(next) {
    if(next.version < state.version) return;
    const newContent = Array.isArray(next.items) && (next.version !== state.version || state.version === -1);
    const cam = (next.camera?.updatedAt || 0) >= (state.camera?.updatedAt || 0) ? next.camera : state.camera;
    state = {...state,...next,camera:cam || {},unchanged:!newContent};user = next.user || user;
    if(newContent) window.RamenkiMarkup?.replaceRemote(state.items);
    const following = !!cam?.ownerId && cam.ownerId !== user?.id;
    view().setCameraControl(!following);
    if(following && cam.pose && view().getState().ready) {
      const key = cam.ownerId + '/' + cam.updatedAt;
      if(key !== lastApplied){view().setCamera(cam.pose,{silent:true});lastApplied=key;}
    } else {lastApplied='';}
    connected=true;renderRoom();event('state',state);
  }
  function action(body) {
    const run = async () => {
      if(!online) throw new Error('Совместный проект доступен через сервер ProVision.');
      if(!user) throw new Error('Соединение с проектом ещё устанавливается.');
      if(!named()){askName();throw new Error('Укажите имя участника.');}
      const data = await api(base+'action',post({...body,since:state.version}));
      apply(data); return state;
    };
    const next = queue.then(run);queue=next.catch(()=>{});return next;
  }
  async function poll() {
    if(refreshing) return;refreshing=true;
    try {
      if(!user){const data=await api('/api/session');user=data.user;origins=data.lanUrls||[];}
      apply(await api(base+'state?since='+state.version));
    } catch(e) {if(connected || state.version<0){el('people-label').textContent='Нет связи';}connected=false;}
    finally{refreshing=false;}
  }
  async function sendPose() {
    poseTimer=0;
    if(sendingPose || !pendingPose || state.camera.ownerId!==user?.id)return;
    const pose=pendingPose;pendingPose=null;sendingPose=true;
    try {await action({kind:'camera-update',pose});}
    catch(e){pendingPose=null;void poll();}
    finally{sendingPose=false;if(pendingPose&&!poseTimer)poseTimer=setTimeout(sendPose,150);}
  }
  function schedulePose(pose) {
    if(!online||!user||state.camera.ownerId!==user.id)return;
    pendingPose=pose;
    if(!poseTimer&&!sendingPose)poseTimer=setTimeout(sendPose,150);
  }
  function inviteURL() {
    if(isFile)return '';
    if(!online)return projectURL(id);
    const loop=/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
    return projectURL(id,loop&&origins.length?origins[0]:null);
  }
  function show(dialog) { if(!dialog.open)dialog.showModal(); }
  function askName() {
    const dlg=el('identity-dialog'), field=dlg.querySelector('input');
    if(!dlg.open){field.value=named()?user.name:'';el('identity-status').textContent='';show(dlg);field.focus();}
    return new Promise(resolve=>dlg.addEventListener('close',()=>resolve(named()),{once:true}));
  }
  function renderRoom() {
    const people=online ? state.presence : [user];
    el('people-label').textContent=online?('В проекте · '+people.length):'Локально';
    el('people-button').dataset.live=String(online && connected);
    const current=online?state.project:bundle;
    if(current){el('project-name').textContent=current.name;el('file-name').textContent=window.RAMENKI_MODEL?.metadata?.sourceFile||current.sourceFile;document.title=current.name+' · ProVision';}
    const owner=state.camera?.ownerId;
    const b=el('camera-control'); b.hidden=!online||!user;
    b.textContent=owner===user?.id?'Завершить показ':owner?'Перехватить камеру':'Вести показ';
    b.title=owner?'Камерой управляет '+(state.camera.ownerName||'участник'):'Передавать ваш ракурс всем в проекте';
    b.setAttribute('aria-pressed',String(!!owner&&owner===user?.id));
    const list=el('people-list');list.replaceChildren();
    people.forEach(p=>{const li=document.createElement('li');li.textContent=(p?.name||'Локальный автор')+(p?.id===user?.id?' · вы':'')+(owner&&owner===p?.id?' · ведёт показ':'');list.append(li);});
    const link=inviteURL();el('share-link').value=link;el('share-button').disabled=!link;
    const hint=el('network-hint');
    hint.textContent=!online
      ?(isFile?'Пометки, материалы и камеры сохраняются в этом браузере. Для совместной работы запустите сервер ProVision.':'Ссылка открывает модель. Ваши пометки, материалы и камеры сохраняются в этом браузере.')
      :/^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(link).hostname)?'Этот адрес доступен на текущем компьютере. Откройте сервер по сетевому адресу, чтобы пригласить коллег.':(link.startsWith('http://')?'Откройте ссылку на устройстве с доступом к сети сервера.':'');
    if(!online&&roomURL){const link=document.createElement('a');link.href=roomURL;link.textContent='Открыть совместный проект';hint.append(' ',link);}
  }
  async function listProjects() {
    const list=el('project-list');list.replaceChildren();
    const projects=online?(await api('/api/projects')).projects:[{...bundle,status:'ready'}];
    for(const p of projects){
      const row=document.createElement('li'),a=document.createElement(p.status==='ready'?'a':'span');
      if(p.status==='ready')a.href=projectURL(p.id);
      a.textContent=p.name;const meta=document.createElement('small');
      meta.textContent=p.status==='ready'?p.sourceFile:p.status==='error'?(p.error||'Ошибка импорта'):'Подготовка модели…';
      row.append(a,meta);list.append(row);
    }
    return projects;
  }
  function wire() {
    if(!online){
      el('people-button').title='Локальное сохранение';
      el('projects-button').title='Открыть модель';
      el('people-dialog').querySelector('h2').textContent='Локальное сохранение';
      el('people-dialog').querySelector('label[for="share-link"]').textContent='Ссылка на модель';
      if(isFile){el('share-link').parentElement.hidden=true;el('people-dialog').querySelector('label[for="share-link"]').hidden=true;}
    }
    document.querySelectorAll('dialog [data-close]').forEach(b=>b.onclick=()=>b.closest('dialog').close());
    el('people-button').onclick=()=>{renderRoom();show(el('people-dialog'));};
    el('rename-user').onclick=()=>askName();
    el('identity-form').onsubmit=async e=>{
      e.preventDefault();const field=e.currentTarget.elements.name;const name=field.value.trim();if(!name)return;
      try{if(online){const saved=await api('/api/session',post({name}));user=saved.user;await poll();}
        else{localStorage.setItem(nameKey,name);user={id:'local',name};}
        el('identity-dialog').close();renderRoom();event('state',state);
      }catch(err){el('identity-status').textContent=err.message;}
    };
    el('share-button').onclick=async()=>{
      try{const link=el('share-link');if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(link.value);
        else{link.select();if(!document.execCommand('copy')) throw Error('Выделите и скопируйте ссылку.');}
        notify('Ссылка скопирована.');
      }catch(e){el('network-hint').textContent=e.message;}
    };
    el('camera-control').onclick=async()=>{
      if(!view().getState().ready){notify('Дождитесь загрузки 3D-модели.');return;}
      if(!named()){askName();return;}
      const owner=state.camera.ownerId,kind=owner===user.id?'camera-release':owner?'camera-takeover':'camera-claim';
      el('camera-control').disabled=true;
      try{await action({kind});if(kind!=='camera-release')await action({kind:'camera-update',pose:view().getCamera()});}
      catch(e){notify(e.message);}finally{el('camera-control').disabled=false;}
    };
    el('projects-button').onclick=()=>{show(el('project-dialog'));el('create-project').hidden=!online;
      if(!online)el('project-status').textContent='Загрузка новых FBX доступна на сервере ProVision.';
      listProjects().catch(e=>el('project-status').textContent=e.message);
    };
    el('create-project').onsubmit=async e=>{
      e.preventDefault();const form=e.currentTarget, file=form.elements.file.files[0], name=form.elements.name.value.trim();
      if(!file||!name)return;const status=el('project-status'),btn=form.querySelector('button');
      if(!file.name.toLowerCase().endsWith('.fbx')||file.size>96*1024*1024){status.textContent='Выберите файл FBX размером до 96 МиБ.';return;}
      btn.disabled=true;status.textContent='Загрузка '+file.name+'…';
      try{
        const q=new URLSearchParams({name,filename:file.name});
        const result=await api('/api/projects?'+q,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file});
        status.textContent='Подготовка геометрии…';
        for(;;){const entry=(await listProjects()).find(p=>p.id===result.project.id);
          if(!entry)throw Error('Проект не найден.');
          if(entry.status==='ready'){location.assign(projectURL(entry.id));break;}
          if(!['converting','processing','pending','importing','queued','uploading'].includes(entry.status))throw Error(entry.error||'Не удалось импортировать FBX.');
          await new Promise(resolve=>setTimeout(resolve,1500));
        }
      }catch(err){status.textContent=err.message;}finally{btn.disabled=false;}
    };
    addEventListener('ramenki:camera',e=>schedulePose(e.detail));
  }
  window.ProVisionRoom={online,id,get user(){return user;},get state(){return state;},getState:()=>state,named,askName,action,inviteURL,
    async start(){if(started)return;started=true;wire();renderRoom();
      if(online){await poll();setInterval(poll,1800);}else{event('state',state);}
    }};
})();
