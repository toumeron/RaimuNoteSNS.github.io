import { mapBoundsContain,validMapLocation,type MapBounds,type MapPostPin } from "../../../src/lib/mapLocation.ts";
import { metadata,page,publicUrl,type LinkPreview } from "./metadata.ts";

// load
// Fixed-server API reader for clients whose cross-origin requests are blocked.
// This is a public-data reader; provider credentials and writes are never accepted.
export async function loadMisskey(endpoint:unknown, params:unknown):Promise<unknown> {
 const reads=['notes/local-timeline','notes/featured','notes/search','notes/show','notes/children','notes/replies','users/show','users/notes','users/search','users/following','users/followers'];
 if(typeof endpoint!=='string'||!reads.includes(endpoint))throw new Error('Unsupported Misskey endpoint');
 if(!params||typeof params!=='object'||Array.isArray(params))throw new Error('Invalid Misskey parameters');
 const input=params as Record<string,unknown>,body:Record<string,unknown>={};
 for(const key of ['noteId','userId','untilId']){
  if(input[key]!==undefined){if(typeof input[key]!=='string'||!/^[a-zA-Z0-9-]{1,128}$/.test(input[key] as string))throw new Error('Invalid Misskey ID');body[key]=input[key];}
 }
 for(const key of ['query','username','host','origin']){
  if(input[key]!==undefined){if(input[key]!==null&&(typeof input[key]!=='string'||(input[key] as string).length>200))throw new Error('Invalid Misskey search');body[key]=input[key];}
 }
 if(input.withFiles!==undefined){if(typeof input.withFiles!=='boolean')throw new Error('Invalid Misskey media filter');body.withFiles=input.withFiles;}
 if(input.withReplies!==undefined){if(typeof input.withReplies!=='boolean')throw new Error('Invalid Misskey reply filter');body.withReplies=input.withReplies;}
 if(input.limit!==undefined)body.limit=Math.min(100,Math.max(1,Number(input.limit)||30));
 if(input.i!==undefined)throw new Error('Misskey credentials are not supported');
 const response=await fetch(`https://misskey.io/api/${endpoint}`,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json','User-Agent':'LimeNote/1.0'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
 // A missing exact-handle candidate is an ordinary empty search result.
 if(endpoint==='users/show'&&response.status===404)return null;
 if(!response.ok)throw new Error(`Misskey API ${response.status}`);
 if(response.status===204)return null;
 const value=await response.json();
 // Do not return non-public notes, including nested quotes/replies, or private account fields.
 const userFields=['id','username','host','name','avatarUrl','bannerUrl','description','createdAt','followersCount','followingCount','notesCount','isBot','isFollowing'];
 const clean=(item:unknown):unknown=>{
  if(Array.isArray(item))return item.map(clean).filter(value=>value!==null);
  if(!item||typeof item!=='object')return item;
  const row=item as Record<string,unknown>;
  // Preserve an opaque ID for untilId pagination without forwarding private content.
  if(typeof row.visibility==='string'&&row.visibility!=='public')return {id:row.id,visibility:row.visibility};
  if(typeof row.username==='string')return Object.fromEntries(userFields.filter(key=>key in row).map(key=>[key,row[key]]));
  return Object.fromEntries(Object.entries(row).filter(([key])=>key!=='token'&&key!=='i').map(([key,value])=>[key,clean(value)]));
 };
 return clean(value);
}
export async function loadPreview(raw:string,readPage:typeof page=page):Promise<LinkPreview|null> {
  const original=publicUrl(raw).href;let url=publicUrl(original);const visited=new Set<string>();
  for(let redirects=0;redirects<=8;redirects++){
    if(visited.has(url.href))return null;visited.add(url.href);
    const amazon=/(^|\.)(amazon\.co\.jp|amzn\.asia)$/.test(url.hostname);
    const browserAgent='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    let result=await readPage(url,amazon?browserAgent:undefined);
    if(amazon&&result.status>=400&&url.hostname!=='amzn.asia'){const asin=url.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:\/|$)/i)?.[1];if(asin){url=new URL('/gp/product/'+asin,url.origin);result=await readPage(url,browserAgent);}}
    if(result.status>=300&&result.status<400&&result.location){url=publicUrl(new URL(result.location,url).href);continue;}
    if(result.status!==200){if(result.status===404&&!amazon)return null;throw new Error('Page HTTP '+result.status);}
    // Some shorteners use HTML refresh instead of an HTTP Location header.
    const refresh=result.html.match(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/i)?.[0];
    const target=refresh?.match(/content\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const content=target?.[1]??target?.[2];
    const destination=content?.match(/^\s*\d+(?:\.\d+)?\s*;\s*url\s*=\s*(.*?)\s*$/i)?.[1]?.replace(/^["']|["']$/g,'');
    if(destination){const next=publicUrl(new URL(destination.replace(/&amp;/gi,'&'),url).href);if(next.href!==url.href){url=next;continue;}}
    let preview=metadata(result.html,url.href,original);
    if(/(^|\.)amazon\.co\.jp$/.test(url.hostname)&&(!preview?.image||/^Amazon\.co\.jp\s*$/i.test(preview.title))){
      const asin=url.pathname.match(/\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?:\/|$)/i)?.[1];
      if(asin){
        // Product pages have different layouts on the desktop and mobile storefronts.
        for(const path of ['/dp/'+asin,'/gp/aw/d/'+asin]){
          const canonical=new URL(path,url.origin);
          const retry=await readPage(canonical,browserAgent);
          if(retry.status!==200)continue;
          const improved=metadata(retry.html,canonical.href,original);
          if(improved?.image){preview=improved;break;}
          if(improved&&!/^Amazon\.co\.jp\s*$/i.test(improved.title))preview=improved;
        }
      }
      if(!preview||/^Amazon\.co\.jp\s*$/i.test(preview.title))throw new Error('Amazon product unavailable');
    }
    return preview;
  }
  return null;
}

 function allowedImage(raw:string,storageHost:string):URL{
 const url=publicUrl(raw);
 const platform=/^(?:res\.cloudinary\.com|cdn\.bsky\.app|video\.bsky\.app|(?:media|proxy)\.misskeyusercontent\.jp|pbs\.twimg\.com|melonbooks\.akamaized\.net|media\d*\.tenor\.com|media\.tenor\.com|m\.media-amazon\.com|images-na\.ssl-images-amazon\.com|images-fe\.ssl-images-amazon\.com)$/i.test(url.hostname);
 if(url.protocol!=='https:'||(!platform&&!(url.hostname===storageHost&&url.pathname.startsWith('/storage/v1/object/'))))throw new Error('Unsupported image host');
 return url;
}
export async function loadImage(raw:string,storageHost:string):Promise<Blob>{
 let url=allowedImage(raw,storageHost);
 for(let redirects=0;redirects<=3;redirects++){
  const response=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(20000),headers:{Accept:'image/*'}});
  if(response.status>=300&&response.status<400){const location=response.headers.get('location');await response.body?.cancel();if(!location)break;url=allowedImage(new URL(location,url).href,storageHost);continue;}
  const type=response.headers.get('content-type')??'';
  if(!response.ok||!type.startsWith('image/')||!response.body){await response.body?.cancel();throw new Error('Image unavailable');}
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];let bytes=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>16*1024*1024)throw new Error('Image too large');chunks.push(value);}}finally{await reader.cancel();}
  const buffer=new Uint8Array(bytes);let offset=0;for(const chunk of chunks){buffer.set(chunk,offset);offset+=chunk.byteLength;}
  return new Blob([buffer],{type});
 }
 throw new Error('Image redirect limit');
}


