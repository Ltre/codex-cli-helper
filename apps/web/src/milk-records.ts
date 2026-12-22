const transferLabels: Record<string, string> = {
  transfer_up: '上传流量', transfer_down: '下载流量',
  transfer_up_base: '上传传输基础费', transfer_down_base: '下载传输基础费',
  transfer_up_tail: '上传流量尾款', transfer_down_tail: '下载流量尾款',
  zip_pack: 'ZIP 打包',
  image_compression: '图片批量压缩',
  codex_final: 'Codex 最终回复',
};

export function milkRecordLabel(purpose: string) {
  return transferLabels[purpose] ?? purpose;
}
