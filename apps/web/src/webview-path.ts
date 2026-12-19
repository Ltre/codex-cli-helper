const virtualOrigin = 'https://webview.invalid';

export function webviewPath(value: string, from = '') {
  let input = value.trim();
  if (input.startsWith(virtualOrigin + '/')) input = input.slice(virtualOrigin.length);
  if (input.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(input) || /[\\\x00-\x1f\x7f]/.test(input))
    throw new Error('仅支持本次预览目录内的资源');
  const suffixIndex = input.search(/[?#]/);
  const suffix = suffixIndex < 0 ? '' : input.slice(suffixIndex);
  const pathname = suffixIndex < 0 ? input : input.slice(0, suffixIndex);
  if (!pathname && from) return { path: from, suffix };
  const names = pathname.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const component of pathname.replace(/^\//, '').split('/')) {
    const name = decodeURIComponent(component);
    if (name === '.') continue;
    if (name === '..') {
      if (!names.length) throw new Error('预览路径越界');
      names.pop();
      continue;
    }
    if (!name || name.startsWith('.') || /[/%:\\\x00-\x1f\x7f]/.test(name)) throw new Error('预览路径无效');
    names.push(encodeURIComponent(name));
  }
  if (!names.length) throw new Error('预览无需目录索引');
  return { path: names.join('/'), suffix };
}

export function webviewVirtualUrl(path: string) {
  return virtualOrigin + '/' + path;
}
