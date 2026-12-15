import { relayTwitterSearch } from "@/api/search-news";
import { twitterAvatarUrl } from "@/components/avatar";
import { fetchBlueskyFollows,fetchBlueskyProfile,normalizeBlueskyHandle,type BlueskyProfile } from "@/lib/bluesky";
import { extractPostMapLocation } from "@/lib/mapLocation";
import { isAccountReadOnly,supabase } from "@/lib/supabase";
import { normalizeAccountText,profilePostIdentity,randomUUID,twitterReplyText } from "@/lib/utils";
import { type User } from "@/types/index";
import { useSyncExternalStore } from "react";
import type { BlueskyMappedPost,BlueskyPostThread } from "./bluesky";
import { accountSearchScore,externalRead } from "./utils";

// externalAccounts
type ExternalProvider = 'bluesky' | 'misskey' | 'x';
type ExternalAccount = { provider: ExternalProvider; handle: string };
let owner: string | null = null;
let accounts: ExternalAccount[] = [];
let generation = 0;
let revision = 0;
let loading: Promise<void> | null = null;

function notify() {
  window.dispatchEvent(new Event('lime-bluesky-handles-changed'));
  window.dispatchEvent(new Event('lime-misskey-changed'));
}
function setExternalAccountOwner(id: string | null) {
  if (owner === id) return;
  owner = id; accounts = []; loading = null; generation++; revision++;
  notify();
}
function cloudExternalHandles(provider: ExternalProvider): string[] | null {
  return owner ? accounts.filter(row => row.provider === provider).map(row => row.handle) : null;
}
function legacyAccounts(): ExternalAccount[] {
  const rows: ExternalAccount[] = [];
  for (const provider of ['bluesky', 'misskey'] as const) {
    try {
      const values: unknown = JSON.parse(localStorage.getItem(`lime_${provider}_author_handles`) ?? '[]');
      if (!Array.isArray(values)) continue;
      for (const value of values) {
        if (typeof value !== 'string') continue;
        const handle = value.trim().replace(/^@+/, '').replace(/\/$/, '').toLowerCase();
        if (!handle || handle.length > 253 || /[\s/]/.test(handle)) continue;
        if (provider === 'misskey' && !/^[^@]+@[^@]+$/.test(handle)) continue;
        if (!rows.some(row => row.provider === provider && row.handle === handle)) rows.push({ provider, handle });
      }
    } catch { /* Invalid legacy data should not prevent loading cloud data. */ }
  }
  return rows;
}
async function refresh(id: string, version: number) {
  const readRevision = revision;
  const next:ExternalAccount[]=[];
  for(let offset=0;;offset+=1000){
    const {data,error}=await supabase.from('external_account_users').select('provider,handle').eq('user_id',id).order('created_at',{ascending:true}).order('handle').range(offset,offset+999);
    if(error)throw error;
    if(owner!==id||generation!==version||revision!==readRevision)return;
    next.push(...((data??[]) as ExternalAccount[]));
    if((data?.length??0)<1000)break;
  }
  if (accounts.length === next.length && accounts.every((row, index) => row.provider === next[index].provider && row.handle === next[index].handle)) return;
  accounts = next;
  notify();
}
async function initialiseExternalAccounts(): Promise<void> {
  if (!owner) throw new Error('ログインしてください');
  if (loading) return loading;
  const id = owner, version = generation, legacy = legacyAccounts();
  const promise = (async () => {
    // A server-side marker makes import one-time across ALL devices. A removed
    // account cannot return because another browser still has an old local list.
    const { error } = await supabase.rpc('import_external_account_users', { legacy });
    if (error) throw error;
    if (owner !== id || generation !== version) return;
    await refresh(id, version);
    if (owner !== id || generation !== version) return;
    for (const provider of ['bluesky', 'misskey']) {
      try { localStorage.removeItem(`lime_${provider}_author_handles`); } catch { /* Optional legacy cleanup. */ }
    }
  })();
  loading = promise;
  try { await promise; }
  catch (error) { if (loading === promise) loading = null; throw error; }
}
async function refreshExternalAccounts() {
  await initialiseExternalAccounts();
  if (owner) await refresh(owner, generation);
}
async function setExternalAccountAdded(provider: ExternalProvider, handle: string, added: boolean, profile?: {id:string;username:string;displayName?:string;avatarUrl?:string;bio?:string;providerVerification?:import('@/types/index').User['providerVerification']}) {
  const id = owner, version = generation;
  if (!id) throw new Error('ログインしてください');
  await initialiseExternalAccounts();
  if (owner !== id || generation !== version) throw new Error('アカウントが切り替わりました');
  const normal = handle.trim().replace(/^@+/, '').replace(/\/$/, '').toLowerCase();
  if (!normal || normal.length > 253 || /[\s/]/.test(normal)) throw new Error('ユーザー名が正しくありません');
  const result = await supabase.rpc('set_external_follow',{provider,handle:normal,enabled:added,profile:profile??null});
  if (result.error) throw result.error;
  if (owner !== id || generation !== version) return;
  revision++;
  accounts = accounts.filter(row => row.provider !== provider || row.handle !== normal);
  if (added) accounts.push({ provider, handle: normal });
  notify();
}

