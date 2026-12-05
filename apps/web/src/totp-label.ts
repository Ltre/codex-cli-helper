/** 只更新身份验证器中的显示名称，保留密钥与验证码参数。 */
function labelPart(name: string, field: string): string {
  const value = name.trim();
  if (!value || value.length > 64 || /[:\u0000-\u001f\u007f-\u009f]/u.test(name)) {
    throw new Error(field + '须为1～64个字符，不能包含英文冒号或控制字符');
  }
  return value;
}

export function totpUriWithName(uri: string, name: string, accountName?: string): string {
  const issuer = labelPart(name, '左侧备注名称');
  const value = new URL(uri);
  const label = decodeURIComponent(value.pathname.slice(1));
  const account = labelPart(accountName ?? (label.includes(':') ? label.slice(label.indexOf(':') + 1) : label), '右侧备注名称');
  value.pathname = '/' + encodeURIComponent(issuer + ':' + account);
  value.searchParams.set('issuer', issuer);
  return value.toString();
}
