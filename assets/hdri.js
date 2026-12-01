// Radiance RGBE latitude/longitude environments. All filtering and lighting integration
// take place in linear radiance. Log packing keeps the GPU path available on WebGL 1.
(() => {
  "use strict";
  const maxPixels=8192*4096, maxBytes=144*1024*1024;
  const scale=Float64Array.from({length:256},(_,e)=>e?2**(e-136):0);
  let serial=0;
  function decode(input,limit=1024){
    if(!(input instanceof ArrayBuffer)&&!(input instanceof Uint8Array))throw Error("Передайте содержимое файла Radiance HDR.");
    const bytes=input instanceof Uint8Array?input:new Uint8Array(input);
    if(bytes.length>maxBytes)throw Error("Файл HDR превышает 144 МБ.");
    let at=0;
    function line(){
      const start=at;
      while(at<bytes.length&&bytes[at]!==10&&at<16384)at++;
      if(at===bytes.length||at===16384)throw Error("Повреждён заголовок Radiance HDR.");
      const text=String.fromCharCode(...bytes.subarray(start,at)).replace(/\r$/,"");at++;
      return text;
    }
    if(!/^#\?(RADIANCE|RGBE)$/.test(line()))throw Error("Выберите сферическую панораму Radiance HDR (.hdr).");
    let format="",header;
    while((header=line()))if(header.startsWith("FORMAT="))format=header.slice(7).trim();
    if(format!=="32-bit_rle_rgbe")throw Error("Требуется Radiance RGBE (32-bit_rle_rgbe).");
    const axes=/^([+-])([XY])\s+(\d+)\s+([+-])([XY])\s+(\d+)$/.exec(line().trim());
    if(!axes||axes[2]===axes[5])throw Error("Не удалось прочитать размеры HDR.");
    const rows=Number(axes[3]),cols=Number(axes[6]),horizontal=axes[5]==="X";
    const originalWidth=horizontal?cols:rows,originalHeight=horizontal?rows:cols;
    if(rows<1||cols<1||rows*cols>maxPixels||Math.abs(originalWidth/originalHeight-2)>.04)
      throw Error("Нужна сферическая HDRI 2:1, до 32 мегапикселей.");
    const width=Math.max(2,2**Math.floor(Math.log2(Math.min(originalWidth,limit)))),height=width/2;
    let linear=new Float32Array(width*height*3);
    const weights=new Float32Array(width*height),scan=new Uint8Array(cols*4);
    const xIndex=Int32Array.from({length:originalWidth},(_,i)=>Math.min(width-1,Math.floor(i*width/originalWidth)));
    const rowWeight=Float32Array.from({length:originalHeight},(_,y)=>Math.sin(Math.PI*(y+.5)/originalHeight));
    const invalid=()=>{throw Error("Поток пикселей Radiance HDR повреждён или обрезан.");};
    for(let row=0;row<rows;row++){
      if(at+4>bytes.length)invalid();
      if(cols>=8&&cols<=32767&&bytes[at]===2&&bytes[at+1]===2&&bytes[at+2]<128){
        if(bytes[at+2]*256+bytes[at+3]!==cols)invalid();
        at+=4;
        for(let ch=0;ch<4;ch++){
          let x=0;
          while(x<cols){
            const code=bytes[at++],run=code>128,count=run?code-128:code;
            if(!count||x+count>cols||at+(run?1:count)>bytes.length)invalid();
            if(run){
              const value=bytes[at++];
              for(let j=0;j<count;j++)scan[4*(x+j)+ch]=value;
            }else{
              for(let j=0;j<count;j++)scan[4*(x+j)+ch]=bytes[at++];
            }
            x+=count;
          }
        }
      }else{
        let x=0,shift=0;
        while(x<cols){
          if(at+4>bytes.length)invalid();
          const r=bytes[at++],g=bytes[at++],b=bytes[at++],e=bytes[at++];
          if(r===1&&g===1&&b===1){
            const count=e*2**shift;
            if(!x||shift>24||x+count>cols)invalid();
            for(let j=0;j<count;j++,x++)scan.copyWithin(4*x,4*x-4,4*x);
            shift+=8;
          }else{
            const i=4*x++;scan[i]=r;scan[i+1]=g;scan[i+2]=b;scan[i+3]=e;shift=0;
          }
        }
      }
      const a=(axes[2]==="Y"?axes[1]==="-":axes[1]==="+")?row:rows-row-1;
      for(let col=0;col<cols;col++){
        const b=(horizontal?axes[4]==="+":axes[4]==="-")?col:cols-col-1;
        const x=horizontal?b:a,y=horizontal?a:b,w=rowWeight[y];
        const dest=Math.floor(y*height/originalHeight)*width+xIndex[x],s=4*col;
        const multiplier=scale[scan[s+3]];
        for(let c=0;c<3;c++)linear[dest*3+c]+=Math.min(65504,(scan[s+c]+.5)*multiplier)*w;
        weights[dest]+=w;
      }
    }
    for(let i=0;i<weights.length;i++)for(let c=0;c<3;c++)linear[3*i+c]/=Math.max(1e-10,weights[i]);
    const fullResolution=linear;
    let w=width,h=height,ambient=null,keyLight;
    const mips=[];
    for(;;){
      // Integrate once per file on a bounded linear mip. Keep every reflection mip intact.
      if(keyLight===undefined&&w<=512){
        keyLight=compactSun(linear,w,h);
        if(keyLight)ambient=keyLight.ambient;
      }
      if(w<=128&&!ambient)ambient=diffuseCube(linear,w,h);
      mips.push(packMip(linear,w,h));
      if(w===1&&h===1)break;
      linear=downsample(linear,w,h);w=Math.max(1,w>>1);h=Math.max(1,h>>1);
    }
    const version="hdri-"+(++serial);
    let skyOnly=null;
    if(keyLight){
      // Preserve the full camera exposure at unit gains. A second pyramid contains only
      // the sky behind the detected disc, including its filtered contribution to rough mips.
      // The full-resolution linear input is no longer needed, so reuse it for the residual.
      const factor=width/keyLight.width;
      for(const index of keyLight.cells){
        const x0=(index%keyLight.width)*factor,y0=Math.floor(index/keyLight.width)*factor;
        for(let y=y0;y<y0+factor;y++)for(let x=x0;x<x0+factor;x++){
          const i=3*(y*width+x);
          for(let c=0;c<3;c++)fullResolution[i+c]=Math.min(fullResolution[i+c],keyLight.background[c]);
        }
      }
      linear=fullResolution;
      const residual=[];
      for(const mip of mips){
        residual.push(packMip(linear,mip.width,mip.height));
        if(mip.width>1)linear=downsample(linear,mip.width,mip.height);
      }
      skyOnly={...residual[0],mips:residual,version};
    }
    return {...mips[0],mips,skyOnly,ambient,originalWidth,originalHeight,hdri:true,version,
      sun:keyLight?.direction||[0,1,0],sunColor:keyLight?.color||[1,1,1],
      sunDiffuse:keyLight?.diffuse||0,intensity:keyLight?1:0,sunTransmission:keyLight?1:0};
  }
  const luminance=(r,g,b)=>.2126*r+.7152*g+.0722*b;

  function packMip(linear,w,h){
    const pixels=new Uint8Array(w*h*4);
    for(let i=0;i<w*h;i++){
      for(let c=0;c<3;c++)pixels[4*i+c]=Math.min(255,Math.round(Math.log2(1+32*linear[3*i+c])*255/21));
      pixels[4*i+3]=255;
    }
    return {width:w,height:h,pixels};
  }
  function downsample(linear,w,h){
    const nw=Math.max(1,w>>1),nh=Math.max(1,h>>1),small=new Float32Array(nw*nh*3);
    for(let y=0;y<nh;y++){
      const y0=Math.min(y*2,h-1),y1=Math.min(y0+1,h-1);
      const s0=Math.sin(Math.PI*(y0+.5)/h),s1=Math.sin(Math.PI*(y1+.5)/h),fraction=s0/(s0+s1);
      for(let x=0;x<nw;x++)for(let c=0;c<3;c++){
        const left=(y0*w+2*x)*3+c,right=(y1*w+2*x)*3+c;
        small[(y*nw+x)*3+c]=.5*(fraction*(linear[left]+linear[left+3])+(1-fraction)*(linear[right]+linear[right+3]));
      }
    }
    return small;
  }

  // A dominant compact high-radiance patch can cast a directional shadow. Leave broad
  // windows, several comparable lamps and low-energy highlights in the ambient cube.
  function compactSun(rgb,w,h){
    if(w<64)return null;
    const upper=h>>1,step=Math.PI/h,azStep=2*Math.PI/w;
    const solid=new Float64Array(upper),sinY=new Float64Array(upper),up=new Float64Array(upper);
    let peak=0,peakX=0,peakY=0,total=0;
    for(let y=0;y<upper;y++){
      const centre=(y+.5)*step;
      solid[y]=azStep*(Math.cos(y*step)-Math.cos((y+1)*step));
      sinY[y]=Math.sin(centre);up[y]=Math.cos(centre);
      let sum=0;
      for(let x=0;x<w;x++){
        const i=(y*w+x)*3,L=luminance(rgb[i],rgb[i+1],rgb[i+2]);sum+=L;
        if(L>peak){peak=L;peakX=x;peakY=y;}
      }
      total+=solid[y]*sum;
    }
    const mean=total/(2*Math.PI);
    if(!peak||peak<18*mean)return null;
    const sinX=new Float64Array(w),cosX=new Float64Array(w);
    for(let x=0;x<w;x++){
      const az=(x+.5)*azStep-Math.PI;
      sinX[x]=Math.sin(az);cosX[x]=Math.cos(az);
    }
    const px=sinX[peakX]*sinY[peakY],py=up[peakY],pz=cosX[peakX]*sinY[peakY];
    const rad=Math.PI/180,coreCos=Math.cos(Math.max(3.2*rad,step*1.6));
    const ringOuter=Math.cos(12*rad),ringInner=Math.cos(Math.max(5*rad,step*1.7));
    const cells=[],background=[0,0,0];
    const cutoff=Math.max(peak*.14,mean*6);
    let coreEnergy=0,otherEnergy=0,brightArea=0,ringWeight=0;
    for(let y=0;y<upper;y++){
      for(let x=0;x<w;x++){
        const index=y*w+x,i=3*index,weight=solid[y];
        const dot=sinY[y]*(sinX[x]*px+cosX[x]*pz)+up[y]*py;
        const L=luminance(rgb[i],rgb[i+1],rgb[i+2]);
        if(dot>=coreCos){
          cells.push(index);
          if(L>=cutoff){brightArea+=weight;coreEnergy+=(L-mean)*weight;}
        }else{
          if(L>=cutoff)otherEnergy+=(L-mean)*weight;
          if(dot>=ringOuter&&dot<=ringInner){
            for(let c=0;c<3;c++)background[c]+=rgb[i+c]*weight;
            ringWeight+=weight;
          }
        }
      }
    }
    if(!ringWeight||otherEnergy>.12*coreEnergy||brightArea>Math.max(.0038,4*solid[peakY]))return null;
    for(let c=0;c<3;c++)background[c]/=ringWeight;
    const local=luminance(...background);
    if(local>peak*.1)return null;
    const energy=[0,0,0],direction=[0,0,0],selected=[];
    for(const index of cells){
      const i=3*index,x=index%w,y=Math.floor(index/w);
      if(luminance(rgb[i],rgb[i+1],rgb[i+2])<=Math.max(3*local,mean*2,peak*.02))continue;
      const dr=Math.max(0,rgb[i]-background[0]),dg=Math.max(0,rgb[i+1]-background[1]),db=Math.max(0,rgb[i+2]-background[2]);
      const weight=solid[y]/Math.PI,flux=weight*luminance(dr,dg,db);
      energy[0]+=dr*weight;energy[1]+=dg*weight;energy[2]+=db*weight;
      direction[0]+=flux*sinY[y]*sinX[x];direction[1]+=flux*up[y];direction[2]+=flux*sinY[y]*cosX[x];
      selected.push(i);
    }
    if(luminance(...energy)<Math.max(.0001,.075*mean))return null;
    const diffuse=Math.max(...energy),length=Math.hypot(...direction),residual=rgb.slice();
    for(const i of selected)for(let c=0;c<3;c++)residual[i+c]=Math.min(rgb[i+c],background[c]);
    return {direction:direction.map(v=>v/length),color:energy.map(v=>v/diffuse),
      diffuse,ambient:diffuseCube(residual,w,h),width:w,cells:selected.map(i=>i/3),background};
  }
  function sunDirection(direction,rotation){
    const angle=rotation*Math.PI/180,s=Math.sin(angle),c=Math.cos(angle);
    return [c*direction[0]+s*direction[2],direction[1],c*direction[2]-s*direction[0]];
  }
  // Six hemispherical cosine integrals form a compact, rotatable ambient cube.
  function diffuseCube(rgb,w,h){
    const values=new Float64Array(18),weights=new Float64Array(6);
    for(let y=0;y<h;y++){
      const polar=(y+.5)*Math.PI/h,sin=Math.sin(polar),dy=Math.cos(polar);
      for(let x=0;x<w;x++){
        const az=((x+.5)/w-.5)*Math.PI*2,dx=sin*Math.sin(az),dz=sin*Math.cos(az);
        const dots=[dx,-dx,dy,-dy,dz,-dz],pixel=(y*w+x)*3;
        for(let k=0;k<6;k++){
          const amount=sin*Math.max(0,dots[k]);weights[k]+=amount;
          for(let c=0;c<3;c++)values[3*k+c]+=rgb[pixel+c]*amount;
        }
      }
    }
    for(let k=0;k<6;k++)for(let c=0;c<3;c++)values[3*k+c]/=weights[k]||1;
    return Float32Array.from(values);
  }
  window.ProVisionHDRI=Object.freeze({decode,sunDirection,diffuseCube});
})();
