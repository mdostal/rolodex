import json,pathlib,hashlib,collections
root=pathlib.Path(__file__).resolve().parent.parent
for repo in ['consus','auriga','rolodex','gigradar','oss-audit']:
 d=root/repo/'docs/ariadne/2026-12-31'; result={'passes':{},'interactions':{},'logoAssetsChanged':False}
 for n in [1,2,3]:
  summaries=[]
  for p in sorted((d/f'pass-{n}').glob('*/browser-probes.json')):
   rows=json.loads(p.read_text())['rows'];assert len(rows)==8
   assert {(r['width'],r['colorScheme'],r['reducedMotion']) for r in rows} == {(w,c,m) for w in [390,1280] for c in ['light','dark'] for m in ['no-preference','reduce']}
   if n==3: assert all(r['status']==200 and r['scrollWidth']==r['viewport'] for r in rows)
   summaries.append({'surface':p.parent.name,'rows':len(rows),'httpFailures':[r['status'] for r in rows if r['status']!=200], 'overflowPixels':max(r['scrollWidth']-r['viewport'] for r in rows),'pageErrors':[{'width':r['width'],'theme':r['colorScheme'],'motion':r['reducedMotion'],'errors':r['errors']} for r in rows if r['errors']]})
  assert len(summaries)==(1 if repo=='oss-audit' else 2), (repo,n,'missing matrix')
  result['passes'][str(n)]=summaries
 for p in sorted((d/'interactions').glob('*/results.json')):
  rows=json.loads(p.read_text())['rows'];assert len(rows)==8
  moving=[a for r in rows if r['reducedMotion']=='reduce' for s in r['samples'] for a in s['animations'] if a['state']=='running']
  result['interactions'][p.parent.name]={'rows':len(rows),'pageErrors':[r['errors'] for r in rows if r['errors']],'overflowPixels':max(r['state']['scrollWidth']-r['state']['viewport'] for r in rows),'reducedMotionRunningSamples':len(moving),'maxReducedDurationMs':max([a['duration'] for a in moving]+[0])}
 contrast=[]
 for p in (d/'pass-3').glob('*/runs/*/contrast.json'):
  data=json.loads(p.read_text())
  for state,themes in data['states'].items():
   for theme,v in themes.items():contrast.append({'run':p.parent.name,'theme':theme,'status':v['status'],'failures':v['failures'],'needsReview':v['needsReview']})
 assert len(contrast)==(4 if repo=='oss-audit' else 8), (repo,'missing contrast')
 assert all(c['status']=='ok' and c['failures']==0 for c in contrast)
 for p in (d/'pass-3').glob('*/runs/*/findings.json'):
  assert all(f['check'] in ['contrast-review','clipped-text'] for f in json.loads(p.read_text())['findings']), str(p)
 result['finalContrast']=contrast
 (d/'validation.json').write_text(json.dumps(result,indent=2)+'\n')
 # Preserve raw Ariadne JSON; omit runtime-only databases/checkpoints from delivery.
 artifacts=[]
 for p in sorted(d.rglob('*')):
  if p.is_file() and p.name!='manifest.json' and p.suffix in ['.json','.md','.png','.webp','.log','.py','.mjs','.ts'] and 'checkpoint' not in p.name:
   artifacts.append({'path':str(p.relative_to(d)),'sha256':hashlib.sha256(p.read_bytes()).hexdigest()})
 (d/'manifest.json').write_text(json.dumps({'artifacts':artifacts},indent=2)+'\n')
 print(repo,[(n,len(s)) for n,s in result['passes'].items()],sum(x['failures'] for x in contrast))
