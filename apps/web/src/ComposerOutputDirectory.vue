<script setup lang="ts">
import { computed } from 'vue';
import { ElMessageBox } from 'element-plus';
import outputDirectoryIcon from '../../../prompt/resource/session-setting/target-folder/target-dir.svg?url';

const props = defineProps<{ directory?: string; locked?: boolean }>();
const emit = defineEmits<{ choose: []; clear: [] }>();
const label = computed(() => props.directory === undefined ? '指定产物保存基准目录' : '重新指定基准目录');
const pathLabel = computed(() => props.directory === undefined ? '未指定基准目录' : '/' + props.directory);

function select(command: 'choose' | 'clear') {
  if (command === 'clear') emit('clear');
  else emit('choose');
}
function notifyLocked() {
  void ElMessageBox.alert('任务执行期间无法修改此项设置', '指定产物保存基准目录').catch(() => {});
}
</script>

<template>
  <el-button v-if="locked" class="composer-output-dir locked" aria-disabled="true"
    :aria-label="label" :title="pathLabel" @click="notifyLocked">
    <img :src="outputDirectoryIcon" alt="" width="18" height="18">
    <span v-if="directory !== undefined" class="composer-directory-check" aria-hidden="true">✓</span>
  </el-button>
  <el-dropdown v-else class="composer-directory-menu" trigger="click" placement="top-start" @command="select">
    <el-button class="composer-output-dir" :aria-label="label" :title="pathLabel">
      <img :src="outputDirectoryIcon" alt="" width="18" height="18">
      <span v-if="directory !== undefined" class="composer-directory-check" aria-hidden="true">✓</span>
    </el-button>
    <template #dropdown>
      <el-dropdown-menu>
        <el-dropdown-item disabled>{{ pathLabel }}</el-dropdown-item>
        <el-dropdown-item command="choose">{{ label }}</el-dropdown-item>
        <el-dropdown-item v-if="directory !== undefined" command="clear">清除指定值</el-dropdown-item>
      </el-dropdown-menu>
    </template>
  </el-dropdown>
</template>
