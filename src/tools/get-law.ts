import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  getLawArticle,
  getLawToc,
  listSuppl,
  getSupplProvision,
} from '../lib/services/law-service.js';

export function registerGetLawTool(server: McpServer) {
  server.tool(
    'get_law',
    '日本の法令から特定の条文を取得する。e-Gov法令API v2を使用。略称にも対応（労基法→労働基準法、安衛法→労働安全衛生法 等）。',
    {
      law_name: z.string().describe(
        '法令名または略称。例: "労働基準法", "労働安全衛生法", "雇用保険法", "健康保険法", "労基法", "安衛法", "派遣法", "育介法"'
      ),
      article: z.string().optional().describe(
        '条文番号（format="toc"の場合は省略可）。例: "32", "36", "32の2", "第36条"'
      ),
      paragraph: z.number().optional().describe(
        '項番号（省略時は条文全体）。例: 1, 2'
      ),
      item: z.union([z.number(), z.string()]).optional().describe(
        '号番号（省略時は項全体）。例: 1, 2。枝番号の号は文字列で指定する（例: "3の2"）'
      ),
      subitem: z.string().optional().describe(
        '号の下のサブアイテム。item と併せて指定する。階層が深い場合は区切って並べる。' +
        '例: "イ", "ロ", "イ (1)", "イ-1-i"'
      ),
      supplementary: z.union([z.boolean(), z.string()]).optional().describe(
        '附則を対象にする。true または "制定" で制定時附則。' +
        '改正法の附則は法令番号で指定する。例: true, "制定", "平成29年法律第45号"'
      ),
      format: z.enum(['markdown', 'toc', 'suppl']).optional().describe(
        '出力形式。"markdown"=条文全文（デフォルト）, "toc"=目次のみ, "suppl"=附則の一覧'
      ),
    },
    async (args) => {
      try {
        if (args.format === 'suppl') {
          const result = await listSuppl({ lawName: args.law_name });
          const body = result.items.length === 0
            ? '（この法令に附則は収録されていません）'
            : result.items
                .map((i) => {
                  const label = i.amendLawNum ?? '（制定時附則）';
                  const ex = i.extract ? '（抄）' : '';
                  const arts = i.articleNums.length
                    ? `条: ${i.articleNums.join(', ')}`
                    : `条なし・項${i.paragraphCount}件`;
                  return `- ${label}${ex} — ${arts}`;
                })
                .join('\n');
          return {
            content: [{
              type: 'text' as const,
              text: `# ${result.lawTitle} — 附則一覧（${result.items.length}件）\n\n${body}\n\n---\n出典：e-Gov法令検索（デジタル庁）\nURL: ${result.egovUrl}`,
            }],
          };
        }

        const wantsSuppl =
          args.supplementary !== undefined &&
          args.supplementary !== false &&
          String(args.supplementary).toLowerCase() !== 'false';
        if (wantsSuppl) {
          const result = await getSupplProvision({
            lawName: args.law_name,
            supplementary: args.supplementary,
            article: args.article,
            paragraph: args.paragraph,
            item: args.item,
            subitem: args.subitem,
          });
          const label = result.amendLawNum ?? '制定時附則';
          const artDisp = args.article ? ` 第${args.article.replace(/_/g, 'の')}条` : '';
          return {
            content: [{
              type: 'text' as const,
              text: `# ${result.lawTitle} 附則（${label}${result.extract ? '・抄' : ''}）${artDisp}\n\n${result.text}\n\n---\n出典：e-Gov法令検索（デジタル庁）\nURL: ${result.egovUrl}`,
            }],
          };
        }

        if (args.format === 'toc') {
          const result = await getLawToc({ lawName: args.law_name });
          return {
            content: [{
              type: 'text' as const,
              text: `# ${result.lawTitle} — 目次\n\n${result.toc}\n\n---\n出典：e-Gov法令検索（デジタル庁）\nURL: ${result.egovUrl}`,
            }],
          };
        }

        if (!args.article) {
          return {
            content: [{
              type: 'text' as const,
              text: 'エラー: 条文番号（article）を指定してください。目次を取得する場合は format="toc" を指定してください。',
            }],
            isError: true,
          };
        }

        const result = await getLawArticle({
          lawName: args.law_name,
          article: args.article,
          paragraph: args.paragraph,
          item: args.item,
          subitem: args.subitem,
        });

        // 条文番号の表示を正規化（「第XX条」形式にする。入力が既に含む場合は二重付与しない）
        const rawArticle = args.article.replace(/_/g, 'の');
        const articleDisplay = /^第/.test(rawArticle) ? rawArticle : `第${rawArticle}条`;
        const effectiveParagraph = args.paragraph ?? result.matchedParagraph;
        const paraDisplay = effectiveParagraph !== undefined ? `第${effectiveParagraph}項` : '';
        const itemDisplay = args.item ? `第${args.item}号` : '';
        const subDisplay = args.subitem !== undefined ? ` ${args.subitem}` : '';

        return {
          content: [{
            type: 'text' as const,
            text: `# ${result.lawTitle} ${articleDisplay}${paraDisplay}${itemDisplay}${subDisplay}\n${result.articleCaption ? `（${result.articleCaption}）\n` : ''}\n${result.text}\n\n---\n出典：e-Gov法令検索（デジタル庁）\nURL: ${result.egovUrl}`,
          }],
        };
      } catch (error) {
        return {
          content: [{
            type: 'text' as const,
            text: `エラー: ${error instanceof Error ? error.message : String(error)}`,
          }],
          isError: true,
        };
      }
    }
  );
}
