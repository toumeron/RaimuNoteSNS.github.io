import type { PreparedVideo } from '@/lib/mediaThumbnail';
import type { PwaReloadPreparation } from '@/lib/registerPwa';
import type { PollDraft } from '@/lib/utils';
import { draftEmojiCharacter,serializeDraftEmojis } from '@/lib/utils';
import type { PostWithAuthor } from '@/types/index';
import { useLayoutEffect,useRef,useState } from 'react';
import { toast } from 'sonner';

export type PostDraft={content:string;previews:string[];originals:string[];sticker:string|null;poll:PollDraft|null;scheduledAt:string|null;visibility:'public'|'following'|'members';communityId?:string;quotedPost:PostWithAuthor|null;video:PreparedVideo|null};
type Asset=Blob|string;
type StoredDraft=Omit<PostDraft,'previews'|'originals'|'poll'|'video'>&{images:{preview:Asset;original:Asset}[];poll:(Omit<PollDraft,'options'>&{options:{label:string;image?:Asset}[]})|null;video:Omit<PreparedVideo,'url'>|null;revision:number};
const assets=new Map<string,Blob>();
const records=new Map<string,Promise<StoredDraft>|null>();
const queues=new Map<string,Promise<unknown>>();
const prefix='lime-post-draft:';
let sequence=Date.now();
let opening:Promise<IDBDatabase>|undefined;

export function createDraftMediaUrl(blob:Blob){const url=URL.createObjectURL(blob);assets.set(url,blob);return url;}
export function revokeDraftMediaUrl(url:string){assets.delete(url);URL.revokeObjectURL(url);}
export function postDraftKey(owner:string,surface:string,community?:string,map?:{latitude:number;longitude:number}){return JSON.stringify([owner,surface,community??null,map?.latitude??null,map?.longitude??null]);}
 function hasPostDraft(draft:PostDraft){return !!(draft.content||draft.previews.length||draft.sticker||draft.poll||draft.video);}
 function postDraftFingerprint(draft:PostDraft){return JSON.stringify([draft.content,draft.previews,draft.originals,draft.sticker,draft.poll,draft.scheduledAt,draft.visibility,draft.communityId,draft.quotedPost?.id,draft.video?{url:draft.video.url,duration:draft.video.duration}:null]);}
