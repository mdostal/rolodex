#!/usr/bin/env python3
import os,sys,subprocess
from pathlib import Path
root=Path(__file__).resolve().parent
scratch=root/'ariadne/.scratch/pant4655'
env=os.environ.copy()
for key,sub in [('TMPDIR','tmp'),('ARIADNE_HOME','home'),('PLAYWRIGHT_BROWSERS_PATH','browsers'),('XDG_CACHE_HOME','cache')]: env[key]=str(scratch/sub)
env['ARIADNE_HOST_ROOT']=str(root)
sys.exit(subprocess.call(sys.argv[1:],env=env,cwd=root/'ariadne'))
