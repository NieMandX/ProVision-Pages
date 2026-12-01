// Interior cards for the two modelled Ramenki towers. All dimensions in metres.
(() => {
  "use strict";
  const recess = .20;
  const roomWidth = 4.25;
  const materialId = 7300;
  const textureURL = window.ProVisionRoad5Offline?.interiors || new URL("ramenki-road5-interiors.jpg",document.currentScript.src).href;
  const atlasRows = [0,276,539,807,1024];

  function unpack(value, Type) {
    if (value instanceof Type) return value;
    if (ArrayBuffer.isView(value) || Array.isArray(value)) return new Type(value);
    if (typeof Uint8Array.fromBase64 === "function") return new Type(Uint8Array.fromBase64(value).buffer);
    const raw=atob(value), bytes=new Uint8Array(raw.length);
    for (let i=0;i<raw.length;i++) bytes[i]=raw.charCodeAt(i);
    return new Type(bytes.buffer);
  }

  // The FBX contains the bottom and top faces of each actual slab, including
  // the change in storey height at the setback. The occupied space lies between slabs.
  function roomsByStorey(mesh) {
    const p=unpack(mesh.positions,Float32Array), ix=unpack(mesh.indices,Uint32Array), elevations=new Set();
    for (let i=1;i<p.length;i+=3) elevations.add(Math.round(p[i]*1000)/1000);
    const slabs=[];
    for (const y of [...elevations].sort((a,b)=>a-b)) {
      const last=slabs[slabs.length-1];
      if (last && y-last[0]<.35) last[1]=y;
      else slabs.push([y,y]);
    }
    const rooms=slabs.slice(1).map((next,i)=>({floor:slabs[i][1],ceiling:next[0],plan:[]}));
    const byHeight=new Map(rooms.map(room=>[room.floor,room.plan]));
    for(let i=0;i<ix.length;i+=3){
      const a=3*ix[i],b=3*ix[i+1],c=3*ix[i+2];
      if(Math.abs(p[a+1]-p[b+1])>.001 || Math.abs(p[a+1]-p[c+1])>.001)continue;
      const plan=byHeight.get(Math.round(p[a+1]*1000)/1000);
      if(!plan)continue;
      const ax=p[a],az=p[a+2],ux=p[b]-ax,uz=p[b+2]-az,vx=p[c]-ax,vz=p[c+2]-az;
      const det=ux*vz-uz*vx;
      if(Math.abs(det)>1e-8)plan.push({ax,az,ux,uz,vx,vz,det});
    }
    return rooms;
  }

  function insideSlab(plan,x,z) {
    for(const {ax,az,ux,uz,vx,vz,det} of plan){
      const dx=x-ax,dz=z-az;
      const u=(dx*vz-dz*vx)/det,v=(dz*ux-dx*uz)/det;
      if(u>=-1e-6 && v>=-1e-6 && u+v<=1.000001)return true;
    }
    return false;
  }

  function mixBits(value) {
    value=Math.imul(value^(value>>>16),0x45d9f3b);
    value=Math.imul(value^(value>>>16),0x45d9f3b);
    return (value^(value>>>16))>>>0;
  }
  function roomTile(seed,column,storey) {
    const floorSeed=mixBits(seed+storey*913);
    const room=mixBits(floorSeed+column*8191);
    // Some floors have several neighbours home while others are almost dark.
    const occupied=.09+.26*((floorSeed&255)/255);
    const occupancy=(room>>>8)/16777216;
    if (occupancy<occupied) return room%8;
    if (occupancy<occupied+.09) return 8+room%4;
    return 12+room%4;
  }

  function addRoom(out,wall,left,right,bottom,top,column,storey,seed) {
    const {nx,nz,depth,paneLeft,paneRight}=wall, tile=roomTile(seed,column,storey), row=Math.floor(tile/4);
    const u0=((tile%4)*384+3)/1536, uw=378/1536;
    const v0=1-(atlasRows[row+1]-3)/1024, v1=1-(atlasRows[row]+3)/1024;
    const uLeft=u0+uw*(left/roomWidth-column), uRight=u0+uw*(right/roomWidth-column);
    const first=out.positions.length/3, d=depth-recess;
    // Tangent (nz,0,-nx) points to the right as seen from outside.
    const lx=nx*d+nz*left, lz=nz*d-nx*left;
    const rx=nx*d+nz*right, rz=nz*d-nx*right;
    out.positions.push(lx,bottom,lz, rx,bottom,rz, rx,top,rz, lx,top,lz);
    for (let i=0;i<4;i++) out.normals.push(nx,0,nz);
    out.uvs.push(uLeft,v0, uRight,v0, uRight,v1, uLeft,v1);
    // At P + recess * N these distances locate the projected vertex inside
    // its actual glass opening. Texture seams inside one pane are not jambs.
    const h=top-bottom;
    out.apertures.push(left-paneLeft,paneRight-left,0,h, right-paneLeft,paneRight-right,0,h,
      right-paneLeft,paneRight-right,h,0, left-paneLeft,paneRight-left,h,0);
    out.indices.push(first,first+1,first+2,first,first+2,first+3);
  }

  // Match the triangles along their shared diagonal. A single cut or sloping
  // face must not acquire the missing half of a rectangular opening.
  function upperGlassCorners(p,ix) {
    const corners=new Map(),vertexCount=p.length/3;
    for(let i=0;i<ix.length;i+=3){
      const ids=[ix[i],ix[i+1],ix[i+2]],ys=ids.map(v=>p[3*v+1]);
      const low=Math.min(...ys),high=Math.max(...ys);
      if(high-low<2)continue;
      const tops=ids.filter(v=>high-p[3*v+1]<.002);
      if(tops.length!==2)continue;
      const lower=ids[ys.indexOf(low)],a=lower*3,b=tops[0]*3,c=tops[1]*3;
      const distB=Math.hypot(p[a]-p[b],p[a+2]-p[b+2]),distC=Math.hypot(p[a]-p[c],p[a+2]-p[c+2]);
      if(Math.min(distB,distC)>.002 || Math.max(distB,distC)<.45)continue;
      const diagonal=distB>distC?tops[0]:tops[1];
      corners.set(lower*vertexCount+diagonal,distB>distC?tops[1]:tops[0]);
    }
    return corners;
  }

  function addGlazing(out,mesh,floors,towerSeed) {
    const p=unpack(mesh.positions,Float32Array), ix=unpack(mesh.indices,Uint32Array);
    const upper=upperGlassCorners(p,ix),vertexCount=p.length/3;
    for (let i=0;i<ix.length;i+=3) {
      const a=ix[i]*3, b=ix[i+1]*3, c=ix[i+2]*3;
      const ay=p[a+1], by=p[b+1], cy=p[c+1];
      const low=Math.min(ay,by,cy), high=Math.max(ay,by,cy);
      if (high-low<2 || Number(ay-low<.002)+Number(by-low<.002)+Number(cy-low<.002)!==2) continue;
      const abx=p[b]-p[a], aby=by-ay, abz=p[b+2]-p[a+2];
      const acx=p[c]-p[a], acy=cy-ay, acz=p[c+2]-p[a+2];
      const dx=aby*acz-abz*acy, dz=abx*acy-aby*acx;
      const length=Math.hypot(dx,dz);
      if (length<.45*(high-low) || Math.abs(abz*acx-abx*acz)>.01*length) continue;
      const nx=dx/length, nz=dz/length;
      const peak=ay===high?a:by===high?b:c;
      const lo1=peak===a?b:a,lo2=peak===c?b:c;
      const d1=Math.hypot(p[peak]-p[lo1],p[peak+2]-p[lo1+2]);
      const d2=Math.hypot(p[peak]-p[lo2],p[peak+2]-p[lo2+2]);
      if(Math.min(d1,d2)>.002)continue;
      const diagonal=d1>d2?lo1:lo2;
      const otherTop=upper.get((diagonal/3)*vertexCount+peak/3);
      if(otherTop===undefined || Math.abs(p[otherTop*3+1]-high)>.002)continue;
      const t1=nz*p[lo1]-nx*p[lo1+2],t2=nz*p[lo2]-nx*p[lo2+2];
      const left=Math.min(t1,t2),right=Math.max(t1,t2);
      const wall={nx,nz,depth:nx*p[a]+nz*p[a+2],paneLeft:left,paneRight:right};
      const x=(p[lo1]+p[lo2])*.5,z=(p[lo1+2]+p[lo2+2])*.5;
      // Check the slab halfway up this sheet. On a setback the facade nearer
      // the centre can still be exterior. The two samples also reject the
      // reverse side of the glass solid and its narrow mitred return faces.
      const mid=(low+high)*.5;
      const plan=(floors.find(room=>room.ceiling>=mid) || floors[floors.length-1])?.plan;
      if(!plan || !insideSlab(plan,x-nx*.35,z-nz*.35) || insideSlab(plan,x+nx*.35,z+nz*.35))continue;
      const wallSeed=towerSeed+Math.round(Math.atan2(nz,nx)*100)*157;
      for (let storey=0;storey<floors.length;storey++) {
        const {floor,ceiling}=floors[storey];
        const bottom=Math.max(low,floor),top=Math.min(high,ceiling);
        if (top-bottom<.5 || ceiling-floor>5.5) continue;
        const first=Math.floor(left/roomWidth), last=Math.ceil(right/roomWidth)-1;
        for (let column=first;column<=last;column++) {
          const l=Math.max(left,column*roomWidth),r=Math.min(right,(column+1)*roomWidth);
          if (r-l>.01) addRoom(out,wall,l,r,bottom,top,column,storey,wallSeed);
        }
      }
    }
  }

  function create(data) {
    const meshes=[];
    for (const group of ["tall","short"]) {
      const parts=data.meshes.filter(mesh=>mesh.group===group);
      const floorsMesh=parts.find(mesh=>mesh.name?.endsWith("_Floorplates"));
      const curtain=parts.find(mesh=>mesh.name?.endsWith("_Curtain_Glass"));
      if (!floorsMesh || !curtain) continue;
      const floors=roomsByStorey(floorsMesh);
      const out={positions:[],normals:[],uvs:[],apertures:[],indices:[]};
      for (const mesh of parts) {
        if (!/_(Curtain_Glass|2F_Window_Glass|Recess_Glass)$/.test(mesh.name)) continue;
        addGlazing(out,mesh,floors,group==="tall"?103:197);
      }
      if (!out.indices.length) continue;
      meshes.push({name:"Road5_Interiors_"+group,group,road5Context:true,material:materialId,
        positions:new Float32Array(out.positions),normals:new Float32Array(out.normals),
        uvs:new Float32Array(out.uvs),apertures:new Float32Array(out.apertures),indices:new Uint32Array(out.indices)});
    }
    const materials=meshes.length?[{id:materialId,name:"Вечерние интерьеры",role:"paint",
      unlit:true,color:[1,1,1],roughness:1,metalness:0,alphaMode:"opaque",opacity:1,
      texture:textureURL,textureName:"Вечерние комнаты"}]:[];
    return {materials,meshes};
  }
  window.ProVisionRoad5Interiors=Object.freeze({create});
})();
