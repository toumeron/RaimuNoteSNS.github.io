import type { Community } from '@/api/communities';
import { communityKeys,getCommunityMembers,getCommunitySpotlight,getMyCommunities } from '@/api/communities';
import { Avatar,AvatarFallback,AvatarImage,ProfileMediaPreview } from '@/components/avatar';
import { DropdownMenuItem } from '@/components/button';
import { openMediaViewer } from '@/lib/mediaThumbnail';
import type { PostWithAuthor } from '@/types/index';
import { useQuery } from '@tanstack/react-query';
import { Image as ImageIcon } from 'lucide-react';
import type { SVGProps } from 'react';
import { useEffect,useRef,useState } from 'react';
import { Link } from 'react-router-dom';

/** Filled, overlapping silhouettes used consistently for Communities. */
export function CommunityIcon({size=24,...props}:SVGProps<SVGSVGElement>&{size?:number|string}){
 return <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" stroke="none" aria-hidden="true" {...props}>
  <circle cx="8" cy="6.7" r="3.35"/>
  <circle cx="16.5" cy="6.7" r="3.35"/>
  <path d="M1 21c.5-6.2 2.9-10 7-10 1.5 0 2.7.5 3.8 1.3C9.4 14.4 8 17.4 7.7 21H1Zm8.8 0c.5-6.2 2.9-10 6.7-10s6.2 3.8 6.7 10H9.8Z"/>
 </svg>;
}

 function communityAudienceSources(src:string) {
  try {
    const url=new URL(src);
    if(url.protocol!=='https:'||url.hostname!=='res.cloudinary.com'||!/\/image\/upload\//.test(url.pathname)||url.pathname.includes('/s--'))return {src};
    const [prefix,path]=url.pathname.split('/image/upload/');
    const version=path.split('/').findIndex(segment=>/^v\d+$/.test(segment));
    const original=version>=0?path.split('/').slice(version).join('/'):path;
    // Derive each size from the original, never from an already downsized thumbnail.
    const image=(size:number)=>`${url.origin}${prefix}/image/upload/c_fill,g_center,w_${size},h_${size}/q_95/f_auto/${original}${url.search}`;
    return {src:image(108),srcSet:[36,72,108,144].map((size,index)=>`${image(size)} ${index+1}x`).join(', ')};
  }catch{return {src};}
}

export function CommunityAudienceImage({src}:{src:string}) {
  const [failed,setFailed]=useState<string|null>(null);
  const sources=failed===src?{src}:communityAudienceSources(src);
  return <img {...sources} width={36} height={36} alt="" className="h-full w-full object-cover" decoding="async" onError={()=>setFailed(src)}/>;
}

export function CommunityAudienceItems({communities,onSelect,quotedCommunityId}:{communities:Community[];onSelect:(id:string)=>void;quotedCommunityId?:string}){
 return communities.map(c=><DropdownMenuItem key={c.id} disabled={!!quotedCommunityId&&quotedCommunityId!==c.id} className="gap-2 focus:bg-muted/40 focus:text-foreground" onSelect={()=>onSelect(c.id)}><CommunityIcon className="mr-2 h-4 w-4 shrink-0"/>{c.name}</DropdownMenuItem>);
}
const href=(id:string)=>`/communities/${id}`;
export function CommunitySpotlight({userId}:{userId:string}){
 const query=useQuery({queryKey:['community-spotlight',userId],queryFn:()=>getCommunitySpotlight(userId),enabled:/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId),staleTime:60000});
 const community=query.data;
 const members=useQuery({queryKey:['communities','preview',community?.id],queryFn:({signal})=>getCommunityMembers(community!.id,0,'all','',signal),enabled:!!community,staleTime:60000});
 return community?<section className="community-spotlight-section"><h3>コミュニティ</h3><Link className="community-spotlight" to={href(community.id)}>{community.cover_url?<img className="community-spotlight-cover" src={community.cover_url} alt="" loading="lazy"/>:<div className="community-spotlight-cover community-cover-empty"><CommunityIcon/></div>}<div className="community-spotlight-content"><strong>{community.name}</strong>{community.description&&<p>{community.description}</p>}<div className="community-spotlight-members"><span className="community-avatar-stack">{members.data?.slice(0,5).map(member=><Avatar key={member.user.id} userId={member.user.id}><AvatarImage src={member.user.avatarUrl}/><AvatarFallback>{member.user.displayName[0]}</AvatarFallback></Avatar>)}</span><span><b>{community.member_count.toLocaleString()}</b> 人のメンバー</span></div></div></Link></section>:null;
}

/** Use the profile's square previews and viewer, retaining the community post. */
export function CommunityMediaGrid({posts}:{posts:PostWithAuthor[]}){
 const seen=new Set<string>();
 const unique=posts.filter(post=>!seen.has(post.id)&&!!seen.add(post.id));
 return <div data-lime-profile-media-grid className="grid grid-cols-3 gap-1 px-0 sm:px-4 md:gap-2">{unique.flatMap(post=>{
  const video=post.video||post.externalVideo;
  if(video)return <button key={`${post.id}-video`} type="button" aria-label="動画を開く" className="relative aspect-square cursor-pointer overflow-hidden rounded-md bg-muted animate-float-up md:rounded-xl" onClick={()=>openMediaViewer({url:`video:${post.id}`,post,postId:post.id,video:{postId:post.id,video,externalVideo:post.externalVideo}})}><ProfileMediaPreview postId={post.id} duration={video.duration} thumbnail={post.externalVideo?.thumbnail} external={!!post.externalVideo}/></button>;
  const images=[...new Set(post.imageUrls??[])];
  return images.map((url,index)=><button key={`${post.id}-${url}`} type="button" aria-label={`画像${index+1}を開く`} className="relative aspect-square cursor-pointer overflow-hidden rounded-md bg-muted animate-float-up md:rounded-xl" onClick={()=>openMediaViewer({url,post})}><ProfileMediaPreview src={url}/>{images.length>1&&<span aria-hidden="true" className="absolute right-1.5 top-1.5 rounded-md bg-black/40 p-1 backdrop-blur-sm"><ImageIcon className="h-3.5 w-3.5 text-white"/></span>}</button>);
 })}</div>;
}

 function useMyCommunities(owner?:string){
 return useQuery({queryKey:communityKeys.mine(owner??''),queryFn:getMyCommunities,enabled:!!owner,staleTime:30000});
}
export function useJoinedCommunities(owner?:string){
 const query=useMyCommunities(owner);
 const communities=(query.data?.communities??[]).filter(c=>query.data?.memberships.some(m=>m.community_id===c.id&&m.status==='active'));
 return {...query,communities,pinned:communities.filter(c=>query.data?.memberships.some(m=>m.community_id===c.id&&m.pinned&&m.status==='active'))};
}

export function usePostCommunityDestination(owner?:string,defaultId?:string,quotedCommunityId?:string){
 const joined=useJoinedCommunities(owner);
 const [selectedId,setCommunityId]=useState<string|undefined>(defaultId);
 const previousDefault=useRef(defaultId);
 useEffect(()=>{if(previousDefault.current!==defaultId){previousDefault.current=defaultId;setCommunityId(defaultId);}},[defaultId]);
 const communityId=quotedCommunityId??selectedId;
 return {communityId,setCommunityId,communities:joined.communities,communityName:joined.communities.find(c=>c.id===communityId)?.name??'コミュニティ',resetCommunity:()=>setCommunityId(defaultId)};
}
