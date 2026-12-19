export const clientThemes = [
  { value: 'mercury-gray', label: '水银灰' },
  { value: 'blue-glass', label: '蓝玻璃' },
  { value: 'classic', label: '经典' },
  { value: 'desert', label: '沙漠' },
  { value: 'night', label: '暗夜' },
] as const;

export type ClientTheme = (typeof clientThemes)[number]['value'];
export const defaultClientTheme: ClientTheme = 'blue-glass';
