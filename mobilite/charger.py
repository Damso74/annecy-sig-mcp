"""Reconstruction locale depuis les producteurs. Pas de donnée de visite."""
import csv,io,json,sqlite3,sys,tempfile,zipfile,urllib.request,os
from pathlib import Path
root=Path(__file__).resolve().parent
def get(name,url):
 if len(sys.argv)>1:return (Path(sys.argv[1])/name).read_bytes()
 with urllib.request.urlopen(url,timeout=60) as r:
  data=r.read(24000001)
  if len(data)>24000000:raise ValueError('volume')
  return data
p=json.loads(get('p','https://www.data.gouv.fr/api/1/datasets/lieux-de-stationnement-parkings-couverts-payants-ville-dannecy/'))
print(p['license'])
if p['license']!='lov2':raise ValueError('Licence à vérifier')
url=next(x['url'] for x in p['resources'] if x['url'].startswith('https://static.data.gouv.fr/') and x['url'].endswith('.csv'))
rows=list(csv.DictReader(io.StringIO(get('pk.csv',url).decode('utf-8-sig')),delimiter=';'))
park=[dict(id=x['id'],nom=x['nom'],lat=float(x['Ylat']),lon=float(x['Xlong']),capacite=int(x['nb_places'])) for x in rows if x['insee']=='74010']
if not park or len({x['id'] for x in park})!=len(park):raise ValueError('Identifiants parking')
z=zipfile.ZipFile(io.BytesIO(get('gtfs.zip','https://www.data.gouv.fr/api/1/datasets/r/8b12f6db-9aa7-43dc-a179-013998a1c4c0')))
def read(n):
 f=z.getinfo(n+'.txt')
 if f.file_size>120000000:raise ValueError(n)
 return csv.DictReader(io.TextIOWrapper(z.open(f),encoding='utf-8-sig',newline=''))
def sec(t):
 h,m,s=map(int,t.split(':'));return h*3600+m*60+s
if list(read('calendar')):raise ValueError('Calendrier hebdomadaire à intégrer avant remplacement')
with tempfile.TemporaryDirectory(dir=root) as tmp:
 tmp=Path(tmp)
 c=sqlite3.connect(tmp/'sibra.db')
 c.executescript('CREATE TABLE jours(date TEXT,service TEXT,PRIMARY KEY(date,service)); CREATE TABLE arrets(id TEXT PRIMARY KEY,nom TEXT,lat REAL,lon REAL);CREATE TABLE voyages(id INTEGER PRIMARY KEY,service TEXT,ligne TEXT,direction TEXT);CREATE TABLE horaires(v INTEGER,stop TEXT,seq INTEGER,arr INTEGER,dep INTEGER,monte INTEGER,descend INTEGER);')
 c.executemany('INSERT INTO jours VALUES(?,?)',((r['date'],r['service_id']) for r in read('calendar_dates') if r['exception_type']=='1'))
 c.executemany('INSERT INTO arrets VALUES(?,?,?,?)',((r['stop_id'],r['stop_name'],float(r['stop_lat']),float(r['stop_lon'])) for r in read('stops') if r['location_type'] in ('','0')))
 lignes={r['route_id']:r['route_short_name'] for r in read('routes')}
 trips={}
 for i,r in enumerate(read('trips')):
  trips[r['trip_id']]=i
  c.execute('INSERT INTO voyages VALUES(?,?,?,?)',(i,r['service_id'],lignes[r['route_id']],r['trip_headsign']))
 c.executemany('INSERT INTO horaires VALUES(?,?,?,?,?,?,?)',((trips[r['trip_id']],r['stop_id'],int(r['stop_sequence']),sec(r['arrival_time']),sec(r['departure_time']),r['pickup_type'] in ('0',''),r['drop_off_type'] in ('0','')) for r in read('stop_times')))
 c.executescript('CREATE INDEX dep ON horaires(stop,dep);CREATE INDEX arrivee ON horaires(v,seq);')
 print(len(park),len(trips),c.execute('select min(date),max(date),count(*) from jours').fetchone(),c.execute('select count(*) from horaires').fetchone())
 if c.execute('select count(*) from jours').fetchone()[0]<1 or not trips:raise ValueError('GTFS vide')
 c.commit();c.close()
 (tmp/'parkings.json').write_text(json.dumps({'source':url,'date':p['resources'][0]['last_modified'],'items':park},ensure_ascii=False),encoding='utf8')
 for name in ('sibra.db','parkings.json'):os.replace(tmp/name,root/name)
