export function filePrompt(items: { realPath: string; directory?: boolean }[]) {
  if (items.length === 1 && items[0].directory) return '请检查以下目录中的文件：\n\n' + items[0].realPath + '/\n\n根据需要递归查看其中的文件。';
  const paths = items.map((item, i) => (items.length > 1 ? (i + 1) + '. ' : '') + item.realPath + (item.directory ? '/' : ''));
  return '请查看并分析以下文件：\n\n' + paths.join('\n');
}
