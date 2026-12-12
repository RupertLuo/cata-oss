// Public WeChat material only. A disposable, sandboxed browser has no product or
// user's Chrome cookies; verification pages are rejected, never solved here.
export function validArticleUrl(value) {
  try { const u=new URL(value); return u.protocol==="https:" && u.hostname==="mp.weixin.qq.com" && !u.username && !u.password && (!u.port || u.port==="443") && (u.pathname==="/s" || u.pathname.startsWith("/s/")); } catch { return false; }
}
export function allowedResource(value) {
  try { const u=new URL(value); return u.protocol==="https:" && (!u.port || u.port==="443") && !u.username && !u.password && (u.hostname==="mp.weixin.qq.com" || u.hostname==="res.wx.qq.com" || u.hostname==="mmbiz.qpic.cn" || u.hostname==="mmbiz.qlogo.cn"); } catch { return false; }
}
const EXTRACT = `(() => {
  const root=document.querySelector('#js_content');
  if(!root) return null;
  const text=(root.innerText || root.textContent || '').trim().slice(0,8000);
  const candidates=[document.querySelector('meta[property="og:image"]')?.content,...Array.from(root.querySelectorAll('img')).filter(e=>!['width','height'].some(k=>Number(e.getAttribute(k)||80)<80)).map(e=>e.getAttribute('data-src')||e.getAttribute('data-original')||e.getAttribute('src'))];
  const imageUrl=candidates.find(value=>{try{const u=new URL(value,location.href);return u.protocol==='https:'&&!u.username&&!u.password&&(!u.port||u.port==='443')&&(u.hostname==='qpic.cn'||u.hostname.endsWith('.qpic.cn'));}catch{return false;}})||null;
  return text.length>=120 || imageUrl ? {text,imageUrl} : null;
})()`;
export function createHomeArticleReader({BrowserWindow,session}) {
  let active=0;const windows=new Set();let stopped=false;
  const partition=session.fromPartition("home-article-public",{cache:false});
  partition.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
  partition.setPermissionCheckHandler(()=>false);
  partition.on("will-download",(event,item)=>{event.preventDefault();item.cancel();});
  partition.webRequest.onBeforeRequest((request,callback)=>callback({cancel:!allowedResource(request.url)}));
  return {
    async read(command) {
      if(stopped || !validArticleUrl(command.url) || active>=4) return {ok:false,error:"article_reader_unavailable"};
      active+=1;let win;let timer;
      try {
        win=new BrowserWindow({show:false,width:960,height:720,webPreferences:{session:partition,sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,backgroundThrottling:false}});
        windows.add(win);
        win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
        win.webContents.on('will-navigate',(event,url)=>{if(!validArticleUrl(url))event.preventDefault();});
        const material=await Promise.race([
          (async()=>{await win.loadURL(command.url);if(!validArticleUrl(win.webContents.getURL()))return null;return win.webContents.executeJavaScript(EXTRACT);})(),
          new Promise(resolve=>{timer=setTimeout(()=>resolve(null),12000);}),
        ]);
        return material ? {ok:true,material} : {ok:false,error:"article_material_unavailable"};
      } catch {return {ok:false,error:"article_material_unavailable"};}
      finally {clearTimeout(timer);if(win){windows.delete(win);if(!win.isDestroyed())win.destroy();}active-=1;}
    },
    stop(){stopped=true;for(const win of windows){if(!win.isDestroyed())win.destroy();}windows.clear();},
  };
}
