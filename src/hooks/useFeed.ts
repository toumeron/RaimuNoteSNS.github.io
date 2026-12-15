import { completeSavedPosts,createComment,getCommentsByPost,profileHighlightsKey,type CommentInput } from "@/api/external-posts";
import { createPost,getFeed,getFollowingFeed,getHighlightedPosts,getListNativePosts,getPostById,toggleRepost } from "@/api/posts";
import { createRecommendationFeedback,dismissRecommendation } from "@/api/recommendations";
import { getLatestSearchNews,getNewsStory } from "@/api/search-news";
import { createTopicCursor,getTopicPage,getTopicPreferences,getTrendRanking,topicsKey,updateTopicPreferences } from "@/api/topics";
import { getBookmarkPage,getFollowStats,getList,getListCatalog,getLists,getNotifications,getSearchFollowingUsers,getUserByUsername,listsKey,spaceRpc,toggleFollow,updateProfile,type NotificationRow } from "@/api/users";
import { useAuth } from "@/hooks/useAuth";
import { observePostElements } from "@/hooks/useViewportWidth";
import { fetchBlueskyAuthorFeed,getConfiguredExternalHandles } from "@/lib/bluesky";
import { completeExternalPostAuthors,initialiseExternalAccounts,setExternalAccountOwner } from "@/lib/externalAccounts";
import { bookmarkAssetUrls,deleteOfflineBookmarks,downloadBookmarkAssets,fetchLinkPreview,isInstalledPwa,openOfflineBookmarks,readOfflineBookmarks,singlePreviewUrl,writeOfflineBookmarks,type LinkPreview,type OfflineSpaceCard } from "@/lib/mediaThumbnail";
import { recommendationIsDismissed,type TopicId } from "@/lib/recommendations";
import { getAccountReadClient,getCurrentUserId,mergeAccountPage,supabase,type MergedCursor } from "@/lib/supabase";
import { collectReadyTimelineSources,createTimelineCursor,loadChronologicalTimelinePage,loadTimelinePage,searchTermSuggestions,spaceLinkIn,splitStickers,stickerUrl,watchTimelineSources,type CustomSticker,type TimelinePage } from "@/lib/utils";
import { User,type CommentWithAuthor,type PostWithAuthor } from "@/types/index";
import { useInfiniteQuery,useMutation,useQuery,useQueryClient,type InfiniteData,type QueryKey } from "@tanstack/react-query";
import { useCallback,useEffect,useMemo,useRef,useState,useSyncExternalStore } from "react";
import { toast } from "sonner";

// useFeed
/**
 * クエリキー定義
 * 'feed' を親キーに持つことで、一括無効化を容易にします
 */
const feedKey = ['feed'] as const;

const postKey = (id: string) => ['post', id] as const;

/**
 * 個別投稿取得
 */
const usePost = (id: string,communityId?:string) =>
  useQuery({
    queryKey: communityId?[...postKey(id),'community',communityId]:postKey(id),
    queryFn: () => getPostById(id,undefined,communityId),
    enabled: !!id,
    retry:false,
  });

/**
 * 投稿作成
 */
const useCreatePost = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: createPost,
    onSuccess: (post) => {
      if(post.scheduledAt){void qc.invalidateQueries({queryKey:['scheduled-posts']});toast.success('予約投稿を保存しました');return;}
      if(post.communityId)void qc.invalidateQueries({queryKey:['community-posts']});
      if (post.parentId) qc.invalidateQueries({ queryKey: postKey(post.parentId) });
      if (post.parentPost?.id) qc.invalidateQueries({ queryKey: ['repost-state', post.parentPost.id] });
      // 'feed' から始まる全てのキャッシュ（最新・フォロー中両方）を無効化
      qc.invalidateQueries({ queryKey: feedKey });
      qc.invalidateQueries({ queryKey: ['map-posts'] });
      qc.invalidateQueries({ queryKey: ['posts', 'user'] });
      toast.success('投稿しました');
    },
    onError: (error, input) => toast.error(input.mapLocation && ['42703', 'PGRST204'].includes(String((error as {code?:string}).code))
      ? '位置付きポストの保存設定が未適用です。' : input.video ? (['42703','PGRST204'].includes(String((error as {code?:string}).code)) ? '動画投稿の保存設定が未適用です。' : (error as Error).message || '動画を投稿できませんでした') : '投稿に失敗しました。もう一度お試しください。'),
  });
};

/**
 * キャッシュ内の投稿データを一括更新するためのヘルパー関数
 * いいねやリポストの状態を即座にUIへ反映（Optimistic Update）させるために使用します
 */
const updatePostInCache = (
  qc: ReturnType<typeof useQueryClient>,
  postId: string,
  flip: (p: PostWithAuthor) => PostWithAuthor,
) => {
  // Feeds can contain arrays, paged timelines, or query metadata. Walk only
  // actual post containers; never assume every cached page has a posts array.
  const update = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      const next = value.map(update);
      return next.some((item, index) => item !== value[index]) ? next : value;
    }
    if (!value || typeof value !== 'object') return value;
    const row = value as Record<string, unknown>;
    let next = row.id === postId ? flip(value as PostWithAuthor) as unknown as Record<string, unknown> : row;
    for (const key of ['pages', 'posts', 'parentPost'] as const) {
      if (!(key in row)) continue;
      const child = update(row[key]);
      if (child !== row[key]) {
        if (next === row) next = { ...row };
        next[key] = child;
      }
    }
    return next;
  };
  qc.setQueriesData({ queryKey: feedKey }, update);
  qc.setQueriesData({ queryKey: ['post'] }, update);
  qc.setQueriesData({ queryKey: ['posts', 'user'] }, update);
};

/**
 * リポストトグル
 */
const useToggleRepost = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (postId: string) => toggleRepost(postId),
    onMutate: async (postId) => {
      await qc.cancelQueries({ queryKey: feedKey });
      await qc.cancelQueries({ queryKey: postKey(postId) });

      await qc.cancelQueries({ queryKey: ['posts', 'user'] });

      const flip = (p: PostWithAuthor): PostWithAuthor => ({
        ...p,
        repostedByMe: !p.repostedByMe,
        repostsCount: Math.max(0, (p.repostsCount ?? 0) + (p.repostedByMe ? -1 : 1)),
      });

      updatePostInCache(qc, postId, flip);
    },
    onSuccess: (result, postId) => {
      qc.invalidateQueries({ queryKey: ['repost-state', postId] });
      updatePostInCache(qc, postId, post => ({ ...post, repostedByMe: result.reposted, repostsCount: result.repostsCount ?? post.repostsCount }));
      qc.invalidateQueries({ queryKey: ['posts', 'user'] });
      qc.invalidateQueries({ queryKey: feedKey });
      qc.invalidateQueries({ queryKey: postKey(postId) });
    },
    onError: (_err, postId) => {
      updatePostInCache(qc, postId, post => ({ ...post, repostedByMe: !post.repostedByMe,
        repostsCount: Math.max(0, (post.repostsCount ?? 0) + (post.repostedByMe ? -1 : 1)) }));
      qc.invalidateQueries({ queryKey: ['posts', 'user'] });
      qc.invalidateQueries({ queryKey: feedKey });
      qc.invalidateQueries({ queryKey: postKey(postId) });
      toast.error('リポストの更新に失敗しました');
    },
  });
};

