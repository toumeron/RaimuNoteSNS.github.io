import { lookup } from "node:dns/promises";


export type LinkPreview = {url:string;domain:string;title:string;image:string;description?:string};
function decode(value:string):string {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt);/gi,(_,entity:string)=>{
    if(entity[0]==='#'){const code=entity[1].toLowerCase()==='x'?parseInt(entity.slice(2),16):parseInt(entity.slice(1),10);return code>0&&code<=0x10ffff?String.fromCodePoint(code):'';}
    return ({amp:'&',quot:'"',apos:"'",lt:'<',gt:'>'} as Record<string,string>)[entity.toLowerCase()]??'';
  });
}
export function publicUrl(raw:string):URL {
  const url=new URL(raw);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||(url.port&&!['80','443'].includes(url.port)))throw new Error('Invalid URL');
  if(!url.hostname.includes('.')||/localhost|\.local$|\.internal$/i.test(url.hostname))throw new Error('Private host');
  return url;
}
export function publicAddress(address:string):boolean {
  if(address.includes(':')){
    // Canonicalize first so zero-padded spellings cannot bypass prefix checks.
    // Transition networks can embed a private IPv4 destination; protocol and
    // documentation ranges are not ordinary public web destinations either.
    let canonical:string;
    try{canonical=new URL(`http://[${address}]/`).hostname.slice(1,-1);}catch{return false;}
    const parts=canonical.split(':'),first=parseInt(parts[0],16),second=parseInt(parts[1]||'0',16);
    const halves=canonical.split('::'),left=halves[0].split(':').filter(Boolean),right=(halves[1]??'').split(':').filter(Boolean);
    const words=(halves.length===2?[...left,...Array(8-left.length-right.length).fill('0'),...right]:left).map(word=>parseInt(word,16));
    return first>=0x2000&&first<=0x3fff&&
      !(first===0x2001&&(second<=0x1ff||second===0xdb8))&&
      first!==0x2002&&!(first===0x3fff&&second<=0xfff)&&
      !((words[4]===0||words[4]===0x200)&&words[5]===0x5efe);
  }
  const parts=address.split('.').map(Number);if(parts.length!==4||parts.some(n=>!Number.isInteger(n)||n<0||n>255))return false;
  const [a,b]=parts;
  return !(a===0||a===10||a===127||a>=224||(a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&(b===168||b===0||b===2||(b===88&&parts[2]===99)))||(a===100&&b>=64&&b<=127)||(a===198&&(b===18||b===19||b===51))||(a===203&&b===0));
}
function attributes(tag:string):Record<string,string>{
 const result:Record<string,string>={};
 for(const match of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g))result[match[1].toLowerCase()]=decode(match[2]??match[3]??match[4]);
 return result;
}
export function metadata(html:string,finalUrl:string,originalUrl=finalUrl):LinkPreview|null {
  const values=new Map<string,string>();
  for(const tag of html.match(/<meta\b[^>]*>/gi)??[]){
    const attrs=attributes(tag);
    const key=(attrs.property??attrs.name??'').toLowerCase();if(attrs.content&&!values.has(key))values.set(key,attrs.content);
  }
  const clean=(value:string)=>decode(value).replace(/<[^>]*>/g,'').replace(/\s+/g,' ').trim();
  let product:Record<string,unknown>|undefined;
  for(const tag of html.match(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi)??[]){
    if(!/application\/ld\+json/i.test(tag.slice(0,tag.indexOf('>'))))continue;
    try{const value=JSON.parse(tag.slice(tag.indexOf('>')+1).replace(/<\/script\s*>$/i,''));const candidates=[value,...(Array.isArray(value)?value:[]),...(Array.isArray(value?.['@graph'])?value['@graph']:[])];product=candidates.find(row=>row&&typeof row==='object'&&[row['@type']].flat().includes('Product'));if(product)break;}catch{/* Invalid structured data cannot replace page metadata. */}
  }
  const amazon=/(^|\.)amazon\.co\.jp$/.test(new URL(finalUrl).hostname);
  const productTitle=amazon?html.match(/<(?:span|h1)\b[^>]*\bid\s*=\s*["']productTitle["'][^>]*>([\s\S]*?)<\/(?:span|h1)\s*>/i)?.[1]:undefined;
  const description=clean(values.get('og:description')??values.get('twitter:description')??values.get('description')??(typeof product?.description==='string'?product.description:'')).slice(0,500);
  const title=clean(values.get('og:title')??values.get('twitter:title')??productTitle??(typeof product?.name==='string'?product.name:undefined)??html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1]??'').slice(0,300);
  if(!title&&!description)return null;
  const domain=new URL(finalUrl).hostname.replace(/^www\./,'');
  let rawImage=values.get('og:image')??values.get('twitter:image')??values.get('twitter:image:src');
  if(!rawImage&&product?.image){const value=Array.isArray(product.image)?product.image[0]:product.image;rawImage=typeof value==='string'?value:typeof value==='object'&&value&&'url' in value?String(value.url):undefined;}
  if(!rawImage&&amazon){
    for(const tag of html.match(/<img\b[^>]*>/gi)??[]){const attrs=attributes(tag);if(!['landingImage','imgBlkFront','ebooksImgBlkFront'].includes(attrs.id))continue;rawImage=attrs['data-old-hires']||attrs.src;break;}
  }
  if(!rawImage){for(const tag of html.match(/<link\b[^>]*>/gi)??[]){const attrs=attributes(tag);if(attrs.rel?.split(/\s+/).includes('image_src')){rawImage=attrs.href;break;}}}
  let image='';
  if(rawImage){try{image=publicUrl(new URL(rawImage,finalUrl).href).href;}catch{/* Keep genuine text metadata even without a usable image. */}}
  return {url:originalUrl,domain,title:title||domain,image,...(description?{description}:{})};
}


// twitterSearch
const twitterSearchCache=new Map<string,{until:number;ids:string[];total:number}>();
 function parseTwitterSearchPage(html:string):{ids:string[];total:number}{
 const json=html.match(/<script\b[^>]*\bid="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i)?.[1];
 if(!json)throw new Error('Search data missing');
 const page=JSON.parse(json)?.props?.pageProps?.pageData;
 if(page?.status!==200||!Array.isArray(page?.timeline?.entry))throw new Error('Search unavailable');
 const ids=[...new Set<string>(page.timeline.entry.map((row:{id?:unknown})=>row.id).filter((id:unknown):id is string=>typeof id==='string'&&/^\d{2,20}$/.test(id)))];
 return {ids,total:Math.max(ids.length,Number(page.timeline.head?.totalResultsAvailable)||0)};
}
export async function loadTwitterSearch(query:unknown,feed:unknown,offset:unknown,limit:unknown=6){
 if(typeof query!=='string'||!query.trim()||query.length>500)throw new Error('Invalid query');
 if(!['latest','top','media','media-top'].includes(String(feed)))throw new Error('Invalid feed');
 if(typeof offset!=='number'||!Number.isInteger(offset)||offset<0||offset>1000)throw new Error('Invalid cursor');
 if(typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>20)throw new Error('Invalid limit');
 const block=Math.floor(offset/40)*40,key=JSON.stringify([query,feed,block]);
 let saved=twitterSearchCache.get(key);
 if(!saved||saved.until<Date.now()){
  const params=new URLSearchParams({p:query,ei:'UTF-8',b:String(block)});if(feed==='top'||feed==='media-top')params.set('md','h');if(feed==='media'||feed==='media-top')params.set('mtype','image');
  const response=await fetch(`https://search.yahoo.co.jp/realtime/search?${params}`,{headers:{Accept:'text/html'},redirect:'error',signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw new Error(`Search HTTP ${response.status}`);
  const reader=response.body?.getReader();if(!reader)throw new Error('Empty search');const chunks:Uint8Array[]=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>4*1024*1024)throw new Error('Search too large');chunks.push(value);}}finally{await reader.cancel();}
  const bytes=new Uint8Array(size);let pos=0;for(const chunk of chunks){bytes.set(chunk,pos);pos+=chunk.length;}
  saved={until:Date.now()+60000,...parseTwitterSearchPage(new TextDecoder().decode(bytes))};
  if(twitterSearchCache.size>=30)twitterSearchCache.delete(twitterSearchCache.keys().next().value!);twitterSearchCache.set(key,saved);
 }
 const local=offset-block,ids=saved.ids.slice(local,local+limit),next=offset+ids.length;
 return {ids,cursor:ids.length&&next<Math.min(saved.total,1000)&&(local+ids.length<saved.ids.length||saved.ids.length===40)?next:null};
}




// http
const LIMIT=1_500_000;

export function decodeHttp(bytes:Uint8Array,truncated=false):{status:number;location?:string;html:string} {
  const text=new TextDecoder('latin1').decode(bytes),end=text.indexOf('\r\n\r\n');
  if(end<0)throw new Error('Invalid HTTP response');
  const head=text.slice(0,end),status=Number(head.match(/^HTTP\/1\.[01] (\d+)/)?.[1]);
  const headers=new Map(head.split('\r\n').slice(1).map(line=>{const colon=line.indexOf(':');return [line.slice(0,colon).toLowerCase(),line.slice(colon+1).trim()];}));
  if(status!==200||!/text\/html|application\/xhtml\+xml/i.test(headers.get('content-type')??''))return {status,location:headers.get('location'),html:''};
  let body=bytes.slice(end+4);
  if(/chunked/i.test(headers.get('transfer-encoding')??'')){
    const parts:Uint8Array[]=[];let cursor=0,total=0;
    while(cursor<body.length){
      let boundary=cursor;while(boundary<body.length-1&&!(body[boundary]===13&&body[boundary+1]===10))boundary++;
      const length=parseInt(new TextDecoder().decode(body.slice(cursor,boundary)).split(';')[0],16);
      if(!Number.isFinite(length)||length<0)throw new Error('Invalid HTTP chunks');
      if(boundary+2+length>body.length){if(!truncated)throw new Error('Invalid HTTP chunks');const tail=body.slice(boundary+2);parts.push(tail);total+=tail.length;break;}
      if(length===0)break;
      parts.push(body.slice(boundary+2,boundary+2+length));total+=length;cursor=boundary+2+length+2;
    }
    body=new Uint8Array(total);let offset=0;for(const part of parts){body.set(part,offset);offset+=part.length;}
  }
  return {status,html:new TextDecoder().decode(body)};
}

// Connect to the validated address, then validate TLS against the original host.
// Supabase's Node HTTP shim does not implement custom DNS lookup callbacks.
export async function page(url:URL,userAgent="Mozilla/5.0 (compatible; LimeNote/1.0)"):Promise<{status:number;location?:string;html:string}> {
  let dnsTimer:ReturnType<typeof setTimeout>|undefined;
  const addresses=await Promise.race([lookup(url.hostname,{all:true}),new Promise<never>((_,reject)=>{dnsTimer=setTimeout(()=>reject(new Error('Timeout')),10000);})]).finally(()=>clearTimeout(dnsTimer));
  if(!addresses.length||addresses.some(item=>!publicAddress(item.address)))throw new Error('Private address');
  // These domains are operated by the platforms themselves, with no user-managed DNS.
  // Use the platform HTTP stack for their HTTP/2 compatibility; redirects remain manual.
  if(/(^|\.)(pixiv\.net|booth\.pm|fanbox\.cc)$/.test(url.hostname)){
    const response=await fetch(url,{headers:{'User-Agent':userAgent,'Accept':'text/html,application/xhtml+xml','Accept-Language':'ja-JP,ja;q=0.9,en;q=0.5'},redirect:'manual',signal:AbortSignal.timeout(10000)});
    if(response.status!==200||!/text\/html|application\/xhtml\+xml/i.test(response.headers.get('content-type')??'')){await response.body?.cancel();return {status:response.status,location:response.headers.get('location')??undefined,html:''};}
    const reader=response.body!.getReader(),chunks:Uint8Array[]=[];let size=0;
    try{while(true){const {value,done}=await reader.read();if(done)break;const part=value.subarray(0,LIMIT-size);chunks.push(part);size+=part.length;if(size>=LIMIT)break;}}finally{await reader.cancel();}
    const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
    return {status:200,html:new TextDecoder().decode(bytes)};
  }
  let connection:Deno.Conn|undefined;
  let finished=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  const operation=(async()=>{
    const tcp=await Deno.connect({hostname:addresses[0].address,port:Number(url.port||(url.protocol==='https:'?443:80))});
    // A TCP connect can finish after Promise.race already timed out. Close that
    // late socket instead of starting unbounded work without a deadline timer.
    if(finished){tcp.close();throw new Error('Timeout');}
    connection=tcp;
    if(url.protocol==='https:')connection=await Deno.startTls(tcp,{hostname:url.hostname});
    if(finished){connection.close();throw new Error('Timeout');}
    const message=new TextEncoder().encode(`GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nUser-Agent: ${userAgent}\r\nAccept: text/html,application/xhtml+xml\r\nAccept-Encoding: identity\r\nAccept-Language: ja-JP,ja;q=0.9,en;q=0.5\r\nConnection: close\r\n\r\n`);
    let written=0;while(written<message.length)written+=await connection.write(message.subarray(written));
    const parts:Uint8Array[]=[];let length=0,truncated=false;
    while(true){const buffer=new Uint8Array(16384),count=await connection.read(buffer);if(count===null)break;const part=buffer.slice(0,Math.min(count,LIMIT-length));length+=part.length;parts.push(part);if(length>=LIMIT){truncated=true;break;}}
    const bytes=new Uint8Array(length);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.length;}
    return decodeHttp(bytes,truncated);
  })();
  try{return await Promise.race([operation,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{try{connection?.close();}catch{/* Closed */}reject(new Error('Timeout'));},10000);})]);}
  finally{finished=true;clearTimeout(timer);try{connection?.close();}catch{/* Closed */}}
}