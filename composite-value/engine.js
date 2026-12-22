importScripts('fflate.js','gdal3.js','sql-wasm.js')
const nativeFetch=self.fetch.bind(self)
self.fetch=async(url,opts)=>{
 if(String(url).endsWith('/gdal3WebAssembly.wasm')){
 const r=await nativeFetch('gdal.bin')
 return new Response(fflate.gunzipSync(new Uint8Array(await r.arrayBuffer())),{headers:{'Content-Type':'application/wasm'}})
 }
 return nativeFetch(url,opts)
}
const base=new URL('.',location.href).href
const GD=initGdalJs({path:base,useWorker:false})
let g,fs,n=0,layers={},target,sql
const next=()=>'gf'+(++n)
function check(ok,msg){if(!ok)throw Error(msg)}
function clean(path){try{fs.unlink(path)}catch{}}
async function open(path){
 const data=(await g.open(path)).datasets[0]
 check(data,'Could not open layer. Check the shapefile and its projection.')
 return data
}
async function features(ds,crs){
 const file=await g.ogr2ogr(ds,['-f','GeoJSON','-t_srs',crs,'-lco','SIGNIFICANT_FIGURES=17'],next())
 const fc=JSON.parse(new TextDecoder().decode(await g.getFileBytes(file)))
 clean(file.local)
 fc.features=fc.features.filter(f=>f.geometry&&f.geometry.coordinates?.length)
 check(fc.features.length&&fc.features.every(f=>['Polygon','MultiPolygon'].includes(f.geometry.type)),'Use a nonempty polygon shapefile.')
 return fc.features
}
async function load(key,file){
 g=await GD;fs=g.Module.FS
 const files=fflate.unzipSync(new Uint8Array(await file.arrayBuffer()),{filter:f=>!f.name.includes('__MACOSX')&&/\.(shp|dbf|shx|prj|cpg)$/i.test(f.name)})
 const names=Object.keys(files),shps=names.filter(x=>/\.shp$/i.test(x))
 check(shps.length===1,'Include exactly one shapefile per ZIP.')
 const root=shps[0].slice(0,-4).toLowerCase(),dest='/output/'+next()
 for(const ext of ['shp','shx','dbf','prj','cpg']){
 const name=names.find(x=>x.toLowerCase()===root+'.'+ext)
 check(name||ext==='cpg','Missing .'+ext+' file in '+file.name)
 if(name)fs.writeFile(dest+'.'+ext,files[name])
 }
 const ds=await open(dest+'.shp')
 const info=(await g.ogrinfo(ds,['-so'])).layers[0]
 const wkt=info.geometryFields[0].coordinateSystem?.wkt
 check(wkt,'No readable CRS. Check the .prj file.')
 const projected=/^PROJ(CRS|CS)/i.test(wkt)
 const units=Array.from(wkt.matchAll(/LENGTHUNIT\["([^"]+)"/g)).pop()?.[1]||'map units'
 const preview=await features(ds,'EPSG:4326')
 layers[key]={ds,wkt,projected,units}
 target=[layers.soil,layers.zones].find(x=>x?.projected)
 postMessage({key,preview,fields:info.fields,crs:wkt.split('"')[1],target:target?.wkt.split('"')[1],units:target?.units})
}
self.onmessage=async({data})=>{
 try{if(data.file)await load(data.key,data.file);else await run(data)}
 catch(e){postMessage({error:e.message||JSON.stringify(e)})}
}
function bounds(list){
 let x=Infinity,y=-Infinity,r=-Infinity,b=Infinity
 function visit(c){
 if(typeof c[0]==='number'){x=Math.min(x,c[0]);r=Math.max(r,c[0]);y=Math.max(y,c[1]);b=Math.min(b,c[1])}
 else c.forEach(visit)
 }
 list.forEach(f=>visit(f.geometry.coordinates))
 return [x,y,r,b]
}
// Read single-band uncompressed Float32 strips emitted by the local GDAL driver.
function pixels(bytes,count){
 const d=new DataView(bytes.buffer,bytes.byteOffset,bytes.length)
 const u=i=>d.getUint32(i,true),h=i=>d.getUint16(i,true)
 check(h(0)===18761&&h(2)===42,'Unexpected TIFF layout.')
 const start=u(4),tags={}
 for(let j=0;j<h(start);j++){
 const p=start+2+12*j,k=h(p)
 if(![259,273,279].includes(k))continue
 const n=u(p+4),size=h(p+2)===3?2:4,off=n*size>4?u(p+8):p+8
 tags[k]=Array.from({length:n},(_,i)=>size===2?h(off+i*2):u(off+i*4))
 }
 check(tags[259][0]===1,'Expected uncompressed strips.')
 const a=new Uint8Array(count*4)
 let pos=0
 tags[273].forEach((off,i)=>{const len=tags[279][i];a.set(bytes.subarray(off,off+len),pos);pos+=len})
 check(pos===a.length,'Unexpected raster size.')
 return new Float32Array(a.buffer)
}
async function burn(features,x,y,w,h,s,nodata,field){
 const path='/output/'+next()+'.geojson'
 const list=features.map(f=>({type:'Feature',geometry:f.geometry,properties:{val:field?f.properties[field]:1}}))
 fs.writeFile(path,JSON.stringify({type:'FeatureCollection',features:list}))
 const ds=await open(path)
 const file=await g.gdal_rasterize(ds,['-of','GTiff','-ot','Float32','-a','val','-init',String(nodata),'-a_nodata',String(nodata),'-te',x,y-h*s,x+w*s,y,'-ts',w,h,'-co','COMPRESS=NONE',...(field?['-a_srs',target.wkt]:[])].map(String),next())
 await g.close(ds);clean(path)
 const values=pixels(await g.getFileBytes(file),w*h)
 let tif
 if(field){
 const src=await open(file.local)
 const cog=await g.gdal_translate(src,['-of','COG','-co','COMPRESS=DEFLATE','-co','RESAMPLING=NEAREST'],next())
 tif=await g.getFileBytes(cog)
 clean(cog.local);await g.close(src)
 }
 clean(file.local)
 return {values,tif}
}
async function stats(zone,grid,x,y,w,h,s,no){
 const [l,t,r,b]=bounds([zone])
 const col=Math.max(0,Math.floor((l-x)/s)),row=Math.max(0,Math.floor((y-t)/s))
 const width=Math.min(w,Math.ceil((r-x)/s))-col,height=Math.min(h,Math.ceil((y-b)/s))-row
 if(width<=0||height<=0)return [null,null,null]
 const mask=(await burn([zone],x+col*s,y-row*s,width,height,s,0)).values
 let sum=0,num=0,min=Infinity,max=-Infinity
 for(let j=0;j<height;j++)for(let i=0;i<width;i++){
 if(!mask[j*width+i])continue
 const v=grid[(row+j)*w+col+i]
 if(v===no||!Number.isFinite(v))continue
 sum+=v;num++;min=Math.min(min,v);max=Math.max(max,v)
 }
 return num?[min,max,sum/num]:[null,null,null]
}
const progress=(percent,message)=>postMessage({percent,message})
async function run({id,fields,stat,size,no}){
 check(target&&fields.length&&size>0&&Number.isFinite(size)&&Number.isFinite(Math.fround(no)),'Check layers, fields, cell size and NoData.')
 check(!fields.some(f=>f.toLowerCase()===id.toLowerCase()),'Select an ID field distinct from the value fields.')
 progress(4,'Aligning polygon layers…')
 const zones=await features(layers.zones.ds,target.wkt),soil=await features(layers.soil.ds,target.wkt)
 const ids=zones.map(f=>f.properties[id])
 check(ids.every(v=>v!==null&&v!==undefined&&String(v).trim())&&new Set(ids).size===zones.length,'Select a unique, nonempty subbasin ID for every polygon.')
 const table=ids.map(v=>[v]),files=Object.create(null)
 sql=sql||await initSqlJs({locateFile:name=>base+name})
 const db=new sql.Database()
 const quote=t=>'"'+t.replaceAll('"','""')+'"'
 for(const [k,field] of fields.entries()){
 check(!/[\\/]/.test(field),'Field names cannot contain path separators.')
 const valid=soil.filter(f=>Number.isFinite(f.properties[field]))
 check(valid.length,'No numeric values for '+field)
 const [x,y,r,b]=bounds(valid),w=Math.max(1,Math.ceil((r-x)/size)),h=Math.max(1,Math.ceil((y-b)/size))
 check(w*h<=16000000,'Grid exceeds 16 million cells. Increase cell size or use the Streamlit version.')
 progress(10+80*k/fields.length,'Rasterizing '+field+' · '+w+' × '+h)
 const {values,tif}=await burn(valid,x,y,w,h,size,no,field)
 files[field+'.tif']=tif
 const name=quote('ZonalStats_'+field)
 db.run('CREATE TABLE '+name+' ('+quote(id)+', min REAL, max REAL, mean REAL)')
 const stmt=db.prepare('INSERT INTO '+name+' VALUES (?,?,?,?)')
 for(const [j,zone] of zones.entries()){
 if(j%10===0)progress(10+80*(k+j/zones.length)/fields.length,field+' · Subbasin '+(j+1)+' of '+zones.length)
 const all=await stats(zone,values,x,y,w,h,size,Math.fround(no))
 stmt.run([ids[j],...all])
 table[j].push(all[['MIN','MAX','MEAN'].indexOf(stat)])
 }
 stmt.free()
 }
 files['zonal_statistics.sqlite']=db.export();db.close()
 progress(93,'Preparing downloads…')
 const rows=[[id,...fields],...table]
 const csv=fflate.strToU8('\ufeff'+rows.map(row=>row.map(v=>{
 let x=String(v??'')
 if(typeof v==='string'&&/^\s*[=+@-]/.test(x))x="'"+x
 return '"'+x.replaceAll('"','""')+'"'
 }).join(',')).join('\r\n'))
 const xlsx=workbook(rows)
 files['GA_Zonal_Statistics.xlsx']=xlsx;files['GA_Zonal_Statistics.csv']=csv
 const zip=fflate.zipSync(files,{level:1})
 postMessage({rows,csv,xlsx,zip},[csv.buffer,xlsx.buffer,zip.buffer])
}
function workbook(rows){
 const file={},add=(path,xml)=>file[path]=fflate.strToU8('<?xml version="1.0" encoding="UTF-8"?>'+xml)
 const base='http://schemas.openxmlformats.org/',ns=base+'spreadsheetml/2006/main',rel=base+'officeDocument/2006/relationships'
 const relation=(kind,target)=>'<Relationships xmlns="'+base+'package/2006/relationships"><Relationship Id="rId1" Type="'+rel+'/'+kind+'" Target="'+target+'"/></Relationships>'
 add('[Content_Types].xml','<Types xmlns="'+base+'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>')
 add('_rels/.rels',relation('officeDocument','xl/workbook.xml'))
 add('xl/_rels/workbook.xml.rels',relation('worksheet','worksheets/sheet1.xml').replace('</Relationships>','<Relationship Id="rId2" Type="'+rel+'/styles" Target="styles.xml"/></Relationships>'))
 add('xl/styles.xml','<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="5"><font><sz val="10"/><color rgb="FF162E47"/><name val="Arial"/></font><font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Arial"/></font><font><b/><sz val="10"/><color rgb="FF295574"/><name val="Arial"/></font><font><b/><sz val="10"/><color rgb="FF162E47"/><name val="Arial"/></font><font><b/><sz val="10"/><color rgb="FF006C68"/><name val="Arial"/></font></fonts><fills count="9"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF204967"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF106E76"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1464A9"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE8F1FA"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFEDF6FF"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFFFFF"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF6F9FC"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border/><border><bottom style="thin"><color rgb="FFE2EAF1"/></bottom></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="11"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="1" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="1" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="2" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf><xf numFmtId="0" fontId="2" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf><xf numFmtId="0" fontId="3" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf><xf numFmtId="0" fontId="4" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf><xf numFmtId="0" fontId="4" fillId="8" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="8" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>')
 const style=(r,c)=>r===0?(c<5||c>=15?1:c<10?2:3):r===1?(c?5:4):c===0?6:(c===1?7:9)+r%2
 add('xl/workbook.xml','<workbook xmlns="'+ns+'" xmlns:r="'+rel+'"><sheets><sheet name="Subbasins" sheetId="1" r:id="rId1"/></sheets></workbook>')
 const cell=x=>typeof x==='number'?'<c><v>'+x+'</v></c>':'<c t="inlineStr"><is><t>'+x.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')+'</t></is></c>'

 const body=rows.map((row,i)=>'<row ht="23" customHeight="1">'+row.map(v=>cell(v??'').replace('<c','<c s="'+(i?9+i%2:1)+'"')).join('')+'</row>').join('')
 add('xl/worksheets/sheet1.xml','<worksheet xmlns="'+ns+'"><sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="'+rows[0].length+'" width="22" customWidth="1"/></cols><sheetData>'+body+'</sheetData></worksheet>')
 return fflate.zipSync(file)
}
