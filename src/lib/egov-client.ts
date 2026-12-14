/**
 * e-Gov 法令API v2 クライアント
 * https://laws.e-gov.go.jp/api/2/swagger-ui
 *
 * takurot版を参考にレート制限を実装
 */

import { lawDataCache, lawSearchCache } from './cache.js';
import type { EgovLawSearchResult, EgovLawData, EgovNode } from './types.js';
import { parseLawXml, lawInfoFromXml } from './egov-xml.js';
import { resolveLawName } from './law-registry.js';
import { searchLawsByTitle } from './egov-text-search.js';
import { extractLawTitle } from './egov-parser.js';

const EGOV_API_BASE = 'https://laws.e-gov.go.jp/api/2';
const MIN_REQUEST_INTERVAL_MS = 200; // 5 req/sec (takurot版参考)

let lastRequestTime = 0;

/** レート制限: 前回リクエストから最低200ms空ける */
async function rateLimit(): Promise<void> {
  const now = Date.now();
  const elapsed = now - lastRequestTime;
  if (elapsed < MIN_REQUEST_INTERVAL_MS) {
    await new Promise(resolve => setTimeout(resolve, MIN_REQUEST_INTERVAL_MS - elapsed));
  }
  lastRequestTime = Date.now();
}

/**
 * 法令名またはlaw_idから法令全文を取得
 */
/** 法令名を比較用に正規化する（全角/半角・記号・空白を落として緩く比較する） */
function normalizeLawTitle(s: string | undefined | null): string {
  if (!s) return '';
  return s
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[\s、，,。．・「」『』（）()【】［］\[\]]/g, '')
    .toLowerCase();
}

/**
 * 検索結果が要求された法令名と一致するか確認する。
 * e-Gov のキーワード検索は関連度の低い結果（明治期の太政官布告など）を返すことがあり、
 * 上位1件を盲目的に採用すると、まったく無関係な法令の条文をエラーなしで返してしまう。
 */
function matchesRequestedLaw(
  requestedName: string | undefined,
  result: EgovLawSearchResult
): boolean {
  const title =
    result.current_revision_info?.law_title ?? result.revision_info?.law_title;
  if (!title || !requestedName) return false;
  const a = normalizeLawTitle(requestedName);
  const b = normalizeLawTitle(title);
  if (!a || !b) return false;
  return a.includes(b) || b.includes(a);
}

export async function fetchLawData(lawNameOrId: string): Promise<{
  data: EgovLawData;
  lawId: string;
  lawTitle: string;
}> {
  // law_idを解決
  let lawId: string;
  const { name, lawId: resolvedId } = resolveLawName(lawNameOrId);

  if (resolvedId) {
    lawId = resolvedId;
  } else if (/^\d{3}[A-Z][A-Z0-9]{11}$/.test(lawNameOrId)) {
    // e-Gov law_id形式（例: 322AC0000000049）ならそのまま使用
    lawId = lawNameOrId;
  } else {
    // 名前で検索してlaw_idを取得
    // e-Gov の検索は完全一致ベースの順位付けを保証しないため、上位5件を取得して
    // タイトルの包含一致で絞る。一致しなければ候補を示してエラーにする。
    const results = await searchLaws(name, 5);
    if (results.length === 0) {
      throw new Error(`法令が見つかりません: "${name}"`);
    }
    const matched = results.find((r) => matchesRequestedLaw(name, r));
    if (!matched) {
      const previews = results
        .slice(0, 3)
        .map(
          (r) =>
            r.current_revision_info?.law_title ??
            r.revision_info?.law_title ??
            r.law_info.law_id
        )
        .join('; ');
      throw new Error(
        `法令名 "${name}" に一致する法令が見つかりませんでした。` +
          `e-Gov 検索結果上位: ${previews}. ` +
          `正式名称または law_id を直接指定してください。`
      );
    }
    lawId = matched.law_info.law_id;
  }

  // キャッシュチェック
  const cached = lawDataCache.get(lawId);
  if (cached) {
    const data = JSON.parse(cached) as EgovLawData;
    return { data, lawId, lawTitle: extractLawTitle(data) };
  }

  // e-Gov API v2 から取得
  await rateLimit();
  // response_format=json を明示する。付けないと、Accept: application/json でも XML が返ることがある
  // （2026-12-14 地方税法。gzip で取ったときだけ XML になった。e-Gov 側のキャッシュの違いとみられる）
  const url = `${EGOV_API_BASE}/law_data/${lawId}?response_format=json`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);

  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'labor-law-mcp/0.2.0 (MCP server for Japanese labor law)',
      },
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`e-Gov API タイムアウト (law_id: ${lawId})`);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }

  let data: EgovLawData;
  if (res.ok) {
    data = lawDataFromBody(await res.text(), lawId);
  } else if (res.status === 404) {
    // /law_data が特定の法令だけ 404 を返すことがある（2026-12-14 法人税法施行令・健康保険法など）。XML 版・現行版の版IDで取り直す
    data = await fetchLawDataFallback(lawId);
  } else {
    throw new Error(`e-Gov API エラー: ${res.status} ${res.statusText}`);
  }

  // キャッシュに保存
  lawDataCache.set(lawId, JSON.stringify(data));

  return { data, lawId, lawTitle: extractLawTitle(data) };
}

