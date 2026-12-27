<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import documentation from './desktop-download.md?raw';
import brand from '../../../prompt/resource/icon/icon-child-720.png?url';
import panes from '../../../prompt/resource/screenshot/desktop/261208/file-panes.png?url';
import tasks from '../../../prompt/resource/screenshot/desktop/261208/transfer-tasks.png?url';
import combined from '../../../prompt/resource/screenshot/desktop/261208/panes-with-queue.png?url';

const props = defineProps<{ request: (url: string) => Promise<any> }>();
const release = ref<{ build: string; sha256: string }>();
const loading = ref(true);
const markdown = new MarkdownIt({ html: false });
const [intro, ...sections] = documentation.split(/(?=^## )/m);
const html = computed(() => {
  const text = release.value ? intro!.replace('/api/desktop/download', '/api/desktop/download?sha256=' + release.value.sha256) : intro!;
  return DOMPurify.sanitize(markdown.render(text));
});
const details = DOMPurify.sanitize(markdown.render(sections.join('')));
onMounted(async () => {
  try {
    const data = await props.request('/desktop/update');
    if (/^\d{8}\.\d{6}\.\d{3}$/.test(data.build) && /^[0-9a-f]{64}$/.test(data.sha256)) release.value = data;
  } catch {
    // Older servers still provide the original download without version metadata.
  } finally { loading.value = false; }
});
const images = [
  { source: panes, title: '本地目录和服务器目录' },
  { source: tasks, title: '传输任务页面' },
  { source: combined, title: '双栏文件列表与展开的传输队列' },
];
</script>

<template>
  <main class="desktop-product">
    <div class="product-intro">
      <img :src="brand" alt="" width="160" height="160" />
      <div class="product-copy">
        <div v-html="html"></div>
        <p class="product-build">编译版本号 {{ release?.build ?? (loading ? '读取中…' : '暂不可用') }}</p>
        <div v-html="details"></div>
      </div>
    </div>
    <section aria-label="客户端界面" class="product-gallery">
      <figure v-for="item in images" :key="item.source">
        <a :href="item.source" target="_blank" rel="noopener"><img :src="item.source" :alt="item.title" loading="lazy" /></a>
        <figcaption>{{ item.title }}</figcaption>
      </figure>
    </section>
  </main>
</template>

<style scoped>
.desktop-product { max-width: 1150px; margin: auto; padding: clamp(18px, 5vw, 70px) clamp(16px, 4vw, 44px); color: #17243a; }
.product-intro { display: grid; grid-template-columns: 190px 1fr; align-items: start; gap: 32px; background: #f7faff; border: 1px solid #dce6f5; border-radius: 20px; padding: clamp(22px, 4vw, 45px); }
.product-intro > img { width: min(100%, 156px); height: auto; justify-self: center; }
.product-copy :deep(h1) { font-size: clamp(22px, 3vw, 36px); }
.product-copy :deep(h2) { font-size: 16px; margin-top: 22px; }
.product-copy :deep(p) { max-width: 55ch; color: #43536d; }
.product-copy :deep(a) { display: inline-block; border-radius: 9px; padding: 9px 16px; background: #1765eb; color: #fff; font-weight: 650; text-decoration: none; }
.product-copy .product-build { margin: 8px 0 0; color: #4c5e78; font-size: 14px; font-variant-numeric: tabular-nums; }
.product-gallery { margin-top: 24px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; }
figure { margin: 0; overflow: hidden; background: #fff; border: 1px solid #dce6f5; border-radius: 14px; }
figure:last-child { grid-column: 1 / -1; }
figure img { display: block; width: 100%; height: auto; }
figcaption { padding: 13px 16px; color: #53657d; }
@media (max-width: 660px) { .product-intro, .product-gallery { grid-template-columns: 1fr; } .product-intro > img { width: 104px; } }
</style>
