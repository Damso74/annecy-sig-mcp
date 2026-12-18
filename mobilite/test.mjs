import {mobilite,velos} from './service.mjs'
import assert from 'node:assert/strict'
const now=Date.parse('2026-12-18T08:00:00+01:00')
const a={lat:45.90162,lon:6.12126,rayon:1000}
const station={...a,name:'Exemple',station_id:'test'}
const live={station_id:'test',last_reported:now/1000,is_renting:true,is_returning:true,is_installed:true,num_bikes_available:0,num_docks_available:4}
const fixture={stations:{data:{stations:[station,station]}},status:{last_updated:now/1000,data:{stations:[live]}}}
const x=await mobilite({...a,destination:{lat:45.919,lon:6.143}},{now,gbfs:async()=>fixture})
console.log(x.bus.items[0])
assert(x.bus.items[0]?.totalMin>0)
assert.equal(x.velonecy.items.length,1)
assert.equal(x.velonecy.items[0].velos,0)
assert(x.parkings.items.length&&x.parkings.items.every(p=>p.libres===null&&p.capacite>0))
assert(x.bus.items.every(p=>p.etat==='théorique'))
assert.equal(velos(fixture,a,500,now+181000).items[0].velos,null)
assert.equal(velos(fixture,a,500,now-31000).items[0].places,null)
live.is_renting=false
assert.equal(velos(fixture,a,500,now).items[0].velos,null)
const y=await mobilite(a,{now:Date.parse('2028-07-14'),gbfs:async()=>{throw Error()}})
assert.equal(y.bus.items.length,0)
assert.equal(y.velonecy.etat,'indisponible')
await assert.rejects(mobilite({...a,rayon:8000}))
await assert.rejects(mobilite({...a,lat:0}))
console.log('PASS trajet, calendrier, limites, dédoublonnage, péremption, panne, zéro et capacité')
