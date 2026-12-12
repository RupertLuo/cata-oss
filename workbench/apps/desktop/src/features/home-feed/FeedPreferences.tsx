import { CatalystDialog } from "../../ui/components/dialog/CatalystDialog";
import { FeedSync } from "./FeedSync";
import type { HomeChannelActions } from "../../state/selected-channel/home/binding";
import { useEffect, useState } from "react";
import { SlidersHorizontal, X } from "lucide-react";
import type { FeedPreferences as Preferences } from "../../local-backend/selected-channel/home/feed";
export function FeedPreferences({ load, sync, onSaved, compact = false }: { compact?: boolean; sync?: HomeChannelActions["feedSync"]; load: (update?: Preferences) => Promise<Preferences>; onSaved(): void }) {
  const [open,setOpen]=useState(false);
  const [tab,setTab]=useState<"interests"|"mutes"|"sync">("interests");
  const [value,setValue]=useState<Preferences|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [name,setName]=useState(""); const [description,setDescription]=useState(""); const [color,setColor]=useState("#4a7c63");
  const [mute,setMute]=useState(""); const [semantic,setSemantic]=useState(false);
  useEffect(()=>{if(!open)return;let cancelled=false;setBusy(true);setError("");void load().then(v=>{if(!cancelled)setValue(v);},()=>{if(!cancelled)setError("无法读取推荐设置，请关闭后重试。");}).finally(()=>{if(!cancelled)setBusy(false);});return()=>{cancelled=true;};},[open,load]);
  const save=async()=>{if(!value||busy)return;setBusy(true);setError("");try{setValue(await load(value));onSaved();setOpen(false);}catch{setError("保存未完成。请重试；如其他窗口修改过设置，请关闭后重新打开。原设置仍有效。");}finally{setBusy(false);}};
  return <><button className={compact ? "home-icon-button" : "home-button home-settings-trigger"} aria-label="推荐设置" title="推荐设置" type="button" onClick={()=>setOpen(true)}><SlidersHorizontal size={15}/>{!compact && "推荐设置"}</button><CatalystDialog.Root open={open} onOpenChange={next=>{if(!busy)setOpen(next);}}><CatalystDialog.Portal><CatalystDialog.Viewport className="dialog-backdrop"><CatalystDialog.Popup className="home-feed-preferences" initialFocus={false}>
    <header><CatalystDialog.Title>推荐设置</CatalystDialog.Title><button type="button" className="home-icon-button" aria-label="关闭推荐设置" disabled={busy} onClick={()=>setOpen(false)}><X size={18}/></button></header>
    <CatalystDialog.Description className="home-muted">让信息流更贴近你关心的事。</CatalystDialog.Description>
    <nav className="home-settings-tabs" aria-label="设置分类">{([["interests","关注主题"],["mutes","内容屏蔽"],...(sync?[["sync","备份与恢复"]]:[])] as [typeof tab,string][]).map(([id,label])=><button type="button" key={id} aria-pressed={tab===id} onClick={()=>setTab(id)}>{label}</button>)}</nav>
    <div className="home-settings-content">
    {error&&<p role="alert">{error}</p>}
    {value&&<fieldset disabled={busy} hidden={tab!=="interests"}><legend>关注主题</legend><p className="home-muted">添加主题和具体描述，让相关报道优先出现在推荐中。</p>{value.interests.map(i=><div className="home-preference-row" key={i.id}><span style={{color:i.color}}>●</span><div><strong>{i.name}</strong><small>{i.description}</small></div><select aria-label={`${i.name}推荐权重`} value={i.weight} onChange={e=>setValue({...value,interests:value.interests.map(v=>v.id===i.id?{...v,weight:Number(e.target.value)}:v)})}><option value={0}>仅分类</option><option value={1}>优先推荐</option><option value={2}>重点关注</option></select><button className="home-text-button" type="button" aria-label={`移除关注${i.name}`} onClick={()=>setValue({...value,interests:value.interests.filter(v=>v.id!==i.id)})}>移除</button></div>)}
      <div className="home-preference-create"><input aria-label="主题名称" placeholder="主题，例如人工智能" maxLength={30} value={name} onChange={e=>setName(e.target.value)}/><input aria-label="主题说明" placeholder="描述你关心的内容" maxLength={200} value={description} onChange={e=>setDescription(e.target.value)}/><input type="color" aria-label="主题颜色" value={color} onChange={e=>setColor(e.target.value)}/><button className="home-button" type="button" disabled={!name.trim()||!description.trim()||value.interests.length>=20} onClick={()=>{setValue({...value,interests:[...value.interests,{id:crypto.randomUUID(),name:name.trim(),description:description.trim(),color,weight:1}]});setName("");setDescription("");}}>添加主题</button></div>
      </fieldset>}{value&&<fieldset disabled={busy} hidden={tab!=="mutes"}><legend>内容屏蔽</legend><p className="home-muted">屏蔽不想看到的内容，已有收藏和原始报道仍会保留。</p>{value.mutes.map(m=><div className="home-preference-row" key={m.id}><div><strong>{m.text}</strong><small>{m.semantic?"语义主题匹配":"包含此关键词"}</small></div><button className="home-text-button" type="button" aria-label={`移除屏蔽${m.text}`} onClick={()=>setValue({...value,mutes:value.mutes.filter(v=>v.id!==m.id)})}>移除</button></div>)}
      <div className="home-preference-create"><input aria-label="屏蔽内容" placeholder="不想看到的关键词或主题" maxLength={200} value={mute} onChange={e=>setMute(e.target.value)}/><select aria-label="屏蔽方式" value={semantic?"semantic":"literal"} onChange={e=>setSemantic(e.target.value==="semantic")}><option value="literal">关键词</option><option value="semantic">语义主题</option></select><button className="home-button" type="button" disabled={!mute.trim()||value.mutes.length>=50} onClick={()=>{setValue({...value,mutes:[...value.mutes,{id:crypto.randomUUID(),text:mute.trim(),semantic}]});setMute("");}}>添加屏蔽</button></div>
      <p className="home-muted">主题描述仅在新增或修改时调用一次向量模型；关键词屏蔽无需 AI。规则保存在本机。</p>
    </fieldset>}
    {sync && tab === "sync" && <FeedSync sync={sync} onRestored={() => { onSaved(); setOpen(false); }} />}
    </div><footer><span className="home-muted">设置只影响你的信息流</span><button type="button" className="home-button is-primary" hidden={tab==="sync"} disabled={busy||!value} onClick={()=>void save()}>{busy?"正在处理…":"保存并应用"}</button></footer>
  </CatalystDialog.Popup></CatalystDialog.Viewport></CatalystDialog.Portal></CatalystDialog.Root></>;
}