function database(){
 if(!opening)opening=new Promise<IDBDatabase>((resolve,reject)=>{
  if(typeof indexedDB==='undefined'){reject(new Error('IndexedDB unavailable'));return;}
  const request=indexedDB.open('limenote-post-drafts',1);
  request.onupgradeneeded=()=>request.result.createObjectStore('drafts');
  request.onsuccess=()=>resolve(request.result);
  request.onerror=()=>reject(request.error??new Error('Draft storage failed'));
 }).catch(error=>{opening=undefined;throw error;});
 return opening;
}
async function storedAsset(url:string):Promise<Asset>{
 if(!url.startsWith('blob:'))return url;
 const retained=assets.get(url);if(retained)return retained;
 const response=await fetch(url);if(!response.ok)throw new Error('Draft attachment unavailable');return response.blob();
}
async function snapshot(draft:PostDraft,revision:number):Promise<StoredDraft>{
 // Resolve URLs immediately, before the editor can revoke them on unmount.
 const images=draft.previews.map((url,index)=>Promise.all([storedAsset(url),storedAsset(draft.originals[index]??url)]).then(([preview,original])=>({preview,original})));
 const options=draft.poll?.options.map(async option=>({...option,...(option.image?{image:await storedAsset(option.image)}:{})}));
 const {previews:_previews,originals:_originals,poll,video,...text}=draft;
 return {...text,images:await Promise.all(images),poll:poll?{...poll,options:await Promise.all(options!)}:null,video:video?{file:video.file,poster:video.poster,duration:video.duration,width:video.width,height:video.height}:null,revision};
}
function enqueue(key:string,task:()=>Promise<void>){
 const next=(queues.get(key)??Promise.resolve()).catch(()=>{}).then(task);
 queues.set(key,next);void next.finally(()=>{if(queues.get(key)===next)queues.delete(key);}).catch(()=>{});
 return next;
}
async function write(key:string,value:StoredDraft|null){
 const db=await database();
 await new Promise<void>((resolve,reject)=>{
  const tx=db.transaction('drafts','readwrite');
  if(value)tx.objectStore('drafts').put(value,key);else tx.objectStore('drafts').delete(key);
  tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error??new Error('Draft storage failed'));tx.onabort=()=>reject(tx.error??new Error('Draft storage aborted'));
 });
}
 function savePostDraftText(key:string,draft:PostDraft):number{
 const previous=readEnvelope(key);
 const revision=sequence=Math.max(sequence+1,Date.now(),Number(previous?.revision??0)+1);
 // Text is synchronous protection against a reload between IDB transactions.
 // Blob URLs are intentionally never written to localStorage.
 try{localStorage.setItem(prefix+key,JSON.stringify({content:draft.content,sticker:draft.sticker,scheduledAt:draft.scheduledAt,visibility:draft.visibility,communityId:draft.communityId,quotedPost:draft.quotedPost,revision}));}catch{/* IDB remains the primary store. */}
 return revision;
}
 function savePostDraft(key:string,draft:PostDraft):Promise<void>{
 const revision=savePostDraftText(key,draft);
 const value=snapshot(draft,revision);records.set(key,value);
 // Snapshot errors are handled even if a newer revision supersedes this one.
 void value.catch(()=>{});
 return enqueue(key,async()=>{if(records.get(key)!==value)return;const stored=await value;await write(key,stored);if(records.get(key)===value)records.delete(key);});
}
 function removePostDraft(key:string):Promise<void>{
 records.set(key,null);try{localStorage.setItem(prefix+key,JSON.stringify({deleted:true,revision:++sequence}));}catch{/* IDB may still work. */}
 return enqueue(key,async()=>{await write(key,null);if(records.get(key)===null){records.delete(key);try{localStorage.removeItem(prefix+key);}catch{/* Keep the tombstone if storage is blocked. */}}});
}
function readEnvelope(key:string):Record<string,unknown>|null{
 try{return JSON.parse(localStorage.getItem(prefix+key)??'null');}catch{return null;}
}
 function readPostDraftText(key:string):Partial<PostDraft>|null{
 const value=readEnvelope(key);return value&&typeof value.content==='string'?value as Partial<PostDraft>:null;
}
export async function flushPostDrafts(){await Promise.allSettled([...queues.values()]);}
 async function loadPostDraft(key:string):Promise<PostDraft|null>{
 const envelope=readEnvelope(key);if(envelope?.deleted===true)return null;
 let value:StoredDraft|undefined|null;
 if(records.has(key)){try{value=await records.get(key);}catch{/* Recover the last committed images instead. */}}
 if(value===undefined){
  try{const db=await database();value=await new Promise<StoredDraft|undefined>((resolve,reject)=>{const request=db.transaction('drafts','readonly').objectStore('drafts').get(key);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});}catch{/* Text/memory recovery still works if storage is blocked. */}
 }
 const newest=readEnvelope(key);if(newest?.deleted===true)return null;
 const text=(!value||Number(newest?.revision??0)>=value.revision)?readPostDraftText(key):null;
 if(!value)return text?{content:'',previews:[],originals:[],sticker:null,poll:null,scheduledAt:null,visibility:'public',quotedPost:null,video:null,...text}:null;
 const urls=new Map<Blob,string>();
 const url=(asset:Asset)=>{if(typeof asset==='string')return asset;let result=urls.get(asset);if(!result){result=createDraftMediaUrl(asset);urls.set(asset,result);}return result;};
 return {...value,...text,previews:value.images.map(image=>url(image.preview)),originals:value.images.map(image=>url(image.original)),poll:value.poll?{...value.poll,options:value.poll.options.map(option=>({label:option.label,...(option.image?{image:url(option.image)}:{})}))}:null,video:value.video?{...value.video,url:createDraftMediaUrl(value.video.file)}:null};
}

