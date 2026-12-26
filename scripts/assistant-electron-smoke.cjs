// Isolated Electron renderer and real Guardian HTTP endpoints, with a minimal test IPC bridge.
const {app,BrowserWindow,ipcMain}=require('electron');
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const tempRoot=require('node:os').tmpdir();
const tmp=fs.mkdtempSync(path.join(tempRoot,'vigil-assistant-smoke-'));
app.once('will-quit',()=>{
  if (path.dirname(tmp)===path.resolve(tempRoot) && path.basename(tmp).startsWith('vigil-assistant-smoke-')) {
    try { fs.rmSync(tmp,{recursive:true,force:true}); } catch { /* Chromium may still hold its cache. */ }
  }
});
app.setPath('userData',tmp);
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function main(){
  const {createVigilServer}=await import('../server/index.mjs');
  fs.writeFileSync(path.join(tmp,'guardian.json'),JSON.stringify({enabled:true,dailyMinutes:5,companionEnabled:true,companionPort:0}));
  const server=createVigilServer({dataDir:tmp,host:'127.0.0.1',port:0,localTrial:true});
  const info=await server.start();
  const {deviceToken}=server.store.pairDevice(info.pairingCode);
  server.store.state.onboardingDone=true;
  const snap={...server.store.getClientSnapshot(),agentBrain:{localGuardian:true}};
  const post=async(url,key,body,headers={})=>{
    const res=await fetch(url,{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+key,...headers},body:JSON.stringify(body)});
    const data=await res.json();
    if(!res.ok) throw Error(res.status+' '+data.error);
    return data;
  };
  const manage=body=>post(info.url+'/api/guardian/companions',info.adminToken,body,{'X-Device-Token':deviceToken});
  const {localUrl,prompt}=await manage({action:'invite'});
  const pair=(key,body)=>post(localUrl+'/api/companion/pair',key,body);
  const session=await pair(/Bearer ([\w-]{43})/.exec(prompt)[1],{action:'claim',name:'Smoke'});
  const {pending}=await manage({action:'list'});
  await manage({action:'approve',id:pending[0].id,goalScope:'all'});
  const peer=await pair(session.session,{action:'poll'});
  const call=async body=>(await post(localUrl+'/api/companion',peer.token,body)).result;
  const preload=path.join(tmp,'preload.cjs');
  fs.writeFileSync(preload,`
    const {contextBridge,ipcRenderer}=require('electron');
    contextBridge.exposeInMainWorld('smoke',{
      snapshot:()=>ipcRenderer.invoke('snapshot'),
      manage:input=>ipcRenderer.invoke('manage',input)
    });`);
  ipcMain.handle('snapshot',()=>snap);
  let stopping=false;
  ipcMain.handle('manage',async (_,input)=>{
    try { return await manage(input); } catch (error) { if (!stopping) throw error; }
  });
  const win=new BrowserWindow({show:false,webPreferences:{preload,backgroundThrottling:false}});
  const html=fs.readFileSync(path.resolve('dist/index.html'),'utf8');
  const script=html.match(/src="[^"]*\/(index-[\w-]+\.js)"/)[1];
  // Use the built renderer in a temporary profile. No access to production IPC or credentials.
  const entry=path.join(tmp,'index.html');
  fs.cpSync(path.resolve('dist/assets'),path.join(tmp,'assets'),{recursive:true});
  fs.writeFileSync(entry,`<div id="root"></div><script>
    window.vigilDesktop=new Proxy({
      isDesktop:true,getSnapshot:smoke.snapshot,manageCompanions:smoke.manage,
      getRuntimeStatus:async()=>({isDesktop:true,serverOnline:true,watcherReady:true,connectionMode:'local',paired:true,signatureValid:true}),
      getUpdateState:async()=>({phase:'idle'}),guardianRequest:async()=>({history:[],remaining:5,daily:5}),
      getLocalGuardianConfig:async()=>({enabled:true,dailyMinutes:5,companionEnabled:true})
    },{get:(o,k)=>o[k]??(String(k).startsWith('on')?()=>()=>{}:async()=>null)});
  </script><script type="module" src="./assets/${script}"></script>`);
  const load=async()=>{
    await win.loadFile(entry);
    for(let i=0;i<80;i++){
      if((await call({action:'discover'})).permissions.desktop)return;
      await delay(150);
    }
    throw Error('Desktop not ready');
  };
  const send=async input=>{
    let reply=await call(input);
    for(let i=0;i<80 && ['accepted','pending'].includes(reply.status);i++){
      await delay(100);
      reply=await call({action:'vigil_goal_receipt',id:input.id});
    }
    assert.equal(reply.status,'synced',JSON.stringify(reply));
    return reply.result;
  };
  try {
    await load();
    const create={action:'vigil_create_goal',id:'smoke1',name:'Listening',children:[{name:'Review'}]};
    const {goalIds}=await send(create);
    const list=await send({action:'vigil_list_goals',id:'smoke2'});
    assert.equal(list.items.length,2);
    assert.equal(list.items[0].goalId,goalIds[0]);
    await send({action:'vigil_update_goal',id:'smoke3',goalId:goalIds[0],baseRevision:list.items[0].revision,patch:{name:'Changed'}});
    await load();
    const after=await send({action:'vigil_list_goals',id:'smoke4'});
    assert.equal(after.items[0].name,'Changed');
    await manage({action:'disable_goals',id:peer.id});
    await assert.rejects(call(create),/403/);
    console.log('PASS Electron + Guardian discovery, create, read, update, reload, disable');
  } finally {
    stopping=true;
    win.destroy();
    await server.stop();
  }
}
app.whenReady().then(main).then(()=>app.exit(0),error=>{console.error(error);app.exit(1)});
