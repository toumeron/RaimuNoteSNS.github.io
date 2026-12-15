

// trend-categories
type TrendCategory = 'スポーツ' | 'エンターテインメント';

// Use explicit source categories first, then the topic and related headlines.
// Unknown topics stay unclassified instead of leaking into either category.
const sports = /スポーツ|sports|野球|サッカー|バスケット|バスケ|テニス|卓球|ラグビー|バレー|ゴルフ|相撲|陸上|水泳|競馬|競輪|フィギュア|オリンピック|五輪|大谷翔平|ドジャース|ヤンキース|阪神|巨人|ソフトバンク|日本ハム|楽天イーグルス|西武|浦和レッズ|ヴィッセル|横浜マリノス|ワールドカップ|プレミアリーグ|チャンピオンズリーグ|首位打者|ホームラン|本塁打|\b(?:nba|mlb|nfl|nhl|fifa|uefa|f1|jリーグ)\b/i;

const entertainment = /エンタメ|エンターテ[イィ](?:ン)?メント|entertainment|芸能|音楽|映画|アニメ|漫画|マンガ|ゲーム|声優|俳優|女優|歌手|アイドル|ドラマ|テレビ|バラエティ|お笑い|コンサート|アルバム|シングル|新曲|ライブツアー|フェス|配信者|vtuber|ポケモン|任天堂|プレイステーション|プロセカ|初音ミク|ボーカロイド|乃木坂|櫻坂|日向坂|ジャニーズ|ホロライブ|にじさんじ|\b(?:akb48|bts|snow man|netflix|nintendo|playstation)\b/i;

function classifyTrendCategory(title: string, context = '', category = ''): TrendCategory | undefined {
  if (sports.test(category)) return 'スポーツ';
  if (entertainment.test(category)) return 'エンターテインメント';
  if (sports.test(title)) return 'スポーツ';
  if (entertainment.test(title)) return 'エンターテインメント';
  const sportHits = context.split(/[。\n]/).filter(line => sports.test(line)).length;
  const entertainmentHits = context.split(/[。\n]/).filter(line => entertainment.test(line)).length;
  if (sportHits > entertainmentHits) return 'スポーツ';
  if (entertainmentHits > sportHits) return 'エンターテインメント';
  return undefined;
}

function trendSearchVolume(value: string): number {
  const match = value.replace(/,/g, '').match(/^(\d+(?:\.\d+)?)\s*([KMB万億]?)/i);
  if (!match) return 0;
  const multiplier: Record<string, number> = {K: 1e3, M: 1e6, B: 1e9, 万: 1e4, 億: 1e8};
  return Number(match[1]) * (multiplier[match[2].toUpperCase()] ?? 1);
}
export { classifyTrendCategory,trendSearchVolume };
export const GOOGLE_TRENDS_URL = 'https://trends.google.com/trending/rss?geo=JP';
export type TrendItem = { title: string; traffic: string; context?: string; category?: string; categories?: string[] };

function decodeXml(value: string): string {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, code: string) => {
      const n = code[0].toLowerCase() === 'x' ? parseInt(code.slice(1), 16) : Number(code);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim();
}
const greetings = new Set(['こんにちは', 'こんにちわ', 'こんばんは', 'おはよう', 'おはようございます', 'おやすみ', 'おやすみなさい', 'ありがとう', 'ありがとうございます', 'hello', 'hi', 'good morning']);

export function parseGoogleTrends(xml: string, limit = 10): TrendItem[] {
  if (!/<rss\b/i.test(xml) || !/<channel\b/i.test(xml)) throw new Error('Invalid Google Trends RSS');
  const seen = new Set<string>();
  const items: Array<TrendItem & { volume: number; sourceIndex: number }> = [];
  for (const [sourceIndex, match] of [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].entries()) {
    const title = decodeXml(match[1].match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
    const traffic = decodeXml(match[1].match(/<ht:approx_traffic\b[^>]*>([\s\S]*?)<\/ht:approx_traffic>/i)?.[1] || '');
    const key = title.normalize('NFKC').toLowerCase().replace(/[\s!?！。、]+$/g, '').trim();
    const volume = trendSearchVolume(traffic);
    if (title.length < 2 || greetings.has(key) || seen.has(key) || volume <= 0) continue;
    seen.add(key);
    const context = [...match[1].matchAll(/<ht:news_item_title\b[^>]*>([\s\S]*?)<\/ht:news_item_title>/gi)].map(row => decodeXml(row[1])).join('\n');
    const category = classifyTrendCategory(title, context);
    items.push({ title, traffic, volume, sourceIndex, ...(context ? {context} : {}), ...(category ? {category} : {}) });
  }
  return items.sort((a, b) => b.volume - a.volume || a.sourceIndex - b.sourceIndex)
    .slice(0, limit).map(({ volume: _volume, sourceIndex: _index, ...item }) => item);
}

export const GOOGLE_TRENDING_URL = 'https://trends.google.com/trending?geo=JP&hours=24&hl=ja';

// The public Trending Now page includes the same 24-hour data it renders,
// including real search volumes and Google's category IDs (4: entertainment,
// 17: sports). Parse JSON only; never execute scripts from the source page.
export function parseGoogleTrendingPage(html: string): TrendItem[] {
  const match = html.match(/AF_initDataCallback\(\{key:\s*['"]ds:0['"][\s\S]*?data:\s*(\[[\s\S]*?\])\s*,\s*sideChannel:/);
  if (!match) throw new Error('Google Trending Now data is missing');
  const data: unknown = JSON.parse(match[1]);
  if (!Array.isArray(data) || !Array.isArray(data[1])) throw new Error('Invalid Google Trending Now data');
  const seen = new Set<string>();
  const items: TrendItem[] = [];
  for (const row of data[1]) {
    if (!Array.isArray(row) || typeof row[0] !== 'string' || row[2] !== 'JP' || !Number.isFinite(row[6]) || row[6] <= 0) continue;
    const title = row[0].trim();
    const key = title.normalize('NFKC').toLowerCase();
    if (title.length < 2 || greetings.has(key) || seen.has(key)) continue;
    seen.add(key);
    const categories = (Array.isArray(row[10]) ? row[10] : []).flatMap((id: unknown) => id === 4 ? ['エンターテインメント'] : id === 17 ? ['スポーツ'] : []);
    const context = (Array.isArray(row[9]) ? row[9] : []).filter((value: unknown): value is string => typeof value === 'string').slice(0, 24).join('\n');
    const category = categories[0] ?? classifyTrendCategory(title, context);
    items.push({title, traffic: `${row[6]}+`, ...(context ? {context} : {}), ...(category ? {category} : {}), ...(categories.length ? {categories} : {})});
  }
  if (!items.length) throw new Error('Google Trending Now returned no usable topics');
  return items.sort((a, b) => trendSearchVolume(b.traffic) - trendSearchVolume(a.traffic));
}
