import assert from 'node:assert/strict';
import {createServer}from'node:http';
import {readFile,mkdir}from'node:fs/promises';
import puppeteer from'puppeteer-core';
const ids=['ibkr','tiger','moomoo','webull','futubull'];
const payload={automatic_sync:{enabled:true,time:'17:35',timezone:'Asia/Singapore'},catalog:ids.map(id=>({id,display_name:id,fields:[],help_steps:[],help_notes:[]})),sources:ids.map(id=>({id:`s-${id}`,broker_id:id,credentials:{}})),connections:ids.map(id=>({id:`${id}-A`,broker_id:id,source_id:`s-${id}`,label:`${id} account`,channel:`${id}-A`,account_id:'A',enabled:true,sync_schedule:{frequency:'hourly',next_run_at:'2026-10-23T06:00:00Z'},status:'verified',config:{},last_sync:{ok:true,as_of:'2026-10-13'},history_sync:{historical_imported:true,status:'partial'}}))};
const requests=[];
let syncReply = {status:200, body:{applied:{}}};
let releaseSync = null;
let holdSync = false;
let releaseHistory;
let holdHistory = false;
let failRefresh = false;
const server=createServer(async(req,res)=>{
 try{const path=new URL(req.url,'http://localhost').pathname;
 if(path==='/report.css'){res.setHeader('Content-Type','text/css');res.end(await readFile('webui/report.css'));return;}
 if(path==='/accounts.js'){res.setHeader('Content-Type','text/javascript');res.end(await readFile('webui/settings/brokers/accounts.js'));return;}
 if(path.startsWith('/api/')){res.setHeader('Content-Type','application/json');
  if(req.method==='POST'||req.method==='PATCH'){let text='';for await(const part of req)text+=part;requests.push({path,body:JSON.parse(text)});
   if(path.endsWith('/broker-access/s-tiger')) {
    const account = payload.connections.find(c=>c.id==='tiger-A');
    delete account.sync_pause;
    account.status='retrying';
    account.sync_retry={attempts:1,retry_at:new Date().toISOString()};
   }
   if(path.endsWith('/sync')) {
    if(holdSync) await new Promise(resolve=>{releaseSync=resolve;});
    res.statusCode=syncReply.status;res.end(JSON.stringify(syncReply.body));return;
   }
   res.end(JSON.stringify({applied:{}}));return;}
  if(holdHistory && path.endsWith('sync-history')) await new Promise(resolve=>{releaseHistory=resolve;});
  if(failRefresh && path.endsWith('broker-accounts')) {res.statusCode=503;res.end(JSON.stringify({error:'Refresh unavailable'}));return;}
  res.end(JSON.stringify(path.endsWith('sync-history')?{runs:[],next_offset:null}:payload));return;}
 res.setHeader('Content-Type','text/html');res.end(await readFile('webui/settings/brokers/index.html'));
 }catch(e){res.writeHead(500);res.end(e.message);}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await puppeteer.launch({executablePath:process.env.CHROME_PATH??'/usr/bin/chromium',headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
try{const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.setViewport({width:1100,height:1100});
 await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'networkidle0'});
 assert.equal(await page.$$eval('[data-action="full-sync"]',nodes=>nodes.length),5);assert.equal(await page.$$eval('[data-action="sync"]',nodes=>nodes.length),5);
 holdSync=true;
 await page.click('[data-action="full-sync"][data-id="tiger-A"]');
 await page.waitForSelector('[role="progressbar"]');
 assert.match(await page.$eval('#sync-feedback',node=>node.textContent),/Full sync in progress · tiger account/);
 assert.equal(await page.$eval('[data-action="full-sync"][data-id="tiger-A"]',node=>node.closest('.connector').getAttribute('aria-busy')),'true');
 await page.waitForFunction(()=>document.querySelector('.elapsed').textContent!=='Elapsed: 0s');
 await page.evaluate(()=>document.querySelector('[data-action="full-sync"][data-id="tiger-A"]').click());
 assert.equal(requests.length,1);
 await mkdir('/tmp/invage-full-sync-ui',{recursive:true});
 await page.screenshot({path:'/tmp/invage-full-sync-ui/sync-working.png',fullPage:true});
 holdSync=false;releaseSync();await page.waitForFunction(()=>!document.querySelector('[data-action="full-sync"][data-id="tiger-A"]').disabled);
 assert.match(await page.$eval('#sync-feedback',node=>node.textContent),/Sync complete/);
 assert.equal(await page.$('[role="progressbar"]'),null);
 assert.deepEqual(requests[0],{path:'/api/domain/invage/broker-accounts/tiger-A/sync',body:{full_sync:true}});
 await page.click('[data-action="sync"][data-id="moomoo-A"]');await page.waitForFunction(()=>!document.querySelector('[data-action="sync"][data-id="moomoo-A"]').disabled);
 assert.deepEqual(requests[1],{path:'/api/domain/invage/broker-accounts/moomoo-A/sync',body:{full_sync:false}});
 await page.click('[data-action="manage"][data-id="webull-A"]');await page.waitForSelector('#account-label');assert.equal(await page.$('#sync-frequency'),null);assert.match(await page.$eval('#account-label',node=>node.closest('.manage').textContent),/17:35 Singapore time/);await page.type('#account-label',' changed');
 assert.equal(await page.$eval('[data-action="full-sync"][data-id="webull-A"]',node=>node.disabled),true);
 assert.equal(await page.$eval('[data-action="sync"][data-id="webull-A"]',node=>node.disabled),true);
 await page.click('[data-action="save-account"][data-id="webull-A"]');await page.waitForFunction(()=>!document.querySelector('[data-action="save-account"]').disabled);
 assert.equal(requests[2].path,'/api/domain/invage/broker-accounts/webull-A');assert.equal(Object.hasOwn(requests[2].body,'sync_frequency'),false);assert.equal(requests[2].body.enabled,true);
 payload.automatic_sync.enabled=false;await page.reload({waitUntil:'networkidle0'});await page.click('[data-action="manage"][data-id="webull-A"]');await page.waitForSelector('#account-label');
 assert.match(await page.$eval('#account-label',node=>node.closest('.manage').textContent),/Automatic syncing is disabled/);assert.equal(await page.$('#sync-frequency'),null);
 const tiger=payload.connections.find(c=>c.broker_id==='tiger');Object.assign(tiger,{status:'retrying',sync_retry:{attempts:2,retry_at:new Date().toISOString()},last_sync:{ok:false,error:'Network unavailable'}});
 await page.reload({waitUntil:'networkidle0'});
 const card=await page.$eval('[data-action="sync"][data-id="tiger-A"]',node=>node.closest('.connector').textContent);
 assert.match(card,/Retrying/);assert.match(card,/retry automatically/);assert.doesNotMatch(card,/Sync error/);
 // The same card should show the reason and let the user rotate access.
 const pause='Sync paused. The broker token expired. Update credentials under Manage → Access.';
 Object.assign(tiger,{status:'paused',sync_pause:pause,sync_retry:null,last_sync:{ok:false,error:pause}});
 payload.catalog.find(b=>b.id==='tiger').fields=[{role:'source',id:'token',label:'Token',type:'secret'}];
 syncReply={status:409,body:{error:'sync_paused',message:pause}};
 await page.click('[data-action="sync"][data-id="tiger-A"]');
 await page.waitForFunction(()=>document.getElementById('sync-feedback').textContent.includes('token expired') &&
  !document.querySelector('[data-action="manage"][data-id="tiger-A"]').disabled);
 const tigerCard=()=>page.$eval('[data-action="manage"][data-id="tiger-A"]',node=>node.closest('.connector').textContent);
 assert.match(await tigerCard(),/Paused.*token expired.*Manage → Access/s);
 assert.doesNotMatch(await tigerCard(),/retry automatically|Retrying/);
 holdHistory=true;
 await page.click('[data-action="manage"][data-id="tiger-A"]');
 await page.waitForSelector('#access-token');
 assert.equal(await page.$eval('#access-token',node=>node.type),'password');
 await page.type('#access-token','test-new-access');
 holdHistory=false;releaseHistory();
 await page.waitForFunction(()=>document.querySelector('[data-sync-history]').textContent.includes('No sync runs yet.'));
 assert.equal(await page.$eval('#access-token',node=>node.value),'test-new-access');
 await page.click('[data-action="save-access"][data-id="tiger-A"]');
 await page.waitForFunction(()=>document.querySelector('[data-action="manage"][data-id="tiger-A"]').closest('.connector').textContent.includes('Retrying'));
 assert.equal(requests.at(-1).path,'/api/domain/invage/broker-access/s-tiger');
 assert.equal(requests.at(-1).body.credentials.token,'test-new-access');
 assert.doesNotMatch(await page.$eval('body',node=>node.innerText),/token expired|test-new-access/);
 await page.click('[data-action="manage"][data-id="tiger-A"]');
 // Server outcomes must remain distinct, including a successful sync followed by a failed refresh.
 async function checkOutcome(reply, expected, refreshFailure=false) {
  syncReply=reply;failRefresh=refreshFailure;
  await page.click('[data-action="sync"][data-id="moomoo-A"]');
  await page.waitForFunction(()=>!document.querySelector('[data-action="sync"][data-id="moomoo-A"]').disabled);
  assert.match(await page.$eval('#sync-feedback',node=>node.textContent),expected);
  assert.equal(await page.$('[role="progressbar"]'),null);
  failRefresh=false;
 }
 await checkOutcome({status:202,body:{queued:true,message:'Sync queued for automatic retry.'}},/Sync queued for retry/);
 await checkOutcome({status:200,body:{applied:{deferred:['cash']}}},/Snapshot sections deferred: cash/);
 await checkOutcome({status:200,body:{applied:{historyReconciliationDeferred:true}}},/Historical reconciliation was deferred/);
 await checkOutcome({status:200,body:{applied:{skipped:[{symbol:'TEST',reason:'Missing contract metadata'}]}}},/TEST: Missing contract metadata/);
 await checkOutcome({status:503,body:{error:'Broker unavailable'}},/Broker unavailable.*server may still be processing/);
 await checkOutcome({status:200,body:{applied:{}}},/Sync responded · refresh unavailable/,true);
 await checkOutcome({status:200,body:{applied:{}}},/Sync complete/);
 await page.emulateMediaFeatures([{name:'prefers-reduced-motion',value:'reduce'}]);
 holdSync=true;
 await page.click('[data-action="sync"][data-id="moomoo-A"]');
 await page.waitForSelector('.spinner');
 assert.equal(await page.$eval('.spinner',node=>getComputedStyle(node).animationName),'none');
 await page.setViewport({width:375,height:900});
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 await page.screenshot({path:'/tmp/invage-full-sync-ui/sync-working-mobile.png',fullPage:true});
 holdSync=false;releaseSync();
 await page.waitForFunction(()=>!document.querySelector('[data-action="sync"][data-id="moomoo-A"]').disabled);
 assert.deepEqual(errors,[]);await mkdir('/tmp/invage-full-sync-ui',{recursive:true});await page.screenshot({path:'/tmp/invage-full-sync-ui/brokers.png',fullPage:true});
 await page.setViewport({width:420,height:1000});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);await page.screenshot({path:'/tmp/invage-full-sync-ui/brokers-mobile.png',fullPage:true});
 console.log('Broker UI passed: sync progress, elapsed time, duplicate prevention, success, queued retry, paused sync and credential rotation, partial results, errors, refresh failure, reduced motion, mobile layout and existing account controls.');
}finally{await browser.close();await new Promise(r=>server.close(r));}
