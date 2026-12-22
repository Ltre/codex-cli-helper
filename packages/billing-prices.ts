export const priceGroups = [
  { title: '充值兑换', fields: [
    ['recharge10', '10 元（g）', 1000], ['recharge20', '20 元（g）', 2050],
    ['recharge50', '50 元（g）', 5200], ['recharge100', '100 元（g）', 10500],
    ['recharge200', '200 元（g）', 21200], ['recharge300', '300 元（g）', 31850],
    ['recharge500', '500 元（g）', 53200],
  ] },
  { title: 'Codex 问答', fields: [
    ['sent', '发送消息（g/条）', 1], ['commentary', '阶段性回复（g/条）', 1],
    ['final', '最终回复（g/条）', 4], ['debt', '欠费上限（g）', 50],
  ] },
  { title: '并行任务槽位', fields: [
    ['rental', '附加租用（g/月/个）', 500], ['reserve', '预约等待（g/次）', 2], ['immediate', '立即分配（g/次）', 80],
  ] },
  { title: '文件传输', fields: [
    ['transfer', '基础费（g/任务）', 2], ['upload', '上传流量（g/10MB）', 1], ['download', '下载流量（g/10MB）', 1],
  ] },
  { title: '文件处理', fields: [
    ['zipBytes', 'ZIP 大小（g/40MB）', 1], ['zipFiles', 'ZIP 文件（g/100个）', 1],
    ['zipDirs', 'ZIP 目录（g/200个）', 1], ['image', '图片压缩（g/5张）', 1],
  ] },
] as const;

const fields = priceGroups.flatMap(group => [...group.fields]);
export type PriceKey = typeof fields[number][0];
export type BillingPrices = Record<PriceKey, number>;
export const defaultPrices = Object.fromEntries(fields.map(([key, , value]) => [key, value])) as BillingPrices;
export const priceKeys = Object.keys(defaultPrices) as PriceKey[];
export const rechargeTiers = [10, 20, 50, 100, 200, 300, 500] as const;
