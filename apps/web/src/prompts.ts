export type PromptItem = { realPath: string; directory?: boolean };

export function filePromptOptions(item: PromptItem) {
  const path = item.directory ? item.realPath.replace(/\/+$/, '') + '/' : item.realPath;
  if (item.directory) return [
    { label: '保存结果', text: `请将本次结果保存到 \`${path}\`。` },
    { label: '按用途分目录保存', text: `请将本次生成的文件保存到 \`${path}\`。如果文件较多，请根据内容或用途创建子目录。` },
    { label: '查阅目录', text: `请查阅 \`${path}\` 及其子目录中与本次任务相关的文件。` },
    { label: '保留同名文件', text: `请将处理结果保存到 \`${path}\`。如果已有同名文件，请另存为新文件。` },
    { label: '梳理目录结构', text: `请梳理 \`${path}\` 的目录结构，说明主要文件的用途。` },
  ];
  return [
    { label: '参考文件', text: `请参考这个文件：\`${path}\`。` },
    { label: '总结重点', text: `请读取 \`${path}\`，并总结其中的重点。` },
    { label: '按文件要求执行', text: `请根据 \`${path}\` 中的要求完成本次任务。` },
    { label: '检查内容', text: `请检查 \`${path}\`，指出需要修正的内容。` },
    { label: '提取待办', text: `请从 \`${path}\` 中提取待办事项，按优先级整理。` },
  ];
}

export function filePrompt(items: { realPath: string; directory?: boolean }[]) {
  if (items.length === 1 && items[0].directory) return '请检查以下目录中的文件：\n\n' + items[0].realPath + '/\n\n根据需要递归查看其中的文件。';
  const paths = items.map((item, i) => (items.length > 1 ? (i + 1) + '. ' : '') + item.realPath + (item.directory ? '/' : ''));
  return '请查看并分析以下文件：\n\n' + paths.join('\n');
}