// useTimelineFeed
function useTimelineFeed(tab: 'all' | 'following', enabled = true) {
  const {user,loading}=useAuth();
  const [handles, setHandles] = useState(getConfiguredExternalHandles);
  useEffect(() => {
    if(tab!=='following')return;
    const update = () => setHandles(getConfiguredExternalHandles());
    setExternalAccountOwner(user?.id??null);
    update();
    if(user)void initialiseExternalAccounts().then(update).catch(()=>{});
    const storage = (event: StorageEvent) => {
      if (event.key?.startsWith('lime_misskey_') || event.key === 'lime_bluesky_author_handles' || event.key === null) update();
    };
    window.addEventListener('lime-bluesky-handles-changed', update);
    window.addEventListener('lime-misskey-changed', update);
    window.addEventListener('storage', storage);
    return () => {
      window.removeEventListener('lime-bluesky-handles-changed', update);
      window.removeEventListener('lime-misskey-changed', update);
      window.removeEventListener('storage', storage);
    };
  }, [user?.id,tab]);

  const sourceHandles=tab==='following'?[...new Set(handles)].sort():[];
  const queryKey=['feed',tab,tab==='all'?'timeline-native-v3':'timeline-complete-v4',user?.id,sourceHandles];
  const query=useInfiniteQuery({
    enabled:enabled&&!loading&&!!user,
    queryKey,
    initialPageParam: createTimelineCursor(sourceHandles),
    queryFn: ({ pageParam, signal }) => {
      const sources = {
      lime: (page:number,limit:number,before?:Parameters<typeof getFeed>[2])=>(tab === 'all' ? getFeed : getFollowingFeed)(page,limit,before,signal),
      bluesky: (actor:string,cursor:string|null,limit:number)=>fetchBlueskyAuthorFeed({actor,cursor,limit,signal,priority:'interactive'}),
      };
      return tab==='following' ? loadChronologicalTimelinePage(pageParam,sources) : loadTimelinePage(pageParam,sources);
    },
    getNextPageParam: lastPage => lastPage.next,
    staleTime: 1000 * 60,
    retry:false,
  });
  useTimelineSourceUpdates(queryKey,query.data,query.isFetching,enabled&&tab==='all');
  return query;
}

// useComments
const commentsKey = (postId: string) => ['comments', postId] as const;

const normalizeCommentAuthor = (comment: any, profileMap: Record<string, any>) => {
  const author = comment.author ?? {};
  const authorId =
    author.id ??
    comment.userId ??
    comment.user_id ??
    comment.userId ??
    '';

  const profile = profileMap[authorId] ?? null;

  return {
    ...comment,
    userId: comment.userId ?? comment.user_id ?? authorId,
    user_id: comment.user_id ?? comment.userId ?? authorId,
    postId: comment.postId ?? comment.post_id ?? '',
    post_id: comment.post_id ?? comment.postId ?? '',
    createdAt: comment.createdAt ?? comment.created_at ?? '',
    created_at: comment.created_at ?? comment.createdAt ?? '',
    likesCount: Number(comment.likesCount ?? comment.likes_count ?? 0),
    likes_count: Number(comment.likes_count ?? comment.likesCount ?? 0),
    likedByMe: !!(comment.likedByMe ?? comment.liked_by_me),
    liked_by_me: !!(comment.liked_by_me ?? comment.likedByMe),
    author: {
      ...author,
      id: authorId,
      username:
        author.username ??
        profile?.username ??
        '',
      displayName:
        author.displayName ??
        author.display_name ??
        profile?.display_name ??
        profile?.username ??
        'ユーザー',
      display_name:
        author.display_name ??
        author.displayName ??
        profile?.display_name ??
        profile?.username ??
        'ユーザー',
      avatarUrl:
        author.avatarUrl ??
        author.avatar_url ??
        profile?.avatar_url ??
        '',
      avatar_url:
        author.avatar_url ??
        author.avatarUrl ??
        profile?.avatar_url ??
        '',
      isOfficial: !!(
        author.isOfficial ??
        author.is_official ??
        profile?.is_official ??
        false
      ),
      is_official: !!(
        author.is_official ??
        author.isOfficial ??
        profile?.is_official ??
        false
      ),
      bio:
        author.bio ??
        profile?.bio ??
        '',
      createdAt:
        author.createdAt ??
        author.created_at ??
        profile?.created_at ??
        '',
      created_at:
        author.created_at ??
        author.createdAt ??
        profile?.created_at ??
        ''
    }
  };
};

const useComments = (postId: string) => {
  const qc = useQueryClient();

  useEffect(() => {
    if (!postId) return;

    const channel = supabase
      .channel(`comments-profiles-${postId}-${Math.random().toString(36).slice(2)}`)
      .on('postgres_changes', {
        event: 'INSERT', schema: 'public', table: 'comments', filter: `post_id=eq.${postId}`,
      }, () => {
        qc.invalidateQueries({ queryKey: commentsKey(postId) });
        qc.invalidateQueries({ queryKey: postKey(postId) });
      })
      .on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'comments', filter: `post_id=eq.${postId}`,
      }, () => {
        qc.invalidateQueries({ queryKey: commentsKey(postId) });
      })
      // DELETE payloads only carry the primary key and cannot be filtered by
      // post_id. Refresh the open thread so removed replies/counts stay live.
      .on('postgres_changes', {
        event: 'DELETE', schema: 'public', table: 'comments',
      }, () => {
        qc.invalidateQueries({ queryKey: commentsKey(postId) });
        qc.invalidateQueries({ queryKey: postKey(postId) });
      })
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'profiles'
        },
        () => {
          qc.invalidateQueries({ queryKey: commentsKey(postId) });
        }
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          qc.invalidateQueries({ queryKey: commentsKey(postId) });
          qc.invalidateQueries({ queryKey: postKey(postId) });
        }
      });

    return () => {
      supabase.removeChannel(channel);
    };
  }, [postId, qc]);

  return useQuery({
    queryKey: commentsKey(postId),
    queryFn: async () => {
      const [comments, currentUserId] = await Promise.all([
        getCommentsByPost(postId),
        getCurrentUserId()
      ]);

      if (!comments || comments.length === 0) return [];
      const replyCounts = new Map<string, number>();
      comments.forEach(comment => {
        if (comment.parentCommentId) replyCounts.set(comment.parentCommentId, (replyCounts.get(comment.parentCommentId) ?? 0) + 1);
      });
      comments.forEach(comment => { comment.commentsCount = replyCounts.get(comment.id) ?? 0; });

      const authorIds = Array.from(
        new Set(
          comments
            .map((comment: any) => {
              return (
                comment.author?.id ??
                comment.userId ??
                comment.user_id ??
                ''
              );
            })
            .filter(Boolean)
        )
      );

      let profileMap: Record<string, any> = {};

      if (authorIds.length > 0) {
        const { data: profiles, error: profilesError } = await supabase
          .from('profiles')
          .select(`
            id,
            username,
            display_name,
            bio,
            avatar_url,
            created_at,
            is_official
          `)
          .in('id', authorIds);

        if (profilesError) throw profilesError;

        profileMap = (profiles ?? []).reduce((acc: Record<string, any>, profile: any) => {
          acc[profile.id] = profile;
          return acc;
        }, {});
      }

      try {
        const { data: allLikes, error: likeError } = await supabase
          .from('comment_likes')
          .select('comment_id, user_id')
          .in('comment_id', comments.map((c: any) => c.id));

        if (likeError) throw likeError;

        const likeCountsMap: Record<string, number> = {};
        const likedByMeSet = new Set<string>();

        allLikes?.forEach((like: any) => {
          likeCountsMap[like.comment_id] = (likeCountsMap[like.comment_id] || 0) + 1;

          if (currentUserId && like.user_id === currentUserId) {
            likedByMeSet.add(like.comment_id);
          }
        });

        return comments.map((comment: any) => {
          const normalized = normalizeCommentAuthor(comment, profileMap);

          return {
            ...normalized,
            likesCount: likeCountsMap[comment.id] || 0,
            likes_count: likeCountsMap[comment.id] || 0,
            likedByMe: likedByMeSet.has(comment.id),
            liked_by_me: likedByMeSet.has(comment.id)
          };
        });
      } catch (err) {
        console.error('Data sync failed, falling back to API data:', err);

        return comments.map((comment: any) => {
          return normalizeCommentAuthor(comment, profileMap);
        });
      }
    },
    enabled: !!postId,
    staleTime: 0,
  });
};

