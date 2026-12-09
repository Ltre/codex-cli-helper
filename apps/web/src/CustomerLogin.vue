<script setup lang="ts">
import brand from '../../../prompt/resource/icon/icon-child-720.png?url';

const username = defineModel<string>('username', { required: true });
const password = defineModel<string>('password', { required: true });
defineProps<{ busy: boolean }>();
const emit = defineEmits<{ login: [] }>();
const split = Math.random() < .5;
</script>

<template>
  <main class="customer-login">
    <section class="customer-card" :class="{ 'customer-card-split': split }" aria-label="登录 Codex 托儿所">
      <div class="customer-art"><img :src="brand" alt="" /></div>
      <form class="customer-form" @submit.prevent="emit('login')">
        <label>
          <span v-if="!split">账号</span>
          <span class="customer-field">
            <svg v-if="split" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 22c0-5 3-8 8-8s8 3 8 8"/></svg>
            <input v-model="username" aria-label="账号" autocomplete="username" :placeholder="split ? '账号' : '请输入账号'" required />
          </span>
        </label>
        <label>
          <span v-if="!split">密码</span>
          <span class="customer-field">
            <svg v-if="split" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="10" width="16" height="12" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 5v3"/></svg>
            <input v-model="password" aria-label="密码" autocomplete="current-password" type="password" :placeholder="split ? '密码' : '请输入密码'" required />
          </span>
        </label>
        <button type="submit" :disabled="busy">{{ busy ? '正在登录…' : '登录' }}</button>
      </form>
    </section>
  </main>
</template>

<style scoped>
.customer-login { min-height: calc(100dvh - var(--app-header-height)); display: grid; place-items: center; padding: clamp(22px, 5vh, 60px) 5%; color: #101828; background: #f2f4f8; }
.customer-card { width: min(100%, 495px); display: grid; border: 1px solid #fff; border-radius: 23px; overflow: hidden; background: #fdfdfe; box-shadow: 0 10px 24px #31467522, 0 1px 5px #233a6525; }
.customer-art { display: grid; place-items: center; padding: 32px 28px 18px; }
.customer-art img { display: block; width: min(100%, 215px); height: auto; }
.customer-form { display: grid; gap: 17px; padding: 14px clamp(19px, 4vw, 36px) 35px; }
.customer-form label { display: flex; align-items: center; gap: 15px; font-size: 17px; font-weight: 600; }
.customer-form label > span:first-child:not(.customer-field) { flex: 0 0 2.4em; }
.customer-field { flex: 1; min-width: 0; height: 45px; display: flex; align-items: center; gap: 14px; padding: 0 14px; border: 1px solid #cdd3df; border-radius: 11px; }
.customer-field:focus-within { border-color: #006bed; box-shadow: 0 0 0 3px #006bed18; }
.customer-field input { flex: 1; min-width: 0; border: 0; outline: 0; color: inherit; background: transparent; }
.customer-field input::placeholder { color: #727d90; font-weight: 500; }
.customer-field svg { width: 23px; height: 23px; stroke: currentColor; stroke-width: 1.6; fill: none; }
.customer-form > button { min-height: 50px; margin-top: 4px; border: 0; border-radius: 11px; background: #006df4; color: #fff; font-size: 19px; font-weight: 650; cursor: pointer; }
.customer-form > button:hover { background: #0561d7; }
.customer-form > button:disabled { opacity: .66; cursor: wait; }
.customer-card-split { width: min(100%, 1040px); grid-template-columns: 48% 52%; min-height: 375px; border-radius: 30px; background: #f9fafd; }
.customer-card-split .customer-art { position: relative; isolation: isolate; overflow: hidden; padding: 38px; background: radial-gradient(ellipse at -12% -18%, #d0def8 43%, transparent 43.4%), radial-gradient(ellipse at 110% 133%, #cadcfb 45%, transparent 45.5%), #e5edfc; }
.customer-card-split .customer-art::after { position: absolute; z-index: -1; content: ''; right: -29%; width: 41%; height: 150%; border-radius: 50%; background: #f9fafd; border-left: 8px solid #fff9; }
.customer-card-split .customer-art img { width: min(100%, 315px); }
.customer-card-split .customer-form { align-content: center; padding: 32px clamp(24px, 4vw, 54px); }
.customer-card-split .customer-field, .customer-card-split button { min-height: 55px; }
@media (max-width: 620px) {
  .customer-card-split { grid-template-columns: 1fr; min-height: 0; }
  .customer-card-split .customer-art { padding: 23px; }
  .customer-card-split .customer-art::after { display: none; }
  .customer-card-split .customer-art img { width: min(100%, 158px); }
}
</style>