function importRequest<T>(job:PromiseLike<T>,signal?:AbortSignal):Promise<T>{
 return new Promise((resolve,reject)=>{
  let settled=false;
  const finish=(callback:()=>void)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);callback();};
  const abort=()=>finish(()=>reject(signal?.reason??new DOMException('Aborted','AbortError')));
  const timer=setTimeout(()=>finish(()=>reject(new Error('取得がタイムアウトしました'))),15000);
  if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
  Promise.resolve(job).then(value=>finish(()=>resolve(value)),error=>finish(()=>reject(error)));
 });
}
 type FollowImportProvider='x'|'bluesky';
 function followImportActor(provider:FollowImportProvider,input:string){
 let value=input.trim();
 if(provider==='x'){
   if(/^https?:/i.test(value)){const url=new URL(value);if(!['x.com','www.x.com','twitter.com','www.twitter.com'].includes(url.hostname)||!/^\/[a-zA-Z0-9_]{1,15}\/?$/.test(url.pathname))throw new Error('');value=url.pathname.slice(1).replace(/\/$/,'');}
   value=value.replace(/^@+/,'').replace(/@(?:twitter|x)\.com$/i,'');
   if(!/^[a-zA-Z0-9_]{1,15}$/.test(value))throw new Error('');
   return `${value.toLowerCase()}@twitter.com`;
 }
 if(/^https?:/i.test(value)){const url=new URL(value);if(url.hostname!=='bsky.app'||!/^\/profile\/[^/]+\/?$/.test(url.pathname))throw new Error('BlueskyのIDを確認してください');}
 value=normalizeBlueskyHandle(value);
 if(!value.includes('.')&&!value.startsWith('did:'))value+='.bsky.social';
 if(!/^(?:did:(?:plc|web):[^\s/?#]+|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,})$/i.test(value))throw new Error('BlueskyのIDを確認してください');
 return value;
}
/** Explicit, additive import. One public read and one owner-scoped bulk write per page. */
export async function importPublicFollows(provider:FollowImportProvider,input:string,userId:string,options:{signal?:AbortSignal;onProgress?:(added:number)=>void;onProfiles?:(users:User[])=>void}={}){
 const actor=followImportActor(provider,input),version=generation,batchId=randomUUID(),importedAt=new Date().toISOString();
 const check=()=>{options.signal?.throwIfAborted();if(owner!==userId||generation!==version)throw new Error('アカウントが切り替わりました');};
 check();await importRequest(initialiseExternalAccounts(),options.signal);check();
 const profile=await fetchBlueskyProfile(actor,options.signal);check();
 if(!profile)throw new Error(provider==='x'?'':'アカウントが見つかりません');
 if(profile.isPrivate)throw new Error('');
 let cursor:string|null=null,added=0,read=0;const cursors=new Set<string|null>();
 const seen=new Set(cloudExternalHandles(provider)??[]),readIds=new Set<string>();
 do{
  check();if(cursors.has(cursor))throw new Error('');cursors.add(cursor);
  const page=await fetchBlueskyFollows({actor:profile.username,cursor,limit:100,signal:options.signal});check();
  const unseen=page.users.filter(user=>!readIds.has(user.id));
  if(page.users.length&&!unseen.length&&page.cursor)throw new Error('');
  page.users.forEach(user=>readIds.add(user.id));
  read+=page.users.length;
  if(!page.users.length&&!cursor&&profile.followingCount>0)throw new Error('');
  const users=page.users.filter(user=>provider==='x'?user.id.startsWith('x-user:'):user.id.startsWith('did:'));
  const unique=new Map(users.map(user=>[provider==='x'?user.username.replace(/@(?:twitter|x)\.com$/i,'').toLowerCase():user.username.toLowerCase(),user]));
  const rows=[...unique].filter(([handle])=>!seen.has(handle)&&!!handle&&handle!=='handle.invalid').map(([handle,user])=>({follower_id:userId,external_provider:provider,external_handle:handle,external_profile:{id:user.id,username:user.username,displayName:user.displayName,avatarUrl:user.avatarUrl,bio:user.bio,providerVerification:user.providerVerification,followImport:{kind:'public-follow-import',version:1,batchId,source:provider,actor:profile.username,importedAt}}}));
  if(rows.length){
   const query=supabase.from('follows').upsert(rows,{onConflict:'follower_id,follow_key',ignoreDuplicates:true}).select('external_handle');
   const timeout=AbortSignal.timeout(15000);
   const signal=typeof AbortSignal.any==='function'?AbortSignal.any(options.signal?[options.signal,timeout]:[timeout]):options.signal??timeout;
   const {data,error}=await query.abortSignal(signal);
   if(error)throw error;check();
   added+=(data??[]).length;revision++;
   const localHandles=new Set(accounts.filter(account=>account.provider===provider).map(account=>account.handle));
   for(const row of rows){seen.add(row.external_handle);if(!localHandles.has(row.external_handle)){accounts.push({provider,handle:row.external_handle});localHandles.add(row.external_handle);}}
   options.onProfiles?.(users as User[]);notify();
  }
  options.onProgress?.(added);
  const next=page.users.length?page.cursor??null:null;
  if(next&&cursors.has(next))throw new Error('');
  cursor=next;
 }while(cursor);
 return {added,read};
}

/** Provenance is stored inside the existing external_profile JSON. Duplicate
 * manual follows are never updated/tagged by the additive importer. */
export async function importedFollowCount(userId:string,signal?:AbortSignal){
 let query=supabase.from('follows').select('*',{count:'exact',head:true}).eq('follower_id',userId).in('external_provider',['x','bluesky']).eq('external_profile->followImport->>kind','public-follow-import');
 if(signal)query=query.abortSignal(signal);
 const {count,error}=await query;if(error)throw error;return count??0;
}
export async function removeImportedFollows(userId:string,signal?:AbortSignal){
 const version=generation;
 if(owner!==userId)throw new Error('アカウントが切り替わりました');
 signal?.throwIfAborted();
 let query=supabase.from('follows').delete({count:'exact'}).eq('follower_id',userId).in('external_provider',['x','bluesky']).eq('external_profile->followImport->>kind','public-follow-import');
 if(signal)query=query.abortSignal(signal);
 const {count,error}=await query;if(error)throw error;
 if(owner!==userId||generation!==version)throw new Error('アカウントが切り替わりました');
 let refreshFailed=false;try{await importRequest(refresh(userId,version),signal);}catch{refreshFailed=true;}
 return {removed:count??0,refreshFailed};
}

// externalProfileMetadata
const profiles=new Map<string,{expires:number;promise:Promise<User|null>}>();
/** Public metadata only. Coalesce repeated authors and bound requests/cache. */
function externalProfileMetadata(actor:string):Promise<User|null>{
 const cached=profiles.get(actor);if(cached&&cached.expires>Date.now())return cached.promise;
 const promise=fetchBlueskyProfile(actor,AbortSignal.timeout(4000)).then(profile=>profile as User|null).catch(()=>null);
 profiles.set(actor,{expires:Date.now()+300000,promise});
 if(profiles.size>100)profiles.delete(profiles.keys().next().value!);
 return promise;
}
async function completeExternalPostAuthors<T extends {id:string;userId:string;author:any}>(posts:T[],signal?:AbortSignal):Promise<T[]>{
 const output=[...posts];let index=0;
 await Promise.all(Array.from({length:Math.min(3,posts.length)},async()=>{
  while(index<posts.length&&!signal?.aborted){const slot=index++,post=posts[slot];
   if(!/^(bsky:|misskey:)/.test(post.id)||post.author?.avatarUrl&&post.author?.displayName)continue;
   const actor=post.author?.username||post.userId;if(!actor)continue;
   const profile=await externalProfileMetadata(actor);
   if(profile&&(profile.avatarUrl&&profile.avatarUrl!==post.author?.avatarUrl||profile.displayName&&profile.displayName!==post.author?.displayName))output[slot]={...post,author:{...post.author,...profile,display_name:profile.displayName,avatar_url:profile.avatarUrl}};
  }
 }));return output;
}

// sharedAccountDisplay
const project = new URL(import.meta.env.VITE_SUPABASE_URL).hostname;
const SHARED_DISPLAY_KEY = `lime_shared_display:${project}:v1`;
const EVENT = 'lime-shared-display-changed';
let fallback = false;
function readSharedDisplay() {
  try { return localStorage.getItem(SHARED_DISPLAY_KEY) === 'true'; } catch { return fallback; }
}
function setSharedDisplay(enabled: boolean) {
  fallback = enabled;
  try { localStorage.setItem(SHARED_DISPLAY_KEY, String(enabled)); } catch { /* Session fallback. */ }
  window.dispatchEvent(new Event(EVENT));
}
function subscribe(listener: () => void) {
  const storage = (event: StorageEvent) => { if (event.key === SHARED_DISPLAY_KEY || event.key === null) listener(); };
  window.addEventListener(EVENT, listener);
  window.addEventListener('storage', storage);
  return () => { window.removeEventListener(EVENT, listener); window.removeEventListener('storage', storage); };
}
const useSharedDisplay = () => useSyncExternalStore(subscribe, readSharedDisplay, () => false);

export { cloudExternalHandles,completeExternalPostAuthors,externalProfileMetadata,initialiseExternalAccounts,refreshExternalAccounts,setExternalAccountAdded,setExternalAccountOwner,setSharedDisplay,useSharedDisplay };



// savedAccountSearch
/** Search existing public follow snapshots under their normal RLS permissions. */
export async function searchSavedAccounts(query:string,signal?:AbortSignal):Promise<BlueskyProfile[]>{
 const q=query.normalize('NFKC').trim().replace(/[%_,().\\"]/g,'').slice(0,100);if(!q)return [];
 const variants=[...new Set([q,q.replace(/[ァ-ヶ]/g,c=>String.fromCharCode(c.charCodeAt(0)-0x60)),q.replace(/[ぁ-ゖ]/g,c=>String.fromCharCode(c.charCodeAt(0)+0x60))])];
 const filters=variants.flatMap(term=>['external_profile->>displayName','external_profile->>display_name','external_handle'].map(field=>`${field}.ilike.%${term}%`)).join(',');
 const readSignal=signal?AbortSignal.any([signal,AbortSignal.timeout(2000)]):AbortSignal.timeout(2000);
 const {data,error}=await supabase.from('follows').select('external_provider,external_handle,external_profile').eq('approved',true).not('external_provider','is',null).or(filters).limit(100).abortSignal(readSignal);
 if(error)throw error;
 const users=(data??[]).flatMap(row=>{
  const p=row.external_profile;if(!p||typeof p!=='object')return [];
  const username=p.username??(row.external_provider==='x'?`${row.external_handle}@twitter.com`:row.external_handle);
  if(!p.id||!username)return [];
  return [{...p,username,displayName:p.displayName||p.display_name||username,avatarUrl:p.avatarUrl||p.avatar_url||'',isOfficial:false} as BlueskyProfile];
 });
 const term=normalizeAccountText(query);
 return users.filter(user=>normalizeAccountText(`${user.displayName} ${user.username}`).includes(term));
}
export const isXId=(id?:string|null)=>!!id&&/^x:(?:\d{2,20})$|^x-user:\d+$/.test(id);
export const isXActor=(actor:string)=>actor.startsWith('x-user:')||/^[\w]{1,15}@(?:x|twitter)\.com$/i.test(actor)||/^https:\/\/(?:www\.)?(?:x|twitter)\.com\/[\w]{1,15}\/?$/i.test(actor);
 const xHandle=(actor:string)=>actor.startsWith('x-user:')?'id:'+actor.slice(7):actor.replace(/^https:\/\/(?:www\.)?(?:x|twitter)\.com\//i,'').replace(/@(?:x|twitter)\.com$/i,'').replace(/^@/,'').replace(/\/$/,'');
export const configuredXHandles=()=> (cloudExternalHandles('x')??[]).map(handle=>`${handle}@twitter.com`);
 function xPostId(value:string){
 if(/^x:\d{2,20}$/.test(value))return value;
 try{const url=new URL(value);if(!['x.com','www.x.com','twitter.com','www.twitter.com','mobile.twitter.com','m.twitter.com','fxtwitter.com','fixupx.com'].includes(url.hostname))return null;const match=url.pathname.match(/^\/(?:[\w]{1,15}|i\/web)\/status\/(\d{2,20})(?:\/.*)?$/);return match?`x:${match[1]}`:null;}catch{return null;}
}
type FxUser={id:string;screen_name:string;name?:string;avatar_url?:string;banner_url?:string;description?:string;joined?:string;followers?:number;following?:number;statuses?:number;protected?:boolean;verification?:{verified:boolean;type?:'individual'|'organization'|'government'|null};location?:string};
type FxMedia={url:string;type?:string;width?:number;height?:number;thumbnail_url?:string;duration?:number;format?:string;formats?:{url:string;container?:string;codec?:string;bitrate?:number;width?:number;height?:number}[];altText?:string};
 type FxPost={id:string;type?:string;statuses?:FxPost[];text:string;created_at?:string;created_timestamp?:number;author:FxUser;likes?:number;replies?:number;reposts?:number;retweets?:number;lang?:string;possibly_sensitive?:boolean;replying_to?:string|{screen_name:string;status:string}|null;replying_to_status?:string|null;quote?:FxPost;media?:{photos?:FxMedia[];videos?:FxMedia[]};views?:number;bookmarks?:number;quotes?:number;is_pinned?:boolean;pinned?:boolean;reposted_by?:{id:string;name:string;screen_name:string}|null;community_note?:{text:string}|null;poll?:{choices:{label:string;count:number}[];total_votes:number;ends_at:string};card?:{url:string;title?:string;description?:string;domain?:string;image?:{url:string}};source?:string;raw_text?:{facets?:{type:string;original?:string;replacement?:string}[]}};
const date=(value:string|number|undefined)=>{const parsed=new Date(value??0);return Number.isFinite(parsed.getTime())?parsed.toISOString():new Date(0).toISOString();};
const https=(value?:string)=>{try{return value&&new URL(value).protocol==='https:'?value:undefined;}catch{return undefined;}};
 function mapXUser(user:FxUser):BlueskyProfile{
 return {id:`x-user:${user.id}`,username:`${user.screen_name}@twitter.com`,displayName:user.name||user.screen_name,avatarUrl:twitterAvatarUrl(https(user.avatar_url))||'',coverUrl:https(user.banner_url)||'',bio:user.description||'',createdAt:date(user.joined),isOfficial:false,...(user.verification?.verified?{providerVerification:{provider:'twitter' as const,type:user.verification.type??'individual'}}:{}),isPrivate:!!user.protected,followersCount:user.followers??0,followingCount:user.following??0,postsCount:user.statuses??0};
}
 function mapXPost(post:FxPost,depth=0):BlueskyMappedPost|null{
 if(!post?.author?.id||post.author.protected||!/^\d{2,20}$/.test(post.id)||post.type&&post.type!=='status')return null;
 const reply=typeof post.replying_to==='object'?post.replying_to:null;
 const replyId=reply?.status??post.replying_to_status;
 const replyName=reply?.screen_name??(typeof post.replying_to==='string'?post.replying_to:undefined);
 const author=mapXUser(post.author),video=post.media?.videos?.find(item=>https(item.url));
 const variants=video?.formats?.filter(format=>https(format.url))??[];
 // Provider ordering is not a quality ranking; it commonly starts with a small rendition.
 const renditionSize=(format:typeof variants[number])=>{
  const match=format.url.match(/\/(\d{2,5})x(\d{2,5})(?:\/|\.)/);
  return (format.width||Number(match?.[1])||0)*(format.height||Number(match?.[2])||0);
 };
 const mp4=variants.filter(format=>format.container==='mp4'&&!/hevc|h265|av1|vp9/i.test(format.codec??''))
  .sort((a,b)=>renditionSize(b)-renditionSize(a)||(b.bitrate??0)-(a.bitrate??0)||Number(/h264|avc/i.test(b.codec??''))-Number(/h264|avc/i.test(a.codec??'')))[0];
 const stream=variants.find(format=>format.container==='m3u8');
 const directMp4=video&&(/\.mp4(?:[?#]|$)/i.test(video.url)||video.format==='video/mp4')?video.url:undefined;
 const primaryMp4=mp4?.url??directMp4;
 const primary=primaryMp4??stream?.url??video?.url;
 const hls=!!primary&&!primaryMp4&&(!!stream||!!video?.format?.includes('mpegurl')||/\.m3u8(?:[?#]|$)/i.test(primary));
 const parent=depth<2&&post.quote?mapXPost(post.quote,depth+1):null;
 return {id:`x:${post.id}`,userId:author.id,author,content:twitterReplyText((post.raw_text?.facets??[]).reduce((text,facet)=>facet.type==='url'&&facet.original&&https(facet.replacement)?text.split(facet.original).join(facet.replacement!):text,post.text??''),!!(replyId||replyName)),imageUrls:(post.media?.photos??[]).flatMap(item=>https(item.url)?[item.url]:[]),imageDimensions:(post.media?.photos??[]).filter(item=>https(item.url)).map(item=>item.width&&item.height?{width:item.width,height:item.height}:undefined),imageAltTexts:(post.media?.photos??[]).map(item=>item.altText??''),createdAt:date(post.created_timestamp?post.created_timestamp*1000:post.created_at),visibility:'public',likedByMe:false,likesCount:post.likes??0,repostsCount:post.reposts??post.retweets??0,commentsCount:post.replies??0,isBot:false,cid:'',source:'x',externalPinned:post.is_pinned===true||post.pinned===true,externalDetails:{views:post.views,bookmarks:post.bookmarks,reposts:post.reposts??post.retweets,quotes:post.quotes,communityNote:post.community_note?.text,poll:post.poll?{options:post.poll.choices.map(choice=>({label:choice.label,votes:choice.count})),endsAt:post.poll.ends_at}:undefined},...(post.reposted_by?{externalRepostedBy:{id:`x-user:${post.reposted_by.id}`,displayName:post.reposted_by.name,username:`${post.reposted_by.screen_name}@twitter.com`},profileRepostedBy:`x-user:${post.reposted_by.id}`,profileRepostedAt:date(post.created_timestamp?post.created_timestamp*1000:post.created_at)}:{}),blueskyUrl:`https://twitter.com/${post.author.screen_name}/status/${post.id}`,blueskyUri:`x:${post.id}`,languages:post.lang?[post.lang]:[],contentLabels:post.possibly_sensitive?['graphic-media']:[],...(post.card&&https(post.card.url)?{linkPreview:{url:post.card.url,domain:new URL(post.card.url).hostname,title:post.card.title??post.card.domain??new URL(post.card.url).hostname,description:post.card.description,image:https(post.card.image?.url)??''}}:{}),
 ...(video?{externalVideo:{playlist:primary!,format:hls?'hls' as const:'mp4' as const,...(primaryMp4&&stream?{fallback:{playlist:stream.url,format:'hls' as const}}:{}),thumbnail:https(video.thumbnail_url),width:video.width||16,height:video.height||9,duration:video.duration??0}}:{}),
 ...(replyId?{externalReplyToId:`x:${replyId}`,externalReplyToUsername:replyName?`${replyName}@twitter.com`:undefined}:{}),
 ...(parent?{isQuote:true,parentId:parent.id,parentPost:{...parent,repostsCount:parent.repostsCount??0,repostedByMe:false,author:{coverUrl:'',...parent.author}}}:{}),};
}
type FxPage={code:number;results?:FxPost[];cursor?:{bottom?:string|null};status?:FxPost;tweet?:FxPost;thread?:FxPost[];replies?:FxPost[];user?:FxUser;users?:FxUser[]};
const cache=new Map<string,{until:number;data:FxPage}>();
async function request(path:string,signal?:AbortSignal,timeout=12000,priority:'interactive'|'supplementary'='supplementary'):Promise<FxPage>{
 const saved=cache.get(path);if(saved&&saved.until>Date.now())return saved.data;
 const controller=new AbortController(),abort=()=>controller.abort(signal?.reason);if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});const timer=setTimeout(()=>controller.abort(),timeout);
 try{return await externalRead(async()=>{const response=await fetch(`https://api.fxtwitter.com/2/${path}`,{signal:controller.signal,referrerPolicy:'no-referrer',headers:{Accept:'application/json'}});if(!response.ok&&response.status!==404)throw new Error(`twitterの投稿を取得できませんでした (${response.status})`);const data=await response.json() as FxPage;if(data.code!==200&&data.code!==404)throw new Error('twitterの投稿を取得できませんでした');if(controller.signal.aborted)throw new DOMException('Aborted','AbortError');if(data.code===200||!path.startsWith('search?'))cache.set(path,{until:Date.now()+(data.code===200?60000:15000),data});if(cache.size>100)cache.delete(cache.keys().next().value!);return data;},controller.signal,priority);}finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
}
export async function xFeed(options:{actor?:string;cursor?:string|null;limit?:number;filter?:string;signal?:AbortSignal;includeReposts?:boolean;priority?:'interactive'|'supplementary'}){
 const params=new URLSearchParams({count:String(Math.min(options.limit??20,100))});if(options.cursor)params.set('cursor',options.cursor);if(options.filter==='posts_with_replies'){params.set('with_replies','1');params.set('groupthreads','1');}const path=options.filter==='posts_with_media'?'media':'statuses';const data=await request(`profile/${encodeURIComponent(xHandle(options.actor!))}/${path}?${params}`,options.signal,12000,options.priority??'supplementary');const raw=(data.results??[]).flatMap(row=>row.type==='thread'?row.statuses??[]:[row]);const all=new Map(raw.map(row=>[row.id,row]));
 const build=(row:FxPost,seen=new Set<string>()):BlueskyMappedPost|null=>{if(seen.has(row.id)||seen.size>=20)return null;seen.add(row.id);const post=mapXPost(row);if(!post)return null;const parent=post.externalReplyToId&&all.get(post.externalReplyToId.slice(2));if(parent){const mapped=build(parent,seen);if(mapped)post.externalReplyParent={...mapped,repostsCount:mapped.repostsCount??0,repostedByMe:false,author:{coverUrl:'',...mapped.author}};}return post;};
 return {posts:[...new Map(raw.map(row=>build(row)).filter((post):post is BlueskyMappedPost=>!!post).filter(post=>!(options.filter==='posts_with_media'||options.includeReposts===false)||!post.profileRepostedBy).map(post=>[profilePostIdentity(post),post])).values()],cursor:data.cursor?.bottom&&data.cursor.bottom!==options.cursor?data.cursor.bottom:null};
}
export async function xProfile(actor:string,signal?:AbortSignal){const data=await request(`profile/${encodeURIComponent(xHandle(actor))}`,signal,12000,'interactive');return data.user?mapXUser(data.user):null;}
export async function xConversationPage(id:string,cursor?:string|null,signal?:AbortSignal){
 const parsed=xPostId(id);if(!parsed)return {post:null,replies:[],cursor:null,totalReplies:undefined as number|undefined};
 const params=new URLSearchParams();if(cursor)params.set('cursor',cursor);
 const data=await request(`conversation/${parsed.slice(2)}${params.size?'?'+params:''}`,signal,12000,'interactive');
 const raw=data.status??data.tweet;
 const ancestors=new Map((data.thread??[]).map(post=>[post.id,post]));
 const build=(raw:FxPost,seen=new Set<string>()):BlueskyMappedPost|null=>{if(seen.has(raw.id)||seen.size>=20)return null;seen.add(raw.id);const post=mapXPost(raw);if(!post)return null;const parent=post.externalReplyToId&&ancestors.get(post.externalReplyToId.slice(2));if(parent){const mapped=build(parent,seen);if(mapped)post.externalReplyParent={...mapped,repostsCount:mapped.repostsCount??0,repostedByMe:false,author:{coverUrl:'',...mapped.author}};}return post;};
 const post=raw?build(raw):null;
 const ancestorIds=new Set<string>();let ancestor=post?.externalReplyParent;while(ancestor&&!ancestorIds.has(ancestor.id)){ancestorIds.add(ancestor.id);ancestor=ancestor.externalReplyParent;}
 const replies=[...new Map([...(data.replies??[]),...(data.thread??[])].map(row=>{const mapped=mapXPost(row);return [row.id,mapped&&{...mapped,externalReplyToId:mapped.externalReplyToId??parsed}];})).values()].filter((row):row is NonNullable<typeof row>=>!!row&&row.id!==parsed&&!ancestorIds.has(row.id));
 return {post,replies,totalReplies:typeof raw?.replies==='number'?raw.replies:undefined,cursor:raw?.replies!==0&&replies.length>0&&data.cursor?.bottom&&data.cursor.bottom!==cursor?data.cursor.bottom:null};
}
export async function xThread(id:string,signal?:AbortSignal):Promise<BlueskyPostThread>{
 const parsed=xPostId(id);if(!parsed)return {post:null,replies:[]};
 const data=await request(`status/${parsed.slice(2)}`,signal,12000,'interactive');return {post:data.status||data.tweet?mapXPost((data.status||data.tweet)!):null,replies:[]};
}
let searchUnavailableUntil=0;
async function alternativeSearch(query:string,options:{cursor?:string|null;feed?:'latest'|'top'|'media'|'media-top';signal?:AbortSignal;limit?:number;onPost?:(post:BlueskyMappedPost)=>void}){
 const offset=options.cursor?.startsWith('yahoo:')?Number(options.cursor.slice(6)):0;
 if(!Number.isInteger(offset)||offset<0||offset>1000)throw new Error('検索カーソルが無効です');
 const limit=Math.max(1,Math.min(20,Math.floor(options.limit??6)||6));
 const page=await relayTwitterSearch(query,options.feed??'latest',offset,options.signal,limit);
 const ids=page.ids.slice(0,limit);
 const results:BlueskyMappedPost[]=[];let index=0;
 await Promise.all(Array.from({length:Math.min(limit>6?3:2,ids.length)},async()=>{while(index<ids.length){const id=ids[index++];try{const item=await xThread(`x:${id}`,options.signal);if(item.post){results.push(item.post);options.onPost?.(item.post);}}catch(error){if(options.signal?.aborted)throw error;}}}));
 if(page.ids.length&&!results.length)throw new Error('twitterの投稿情報を取得できませんでした');
 const byId=new Map(results.map(post=>[post.id,post]));
 const next=ids.length<page.ids.length?offset+ids.length:page.cursor;
 return {posts:ids.flatMap(id=>byId.has(`x:${id}`)?[byId.get(`x:${id}`)!]:[]),cursor:next!==null?`yahoo:${next}`:null};
}
export async function searchXPage(query:string,options:{cursor?:string|null;feed?:'latest'|'top'|'media'|'media-top';signal?:AbortSignal;preferAlternative?:boolean;limit?:number;onPost?:(post:BlueskyMappedPost)=>void}={}){
 const id=xPostId(query);if(id){const data=await xThread(id,options.signal);return {posts:data.post?[data.post]:[],cursor:null};}
 const q=query.replace(/(?:^|\s)source:(?:x|twitter)(?=\s|$)/gi,' ').replace(/(from:|to:)([\w]{1,15})@(?:x|twitter)\.com/gi,'$1$2').trim();
 if(!q)return {posts:[],cursor:null};
 const authorOnly=q.match(/^\(?from:([A-Za-z0-9_]{1,15})\)?(?: filter:(media|images|videos))?$/);
 if(authorOnly){const page=await xFeed({actor:`${authorOnly[1]}@twitter.com`,cursor:options.cursor,filter:authorOnly[2]||options.feed==='media'?'posts_with_media':'posts_with_replies',signal:options.signal});return {posts:page.posts,cursor:page.cursor};}
 if(options.preferAlternative||options.cursor?.startsWith('yahoo:')||(!options.cursor&&Date.now()<searchUnavailableUntil))return alternativeSearch(q,options);
 const params=new URLSearchParams({q,count:'20',feed:options.feed??'latest'});if(options.cursor)params.set('cursor',options.cursor);
 let data:FxPage;
 try{data=await request(`search?${params}`,options.signal,4000,'interactive');}catch(error){if(options.signal?.aborted||error instanceof Error&&error.message.includes('(429)'))throw error;searchUnavailableUntil=Date.now()+60000;return alternativeSearch(q,options);}
 if(data.code===404){searchUnavailableUntil=Date.now()+60000;return alternativeSearch(q,options);}
 return {posts:[...new Map((data.results??[]).map(raw=>mapXPost(raw)).filter((post):post is BlueskyMappedPost=>!!post).map(post=>[post.id,post])).values()],cursor:data.cursor?.bottom&&data.cursor.bottom!==options.cursor?data.cursor.bottom:null};
}
export async function searchX(query:string,includePosts=true,signal?:AbortSignal){
 const id=xPostId(query);if(id){const thread=await xThread(id,signal);return {posts:includePosts&&thread.post?[thread.post]:[],users:[]};}
 if(isXActor(query)){const profile=await xProfile(query,signal);const page=includePosts?await xFeed({actor:query,signal}):{posts:[]};return {posts:page.posts,users:profile?[profile]:[]};}
 if(!includePosts){const data=await request(`typeahead?${new URLSearchParams({q:query,result_type:'users'})}`,signal,12000,'interactive');let users=(data.users??[]).map(mapXUser);if(!users.length&&/^[A-Za-z0-9_]{1,15}$/.test(query)){const exact=await xProfile(`${query}@twitter.com`,signal);if(exact)users=[exact];}return {posts:[],users};}
 const page=await searchXPage(query,{signal});return {posts:page.posts,users:[]};
}

export async function xFollowList(actor:string,following:boolean,cursor?:string|null,limit=50,signal?:AbortSignal){
 const params=new URLSearchParams({count:String(limit)});if(cursor)params.set('cursor',cursor);
 const data=await request(`profile/${encodeURIComponent(xHandle(actor))}/${following?'following':'followers'}?${params}`,signal);
 if(data.code!==200||!Array.isArray(data.results))throw new Error("Twitterのフォロー一覧を取得できませんでした");
 const users=data.results as unknown as FxUser[];
 return {users:users.filter(user=>!!user.screen_name&&!!user.id).map(mapXUser),cursor:data.cursor?.bottom??null};
}

export const twitterReplyUrl=(id:string)=>/^x:\d{2,20}$/.test(id)?`https://twitter.com/intent/tweet?in_reply_to=${id.slice(2)}`:null;

/** Validate expanded source URLs as well as structured quotes; never match an ID substring. */
function matchesTwitterQuote(post:BlueskyMappedPost,target:string):boolean {
 if(post.id===target)return false;
 const parent=post.parentId??post.parentPost?.id;
 if(parent)return parent===target;
 return (post.content.match(/https?:\/\/[^\s<>"「」]+/gi)??[]).some(url=>xPostId(url.replace(/[。、,)!?]+$/g,''))===target);
}

export async function fetchTwitterPostActivity(postId:string,tab:'quotes'|'reposts',cursor?:string|null,signal?:AbortSignal){
 if(tab==='quotes')signal=signal?AbortSignal.any([signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000);
 const id=xPostId(postId);if(!id)throw new Error('投稿IDが無効です');
 const prefix='quotes-search:';
 const search=async()=>{
  const next=cursor?.startsWith(prefix)?decodeURIComponent(cursor.slice(prefix.length)):undefined;
  const result=await searchXPage(`url:${id.slice(2)} -filter:retweets`,{cursor:next,feed:'latest',signal,preferAlternative:true,limit:6});
  return {users:[],posts:result.posts.filter(post=>matchesTwitterQuote(post,id)),cursor:result.cursor?prefix+encodeURIComponent(result.cursor):null};
 };
 if(tab==='quotes'&&cursor?.startsWith(prefix))return search();
 const params=new URLSearchParams({count:tab==='quotes'?'20':'50'});if(cursor)params.set('cursor',cursor);
 let data:FxPage;
 try{
  data=await request(`status/${id.slice(2)}/${tab}?${params}`,signal,tab==='quotes'?4000:8000,'interactive');
  if(data.code!==200)throw new Error(`twitterのアクティビティを取得できませんでした (${data.code})`);
 }catch(error){
  if(tab!=='quotes'||signal?.aborted||error instanceof Error&&error.message.includes('(429)'))throw error;
  return search();
 }
 const users=tab==='reposts'?(data.users??data.results??[]) as FxUser[]:[];
 const mappedUsers=users.filter(user=>user.id&&user.screen_name).map(mapXUser);
 const posts=tab==='quotes'?(data.results??[]).flatMap(row=>{const post=mapXPost(row);return post&&matchesTwitterQuote(post,id)?[post]:[];}):[];
 return {users:mappedUsers,posts,cursor:data.cursor?.bottom&&data.cursor.bottom!==cursor?data.cursor.bottom:null};
}

// All requests, credentials and IDs are scoped to the selected server.
 const MISSKEY_ORIGIN = 'https://misskey.io';
 const MISSKEY_HANDLES_KEY = 'lime_misskey_author_handles';
export const isMisskeyId = (id?: string | null) => Boolean(id?.startsWith('misskey:') || id?.startsWith('misskey-user:'));
export const isMisskeyActor = (actor: string) => isMisskeyId(actor) || actor === 'misskey.io' || /^[^@\s/]+@[^@\s/]+$/.test(actor) || actor.startsWith(`${MISSKEY_ORIGIN}/@`);
export function misskeyEnabled() { return true; }
export function configuredMisskeyHandles(respectEnabled=true): string[] {
  if (respectEnabled && !misskeyEnabled()) return [];
  const cloud = cloudExternalHandles('misskey');
  if (cloud !== null) return cloud;
  try { return [...new Set<string>(JSON.parse(localStorage.getItem(MISSKEY_HANDLES_KEY) || '[]').filter((v:unknown) => typeof v === 'string' && /^[^@\s/]+@[^@\s/]+$/.test(v)))]; } catch { return []; }
}
// Misskey is an account reader, not an additional login provider.
type MisskeyUser = {id:string;username:string;host?:string|null;name?:string|null;avatarUrl?:string;bannerUrl?:string;description?:string;createdAt?:string;followersCount?:number;followingCount?:number;notesCount?:number;isBot?:boolean;isFollowing?:boolean};
export type MisskeyNote = {id:string;createdAt:string;text?:string|null;cw?:string|null;visibility:string;user:MisskeyUser;files?:{type:string;url:string;thumbnailUrl?:string;properties?:{width?:number;height?:number};isSensitive?:boolean;comment?:string|null}[];reactions?:Record<string,number>;myReaction?:string|null;repliesCount?:number;renoteCount?:number;renote?:MisskeyNote;replyId?:string|null;reply?:MisskeyNote};
const relayCooldowns=new Map<string,number>();
export async function misskeyRequest<T>(endpoint:string, body:Record<string,unknown>={}, signal?:AbortSignal, required=false):Promise<T> {
  if (required) throw new Error('Misskeyの操作は元のサイトで行ってください');
  const {i: _unusedCredential, ...params}=body;
  const controller=new AbortController();
  const abort=()=>controller.abort(signal?.reason);
  if(signal?.aborted) abort();else signal?.addEventListener('abort',abort,{once:true});
  const timer=setTimeout(()=>controller.abort(new DOMException('Misskey request timed out','TimeoutError')),10000);
  try {
  const {data:{session}}=await supabase.auth.getSession();
  const readRelay=async()=>{
    const result=await externalRead(()=>supabase.functions.invoke('link-preview',{body:{mode:'misskey',endpoint,params},signal:controller.signal}),controller.signal);
    const response=result.error?.context;
    if(response instanceof Response&&response.status===429)throw Object.assign(new Error('Misskeyの中継取得が一時的に制限されています'),{status:429,retryAfter:Math.max(1,Number(response.headers.get('retry-after'))||300)});
    if(result.error||!result.data||!('data' in result.data))throw new Error('Misskeyの取得に失敗しました');
    return result.data.data as T;
  };
  // The public API permits browser CORS reads; avoid the shared relay quota.
  const owner=session?.user?.id??'public';
  let response:Response;
  try {response=await externalRead(()=>fetch(`${MISSKEY_ORIGIN}/api/${endpoint}`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(params),signal:controller.signal}),controller.signal);}
  catch(error){
    if(!(error instanceof TypeError)||signal?.aborted||controller.signal.aborted)throw error;
    if((relayCooldowns.get(owner)??0)>Date.now())throw Object.assign(new Error('Misskeyの取得先が一時的に制限されています。時間をおいて再試行してください'),{status:429});
    try{return await readRelay();}catch(relayError){if((relayError as {status?:number}).status===429)relayCooldowns.set(owner,Date.now()+(relayError as {retryAfter:number}).retryAfter*1000);throw relayError;}
  }
  if (!response.ok) {
    const result=await response.json().catch(()=>null);
    throw new Error(`Misskey: ${result?.error?.message || response.status}`);
  }
  return response.status===204 ? undefined as T : await response.json() as T;
  } finally {clearTimeout(timer);signal?.removeEventListener('abort',abort);}
}
 function mapMisskeyUser(user:MisskeyUser):BlueskyProfile {
  if(!user?.id || !user.username)throw new Error("Misskeyのアカウント情報が無効です");
  return {id:`misskey-user:${user.id}`,username:`${user.username}@${user.host || 'misskey.io'}`,displayName:user.name || user.username,avatarUrl:user.avatarUrl || '',coverUrl:user.bannerUrl || '',bio:user.description || '',createdAt:user.createdAt || '',isOfficial:false,followersCount:user.followersCount || 0,followingCount:user.followingCount || 0,postsCount:user.notesCount || 0};
}
export function mapMisskeyNote(note:MisskeyNote,includeQuote=true):BlueskyMappedPost | null {
  if (note.visibility!=='public') return null;
  // Pure renotes are not a second copy of the same note. Quote notes retain their own ID.
  if (!note.text && !note.files?.length && note.renote) return null;
  const url=`${MISSKEY_ORIGIN}/notes/${note.id}`;
  const quoted=includeQuote && note.renote ? mapMisskeyNote(note.renote,false) : null;
  const replyParent=includeQuote && note.reply ? mapMisskeyNote(note.reply,false) : null;
  const replyId=note.replyId ?? note.reply?.id;
  const replyFields=replyId ? {externalReplyToId:`misskey:${MISSKEY_ORIGIN}/notes/${replyId}`,externalReplyToUsername:replyParent?.author.username,externalReplyParent:replyParent ? {repostsCount:0,repostedByMe:false,...replyParent,author:{coverUrl:'',...replyParent.author}} : null}:{};
  const imageAltTexts=(note.files??[]).filter(file=>file.type.startsWith('image/')).map(file=>file.comment??'');
  return {...replyFields,...(quoted ? {isQuote:true,parentId:quoted.id,parentPost:{...quoted,repostsCount:quoted.repostsCount??0,repostedByMe:false,author:{coverUrl:'',...quoted.author}}} : {}),id:`misskey:${url}`,mapLocation:extractPostMapLocation(note.text ?? ''),userId:`misskey-user:${note.user.id}`,content:[note.cw,note.text].filter(Boolean).join('\n\n'),imageUrls:(note.files || []).filter(file=>file.type.startsWith('image/')).map(file=>file.url),imageAltTexts,imageDimensions:(note.files??[]).filter(file=>file.type.startsWith('image/')).map(file=>file.properties?.width&&file.properties?.height?{width:file.properties.width,height:file.properties.height}:undefined),createdAt:note.createdAt,visibility:'public',likedByMe:Boolean(note.myReaction),likesCount:Object.values(note.reactions || {}).reduce((a,b)=>a+b,0),repostsCount:note.renoteCount??0,externalDetails:{reposts:note.renoteCount??0},commentsCount:note.repliesCount || 0,isBot:Boolean(note.user.isBot),cid:note.id,author:mapMisskeyUser(note.user),source:'misskey',blueskyUrl:url,blueskyUri:url};
}
const noteId = (id:string) => {
  const match=id.match(/^(?:misskey:)?https:\/\/misskey\.io\/notes\/([a-zA-Z0-9]+)$/);
  if (!match) throw new Error('Misskeyの投稿IDが無効です');
  return match[1];
};
const profileCache=new Map<string,{profile:BlueskyProfile;expires:number}>();
export async function misskeyProfile(actor:string,signal?:AbortSignal) {
  const normalized=actor.replace(`${MISSKEY_ORIGIN}/@`,'').replace(/^@/,'');
  const cached=profileCache.get(normalized.toLowerCase());
  if(cached && cached.expires>Date.now())return cached.profile;
  const [username,host]=normalized.split('@');
  const body=actor.startsWith('misskey-user:') ? {userId:actor.slice('misskey-user:'.length)} : {username,host:!host || host==='misskey.io' ? null:host};
  const row=await misskeyRequest<MisskeyUser|null>('users/show',body,signal);
  if(!row)throw new Error('Misskeyのアカウントが見つかりません');
  const profile=mapMisskeyUser(row);
  const entry={profile,expires:Date.now()+300000};
  profileCache.set(normalized.toLowerCase(),entry);profileCache.set(profile.username.toLowerCase(),entry);profileCache.set(profile.id,entry);
  if(profileCache.size>100)profileCache.delete(profileCache.keys().next().value!);
  return profile;
}
export async function misskeyFeed(options:{actor?:string;cursor?:string|null;limit?:number;filter?:string;signal?:AbortSignal;includeReposts?:boolean}={}) {
  const limit=Math.min(100,Math.max(1,options.limit || 30));
  const actor=options.actor || 'misskey.io';
  const body:Record<string,unknown>={limit,...(options.cursor ? {untilId:options.cursor} : {})};
  if(options.filter==='posts_with_media')body.withFiles=true;
  if(options.filter==='posts_with_replies')body.withReplies=true;
  if (actor!=='misskey.io') body.userId=(await misskeyProfile(actor,options.signal)).id.slice('misskey-user:'.length);
  const rows=await misskeyRequest<MisskeyNote[]>(actor==='misskey.io' ? 'notes/local-timeline' : 'users/notes',body,options.signal);
  return {posts:rows.filter(note=>(options.filter || 'posts_no_replies')!=='posts_no_replies' || !(note.replyId || note.reply)).map(note=>{
    const post=options.includeReposts && note.visibility==='public' && note.renote && !note.text && !note.files?.length ? mapMisskeyNote(note.renote) : mapMisskeyNote(note);
    return options.includeReposts && post && note.renote && !note.text && !note.files?.length
      ? {...post,profileRepostedBy:`misskey-user:${note.user.id}`,profileRepostedAt:note.createdAt} : post;
  }).filter((post):post is BlueskyMappedPost=>Boolean(post)),cursor:rows.length===limit ? rows.at(-1)!.id : null};
}
export async function misskeyThread(id:string,signal?:AbortSignal) {
  const body={noteId:noteId(id)};
  const [note,replies]=await Promise.all([misskeyRequest<MisskeyNote>('notes/show',body,signal),misskeyRequest<MisskeyNote[]>('notes/replies',{...body,limit:100},signal)]);
  return {post:mapMisskeyNote(note),replies:replies.map(note=>mapMisskeyNote(note)).filter((post):post is BlueskyMappedPost=>Boolean(post))};
}
const searchCache=new Map<string,{result:{posts:BlueskyMappedPost[];users:BlueskyProfile[]};expires:number}>();
/** Fetch only topic notes; discovery does not need a parallel account search. */
export async function fetchMisskeyTopicPosts(options:{query:string;cursor?:string|null;limit?:number;signal?:AbortSignal}) {
 const limit=Math.min(100,Math.max(1,options.limit??20));
 const notes=await misskeyRequest<MisskeyNote[]>('notes/search',{query:options.query,limit,...(options.cursor?{untilId:options.cursor}:{})},options.signal);
 return {posts:notes.map(note=>mapMisskeyNote(note)).filter((post):post is BlueskyMappedPost=>Boolean(post)),cursor:notes.length===limit?notes.at(-1)!.id:null};
}
export async function searchMisskeyPostPage(query:string,cursor:string|null=null,signal?:AbortSignal){
 const rows=await misskeyRequest<MisskeyNote[]>('notes/search',{query:query.trim().replace(/^#/,''),limit:30,...(cursor?{untilId:cursor}:{})},signal);
 const next=rows.length===30?rows.at(-1)?.id??null:null;
 return {posts:rows.map(note=>mapMisskeyNote(note)).filter((post):post is BlueskyMappedPost=>!!post),cursor:next!==cursor?next:null};
}

export async function searchMisskey(query:string,includePosts=true,signal?:AbortSignal,onUsers?:(users:BlueskyProfile[])=>void) {
  if (isAccountReadOnly()) return {posts:[],users:[]};
  const normalized=query.normalize('NFKC').trim().replace(`${MISSKEY_ORIGIN}/@`,'').replace(/^@+/, '');
  if(!normalized)return {posts:[],users:[]};
  const key=`${includePosts}:${normalized.toLocaleLowerCase()}`;
  const cached=searchCache.get(key) || (!includePosts ? searchCache.get(`true:${normalized.toLocaleLowerCase()}`):undefined);
  if(cached && cached.expires>Date.now())return cached.result;
  const nameQuery=normalized.replace(/@misskey\.io$/i,'');
  // Display-name search is ordered by activity at the server. Rank the broader
  // candidate list locally so an exact name is not lost behind active accounts.
  const cachedUsers=searchCache.get(`false:${normalized.toLocaleLowerCase()}`);
  const variants=[...new Set([nameQuery,nameQuery.replace(/[ァ-ヶ]/g,c=>String.fromCharCode(c.charCodeAt(0)-0x60)),nameQuery.replace(/[ぁ-ゖ]/g,c=>String.fromCharCode(c.charCodeAt(0)+0x60))])];
  // users/search excludes inactive accounts. Retain profiles already resolved by
  // handle so switching to their display name does not lose those accounts.
  const known=[...new Map([...profileCache.values()].map(entry=>[entry.profile.id,entry.profile])).values()].filter(user=>normalizeAccountText(`${user.displayName} ${user.username}`).includes(normalizeAccountText(nameQuery)));
  if(known.length&&!signal?.aborted)onUsers?.(known);
  const accountJobs:Promise<BlueskyProfile[]>[]=[Promise.resolve(known),...(cachedUsers && cachedUsers.expires>Date.now() ? [Promise.resolve(cachedUsers.result.users)]:variants.map(term=>misskeyRequest<MisskeyUser[]>('users/search',{query:term,limit:100,origin:'combined'},signal).then(rows=>rows.map(mapMisskeyUser))))];
  if((!cachedUsers || cachedUsers.expires<=Date.now()) && /^[a-zA-Z0-9_.-]+(?:@[^@\s]+)?$/.test(normalized)) {
    accountJobs.push(misskeyProfile(normalized.includes('@') ? normalized : `${normalized}@misskey.io`,signal).then(user=>[user]));
  }
  const readyUsers=new Map<string,BlueskyProfile>();
  const accounts=Promise.allSettled(accountJobs.map(job=>job.then(users=>{
    users.forEach(user=>readyUsers.set(user.id,user));
    if(!signal?.aborted&&users.length)onUsers?.([...readyUsers.values()].sort((a,b)=>accountSearchScore(b,normalized)-accountSearchScore(a,normalized)).slice(0,25));
    return users;
  }))).then(results=>{
    if(results.slice(1).length&&results.slice(1).every(result=>result.status==='rejected')&&!known.length)throw (results[1] as PromiseRejectedResult).reason;
    return results.flatMap(result=>result.status==='fulfilled' ? result.value:[]);
  });
  const [notes,users]=await Promise.allSettled([includePosts ? misskeyRequest<MisskeyNote[]>('notes/search',{query:query.trim().replace(/^#/, ''),limit:30},signal) : Promise.resolve([] as MisskeyNote[]),accounts]);
  if(signal?.aborted)throw signal.reason;
  if(users.status==='rejected'&&!includePosts)throw users.reason;
  if(notes.status==='rejected' && users.status==='rejected')throw notes.reason;
  const ranked=users.status==='fulfilled' ? [...new Map(users.value.map(user=>[user.id,user])).values()].sort((a,b)=>accountSearchScore(b,normalized)-accountSearchScore(a,normalized)):[];
  const result={posts:(notes.status==='fulfilled' ? notes.value:[]).map(note=>mapMisskeyNote(note)).filter((post):post is BlueskyMappedPost=>Boolean(post)),users:ranked.slice(0,25)};
  if(users.status==='fulfilled' && notes.status==='fulfilled') {
    searchCache.set(key,{result,expires:Date.now()+60000});
    if(searchCache.size>30)searchCache.delete(searchCache.keys().next().value!);
  }
  return result;
}
export async function misskeyFollowList(actor:string,following:boolean,cursor?:string|null,limit=30,signal?:AbortSignal) {
  const profile=await misskeyProfile(actor,signal);
  const rows=await misskeyRequest<{id:string;followee?:MisskeyUser;follower?:MisskeyUser}[]>(following ? 'users/following':'users/followers',{userId:profile.id.slice('misskey-user:'.length),limit,...(cursor ? {untilId:cursor} : {})},signal);
  return {users:rows.flatMap(row=>{const user=following ? row.followee:row.follower;return user ? [mapMisskeyUser(user)]:[];}),cursor:rows.length===limit ? rows.at(-1)!.id:null};
}
export async function misskeyViewer(id:string,signal?:AbortSignal) {
  const note=await misskeyRequest<MisskeyNote>('notes/show',{noteId:noteId(id)},signal);
  return {cid:note.id,likeUri:note.myReaction ? `misskey-reaction:${note.id}` : null};
}
export async function likeMisskey(id:string) {const target=noteId(id);await misskeyRequest('notes/reactions/create',{noteId:target,reaction:'❤️'},undefined,true);return `misskey-reaction:${target}`;}
export async function unlikeMisskey(id:string) {await misskeyRequest('notes/reactions/delete',{noteId:id.slice('misskey-reaction:'.length)},undefined,true);}
export async function misskeyFollowState(id:string,signal?:AbortSignal) {
  const user=await misskeyRequest<MisskeyUser>('users/show',{userId:id.slice('misskey-user:'.length)},signal);
  return {followUri:user.isFollowing ? `misskey-follow:${user.id}`:null};
}
export async function followMisskey(id:string) {const userId=id.slice('misskey-user:'.length);await misskeyRequest('following/create',{userId},undefined,true);return `misskey-follow:${userId}`;}
export async function unfollowMisskey(id:string) {await misskeyRequest('following/delete',{userId:id.slice('misskey-follow:'.length)},undefined,true);}