const useCreateComment = (postId: string) => {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: (input: string | CommentInput) => createComment(postId, input),
    onMutate: async (content) => {
      await qc.cancelQueries({ queryKey: commentsKey(postId) });

      const prev = qc.getQueryData<CommentWithAuthor[]>(commentsKey(postId));

      const prevPost = qc.getQueryData<PostWithAuthor>(postKey(postId));

      if (prevPost) {
        qc.setQueryData(postKey(postId), {
          ...prevPost,
          commentsCount: (prevPost.commentsCount || 0) + 1
        });
      }

      return { prev, prevPost };
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['posts', 'user'] });
      qc.invalidateQueries({ queryKey: commentsKey(postId) });
      qc.invalidateQueries({ queryKey: feedKey });
      qc.invalidateQueries({ queryKey: postKey(postId) });
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(commentsKey(postId), ctx.prev);
      if (ctx?.prevPost) qc.setQueryData(postKey(postId), ctx.prevPost);
      toast.error('コメントの送信に失敗しました');
    },
  });
};

// useProfile
const profileKey = (username: string) => ['profile', username] as const;
const followStatsKey = (userId: string) => ['follow-stats', userId] as const;
const userLikesKey = (userId: string) => ['posts', 'likes', userId] as const;
const userMediaKey = (userId: string) => ['posts', 'media', userId] as const;
const userReactionsKey = (userId: string) => ['posts', 'reactions', userId] as const;

const UseProfileLIMIT = 10;
const LIKES_FETCH_LIMIT = 30;
const REACTIONS_FETCH_LIMIT = 30;
// All author fields consumed by toSafeAuthor; omit unrelated profile settings.
const POST_AUTHOR_COLUMNS = 'id, username, display_name, bio, avatar_url, cover_url, created_at, is_official, is_private, emoji_effect, bot_enabled, bot_prompt, bot_interval_hours, prefecture, city';

type UseProfileViewerPostAccess = {
  currentUserId: string | null;
  authorIdsFollowingViewer: Set<string>;
};

const toSafeAuthor = (author: any, fallbackUserId: string = '') => {
  const safeUsername = author?.username ?? '';
  const safeDisplayName = author?.display_name ?? author?.displayName ?? safeUsername;

  return {
    id: author?.id ?? fallbackUserId ?? '',
    username: safeUsername,
    display_name: safeDisplayName,
    displayName: safeDisplayName,
    bio: author?.bio ?? '',
    avatar_url: author?.avatar_url ?? author?.avatarUrl ?? null,
    avatarUrl: author?.avatarUrl ?? author?.avatar_url ?? null,
    cover_url: author?.cover_url ?? author?.coverUrl ?? null,
    coverUrl: author?.coverUrl ?? author?.cover_url ?? null,
    created_at: author?.created_at ?? author?.createdAt ?? new Date().toISOString(),
    createdAt: author?.createdAt ?? author?.created_at ?? new Date().toISOString(),
    is_official: !!(author?.is_official ?? author?.isOfficial),
    isOfficial: !!(author?.isOfficial ?? author?.is_official),
    isPrivate: !!(author?.isPrivate ?? author?.is_private),
    providerVerification: author?.providerVerification,
    emoji_effect: author?.emoji_effect ?? author?.emojiEffect ?? '',
    emojiEffect: author?.emojiEffect ?? author?.emoji_effect ?? '',
    bot_enabled: !!(author?.bot_enabled ?? author?.botEnabled),
    botEnabled: !!(author?.botEnabled ?? author?.bot_enabled),
    bot_prompt: author?.bot_prompt ?? author?.botPrompt ?? '',
    botPrompt: author?.botPrompt ?? author?.bot_prompt ?? '',
    bot_interval_hours: author?.bot_interval_hours ?? author?.botIntervalHours ?? 5,
    botIntervalHours: author?.botIntervalHours ?? author?.bot_interval_hours ?? 5,
    prefecture: author?.prefecture ?? '',
    city: author?.city ?? '',
  };
};

const toSafePost = (post: any, reaction?: any) => {
  if (!post) return null;

  const safeAuthor = toSafeAuthor(
    post.author ?? post.profiles ?? post.user,
    post.user_id ?? post.userId ?? '',
  );

  const imageUrls = Array.isArray(post.imageUrls)
    ? post.imageUrls
    : Array.isArray(post.image_urls)
      ? post.image_urls
      : [];

  const safeContent = post.content ?? '';

  return {
    ...post,

    id: post.id ?? '',
    user_id: post.user_id ?? post.userId ?? safeAuthor.id,
    userId: post.userId ?? post.user_id ?? safeAuthor.id,

    content: safeContent,

    image_urls: imageUrls,
    imageUrls,

    created_at: post.created_at ?? post.createdAt ?? new Date().toISOString(),
    createdAt: post.createdAt ?? post.created_at ?? new Date().toISOString(),

    likes_count: Number(post.likes_count ?? post.likesCount ?? 0),
    likesCount: Number(post.likesCount ?? post.likes_count ?? 0),

    comments_count: Number(post.comments_count ?? post.commentsCount ?? 0),
    commentsCount: Number(post.commentsCount ?? post.comments_count ?? 0),

    reposts_count: Number(post.reposts_count ?? post.repostsCount ?? 0),
    repostsCount: Number(post.repostsCount ?? post.reposts_count ?? 0),

    liked_by_me: !!(post.liked_by_me ?? post.likedByMe),
    likedByMe: !!(post.likedByMe ?? post.liked_by_me),

    reposted_by_me: !!(post.reposted_by_me ?? post.repostedByMe),
    repostedByMe: !!(post.repostedByMe ?? post.reposted_by_me),

    client_name: post.client_name ?? post.clientName ?? '',
    clientName: post.clientName ?? post.client_name ?? '',

    parent_id: post.parent_id ?? post.parentId ?? null,
    parentId: post.parentId ?? post.parent_id ?? null,

    is_quote: !!(post.is_quote ?? post.isQuote),
    isQuote: !!(post.isQuote ?? post.is_quote),

    visibility: post.visibility ?? 'public',

    is_bot: !!(post.is_bot ?? post.isBot),
    isBot: !!(post.isBot ?? post.is_bot),

    source_twitter: !!(post.source_twitter ?? post.sourceTwitter),
    sourceTwitter: !!(post.sourceTwitter ?? post.source_twitter),

    origin_url: post.origin_url ?? post.originUrl ?? '',
    originUrl: post.originUrl ?? post.origin_url ?? '',

    prefecture: post.prefecture ?? '',
    city: post.city ?? '',

    author: safeAuthor,
    profiles: safeAuthor,
    user: safeAuthor,

    reactionId: reaction?.id ?? post.reactionId ?? null,
    reactionEmoji: reaction?.emoji ?? post.reactionEmoji ?? '',
    reactionCreatedAt: reaction?.created_at ?? post.reactionCreatedAt ?? null,

    reactionEmojis: Array.isArray(post.reactionEmojis)
      ? post.reactionEmojis
      : reaction?.emoji
        ? [reaction.emoji]
        : [],
  };
};

