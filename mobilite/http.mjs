import {mobilite} from './service.mjs'
import {readFileSync} from 'node:fs'
import {createServer} from 'node:http'
const read=n=>readFileSync(new URL(n,import.meta.url),'utf8')
const home='<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Accès à Annecy</title><style>body{max-width:660px;margin:18px auto;padding:16px;font-family:system-ui;color:#102e43}'+read('style.css')+'</style><h1>Se déplacer à Annecy</h1><main></main><script>'+read('vue.js')+'\nmonterMobilite(document.querySelector("main"))</script></html>'
export function service(){
 return createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Referrer-Policy','no-referrer')
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
  if(req.headers.host!=='127.0.0.1:8766'||req.url!=='/mobilite'){res.writeHead(404);return res.end()}
  res.setHeader('X-Annecy-Mobilite','8')
  if(req.method==='HEAD'){res.writeHead(204);return res.end()}
  if(req.method==='GET'){res.setHeader('Content-Type','text/html;charset=utf-8');return res.end(home)}
  if(req.method!=='POST'||req.headers['content-type']!=='application/json'){res.writeHead(403);return res.end()}
  try{
   let raw=''
   for await(const part of req){raw+=part;if(raw.length>1024)throw Error()}
   const result=await mobilite(JSON.parse(raw))
   res.setHeader('Content-Type','application/json');res.end(JSON.stringify(result))
  }catch{res.writeHead(400);res.end()}
 })
}
if(process.argv.includes('--serve'))service().listen(8766,'127.0.0.1')
