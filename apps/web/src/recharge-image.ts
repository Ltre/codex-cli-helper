export async function readRechargeImage(file: File) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 2 * 1024 ** 2)
    throw new Error('请选择不超过 2 MB 的 PNG、JPEG 或 WebP 图片。');
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('图片读取失败。'));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(file);
  });
}
