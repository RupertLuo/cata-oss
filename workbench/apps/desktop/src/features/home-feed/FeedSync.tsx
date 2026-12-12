import { useEffect, useState } from "react";
import type { FeedSyncResource, FeedSyncAction } from "../../local-backend/selected-channel/home/feed";
export function FeedSync({sync,onRestored}:{sync:(action:FeedSyncAction,revision:number|null)=>Promise<FeedSyncResource>;onRestored():void}) {
  const [state,setState]=useState<FeedSyncResource|null>(null);const [busy,setBusy]=useState(false);const [message,setMessage]=useState("");const [confirm,setConfirm]=useState<"upload"|"download"|null>(null);
  useEffect(()=>{let cancelled=false;void sync("status",null).then(s=>{if(!cancelled)setState(s);},()=>{if(!cancelled)setMessage("云端状态暂不可用，稍后可重试。");});return()=>{cancelled=true;};},[sync]);
  const run=async(action:FeedSyncAction)=>{setBusy(true);setMessage("");try{setState(await sync(action,state?.remoteRevision??null));setConfirm(null);if(action==="download")onRestored();else if(action==="upload")setMessage("已备份到当前账号。");}catch{setMessage("操作未完成。请先检查云端版本，再重试；冲突时不会覆盖。");}finally{setBusy(false);}};
  return <section className="home-feed-sync" aria-label="跨设备备份"><h4>跨设备备份与恢复</h4><label><input type="checkbox" checked={state?.enabled??false} disabled={busy||!state} onChange={e=>void run(e.target.checked?"enable":"disable")}/>启用当前账号的私有云端备份</label><p className="home-muted">手动上传收藏集合、阅读记录与推荐偏好。云端按账号隔离，不进入公共 AI 缓存；关闭后停止访问，已上传的备份仍保留。</p>
    {state?.enabled&&<><p>云端{state.remoteRevision?`版本 ${state.remoteRevision} · ${state.savedCount??0} 个收藏 · ${state.historyCount??0} 条阅读` : "尚无备份"}</p><div className="home-preference-create"><button type="button" className="home-button" disabled={busy} onClick={()=>void run("status")}>检查云端</button><button type="button" className="home-button" disabled={busy||state.remoteRevision===null} onClick={()=>setConfirm("upload")}>上传本机数据</button><button type="button" className="home-button" disabled={busy||!state.remoteRevision} onClick={()=>setConfirm("download")}>恢复云端数据</button></div></>}
    {!state&&<button type="button" disabled={busy} onClick={()=>void run("status")}>重试</button>}
    {confirm&&<div role="group" aria-label="确认备份操作"><p>{confirm==="upload"?"以本机的收藏、阅读记录和推荐偏好替换当前云端备份。其他设备可以恢复这份数据。":"以云端数据替换本机收藏、阅读记录和推荐偏好。恢复前会在本机保留一份备份。"}</p><button className="home-button is-primary" type="button" disabled={busy} onClick={()=>void run(confirm)}>{busy?"正在处理…":confirm==="upload"?"确认上传":"确认恢复"}</button> <button className="home-button" type="button" disabled={busy} onClick={()=>setConfirm(null)}>取消</button></div>}
    {message&&<p role="status">{message}</p>}
  </section>;
}
