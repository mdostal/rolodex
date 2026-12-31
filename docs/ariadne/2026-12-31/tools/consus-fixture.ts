import {buildServer} from '../consus/server/index.ts';
const root=process.env.AUDIT_DATA!;
const app=buildServer({dbPath:root+'/consus.db',repos:{},attachmentsDir:root+'/attachments',projectsConfigPath:root+'/projects.json',discoveryRoots:[]});
await app.listen({port:8722,host:'127.0.0.1'});
