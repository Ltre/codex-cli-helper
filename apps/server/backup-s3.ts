import { createHash, createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { AppError, requireValue } from './common.js';

export type BackupDestination = { endpoint: string; accessKey: string; secretKey: string; bucket: string; region: string };
export type S3Exchange = (url: URL, options: { method: string; headers: Record<string, string>; body: Buffer }) => Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>;
const empty = Buffer.alloc(0);
const encode = (piece: string) => encodeURIComponent(piece).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
export const backupHash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const hmac = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest();

export function backupDestination(value: unknown): BackupDestination {
  requireValue(typeof value === 'object' && value, '请填写 S3 配置');
  const { endpoint, accessKey, secretKey, bucket = '', region = 'us-east-1' } = value as Record<string, unknown>;
  requireValue(typeof endpoint === 'string' && endpoint.length <= 500 && typeof accessKey === 'string' &&
    /^[a-zA-Z0-9_-]{3,128}$/.test(accessKey) && typeof secretKey === 'string' && secretKey.length >= 8 &&
    secretKey.length <= 512 && !/[\u0000-\u001f\u007f]/.test(secretKey) && typeof bucket === 'string' &&
    (!bucket || /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/.test(bucket)) &&
    typeof region === 'string' && /^[a-z0-9-]{2,32}$/.test(region), 'S3 地址、密钥、Bucket 或 Region 格式无效');
  let url: URL;
  try { url = new URL(endpoint.trim()); }
  catch { throw new AppError(400, '请输入有效的 HTTPS S3 地址'); }
  requireValue(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
    !url.pathname.includes('//'), 'S3 地址须使用 HTTPS，且不包含认证信息或查询参数');
  return { endpoint: url.toString().replace(/\/$/, ''), accessKey, secretKey, bucket, region };
}

function isPublicAddress(address: string) {
  const [a, b, c] = address.split('.').map(Number);
  return a > 0 && a < 224 && ![10, 127].includes(a) && !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || b === 0)) && !(a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) &&
    !(a === 203 && b === 0 && c === 113);
}

const httpsExchange: S3Exchange = async (url, options) => {
  const { address } = await lookup(url.hostname, { family: 4 }).catch(() => { throw new AppError(502, 'S3 地址无法解析'); });
  requireValue(isPublicAddress(address), 'S3 地址解析到保留网络', 400);
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: address, port: url.port || 443, servername: url.hostname, path: url.pathname + url.search,
      method: options.method, headers: options.headers, signal: AbortSignal.timeout(120_000),
      checkServerIdentity: (_, certificate) => checkServerIdentity(url.hostname, certificate),
    }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) res.destroy(new AppError(502, 'S3 响应超过大小上限'));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks, size) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(options.body.length ? options.body : undefined);
  });
};

export class BackupS3 {
  constructor(private configuration: BackupDestination, private exchange = httpsExchange) {}
  private async execute(method: string, bucket: string, key = '', body: Buffer = empty, now = new Date()) {
    const settings = this.configuration;
    const url = new URL(settings.endpoint);
    let base: string;
    try { base = url.pathname.replace(/\/$/, '').split('/').map(part => encode(decodeURIComponent(part))).join('/'); }
    catch { throw new AppError(400, 'S3 路径编码无效'); }
    url.pathname = base + (bucket ? '/' + encode(bucket) : '/') + (key ? '/' + key.split('/').map(encode).join('/') : '');
    const timestamp = now.toISOString().replace(/[-:]|\.\d+/g, '');
    const date = timestamp.slice(0, 8), scope = `${date}/${settings.region}/s3/aws4_request`, digest = backupHash(body);
    const signed = 'host;x-amz-content-sha256;x-amz-date';
    const canonical = [method, url.pathname, '', `host:${url.host}\nx-amz-content-sha256:${digest}\nx-amz-date:${timestamp}\n`, signed, digest].join('\n');
    const signingKey = hmac(hmac(hmac(hmac('AWS4' + settings.secretKey, date), settings.region), 's3'), 'aws4_request');
    const signature = hmac(signingKey, ['AWS4-HMAC-SHA256', timestamp, scope, backupHash(canonical)].join('\n')).toString('hex');
    const response = await this.exchange(url, { method, body, headers: {
      host: url.host, 'x-amz-content-sha256': digest, 'x-amz-date': timestamp,
      authorization: `AWS4-HMAC-SHA256 Credential=${settings.accessKey}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
      ...(method === 'PUT' ? { 'content-length': String(body.length), 'content-type': 'application/octet-stream' } : {}),
    } }).catch(error => {
      if (error instanceof AppError) throw error;
      throw new AppError(502, 'S3 连接中断或超时');
    });
    requireValue(response.status >= 200 && response.status < 300 || method === 'DELETE' && response.status === 404,
      `S3 请求失败（HTTP ${response.status}）`, 502);
    return response;
  }

  async resolveBucket() {
    const configured = this.configuration.bucket;
    if (configured) { await this.execute('HEAD', configured); return configured; }
    const xml = (await this.execute('GET', '')).body.toString('utf8');
    const buckets = Array.from(xml.matchAll(/<Bucket>([\s\S]*?)<\/Bucket>/g), match =>
      match[1].match(/<Name>([A-Za-z0-9][A-Za-z0-9._-]{0,62})<\/Name>/)?.[1]).filter((bucket): bucket is string => !!bucket);
    requireValue(buckets.length === 1, '请填写 Bucket，当前凭据未能唯一定位存储桶');
    await this.execute('HEAD', buckets[0]);
    return buckets[0];
  }
  async put(bucket: string, key: string, data: Buffer) { await this.execute('PUT', bucket, key, data); }
  async getSmall(bucket: string, key: string) { return (await this.execute('GET', bucket, key)).body; }
  async remove(bucket: string, key: string) { await this.execute('DELETE', bucket, key); }
}