// bluesky
const endpoints=new Set(['app.bsky.feed.searchPosts','app.bsky.actor.searchActors','app.bsky.actor.searchActorsTypeahead']);
/** Public, read-only searches on one fixed AppView; no provider credentials or arbitrary URLs. */
export async function loadBlueskySearch(endpoint:unknown,params:unknown):Promise<unknown>{
 if(typeof endpoint!=='string'||!endpoints.has(endpoint))throw new Error('Unsupported Bluesky endpoint');
 if(!params||typeof params!=='object'||Array.isArray(params))throw new Error('Invalid Bluesky parameters');
 const input=params as Record<string,unknown>,query=new URLSearchParams();
 const allowed=new Set(['q','limit','cursor','sort','lang','author','mentions','since','until','tag','url','domain']);
 for(const [key,value]of Object.entries(input)){
  if(!allowed.has(key)||typeof value!=='string'||value.length>1000)throw new Error('Invalid Bluesky parameter');
  if(key==='limit'&&(!/^\d+$/.test(value)||Number(value)<1||Number(value)>100))throw new Error('Invalid Bluesky limit');
  if(key==='sort'&&!['top','latest'].includes(value))throw new Error('Invalid Bluesky sort');
  query.set(key,value);
 }
 if(!query.get('q')?.trim())throw new Error('Bluesky query required');
 const response=await fetch(`https://api.bsky.app/xrpc/${endpoint}?${query}`,{method:'GET',headers:{Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(12000)});
 if(!response.ok)throw new Error(`Bluesky API ${response.status}`);
 if(!response.body)throw new Error('Empty Bluesky response');
 const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>2*1024*1024)throw new Error('Bluesky response too large');chunks.push(value);}}finally{await reader.cancel();}
 const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
 return JSON.parse(new TextDecoder().decode(bytes));
}


