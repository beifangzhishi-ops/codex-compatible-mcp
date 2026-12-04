import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createProjectManagementServer } from '../src/controller/project-management-web.mjs';
import { WebFullAccess } from '../src/controller/web-full-access.mjs';
import { GlobalRules } from '../src/controller/global-rules.mjs';
import { chromium } from 'playwright-core';

test('project management page opens without login, accepts tracking parameters and protects actions against CSRF', async () => {
  const calls=[];
  let listCalls=0;
  const grants=new WebFullAccess();
  const globalRules=new GlobalRules();
  const server=createProjectManagementServer({webFullAccess:grants,globalRules},{
    port:4193, publicOrigin:'https://owner.example.ts.net:4193',
    list:async()=>{listCalls++;return {environments:[{id:'worker',state:'normal',projects:[{project_id:'demo',root:'C:\\demo'},{project_id:'260923',root:'C:\\中期答辩260923'},...(calls.some(c=>c.action==='register')?[{project_id:'new & project',root:'C:\\new & project'}]:[])]},{id:'other',state:'normal',projects:[{project_id:'demo',root:'C:\\demo'}]}]};},
    manage:async(_,action,args)=>{calls.push({action,args});if(args.workspace_id==='missing')throw Error('Project missing');return {workspace_handle:'00000000-0000-4000-8000-000000000001',workspace_id:action==='register'?'new & project':args.workspace_id,environment_id:args.environment_id};}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const host='127.0.0.1:4193', origin='http://'+host;
  const request=(method,headers,body,requestPath="/")=>new Promise((resolve,reject)=>{
    const req=http.request(base+requestPath,{method,headers},res=>{
      let text='';res.setEncoding('utf8');res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,headers:{get:n=>Array.isArray(res.headers[n])?res.headers[n][0]:res.headers[n]},text:async()=>text}));
    });req.on('error',reject);req.end(body);
  });
  const post=(fields,extra={})=>request('POST',{Host:host,Origin:origin,'Content-Type':'application/x-www-form-urlencoded',...extra},new URLSearchParams(fields).toString());
  const get=(extra={},requestPath='/')=>request('GET',{Host:host,...extra},undefined,requestPath);
  try{
    const landing=await get({},'/?utm_source=chatgpt.com');
    assert.equal(landing.status,200);
    // Native browser form POSTs must retain their same-origin Origin header.
    assert.equal(landing.headers.get('referrer-policy'),'same-origin');
    const dashboard=await landing.text();
    assert.match(dashboard,/demo/);
    assert.match(dashboard,/C:\\中期答辩260923/);
    assert.match(dashboard,/id="project-search" type="search"/);
    assert.match(dashboard,/各电脑内按最近活跃排序，刷新后更新顺序。/);
    assert.ok(dashboard.indexOf('<strong>demo</strong>') < dashboard.indexOf('<strong>260923</strong>'));
    assert.match(dashboard,/\.project\[hidden\]\{display:none\}/);
    assert.equal(landing.headers.get('content-type'),'text/html; charset=utf-8');
    assert.match(dashboard,/<article class="project"><div class="project-info"><strong>demo<\/strong><div class="muted project-path" tabindex="0">C:\\demo<\/div><\/div><div class="actions">/);
    assert.match(dashboard,/\.project-info\{flex:1;min-width:0\}/);
    assert.match(dashboard,/\.project-path\{[^}]*white-space:nowrap;overflow-x:auto/);
    assert.match(dashboard,/\.project \.actions\{flex:none;flex-wrap:nowrap/);
    assert.match(dashboard,/<form method="post" action="\/" data-handle>/);
    assert.match(dashboard,/复制工作区句柄<\/button>/);
    assert.doesNotMatch(dashboard,/获取工作区句柄<\/button>/);
    assert.match(dashboard,/<div class="handle-result" hidden>/);
    assert.match(landing.headers.get('content-security-policy'),/connect-src 'self'/);
    assert.match(dashboard,/name="action" value="register"/);
    assert.doesNotMatch(dashboard,/name="action" value="(?:create|existing)"/);
    assert.doesNotMatch(dashboard,/<input name="workspace_id"/);
    assert.doesNotMatch(dashboard,/name="action" value="login"/);
    assert.equal(listCalls,1);
    const cookie=landing.headers.get('set-cookie').split(';')[0];
    assert.equal((await post({action:'handle',environment_id:'worker',workspace_id:'demo'})).status,403);
    const csrf=dashboard.match(/name="csrf" value="([^"]+)"/)[1];
    const revision=globalRules.read().revision;
    assert.match(dashboard,/name="rules"/);
    assert.match(dashboard,/historical compatibility/);
    const rulesForm={action:'rules_save',csrf,revision,rules:'中文 <script>alert(1)</script>'};
    assert.equal((await post({...rulesForm,csrf:'wrong'},{Cookie:cookie})).status,403);
    assert.equal((await post(rulesForm,{Cookie:cookie,Origin:'https://evil.example'})).status,403);
    assert.equal(globalRules.read().revision,revision);
    assert.equal((await post(rulesForm,{Cookie:cookie})).status,303);
    assert.equal(globalRules.read().text,rulesForm.rules);
    assert.match(await (await get({Cookie:cookie})).text(),/中文 &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.equal((await post({...rulesForm,rules:'stale'},{Cookie:cookie})).status,303);
    assert.equal(globalRules.read().text,rulesForm.rules);
    assert.equal((await post({action:'handle',csrf:'wrong',environment_id:'worker',workspace_id:'demo'},{Cookie:cookie})).status,403);
    assert.equal((await post({action:'handle',csrf,environment_id:'worker',workspace_id:'demo'},{Cookie:cookie,Origin:'https://evil.example'})).status,403);
    assert.equal((await post({action:'grant_issue',csrf,duration_seconds:'60'},{Cookie:cookie,Origin:'null'})).status,403);
    assert.equal(calls.length,0);
    assert.equal((await post({action:'grant_issue',csrf:'wrong',duration_seconds:'60'},{Cookie:cookie})).status,403);
    assert.equal((await post({action:'grant_issue',csrf,duration_seconds:'60'},{Cookie:cookie,Origin:'https://evil.example'})).status,403);
    assert.deepEqual(grants.list(),[]);
    assert.equal((await post({action:'grant_issue',csrf,duration_seconds:'60'},{Cookie:cookie})).status,303);
    const [grant]=grants.list();
    assert.equal(grants.authorize(grant.full_access_grant_id),true);
    assert.match(await (await get({Cookie:cookie})).text(),new RegExp(grant.full_access_grant_id));
    assert.match(await (await get({Cookie:cookie})).text(),new RegExp(grant.full_access_grant_id));
    assert.equal((await post({action:'grant_revoke',csrf,grant_id:grant.full_access_grant_id},{Cookie:cookie})).status,303);
    assert.throws(()=>grants.authorize(grant.full_access_grant_id),/unknown or expired/);
    assert.deepEqual(grants.list(),[]);
    const beforeHandle=listCalls;
    const handleResponse=await post({action:'handle',csrf,environment_id:'worker',workspace_id:'demo'},{Cookie:cookie});
    assert.equal(handleResponse.status,200);
    assert.equal(handleResponse.headers.get('content-type'),'application/json; charset=utf-8');
    assert.equal(handleResponse.headers.get('cache-control'),'no-store');
    assert.equal(calls.length,1);
    const handleText='CCM 项目：demo（worker）\nworkspace_handle: 00000000-0000-4000-8000-000000000001';
    assert.deepEqual(JSON.parse(await handleResponse.text()),{handleText});
    assert.equal(listCalls,beforeHandle);
    const handlePage=await (await get({Cookie:cookie})).text();
    assert.doesNotMatch(handlePage,/00000000-0000-4000-8000-000000000001|工作区句柄已就绪/);
    const missing=await post({action:'handle',csrf,environment_id:'worker',workspace_id:'missing'},{Cookie:cookie});
    assert.deepEqual(JSON.parse(await missing.text()),{error:'Project missing'});
    assert.equal((await post({action:'register',csrf,environment_id:'worker',path:'C:\\new & project'},{Cookie:cookie})).status,303);
    const registeredPage=await (await get({Cookie:cookie})).text();
    assert.match(registeredPage,/<article class="project"><div class="project-info"><strong>new &amp; project<\/strong>[^]*?<div class="handle-result"><div role="status" data-status>项目已注册，可复制工作区句柄<\/div><code>CCM 项目：new &amp; project（worker）\nworkspace_handle: 00000000-0000-4000-8000-000000000001<\/code>/);
    assert.doesNotMatch(await (await get({Cookie:cookie})).text(),/00000000-0000-4000-8000-000000000001/);
    const remoteHost='owner.example.ts.net:4193';
    const remote=await get({Host:remoteHost},'/?utm_source=chatgpt.com');
    assert.equal(remote.status,200);
    assert.match(remote.headers.get('set-cookie'),/; Secure/);
    const remoteCookie=remote.headers.get('set-cookie').split(';')[0];
    const remoteCsrf=(await remote.text()).match(/name="csrf" value="([^"]+)"/)[1];
    const remoteHandle=await post({action:'handle',csrf:remoteCsrf,environment_id:'other',workspace_id:'demo'},{Host:remoteHost,Origin:'https://'+remoteHost,Cookie:remoteCookie});
    assert.equal(remoteHandle.status,200);
    assert.deepEqual(JSON.parse(await remoteHandle.text()),{handleText:handleText.replace('（worker）','（other）')});
    assert.equal(calls.length,4);
    assert.equal((await get({},'/not-found')).status,404);
    assert.equal((await get({Host:'evil.example'})).status,404);
  }finally{await new Promise(resolve=>server.close(resolve));}
});

