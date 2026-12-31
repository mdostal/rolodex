import os,subprocess,signal,time,http.server,threading,functools,json
from pathlib import Path
root=Path(__file__).resolve().parent.parent
run=root/'audit-runtime';run.mkdir(exist_ok=True)
children=[];servers=[];logs=[]
class Quiet(http.server.SimpleHTTPRequestHandler):
 def log_message(self,*args):pass
try:
 for repo,folder,port in [('auriga','docs',43901),('consus','www',43902),('rolodex','docs',43903),('gigradar','docs',43904),('oss-audit','docs',43905)]:
  server=http.server.ThreadingHTTPServer(('127.0.0.1',port),functools.partial(Quiet,directory=str(root/repo/folder)));servers.append(server);threading.Thread(target=server.serve_forever,daemon=True).start()
 base={k:v for k,v in os.environ.items() if not any(s in k.upper() for s in ['TOKEN','SECRET','API_KEY','PANTHEON','CONSUS_','GIGRADAR_','ROLODEX_'])}
 def start(label,args,cwd,extra):
  data=run/label;data.mkdir(exist_ok=True)
  env={**base,'AUDIT_DATA':str(data),'XDG_DATA_HOME':str(data/'data'),'XDG_CONFIG_HOME':str(data/'config'),'TMPDIR':str(run),'NEXT_TELEMETRY_DISABLED':'1',**extra}
  log=(run/(label+'.log')).open('w');logs.append(log)
  p=subprocess.Popen(args,cwd=root/cwd,env=env,stdout=log,stderr=subprocess.STDOUT,start_new_session=True);children.append(p);return p
 fixture=run/'auriga';(fixture/'epics').mkdir(parents=True,exist_ok=True)
 start('auriga-api',['node','--input-type=module','-e',"import {createServer} from './index.mjs';createServer().listen(43910,'127.0.0.1')"],'auriga/src/server',{'AURIGA_PHIVE_ROOT':str(fixture),'AURIGA_GIT_ROOT':str(fixture)})
 start('auriga-ui',['node','node_modules/vite/bin/vite.js','--host','127.0.0.1','--port','43911','--strictPort'],'auriga/src/ui',{'AURIGA_API_PROXY_TARGET':'http://127.0.0.1:43910'})
 start('consus-api',['node','--import','./consus/node_modules/tsx/dist/loader.mjs','audit-tools/consus-fixture.ts'],'',{})
 start('consus-ui',['node','node_modules/vite/bin/vite.js','--host','127.0.0.1','--port','43912','--strictPort'],'consus',{})
 start('rolodex',['node','--experimental-sqlite','--import','./rolodex/node_modules/tsx/dist/loader.mjs','audit-tools/rolodex-fixture.ts'],'',{})
 start('gigradar',['node','--max-old-space-size=2048','--experimental-sqlite','node_modules/next/dist/bin/next','dev','-H','127.0.0.1','-p','43914'],'gigradar',{})
 (run/'pids.json').write_text(json.dumps({'launcher':os.getpid(),'children':[p.pid for p in children]}))
 print('Audit servers started; owned PIDs saved. Ctrl-C cleans up.',flush=True)
 while True:
  time.sleep(1)
  for c in children:
   if c.poll() is not None:print('Child exited',c.pid,c.returncode,flush=True);raise RuntimeError('Read audit-runtime logs')
except KeyboardInterrupt:pass
finally:
 for p in children:
  try:os.killpg(p.pid,signal.SIGTERM)
  except ProcessLookupError:pass
 for p in children:p.wait(timeout=15)
 for s in servers:s.shutdown();s.server_close()
 for f in logs:f.close()
 print('All audit services stopped.',flush=True)