// geoMaps
type GeoMapJob={provider:'flickr';bounds:MapBounds;search:string;page:number;from:number;until:number};
function flickrAvatarUrl(owner:string,server:unknown,farm:unknown):string {
 const iconServer=String(server??''),iconFarm=String(farm??'');
 return /^\d+@N\d+$/.test(owner)&&/^[1-9]\d*$/.test(iconServer)&&/^\d+$/.test(iconFarm)?`https://farm${iconFarm}.staticflickr.com/${iconServer}/buddyicons/${owner}.jpg`:'https://www.flickr.com/images/buddyicon.gif';
}
const checkBounds=(b:MapBounds)=>b&&[b.south,b.north,b.west,b.east].every(Number.isFinite)&&b.south>=-90&&b.north<=90&&b.south<b.north&&Math.abs(b.west)<=180&&Math.abs(b.east)<=180&&b.west!==b.east;
function geoMapJobs(bounds:MapBounds,search=''):GeoMapJob[]{
 if(!checkBounds(bounds)||typeof search!=='string'||search.length>100)throw new Error('Invalid geo map bounds');
 const areas=bounds.west>bounds.east?[{...bounds,east:180},{...bounds,west:-180}]:[bounds];
 return areas.map(bounds=>({provider:'flickr',bounds,search,page:1,from:1,until:Math.floor(Date.now()/1000)}));
}
async function readFlickr(params:Record<string,string>,key:string,reader:typeof fetch){
 const url=new URL('https://api.flickr.com/services/rest/');
 url.search=new URLSearchParams({...params,api_key:key,format:'json',nojsoncallback:'1'}).toString();
 const response=await reader(url,{signal:AbortSignal.timeout(15000),redirect:'error'});
 if(!response.ok)throw new Error('Flickr unavailable');
 const data=await response.json();if(data.stat!=='ok')throw new Error('Flickr request failed');return data;
}
async function loadGeoMapPins(input:unknown,key:string|undefined,reader:typeof fetch=fetch){
 if(!Array.isArray(input)||input.length>4)throw new Error('Invalid geo map jobs');
 const jobs=input as GeoMapJob[];
 for(const j of jobs)if(j?.provider!=='flickr'||!checkBounds(j.bounds)||typeof j.search!=='string'||j.search.length>100||!Number.isInteger(j.page)||j.page<1||j.page>16||!Number.isInteger(j.from)||!Number.isInteger(j.until)||j.from<1||j.until<j.from||j.until>Math.floor(Date.now()/1000)+60)throw new Error('Invalid geo map job');
 if(!key)return {schema:'geo-v1',configured:false,pins:[],next:[]};
 const pins:MapPostPin[]=[],next:GeoMapJob[]=[];
 for(const job of jobs){
  const b=job.bounds;
  const data=await readFlickr({method:'flickr.photos.search',bbox:`${b.west},${b.south},${b.east},${b.north}`,has_geo:'1',extras:'geo,date_upload,owner_name,icon_server',per_page:'250',page:String(job.page),min_upload_date:String(job.from),max_upload_date:String(job.until),sort:'date-posted-desc',safe_search:'1',...(job.search?{text:job.search}:{})},key,reader);
  const photos=data.photos;
  // Flickr caps a search at 4,000 results. Split the actual upload-time range
  // before pagination so earlier posts aren't silently cut off.
  if(Number(photos?.total)>4000&&job.from<job.until){const mid=Math.floor((job.from+job.until)/2);next.push({...job,page:1,until:mid},{...job,page:1,from:mid+1});continue;}
  for(const row of photos?.photo??[]){
   const mapLocation={latitude:Number(row.latitude),longitude:Number(row.longitude)};
   if(row.ispublic!==1||Number(row.accuracy)<=0||!Number.isFinite(Number(row.accuracy))||!validMapLocation(mapLocation)||!mapBoundsContain(b,mapLocation)||!/^\d+$/.test(String(row.id))||!/^\d+@N\d+$/.test(String(row.owner)))continue;
   const time=Number(row.dateupload);if(!Number.isFinite(time)||time<=0)continue;
   pins.push({id:`flickr:${row.owner}/${row.id}`,source:'flickr',createdAt:new Date(time*1000).toISOString(),author:{displayName:String(row.ownername||'Flickr'),avatarUrl:flickrAvatarUrl(String(row.owner),row.iconserver,row.iconfarm)},mapLocation});
  }
  if(job.page<Math.min(16,Number(photos?.pages)||0))next.push({...job,page:job.page+1});
 }
 return {schema:'geo-v1',configured:true,pins:[...new Map(pins.map(p=>[p.id,p])).values()],next};
}
async function loadGeoMapDetail(id:unknown,key:string|undefined,reader:typeof fetch=fetch){
 if(typeof id!=='string'||!/^flickr:\d+@N\d+\/\d+$/.test(id))throw new Error('Invalid Flickr post');
 if(!key)return null;
 const [owner,photoId]=id.slice(7).split('/');
 const data=await readFlickr({method:'flickr.photos.getInfo',photo_id:photoId},key,reader),photo=data.photo;
 if(photo?.visibility?.ispublic!==1||photo.owner?.nsid!==owner||String(photo.id)!==photoId)return null;
 // Plain text only; do not execute the photo's HTML description.
 return {id,originalUrl:`https://www.flickr.com/photos/${owner}/${photoId}/`,createdAt:new Date(Number(photo.dates?.posted)*1000).toISOString(),content:String(photo.title?._content??''),author:{displayName:String(photo.owner?.realname||photo.owner?.username||'Flickr'),avatarUrl:flickrAvatarUrl(owner,photo.owner?.iconserver,photo.owner?.iconfarm)}};
}

export { geoMapJobs,loadGeoMapDetail,loadGeoMapPins };
