import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetchLawData } from '../../src/lib/egov-client.js';
import { lawDataCache, lawSearchCache } from '../../src/lib/cache.js';
import { LAW_ID_MAP } from '../../src/lib/law-registry.js';

// tax-law-mcp と同じ直し（2026-12-14）: law_data が404・XML のときも法令を取れる

const API = 'https://laws.e-gov.go.jp/api/2';

describe('fetchLawData — law_data が404・XML のとき', () => {
  beforeEach(() => { lawDataCache.clear(); lawSearchCache.clear(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('law_data に response_format=json を付け、404 なら law_file/xml で取り直す', async () => {
    const urls: string[] = [];
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<Law Era="Showa" Year="40" Num="097" LawType="CabinetOrder"><LawNum>昭和四十年政令第九十七号</LawNum><LawBody><LawTitle Kana="ほうじんぜいほうしこうれい">法人税法施行令</LawTitle>
    <MainProvision><Article Num="1"><ArticleTitle>第一条</ArticleTitle></Article></MainProvision></LawBody></Law>`;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/law_file/xml/')) return new Response(xml, { status: 200 });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));

    const result = await fetchLawData('340CO0000000097');

    expect(result.lawTitle).toBe('法人税法施行令');
    expect(urls).toEqual([
      `${API}/law_data/340CO0000000097?response_format=json`,
      `${API}/law_file/xml/340CO0000000097`,
    ]);
  });

  it('XML 版も 404 なら、版の一覧から現行版の版IDで取り直す（2026-12-14 健康保険法）', async () => {
    const urls: string[] = [];
    const revId = '211AC0000000070_20261001_507AC0000000087';
    const revisions = {
      law_info: { law_id: '211AC0000000070' },
      revisions: [
        { law_revision_id: '211AC0000000070_20280401_507AC0000000087', current_revision_status: 'UnEnforced' },
        { law_revision_id: revId, current_revision_status: 'CurrentEnforced' },
        { law_revision_id: '211AC0000000070_20260401_506AC0000000047', current_revision_status: 'PreviousEnforced' },
      ],
    };
    const json = {
      law_info: { law_id: '211AC0000000070' },
      revision_info: { law_title: '健康保険法' },
      law_full_text: { tag: 'Law', attr: {}, children: [{ tag: 'LawBody', attr: {}, children: [{ tag: 'LawTitle', attr: {}, children: ['健康保険法'] }] }] },
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/law_revisions/')) return new Response(JSON.stringify(revisions), { status: 200 });
      if (url.includes(`/law_data/${revId}`)) return new Response(JSON.stringify(json), { status: 200 });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));

    const result = await fetchLawData('211AC0000000070');

    expect(result.lawTitle).toBe('健康保険法');
    expect(urls).toEqual([
      `${API}/law_data/211AC0000000070?response_format=json`,
      `${API}/law_file/xml/211AC0000000070`,
      `${API}/law_revisions/211AC0000000070`,
      `${API}/law_data/${revId}?response_format=json`,
    ]);
  });

  it('どれも 404 なら「法令が見つかりません」', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      urls.push(String(input));
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));
    await expect(fetchLawData('999ZZ0000000000')).rejects.toThrow('法令が見つかりません (law_id: 999ZZ0000000000)');
    expect(urls).toEqual([
      `${API}/law_data/999ZZ0000000000?response_format=json`,
      `${API}/law_file/xml/999ZZ0000000000`,
      `${API}/law_revisions/999ZZ0000000000`,
    ]);
  });

  it('版IDの JSON も 404 なら、版IDの XML で取る', async () => {
    const urls: string[] = [];
    const revId = '314AC0000000073_20261001_507AC0000000087';
    const revisions = { revisions: [{ law_revision_id: revId, current_revision_status: 'CurrentEnforced' }] };
    const xml = `<Law Era="Showa" LawType="Act"><LawNum>昭和十四年法律第七十三号</LawNum><LawBody><LawTitle>船員保険法</LawTitle></LawBody></Law>`;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/law_revisions/')) return new Response(JSON.stringify(revisions), { status: 200 });
      if (url.includes(`/law_file/xml/${revId}`)) return new Response(xml, { status: 200 });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));

    const result = await fetchLawData('314AC0000000073');

    expect(result.lawTitle).toBe('船員保険法');
    expect(result.lawId).toBe('314AC0000000073');
    expect(urls).toEqual([
      `${API}/law_data/314AC0000000073?response_format=json`,
      `${API}/law_file/xml/314AC0000000073`,
      `${API}/law_revisions/314AC0000000073`,
      `${API}/law_data/${revId}?response_format=json`,
      `${API}/law_file/xml/${revId}`,
    ]);
  });

  it('版の一覧に現行版が無ければ「法令が見つかりません」', async () => {
    const revisions = { revisions: [{ law_revision_id: '211AC0000000070_20280401_507AC0000000087', current_revision_status: 'UnEnforced' }] };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      if (String(input).includes('/law_revisions/')) return new Response(JSON.stringify(revisions), { status: 200 });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));
    await expect(fetchLawData('211AC0000000070')).rejects.toThrow('法令が見つかりません (law_id: 211AC0000000070)');
  });

  it.each([
    ['版の一覧が 500', '/law_revisions/', () => new Response('err', { status: 500, statusText: 'Internal Server Error' }), 'e-Gov API エラー: 500'],
    ['版の一覧の形が違う', '/law_revisions/', () => new Response('{"revisions": null}', { status: 200 }), '形式が不正'],
    ['版の一覧が壊れた JSON', '/law_revisions/', () => new Response('{"revisions": [', { status: 200 }), '不正なJSON'],
  ])('%s なら「見つかりません」でなく e-Gov のエラーにする', async (_name, path, make, message) => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      if (String(input).includes(path)) return make();
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));
    const err = await fetchLawData('211AC0000000070').then(() => null, (e: Error) => e);
    expect(err?.message).toContain(message);
    expect(err?.message).not.toContain('見つかりません');
  });

  it('版IDの law_data が 500 なら、XML に進まず e-Gov のエラーにする', async () => {
    const urls: string[] = [];
    const revId = '211AC0000000070_20261001_507AC0000000087';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/law_revisions/')) {
        return new Response(JSON.stringify({ revisions: [{ law_revision_id: revId, current_revision_status: 'CurrentEnforced' }] }), { status: 200 });
      }
      if (url.includes(`/law_data/${revId}`)) return new Response('err', { status: 500, statusText: 'Internal Server Error' });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));
    await expect(fetchLawData('211AC0000000070')).rejects.toThrow('e-Gov API エラー: 500');
    expect(urls).toHaveLength(4);
  });

  it('law_data が 200 でも本文の形が違えばエラーにする', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"law_full_text":{"tag":"Error","attr":{},"children":[]}}', { status: 200 })));
    await expect(fetchLawData('340AC0000000033')).rejects.toThrow('レスポンス形式が不正');
  });

  it('law_file/xml が 404 以外のエラーなら、取り直さずにエラーにする', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/law_file/xml/')) return new Response('err', { status: 500, statusText: 'Internal Server Error' });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));
    await expect(fetchLawData('211AC0000000070')).rejects.toThrow('e-Gov API エラー: 500');
    expect(urls).toHaveLength(2);
  });

  it('law_data が XML（law_data_response）を返しても読む（2026-12-14 地方税法）', async () => {
    const xml = `<law_data_response><attached_files_info/><law_info><law_id>325AC0000000226</law_id></law_info>
<law_full_text><Law Era="Showa" LawType="Act"><LawNum>昭和二十五年法律第二百二十六号</LawNum><LawBody><LawTitle>地方税法</LawTitle></LawBody></Law></law_full_text></law_data_response>`;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(xml, { status: 200 })));
    const result = await fetchLawData('325AC0000000226');
    expect(result.lawTitle).toBe('地方税法');
  });

  it('e-Gov が HTML のお知らせを返したら、XML として読まずに分かるエラーにする', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<!DOCTYPE html><html><head><title>メンテナンス中</title></head><body></body></html>', { status: 200 })));
    await expect(fetchLawData('340AC0000000033')).rejects.toThrow('e-Gov API の応答を読めません (law_id: 340AC0000000033)');
  });

  it('実 e-Gov から、登録済みの法令と、law_data が404の法人税法施行令・健康保険法を取れる', async () => {
    const [name] = Object.entries(LAW_ID_MAP)[0];
    expect((await fetchLawData(name)).lawTitle).toBeTruthy();
    expect((await fetchLawData('340CO0000000097')).lawTitle).toBe('法人税法施行令');
    expect((await fetchLawData('211AC0000000070')).lawTitle).toBe('健康保険法');
  }, 90000);
});