const useProfileGetPostAuthorId = (post: any) => {
  return post?.user_id ?? post?.userId ?? post?.author?.id ?? post?.profiles?.id ?? '';
};

const useProfileGetViewerPostAccess = async (profileOwnerId?: string): Promise<UseProfileViewerPostAccess> => {
  const currentUserId = await getCurrentUserId();

  if (!currentUserId) {
    return {
      currentUserId: null,
      authorIdsFollowingViewer: new Set<string>(),
    };
  }

  if (profileOwnerId === currentUserId) {
    return { currentUserId, authorIdsFollowingViewer: new Set<string>() };
  }
  let query = supabase.from('follows').select('follower_id').eq('followee_id', currentUserId);
  if (profileOwnerId) query = query.eq('follower_id', profileOwnerId);
  const { data, error } = await query;

  if (error) throw error;

  return {
    currentUserId,
    authorIdsFollowingViewer: new Set(
      (data || [])
        .map((follow: any) => follow.follower_id)
        .filter(Boolean),
    ),
  };
};

const useProfileCanViewPost = (
  post: any,
  currentUserId: string | null,
  authorIdsFollowingViewer: Set<string>,
) => {
  const visibility = post?.visibility ?? 'public';
  const postAuthorId = useProfileGetPostAuthorId(post);

  if (visibility === 'public') return true;

  if (!currentUserId) return false;

  if (currentUserId === postAuthorId) return true;

  if (visibility === 'following') {
    return authorIdsFollowingViewer.has(postAuthorId);
  }

  return false;
};

const canViewProfileOwnerFollowingPosts = (
  profileOwnerId: string,
  currentUserId: string | null,
  authorIdsFollowingViewer: Set<string>,
) => {
  if (!currentUserId) return false;

  if (currentUserId === profileOwnerId) return true;

  return authorIdsFollowingViewer.has(profileOwnerId);
};

/**
 * プロフィール基本情報
 */
const useProfile = (username: string | undefined) =>
  useQuery({
    queryKey: profileKey(username ?? ''),
    queryFn: () => getUserByUsername(username!),
    enabled: !!username,
  });

/**
 * プロフィール画面用：いいねした投稿一覧
 *
 * いいね欄でも、いいねした投稿そのものの閲覧権限を必ず見る。
 * 投稿者が閲覧者をフォローしていない following 投稿は表示しない。
 */
const useUserLikesInfinite = (userId: string | undefined) => {
  const qc=useQueryClient();
  const query=useInfiniteQuery({
    queryKey: userLikesKey(userId ?? ''),
    queryFn: async ({ pageParam = 0 }) => {
      if (!userId) return [];

      const from = (pageParam as number) * LIKES_FETCH_LIMIT;
      const to = from + LIKES_FETCH_LIMIT - 1;

      const { currentUserId, authorIdsFollowingViewer } = await useProfileGetViewerPostAccess();

      const { data, error } = await supabase
        .from('likes')
        .select(`
          *,
          posts (
            *,
            author:user_id (
              id,
              username,
              display_name,
              bio,
              avatar_url,
              cover_url,
              created_at,
              is_official,
              is_private,
              emoji_effect,
              bot_enabled,
              bot_prompt,
              bot_interval_hours,
              prefecture,
              city
            )
          )
        `)
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .range(from, to);

      if (error) throw error;

      const visibleLikes = (data || [])
        .map((like: any) => {
          const post = toSafePost(like.post_snapshot??like.posts);

          if (!post) return null;

          if (!useProfileCanViewPost(post, currentUserId, authorIdsFollowingViewer)) {
            return null;
          }

          return {
            ...like,
            posts: post,
          };
        })
        .filter(Boolean);

      const completed=await completeSavedPosts(visibleLikes.map((like:any)=>like.posts));
      completed.forEach((post,index)=>{(visibleLikes[index] as any).posts=post;});

      (visibleLikes as any).__hasMore = (data?.length ?? 0) === LIKES_FETCH_LIMIT;

      return visibleLikes;
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      return (lastPage as any)?.__hasMore ? allPages.length : undefined;
    },
    enabled: !!userId,
  });
  useEffect(()=>{
    if(!query.data||!userId)return;
    const missing=query.data.pages.flat().filter((like:any)=>/^(bsky:|misskey:)/.test(like.posts?.id??'')&&(!like.posts.author?.avatarUrl||!like.posts.author?.displayName));
    if(!missing.length)return;
    let cancelled=false;const controller=new AbortController();
    void completeExternalPostAuthors(missing.map((like:any)=>like.posts),controller.signal).then(posts=>{
      if(cancelled)return;
      const changed=new Map(posts.filter((post,index)=>post!==missing[index].posts).map(post=>[post.id,post]));
      if(!changed.size)return;
      qc.setQueryData(userLikesKey(userId),(previous:any)=>previous?{...previous,pages:previous.pages.map((page:any)=>{
        const next=page.map((like:any)=>changed.has(like.posts?.id)?{...like,posts:changed.get(like.posts.id)}:like);
        next.__hasMore=page.__hasMore;return next;
      })}:previous);
    });
    return()=>{cancelled=true;controller.abort();};
  },[query.data,userId,qc]);
  return query;
};

/**
 * プロフィール画面用：メディア投稿一覧
 *
 * 限定公開 following の正しい条件:
 * 投稿者が閲覧者をフォローしている場合のみ表示する。
 */
const useUserMediaInfinite = (userId: string | undefined) =>
  useInfiniteQuery({
    queryKey: userMediaKey(userId ?? ''),
    queryFn: async ({ pageParam = 0 }) => {
      if (!userId) return [];

      const from = (pageParam as number) * UseProfileLIMIT;
      const to = from + UseProfileLIMIT - 1;

      const { currentUserId, authorIdsFollowingViewer } = await useProfileGetViewerPostAccess(userId);

      const canSeeFollowingPosts = canViewProfileOwnerFollowingPosts(
        userId,
        currentUserId,
        authorIdsFollowingViewer,
      );

      let query = supabase
        .from('posts')
        .select(`
          *,
          author:user_id(${POST_AUTHOR_COLUMNS})
        `)
        .eq('user_id', userId).is('community_id',null);

      const imagePatterns = [
        '%.jpg%',
        '%.jpeg%',
        '%.png%',
        '%.webp%',
        '%.gif%',
        '%.svg%',
        '%pbs.twimg.com/media%',
        '%res.cloudinary.com%',
      ];

      const contentFilter = imagePatterns.map((pattern) => `content.ilike.${pattern}`).join(',');
      const orFilter = `video.not.is.null,image_urls.neq.{},${contentFilter}`;

      query = query.or(orFilter);

      if (currentUserId === userId) {
        // 自分のプロフィールでは全て表示
      } else if (canSeeFollowingPosts) {
        query = query.in('visibility', ['public', 'following']);
      } else {
        query = query.eq('visibility', 'public');
      }

      const { data, error } = await query
        .order('created_at', { ascending: false })
        .range(from, to);

      if (error) throw error;

      return (data || [])
        .map((post: any) => toSafePost(post))
        .filter(Boolean);
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      return (lastPage?.length ?? 0) < UseProfileLIMIT ? undefined : allPages.length;
    },
    enabled: !!userId,
  });

/**
 * プロフィール画面用：リアクションした投稿一覧
 *
 * リアクション欄でも、リアクション対象投稿の投稿者ごとに閲覧権限を判定する。
 * 投稿者が閲覧者をフォローしていない following 投稿は表示しない。
 */