/**
 * /law_data の本文を EgovLawData にする。JSON のはずだが XML が返ってきたときも読む。
 */
function lawDataFromBody(body: string, lawId: string): EgovLawData {
  const head = body.trimStart();
  let data: EgovLawData;
  if (head.startsWith('{')) {
    try {
      data = JSON.parse(head) as EgovLawData;
    } catch {
      throw new Error('e-Gov APIのレスポンスが不正なJSONです');
    }
  } else if (/^<(\?xml|law_data_response|Law)[\s>]/.test(head)) {
    // e-Gov の障害時に HTML のお知らせが返ることがある（2026-12-14 に一時的に見た）。法令XMLの根だけを XML として読む
    data = lawDataFromXml(head, lawId);
  } else {
    throw new Error(`e-Gov API の応答を読めません (law_id: ${lawId})`);
  }
  if (data?.law_full_text?.tag !== 'Law') {
    throw new Error('e-Gov APIのレスポンス形式が不正です');
  }
  return data;
}

/**
 * 法令XMLを EgovLawData にする。/law_file/xml の <Law> そのものと、
 * /law_data の XML 版 <law_data_response>（中の law_full_text に <Law>）の両方を受け付ける。
 */
function lawDataFromXml(xml: string, lawId: string): EgovLawData {
  const root = parseLawXml(xml);
  let law: EgovNode | undefined = root.tag === 'Law' ? root : undefined;
  if (!law && root.tag === 'law_data_response') {
    const full = root.children?.find((c): c is EgovNode => typeof c !== 'string' && c.tag === 'law_full_text');
    law = full?.children?.find((c): c is EgovNode => typeof c !== 'string' && c.tag === 'Law');
  }
  if (!law) throw new Error(`e-Gov の法令XMLの形が想定と違います（根が <${root.tag}>）`);
  return { law_info: lawInfoFromXml(law, lawId), law_full_text: law };
}

/**
 * /law_data の取得（元の取り方と同じタイムアウト・ヘッダー）。応答をそのまま返す。
 */
async function fetchForLawData(url: string, lawId: string): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);

  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'labor-law-mcp/0.2.0 (MCP server for Japanese labor law)',
      },
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`e-Gov API タイムアウト (law_id: ${lawId})`);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
  return res;
}

/**
 * /law_data が 404 のときの取り直し。どれも 404（または現行版が見当たらない）なら法令が無いものとして扱う。
 * 404 以外の失敗は「無い」とせず、e-Gov のエラーとして返す。
 * 1. 同じ法令の XML 版（/law_file/xml）。2026-12-14 法人税法施行令は JSON だけ 404 で XML は取れた
 * 2. 版の一覧（/law_revisions）から現行版の版IDを探し、版IDで取る。
 *    2026-12-14 健康保険法・船員保険法は、既定の版だけ JSON も XML も 404 で、版IDを指定すると取れた
 */
