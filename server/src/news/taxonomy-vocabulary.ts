export const NEWS_TOPICS = [
  ['agent', '智能体'], ['coding', '编程'], ['multimodal', '多模态'],
  ['inference', '推理'], ['safety', '安全'], ['robotics', '具身智能与机器人'],
  ['compute', '芯片与算力'], ['on_device', '端侧 AI'],
] as const;

export const NEWS_ENTITIES = [
  ['qwen', '通义千问'], ['deepseek', 'DeepSeek'], ['kimi', 'Kimi'],
  ['doubao', '豆包'], ['wenxin', '文心'], ['zhipu', '智谱'], ['internlm', '书生·浦语'],
  ['minimax', 'MiniMax'], ['huawei', '华为／鸿蒙'], ['alibaba', '阿里巴巴／阿里云'],
  ['tencent', '腾讯'], ['bytedance', '字节跳动'], ['baidu', '百度'], ['xiaomi', '小米'],
  ['modelscope', '魔搭'], ['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['google', 'Google'],
  ['meta', 'Meta'], ['nvidia', 'NVIDIA'], ['microsoft', 'Microsoft'], ['huggingface', 'Hugging Face'],
  ['ollama', 'Ollama'], ['vllm', 'vLLM'], ['amazon', '亚马逊／AWS'], ['apple', '苹果'],
  ['perplexity', 'Perplexity'],
] as const;

export const NEWS_EVENT_TYPES = [
  ['release', '发布'], ['update', '更新'], ['research', '研究'],
  ['partnership', '合作'], ['business', '融资与收购'], ['regulation', '监管与诉讼'],
] as const;

export type NewsTopicId = typeof NEWS_TOPICS[number][0];
export type NewsEntityId = typeof NEWS_ENTITIES[number][0];
export type NewsEventTypeId = typeof NEWS_EVENT_TYPES[number][0];
