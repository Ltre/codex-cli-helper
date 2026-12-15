const transferLabels: Record<string, string> = {
  transfer_up: '上传流量', transfer_down: '下载流量',
  transfer_up_base: '上传传输基础费', transfer_down_base: '下载传输基础费',
  transfer_up_tail: '上传流量尾款', transfer_down_tail: '下载流量尾款',
};

export function milkRecordLabel(purpose: string) {
  return transferLabels[purpose] ?? purpose;
}