async function fetchLawDataFallback(lawId: string): Promise<EgovLawData> {
  await rateLimit();
  const xmlRes = await fetchForLawData(`${EGOV_API_BASE}/law_file/xml/${lawId}`, lawId);
  if (xmlRes.ok) return lawDataFromXml(await xmlRes.text(), lawId);
  if (xmlRes.status !== 404) throw new Error(`e-Gov API エラー: ${xmlRes.status} ${xmlRes.statusText}`);

  await rateLimit();
  const revRes = await fetchForLawData(`${EGOV_API_BASE}/law_revisions/${lawId}`, lawId);
  if (revRes.status === 404) throw new Error(`法令が見つかりません (law_id: ${lawId})`);
  if (!revRes.ok) throw new Error(`e-Gov API エラー: ${revRes.status} ${revRes.statusText}`);
  let revs: { revisions?: { law_revision_id?: string; current_revision_status?: string }[] };
  try {
    revs = await revRes.json();
  } catch {
    throw new Error('e-Gov APIのレスポンスが不正なJSONです（law_revisions）');
  }
  if (!Array.isArray(revs?.revisions)) throw new Error('e-Gov APIのレスポンス形式が不正です（law_revisions）');
  const current = revs.revisions.find((r) => r.current_revision_status === 'CurrentEnforced' && r.law_revision_id)?.law_revision_id;
  if (!current) throw new Error(`法令が見つかりません (law_id: ${lawId})`);

  await rateLimit();
  const byRev = await fetchForLawData(`${EGOV_API_BASE}/law_data/${encodeURIComponent(current)}?response_format=json`, lawId);
  if (byRev.ok) return lawDataFromBody(await byRev.text(), lawId);
  if (byRev.status !== 404) throw new Error(`e-Gov API エラー: ${byRev.status} ${byRev.statusText}`);
  await rateLimit();
  const byRevXml = await fetchForLawData(`${EGOV_API_BASE}/law_file/xml/${encodeURIComponent(current)}`, lawId);
  if (byRevXml.ok) return lawDataFromXml(await byRevXml.text(), lawId);
  if (byRevXml.status !== 404) throw new Error(`e-Gov API エラー: ${byRevXml.status} ${byRevXml.statusText}`);
  throw new Error(`法令が見つかりません (law_id: ${lawId})`);
}

/**
 * 法令をキーワードで検索
 */
export async function searchLaws(
  keyword: string,
  limit: number = 10,
  lawType?: string
): Promise<EgovLawSearchResult[]> {
  const cacheKey = `title:${keyword}|${limit}|${lawType ?? ''}`;
  const cached = lawSearchCache.get(cacheKey);
  if (cached) {
    return JSON.parse(cached);
  }

  // /laws には keyword という引数は無い。渡すと黙って無視され、明治の太政官布告から全件が返る
  // （2026-12-14 に判明）。法令名・略称の部分一致は law_title。関連の高い順への並べ替えと、
  // かなだけの言葉の読み検索は egov-text-search.ts（8本共通）が行う。
  let results = await searchLawsByTitle<EgovLawSearchResult>(keyword, { limit, lawType });

  // 略称（例: 措法）なら、正式名称で探した結果を先頭に足す。
  // 言葉どおりの結果も残すため、正式名称の分は枠の半分までにする。
  const { name } = resolveLawName(keyword);
  if (name && name !== keyword) {
    const own = results;
    const aliased = await searchLawsByTitle<EgovLawSearchResult>(name, { limit, lawType });
    const room = own.length > 0 ? Math.ceil(limit / 2) : limit;
    const head = aliased.slice(0, room);
    const seen = new Set(head.map((r) => r.law_info.law_id));
    const rest = own.filter((r) => !seen.has(r.law_info.law_id));
    const extra = aliased.slice(room).filter((r) => !rest.some((o) => o.law_info.law_id === r.law_info.law_id));
    results = [...head, ...rest, ...extra].slice(0, limit);
  }

  lawSearchCache.set(cacheKey, JSON.stringify(results));

  return results;
}

/**
 * e-Gov の法令ページURLを生成
 */
export function getEgovUrl(lawId: string): string {
  return `https://laws.e-gov.go.jp/law/${lawId}`;
}