const useUserReactionsInfinite = (userId: string | undefined) =>
  useInfiniteQuery({
    queryKey: userReactionsKey(userId ?? ''),
    queryFn: async ({ pageParam = 0 }) => {
      if (!userId) return [];

      const from = (pageParam as number) * REACTIONS_FETCH_LIMIT;
      const to = from + REACTIONS_FETCH_LIMIT - 1;

      const { currentUserId, authorIdsFollowingViewer } = await useProfileGetViewerPostAccess();

      const { data, error } = await supabase
        .from('post_reactions')
        .select(`
          id,
          emoji,
          created_at,
          posts!inner (
            *,
            author:user_id (
              id,
              username,
              display_name,
              bio,
              avatar_url,
              cover_url,
              created_at,
              is_official,
              is_private,
              emoji_effect,
              bot_enabled,
              bot_prompt,
              bot_interval_hours,
              prefecture,
              city
            )
          )
        `)
        .eq('user_id', userId).is('posts.community_id',null)
        .order('created_at', { ascending: false })
        .range(from, to);

      if (error) throw error;

      const visibleReactions = (data || [])
        .map((reaction: any) => {
          const post = toSafePost(reaction.posts, reaction);

          if (!post) return null;

          if (!useProfileCanViewPost(post, currentUserId, authorIdsFollowingViewer)) {
            return null;
          }

          return {
            ...reaction,
            posts: post,
          };
        })
        .filter(Boolean);

      (visibleReactions as any).__hasMore = (data?.length ?? 0) === REACTIONS_FETCH_LIMIT;

      return visibleReactions;
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      return (lastPage as any)?.__hasMore ? allPages.length : undefined;
    },
    enabled: !!userId,
  });

/**
 * フォロー・フォロワー統計
 */
const useFollowStats = (userId: string | undefined) =>
  useQuery({
    queryKey: followStatsKey(userId ?? ''),
    queryFn: () => getFollowStats(userId!),
    enabled: !!userId,
  });

/**
 * フォロー・アンフォローの切り替え
 */
const useToggleFollow = (targetUserId: string) => {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: () => toggleFollow(targetUserId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['posts'] });
      qc.invalidateQueries({ queryKey: ['profile'] });
      qc.invalidateQueries({ queryKey: followStatsKey(targetUserId) });
      qc.invalidateQueries({ queryKey: ['follow-stats', 'known-followers'] });
      qc.invalidateQueries({ queryKey: ['follow-list'] });
      qc.invalidateQueries({ queryKey: ['feed','following'] });
    },
    onError: () => {
      toast.error('フォロー操作に失敗しました');
    },
  });
};

/**
 * プロフィール更新
 * bot_enabled, bot_prompt 等の新規プロパティを省略せずに受け入れ、
 * booleanのfalse値も確実に updateProfile へ渡します。
 */
const useUpdateProfile = (userId: string) => {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: (patch: Partial<User>) => updateProfile(userId, patch),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['profile'] });
      qc.invalidateQueries({ queryKey: ['posts', 'user', userId] });
      qc.invalidateQueries({ queryKey: ['posts', 'likes', userId] });
      qc.invalidateQueries({ queryKey: ['posts', 'media', userId] });
      qc.invalidateQueries({ queryKey: ['posts', 'reactions', userId] });
      qc.invalidateQueries({ queryKey: ['auth-user'] });
      toast.success('プロフィールを更新しました');
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'プロフィールの更新に失敗しました'),
  });
};

export { postKey,useComments,useCreateComment,useCreatePost,useFollowStats,usePost,useProfile,useTimelineFeed,useToggleFollow,useToggleRepost,useUpdateProfile,useUserLikesInfinite,useUserMediaInfinite,useUserReactionsInfinite };


// useSearchFollowing
export function useSearchFollowing(enabled=true){
 const {user}=useAuth();
 return useQuery({queryKey:['follow-list','search-priority',user?.id],queryFn:({signal})=>getSearchFollowingUsers(user!.id,signal),enabled:enabled&&!!user?.id,staleTime:60_000,refetchOnWindowFocus:false});
}


// useSearchTermSuggestions
export function useSearchTermSuggestions(query:string,enabled=true){
 const [terms,setTerms]=useState<string[]>([]);
 useEffect(()=>{
  setTerms([]);if(!enabled||!query.trim())return;
  const controller=new AbortController();
  const timer=setTimeout(()=>{void searchTermSuggestions(query,controller.signal).then(values=>{if(!controller.signal.aborted)setTerms(values);}).catch(()=>{});},250);
  return()=>{controller.abort();clearTimeout(timer);};
 },[query,enabled]);
 return terms;
}


// useTimelineSourceUpdates
/** Publish every delayed account as it finishes, even if the user has not scrolled again. */
 function useTimelineSourceUpdates(queryKey:QueryKey,data:InfiniteData<TimelinePage>|undefined,fetching:boolean,enabled=true){
 const client=useQueryClient(),key=JSON.stringify(queryKey);
 useEffect(()=>{
  const cursor=data?.pages.at(-1)?.next;if(!enabled||fetching||!cursor)return;
  return watchTimelineSources(cursor,()=>{
   if(client.getQueryState(queryKey)?.fetchStatus==='fetching')return;
   client.setQueryData<InfiniteData<TimelinePage>>(queryKey,current=>{
    const last=current?.pages.at(-1);if(!current||last?.next!==cursor)return current;
    const ready=collectReadyTimelineSources(cursor);if(!ready)return current;
    const seen=new Set(current.pages.flatMap(page=>page.posts.map(post=>post.id)));
    const posts=ready.posts.filter(post=>{if(seen.has(post.id))return false;seen.add(post.id);return true;});
    return {...current,pages:[...current.pages.slice(0,-1),{posts:[...last.posts,...posts],next:ready.next}]};
   });
  });
 },[client,key,data,fetching,enabled]);
}

// useTopics
function useTopics() {
 const {user}=useAuth(),client=useQueryClient();
 const query=useQuery({queryKey:topicsKey(user?.id),queryFn:()=>getTopicPreferences(user!.id),enabled:!!user,staleTime:0});
 const mutation=useMutation({mutationFn:({ids,status}:{ids:TopicId[];status:'follow'|'dismiss'|'clear'})=>updateTopicPreferences(ids,status),onSuccess:async()=>{
   await Promise.all([client.invalidateQueries({queryKey:topicsKey(user?.id)}),client.invalidateQueries({queryKey:['feed','recommended']}),client.invalidateQueries({queryKey:['recommendation-preferences',user?.id??null]})]);
 }});
 return {...query,mutation};
}

// useTopicFeed
function useTopicFeed(topic?:TopicId) {
 const {user,loading}=useAuth(),client=useQueryClient();
 const queryKey=['feed','topic',user?.id??null,topic??null,'twitter-v1'];
 const query=useInfiniteQuery({queryKey,enabled:!!topic&&!loading,initialPageParam:topic?createTopicCursor(topic):undefined,
  queryFn:({pageParam,signal})=>getTopicPage(pageParam!,user?.id??null,signal),getNextPageParam:page=>page.next,
  retry:false,gcTime:60000,staleTime:60000,refetchOnWindowFocus:false,refetchOnMount:false});
 const count=query.data?.pages.reduce((sum,page)=>sum+page.posts.length,0)??0;
 const automaticPaused=!!query.data?.pages.at(-1)?.automaticPaused;
 const isFilling=!!topic&&!automaticPaused&&count<6&&!!query.hasNextPage&&!query.isError&&!query.isFetchNextPageError&&(query.data?.pages.length??0)<4;
 useEffect(()=>{if(isFilling&&!query.isFetching)void query.fetchNextPage({cancelRefetch:false});},[isFilling,query.isFetching,query.data?.pages.length]);
 const dismiss=useCallback(async(post:PostWithAuthor)=>{
  await dismissRecommendation(post);
  const feedback=createRecommendationFeedback(post);
  client.setQueryData<typeof query.data>(queryKey,data=>data?{...data,pages:data.pages.map(page=>{
   const preferences={...page.preferences,feedback:[feedback,...(page.preferences.feedback??[])]};
   return {...page,preferences,posts:page.posts.filter(row=>!recommendationIsDismissed(row,preferences)),next:page.next?{...page.next,preferences}:undefined};
  })}:data);
 },[client,user?.id,topic]);
 return {...query,automaticPaused,isFilling,dismiss};
}

