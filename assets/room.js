(() => {
  'use strict';
  const {online,cloudRoom,shared,id,isFile,bundle,projectURL,storageScope,readLocal,roomURL,baseURL}=window.ProVisionRuntime;
  const cloud=window.ProVisionCloud;
  const base = '/api/project/' + id + '/';
  const el = id => document.getElementById(id);
  const view = () => window.RamenkiViewer;
  const event = (name, detail) => window.dispatchEvent(new CustomEvent('provision:' + name,{detail}));
  const notify = message => event('notice',message);
  const nameKey='provision.local-name.v2:'+storageScope;
  const localName = () => {try{return readLocal(nameKey,'provision.local-name')||'';}catch{return '';}};
  let user = shared ? null : {id:'local',name:localName()};
  const emptyState=()=>({version:-1,items:[],materials:{},assignments:{},cameras:[],presence:[],camera:{}});
  let state = emptyState();
  let origins = [], queue = Promise.resolve(), pendingPose = null, poseTimer = 0, sendingPose = false, lastApplied = '';
  let connected = false, started = false, refreshing = false;
  let accessPhase=cloud?.configured?'loading':'unconfigured',identityEpoch=0;
  let isAdmin=false, membersRequest=0, membersQueue=Promise.resolve(), revokeEmail='';
  const canEdit=()=>!cloudRoom || accessPhase==='member';
  const named = () => cloudRoom ? canEdit() : !!user?.name?.trim() && !/^Участник [0-9a-f]{4}$/.test(user.name);
  function accessHint(){
    switch(accessPhase){
      case 'member':return 'Можно сохранять пометки, материалы и виды в общем проекте.';
      case 'guest':return 'Для редактирования войдите в Google с адресом, приглашённым в этот проект.';
      case 'denied':return 'У этого аккаунта есть доступ к просмотру. Попросите владельца добавить ваш адрес в проект.';
      case 'unconfigured':return 'Модель доступна для просмотра. Владелец ещё не подключил вход через Google.';
      case 'loading':return 'Проверяем доступ к проекту…';
      default:return 'Не удалось проверить доступ к проекту. Проверьте соединение и повторите попытку.';
    }
  }
  function clearRemote(){
    pendingPose=null;clearTimeout(poseTimer);poseTimer=0;lastApplied='';
    connected=false;state=emptyState();view().setCameraControl(true);
    window.RamenkiMarkup?.resetRemote();
    event('state',{...state,user:null,reset:true});
  }
  function setPhase(next){
    if(next!=='member' && isAdmin){
      isAdmin=false;
      resetMembers();
      if(el('members-dialog').open)el('members-dialog').close();
    }
    if(next===accessPhase){renderRoom();return;}
    accessPhase=next;
    if(!canEdit() && (connected || state.version>=0))clearRemote();
    renderRoom();event('access',{canEdit:canEdit()});
  }
  async function checkAccess(account){
    const epoch=++identityEpoch;
    user=account;clearRemote();
    if(!account){setPhase(cloud?.configured?'guest':'unconfigured');return;}
    setPhase('loading');
    try{
      const permission=await cloud.access(id);
      if(epoch!==identityEpoch)return;
      if(!permission.canEdit || permission.user?.id!==account.id){setPhase('denied');return;}
      const result=await cloud.state(id,-1);
      if(epoch!==identityEpoch)return;
      if(result?.user?.id!==account.id){setPhase('error');return;}
      isAdmin=permission.isAdmin===true;
      setPhase('member');apply(result);
    }catch(error){if(epoch===identityEpoch)cloudFailure(error);}
  }
  function cloudFailure(error){
    ++identityEpoch;
    if(error.status===401 && !cloud?.getUser()){user=null;setPhase('guest');}
    else setPhase(error.status===403?'denied':'error');
  }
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
    state = {...state,...next,camera:cam || {},unchanged:!newContent};
    if(next.user)user=cloudRoom?{...user,...next.user}:next.user;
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
    const epoch=identityEpoch;
    const run = async () => {
      if(cloudRoom){
        if(epoch!==identityEpoch || !canEdit())throw new Error(accessHint());
        try{
          const data=await cloud.action(id,{...body,since:state.version});
          if(epoch!==identityEpoch || !canEdit())throw new Error('Участник проекта изменился.');
          apply(data);return state;
        }catch(error){
          if(epoch===identityEpoch && [401,403].includes(error.status)){
            // A rejected operation (e.g. deleting someone else's note) need not revoke membership.
            await checkAccess(cloud.getUser());
            if(!canEdit())throw new Error(accessHint());
          }
          throw error;
        }
      }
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
    const epoch=identityEpoch;
    try {
      if(cloudRoom){
        if(!canEdit() || !cloud?.configured)return;
        const data=await cloud.state(id,state.version);
        if(epoch===identityEpoch && canEdit())apply(data);
        return;
      }
      if(!user){const data=await api('/api/session');user=data.user;origins=data.lanUrls||[];}
      apply(await api(base+'state?since='+state.version));
    } catch(e) {
      if(cloudRoom){if(epoch===identityEpoch)cloudFailure(e);}
      else {if(connected || state.version<0){el('people-label').textContent='Нет связи';}connected=false;}
    }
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
    if(!shared||!user||!canEdit()||state.camera.ownerId!==user.id)return;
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
    if(cloudRoom){renderRoom();show(el('people-dialog'));return Promise.resolve(canEdit());}
    const dlg=el('identity-dialog'), field=dlg.querySelector('input');
    if(!dlg.open){field.value=named()?user.name:'';el('identity-status').textContent='';show(dlg);field.focus();}
    return new Promise(resolve=>dlg.addEventListener('close',()=>resolve(named()),{once:true}));
  }
  function renderRoom() {
    const people=shared ? state.presence : [user];
    const accountLabel=canEdit()?('В проекте · '+people.length):accessPhase==='guest'?'Войти':'Доступ';
    el('people-label').textContent=cloudRoom?accountLabel:online?('В проекте · '+people.length):'Локально';
    el('people-button').dataset.live=String(shared && connected);
    if(cloudRoom){
      el('people-button').setAttribute('aria-label',accessPhase==='guest'?'Войти через Google':'Аккаунт и доступ к проекту');
      el('account-status').textContent=accessHint();
      el('account-name').textContent=user?.email || user?.name || '';
      el('google-login').hidden=!cloud?.configured||!!user||accessPhase==='loading';
      el('google-logout').hidden=!user;
      el('manage-members').hidden=!isAdmin || !canEdit();
      el('access-retry').hidden=!['denied','error'].includes(accessPhase);
      el('people-list').hidden=!canEdit();
    }
    const current=online?state.project:bundle;
    if(current){el('project-name').textContent=current.name;el('file-name').textContent=window.RAMENKI_MODEL?.metadata?.sourceFile||current.sourceFile;document.title=current.name+' · ProVision';}
    const owner=state.camera?.ownerId;
    const b=el('camera-control'); b.hidden=!shared||!user||!canEdit();
    b.textContent=owner===user?.id?'Завершить показ':owner?'Перехватить камеру':'Вести показ';
    b.title=owner?'Камерой управляет '+(state.camera.ownerName||'участник'):'Передавать ваш ракурс всем в проекте';
    b.setAttribute('aria-pressed',String(!!owner&&owner===user?.id));
    const list=el('people-list');list.replaceChildren();
    people.forEach(p=>{const li=document.createElement('li');li.textContent=(p?.name||'Локальный автор')+(p?.id===user?.id?' · вы':'')+(owner&&owner===p?.id?' · ведёт показ':'');list.append(li);});
    const link=inviteURL();el('share-link').value=link;el('share-button').disabled=!link;
    const hint=el('network-hint');
    hint.textContent=cloudRoom?'По ссылке любой может посмотреть модель.':!online
      ?(isFile?'Пометки, материалы и камеры сохраняются в этом браузере. Для совместной работы запустите сервер ProVision.':'Ссылка открывает модель. Ваши пометки, материалы и камеры сохраняются в этом браузере.')
      :/^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(link).hostname)?'Этот адрес доступен на текущем компьютере. Откройте сервер по сетевому адресу, чтобы пригласить коллег.':(link.startsWith('http://')?'Откройте ссылку на устройстве с доступом к сети сервера.':'');
    if(!shared&&roomURL){const link=document.createElement('a');link.href=roomURL;link.textContent='Открыть совместный проект';hint.append(' ',link);}
  }
  function resetMembers() {
    ++membersRequest;
    revokeEmail='';
    el('invite-member').reset();
    el('project-members').replaceChildren();
    el('revoke-prompt').hidden=true;
    el('revoke-question').textContent='';
    el('members-status').textContent='';
    el('members-retry').hidden=true;
  }

  function renderMembers(members) {
    const list=el('project-members');
    list.replaceChildren();
    for(const member of members){
      const row=document.createElement('li');
      const info=document.createElement('div');
      const status=document.createElement('small');
      status.textContent=member.isAdmin ? 'Администратор' : member.accepted ? 'Редактор' : 'Ожидает первого входа';
      info.append(member.email,status);
      row.append(info);
      if(!member.isAdmin){
        const button=document.createElement('button');
        button.type='button';
        button.className='member-revoke';
        button.textContent='Отозвать';
        button.setAttribute('aria-label','Отозвать доступ для '+member.email);
        button.onclick=()=>{
          revokeEmail=member.email;
          el('revoke-question').textContent='Отозвать доступ к проекту для '+member.email+'?';
          el('revoke-prompt').hidden=false;
          el('revoke-cancel').focus();
        };
        row.append(button);
      }
      list.append(row);
    }
  }

  async function updateMembers(action='list', email=null) {
    const dialog=el('members-dialog');
    if(!isAdmin || !canEdit() || !dialog.open)return;
    const request=++membersRequest, epoch=identityEpoch;
    const current=()=>request===membersRequest && epoch===identityEpoch && isAdmin && dialog.open;
    const controls=()=>dialog.querySelectorAll('input,button:not([data-close])');
    for(const control of controls())control.disabled=true;
    el('members-retry').hidden=true;
    el('revoke-prompt').hidden=true;
    el('revoke-question').textContent='';
    revokeEmail='';
    const status=el('members-status');
    status.textContent=action==='list'?'Загружаем участников…':'Сохраняем изменения…';
    // A reopened panel must read the result of any mutation still in flight.
    const result=membersQueue.then(()=>current()?cloud.members(id,action,email):null);
    membersQueue=result.catch(()=>{});
    try{
      const data=await result;
      if(!current())return;
      renderMembers(data.members);
      status.textContent='';
      if(action==='invite'){
        el('invite-member').reset();
        status.textContent='Доступ открыт для '+email+'. Передайте коллеге ссылку на модель.';
      }else if(action==='revoke'){
        status.textContent='Доступ отозван для '+email+'.';
      }
    }catch(error){
      if(!current())return;
      if([401,403].includes(error.status)){
        await checkAccess(cloud.getUser());
        return;
      }
      el('project-members').replaceChildren();
      status.textContent=error.status===400 ? 'Проверьте адрес Google-аккаунта.' : 'Не удалось обновить участников. Проверьте список перед повторной попыткой.';
      el('members-retry').hidden=false;
    }finally{
      if(current()){
        for(const control of controls())control.disabled=false;
        if(action!=='list')el('member-email').focus();
      }
    }
  }

  function wireMembers() {
    const dialog=el('members-dialog');
    el('manage-members').onclick=()=>{
      if(!isAdmin || !canEdit())return;
      resetMembers();
      show(dialog);
      void updateMembers();
    };
    dialog.addEventListener('close',()=>{if(!dialog.open)resetMembers();});
    el('invite-member').onsubmit=e=>{
      e.preventDefault();
      const email=el('member-email').value.trim().toLowerCase();
      if(email)void updateMembers('invite',email);
    };
    el('revoke-cancel').onclick=()=>{
      revokeEmail='';
      el('revoke-prompt').hidden=true;
      el('revoke-question').textContent='';
      el('member-email').focus();
    };
    el('revoke-confirm').onclick=()=>{if(revokeEmail)void updateMembers('revoke',revokeEmail);};
    el('members-retry').onclick=()=>void updateMembers();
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
    if(cloudRoom){
      wireMembers();
      el('account-privacy').hidden=false;
      el('google-account').hidden=false;el('rename-user').hidden=true;
      el('people-button').title='Аккаунт и доступ к проекту';
      el('people-dialog').querySelector('h2').textContent='Доступ к проекту';
      el('people-dialog').querySelector('label[for="share-link"]').textContent='Ссылка на модель';
      el('projects-button').title='Открыть модель';
      const accountAction=(button,fn)=>{button.onclick=async()=>{
        button.disabled=true;
        try{await fn();}catch(error){el('account-status').textContent=error.message || 'Не удалось выполнить вход.';}
        finally{button.disabled=false;}
      };};
      accountAction(el('google-login'),()=>cloud.signIn());
      accountAction(el('google-logout'),async()=>{await cloud.signOut();if(user)await checkAccess(null);});
      accountAction(el('access-retry'),async()=>{await checkAccess(await cloud.start());});
    }else if(!online){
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
      e.preventDefault();if(cloudRoom)return;const field=e.currentTarget.elements.name;const name=field.value.trim();if(!name)return;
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
  window.ProVisionRoom={online:shared,cloudRoom,id,get user(){return user;},get state(){return state;},getState:()=>state,canEdit,named,askName,action,inviteURL,
    async start(){if(started)return;started=true;wire();renderRoom();
      if(cloudRoom){
        addEventListener('provision-auth-change',e=>{if((e.detail?.id||null)!==(user?.id||null))void checkAccess(e.detail);});
        if(!cloud?.configured){setPhase('unconfigured');return;}
        const epoch=identityEpoch;
        try{const account=await cloud.start();if(epoch===identityEpoch)await checkAccess(account);}
        catch(error){if(epoch===identityEpoch)cloudFailure(error);}
        setInterval(()=>{if(!document.hidden)void poll();},2500);
        document.addEventListener('visibilitychange',()=>{if(!document.hidden)void poll();});
        addEventListener('online',()=>{if(accessPhase==='error' && user)void checkAccess(cloud.getUser());});
      }else if(online){await poll();setInterval(poll,1800);}else{event('state',state);}
    }};
})();
