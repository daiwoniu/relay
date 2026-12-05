import type { NewsItemInput } from '../types.js';
import type { NewsSource } from '../sources/source-types.js';
import type { NewsEntityId, NewsEventTypeId, NewsTopicId } from '../taxonomy-vocabulary.js';
import { newsDocumentKey } from './event-cluster.js';

export type NewsTaxonomy = Pick<NewsItemInput, 'categoryId' | 'topicIds' | 'entityIds' | 'relatedEntityIds' | 'eventTypeId'>;

export function sameNewsTaxonomy(left: NewsTaxonomy, right: NewsTaxonomy): boolean {
  const same = (a: string[] = [], b: string[] = []) => a.length === b.length && a.every((value, index) => value === b[index]);
  return left.categoryId === right.categoryId && left.eventTypeId === right.eventTypeId
    && same(left.topicIds, right.topicIds) && same(left.entityIds, right.entityIds)
    && same(left.relatedEntityIds, right.relatedEntityIds);
}

const topicRules: Array<[NewsTopicId, RegExp]> = [
  ['robotics', /具身智能|机器人|人形机器人|物理\s*AI|\brobot(?:s|ics|ic)?\b|\bembodied AI\b/i],
  ['compute', /算力|加速卡|AI\s*芯片|推理芯片|显卡|\b(?:GPU|TPU|NPU|Trainium|CUDA|AI accelerator)s?\b/i],
  ['on_device', /端侧|设备端|本地大模型|离线推理|\bon.device (?:AI|inference|model)|\blocal inference\b/i],
  ['agent', /智能体|\b(?:AI agent|coding agent|agentic|multi.agent|LLM agent|agents?)\b/i],
  ['coding', /编程|代码生成|开发工具|\b(?:coding|programming|code generation|code assistant|code completion|developer tools?)\b/i],
  ['multimodal', /多模态|视觉语言模型|图像生成|视频生成|语音识别|语音合成|文生(?:图|视频|音频)|\b(?:multimodal|vision.language|image generation|video generation|speech recognition|text.to.speech|text.to.image)\b/i],
  ['inference', /AI\s*推理|模型推理|推理加速|推理成本|推理模型|推理引擎|\b(?:inference|reasoning models?|test.time compute)\b/i],
  ['safety', /AI安全|网络安全|模型安全|大模型安全|模型对齐|提示词注入|越狱|\b(?:AI safety|cybersecurity|AI security|model alignment|alignment safety|guardrails?|prompt injection)\b/i],
];

const entityRules: Array<[NewsEntityId, RegExp]> = [
  ['openai', /\b(?:openai|chatgpt|gpt-[3456](?:\.\d+)?)\b/i],
  ['anthropic', /\b(?:anthropic|claude)\b|安索罗匹克/i],
  ['google', /\b(?:google|gemini|deepmind|cellgemma)\b|谷歌/i],
  ['meta', /\b(?:meta|llama)\b/i],
  ['nvidia', /\b(?:nvidia|cuda)\b|英伟达/i],
  ['microsoft', /\b(?:microsoft|copilot)\b|微软/i],
  ['huggingface', /\bhugging[ -]?face\b/i],
  ['ollama', /\bollama\b/i], ['vllm', /\bvllm\b/i],
  ['qwen', /\bqwen\b|通义千问/i],
  ['deepseek', /\bdeepseek\b|深度求索/i], ['kimi', /\bkimi\b|月之暗面/i],
  ['doubao', /豆包|\bdoubao\b/i], ['wenxin', /文心一言|文心大模型/i], ['zhipu', /\bglm(?:-\d+)?\b|智谱|清言/i],
  ['internlm', /\binternlm\b|书生[·・]?浦语/i], ['minimax', /\bminimax\b|海螺AI/i],
  ['huawei', /华为|鸿蒙|\b(?:huawei|harmonyos)\b/i],
  ['amazon', /亚马逊|\b(?:amazon|aws|trainium\w*)\b/i],
  ['alibaba', /阿里巴巴|阿里云|阿里旗下|\b(?:alibaba|aliyun|qoder)\b/i],
  ['tencent', /腾讯|混元大模型|\b(?:tencent|hunyuan)\b/i],
  ['bytedance', /字节跳动|\bbytedance\b/i],
  ['baidu', /百度|\bbaidu\b/i], ['apple', /苹果|\b(?:apple|apple intelligence)\b/i],
  ['xiaomi', /小米|\bxiaomi\b/i], ['modelscope', /魔搭|\b(?:modelscope|evalscope|ms-swift)\b/i],
  ['perplexity', /\bperplexity\b/i],
];

