import {boundedBody,secretMatches} from '../_shared/security.ts';
const encode=new TextEncoder();
const headers={'Cache-Control':'no-store'};
const hex=(buffer:ArrayBuffer)=>[...new Uint8Array(buffer)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
// The backup destination is the administrator's Mac. This endpoint only signs
// reads of existing project media; it never uploads a backup to another service.
export async function handleLocalMediaBackup(request:Request):Promise<Response>{
 if(request.method!=='POST')return Response.json({error:'Method not allowed'},{status:405,headers});
 const secret=Deno.env.get('BACKUP_CRON_SECRET');
 if(!secret||secret.length<24||!await secretMatches(request.headers.get('x-backup-secret'),secret))return Response.json({error:'Unauthorized'},{status:401,headers});
 let body:{action?:string;offset?:number};
 try{body=JSON.parse(await boundedBody(request,1024));}catch{return Response.json({error:'Invalid request'},{status:400,headers});}
 if(body.action!=='local-media'||body.offset!=null&&(!Number.isSafeInteger(body.offset)||body.offset<0))return Response.json({error:'Only local backup reads are supported'},{status:400,headers});
 try{
  const url=Deno.env.get('SUPABASE_URL')!,key=Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const response=await fetch(url+'/rest/v1/rpc/project_backup_snapshot',{method:'POST',headers:{apikey:key,Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(60000)});
  if(!response.ok)throw new Error('Snapshot unavailable');
  const snapshot=await response.json(),refs=new Set<string>();
  const find=(value:unknown)=>{if(typeof value==='string'&&value.startsWith('cloudinary:'))refs.add(value.slice(11));else if(Array.isArray(value))value.forEach(find);else if(value&&typeof value==='object')Object.values(value).forEach(find);};
  for(const table of snapshot.tables??[])if(table.schema==='public')find(table.rows);
  const all=[...refs].sort(),offset=body.offset??0,page=all.slice(offset,offset+40);
  const assets:Record<string,unknown>[]=[],errors:Record<string,string>[]=[];
  const cloud=Deno.env.get('CLOUDINARY_CLOUD_NAME'),apiKey=Deno.env.get('CLOUDINARY_API_KEY'),apiSecret=Deno.env.get('CLOUDINARY_API_SECRET');
  if(page.length&&(!cloud||!apiKey||!apiSecret))throw new Error('Media signing unavailable');
  for(const ref of page){
   const publicId=ref.replace(/\.(png|jpg|jpeg|webp|gif|avif)$/i,'');
   if(!/^[a-zA-Z0-9_./-]{1,1024}$/.test(publicId)){errors.push({ref,error:'Invalid media reference'});continue;}
   const metadata=await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloud!)}/resources/image/authenticated/${encodeURIComponent(publicId)}`,{headers:{Authorization:'Basic '+btoa(apiKey+':'+apiSecret)},signal:AbortSignal.timeout(20000)});
   if(!metadata.ok){errors.push({ref,error:`Media lookup failed (${metadata.status})`});continue;}
   const asset=await metadata.json();if(asset.public_id!==publicId||!asset.format){errors.push({ref,error:'Media identity mismatch'});continue;}
   const now=Math.floor(Date.now()/1000),params={public_id:publicId,format:String(asset.format),type:'authenticated',timestamp:String(now),expires_at:String(now+3600),attachment:'false'};
   const signature=hex(await crypto.subtle.digest('SHA-1',encode.encode(Object.entries(params).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${k}=${v}`).join('&')+apiSecret)));
   assets.push({ref,publicId,version:asset.version,format:asset.format,bytes:asset.bytes,url:`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloud!)}/image/download?${new URLSearchParams({...params,api_key:apiKey!,signature})}`});
  }
  return Response.json({format:'limenote-local-media-v1',assets,errors,total:all.length,next:offset+page.length<all.length?offset+page.length:null},{headers});
 }catch{return Response.json({error:'Local media backup read failed'},{status:500,headers});}
}

if(import.meta.main)Deno.serve(handleLocalMediaBackup);
