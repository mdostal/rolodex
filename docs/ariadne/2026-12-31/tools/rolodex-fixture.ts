import {createRolodexServer} from '../rolodex/src/shell/server.ts';
import {Store} from '../rolodex/src/lib/store.ts';
import {localStore} from '../rolodex/src/lib/local-scope.ts';
const root=process.env.AUDIT_DATA!;
const store=new Store(root+'/rolodex.db');
for(const [id,name,nextStep] of [['sample-1','Alex Example','Review project proposal'],['sample-2','Morgan Sample','Follow up next week']])localStore(store).upsert({id,name,nextStep,verdict:'none',createdAt:'2026-12-01T00:00:00Z',updatedAt:'2026-12-01T00:00:00Z'});
const data=new Map([['wizard.completed','2026-12-31T00:00:00Z']]);
const secrets={get:async(k:string)=>data.get(k),set:async(k:string,v:string)=>{data.set(k,v)},delete:async(k:string)=>{data.delete(k)}};
createRolodexServer({store,secrets,homeDir:root,isPortunusAvailable:async()=>false}).listen(43913,'127.0.0.1');