// useLists
const uuid=/^[0-9a-f-]{36}$/i;
function useListCatalog(owner?:string){return useQuery({queryKey:['list-catalog',owner??null],queryFn:()=>getListCatalog(owner!),enabled:!!owner,staleTime:60000,refetchOnWindowFocus:false});}
function useLists(owner?:string){return useQuery({queryKey:listsKey(owner),queryFn:()=>getLists(owner),enabled:!!owner,staleTime:60000,refetchOnWindowFocus:false});}
function useList(id?:string){const {user}=useAuth();return useQuery({queryKey:['user-list',user?.id??null,id],queryFn:()=>getList(id!),enabled:!!id,staleTime:60000,refetchOnWindowFocus:false});}
function useListFeed(id?:string){
 const {user}=useAuth();const list=useList(id);const members=list.data?.members??[];
 const native=members.filter(member=>uuid.test(member.id)).map(member=>member.id);
 const external=members.filter(member=>!uuid.test(member.id)).map(member=>member.id.startsWith('misskey-user:')?member.username:member.id);
 const queryKey=['feed','list',user?.id??null,id,list.data?.updated_at,'timeline-v2'];
 const query=useInfiniteQuery({queryKey,enabled:!!id&&!!list.data,
 initialPageParam:createTimelineCursor(external),queryFn:({pageParam,signal})=>loadTimelinePage(pageParam,{lime:(page,limit,before)=>getListNativePosts(native,page,limit,before,signal),bluesky:(actor,cursor,limit)=>fetchBlueskyAuthorFeed({actor,cursor,limit,signal})}),getNextPageParam:page=>page.next,staleTime:60000,refetchOnWindowFocus:false,retry:false});
 useTimelineSourceUpdates(queryKey,query.data,query.isFetching,!!id);
 return {...query,isLoading:list.isLoading||query.isLoading,isError:list.isError||query.isError,error:list.error??query.error,refetch:async()=>{await list.refetch();return query.refetch();}};
}
function useInvalidateLists(){const client=useQueryClient();return async()=>{await Promise.all([client.invalidateQueries({queryKey:['list-catalog']}),client.invalidateQueries({queryKey:['user-lists']}),client.invalidateQueries({queryKey:['user-list']}),client.invalidateQueries({queryKey:['feed','list']})]);};}

// useProfileHighlights
const LIMIT = 10;

// The first page also determines whether the profile should show the tab.
// Include the viewer so cached private posts cannot cross account boundaries.
const useProfileHighlights = (userId: string | undefined, viewerId: string | undefined) =>
  useInfiniteQuery({
    queryKey: [...profileHighlightsKey(userId ?? ''), viewerId ?? null],
    queryFn: ({ pageParam }) => getHighlightedPosts(userId!, pageParam, LIMIT),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => lastPage.length < LIMIT ? undefined : allPages.length,
    enabled: !!userId,
  });

// useTrends
// Both views observe one snapshot, including refreshes and requests in flight.
function useTrends() {
  return useQuery({
    queryKey: ['trend-ranking'], queryFn: getTrendRanking,
    staleTime: 5 * 60 * 1000, retry: 1,
  });
}

const eventName = 'lime-hidden-trends-changed';
const memory = new Map<string, string>();
function read(key: string): string {
  if (memory.has(key)) return memory.get(key)!;
  try { return localStorage.getItem(key) ?? '[]'; } catch { return '[]'; }
}
function subscribe(callback: () => void) {
  const storageChanged = (event: StorageEvent) => {
    if (event.key === null) memory.clear();
    else if (event.key.startsWith('lime_hidden_trends:')) memory.delete(event.key);
    else return;
    callback();
  };
  window.addEventListener(eventName, callback);
  window.addEventListener('storage', storageChanged);
  return () => {
    window.removeEventListener(eventName, callback);
    window.removeEventListener('storage', storageChanged);
  };
}
function useHiddenTrends(viewerId: string | null) {
  const key = `lime_hidden_trends:${viewerId ?? 'guest'}`;
  const snapshot = useSyncExternalStore(subscribe, useCallback(() => read(key), [key]), () => '[]');
  const hidden = useMemo(() => {
    try {
      const value = JSON.parse(snapshot);
      return new Set<string>(Array.isArray(value) ? value.filter(item => typeof item === 'string') : []);
    } catch { return new Set<string>(); }
  }, [snapshot]);
  const hide = useCallback((title: string) => {
    const value = JSON.stringify([...new Set([...hidden, title])].slice(-200));
    memory.set(key, value);
    try { localStorage.setItem(key, value); } catch { /* Keep both views synchronized without storage. */ }
    window.dispatchEvent(new Event(eventName));
  }, [key, hidden]);
  return [hidden, hide] as const;
}

// useSearchNews
function useSearchNews(viewerId:string|null) {
  return useQuery({
    queryKey:['search-news',viewerId],
    queryFn:getLatestSearchNews,
    staleTime:60000,
    gcTime:300000,
    refetchOnWindowFocus:false,
  });
}

function useNewsStory(storyId: string | null, enabled = true) {
  return useQuery({
    queryKey: ['news-story', storyId],
    enabled,
    queryFn: () => getNewsStory(storyId),
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });
}

// useSearchExploreTab
const SEARCH_EXPLORE_TABS = [
  {value: 'explore', label: '話題を検索'},
  {value: 'trends', label: 'トレンド'},
  {value: 'sports', label: 'スポーツ'},
  {value: 'entertainment', label: 'エンターテインメント'},
] as const;
type SearchExploreTab = typeof SEARCH_EXPLORE_TABS[number]['value'];
const useSearchExploreTabEventName = 'lime-search-explore-tab-changed';
const storageKey = 'lime_search_explore_tab';
function readTab(): SearchExploreTab {
  let stored: string | null = null;
  try { stored = localStorage.getItem(storageKey); } catch { /* Storage can be unavailable in private browsing. */ }
  return SEARCH_EXPLORE_TABS.find(tab => tab.value === stored)?.value ?? 'explore';
}
function useSearchExploreTab() {
  const [tab, setTab] = useState<SearchExploreTab>(readTab);
  useEffect(() => {
    const update = (event: Event) => { const value = (event as CustomEvent<SearchExploreTab>).detail; setTab(SEARCH_EXPLORE_TABS.some(tab => tab.value === value) ? value : readTab()); };
    window.addEventListener(useSearchExploreTabEventName, update);
    return () => window.removeEventListener(useSearchExploreTabEventName, update);
  }, []);
  const changeTab = useCallback((value: SearchExploreTab) => {
    try { localStorage.setItem(storageKey, value); } catch { /* Keep tabs usable without storage. */ }
    setTab(value);
    window.dispatchEvent(new CustomEvent(useSearchExploreTabEventName, {detail: value}));
  }, []);
  return [tab, changeTab] as const;
}

