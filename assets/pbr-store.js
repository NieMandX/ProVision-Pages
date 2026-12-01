// Project documents refer to immutable image files. No binary data goes through room polling.
(() => {
  'use strict';
  const {id, storageScope, baseURL, shared, online, cloudRoom} = window.ProVisionRuntime;
  const room = window.ProVisionRoom;
  const cloud = window.ProVisionCloud;
  const empty = () => ({version: 0, materials: {}, assignments: {}, environment: null, fog: null, lights: {}, interiorGlow:1});
  const assetPattern = /^[0-9a-f]{32}\.(jpg|png|webp|hdr|exr)$/;
  const listeners = new Set();
  let doc = empty(), epoch = 0, lastRoomVersion = -1, dbPromise;
  let channel;
  if (!shared && typeof BroadcastChannel !== 'undefined') {
    try { channel = new BroadcastChannel('provision-pbr:' + storageScope); } catch {}
  }
  const mime = {jpg:'image/jpeg',png:'image/png',webp:'image/webp',hdr:'application/octet-stream',exr:'application/octet-stream'};
  const maxBytes = 48 * 1024 * 1024;
  const copy = value => JSON.parse(JSON.stringify(value));
  const validNumber = (x,lo,hi) => Number.isFinite(x) && x >= lo && x <= hi;
  const validId = x => Number.isSafeInteger(x) && x >= 100000000;
  const validName = x => typeof x === 'string' && x.trim().length > 0 && x.length <= 160;
  const validColor = x => typeof x === 'string' && /^#[a-f0-9]{6}$/i.test(x);
  const validAsset = x => typeof x === 'string' && assetPattern.test(x);
  const lightFields = new Set(['name','position','color','intensity','range','type','direction','angle','volume','radius']);
  const materialFields = new Set(['name','color','maps','roughness','metalness','opacity','ior','uvScale','normalScale',
    'clearcoat','clearcoatRoughness','thickness','attenuationColor','attenuationDistance']);
  const ensure = ok => {if (!ok) throw new Error('Проверьте параметры материала или освещения.');};
  function validate(op) {
    ensure(op && typeof op === 'object' && JSON.stringify(op).length <= 16384);
    if (op.kind === 'material') {
      const m = op.material;
      ensure(m && validId(m.id) && validName(m.name) && ['glass','metal','stone','water','paint','wood'].includes(m.kind) && validColor(m.color));
      ensure(Object.keys(m).every(key=>key==='id'||key==='kind'||materialFields.has(key)));
      ensure(m.attenuationColor===undefined||validColor(m.attenuationColor));
      ensure(m.maps && typeof m.maps === 'object' && !Array.isArray(m.maps));
      for (const [k,v] of Object.entries(m.maps)) ensure(['baseColor','normal','roughness','metalness'].includes(k) && validAsset(v) && !/\.(hdr|exr)$/.test(v));
      for (const [k,lo,hi] of [['roughness',0,1],['metalness',0,1],['opacity',0,1],['ior',1,3],['uvScale',0.001,10000],['normalScale',0,20],
        ['clearcoat',0,1],['clearcoatRoughness',0,1],['thickness',0,2],['attenuationDistance',.001,10000]]) {
        if (m[k] !== undefined) ensure(validNumber(m[k],lo,hi));
      }
    } else if (op.kind === 'material-patch') {
      ensure(validId(op.id) && op.patch && typeof op.patch==='object' && !Array.isArray(op.patch));
      const keys=Object.keys(op.patch);
      ensure(keys.length>0&&keys.every(key=>materialFields.has(key)));
    } else if (op.kind === 'assign') {
      ensure(Number.isSafeInteger(op.meshIndex) && op.meshIndex >= 0);
      ensure(op.materialId === null || (Number.isSafeInteger(op.materialId) && op.materialId >= 0));
    } else if (op.kind === 'environment') {
      const e = op.environment;
      ensure(e === null || (e && validAsset(e.asset) && /\.(hdr|exr)$/.test(e.asset) &&
        Number.isFinite(e.exposure) && Number.isFinite(e.rotation) && (e.name === undefined || validName(e.name))));
    } else if (op.kind === 'fog') {
      const f=op.fog;
      if (f !== null) {
        ensure(f && validColor(f.color) && validNumber(f.density,0,1) &&
          Object.keys(f).every(k=>['color','density','enabled','height','variation','anisotropy','type','noiseType','noiseScale'].includes(k)));
        ensure(f.type === undefined || ['layered','uniform','patchy','bands'].includes(f.type));
        ensure(f.noiseType === undefined || ['smooth','billows','cellular','streaks'].includes(f.noiseType));
        ensure(f.noiseScale === undefined || validNumber(f.noiseScale,5,2000));
        ensure(f.enabled === undefined || typeof f.enabled === 'boolean');
        ensure(f.height === undefined || validNumber(f.height,2,400));
        ensure(f.variation === undefined || validNumber(f.variation,0,1));
        ensure(f.anisotropy === undefined || validNumber(f.anisotropy,0,.85));
      }
    } else if (op.kind === 'interior-glow') {
      ensure(validNumber(op.value,0,4));
    } else if (op.kind === 'light') {
      const l = op.light;
      ensure(l && validId(l.id) && validName(l.name) && validColor(l.color) && Array.isArray(l.position) &&
        l.position.length === 3 && l.position.every(Number.isFinite) && validNumber(l.intensity,0,2000) && validNumber(l.range,0.1,2000));
      ensure(l.type === undefined || ['point','spot'].includes(l.type));
      ensure(l.angle === undefined || validNumber(l.angle,5,85));
      ensure(l.volume === undefined || validNumber(l.volume,0,1));
      ensure(l.radius === undefined || validNumber(l.radius,.01,5));
      if (l.direction !== undefined) ensure(Array.isArray(l.direction) && l.direction.length === 3 &&
        l.direction.every(v => validNumber(v,-1e9,1e9)) && l.direction.some(v => v !== 0));
    } else if (op.kind === 'light-patch') {
      ensure(validId(op.id) && op.patch && typeof op.patch === 'object' && !Array.isArray(op.patch));
      const keys = Object.keys(op.patch);
      ensure(keys.length > 0 && keys.every(k => lightFields.has(k)));
    } else if (op.kind === 'light-delete') ensure(validId(op.id));
    else ensure(false);
  }
  function apply(doc, op) {
    if (op.kind === 'material') doc.materials[op.material.id] = op.material;
    if (op.kind === 'material-patch') {
      const current=doc.materials[op.id];ensure(current);
      const material={...current,...op.patch};validate({kind:'material',material});
      doc.materials[op.id]=material;
    }
    if (op.kind === 'assign') {
      if (op.materialId === null) delete doc.assignments[op.meshIndex];
      else {
        ensure(!validId(op.materialId) || doc.materials[op.materialId]); doc.assignments[op.meshIndex] = op.materialId;
      }
    }
    if (op.kind === 'environment') doc.environment = op.environment;
    if (op.kind === 'fog') doc.fog = op.fog;
    if (op.kind === 'interior-glow') doc.interiorGlow = op.value;
    if (op.kind === 'light') {
      ensure(doc.lights[op.light.id] || Object.keys(doc.lights).length < 4);
      doc.lights[op.light.id] = op.light;
    }
    if (op.kind === 'light-patch') {
      const current = doc.lights[op.id];
      if (!current) throw new Error('Источник уже удалён из проекта.');
      const light = {...current,...op.patch};
      validate({kind:'light',light});
      doc.lights[op.id] = light;
    }
    if (op.kind === 'light-delete') delete doc.lights[op.id];
    doc.version++;
    return doc;
  }
  function database() {
    if (!dbPromise) dbPromise = new Promise((resolve,reject) => {
      const request = indexedDB.open('provision-pbr:' + storageScope,1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('documents'); request.result.createObjectStore('assets');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error => { dbPromise = null; throw error; });
    return dbPromise;
  }
  async function localTransaction(stores, mode, run) {
    const db = await database();
    return new Promise((resolve,reject) => {
      const tx = db.transaction(stores,mode);
      let result, failure;
      const done = value => {result = value;};
      const fail = err => {failure = err; tx.abort();};
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure || tx.error || new Error('Не удалось сохранить данные проекта.'));
      run(tx,done,fail);
    });
  }
  async function localDocument(op) {
    return localTransaction(op ? ['documents','assets'] : ['documents'],op ? 'readwrite' : 'readonly',(tx,done,fail) => {
      const documents = tx.objectStore('documents'), read = documents.get('current');
      read.onsuccess = () => {
        try {
          const current = read.result || empty();
          if (op) {
            const maps=op.kind==='material-patch'?op.patch.maps:op.material?.maps;
            const refs = maps ? Object.values(maps) : op.environment ? [op.environment.asset] : [];
            for (const ref of new Set(refs)) {
              const found = tx.objectStore('assets').getKey(ref);
              found.onsuccess = () => {if (!found.result) fail(new Error('Файл недоступен в этом проекте.'));};
            }
            documents.put(apply(current,op),'current');
          }
          done(current);
        } catch (error) {fail(error);}
      };
    });
  }
  async function api(path, options) {
    const url = new URL('api/project/' + encodeURIComponent(id) + '/' + path,baseURL);
    const res = await fetch(url,{credentials:'same-origin',cache:'no-store',...options});
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(error.error || 'Не удалось прочитать или сохранить данные проекта.');
    }
    return res;
  }
  async function checkWrite() {
    if (cloudRoom && !room.canEdit()) throw new Error('Для редактирования нужен доступ к проекту.');
    if (online && !room.named() && !await room.askName()) throw new Error('Для сохранения укажите имя участника.');
  }
  function publish(value, requestEpoch) {
    if (epoch === requestEpoch && value && !value.unchanged && value.version >= doc.version) {
      const changed = value.version !== doc.version;
      doc = {interiorGlow:1,...value};
      if (changed) for (const listener of listeners) listener(copy(doc));
    }
    return copy(doc);
  }
  async function read() {
    const at = epoch;
    if ((cloudRoom && !room.canEdit()) || (online && !room.user)) return copy(doc);
    const value = cloudRoom ? await cloud.pbr(id,null,doc.version) :
      online ? await (await api('pbr?since=' + doc.version)).json() : await localDocument();
    return publish(value,at);
  }
  async function write(op) {
    await checkWrite(); validate(op);
    const at = epoch;
    const value = cloudRoom ? await cloud.pbr(id,op,-1) : online ? await (await api('pbr',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(op)
    })).json() : await localDocument(copy(op));
    const published = publish(value,at);
    channel?.postMessage(value.version);
    return published;
  }
  async function putAsset(file) {
    await checkWrite();
    if (!(file instanceof Blob) || file.size === 0 || file.size > maxBytes) throw new Error('Размер файла должен быть до 48 МиБ.');
    const bytes = new Uint8Array(await file.slice(0,16).arrayBuffer());
    const h = String.fromCharCode(...bytes);
    let ext;
    if (h.startsWith('#?RADIANCE') || h.startsWith('#?RGBE')) ext='hdr';
    else if (bytes[0]===0x76 && bytes[1]===0x2f && bytes[2]===0x31 && bytes[3]===1) ext='exr';
    else if (h.startsWith('\x89PNG\r\n\x1a\n')) ext='png';
    else if (h.startsWith('\xff\xd8\xff')) ext='jpg';
    else if (h.startsWith('RIFF') && h.slice(8,12)==='WEBP') ext='webp';
    else throw new Error('Неподдерживаемый формат файла.');
    const key = Array.from(crypto.getRandomValues(new Uint8Array(16)),b => b.toString(16).padStart(2,'0')).join('') + '.' + ext;
    const blob = file.slice(0,file.size,mime[ext]);
    if (cloudRoom) await cloud.putPbrAsset(id,key,blob);
    else if (online) await api('pbr-assets/' + key,{method:'POST',body:blob});
    else await localTransaction(['assets'],'readwrite',tx => tx.objectStore('assets').add(blob,key));
    return key;
  }
  async function getAsset(key) {
    if (!validAsset(key)) throw new Error('Недопустимый идентификатор файла.');
    const at = epoch;
    if (cloudRoom && !room.canEdit()) throw new Error('Войдите в проект для доступа к файлу.');
    const blob = cloudRoom ? await cloud.getPbrAsset(id,key) : online ? await (await api('pbr-assets/' + key)).blob() :
      await localTransaction(['assets'],'readonly',(tx,done) => {
        const request=tx.objectStore('assets').get(key); request.onsuccess=() => done(request.result);
      });
    if (!blob || at !== epoch) throw new Error('Файл недоступен в этом проекте.');
    return blob;
  }
  let retryAfter = 0;
  const refresh = () => {
    const at = epoch;
    return read().catch(error => {
      if (at !== epoch) return;
      lastRoomVersion=-1;
      retryAfter=Date.now()+10000;
      window.dispatchEvent(new CustomEvent('provision:notice',{detail:error.message}));
    });
  };
  if (channel) channel.onmessage = refresh;
  window.addEventListener('provision:state',({detail}) => {
    if (detail.reset) {
      epoch++; doc = empty(); lastRoomVersion=-1; retryAfter=0;
      for (const listener of listeners) listener(copy(doc));
    } else if (shared && detail.version !== lastRoomVersion && Date.now() >= retryAfter) {
      lastRoomVersion=detail.version;
      refresh();
    }
  });
  window.ProVisionPBRStore = Object.freeze({read,write,getAsset,putAsset,
    subscribe(listener) {listeners.add(listener); return () => listeners.delete(listener);}
  });
})();
