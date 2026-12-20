export const generalTicketTitles = { environment: '申请创建新的运行环境' } as const;
export const generalTicketStatuses = { pending: '待处理', processed: '已处理', returned: '已退单' } as const;
export const generalTicketTextLimit = 1000;

export type GeneralTicket = {
  id: string;
  kind: keyof typeof generalTicketTitles;
  account: number;
  username: string;
  reason: string;
  status: keyof typeof generalTicketStatuses;
  created: number;
  handled: number | null;
  note: string;
  notified: number;
};