// useTrendViews
// trendViews
// Keep actual views across refreshes, independently for each local account.
const useTrendViewsMemory=new Map<string,Set<string>>();
const serialized=new Map<string,string|null>();
const key=(viewerId:string|null)=>`lime_trend_views:${viewerId??'guest'}`;
function readTrendViews(viewerId:string|null):Set<string>{
 const scope=key(viewerId),views=new Set(useTrendViewsMemory.get(scope));
 try{
  const raw=localStorage.getItem(scope);
  if(!serialized.has(scope)||serialized.get(scope)!==raw){
   const stored:unknown=JSON.parse(raw??'[]');
   if(Array.isArray(stored))for(const id of stored)if(typeof id==='string')views.add(id);
   serialized.set(scope,raw);
  }
 }catch{/* Keep browsing if storage is unavailable. */}
 useTrendViewsMemory.set(scope,views);return new Set(views);
}
function recordTrendView(id:string,viewerId:string|null):void{
 recordTrendDeliveries([id],viewerId);
}
/** Suppress already delivered cards even after a fast scroll or a refresh. */
function recordTrendDeliveries(ids:Iterable<string>,viewerId:string|null):void{
 const views=readTrendViews(viewerId),before=views.size;for(const id of ids)views.add(id);
 if(views.size===before)return;
 useTrendViewsMemory.set(key(viewerId),views);
 try{const raw=JSON.stringify([...views]);localStorage.setItem(key(viewerId),raw);serialized.set(key(viewerId),raw);}catch{/* Retain session history if storage is full. */}
}

// useTrendViews
/** Count actual visible impressions, not virtualized rows or quick scrolls. */
function useTrendViews(enabled:boolean,viewerId:string|null) {
  useEffect(()=>{
    if(!enabled || typeof IntersectionObserver==='undefined') return;
    const observed=new Map<Element,string|null>();
    const recorded=new Set<string>();
    const timers=new Map<Element,ReturnType<typeof setTimeout>>();
    const clear=(element:Element)=>{const timer=timers.get(element);if(timer) clearTimeout(timer);timers.delete(element);};
    const observer=new IntersectionObserver(entries=>{
      for(const entry of entries) {
        const id=entry.target.getAttribute('data-lime-trend-post');
        const visible=entry.isIntersecting && entry.intersectionRect.height>=Math.min(240,entry.boundingClientRect.height*.4);
        if(!visible || document.hidden) {clear(entry.target);continue;}
        if(!id || recorded.has(id) || timers.has(entry.target)) continue;
        timers.set(entry.target,setTimeout(()=>{
          timers.delete(entry.target);
          if(document.hidden || !entry.target.isConnected || entry.target.getAttribute('data-lime-trend-post')!==id) return;
          recorded.add(id);recordTrendView(id,viewerId);
        },1500));
      }
    },{threshold:[0,.05,.1,.15,.2,.4,.6,.8,1]});
    const stopTracking=observePostElements('data-lime-trend-post',element=>{
      const id=element.getAttribute('data-lime-trend-post');
      if(observed.has(element)&&observed.get(element)===id)return;
      clear(element);observer.unobserve(element);observed.set(element,id);observer.observe(element);
    },element=>{observer.unobserve(element);observed.delete(element);clear(element);});
    const visibility=()=>{
      if(document.hidden) for(const element of timers.keys()) clear(element);
      else {observer.disconnect();document.querySelectorAll('[data-lime-trend-post]').forEach(element=>observer.observe(element));}
    };
    document.addEventListener('visibilitychange',visibility);
    return ()=>{
      observer.disconnect();stopTracking();
      document.removeEventListener('visibilitychange',visibility);
      for(const element of timers.keys()) clear(element);
    };
  },[enabled,viewerId]);
}

export { readTrendViews,recordTrendDeliveries,SEARCH_EXPLORE_TABS,useHiddenTrends,useInvalidateLists,useList,useListCatalog,useListFeed,useLists,useNewsStory,useProfileHighlights,useSearchExploreTab,useSearchNews,useTopicFeed,useTopics,useTrends,useTrendViews };
export type { SearchExploreTab };

// useSharedAccountLists
// useSharedListUpdates
/** Subscribe only while a shared list is open. No timers or notification polling. */
function useSharedListUpdates(table:'bookmarks'|'notifications', ids:string[], enabled:boolean) {
  const queries=useQueryClient();
  const key=JSON.stringify(ids);
  useEffect(()=>{
    if(!enabled||!ids.length)return;
    let stopped=false,generation=0;
    const subscriptions: (()=>void)[]=[];
    const connect=async()=>{
      const epoch=++generation;
      subscriptions.splice(0).forEach(close=>close());
      await Promise.all(ids.map(async id=>{
        try {
          const client=await getAccountReadClient(id);
          if(stopped||epoch!==generation)return;
          const channel=client.channel(`shared-${table}-${id}`).on('postgres_changes',{event:'*',schema:'public',table,filter:`user_id=eq.${id}`},()=>{
            void queries.invalidateQueries({queryKey:[table,'shared']});
            if(table==='notifications')void queries.invalidateQueries({queryKey:['notification-unread-count',id],exact:true});
          }).subscribe();
          subscriptions.push(()=>{void client.removeChannel(channel);});
        } catch { /* The list query reports missing authentication or read errors. */ }
      }));
    };
    const focus=()=>{void connect();};
    void connect();window.addEventListener('focus',focus);
    return()=>{stopped=true;generation++;window.removeEventListener('focus',focus);subscriptions.splice(0).forEach(close=>close());};
  },[table,key,enabled,queries]);
}

// useSharedAccountLists
type BookmarkEntry = Awaited<ReturnType<typeof getBookmarkPage>>['entries'][number];
function useSharedAccountIds() {
  const { user, accounts = [] } = useAuth();
  return user ? [...new Set([user.id, ...accounts.filter(a => !a.needsLogin).map(a => a.id)])].sort() : [];
}
function useSharedBookmarks(enabled: boolean) {
  const { user } = useAuth();
  const ids = useSharedAccountIds();
  useSharedListUpdates('bookmarks', ids, enabled);
  return useInfiniteQuery({
    queryKey: ['bookmarks', 'shared', user?.id, ids],
    enabled: enabled && !!user,
    initialPageParam: null as MergedCursor<BookmarkEntry> | null,
    queryFn: async ({ pageParam, signal }) => {
      const failed=new Set<string>();let failure:unknown;
      const page=await mergeAccountPage(ids, pageParam, async (id, offset) => {
        try{
          const client = id===user!.id?supabase:await getAccountReadClient(id);
          const result = await getBookmarkPage(id, offset, 20, { client, userId: id, signal });
          return { items: result.entries, next: result.next };
        }catch(error){signal.throwIfAborted();failed.add(id);failure=error;return {items:[],next:undefined};}
      }, (a,b) => Date.parse(b.savedAt)-Date.parse(a.savedAt) || b.bookmarkId.localeCompare(a.bookmarkId), entry => entry.post.id, 20, signal);
      if(ids.length&&failed.size===ids.length)throw failure;
      return {...page,unavailableAccounts:[...failed]};
    },
    getNextPageParam: page => page.next,
    retry: false,
  });
}
function useSharedNotifications(enabled: boolean) {
  const { user } = useAuth();
  const ids = useSharedAccountIds();
  useSharedListUpdates('notifications', ids, enabled);
  return useInfiniteQuery({
    queryKey: ['notifications', 'shared', user?.id, ids],
    enabled: enabled && !!user,
    initialPageParam: null as MergedCursor<NotificationRow> | null,
    queryFn: ({ pageParam, signal }) => mergeAccountPage(ids, pageParam, async (id, pageNumber) => {
      const client = await getAccountReadClient(id);
      const items = await getNotifications(id, pageNumber, { client, userId: id, signal });
      return { items, next: items.length === 50 ? pageNumber + 1 : undefined };
    }, (a,b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id), row => `${row.user_id}:${row.id}`, 50, signal),
    getNextPageParam: page => page.next,
    retry: false,
  });
}

