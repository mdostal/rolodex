import json,pathlib,subprocess,os,sys
root=pathlib.Path(__file__).resolve().parent.parent
passnum=int(sys.argv[1]);only=sys.argv[2] if len(sys.argv)>2 else None
for t in json.loads((root/'audit-tools/targets.json').read_text()):
 repo,surface,url=t['repo'],t['surface'],t['url'];key=repo+'-'+surface
 if only and only!=key:continue
 d=root/repo/'docs/ariadne/2026-12-31'/f'pass-{passnum}'/surface;d.mkdir(parents=True,exist_ok=True)
 cfg={'target':key,'startUrl':url,'role':{'name':'isolated-local'},'outDir':str(d/'runs'),'budget':{'maxStates':1,'maxDepth':0,'timeLimitSec':60},'politeness':{'actionDelayMs':250,'settleTimeoutMs':1500},'contrast':{'maxStates':1,'uiLaws':True,'themes':[dict(name=theme,colorScheme=theme,**({'localStorage':{t['themeKey']:theme}} if t.get('themeKey') else {})) for theme in ['light','dark']]}}
 config=d/'config.json';config.write_text(json.dumps(cfg,indent=2)+'\n')
 def run(args,log):
  with (d/log).open('w') as f:p=subprocess.run(['python3',str(root/'run-ariadne.py'),*args],stdout=f,stderr=subprocess.STDOUT)
  if p.returncode:raise RuntimeError(str(d/log))
 run(['node','../audit-tools/probe.mjs',str(passnum),key],'browser.log')
 run(['node','bin/ariadne.js','crawl','--config',str(config),'--viewports','390x844,1280x900'],'crawl.log')
 for graph in sorted((d/'runs').glob('*/graph.json')):
  run(['node','bin/ariadne.js','contrast','--config',str(config),str(graph)],graph.parent.name+'-contrast.log')
  run(['node','bin/ariadne.js','digest','--config',str(config),str(graph.parent)],graph.parent.name+'-digest.log')
  run(['node','bin/ariadne.js','check',str(graph.parent)],graph.parent.name+'-check.log')
 print('Finished pass',passnum,key,flush=True)
