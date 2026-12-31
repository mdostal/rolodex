import {chromium} from '../ariadne/node_modules/playwright/index.mjs';
import {writeFile} from 'node:fs/promises';
const b=await chromium.launch();const results=[];
try{for(let i=0;i<12;i++){const c=await b.newContext({viewport:{width:1280,height:900},colorScheme:i%2?'dark':'light'});const p=await c.newPage();const errors=[];p.on('pageerror',e=>errors.push({message:e.message,stack:e.stack}));await p.goto('http://127.0.0.1:43914/',{waitUntil:'networkidle'});await p.waitForTimeout(1000);results.push({attempt:i,errors});await c.close()}}finally{await b.close()}
await writeFile('../gigradar/docs/ariadne/2026-12-31/development-error-recheck.json',JSON.stringify(results,null,2)+'\n');console.log(JSON.stringify(results));
