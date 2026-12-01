(() => {
  'use strict';
  const script = document.currentScript;
  const config = script.dataset;
  const baseURL = new URL('../',script.src);
  const release = new URL(script.src).searchParams.get('v');
  const isFile = location.protocol === 'file:';
  const isPages = /(^|\.)github\.io$/i.test(location.hostname);
  const cloudRoom = !isFile && (isPages || config.mode === 'cloud');
  const online = /^https?:$/.test(location.protocol) && !cloudRoom && config.mode !== 'static';
  const validId = id => /^[a-z0-9_-]{1,70}$/.test(id);
  const bundle = {id:config.project||'ramenki',name:config.projectName||'Раменки',sourceFile:config.sourceFile||'model.fbx'};
  const requested = new URLSearchParams(location.search).get('p') || bundle.id;
  const id = online ? requested : bundle.id;
  const projectURL = (projectId,origin) => {
    const url=new URL(baseURL.href);
    if(origin){const external=new URL(origin);url.protocol=external.protocol;url.host=external.host;}
    if(isFile)url.pathname+= 'index.html';
    url.searchParams.set('p',projectId);
    return url.href;
  };
  const storageScope = encodeURIComponent(baseURL.pathname)+':'+id;
  // The file edition predates scoped keys. Pages publications never adopt another site's local edits.
  function readLocal(key,oldFileKey) {
    const value=localStorage.getItem(key);
    if(value!==null||!isFile||bundle.id!=='ramenki'||!oldFileKey)return value;
    const old=localStorage.getItem(oldFileKey);
    if(old!==null)localStorage.setItem(key,old);
    return old;
  }
  let roomURL=null;
  if(config.roomUrl)try{
    const url=new URL(config.roomUrl);if(url.protocol==='https:'&&!url.username&&!url.password)roomURL=url.href;
  }catch{}
  window.ProVisionRuntime=Object.freeze({online,cloudRoom,shared:online||cloudRoom,isFile,bundle,id,baseURL:baseURL.href,projectURL,storageScope,readLocal,roomURL});
  window.provisionProjectId=id;
  const scene=online?'api/project/'+id+'/scene.js':'assets/scene.js';
  function load(src,ordered=false) {
    return new Promise((resolve,reject) => {
      const script = document.createElement('script');
      if(ordered)script.async=false;
      const url=new URL(src,baseURL);
      if(release && src.startsWith('assets/'))url.searchParams.set('v',release);
      script.src=url.href;
      script.onload = resolve;
      script.onerror = () => reject(new Error('Не удалось загрузить ' + src));
      document.head.append(script);
    });
  }
  async function loadProject() {
    await load(scene);
    const parts=window.ProVisionModelParts;
    if(parts){
      await Promise.all(parts.files.map(src=>load(src)));
      await parts.finish();
    }
    const ramenkiHash='4568d3380db1d88df495d621df3dcae1904ceee9161e4a2c5551279652fdb901';
    const lighting=[];
    const meta=window.RAMENKI_MODEL?.metadata;
    if(meta?.sourceSHA256==='4badb3d999cd0206196f08617804687755f75216c6a9e1d55b7b1326e9189101'){
      lighting.push(load('assets/ramenki-ambient.js').catch(()=>{}));
      if(id==='ramenki'){
        // A file:// JPEG has an opaque origin in Chrome and cannot be uploaded to a GPU.
        if(isFile)await load('assets/ramenki-road5-offline.js');
        lighting.push(load('assets/ramenki-road5-interiors.js'));
      }
    }
    if(meta?.reflectionProbes || meta?.sourceSHA256===ramenkiHash){
      lighting.push(load('assets/reflection-probes.js').catch(()=>{}));
    }
    await Promise.all(lighting);
  }
  async function start() {
    if(!validId(bundle.id)||!validId(requested))throw new Error('Некорректная ссылка на проект.');
    if(!online&&requested!==bundle.id)throw new Error('В этой версии доступен проект «'+bundle.name+'».');
    await Promise.all([loadProject(), load('assets/hosek-rgb-data.js'), load('assets/sky.js'), load('assets/hdri.js'), load('assets/atmosphere.js'),
      load('assets/surface.js'), load('assets/measure-math.js'), load('assets/webgpu.js').catch(()=>{})]);
    // Fetch the UI in parallel. Classic scripts with async=false execute in attachment order.
    const modules=['viewer','room','pbr-store','markup','light-gizmo','pbr-editor','inspector','app'];
    await Promise.all(modules.map(name=>load('assets/'+name+'.js',true)));
    window.ProVisionRoom.start();
  }
  start().catch(error => {
    const box = document.getElementById('stage-state');
    box.hidden = false;
    box.textContent = error.message + '. ';
    const back=document.createElement('a');back.href=projectURL(bundle.id);back.textContent='Открыть «'+bundle.name+'»';box.append(back);
  });
})();
