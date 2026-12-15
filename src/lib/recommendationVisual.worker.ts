

// recommendationVisualQueue
/** Fetch a few images concurrently, but keep the model and decoded pixels serial. */
function createRecommendationVisualQueue<Context,Input,Prepared,Output>(options:{
 load:()=>Promise<Context>;
 prepare:(input:Input)=>Promise<Prepared>;
 infer:(context:Context,prepared:Prepared,input:Input)=>Promise<Output>;
 capacity?:number;
}){
 const capacity=options.capacity??3;
 let active=0,tail:Promise<unknown>=Promise.resolve();
 const waiting:Array<()=>void>=[];
 const acquire=()=>new Promise<void>(resolve=>{
  const start=()=>{active++;resolve();};
  if(active<capacity)start();else waiting.push(start);
 });
 return async(input:Input):Promise<Output>=>{
  await acquire();
  try{
   // Model initialization and image/PDS reads do not depend on each other.
   const [context,prepared]=await Promise.all([options.load(),options.prepare(input)]);
   const result=tail.then(()=>options.infer(context,prepared,input));
   tail=result.catch(()=>{});
   return await result;
  }finally{active--;waiting.shift()?.();}
 };
}
import { AutoProcessor,CLIPVisionModelWithProjection,env,RawImage,type Tensor } from '@huggingface/transformers';
import prototypes from './recommendationVisualPrototypes.json';

env.allowLocalModels=false;
env.backends.onnx.wasm.numThreads=1;
let engine:Promise<{processor:Awaited<ReturnType<typeof AutoProcessor.from_pretrained>>;model:CLIPVisionModelWithProjection}>|undefined;
function load(){
 engine??=Promise.all([
  AutoProcessor.from_pretrained(prototypes.model,{revision:prototypes.revision}),
  (async()=>{
   const gpu=(navigator as Navigator&{gpu?:{requestAdapter:()=>Promise<unknown>}}).gpu;
   if(gpu){try{if(await gpu.requestAdapter())return await CLIPVisionModelWithProjection.from_pretrained(prototypes.model,{revision:prototypes.revision,dtype:'q8',device:'webgpu'});}catch{/* Keep the same model/precision on CPU when GPU initialization is unavailable. */}}
   return CLIPVisionModelWithProjection.from_pretrained(prototypes.model,{revision:prototypes.revision,dtype:'q8',device:'wasm'});
  })(),
 ]).then(([processor,model])=>({processor,model})).catch(error=>{engine=undefined;throw error;});
 return engine;
}
const cancelled=new Set<number>();
const pdsHosts=new Map<string,Promise<string>>();
async function imageBlob(url:string):Promise<Blob>{
 const input=new URL(url);
 if(input.hostname==='cdn.bsky.app'){
  const segments=input.pathname.split('/'),did=segments.at(-2)??'',cid=(segments.at(-1)??'').split('@')[0];
  if(/^did:plc:[a-z2-7]{24}$/.test(did)&&/^baf[a-z2-7]+$/.test(cid)){
   let host=pdsHosts.get(did);
   if(!host){host=fetch(`https://plc.directory/${did}`,{credentials:'omit',signal:AbortSignal.timeout(12000)}).then(async response=>{
    if(!response.ok)throw new Error('Creator unavailable');const document=await response.json();
    const endpoint=new URL(document.service?.find((service:{id:string})=>service.id==='#atproto_pds')?.serviceEndpoint);
    if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password||/^(?:localhost|127\.|10\.|192\.168\.|\[)/.test(endpoint.hostname))throw new Error('Unsupported PDS');
    return endpoint.origin;
   });pdsHosts.set(did,host);}
   // The CDN lacks pixel-reading CORS. The account's public AT Protocol blob
   // endpoint allows CORS and needs no token or LimeNote server relay.
   url=`${await host}/xrpc/com.atproto.sync.getBlob?${new URLSearchParams({did,cid})}`;
  }
 }
 const response=await fetch(url,{credentials:'omit',signal:AbortSignal.timeout(12000)});
 if(!response.ok||!(response.headers.get('content-type')??'').startsWith('image/'))throw new Error('Image unavailable');
 if(Number(response.headers.get('content-length'))>8*1024*1024){await response.body?.cancel();throw new Error('Image too large');}
 const blob=await response.blob();if(blob.size>8*1024*1024)throw new Error('Image too large');
 return blob;
}
const run=createRecommendationVisualQueue({
 capacity:8,
 load,
 prepare:async(data:{id:number;url:string})=>{
  if(cancelled.has(data.id))throw new Error('Cancelled');
  return imageBlob(data.url);
 },
 infer:async({processor,model},blob,data)=>{
   if(cancelled.has(data.id))throw new Error('Cancelled');
   // Bound decoded pixels before converting to a JS array (large comics can
   // otherwise allocate hundreds of MiB even though CLIP needs only 224 px).
   let image:RawImage;
   if(typeof createImageBitmap==='function'&&typeof OffscreenCanvas!=='undefined'){
    const bitmap=await createImageBitmap(blob,{resizeWidth:384,resizeQuality:'high'});
    try{const scale=Math.min(1,384/bitmap.height);const canvas=new OffscreenCanvas(Math.max(1,Math.round(bitmap.width*scale)),Math.max(1,Math.round(bitmap.height*scale)));canvas.getContext('2d')!.drawImage(bitmap,0,0,canvas.width,canvas.height);image=RawImage.fromCanvas(canvas);canvas.width=1;canvas.height=1;}finally{bitmap.close();}
   }else image=await RawImage.fromBlob(blob);
   const inputs=await processor(image);
   let outputs:Record<string,Tensor>|undefined;
   try{
   outputs=await model(inputs) as Record<string,Tensor>;
   const {image_embeds}=outputs;
   const raw=Array.from(image_embeds.data as Float32Array),length=Math.hypot(...raw);
   const vector=raw.map(value=>Number((value/length).toFixed(5)));
   return vector;
   }finally{for(const tensor of Object.values(outputs??{}) as Tensor[])tensor.dispose?.();for(const tensor of Object.values(inputs) as Tensor[])tensor.dispose?.();}
 }
});
self.onmessage=({data}:{data:{id:number;url:string;cancel?:number;warm?:boolean}})=>{
 if(data.cancel!==undefined){cancelled.add(data.cancel);return;}
 if(data.warm){void load().catch(()=>{});return;}
 void run(data).then(vector=>{if(!cancelled.delete(data.id))self.postMessage({id:data.id,vector});},error=>{
  if(!cancelled.delete(data.id))self.postMessage({id:data.id,error:error instanceof Error?error.message:'Image analysis unavailable'});
 });
};
