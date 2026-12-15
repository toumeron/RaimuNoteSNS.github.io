import { syncBlueskyBookmarks } from "@/api/users";
import { Avatar,AVATAR_DECORATIONS,AvatarFallback,AvatarImage,parseAvatarDecoration,setAvatarDecorationSnapshot,useAvatarDecoration } from "@/components/avatar";
import { ACCENT_COLORS,Button,Dialog,DialogContent,DialogDescription,DialogHeader,DialogTitle,Input,Label,setAccentColor,setSnowEffect,SETTINGS_DESCRIPTIONS,SETTINGS_GROUPS,SETTINGS_SECTIONS,settingsGroupForSection,Switch,Textarea,useAccentColor,useSnowEffect } from '@/components/button';
import { useDesktopLayout } from "@/components/DesktopLayoutContext";
import { CompanionSettings } from "@/components/PageCompanion";
import { AccountPrivacySettings,NotificationSettings } from "@/components/ProfileEditor";
import { useAuth,useBlueskySession,useLimeProStatus } from '@/hooks/useAuth';
import { useUpdateProfile } from "@/hooks/useFeed";
import { checkExportAbort,createAccountExport } from '@/lib/accountExport';
import { getStoredBlueskySession,loginToBluesky,logoutFromBluesky } from '@/lib/bluesky';
import { importedFollowCount,importPublicFollows,removeImportedFollows,setExternalAccountOwner,setSharedDisplay,useSharedDisplay } from "@/lib/externalAccounts";
import { uploadProfileMedia } from "@/lib/mediaThumbnail";
import { ACTIVE_ACCOUNT_KEY } from '@/lib/savedAccounts';
import { getPrivateBotPrompt,supabase } from "@/lib/supabase";
import { cn } from "@/lib/utils";
import type { AvatarDecoration } from "@/types/index";
import { User } from '@/types/index';
import { useQuery,useQueryClient } from '@tanstack/react-query';
import {
ArrowLeft,
Bot,
Check,
ChevronRight,
CreditCard,
Crown,
Download,
ImagePlus,
Loader2,
LogOut,
MessageSquareText,
Monitor,
Moon,
Search,
Smile,
Sparkles,
Sun,
Trash2,
Upload
} from 'lucide-react';
import { useTheme } from 'next-themes';
import { useEffect,useId,useRef,useState,type ChangeEvent,type FormEvent } from 'react';
import { useNavigate,useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';

function BlueskyConnection({userId}:{userId:string}){
 const session=useBlueskySession(),client=useQueryClient(),id=useId();
 const [handle,setHandle]=useState(''),[password,setPassword]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const pending=useRef<AbortController|null>(null);
 useEffect(()=>()=>{pending.current?.abort();},[userId]);
 const refreshBookmarks=async()=>{
  await client.invalidateQueries({queryKey:['bookmarks']});
 };
 const connect=async(event:FormEvent)=>{
  event.preventDefault();if(busy)return;
  const controller=new AbortController();pending.current=controller;setBusy(true);setError('');
  try{
   await loginToBluesky(handle,password,{owner:userId,signal:controller.signal});
   setPassword('');const linked=getStoredBlueskySession();if(linked)await syncBlueskyBookmarks(userId,linked.did);await refreshBookmarks();toast.success('Blueskyと連携しました');
  }catch(cause){if(!controller.signal.aborted)setError(cause instanceof Error?cause.message:'Blueskyにログインできませんでした');}
  finally{if(!controller.signal.aborted)setBusy(false);if(pending.current===controller)pending.current=null;}
 };
 const disconnect=async()=>{
  if(busy)return;
  if(localStorage.getItem(ACTIVE_ACCOUNT_KEY)!==userId){setError('アカウントが切り替わりました。もう一度お試しください');return;}
  setBusy(true);setError('');
  try{await logoutFromBluesky();await refreshBookmarks();toast.success('Blueskyの連携を解除しました');}catch{setError('連携を解除できませんでした');}finally{setBusy(false);}
 };
 return <div className="mt-6 rounded-2xl border border-border/60 p-4">
  <h3 className="font-bold">Blueskyにログイン</h3>
  {session?<div className="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-3"><span className="min-w-0 break-all text-sm">@{session.handle}</span><Button type="button" variant="outline" className="rounded-full" disabled={busy} onClick={()=>void disconnect()}>{busy?'解除中…':'連携を解除'}</Button></div>:<form className="mt-3 space-y-3" onSubmit={connect}>
   <div className="space-y-1"><Label htmlFor={`${id}-handle`}>メールアドレス</Label><Input id={`${id}-handle`} value={handle} onChange={event=>setHandle(event.target.value)} placeholder="example.bsky.social" autoComplete="username" autoCapitalize="none" spellCheck={false} required disabled={busy}/></div>
   <div className="space-y-1"><Label htmlFor={`${id}-password`}>パスワード</Label><Input id={`${id}-password`} type="password" value={password} onChange={event=>setPassword(event.target.value)} autoComplete="off" required disabled={busy}/></div>
   <a href="https://bsky.app/settings/app-passwords" target="_blank" rel="noopener noreferrer" className="inline-block text-sm text-primary">Blueskyでアプリパスワードを作成</a>
   <div><Button type="submit" className="rounded-full" disabled={busy||!handle.trim()||!password.trim()}>{busy?'ログイン中…':'ログインして連携'}</Button></div>
  </form>}
  {error&&<p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
 </div>;
}



interface CustomEmoji {
  id: string;
  name: string;
  public_id: string;
  format: string;
  uploaded_by: string | null;
  created_at: string;
}

export default function Settings() {
  const queryClient=useQueryClient();
  const blueskyPro=useLimeProStatus();
  const [exportOpen,setExportOpen]=useState(false);
  const [exportPassword,setExportPassword]=useState('');
  const [exportStatus,setExportStatus]=useState('');
  const [exportError,setExportError]=useState('');
  const [exportBusy,setExportBusy]=useState(false);
  const exportController=useRef<AbortController|null>(null);

  const { user: authUser, logout } = useAuth();
  const user = (authUser as unknown) as User | null;
  useEffect(()=>()=>{exportController.current?.abort();},[authUser?.id]);
  const startExport=async()=>{
    if(!authUser?.id||exportBusy)return;
    const controller=new AbortController();exportController.current=controller;
    const password=exportPassword;setExportPassword('');setExportError('');setExportBusy(true);
    try {
      const result=await createAccountExport(authUser.id,password,setExportStatus,controller.signal);
      checkExportAbort(controller.signal);
      const link=document.createElement('a');const downloadUrl=URL.createObjectURL(result.zip);link.href=downloadUrl;link.download='LimeNote-export.zip';link.rel='noopener';document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(downloadUrl),60000);
      if(result.cacheWarning)setExportError(result.cacheWarning);
      setExportStatus(`${result.cached?'保存済みのデータ':'エクスポート'}をダウンロードしました。端末内の保存期限：${new Date(result.expiresAt).toLocaleString('ja-JP')}`);
      if(result.missingCount)setExportError(`取得できなかった添付データが${result.missingCount}件あります。ZIP内のdata.jsonに一覧を保存しました。`);
      toast.success('データエクスポートをダウンロードしました');
    }catch(error){if(!controller.signal.aborted)setExportError(error instanceof Error?error.message:'エクスポートできませんでした');}
    finally{setExportBusy(false);exportController.current=null;}
  };

  const { theme, setTheme } = useTheme();
  const sharedDisplay = useSharedDisplay();
  const accentColor=useAccentColor();
  const snowEnabled = useSnowEffect();
  const navigate = useNavigate();
  const desktop = useDesktopLayout();
  const [settingsParams, setSettingsParams] = useSearchParams();
  const [settingsSearch, setSettingsSearch] = useState('');
  const selectedSection = SETTINGS_SECTIONS.find(section => section.id === settingsParams.get('section'));
  const selectedGroup = settingsGroupForSection(selectedSection?.id ?? '') ?? SETTINGS_GROUPS.find(group => group.id === settingsParams.get('group')) ?? (desktop ? SETTINGS_GROUPS[0] : undefined);
  const selectGroup = (id: string) => {
    setSettingsParams(previous => { const next = new URLSearchParams(previous); next.set('group', id); next.delete('section'); return next; });
    window.scrollTo(0, 0);
  };
  const selectSection = (id: string) => {
    setSettingsParams(previous => { const next = new URLSearchParams(previous); next.set('section', id); next.set('group', settingsGroupForSection(id)!.id); return next; });
    window.scrollTo(0, 0);
  };
  const { mutateAsync, isPending } = useUpdateProfile(user?.id ?? '');

  const getInitialEmoji = () => {
    if (user?.emojiEffect) return user.emojiEffect;
    return localStorage.getItem('lime_emoji_pref') ?? '';
  };

  const [isProfileLoading, setIsProfileLoading] = useState(true);
  const [timelineBackgroundUrl, setTimelineBackgroundUrl] = useState(
    (user as any)?.timelineBackgroundUrl ??
      (user as any)?.timeline_background_url ??
      (user?.id ? localStorage.getItem(`lime_background:${user.id}`) : null) ??
      ''
  );
  const [timelineBackgroundPublicId, setTimelineBackgroundPublicId] = useState(
    (user as any)?.timelineBackgroundPublicId ?? (user as any)?.timeline_background_public_id ?? ''
  );
  const [isTimelineBackgroundUploading, setIsTimelineBackgroundUploading] = useState(false);
  const [isTimelineBackgroundLoading, setIsTimelineBackgroundLoading] = useState(false);
  const [emojiEffect, setEmojiEffect] = useState(getInitialEmoji());
  const [botEnabled, setBotEnabled] = useState(user?.bot_enabled ?? false);
  const [botPrompt, setBotPrompt] = useState(user?.bot_prompt ?? '');
  const [botPromptLoaded, setBotPromptLoaded] = useState(false);
  const timelineBackgroundRef = useRef<HTMLInputElement>(null);

  const [customEmojis, setCustomEmojis] = useState<CustomEmoji[]>([]);
  const [emojiName, setEmojiName] = useState('');
  const [emojiFile, setEmojiFile] = useState<File | null>(null);
  const [emojiPreview, setEmojiPreview] = useState('');
  const [isEmojiUploading, setIsEmojiUploading] = useState(false);
  const emojiInputRef = useRef<HTMLInputElement>(null);
  const [hasLimePro, setHasLimePro] = useState(false);
  const [isLimeProPurchasing, setIsLimeProPurchasing] = useState(false);

  const fetchCustomEmojis = async () => {
    try {
      const { data, error } = await supabase
        .from('custom_emojis')
        .select('*')
        .order('created_at', { ascending: false });

      if (error) throw error;
      if (data) setCustomEmojis(data as CustomEmoji[]);
    } catch (err) {
      console.error('Fetch Emojis Error:', err);
    }
  };

  const fetchLimeProStatus = async () => {
    if (!user?.id) return;
    try {
      const { data, error } = await supabase
        .from('user_entitlements')
        .select('feature')
        .eq('user_id', user.id)
        .eq('feature', 'limepro')
        .maybeSingle();

      if (error) throw error;
      setHasLimePro(!!data);
    } catch (err) {
      console.error('Fetch LimePro Status Error:', err);
    }
  };

  const applyTimelineBackgroundState = (url: string, publicId = '') => {
    setTimelineBackgroundUrl(url);
    setTimelineBackgroundPublicId(publicId);

    if (url) {
      localStorage.setItem('lime_timeline_background_url', url);
    } else {
      localStorage.removeItem('lime_timeline_background_url');
    }
  };

  const fetchProfileForSettings = async () => {
    setIsProfileLoading(true);
    setBotPromptLoaded(false);
    try {
      // 設定画面だけを直接開いてもプロフィール画面の読み込み結果に依存しないよう、
      // Supabaseから現在ユーザーのプロフィールを直接取得する。
      const { data: authData, error: authError } = await supabase.auth.getUser();
      if (authError) throw authError;

      const userId = authData.user?.id ?? user?.id;
      if (!userId) return;

      const { data, error } = await supabase
        .from('profiles')
        .select('display_name, bio, location, avatar_url, cover_url, emoji_effect, bot_enabled')
        .eq('id', userId)
        .maybeSingle();

      if (error) throw error;
      if (!data) return;

      setBotEnabled(data.bot_enabled ?? false);
      // Apply all ordinary fields even when private Bot settings are unavailable.
      void getPrivateBotPrompt(userId).then(prompt => {
        setBotPrompt(prompt);
        setBotPromptLoaded(true);
      }).catch(err => console.warn('Private Bot settings unavailable:', err));
      setEmojiEffect(data.emoji_effect ?? localStorage.getItem('lime_emoji_pref') ?? '');
    } catch (err) {
      console.error('Fetch Profile For Settings Error:', err);
    } finally {
      setIsProfileLoading(false);
    }
  };

  const fetchTimelineBackgroundSetting = async () => {
    if (!user?.id) return;

    setIsTimelineBackgroundLoading(true);
    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('timeline_background_url, timeline_background_public_id')
        .eq('id', user.id)
        .maybeSingle();

      if (error) throw error;

      const url = data?.timeline_background_url ?? '';
      const publicId = data?.timeline_background_public_id ?? '';
      applyTimelineBackgroundState(url, publicId);
    } catch (err) {
      console.error('Fetch Timeline Background Error:', err);

      const fallbackUrl =
        (user as any)?.timelineBackgroundUrl ??
        (user as any)?.timeline_background_url ??
        (user?.id ? localStorage.getItem(`lime_background:${user.id}`) : null) ??
        '';
      const fallbackPublicId =
        (user as any)?.timelineBackgroundPublicId ??
        (user as any)?.timeline_background_public_id ??
        '';

      applyTimelineBackgroundState(fallbackUrl, fallbackPublicId);
    } finally {
      setIsTimelineBackgroundLoading(false);
    }
  };

  useEffect(() => {
    // プロフィール画面を経由しなくても、設定画面自身で最新プロフィールを取得する。
    fetchProfileForSettings();

    if (!user) return;


    const localTimelineBackgroundUrl = (user?.id ? localStorage.getItem(`lime_background:${user.id}`) : null) ?? '';
    const userTimelineBackgroundUrl =
      (user as any)?.timelineBackgroundUrl ?? (user as any)?.timeline_background_url ?? '';
    const userTimelineBackgroundPublicId =
      (user as any)?.timelineBackgroundPublicId ?? (user as any)?.timeline_background_public_id ?? '';

    applyTimelineBackgroundState(
      userTimelineBackgroundUrl || localTimelineBackgroundUrl,
      userTimelineBackgroundPublicId
    );

    setBotEnabled(user.bot_enabled ?? false);
    setBotPrompt(user.bot_prompt ?? '');

    const currentEmoji = user.emojiEffect ?? localStorage.getItem('lime_emoji_pref') ?? '';
    setEmojiEffect(currentEmoji);

    fetchCustomEmojis();
    fetchLimeProStatus();
    fetchTimelineBackgroundSetting();
  }, [user?.id]);

  if (!user) return null;

  const notifyTimelineBackgroundChanged = (url: string) => {
    if (url) {
      localStorage.setItem('lime_timeline_background_url', url);
    } else {
      localStorage.removeItem('lime_timeline_background_url');
    }

    window.dispatchEvent(
      new CustomEvent('timeline-background-changed', {
        detail: { url, owner: user.id },
      })
    );

    if ('BroadcastChannel' in window) {
      const channel = new BroadcastChannel('timeline-background');
      channel.postMessage({ url, owner: user.id });
      channel.close();
    }
  };

  const handleTimelineBackgroundUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      toast.error('背景には画像ファイルを選択してください');
      return;
    }

    const maxSize = 8 * 1024 * 1024;
    if (file.size > maxSize) {
      toast.error('背景画像は8MB以下にしてください');
      return;
    }

    setIsTimelineBackgroundUploading(true);

    try {
      const clData = await uploadProfileMedia(file, 'timeline-background');
      const uploadedUrl = clData.secure_url as string;
      const uploadedPublicId = clData.public_id as string;

      const { error } = await supabase
        .from('profiles')
        .update({
          timeline_background_url: uploadedUrl,
          timeline_background_public_id: uploadedPublicId,
        })
        .eq('id', user.id);

      if (error) throw error;

      applyTimelineBackgroundState(uploadedUrl, uploadedPublicId);
      notifyTimelineBackgroundChanged(uploadedUrl);
      toast.success('タイムライン背景を更新しました');
    } catch (err: any) {
      console.error('Timeline Background Upload Error:', err);
      toast.error(err.message || 'タイムライン背景の更新に失敗しました');
    } finally {
      setIsTimelineBackgroundUploading(false);
    }
  };

  const handleRemoveTimelineBackground = async () => {
    if (!timelineBackgroundUrl && !timelineBackgroundPublicId) return;
    if (!confirm('背景を削除しますか？')) return;

    setIsTimelineBackgroundUploading(true);

    try {
      const { error } = await supabase.functions.invoke('delete-timeline-background', {
        body: {
          publicId: timelineBackgroundPublicId || null,
        },
      });

      if (error) {
        const maybeContext = (error as any).context;
        if (maybeContext?.json) {
          try {
            const payload = await maybeContext.json();
            throw new Error(payload?.error || error.message);
          } catch (parseError) {
            if (parseError instanceof Error && parseError.message) {
              throw parseError;
            }
          }
        }
        throw error;
      }

      applyTimelineBackgroundState('', '');
      notifyTimelineBackgroundChanged('');
      toast.success('タイムライン背景を削除しました');
    } catch (err: any) {
      console.error('Timeline Background Remove Error:', err);
      toast.error(err.message || 'タイムライン背景の削除に失敗しました');
    } finally {
      setIsTimelineBackgroundUploading(false);
    }
  };

  const onPickEmojiFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setEmojiFile(file);
    const url = URL.createObjectURL(file);
    setEmojiPreview(url);
  };

  const handleUploadCustomEmoji = async () => {
    if (!emojiName.trim()) {
      toast.error('絵文字名を入力してください');
      return;
    }

    if (!emojiFile) {
      toast.error('画像ファイルを選択してください');
      return;
    }

    let formattedName = emojiName.trim();
    if (!formattedName.startsWith(':')) formattedName = `:${formattedName}`;
    if (!formattedName.endsWith(':')) formattedName = `${formattedName}:`;

    const nameRegex = /^:[a-zA-Z0-9_-]+:$/;
    if (!nameRegex.test(formattedName) || formattedName.length < 3) {
      toast.error('絵文字名は英数字、アンダースコア、ハイフンのみを使用し、前後にコロンを付けてください（例: :my_emoji:）');
      return;
    }

    setIsEmojiUploading(true);

    try {
      const clData = await uploadProfileMedia(emojiFile, 'emoji');

      const { error: dbError } = await supabase
        .from('custom_emojis')
        .insert([
          {
            name: formattedName,
            public_id: clData.public_id,
            format: clData.format,
            uploaded_by: user.id,
          },
        ]);

      if (dbError) {
        if (dbError.code === '23505') {
          toast.error(`「${formattedName}」は既に登録されています。別の名前を入力してください。`);
          return;
        }
        throw dbError;
      }

      toast.success('カスタム絵文字を登録しました');
      setEmojiName('');
      setEmojiFile(null);
      setEmojiPreview('');

      if (emojiInputRef.current) {
        emojiInputRef.current.value = '';
      }

      await fetchCustomEmojis();
    } catch (err: any) {
      console.error('Emoji Upload Error:', err);
      toast.error(err.message || 'カスタム絵文字の登録に失敗しました');
    } finally {
      setIsEmojiUploading(false);
    }
  };

  const handleDeleteCustomEmoji = async (id: string) => {
    if (!confirm('このカスタム絵文字を削除しますか？関連するすべてのリアクションも削除されます。')) return;

    try {
      const { error } = await supabase
        .from('custom_emojis')
        .delete()
        .eq('id', id);

      if (error) throw error;
      toast.success('カスタム絵文字を削除しました');
      await fetchCustomEmojis();
    } catch (err) {
      console.error('Delete Emoji Error:', err);
      toast.error('カスタム絵文字の削除に失敗しました');
    }
  };

  const handleDummyLimeProPurchase = async () => {
    if (!user?.id) return;

    const previousStatus = hasLimePro;
    const nextStatus = !hasLimePro;

    const notifyLimeProStatus = (status: boolean) => {
      setHasLimePro(status);
      localStorage.setItem('limepro_status', String(status));
      window.dispatchEvent(
        new CustomEvent('limepro-status-changed', {
          detail: { hasLimePro: status },
        })
      );

      if ('BroadcastChannel' in window) {
        const channel = new BroadcastChannel('limepro-status');
        channel.postMessage({ hasLimePro: status });
        channel.close();
      }
    };

    setIsLimeProPurchasing(true);
    notifyLimeProStatus(nextStatus);

    try {
      if (nextStatus) {
        const { error } = await supabase
          .from('user_entitlements')
          .insert({
            user_id: user.id,
            feature: 'limepro',
          });

        if (error) {
          if (error.code === '23505') {
            notifyLimeProStatus(true);
            toast.info('すでにLimeProが有効です');
            return;
          }
          throw error;
        }

        toast.success('LimeProを有効化しました');
        return;
      }

      const { error } = await supabase
        .from('user_entitlements')
        .delete()
        .eq('user_id', user.id)
        .eq('feature', 'limepro');

      if (error) throw error;
      toast.success('LimeProを解約しました');
    } catch (err) {
      console.error('Dummy LimePro Purchase Error:', err);
      notifyLimeProStatus(previousStatus);
      toast.error(nextStatus ? 'LimeProの有効化に失敗しました' : 'LimeProの解約に失敗しました');
    } finally {
      setIsLimeProPurchasing(false);
      void queryClient.invalidateQueries({queryKey:['limepro-status',user.id]});
    }
  };

  const updateEmojiOnly = async () => {
    const emojiCount = Array.from(emojiEffect).length;
    if (emojiCount > 1) {
      toast.error('エフェクトには1文字だけ入力してください');
      return;
    }

    try {
      await mutateAsync({
        emojiEffect,
        bot_enabled: botEnabled,
        ...(botPromptLoaded ? { bot_prompt: botPrompt } : {}),
      });
      localStorage.setItem('lime_emoji_pref', emojiEffect);
      toast.success('エフェクト設定を更新しました');
    } catch (err) {
      console.error('Emoji Update Error:', err);
      toast.error('エフェクトの保存に失敗しました');
    }
  };

  const updateBotSettings = async (nextEnabled?: boolean) => {
    const targetEnabled = nextEnabled !== undefined ? nextEnabled : botEnabled;

    try {
      await mutateAsync({
        emojiEffect,
        bot_enabled: targetEnabled,
        ...(botPromptLoaded ? { bot_prompt: botPrompt } : {}),
      });
    } catch (err) {
      console.error('Bot Update Error:', err);
      toast.error('Bot設定の保存に失敗しました');
      setBotEnabled(!targetEnabled);
    }
  };

  const handleBotSwitchChange = async (checked: boolean) => {
    setBotEnabled(checked);
    await updateBotSettings(checked);
  };

  return (
    <div className="settings-page" data-desktop={desktop}>
      <nav className="settings-navigation" aria-label="設定項目" hidden={!desktop && !!selectedGroup}>
        {desktop && <h1 className="settings-detail-heading">設定</h1>}
        <div className="settings-search">
          <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" aria-label="検索設定" placeholder="検索設定" value={settingsSearch} onChange={event => setSettingsSearch(event.target.value)} />
        </div>
        {SETTINGS_GROUPS.filter(group => group.label.includes(settingsSearch.trim()) || SETTINGS_SECTIONS.some(section => (group.sections as readonly string[]).includes(section.id) && section.label.includes(settingsSearch.trim()))).map(group => (
          <button key={group.id} type="button" className="settings-choice" aria-current={selectedGroup?.id === group.id ? 'page' : undefined} onClick={() => selectGroup(group.id)}>
            <group.icon className="settings-choice-icon h-5 w-5 shrink-0 text-muted-foreground" />
            <span className="settings-choice-label">
              <span className="block">{group.label}</span>
              <span className="mt-1 block text-xs font-normal leading-relaxed text-muted-foreground">{group.sections.map(id => SETTINGS_SECTIONS.find(section => section.id === id)!.label).join('、')}</span>
            </span>
            <ChevronRight className="h-5 w-5 shrink-0 text-muted-foreground" />
          </button>
        ))}
      </nav>
      <div className="settings-detail" hidden={!selectedGroup}>
        <div className="settings-detail-heading flex items-center gap-3">
          {selectedSection && <Button variant="ghost" size="icon" aria-label="設定分類に戻る" onClick={() => selectGroup(selectedGroup!.id)}><ArrowLeft className="h-5 w-5" /></Button>}
          <h2>{selectedGroup?.label}</h2>
        </div>
        <nav aria-label="分類内の設定項目" hidden={!!selectedSection}>
          {selectedGroup?.sections.map(id => SETTINGS_SECTIONS.find(section => section.id === id)!).map(section => (
            <button key={section.id} type="button" className="settings-choice" onClick={() => selectSection(section.id)}>
              <section.icon className="h-5 w-5 shrink-0 text-muted-foreground" />
              <span className="settings-choice-label">
                <span className="block">{section.label}</span>
                {SETTINGS_DESCRIPTIONS[section.id] && <span className="mt-1 block text-xs font-normal leading-relaxed text-muted-foreground">{SETTINGS_DESCRIPTIONS[section.id]}</span>}
              </span>
              <ChevronRight className="h-5 w-5 shrink-0 text-muted-foreground" />
            </button>
          ))}
        </nav>
      {selectedSection?.id === 'privacy' && user && <section aria-label="プライバシー"><AccountPrivacySettings userId={user.id}/></section>}
      <section hidden={selectedSection?.id !== 'external'} aria-label={SETTINGS_SECTIONS.find(section => section.id === 'external')!.label}>

      <div className="rounded-3xl border border-border/60 bg-card p-5 shadow-soft">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-primary" />
          <h2 className="font-display text-base font-bold">その他のSNS連携</h2>
        </div>

        {selectedSection?.id==='external'&&<><ExternalFollowImport userId={user.id}/>{blueskyPro.data===true&&!blueskyPro.isError&&<BlueskyConnection userId={user.id}/>}</>}
      </div>

      </section>
      <section hidden={selectedSection?.id !== 'automatic'} aria-label={SETTINGS_SECTIONS.find(section => section.id === 'automatic')!.label}>

      <div className="rounded-3xl border border-border/60 bg-card p-5 shadow-soft">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Bot className="h-4 w-4 text-primary" />
            <h2 className="font-display text-base font-bold">自動投稿の設定</h2>
          </div>
          <Switch checked={botEnabled} onCheckedChange={handleBotSwitchChange} />
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          AIがあなたに代わって自動的に投稿を行います
        </p>

        {botEnabled && (
          <div className="mt-4 space-y-4 animate-in fade-in slide-in-from-top-2 duration-300">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <MessageSquareText className="h-3.5 w-3.5 text-muted-foreground" />
                <Label htmlFor="botPrompt">性格・指示</Label>
              </div>
              <Textarea
                id="botPrompt"
                value={botPrompt}
                onChange={(e) => setBotPrompt(e.target.value)}
                placeholder="例:猫が好きな人として振る舞ってください"
                rows={3}
                className="resize-none rounded-2xl bg-background"
              />
              <p className="text-[10px] leading-relaxed text-muted-foreground">
                ※ AIへの指示を入力してください。この指示に基づいて自動投稿が生成されます。
              </p>
            </div>

            <Button
              onClick={() => updateBotSettings()}
              disabled={isPending}
              variant="secondary"
              className="w-full rounded-full font-bold shadow-sm"
            >
              {isPending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Check className="mr-2 h-4 w-4" />
              )}
              自動投稿の設定を更新
            </Button>
          </div>
        )}
      </div>

      </section>
      <section hidden={selectedSection?.id !== 'emoji'} aria-label={SETTINGS_SECTIONS.find(section => section.id === 'emoji')!.label}>

      <div className="rounded-3xl border border-border/60 bg-card p-5 shadow-soft">
        <div className="flex items-center gap-2">
          <Smile className="h-4 w-4 text-primary" />
          <h2 className="font-display text-base font-bold">絵文字の管理</h2>
        </div>

        <div className="mt-4 space-y-4 rounded-2xl border border-border/40 bg-background/50 p-4">
          <h3 className="flex items-center gap-1.5 text-xs font-bold text-muted-foreground">
            <Upload className="h-3 w-3" /> 新規絵文字の登録
          </h3>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="emojiName">絵文字名</Label>
              <Input
                id="emojiName"
                value={emojiName}
                onChange={(e) => setEmojiName(e.target.value)}
                placeholder="例: Nakkar"
                className="rounded-full bg-background"
              />
            </div>

            <div className="space-y-1.5">
              <Label>画像ファイル</Label>
              <div className="flex items-center gap-3">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => emojiInputRef.current?.click()}
                  className="rounded-full border-dashed"
                >
                  画像を選択
                </Button>
                <input
                  ref={emojiInputRef}
                  type="file"
                  accept="image/png, image/jpeg, image/gif, image/webp"
                  hidden
                  onChange={onPickEmojiFile}
                />
                {emojiPreview && (
                  <div className="flex h-10 w-10 items-center justify-center overflow-hidden rounded-xl border border-border/40 bg-muted">
                    <img src={emojiPreview} alt="Preview" className="h-full w-full object-contain" />
                  </div>
                )}
              </div>
            </div>
          </div>

          <Button
            onClick={handleUploadCustomEmoji}
            disabled={isEmojiUploading || !emojiName || !emojiFile}
            className="w-full rounded-full bg-gradient-primary font-bold shadow-soft"
          >
            {isEmojiUploading ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Upload className="mr-2 h-4 w-4" />
            )}
            絵文字をアップロードして登録
          </Button>
        </div>

        <div className="mt-6 space-y-2">
          <h3 className="text-xs font-bold text-muted-foreground">
            登録済みのカスタム絵文字（{customEmojis.length}個）
          </h3>

          {customEmojis.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">
              登録されているカスタム絵文字はありません。
            </p>
          ) : (
            <div className="grid max-h-60 grid-cols-2 gap-2 overflow-y-auto rounded-2xl border border-border/40 bg-background/30 p-1 sm:grid-cols-3 md:grid-cols-4">
              {customEmojis.map((emoji) => {
                const optimizedUrl = `https://res.cloudinary.com/${import.meta.env.VITE_CLOUDINARY_CLOUD_NAME}/image/upload/f_auto,q_auto,w_48,h_48,c_limit/${emoji.public_id}.${emoji.format}`;

                return (
                  <div
                    key={emoji.id}
                    className="flex items-center justify-between rounded-xl border border-border/40 bg-card p-2 shadow-sm"
                  >
                    <div className="flex min-w-0 items-center gap-2 overflow-hidden">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/20 bg-muted">
                        <img src={optimizedUrl} alt={emoji.name} className="h-full w-full object-contain" />
                      </div>
                      <span className="truncate font-mono text-xs text-foreground/80" title={emoji.name}>
                        {emoji.name}
                      </span>
                    </div>

                    {emoji.uploaded_by === user.id && (
                      <button
                        type="button"
                        onClick={() => handleDeleteCustomEmoji(emoji.id)}
                        className="rounded-md p-1 text-muted-foreground transition hover:bg-destructive/10 hover:text-destructive"
                        title="削除"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      </section>
      <section hidden={selectedSection?.id !== 'sharing'} aria-label="共有">
        <div className="rounded-2xl border border-border bg-card p-4 sm:p-6">
          <div className="flex items-center justify-between gap-4">
            <Label htmlFor="shared-account-display" className="text-base font-bold">共有</Label>
            <Switch id="shared-account-display" checked={sharedDisplay} onCheckedChange={setSharedDisplay} />
          </div>
          <p className="mt-3 text-sm leading-relaxed text-muted-foreground">ブックマーク・通知をログインしている全てのアカウントに共有します</p>
        </div>
      </section>
      <section hidden={selectedSection?.id !== 'appearance'} aria-label={SETTINGS_SECTIONS.find(section => section.id === 'appearance')!.label}>

      <div className="rounded-3xl border border-border/60 bg-card p-5 shadow-soft">
        <h2 className="font-display text-base font-bold">外観の設定</h2>
        <p className="mt-1 text-sm text-muted-foreground">LimeNoteの表示を切り替えます</p>

        <fieldset className="mt-5">
          <legend className="text-sm font-bold">色</legend>
          <div role="radiogroup" aria-label="テーマの色" className="mt-4 grid grid-cols-4 gap-2 sm:grid-cols-7">
            {ACCENT_COLORS.map(color=><label key={color.id} title={color.label} className="flex cursor-pointer flex-col items-center gap-2 text-xs">
              <input type="radio" name="accent-color" className="peer sr-only" value={color.id} checked={accentColor===color.id} onChange={()=>setAccentColor(color.id)}/>
              <span className="flex h-9 w-9 items-center justify-center rounded-full peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-background sm:h-12 sm:w-12" style={{backgroundColor:color.color,color:color.id==='yellow'?'#171717':'white'}}>{accentColor===color.id&&<Check className="h-6 w-6" aria-hidden="true"/>}</span>
              <span className="sr-only">{color.label}</span>
            </label>)}
          </div>
        </fieldset>
        <h3 className="mt-6 text-sm font-bold">背景</h3>
        <div className="mt-4 grid grid-cols-3 gap-2 rounded-2xl bg-muted p-1">
          <button
            onClick={() => setTheme('light')}
            className={`flex items-center justify-center gap-2 rounded-xl py-2 text-sm font-bold transition ${
              theme === 'light' ? 'bg-background text-primary shadow-sm' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <Sun className="h-4 w-4" /> ライト
          </button>
          <button
            onClick={() => setTheme('dark')}
            className={`flex items-center justify-center gap-2 rounded-xl py-2 text-sm font-bold transition ${
              theme === 'dark' ? 'bg-background text-primary shadow-sm' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <Moon className="h-4 w-4" /> ダーク
          </button>
          <button
            onClick={() => setTheme('system')}
            className={`flex items-center justify-center gap-2 rounded-xl py-2 text-sm font-bold transition ${
              theme === 'system' ? 'bg-background text-primary shadow-sm' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <Monitor className="h-4 w-4" /> システム
          </button>
        </div>
      </div>

      </section>
      <section hidden={selectedSection?.id !== 'effects'} aria-label={SETTINGS_SECTIONS.find(section => section.id === 'effects')!.label}>

      <div className="rounded-3xl border border-border/60 bg-card p-5 shadow-soft">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-primary" />
          <h2 className="font-display text-base font-bold">エフェクト設定</h2>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">謎機能 ※空白にして更新すると消せる</p>

        <div className="mt-4 space-y-4">
          <div className="flex items-center gap-3">
            <div className="flex-1 space-y-1.5">
              <Label htmlFor="emojiEffect">降らせる文字</Label>
              <div className="relative">
                <Input
                  id="emojiEffect"
                  value={emojiEffect}
                  onChange={(e) => setEmojiEffect(e.target.value)}
                  placeholder="絵文字を入力..."
                  className="rounded-full bg-background pr-10"
                />
                {emojiEffect && (
                  <button
                    type="button"
                    onClick={() => setEmojiEffect('')}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground hover:text-foreground"
                  >
                    クリア
                  </button>
                )}
              </div>
            </div>

            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-border/40 bg-muted text-2xl shadow-inner">
              {emojiEffect ? Array.from(emojiEffect)[0] : '？'}
            </div>
          </div>

          <Button
            onClick={updateEmojiOnly}
            disabled={isPending}
            variant="secondary"
            className="w-full rounded-full font-bold shadow-sm"
          >
            {isPending ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Check className="mr-2 h-4 w-4" />
            )}
            エフェクトを更新
          </Button>
          <Button type="button" variant={snowEnabled ? 'outline' : 'default'} aria-pressed={snowEnabled} onClick={() => setSnowEffect(!snowEnabled)}>
            {snowEnabled ? '解除' : '雪'}
          </Button>
          {user && <AvatarDecorationSettings key={user.id} user={user} onSave={decoration => mutateAsync({avatarDecoration: decoration})}/>}
        </div>
      </div>

      </section>
      <section hidden={selectedSection?.id !== 'pro'} aria-label={SETTINGS_SECTIONS.find(section => section.id === 'pro')!.label}>

      <div className="rounded-3xl border border-border/60 bg-card p-5 shadow-soft">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-border/60 bg-background text-primary shadow-sm">
            <Crown className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-display text-base font-bold">LimePro</h2>
              <span
                className={`rounded-full px-2.5 py-1 text-xs font-bold ${
                  hasLimePro ? 'bg-primary-soft text-primary' : 'bg-muted text-muted-foreground'
                }`}
              >
                {hasLimePro ? '有効' : '未加入'}
              </span>
            </div>
            <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
              開発者向けの機能です。ONにすると挙動が不安定になる場合がございますのでご注意ください。
            </p>
          </div>
        </div>

        <Button
          onClick={handleDummyLimeProPurchase}
          disabled={isLimeProPurchasing}
          variant={hasLimePro ? 'outline' : 'default'}
          className={`mt-5 w-full rounded-full py-6 font-bold shadow-sm ${
            hasLimePro
              ? 'border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive'
              : 'bg-gradient-primary hover:shadow-pop'
          }`}
        >
          {isLimeProPurchasing ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : hasLimePro ? (
            <Check className="mr-2 h-4 w-4" />
          ) : (
            <CreditCard className="mr-2 h-4 w-4" />
          )}
          {isLimeProPurchasing
            ? '処理中...'
            : hasLimePro
              ? 'LimeProを無効化'
              : 'LimeProを有効化'}
        </Button>
      </div>

      </section>
      <section hidden={selectedSection?.id !== 'notifications'} aria-label={SETTINGS_SECTIONS.find(section => section.id === 'notifications')!.label}>
      <NotificationSettings />
      </section>
      <section hidden={selectedSection?.id !== 'background'} aria-label={SETTINGS_SECTIONS.find(section => section.id === 'background')!.label}>

      <div className="rounded-3xl border border-border/60 bg-card p-5 shadow-soft">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-border/60 bg-background text-primary shadow-sm">
            <ImagePlus className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-base font-bold">背景</h2>
            <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
              タイムラインに表示する背景画像を設定できます。
            </p>
          </div>
        </div>

        <div className="mt-4 overflow-hidden rounded-3xl border border-border/60 bg-muted">
          <div
            className="relative flex h-44 items-center justify-center bg-gradient-cream bg-cover bg-center sm:h-56"
            style={timelineBackgroundUrl ? { backgroundImage: `url(${timelineBackgroundUrl})` } : undefined}
          >
            {timelineBackgroundUrl && (
              <div className="absolute inset-0 bg-background/10 backdrop-blur-md" />
            )}
            <div className="relative z-10 rounded-full border border-border/60 bg-card/70 px-4 py-2 text-xs font-bold text-foreground shadow-soft backdrop-blur-md">
              {isTimelineBackgroundLoading
                ? '背景設定を確認中...'
                : timelineBackgroundUrl
                  ? '現在の背景プレビュー'
                  : '背景未設定'}
            </div>
          </div>
        </div>

        <input
          ref={timelineBackgroundRef}
          type="file"
          accept="image/*"
          hidden
          onChange={handleTimelineBackgroundUpload}
        />

        <div className="mt-4 flex flex-wrap gap-2">
          <Button
            type="button"
            onClick={() => timelineBackgroundRef.current?.click()}
            disabled={isTimelineBackgroundUploading || isTimelineBackgroundLoading}
            className="rounded-full bg-gradient-primary font-bold shadow-soft hover:shadow-pop"
          >
            {isTimelineBackgroundUploading ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Upload className="mr-2 h-4 w-4" />
            )}
            {timelineBackgroundUrl ? '背景を変更' : '背景をアップロード'}
          </Button>

          {timelineBackgroundUrl && (
            <Button
              type="button"
              variant="outline"
              onClick={handleRemoveTimelineBackground}
              disabled={isTimelineBackgroundUploading || isTimelineBackgroundLoading}
              className="rounded-full border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              <Trash2 className="mr-2 h-4 w-4" />
              背景を削除
            </Button>
          )}
        </div>
      </div>

      </section>
      <section hidden={selectedSection?.id !== 'companion'} aria-label="キャラクター">
      <CompanionSettings userId={user.id} />
      </section>
      <section hidden={selectedSection?.id !== 'account'} aria-label="アカウント">

      <div className="rounded-3xl border border-border/60 bg-card p-5 shadow-soft">
        <h2 className="font-display text-base font-bold">アカウント</h2>
        <div className="mt-4">
          <Button variant="outline" className="rounded-full" onClick={()=>{setExportOpen(true);setExportPassword('');setExportError('');setExportStatus('');}}>
            <Download className="mr-2 h-4 w-4" />データをエクスポート
          </Button>
        </div>
        <Button
          disabled={exportBusy}
          variant="outline"
          className="mt-4 rounded-full border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
          onClick={async () => {
            try { await logout(); toast.success('ログアウトしました'); navigate('/auth'); }
            catch { toast.error('ログアウトに失敗しました'); }
          }}
        >
          <LogOut className="mr-1.5 h-4 w-4" /> ログアウト
        </Button>
      </div>
      </section>
      </div>
      <Dialog open={exportOpen} onOpenChange={open=>{if(!exportBusy){setExportOpen(open);setExportPassword('');}}}>
        <DialogContent className="sm:max-w-md" onInteractOutside={event=>{if(exportBusy)event.preventDefault();}} onEscapeKeyDown={event=>{if(exportBusy)event.preventDefault();}}>
          <DialogHeader><DialogTitle>データをエクスポート</DialogTitle><DialogDescription>
          </DialogDescription></DialogHeader>
          <form onSubmit={event=>{event.preventDefault();void startExport();}} className="space-y-4">
            <div className="space-y-2"><Label htmlFor="export-password">パスワードを入力してください</Label>
              <Input id="export-password" type="password" autoComplete="current-password" value={exportPassword} onChange={event=>setExportPassword(event.target.value)} disabled={exportBusy} required />
            </div>
            {exportStatus&&<p role="status" aria-live="polite" className="text-sm text-muted-foreground">{exportStatus}</p>}
            {exportError&&<p role="alert" className="text-sm text-destructive">{exportError}</p>}
            <Button type="submit" disabled={exportBusy||!exportPassword} className="w-full rounded-full">{exportBusy?<Loader2 className="mr-2 h-4 w-4 animate-spin"/>:<Download className="mr-2 h-4 w-4"/>}{exportBusy?'保存中…':'確認してダウンロード'}</Button>
          </form>
        </DialogContent>
      </Dialog>

    </div>
  );
}


 function ExternalFollowImport({userId,disabled=false,onBusyChange}:{userId:string;disabled?:boolean;onBusyChange?:(busy:boolean)=>void}){
 const id=useId(),client=useQueryClient();
 const [twitter,setTwitter]=useState(''),[bluesky,setBluesky]=useState(''),[busy,setBusy]=useState(false);
 const [removing,setRemoving]=useState(false);
 const count=useQuery({queryKey:['external-follow-import-count',userId],queryFn:({signal})=>importedFollowCount(userId,signal),staleTime:30000,refetchOnWindowFocus:false});
 const [progress,setProgress]=useState(''),[results,setResults]=useState<Array<{provider:string;message:string}>>([]);
 const running=useRef<AbortController|null>(null);
 useEffect(()=>{
  setTwitter('');setBluesky('');setProgress('');setResults([]);setBusy(false);setRemoving(false);onBusyChange?.(false);
  return()=>{running.current?.abort();running.current=null;onBusyChange?.(false);};
 },[userId]);
 const start=async(event:React.FormEvent)=>{
  event.preventDefault();if(running.current||disabled||!twitter.trim()&&!bluesky.trim())return;
  const controller=new AbortController();running.current=controller;setBusy(true);onBusyChange?.(true);setResults([]);
  setExternalAccountOwner(userId);
  try{
   for(const [provider,input,label] of [['bluesky',bluesky,'Bluesky'],['x',twitter,'Twitter']] as const){
    if(!input.trim()||controller.signal.aborted)continue;
    let count=0;setProgress(`${label}を取得中…`);
    try{
     const result=await importPublicFollows(provider,input,userId,{signal:controller.signal,onProgress:added=>{count=added;if(running.current===controller)setProgress(`${label}：${added}件追加`);}});
     if(running.current===controller)setResults(previous=>[...previous,{provider:label,message:result.added?`${result.added}件追加しました`:'新しいフォローはありません'}]);
    }catch{
     if(running.current!==controller)break;
     if(count)setResults(previous=>[...previous,{provider:label,message:`${count}件追加しました`}]);
    }
   }
  }finally{
   if(running.current===controller){running.current=null;setBusy(false);setProgress('');onBusyChange?.(false);void client.invalidateQueries({queryKey:['feed']});void client.invalidateQueries({queryKey:['follow-stats']});void client.invalidateQueries({queryKey:['following']});void client.invalidateQueries({queryKey:['external-follow-import-count',userId]});}
  }
 };
 const remove=async()=>{
  if(running.current||disabled||!count.data)return;
  const controller=new AbortController();running.current=controller;setRemoving(true);setResults([]);setProgress('引き継いだフォローを削除中…');onBusyChange?.(true);setExternalAccountOwner(userId);
  try{const result=await removeImportedFollows(userId,controller.signal);await client.cancelQueries({queryKey:['external-follow-import-count',userId]});client.setQueryData(['external-follow-import-count',userId],0);if(running.current===controller)setResults([{provider:'引き継ぎ',message:`${result.removed}件のフォローを削除しました`+(result.refreshFailed?'。一覧を更新してください':'')}]);}
  catch{/* Keep the action available without displaying errors on this page. */}
  finally{if(running.current===controller){running.current=null;setRemoving(false);setProgress('');onBusyChange?.(false);void client.invalidateQueries({queryKey:['external-follow-import-count',userId]});void client.invalidateQueries({queryKey:['feed']});void client.invalidateQueries({queryKey:['follow-stats']});void client.invalidateQueries({queryKey:['following']});}}
 };
 return <form onSubmit={start} data-lime-follow-import className="mt-5 space-y-3 overflow-hidden rounded-2xl border border-border/60 p-4">
  <div className="grid gap-3 sm:grid-cols-2">
   <div className="min-w-0 space-y-1"><Label htmlFor={id+'-twitter'}>TwitterのID</Label><Input id={id+'-twitter'} value={twitter} onChange={event=>setTwitter(event.target.value)} placeholder="@nakkar7" autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={busy||removing||disabled}/></div>
   <div className="min-w-0 space-y-1"><Label htmlFor={id+'-bluesky'}>BlueskyのID</Label><Input id={id+'-bluesky'} value={bluesky} onChange={event=>setBluesky(event.target.value)} placeholder="@nakkar7.bsky.social" autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={busy||removing||disabled}/></div>
  </div>
  <div className="flex flex-wrap items-center gap-2"><Button type="submit" className="h-auto min-h-10 max-w-full whitespace-normal rounded-full text-center leading-snug" disabled={busy||removing||disabled||!twitter.trim()&&!bluesky.trim()}>{busy?'引き継ぎ中…':'フォロー中のアカウントを引き継ぐ！'}</Button>{!!count.data&&<Button type="button" variant="outline" aria-label="引き継いだフォローを削除" className="rounded-full text-destructive" disabled={busy||removing||disabled} onClick={()=>void remove()}>{removing?'削除中…':'削除'}</Button>}{(busy||removing)&&<button type="button" className="text-sm text-muted-foreground" onClick={()=>running.current?.abort()}>中止</button>}</div>
  {progress&&<p role="status" className="text-sm text-muted-foreground">{progress}</p>}
  {results.map(result=><p key={result.provider} role="status" className="text-sm text-muted-foreground">{result.provider}：{result.message}</p>)}
 </form>;
}


 function AvatarDecorationSettings({user,onSave}: {user: Pick<User,'id'|'avatarUrl'|'displayName'>; onSave: (value: AvatarDecoration | null) => Promise<unknown>}) {
  const saved = useAvatarDecoration(user.id, user.avatarUrl || '');
  const [editorOpen, setEditorOpen] = useState(false);
  const [draft, setDraft] = useState<AvatarDecoration | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const preview = (decoration: AvatarDecoration | null, size = 'h-20 w-20 sm:h-24 sm:w-24') => <Avatar decoration={decoration} className={size}>
    <AvatarImage src={user.avatarUrl} alt={user.displayName} className="object-cover"/>
    <AvatarFallback>{user.displayName.slice(0,1)}</AvatarFallback>
  </Avatar>;
  const save = async (decoration: AvatarDecoration | null) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await onSave(decoration);
      setAvatarDecorationSnapshot(user.id, decoration);
      setEditorOpen(false);
    } catch { setError('デコレーションを保存できませんでした。もう一度お試しください。'); }
    finally { setBusy(false); }
  };
  return <div className="pt-4">
    <div className="mb-4 flex items-center justify-between gap-3">
      <h3 className="text-sm font-semibold">デコレーション</h3>
      {saved && <Button type="button" variant="ghost" disabled={busy} onClick={() => void save(null)}>解除</Button>}
    </div>
    <div className="grid grid-cols-2 gap-3 sm:gap-4" aria-label="デコレーション一覧">
      {AVATAR_DECORATIONS.map(item => <button type="button" key={item.type} aria-label={item.label} aria-pressed={saved?.type === item.type} disabled={busy}
        onClick={() => {setError('');setDraft(saved?.type === item.type ? {...saved} : parseAvatarDecoration(item.type));setEditorOpen(true);}}
        className={cn('flex min-h-[170px] flex-col items-center gap-10 rounded-2xl border-2 bg-background px-3 pb-8 pt-5 transition-colors hover:border-primary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 sm:min-h-[210px] sm:gap-12 sm:pb-10 sm:pt-6',saved?.type === item.type ? 'border-primary' : 'border-border')}>
        <span aria-hidden="true" className="text-xl">{item.symbol}</span>
        {preview(saved?.type === item.type ? saved : parseAvatarDecoration(item.type))}
      </button>)}
    </div>
    {error && !editorOpen && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
    <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
      <DialogContent className="avatar-decoration-editor max-h-[90dvh] w-[calc(100vw-24px)] max-w-[480px] overflow-y-auto rounded-3xl p-0">
        <DialogHeader className="avatar-decoration-heading px-6 py-5 text-left"><DialogTitle><span className="sr-only">デコレーションの編集</span></DialogTitle><DialogDescription className="sr-only">角度・位置・反転を調整して付けます</DialogDescription></DialogHeader>
        {draft && <>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="flex justify-center px-6 pb-6 pt-10">{preview(draft,'h-24 w-24 sm:h-28 sm:w-28')}</div>
          <div className="space-y-4 px-6 pb-6">
            {([{key:'angle',label:'角度',min:-180,max:180},{key:'x',label:'X 位置',min:-100,max:100},{key:'y',label:'Y 位置',min:-100,max:100}] as const).map(control => <label key={control.key} className="block space-y-2 text-sm font-medium">
              <span>{control.label}</span>
              <span className="flex min-h-12 items-center rounded-xl border border-border px-4"><input type="range" aria-label={control.label} min={control.min} max={control.max} step="1" value={draft[control.key]} className="w-full accent-primary" onChange={event => setDraft({...draft,[control.key]:Number(event.target.value)})}/></span>
            </label>)}
            <label className="flex cursor-pointer items-center gap-3 text-sm font-medium"><input type="checkbox" role="switch" aria-label="反転" checked={draft.flip} onChange={event => setDraft({...draft,flip:event.target.checked})} className="peer sr-only"/><span aria-hidden="true" className="relative h-6 w-11 rounded-full bg-muted transition-colors after:absolute after:left-1 after:top-1 after:h-4 after:w-4 after:rounded-full after:bg-muted-foreground after:transition-transform peer-checked:bg-primary/40 peer-checked:after:translate-x-5 peer-checked:after:bg-primary peer-focus-visible:ring-2 peer-focus-visible:ring-ring"/>反転</label>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          </div>
          </div>
          <div className="avatar-decoration-footer flex shrink-0 justify-center border-t border-border px-6 py-4"><Button type="button" disabled={busy} onClick={() => void save(draft)} className="min-w-32 rounded-full">{busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin"/> : <Check className="mr-2 h-4 w-4"/>}付ける</Button></div>
        </>}
      </DialogContent>
    </Dialog>
  </div>;
}