type Opened = ReturnType<typeof openOfflineBookmarks>;
function useSharedOfflineBookmarks(enabled: boolean) {
  const ids = useSharedAccountIds();
  const key = enabled ? JSON.stringify(ids) : '';
  const [state, setState] = useState<{key:string; snapshots:Opened[]; error:boolean}>({key:'',snapshots:[],error:false});
  useEffect(() => {
    if (!key) return;
    let alive = true;
    const opened: Opened[] = [];
    void Promise.all(ids.map(id => readOfflineBookmarks(id))).then(values => {
      if (!alive) return;
      for (const value of values) if (value) opened.push(openOfflineBookmarks(value));
      setState({key,snapshots:opened,error:false});
    }).catch(() => { if(alive)setState({key,snapshots:[],error:true}); });
    return () => { alive=false; opened.forEach(snapshot=>snapshot.release()); };
  }, [key]);
  const snapshots = state.key === key ? state.snapshots : [];
  const posts = [...new Map(snapshots.flatMap(s=>s.posts).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)||a.id.localeCompare(b.id)).map(p=>[p.id,p])).values()];
  const context = snapshots.length ? {
    bookmarkIds:posts.map(p=>p.id),
    emojis:[...new Map(snapshots.flatMap(s=>s.emojis).map(e=>[e.id,e])).values()],
    media:new Map(snapshots.flatMap(s=>[...s.media])),
    spaces:Object.assign({},...snapshots.map(s=>s.spaces)),
    linkPreviews:Object.assign({},...snapshots.map(s=>s.linkPreviews)),
  } : null;
  return {posts,context,checking:enabled&&state.key!==key,error:enabled&&state.key===key&&state.error};
}

// useOfflineBookmarks
function useOfflineBookmarks(userId?:string) {
  const [pwa,setPwa]=useState(isInstalledPwa);
  const [online,setOnline]=useState(navigator.onLine);
  const [saved,setSaved]=useState<ReturnType<typeof openOfflineBookmarks>|null>(null);
  const [checking,setChecking]=useState(true);
  const [busy,setBusy]=useState(false);
  const [progress,setProgress]=useState('');
  const owner=useRef(userId);owner.current=userId;
  const mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  useEffect(()=>{
    const update=()=>{setOnline(navigator.onLine);setPwa(isInstalledPwa());};
    const display=window.matchMedia('(display-mode: standalone)');
    window.addEventListener('online',update);window.addEventListener('offline',update);display.addEventListener?.('change',update);
    return()=>{window.removeEventListener('online',update);window.removeEventListener('offline',update);display.removeEventListener?.('change',update);};
  },[]);
  useEffect(()=>{
    let live=true,opened:ReturnType<typeof openOfflineBookmarks>|null=null;
    setSaved(null);setChecking(!!userId);setBusy(false);setProgress('');
    if(userId)void readOfflineBookmarks(userId,!online).then(value=>{
      if(!live)return;if(value)opened=openOfflineBookmarks(value);setSaved(opened);
    }).catch(()=>{if(live)toast.error('オフライン保存データを読み込めませんでした');}).finally(()=>{if(live)setChecking(false);});
    return()=>{live=false;opened?.release();};
  },[pwa,userId,online]);
  // New downloads are owned by this mounted account; never publish a previous
  // account's snapshot into the next account's page.
  const visibleSaved=saved?.userId===userId?saved:null;
  const current=(id:string)=>mounted.current&&owner.current===id;
  const toggle=async()=>{
    if(!pwa||!userId||busy||checking)return;
    const id=userId;setBusy(true);
    try{
      if(visibleSaved){
        await deleteOfflineBookmarks(id);
        if(current(id)){visibleSaved.release();setSaved(null);toast.success('オフライン保存データを削除しました');}
      }else{
        if(!navigator.onLine)throw new Error('オンラインでブックマークを保存してください');
        await navigator.storage?.persist?.().catch(()=>false);
        const posts=[];
        for(let offset=0;;){
          const page=await getBookmarkPage(id,offset);
          if(!current(id))return;
          posts.push(...page.posts);setProgress(`${posts.length}件取得中`);
          if(page.next===undefined)break;offset=page.next;
        }
        const unique=[...new Map(posts.map(post=>[post.id,post])).values()];
        const contents:string[]=[],nativeContents:string[]=[];
        const visit=(post:typeof unique[number])=>{contents.push(post.content);if(post.source!=='bluesky'&&!post.id.startsWith('bsky:'))nativeContents.push(post.content);if(post.parentPost)visit(post.parentPost);};unique.forEach(visit);
        const names=new Set(contents.flatMap(text=>[...splitStickers(text).flatMap(part=>part.name?[part.name]:[]),...[...text.matchAll(/:([\w-]+):/g)].map(match=>match[1])]));
        let emojis:CustomSticker[]=[];
        if(names.size){const {data,error}=await supabase.from('custom_emojis').select('*');if(error)throw error;emojis=(data??[]).filter(emoji=>names.has(emoji.name));}
        const spaces:Record<string,OfflineSpaceCard|null>={};
        for(const spaceId of new Set(contents.flatMap(text=>{const link=spaceLinkIn(text);return link?[link.id]:[];})))spaces[spaceId]=await spaceRpc<OfflineSpaceCard|null>('get_space_card',{p_space_id:spaceId});
        const linkPreviews:Record<string,LinkPreview|null>={};
        const linkUrls=[...new Set(nativeContents.flatMap(text=>{const url=singlePreviewUrl(text);return url?[url]:[];}))];
        for(let start=0;start<linkUrls.length;start+=4)await Promise.all(linkUrls.slice(start,start+4).map(async url=>{linkPreviews[url]=await fetchLinkPreview(url);}));
        const urls=[...new Set([...bookmarkAssetUrls([...unique,...Object.values(spaces).filter(Boolean),...Object.values(linkPreviews).filter(Boolean)] as typeof unique),...emojis.flatMap(emoji=>{const url=stickerUrl(emoji);return url?[url]:[];})])];
        const assets=await downloadBookmarkAssets(urls,(done,total)=>{if(current(id))setProgress(`画像 ${done}/${total}`);});
        if(!current(id))return;
        if(!navigator.onLine)throw new Error('通信が切れたため保存できませんでした。もう一度お試しください');
        const value={userId:id,savedAt:new Date().toISOString(),posts:unique,emojis,spaces,linkPreviews,assets};
        await writeOfflineBookmarks(value);
        void navigator.storage?.persist?.().catch(()=>false);
        if(current(id)){setSaved(openOfflineBookmarks({...value,assets:[]}));toast.success(`${unique.length}件のブックマークをオフラインに保存しました`);}
      }
    }catch(error){if(current(id))toast.error(error instanceof Error?error.message:'オフライン保存に失敗しました');}
    finally{if(current(id)){setBusy(false);setProgress('');}}
  };
  // Release object URLs allocated by a save action as well as those from a read.
  useEffect(()=>()=>saved?.release(),[saved]);
  return {pwa,online,saved:visibleSaved,checking,busy,progress,toggle};
}

export { useOfflineBookmarks,useSharedBookmarks,useSharedNotifications,useSharedOfflineBookmarks };
