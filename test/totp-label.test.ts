import test from 'node:test';
import assert from 'node:assert/strict';
import { totpUriWithName } from '../apps/web/src/totp-label.js';

const uri = 'otpauth://totp/Codex%20Web%3A%E7%AE%A1%E7%90%86%E5%91%98?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Codex%20Web&algorithm=SHA1&digits=6&period=30';

test('二维码备注同时更新label和issuer，保留密钥与TOTP参数', () => {
  const result = new URL(totpUriWithName(uri, '  我的VPS后台  '));
  assert.equal(decodeURIComponent(result.pathname.slice(1)), '我的VPS后台:管理员');
  assert.equal(result.searchParams.get('issuer'), '我的VPS后台');
  const original = new URL(uri);
  for (const name of ['secret', 'algorithm', 'digits', 'period']) assert.equal(result.searchParams.get(name), original.searchParams.get(name));
  assert.equal(result.protocol, original.protocol); assert.equal(result.host, original.host);
});

test('特殊字符按URI编码，不能注入secret或覆盖其他参数', () => {
  const name = '新加坡 VPS & secret=wrong/#?';
  const result = new URL(totpUriWithName(uri, name));
  assert.equal(result.searchParams.get('issuer'), name);
  assert.equal(result.searchParams.getAll('secret').length, 1);
  assert.equal(result.searchParams.get('secret'), new URL(uri).searchParams.get('secret'));
  assert.equal(result.hash, '');
  assert.equal(decodeURIComponent(result.pathname.slice(1)), name + ':管理员');
});

test('连续修改备注保留账号后缀，不叠加旧名称', () => {
  const result = new URL(totpUriWithName(totpUriWithName(uri, '服务器一'), '服务器二'));
  assert.equal(decodeURIComponent(result.pathname.slice(1)), '服务器二:管理员');
  assert.equal(result.searchParams.get('issuer'), '服务器二');
});

test('冒号右侧也可自定义，两侧改名都不影响动态码密钥', () => {
  const result = new URL(totpUriWithName(uri, '生产服务器', ' 我的后台 '));
  assert.equal(decodeURIComponent(result.pathname.slice(1)), '生产服务器:我的后台');
  assert.equal(result.searchParams.get('issuer'), '生产服务器');
  assert.equal(result.searchParams.get('secret'), new URL(uri).searchParams.get('secret'));
  const second = new URL(totpUriWithName(result.toString(), '测试服务器', '备用入口'));
  assert.equal(decodeURIComponent(second.pathname.slice(1)), '测试服务器:备用入口');
});

test('右侧空白、冒号和控制字符不能生成含混的二维码label', () => {
  for (const name of ['', ' ', 'bad:name', 'bad\nname', 'a'.repeat(65)]) assert.throws(() => totpUriWithName(uri, '有效服务', name), /右侧备注名称/);
  const result = new URL(totpUriWithName(uri, 'a', '我的入口 & secret=other/#?'));
  assert.equal(result.searchParams.getAll('secret').length, 1);
  assert.equal(result.searchParams.get('secret'), new URL(uri).searchParams.get('secret'));
  assert.equal(result.hash, '');
});

test('空白、冒号、控制字符和超长备注被拒绝', () => {
  for (const name of ['', '   ', 'bad:name', 'bad\nname', 'bad\u0000name', 'a'.repeat(65)]) assert.throws(() => totpUriWithName(uri, name), /备注名称/);
  assert.equal(new URL(totpUriWithName(uri, 'a'.repeat(64))).searchParams.get('issuer')?.length, 64);
});
