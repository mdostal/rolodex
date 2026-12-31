// Adapted from heimdall PR #196 (4be3e146), supplementary browser probes, never Ariadne scores.
import {chromium} from '../ariadne/node_modules/playwright/index.mjs';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
const root=path.resolve(import.meta.dirname,'..');
const pass=process.argv[2];const filter=process.argv[3];
const targets=JSON.parse(await readFile(path.join(root,'audit-tools/targets.json'),'utf8'));
const b=await chromium.launch();
const anim=()=>document.getAnimations().map(a=>({name:a.animationName||a.transitionProperty,state:a.playState,duration:a.effect?.getComputedTiming().duration,iterations:a.effect?.getComputedTiming().iterations}));
try {for(const t of targets){if(filter&&filter!==t.repo+'-'+t.surface)continue;
 const out=path.join(root,t.repo,'docs/ariadne/2026-12-31',`pass-${pass}`,t.surface);await mkdir(out,{recursive:true});const rows=[];
 for(const width of [390,1280])for(const colorScheme of ['light','dark'])for(const reducedMotion of ['no-preference','reduce']){
  const c=await b.newContext({viewport:{width,height:width===390?844:900},colorScheme,reducedMotion});
  if(t.themeKey)await c.addInitScript(({key,value})=>localStorage.setItem(key,value),{key:t.themeKey,value:colorScheme});
  const p=await c.newPage();const errors=[];p.on('pageerror',e=>errors.push(e.message));
  const response=await p.goto(t.url,{waitUntil:'networkidle',timeout:90000});await p.waitForTimeout(800);
  // Hide development-only chrome, not product UI.
  if(t.repo==='gigradar'&&t.surface==='app')await p.addStyleTag({content:'nextjs-portal { display: none !important; }'});
  // Resolve lazy images and scroll-triggered reveals before full-page evidence.
  if(t.surface==='page'){
   await p.evaluate(()=>{for(const img of document.images)img.loading='eager'});
   for(let y=0;y<await p.evaluate(()=>document.documentElement.scrollHeight);y+=700){await p.evaluate(y=>scrollTo(0,y),y);await p.waitForTimeout(40)}
   await p.evaluate(()=>scrollTo(0,0));await p.waitForTimeout(700);
   await p.evaluate(()=>Promise.race([Promise.all([...document.images].map(i=>i.decode().catch(()=>{}))),new Promise(r=>setTimeout(r,5000))]));
  }
  const before=await p.evaluate(anim);const btn=p.locator('button:visible').first();
  if(await btn.count()){await btn.hover().catch(()=>{});await btn.focus();}
  const samples=[];for(const delay of [0,80,350]){if(delay)await p.waitForTimeout(delay);samples.push({afterWaitMs:delay,animations:await p.evaluate(anim)})}
  const info=await p.evaluate(()=>({title:document.title,background:getComputedStyle(document.body).backgroundColor,htmlTheme:document.documentElement.dataset.theme,images:[...document.images].map(i=>({src:i.getAttribute("src"),loaded:i.complete&&i.naturalWidth>0})),scrollWidth:document.documentElement.scrollWidth,viewport:innerWidth,headings:[...document.querySelectorAll('h1')].map(e=>e.textContent),smallControls:[...document.querySelectorAll('a,button,input,select')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&(r.width<24||r.height<24)&&getComputedStyle(e).visibility!=='hidden'}).map(e=>({tag:e.tagName,text:(e.textContent||e.getAttribute('aria-label')||'').trim().slice(0,60),width:Math.round(e.getBoundingClientRect().width),height:Math.round(e.getBoundingClientRect().height)})),overflow:[...document.querySelectorAll('body *')].filter(e=>{const r=e.getBoundingClientRect();return r.width&&(r.right>innerWidth+1||r.left < -1)&&getComputedStyle(e).position!=='fixed'}).slice(0,12).map(e=>({tag:e.tagName,cls:String(e.className),text:e.textContent.slice(0,60)})),focusVisible:document.activeElement?.matches(':focus-visible')}));
  // Keep both full-page settled screenshots and viewport screenshots for visual review.
  if(reducedMotion==='reduce'){await p.screenshot({path:path.join(out,`${width}-${colorScheme}.png`),fullPage:true});await p.screenshot({path:path.join(out,`${width}-${colorScheme}-viewport.png`)});}
  rows.push({width,colorScheme,reducedMotion,status:response.status(),url:p.url(),before,samples,...info,errors});await c.close();
 }
 await writeFile(path.join(out,'browser-probes.json'),JSON.stringify({kind:'supplementary-browser-probes',notAnAriadneScore:true,source:'heimdall PR #196; adapted',rows},null,2)+'\n');
 console.log(t.repo,t.surface,rows.map(r=>`${r.width}/${r.colorScheme}/${r.reducedMotion}:http=${r.status},overflow=${r.scrollWidth-r.viewport},errors=${r.errors.length}`).join(' '));
}}finally{await b.close()}
