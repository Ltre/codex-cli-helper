import { computed, nextTick, onDeactivated, onMounted, onUnmounted, ref, type Ref } from 'vue';

type Drag = {
  pointer: number;
  startX: number;
  startY: number;
  width: number;
  baseline: number;
  resumeTab: number;
  offset: number;
  horizontal: boolean;
  lastX: number;
  lastTime: number;
  velocity: number;
  sessionTap?: HTMLButtonElement;
  pressedAt: number;
};

const translate = (offset: number) => `translate3d(${offset}px, 0, 0)`;
const independentControl = 'input, textarea, select, [contenteditable], .el-select, .el-popper, .el-overlay, .message-code pre, .breadcrumb-path';

export function useMobileTabSwipe<T extends string>(tabs: readonly T[], active: Ref<T>) {
  const viewport = ref<HTMLElement>();
  const track = ref<HTMLElement>();
  const narrow = ref(false);
  const activeIndex = computed(() => tabs.indexOf(active.value));
  const pageOffset = computed(() => `${-100 * activeIndex.value}%`);
  let drag: Drag | undefined;
  let animation: { motion: Animation; target: number } | undefined;
  let frame = 0;
  let suppressClickUntil = 0;
  let layout: MediaQueryList | undefined;

  function clearMotion() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    animation?.motion.cancel();
    animation = undefined;
    track.value?.style.removeProperty('transform');
  }

  function showTab(tab: T) {
    drag = undefined;
    clearMotion();
    active.value = tab;
  }

  function settle(target: number, offset: number, width: number) {
    const element = track.value;
    clearMotion();
    const end = (activeIndex.value - target) * width;
    active.value = tabs[target];
    if (!element || Math.abs(offset - end) < 1 || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return;
    }
    const bounce = Math.sign(end - offset) * Math.min(5, Math.abs(end - offset) / 8);
    const motion = element.animate([
      { transform: translate(offset - end), easing: 'cubic-bezier(.16,.72,.25,1)' },
      { transform: translate(bounce), offset: .8, easing: 'ease-out' },
      { transform: translate(0) },
    ], { duration: Math.min(310, 165 + Math.abs(end - offset) * .38), fill: 'forwards' });
    animation = { motion, target };
    motion.onfinish = () => {
      if (animation?.motion !== motion) return;
      void nextTick(() => { if (animation?.motion === motion) clearMotion(); });
    };
  }

  function startSwipe(event: PointerEvent) {
    if (!narrow.value || event.pointerType !== 'touch') return;
    if (!event.isPrimary) {
      if (drag) finishDrag(true);
      return;
    }
    suppressClickUntil = 0;
    if (!viewport.value || !track.value || !(event.target instanceof Element) || event.target.closest(independentControl) ||
        window.getSelection()?.type === 'Range') return;
    const width = viewport.value.clientWidth;
    if (!width) return;
    const resumeTab = animation?.target ?? activeIndex.value;
    const sessionTap = event.target.closest<HTMLButtonElement>('.session:not(:disabled)') ?? undefined;
    const baseline = animation ? new DOMMatrixReadOnly(getComputedStyle(track.value).transform).m41 : 0;
    clearMotion();
    if (baseline) track.value.style.transform = translate(baseline);
    drag = {
      pointer: event.pointerId, startX: event.clientX, startY: event.clientY, width, baseline, resumeTab,
      offset: baseline, horizontal: false, lastX: event.clientX, lastTime: event.timeStamp, velocity: 0,
      sessionTap, pressedAt: event.timeStamp,
    };
  }

  function moveSwipe(event: PointerEvent) {
    if (!drag || drag.pointer !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.horizontal) {
      // A small drift over a session title should not capture the pointer as a horizontal swipe.
      if (Math.max(Math.abs(dx), Math.abs(dy)) < (drag.sessionTap ? 16 : 8)) return;
      if (Math.abs(dx) <= Math.abs(dy) * 1.15) {
        finishDrag(true);
        return;
      }
      drag.horizontal = true;
      viewport.value?.setPointerCapture(event.pointerId);
    }
    const raw = drag.baseline + dx;
    const min = activeIndex.value < tabs.length - 1 ? -drag.width : 0;
    const max = activeIndex.value > 0 ? drag.width : 0;
    const limit = Math.min(max, Math.max(min, raw));
    const beyond = raw - limit;
    drag.offset = limit + .32 * beyond / (1 + Math.abs(beyond) / drag.width);
    const elapsed = event.timeStamp - drag.lastTime;
    if (elapsed > 0) drag.velocity = (event.clientX - drag.lastX) / elapsed;
    drag.lastX = event.clientX;
    drag.lastTime = event.timeStamp;
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0;
      if (drag && track.value) track.value.style.transform = translate(drag.offset);
    });
  }

  function finishDrag(cancelled: boolean, event?: PointerEvent) {
    const finished = drag;
    if (!finished) return;
    drag = undefined;
    if (!finished.horizontal || cancelled) {
      if (finished.horizontal) suppressClickUntil = performance.now() + 350;
      settle(finished.resumeTab, finished.offset, finished.width);
      return;
    }
    suppressClickUntil = performance.now() + 350;
    const distance = finished.offset;
    const velocity = event && event.timeStamp - finished.lastTime < 90 ? finished.velocity : 0;
    const flick = Math.abs(distance) > 18 && Math.abs(velocity) > .48 && Math.sign(distance) === Math.sign(velocity);
    const advance = flick || Math.abs(distance) >= Math.min(96, finished.width * .26);
    const target = advance ? activeIndex.value - Math.sign(distance) : activeIndex.value;
    settle(Math.min(tabs.length - 1, Math.max(0, target)), distance, finished.width);
  }

  function endSwipe(event: PointerEvent) {
    if (drag?.pointer !== event.pointerId) return;
    const button = drag.sessionTap;
    if (button && !drag.horizontal && event.type === 'pointerup' && event.timeStamp - drag.pressedAt < 500 &&
        Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 16 &&
        button.contains(document.elementFromPoint(event.clientX, event.clientY))) {
      drag = undefined;
      suppressClickUntil = performance.now() + 350;
      button.click();
      return;
    }
    finishDrag(event.type !== 'pointerup', event);
  }

  function suppressSwipeClick(event: MouseEvent) {
    if (!event.detail || performance.now() > suppressClickUntil) return;
    event.preventDefault();
    event.stopPropagation();
  }

  function updateLayout() {
    narrow.value = !!layout?.matches;
    showTab(tabs[animation?.target ?? activeIndex.value]);
  }
  onMounted(() => {
    layout = matchMedia('(max-width: 900px)');
    layout.addEventListener('change', updateLayout);
    updateLayout();
  });
  onDeactivated(() => { showTab(active.value); });
  onUnmounted(() => {
    layout?.removeEventListener('change', updateLayout);
    clearMotion();
  });

  return { viewport, track, narrow, pageOffset, showTab, startSwipe, moveSwipe, endSwipe, suppressSwipeClick };
}
