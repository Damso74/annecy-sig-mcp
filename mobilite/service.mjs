import {readFileSync,existsSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
const path=n=>new URL(n,import.meta.url)
const read=n=>JSON.parse(readFileSync(path(n),'utf8'))
const url='https://gbfs.partners.fifteen.eu/gbfs/2.2/annecy/en/'
const info='https://transport.data.gouv.fr/datasets/stations-velonecy-60-min-gbfs'
const sibra='https://transport.data.gouv.fr/datasets/offre-de-transports-sibra-a-annecy-gtfs/'
const point=p=>p&&Number.isFinite(p.lat)&&Number.isFinite(p.lon)&&p.lat>45.55&&p.lat<46.2&&p.lon>5.7&&p.lon<6.65
const distance=(a,b)=>Math.round(Math.hypot((a.lat-b.lat)*111195,(a.lon-b.lon)*111195*Math.cos((a.lat+b.lat)*Math.PI/360)))
const marche=d=>Math.ceil(d/75)
const proche=(a,rows,rayon)=>rows.filter(point).map(r=>({...r,m:distance(a,r)})).filter(r=>r.m<=rayon).sort((a,b)=>a.m-b.m)
const valide=(t,now)=>Number.isFinite(t)&&t<=now+30000&&now-t<=180000
const nb=n=>Number.isSafeInteger(n)&&n>=0?n:null
let cache,pending
async function flux(){
 if(cache&&Date.now()-cache.at<60000)return cache
 if(pending)return pending
 pending=Promise.all(['station_information','station_status'].map(async name=>{
  const r=await fetch(url+name+'.json',{redirect:'error',signal:AbortSignal.timeout(7000)})
  if(!r.ok)throw Error('GBFS')
  const x=await r.json()
  if(!Array.isArray(x.data?.stations)||!x.data.stations.length)throw Error('GBFS vide')
  return x
 })).then(([stations,status])=>cache={stations,status,at:Date.now()}).finally(()=>{pending=null})
 return pending
}
export function velos({stations,status},a,r,now){
 const dict=new Map(status.data.stations.map(s=>[s.station_id,s]))
 const tick=status.last_updated*1000
 const rows=[...new Map(stations.data.stations.map(s=>[s.station_id,s])).values()]
 const items=proche(a,rows,r).slice(0,5).map(s=>{
  const v=dict.get(s.station_id),t=v?.last_reported*1000
  const fresh=valide(t,now)&&valide(tick,now)
  return {id:s.station_id,nom:s.name,lat:s.lat,lon:s.lon,m:s.m,etat:!fresh?'périmé ou absent':!v.is_installed?'hors service':'direct',date:fresh?new Date(t).toISOString():null,velos:fresh&&v.is_installed&&v.is_renting?nb(v.num_bikes_available):null,places:fresh&&v.is_installed&&v.is_returning?nb(v.num_docks_available):null}
 })
 return {source:info,licence:'LO 2.0',stations:rows.length,etat:!valide(tick,now)?'périmé':!items.length?'hors rayon':items.some(i=>i.etat==='direct')?'direct':'indisponible',items}
}
function locaux(n,now){
 if(!existsSync(path(n)))return new Map()
 try{
  const x=read(n)
  if(!x.autorisation||!/^https:\/\//.test(x.source)||!valide(Date.parse(x.date),now))return new Map()
  return new Map(x.items.filter(i=>valide(Date.parse(i.date),now)).map(i=>[i.id,{...i,source:x.source}]))
 }catch{return new Map()}
}
function parcs(a,r,now){
 const p=read('parkings.json'),live=locaux('places.local.json',now)
 const items=proche(a,p.items,r).slice(0,5).map(s=>{
  const v=live.get(s.id),n=nb(v?.libres)
  return n!==null&&n<=s.capacite?{...s,libres:n,date:v.date,source:v.source}:{...s,libres:null}
 })
 return {source:p.source,date:p.date,licence:'LO 2.0',etat:items.some(s=>s.libres!==null)?'direct partiel ou complet':'capacités uniquement',items}
}
const paris=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Paris',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'})
function bus(a,b,r,now){
 const db=new DatabaseSync(path('sibra.db'),{readOnly:true})
 try{
 const [day,h]=paris.format(now).split(' '),mid=Date.parse(day+'T00:00:00Z')
 const [hh,mm,ss]=h.split(':').map(Number),sec=hh*3600+mm*60+ss
 const stops=db.prepare('SELECT * FROM arrets').all()
 const starts=proche(a,stops,r).slice(0,14),ends=b?proche(b,stops,r).slice(0,14):[]
 const live=locaux('passages.local.json',now)
 const q=db.prepare('SELECT h.v,h.seq,h.dep,v.ligne,v.direction FROM horaires h JOIN voyages v ON h.v=v.id JOIN jours j ON v.service=j.service WHERE j.date=? AND h.stop=? AND h.monte=1 AND h.dep BETWEEN ? AND ? ORDER BY h.dep LIMIT 120')
 const next=db.prepare('SELECT stop,arr FROM horaires WHERE v=? AND seq>? AND descend=1')
 const results=[]
 for(const offset of [-1,0,1]){
  const date=new Date(mid+offset*86400000).toISOString().slice(0,10).replaceAll('-','')
  const t=sec-offset*86400
  if(t+14400<0)continue
  for(const s of starts){
   const walk=marche(s.m)
   for(const v of q.all(date,s.id,t-1800,t+14400)){
    const id=[date,v.v,v.seq].join('/'),obs=live.get(id)
    const delay=Number.isInteger(obs?.retardSecondes)&&Math.abs(obs.retardSecondes)<=1800?obs.retardSecondes:0
    const dep=v.dep-t+delay
    if(obs?.annule||dep<walk*60||dep>14400)continue
    const out={id,nom:s.nom,lat:s.lat,lon:s.lon,m:s.m,ligne:v.ligne,direction:v.direction,marcheMin:walk,depart:paris.format(now+dep*1000),etat:obs&&delay===obs.retardSecondes?'estimé en direct':'théorique',date:obs?.date,source:obs?.source}
    if(!b){results.push({...out,secondes:dep});continue}
    for(const z of next.all(v.v,v.seq)){
     const e=ends.find(e=>e.id===z.stop)
     if(!e||z.arr<v.dep)continue
     const total=z.arr-t+delay+60*marche(e.m)
     results.push({...out,descente:e.nom,marcheFinaleMin:marche(e.m),totalMin:Math.ceil(total/60),secondes:total})
    }
   }
  }
 }
 const seen=new Set(),items=[]
 for(const v of results.sort((a,b)=>a.secondes-b.secondes||a.m-b.m)){
  const key=v.ligne+'|'+v.direction
  if(seen.has(key))continue
  seen.add(key);items.push(v);if(items.length===5)break
 }
 return {source:sibra,licence:'ODbL 1.0',periode:db.prepare('SELECT min(date) debut,max(date) fin FROM jours').get(),etat:items.length?items.some(s=>s.etat!=='théorique')?'prévisions disponibles':'horaires théoriques':'aucun trajet trouvé sur 4 h',items}
 }finally{db.close()}
}
export async function mobilite(a,{now=Date.now(),gbfs=flux}={}){
 const r=a.rayon??1000,b=a.destination
 if(!point(a)||b!==undefined&&!point(b)||!Number.isInteger(r)||r<100||r>5000)throw Error('Coordonnées ou rayon hors limites')
 const v=gbfs().then(x=>velos(x,a,r,Math.max(now,x.at||0))).catch(()=>({source:info,etat:'indisponible',items:[]}))
 const safe=f=>{try{return f()}catch{return {etat:'données locales indisponibles',items:[]}}}
 return {consultationOfficielle:"https://mobilites.grandannecy.fr/carte/all/journeys",date:new Date(now).toISOString(),rayon:r,limites:'Heures de Paris. Marche indicative à 75 m/min à vol d’oiseau, sans routage piéton. Bus directs uniquement, sur 4 h, 14 quais proches par extrémité.',marcheMin:b?marche(distance(a,b)):undefined,parkings:safe(()=>parcs(a,r,now)),bus:safe(()=>bus(a,b,r,now)),velonecy:await v}
}