test('browser copies inline, clears success and retains a manual fallback on clipboard denial', {skip:!process.env.CCM_TEST_MANAGEMENT_BROWSER}, async()=>{
  const probe=http.createServer();
  await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));
  const port=probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  const server=createProjectManagementServer({webFullAccess:new WebFullAccess(),globalRules:new GlobalRules()},{port,
    list:async()=>({environments:[{id:'worker',state:'normal',projects:[{project_id:'demo',root:'C:\\demo'},{project_id:'second',root:'C:\\second'}]},{id:'other',state:'normal',projects:[{project_id:'demo-other',root:'D:\\中文目录\\demo-other'}]}]}),
    manage:async(_,action,args)=>({workspace_id:args.workspace_id,environment_id:args.environment_id,workspace_handle:'00000000-0000-4000-8000-000000000001'})
  });
  await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  let browser;
  try{
    browser=await chromium.launch({executablePath:process.env.CCM_TEST_MANAGEMENT_BROWSER,headless:true});
    const context=await browser.newContext({permissions:['clipboard-read','clipboard-write'],viewport:{width:390,height:844}});
    const page=await context.newPage();
    const url='http://127.0.0.1:'+port+'/';
    const handleText='CCM 项目：demo（worker）\nworkspace_handle: 00000000-0000-4000-8000-000000000001';
    await page.goto(url);
    const search=page.getByRole('searchbox',{name:'搜索项目'});
    const visible=page.locator('.project:visible .project-info strong');
    await search.fill(' DEMO ');
    assert.deepEqual(await visible.allTextContents(),['demo','demo-other']);
    assert.equal(await page.locator('#project-search-status').textContent(),'匹配 2 / 3 个项目');
    await search.fill('中文目录');
    assert.deepEqual(await visible.allTextContents(),['demo-other']);
    await search.fill('missing');
    assert.equal(await visible.count(),0);
    assert.equal(await page.locator('#project-search-status').textContent(),'未找到匹配的项目');
    assert.equal(await page.getByRole('button',{name:'注册项目'}).count(),2);
    assert.equal(await page.getByRole('button',{name:'保存规则'}).isVisible(),true);
    await search.fill('');
    assert.equal(await visible.count(),3);
    assert.equal(await page.locator('#project-search-status').textContent(),'');
    assert.equal(page.url(),url);
    await page.clock.install();
    const row=page.locator('.project').nth(0),panel=row.locator('.handle-result');
    await search.fill('demo');
    await row.getByRole('button',{name:'复制工作区句柄',exact:true}).click();
    await panel.getByText('已复制到剪贴板',{exact:true}).waitFor();
    assert.equal(await panel.locator('code').textContent(),handleText);
    assert.equal((await page.evaluate(()=>navigator.clipboard.readText())).replaceAll('\r\n','\n'),handleText);
    assert.equal(await page.locator('.handle-result:visible').count(),1);
    const info=await row.locator('.project-info').boundingBox(),box=await panel.boundingBox();
    assert.ok(box.y>=info.y+info.height);
    assert.equal(page.url(),url);
    await page.clock.fastForward(12000);
    assert.equal(await panel.isVisible(),false);
    await search.fill('');
    await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{write:()=>Promise.reject(Error('denied')),writeText:()=>Promise.reject(Error('denied'))},configurable:true}));
    await row.getByRole('button',{name:'复制工作区句柄',exact:true}).click();
    await panel.getByText('自动复制失败，请手动复制下方文本',{exact:true}).waitFor();
    assert.equal(await panel.locator('code').textContent(),handleText);
    await page.clock.fastForward(20000);
    assert.equal(await panel.isVisible(),true);
    const second=page.locator('.project').nth(1);
    await second.getByRole('button',{name:'复制工作区句柄',exact:true}).click();
    await second.getByText('自动复制失败，请手动复制下方文本',{exact:true}).waitFor();
    assert.equal(await panel.isVisible(),false);
    assert.equal(await second.locator('code').textContent(),handleText.replace('demo','second'));
    await second.getByRole('button',{name:'关闭',exact:true}).click();
    assert.equal(await page.locator('.handle-result:visible').count(),0);
  }finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
});