const companyProducts: Record<string, string> = { qwen: 'alibaba', doubao: 'bytedance', wenxin: 'baidu' };
const collaboration = /达成合作|扩大合作|宣布合作|签署合作|战略合作|联合推出|\b(?:partnership|partners with|teamed up)\b/i;
const transaction = /完成融资|获得融资|新一轮融资|领投|宣布收购|同意收购|完成收购|\b(?:acqui(?:res|red|sition)|raises? \$|funding round)\b/i;
const regulation = /发布新规|监管机构|正式立法|监管调查|\b(?:regulat(?:or|ion)s?|legislation|lawsuit|antitrust)\b/i;
const research = /发表.{0,12}论文|研究表明|研究发现|研究团队.{0,16}(?:发现|揭示)|\b(?:study (?:finds|reveals)|new study|researchers? (?:find|discover|develop)|research paper|preprint)\b/i;
const update = /推送.{0,25}(?:版本|更新)|推出.{0,12}更新|现已更新|更新至|版本升级|新版本(?:上线|发布)|\b(?:updates?|upgrades?)(?:\s+to)?\b|\bnew version\b/i;
const release = /发布|推出|正式上线|正式开放|\b(?:releases?|released|launch(?:es|ed)?|unveils?|introduces?|introducing|announces?)\b/i;
const pendingRelease = /发布前|发布后|将发布|拟发布|即将发布|何时发布|发布会|\b(?:release date|launch date|will (?:release|launch)|ahead of (?:the )?launch)\b/i;
const productRelease = /\b(?:reveals?|now (?:generally )?available)\b/i;
const unconfirmed = /\b(?:leaks?|leaked|rumou?rs?|rumou?red)\b/i;
const product = /模型|智能体平台|应用|助手|系统|芯片|产品|AI 工具|\b(?:models?|AI assistant|AI app|AI tool|AI chip|AI platform|SDK)\b|\b(?:GPT|Claude|DeepSeek|Kimi|Qwen|Gemini)[-\s]+v?\d/i;
const openSource = /开源|开放权重|\b(?:open.source|open.weight)\b/i;

export function classifyNews(
  item: Pick<NewsItemInput, 'title' | 'description' | 'url' | 'sourceId'> & Partial<Pick<NewsItemInput, 'categoryId'>>,
  source: Pick<NewsSource, 'kind' | 'categoryId'> | undefined,
  body?: string,
): NewsTaxonomy {
  const title = item.title.normalize('NFKC');
  const context = `${item.description ?? ''}\n${body?.slice(0, 1800) ?? ''}`.normalize('NFKC');
  const document = newsDocumentKey(item.url);
  const github = source?.kind === 'github_releases' || document?.startsWith('github:');
  const paper = item.sourceId.startsWith('arxiv-') || document?.startsWith('arxiv:');
  const firstClause = title.split(/，|；|。|,\s+|\s+(?:versus|vs\.?|beats?|compared (?:to|with))\s+|宣称比|相比|对比/i, 1)[0]!;
  const primaryText = github ? `${firstClause} ${item.url}` : firstClause;
  const titleSubjects = entityRules.filter(([, pattern]) => pattern.test(primaryText)).map(([id]) => id);
  const related = entityRules.filter(([, pattern]) => pattern.test(`${title}\n${context}`)).map(([id]) => id);
  const entityIds = [...new Set(titleSubjects.flatMap((id) => companyProducts[id] ? [id, companyProducts[id]!] : [id]))];
  if (!entityIds.length && ['openai-news', 'deepmind-blog', 'google-ai-blog', 'nvidia-blog'].includes(item.sourceId)) {
    entityIds.push(({ 'openai-news': 'openai', 'deepmind-blog': 'google', 'google-ai-blog': 'google', 'nvidia-blog': 'nvidia' } as Record<string, string>)[item.sourceId]!);
  }
  if (!entityIds.length && related.length === 1 && body && related[0]) {
    const pattern = entityRules.find(([id]) => id === related[0])?.[1];
    if (pattern && !pattern.test(title) && pattern.test(body.slice(0, 1800))) entityIds.push(related[0]);
  }
  const eventTypeId: NewsEventTypeId | null = github ? 'release' : paper ? 'research'
    : collaboration.test(title) ? 'partnership' : transaction.test(title) ? 'business'
      : regulation.test(title) ? 'regulation' : research.test(title) ? 'research'
        : update.test(title) ? 'update'
          : !pendingRelease.test(title) && (release.test(title)
            || (entityIds.length > 0 && product.test(title) && productRelease.test(title) && !unconfirmed.test(title))) ? 'release' : null;
  const fallbackCategory = source?.categoryId || item.categoryId || 'other';
  const categoryId = github ? 'open_source' : eventTypeId === 'research' ? 'research'
    : eventTypeId === 'partnership' || eventTypeId === 'business' || eventTypeId === 'regulation' ? 'industry'
      : (eventTypeId === 'release' || eventTypeId === 'update') && product.test(title) ? 'models_products'
        : eventTypeId === 'release' && openSource.test(title) ? 'open_source'
          : source?.categoryId === 'models_products' ? 'industry' : fallbackCategory;
  return {
    categoryId, eventTypeId, entityIds,
    topicIds: topicRules.filter(([id, pattern]) => pattern.test(title) || pattern.test(context)
      || (id === 'on_device' && /操作系统|手机|\bon.device\b|\boperating system\b/i.test(title) && pattern.test(body?.slice(0, 6000) ?? '')))
      .map(([id]) => id),
    relatedEntityIds: related.filter((id) => !entityIds.includes(id)),
  };
}
