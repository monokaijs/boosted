import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { before, after, test } from 'node:test';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const artifactDir = process.env.HISTORY_REVIEW_DIR;
const requests = [];
const assertions = [];
let server, browser, baseUrl;
let failTool = true;
const chat = { id: 'chat', title: 'History', status: 'idle', cwd: '/repo', preview: '', source: 'cli', updatedAt: '2026-10-01', isPinned: false };
const options = { models: [{ id: 'model', model: 'model', displayName: 'Model', defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ id: 'high' }], inputModalities: [] }], accessModes: [{ id: 'fullAccess', label: 'Full access' }], defaultModel: 'model', defaultAccessMode: 'fullAccess' };
const agentBase = { id: 'agent', profile: { name: 'Nova', personality: '' }, status: 'idle', accountId: null, error: null, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', followUps: [] };
const taskBase = { id: 'task', projectId:'project', title:'Task history',description:'Review the conversation',status:'ready',branchName:'branch',worktreePath:'/repo',baseBranch:'main',accessMode:'fullAccess',createdBy:'user',createdAt:'2026-10-01',updatedAt:'2026-10-01',additions:0,deletions:0,attachments:[] };
const groupBase = { id: 'group', name: 'Team', memberIds: ['agent'], memberRoles: { agent: { role: 'coordinator', roles: ['coordinator'], responsibilities: '' } }, members: [{ id: 'agent', profile: agentBase.profile, accountId: null }], stopped: false, projectId: null, workingDirectory: null, version: 1, messageCount: 1000, deliveries: [], tasks: [], executions: [], receipts: [], reviews: [], requests: [], createdAt: agentBase.createdAt, updatedAt: agentBase.updatedAt };
function messages(surface, end) {
  return Array.from({ length: Math.min(50,end) }, (_, index) => {
    const n = Math.max(0,end-50)+index;
    const role = n%2 ? 'assistant' : 'user';
    const item = { id: `m${n}`, role, sequence: n, content: `Message ${n} — ${'history text '.repeat(12)}`, createdAt: new Date(Date.UTC(2026,9,1,0,n)).toISOString() };
    if (surface === 'coding') return { ...item, role: n === 998 ? 'assistant' : role, kind: n === 998 ? 'tool' : 'message', ...(n === 998 ? { content: '**Command** · completed', detailRevision: 'rev1' } : {}) };
    if (surface === 'task') return { id:n+1, taskId:'task', kind:role==='user'?'user_message':'agent_message', payload:{text:item.content}, createdAt:item.createdAt };
    if (surface === 'group') return { ...item, sequence: n+1, groupId: 'group', rootId: item.id, senderType: role === 'user' ? 'user' : 'agent', senderId: role === 'user' ? 'user' : 'agent', senderName: role === 'user' ? 'User' : 'Nova', recipientIds: [], kind: 'message' };
    return item;
  });
}
function page(surface, before) {
  const end = before == null ? 1000 : ['group','task'].includes(surface) ? Number(before)-1 : Number(before.replace(/^m/,''));
  const data = messages(surface,end);
  return { messages: data, olderCursor: end > 50 ? ['group','task'].includes(surface) ? String(end-49) : `m${end-50}` : null };
}
const fixture = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><style>*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}</style><div id="root"></div><script type="module">
import '/src/index.css';
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiClientProvider } from '/src/lib/api-context.tsx';
import { CodexChatPanel } from '/src/components/panels/codex-chat-panel.tsx';
import { TaskPanel } from '/src/components/panels/chat-panel.tsx';
import { GroupPanel } from '/src/features/groups/group-panel.tsx';
import { AssistantPage } from '/src/features/agents/components/session/assistant-page.tsx';
import { apiClient } from '/src/features/agents/lib/api-client.ts';
import { useAppStore } from '/src/lib/store.ts';
import { applyCodexEvent } from '/src/lib/codex-chat-state.ts';
const surface = new URL(location.href).searchParams.get('surface') || 'coding';
const get = async path => { const r=await fetch(path); if(!r.ok)throw new Error('Detail temporarily unavailable'); return r.json(); };
const options = ${JSON.stringify(options)};
const client = { task:async()=>(${JSON.stringify(taskBase)}), taskHistory:(_,before)=>get('/fixture/task'+(before?'?before='+before:'')), profileId:'review', cancelRequests:()=>{}, codexChat:()=>get('/fixture/coding'), codexHistory:(_,before)=>get('/fixture/coding?before='+before), codexToolDetail:()=>get('/fixture/tool'), threadCodexOptions:async()=>options, codexApprovals:async()=>[], projects:async()=>[], codexChats:async()=>[], featureRequest:async(path)=> {
  if(path==='/agents')return [];
  if(path.includes('?before=')) { const p=await get('/fixture/group?before='+path.split('?before=')[1]); return p.messages; }
  return get('/fixture/group');
} };
apiClient.assistant.read=()=>get('/fixture/agent');
apiClient.assistant.history=(_,before)=>get('/fixture/agent?before='+before);
apiClient.providerAccounts.list=async()=>[];
useAppStore.setState({user:{id:'user',username:'User'},activeMachineId:'review',selectedTaskId:'task'});
const queryClient = new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false}}});
window.queryClient=queryClient;
window.arrive=()=>applyCodexEvent(queryClient,{threadId:'chat',method:'item/completed',message:{id:'m1000',role:'assistant',kind:'message',content:'Live arrival during pagination'}});
window.updateChat=event=>applyCodexEvent(queryClient,{threadId:'chat',turnId:'live',...event});
const shell = { agents:[${JSON.stringify(agentBase)}], chats:[], chatAccounts:[], recentWorkspaces:[], updateAgent:()=>{}, selectManagementView:()=>{} };
const panel = surface==='task' ? h(TaskPanel) : surface==='group' ? h(GroupPanel,{groupId:'group'}) : surface==='agent' ? h(AssistantPage,{shell,agentId:'agent'}) : h(CodexChatPanel,{threadId:'chat'});
createRoot(document.getElementById('root')).render(h(QueryClientProvider,{client:queryClient},h(ApiClientProvider,{client},h('main',{style:{height:'100dvh',display:'flex',flexDirection:'column'}},panel))));
</script></body></html>`;
before(async () => {
  server = await createServer({ configFile: fileURLToPath(new URL('../vite.config.ts',import.meta.url)), root: fileURLToPath(new URL('..',import.meta.url)), server:{host:'127.0.0.1',port:0}, plugins:[{name:'history-fixture',configureServer(vite){vite.middlewares.use(async(req,res,next)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/__history'){res.setHeader('Content-Type','text/html');res.end(await vite.transformIndexHtml(req.url,fixture));return;}
    if(!url.pathname.startsWith('/fixture/'))return next();
    const surface=url.pathname.slice('/fixture/'.length);
    let data;
    if(surface==='tool') { requests.push({surface,bytes:0}); if(failTool){failTool=false;res.statusCode=503;res.end('{}');return;} data={id:'m998',kind:'tool',role:'assistant',content:'Full tool arguments and output loaded on demand'}; }
    else { const p=page(surface,url.searchParams.get('before')); data=surface==='coding' ? {...p,chat} : surface==='agent' ? {...agentBase,...p} : surface==='task' ? p : {...groupBase,...p}; requests.push({surface,before:url.searchParams.get('before'),messages:p.messages.length,bytes:Buffer.byteLength(JSON.stringify(data))}); }
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify(data));
  });}}] });
  await server.listen();baseUrl='http://127.0.0.1:'+server.httpServer.address().port;browser=await chromium.launch({headless:true,...(process.env.HISTORY_BROWSER_CHANNEL ? { channel: process.env.HISTORY_BROWSER_CHANNEL } : {})});
  if(artifactDir)await mkdir(artifactDir,{recursive:true});
});
after(async()=>{if(artifactDir){await writeFile(artifactDir+'/browser-network.json',JSON.stringify(requests,null,2));await writeFile(artifactDir+'/browser-assertions.json',JSON.stringify(assertions,null,2));}await browser?.close();await server?.close();});
for(const surface of ['group','agent','coding','task'])test(surface+' loads earlier history when scrolling up and preserves the visible message',async()=>{
  const tab=await browser.newPage({viewport:{width:1100,height:800}});
  let releaseOlderPage;
  const olderPage = new Promise(resolve => { releaseOlderPage = resolve; });
  try{
    await tab.route(url => url.pathname === '/fixture/'+surface && url.searchParams.has('before'), async route => {
      await olderPage;
      await route.continue();
    });
    await tab.goto(baseUrl+'/__history?surface='+surface);
    const key=surface==='coding'?['codex-chat','chat']:surface==='group'?['groups','group']:surface==='task'?['events','task']:['assistant-state','agent'];
    await tab.waitForFunction(key=>window.queryClient.getQueryData(key)?.messages.length===50,key);
    assert.equal(await tab.getByRole('button',{name:'Load earlier messages',exact:true}).count(),0);
    assert.equal(requests.filter(r=>r.surface==='tool').length,0);
    const viewport=tab.locator(surface==='coding'?'.codex-thread-viewport':surface==='task'?'[data-radix-scroll-area-viewport]':'.assistant-conversation-scroll');
    const selector=surface==='coding'?'[id^="codex-message-"]':'[data-history-id]';
    await viewport.locator(selector).first().waitFor();
    await viewport.evaluate(async (node) => {
      node.scrollTop = 160;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    assert.equal(requests.filter(r=>r.surface===surface&&r.before!==null).length,0);
    const { id, before } = await viewport.evaluate((node, selector) => {
      node.scrollTop = 24;
      const visible = Array.from(node.querySelectorAll(selector)).find(el => el.getBoundingClientRect().bottom > node.getBoundingClientRect().top);
      return { id: visible.getAttribute(selector.includes('data-history') ? 'data-history-id' : 'id'), before: visible.getBoundingClientRect().y };
    }, selector);
    const retained=surface==='coding'?tab.locator('[id="'+id+'"]'):tab.locator('[data-history-id="'+id+'"]');
    const skeleton = viewport.locator('[data-slot="history-loading-skeleton"]');
    await skeleton.waitFor();
    const skeletonBox = await skeleton.boundingBox();
    const viewportBox = await viewport.boundingBox();
    assert.ok(skeletonBox.y >= viewportBox.y && skeletonBox.y + skeletonBox.height <= viewportBox.y + viewportBox.height);
    assert.ok(Math.abs((await retained.boundingBox()).y - before) < 3, 'skeleton shifted the visible message');
    releaseOlderPage();
    await tab.waitForFunction(key=>window.queryClient.getQueryData(key)?.messages.length===100,key);
    await skeleton.waitFor({state:'detached'});
    await tab.waitForTimeout(200);const after=(await retained.boundingBox()).y;
    assert.ok(Math.abs(after-before)<3,'anchor shifted '+(after-before)+'px');
    assert.equal(requests.filter(r=>r.surface===surface&&r.before!==null).length,1);
    assertions.push({surface,initialMessages:50,messagesAfterOlderPage:100,scrollAnchorShiftPx:after-before,detailRequestsBeforeExpansion:requests.filter(r=>r.surface==='tool').length});
    if(artifactDir)await tab.screenshot({path:artifactDir+'/'+surface+'-paginated.png'});
  }finally{releaseOlderPage();await tab.close();}
});
test('existing coding tool disclosure fetches only on expansion and supports retry and cached reopen',async()=>{
  const tab=await browser.newPage({viewport:{width:1100,height:800}});
  try{
    await tab.goto(baseUrl+'/__history?surface=coding');await tab.locator('.codex-thread-viewport [id^="codex-message-"]').first().waitFor();
    assert.equal(requests.filter(r=>r.surface==='tool').length,0);
    await tab.getByRole('button',{name:/Worked for/}).last().click();
    assert.equal(requests.filter(r=>r.surface==='tool').length,0);
    const disclosure=tab.locator('.codex-activity-item summary').last();await disclosure.click();
    await tab.getByRole('button',{name:'Retry tool details'}).waitFor();assert.equal(requests.filter(r=>r.surface==='tool').length,1);
    await tab.getByRole('button',{name:'Retry tool details'}).click();await tab.getByText('Full tool arguments and output loaded on demand').waitFor();
    assert.equal(requests.filter(r=>r.surface==='tool').length,2);
    await disclosure.click();await disclosure.click();await tab.waitForTimeout(100);assert.equal(requests.filter(r=>r.surface==='tool').length,2);
    assertions.push({surface:'coding-tool',detailRequestsBeforeExpansion:0,detailRequestsAfterActivityExpansion:0,detailRequestsAfterToolExpansion:1,detailRequestsAfterRetry:2,detailRequestsAfterCachedReopen:2});
    if(artifactDir)await tab.screenshot({path:artifactDir+'/tool-expanded.png'});
  }finally{await tab.close();}
});

test('chat image attachments render automatically when scrolled into view', async () => {
  const tab = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  try {
    await tab.route('**/fixture/coding', async route => {
      const history = page('coding', null);
      for (const [index, name] of [[20, 'older.svg'], [49, 'latest.svg']]) {
        history.messages[index].attachments = [{ name, mimeType: 'image/svg+xml', url: baseUrl + '/' + name }];
      }
      await route.fulfill({ json: { ...history, chat } });
    });
    const requested = new Set();
    await tab.route(/\/(older|latest)\.svg$/, async route => {
      requested.add(new URL(route.request().url()).pathname);
      await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20"/></svg>' });
    });
    await tab.goto(baseUrl + '/__history?surface=coding');
    const latest = tab.getByRole('img', { name: 'latest.svg' });
    await latest.waitFor();
    await latest.evaluate(image => image.decode());
    assert.equal(requested.has('/older.svg'), false);
    await tab.getByRole('button', { name: 'View older.svg' }).scrollIntoViewIfNeeded();
    const older = tab.getByRole('img', { name: 'older.svg' });
    await older.waitFor();
    await older.evaluate(image => image.decode());
    assert.ok(requested.has('/older.svg'));
    assert.equal(await tab.getByRole('dialog').count(), 0);
  } finally {
    await tab.close();
  }
});

test('coding history preserves an open activity, composer draft and streamed edits during a prepend', async () => {
  const tab = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  try {
    await tab.route('**/fixture/coding?before=*', async route => { await gate; await route.continue(); });
    await tab.goto(baseUrl + '/__history?surface=coding');
    const activity = tab.getByRole('button', { name: /Worked for/ }).last();
    await activity.click();
    const original = await activity.elementHandle();
    const composer = tab.getByRole('textbox', { name: 'Message Codex' });
    await composer.fill('Reviewing the previous turn');
    const request = tab.waitForRequest('**/fixture/coding?before=*');
    await tab.locator('.codex-thread-viewport').evaluate(node => {
      node.scrollTop = 0;
      node.dispatchEvent(new WheelEvent('wheel', { deltaY: -80 }));
    });
    await request;
    await tab.evaluate(() => {
      window.updateChat({ method: 'item/agentMessage/delta', itemId: 'm999', delta: ' first' });
      window.updateChat({ method: 'item/agentMessage/delta', itemId: 'm999', delta: ' second' });
      window.updateChat({ method: 'item/completed', message: { id: 'm998', role: 'assistant', kind: 'tool', content: '**Command revised**' } });
    });
    await tab.locator('#codex-message-m999').filter({ hasText: 'first second' }).waitFor();
    await tab.getByText('Command revised', { exact: true }).waitFor();
    release();
    await tab.locator('#codex-message-m900').waitFor({ state: 'attached' });
    assert.equal(await original.evaluate(node => node.isConnected && node.ariaExpanded === 'true'), true);
    assert.equal(await composer.inputValue(), 'Reviewing the previous turn');
    assert.match(await tab.locator('#codex-message-m999').innerText(), /first second$/);
    assert.equal(await tab.locator('.codex-activity-item summary').filter({ hasText: 'Command revised' }).count(), 1);
  } finally {
    release();
    await tab.close();
  }
});
