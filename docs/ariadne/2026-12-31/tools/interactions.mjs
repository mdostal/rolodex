// Supplementary interaction/motion evidence, adapted from heimdall PR #196.
import {chromium} from '../ariadne/node_modules/playwright/index.mjs';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
const root=path.resolve(import.meta.dirname,'..');
const targets=JSON.parse(await readFile(path.join(root,'audit-tools/targets.json'),'utf8'));
const browser=await chromium.launch();
try {for(const t of targets){
 if(process.argv[2] && process.argv[2]!==t.repo+"-"+t.surface)continue;
 const dir=path.join(root,t.repo,'docs/ariadne/2026-12-31/interactions',t.surface);await mkdir(dir,{recursive:true});const rows=[];
 for(const width of [390,1280])for(const colorScheme of ['light','dark'])for(const reducedMotion of ['no-preference','reduce']){
  const context=await browser.newContext({viewport:{width,height:900},colorScheme,reducedMotion});
  if(t.themeKey)await context.addInitScript(({key,value})=>localStorage.setItem(key,value),{key:t.themeKey,value:colorScheme});
  const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(t.url,{waitUntil:'networkidle'});
  let action;
  if(t.surface==='app'){
   if(t.repo==='consus'){await page.getByLabel('Name',{exact:true}).fill('sample-project');action='Fill project name without submitting';}
   if(t.repo==='auriga'){await page.getByRole('link',{name:'Activity',exact:true}).click();action='Open Activity';}
   if(t.repo==='rolodex'){await page.getByRole('link',{name:'Alex Example',exact:true}).click();action='Open synthetic contact';}
   if(t.repo==='gigradar'){await page.addStyleTag({content:'nextjs-portal {display:none!important}'});await page.getByRole('button',{name:/Assistants/}).click();action='Open assistants dock';}
  }else{
   const tabs=page.getByRole('tab');
   if(await tabs.count()>1){await tabs.nth(1).click();action='Select second demo tab';}
   else {const theme=page.locator('button').filter({hasText:/theme|light|dark/i});const labelled=page.locator('button[aria-label*="theme" i], button[aria-label*="dark" i], button[title*="theme" i]');const button=await labelled.count()?labelled.first():theme.first();await button.click();action='Toggle theme';}
  }
  const samples=[];for(const delay of [0,80,350]){if(delay)await page.waitForTimeout(delay);samples.push({afterWaitMs:delay,animations:await page.evaluate(()=>document.getAnimations().map(a=>({name:a.animationName||a.transitionProperty,state:a.playState,duration:a.effect?.getComputedTiming().duration})))})}
  await page.waitForTimeout(500);
  const state=await page.evaluate(()=>({url:location.href,title:document.title,scrollWidth:document.documentElement.scrollWidth,viewport:innerWidth,headings:[...document.querySelectorAll('h1,h2')].map(e=>e.textContent),dialogs:[...document.querySelectorAll('[role="dialog"]')].map(e=>e.getAttribute('aria-label')),focus:document.activeElement?.outerHTML.slice(0,400)}));
  if(reducedMotion==='reduce')await page.screenshot({path:path.join(dir,`${width}-${colorScheme}.png`)});
  rows.push({width,colorScheme,reducedMotion,action,samples,state,errors});await context.close();
 }
 await writeFile(path.join(dir,'results.json'),JSON.stringify({kind:'supplementary-interaction-probes',notAnAriadneScore:true,rows},null,2)+'\n');console.log(t.repo,t.surface,'8 interaction probes');
}}finally{await browser.close()}
