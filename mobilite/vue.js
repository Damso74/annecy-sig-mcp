function monterMobilite(zone,origine,_lieux,repere){
 const html=(tag,parent,text)=>{
  const e=document.createElement(tag);parent.append(e);if(text!=null)e.textContent=text;return e
 }
 const presets=[['Gare d’Annecy',45.90162,6.12126],['Hôtel de ville',45.89987,6.12878],['Bonlieu',45.90226,6.12998],['Vignières',45.917,6.142]]
 const select=(label,list)=>{
  const l=html('label',zone,label+' '),s=html('select',l)
  for(const [i,p] of list.entries())s.add(new Option(p[0],String(i)))
  return s
 }
 zone.classList.add('mobilite8')
 const start=origine?null:select('Départ',presets)
 const options=[['Départs proches'],...presets]
 const dest=select('Destination',options)
 const rayon=select('Rayon',['100','300','500','1000','2000','5000'].map(n=>[n+' m']))
 rayon.value='3'
 const more=html('p',zone)
 const official=html('a',more,'Places libres et prochains passages ↗')
 official.href='https://mobilites.grandannecy.fr/carte/all/journeys'
 official.target='_blank';official.rel='noopener noreferrer'
 html('small',more,' · Grand Annecy')
 const lancer=html('button',zone,'Actualiser')
 lancer.type='button'
 const out=html('div',zone);out.setAttribute('role','status')
 const coord=p=>({lat:p[1],lon:p[2]})
 let timer,seq=0
 if(zone.stop8)zone.stop8()
 zone.stop8=()=>{seq++;clearTimeout(timer)}
 async function run(){
  clearTimeout(timer)
  const id=++seq
  const p=origine||coord(presets[+start.value])
  const input={...p,rayon:parseInt(rayon.selectedOptions[0].text,10)}
  if(+dest.value)input.destination=coord(options[+dest.value])
  out.textContent='Consultation des sources…'
  if(location.protocol==='file:'){out.textContent='Mode hors ligne. Ouvrir la carte depuis le serveur de visites pour consulter les disponibilités.';return}
  try{
   const r=await fetch('/mobilite',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input),signal:AbortSignal.timeout(10500)})
   if(!r.ok)throw Error()
   const x=await r.json()
   if(id!==seq||!zone.isConnected)return
   out.replaceChildren()
   const heure=t=>new Date(t).toLocaleTimeString('fr-FR',{timeZone:'Europe/Paris'})
   html('small',out,'Consulté à '+heure(x.date)+' · Paris')
   for(const [type,nom] of [['velonecy','Vélonecy'],['parkings','Parkings'],['bus','SIBRA']]){
    const f=x[type]
    html('h3',out,nom+' · '+f.etat)
    if(!f.items.length)html('p',out,'Aucun résultat disponible dans ce rayon.')
    for(const s of f.items.slice(0,3)){
     const title=type==='bus'?s.ligne+' → '+s.direction+' · '+s.nom:s.nom
     const detail=type==='bus'?s.depart.slice(11,16)+' · '+s.etat+' · '+s.marcheMin+' min à pied'+(s.descente?' · descente '+s.descente+' · '+s.totalMin+' min au total':''):type==='parkings'?s.capacite+' places au total · '+(s.libres===null?'disponibilité inconnue':s.libres+' libres à '+heure(s.date)):(s.velos??'—')+' vélos · '+(s.places??'—')+' retours · '+(s.date?heure(s.date):s.etat)
     const item=html(repere?'button':'div',out);item.className='trajet8'
     html('strong',item,title+' · '+s.m+' m');html('span',item,detail)
     if(repere)item.onclick=()=>repere(s,nom)
    }
    if(f.source){
     const link=html('a',out,nom+' · '+f.licence+' ↗');link.href=f.source;link.target='_blank';link.rel='noreferrer'
    }
   }
   html('p',out,x.limites)
   if(x.marcheMin!==undefined)html('p',out,'Marche directe indicative · '+x.marcheMin+' min')
  }catch{if(id===seq)out.textContent='Mobilité indisponible. Réessayer plus tard.'}
  if(id===seq)timer=setTimeout(()=>{if(zone.isConnected&&!document.hidden&&zone.getClientRects().length)run()},60000)
 }
 for(const s of [start,dest,rayon])if(s)s.onchange=run
 lancer.onclick=run
 run()
}