const serialise=(draft:PostDraft)=>({...draft,content:serializeDraftEmojis(draft.content)});
const restoreText=(text:string)=>text.replace(/\[\[emoji:([^\]]+)\]\]/g,(token,name)=>{try{return draftEmojiCharacter(decodeURIComponent(name));}catch{return token;}});
function release(draft:PostDraft){
 const urls=new Set([...draft.previews,...draft.originals,...(draft.poll?.options.flatMap(o=>o.image?[o.image]:[])??[]),...(draft.video?[draft.video.url]:[])]);
 urls.forEach(revokeDraftMediaUrl);
}
/** Local-only drafts: no network, cloud images or additional Supabase tables. */
export function usePostDraft(key:string|null,state:PostDraft,apply:(value:PostDraft)=>void,initial:Partial<PostDraft>={}){
 const previousKey=useRef<string|null|undefined>(undefined);
 const initialRef=useRef(initial);initialRef.current=initial;
 const latest=useRef(state);latest.current=state;
 const applyRef=useRef(apply);applyRef.current=apply;
 const session=useRef<{key:string|null;ready:boolean;suppress:boolean;failed:boolean;edited:boolean;lastFingerprint?:string}>({key:null,ready:false,suppress:false,failed:false,edited:false});
 const [ready,setReady]=useState(false);
 const readyRef=useRef(false);
 const warned=useRef(false);
 const persist=(target= session.current)=>{
  if(!target.key||target.suppress)return;
  if(!target.ready){if(target.edited)savePostDraftText(target.key,serialise(latest.current));return;}
  const fingerprint=postDraftFingerprint(latest.current);if(target.lastFingerprint===fingerprint&&!target.failed)return;target.lastFingerprint=fingerprint;
  const value=serialise(latest.current);
  const operation=hasPostDraft(value)?savePostDraft(target.key,value):removePostDraft(target.key);
  void operation.then(()=>{target.failed=false;},()=>{target.failed=true;target.lastFingerprint=undefined;if(!warned.current&&typeof indexedDB!=='undefined'){warned.current=true;toast.error('下書きを端末に保存できません。送信するまで画面を閉じないでください。');}});
 };
 useLayoutEffect(()=>{
  let cancelled=false;
  const target:{key:string|null;ready:boolean;suppress:boolean;failed:boolean;edited:boolean;lastFingerprint?:string}={key,ready:false,suppress:false,failed:false,edited:false};session.current=target;readyRef.current=false;setReady(false);
  const changed=previousKey.current!==undefined&&previousKey.current!==key;previousKey.current=key;
  const baseline:PostDraft=changed?{content:'',previews:[],originals:[],sticker:null,poll:null,scheduledAt:null,visibility:'public',quotedPost:null,video:null,communityId:initialRef.current.communityId}:latest.current;
  if(changed){release(latest.current);latest.current=baseline;applyRef.current(baseline);}
  if(!key){target.ready=true;readyRef.current=true;setReady(true);return;}
  // Recover the latest text immediately; image Blobs are restored from IDB.
  const text=readPostDraftText(key);
  if(text&& !baseline.content)applyRef.current({...baseline,...text,content:restoreText(text.content??'')});
  void loadPostDraft(key).then(saved=>{
   if(cancelled){if(saved)release(saved);return;}
   if(saved){
    const current=latest.current;
    const restored=restoreText(saved.content);
    const content=target.edited?current.content:current.content!==baseline.content&&current.content!==restored?current.content:baseline.content&&!restored.startsWith(baseline.content)?baseline.content+'\n'+restored:restored;
    const next={...saved,content,quotedPost:baseline.quotedPost??current.quotedPost??saved.quotedPost};
    if(!target.edited&&content===restored&&next.quotedPost?.id===saved.quotedPost?.id)target.lastFingerprint=postDraftFingerprint(next);
    applyRef.current(next);
   }else target.lastFingerprint=postDraftFingerprint(baseline);
  }).catch(()=>{target.failed=true;target.lastFingerprint=postDraftFingerprint(baseline);}).finally(()=>{
   if(cancelled)return;target.ready=true;readyRef.current=true;setReady(true);
  });
  return()=>{cancelled=true;persist(target);};
 // Context changes remount the composer; content updates must not restart hydration.
 },[key]);
 useLayoutEffect(()=>{
  const target=session.current;
  if(target.key!==key)return;
  if(target.suppress){if(!hasPostDraft(state))target.suppress=false;return;}
  persist(target);
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[key,ready,state.content,state.previews,state.originals,state.poll,state.video,state.sticker,state.scheduledAt,state.visibility,state.communityId,state.quotedPost]);
 useLayoutEffect(()=>{
  const save=()=>persist();
  const beforeUnload=(event:BeforeUnloadEvent)=>{save();if(session.current.failed&&hasPostDraft(latest.current)){event.preventDefault();event.returnValue='';}};
  const update=(event:Event)=>{
   const target=session.current;
   persist(target);
   (event as CustomEvent<PwaReloadPreparation>).detail.waitUntil(flushPostDrafts().then(()=>{
    if(target.failed||!target.ready&&target.edited)throw new Error('Draft is not committed yet');
   }));
  };
  window.addEventListener('lime-pwa-before-reload',update);
  window.addEventListener('pagehide',save);window.addEventListener('beforeunload',beforeUnload);document.addEventListener('visibilitychange',save);
  return()=>{window.removeEventListener('lime-pwa-before-reload',update);window.removeEventListener('pagehide',save);window.removeEventListener('beforeunload',beforeUnload);document.removeEventListener('visibilitychange',save);};
 },[]);
 const beginSubmission=()=>{persist();return postDraftFingerprint(latest.current);};
 const completeSubmission=async(token:string)=>{
  const target=session.current;
  if(token!==postDraftFingerprint(latest.current))return false;
  target.suppress=true;
  if(target.key)await removePostDraft(target.key).catch(()=>{target.failed=true;});
  if(token!==postDraftFingerprint(latest.current)){target.suppress=false;persist(target);return false;}
  return true;
 };
 return {ready,readyRef,beginSubmission,completeSubmission,markEdited:()=>{session.current.edited=true;}};
}
