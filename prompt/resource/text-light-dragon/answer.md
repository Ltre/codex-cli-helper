采用 Lumen 的蓝紫色系，分为两层动态光效：
- 内扩散光晕（Inward Glow）： 从边框向输入框内部扩散，亮度随距离逐渐衰减。
- 流动追光（Chasing Light）： 一条带柔和渐隐拖尾的高亮光束，沿着圆角边框持续循环运动。

以下是完整的 HTML + CSS + JavaScript 实现脚本。所有可调参数集中在 JavaScript 开头的 `GLOW_CONFIG` 中，后续只需修改这里，不需要改动动画逻辑。

| 参数    | 变量名               | 默认值       |
| ----- | ----------------- | --------- |
| 绕圈周期  | `cycleDuration`   | 600ms     |
| 持续时间  | `holdDuration`    | 500ms     |
| 淡出时间  | `fadeOutDuration` | 300ms     |
| 淡入时间  | `fadeInDuration`  | 100ms     |
| 光龙长度  | `trailLength`     | 0.45（45%） |
| 内光晕强度 | `glowIntensity`   | 1.0（100%） |

## **完整代码**

```

<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<style>
.glow-field {
    position: relative;
    isolation: isolate;
    border-radius: 13px;
    background: #ffffff;
}

.glow-field textarea {
    display: block;
    box-sizing: border-box;
    width: 100%;
    height: 220px;
    padding: 16px;
    border: 1px solid #dce0eb;
    border-radius: inherit;
    background: transparent;
    color: #252943;
    font-size: 15px;
    line-height: 1.8;
    outline: none;
    resize: none;
}

/* 第一层：从边缘向内部扩散的光晕 */
.glow-halo {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    pointer-events: none;
    opacity: 0;
    box-shadow:
        inset 0 0 3px 1px #7962ee88,
        inset 0 0 14px 4px #7962ee35,
        inset 0 0 30px 8px #8b78ef19;
}

/* 第二层：沿边框循环穿梭的光龙 */
.glow-canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    border-radius: inherit;
    pointer-events: none;
    opacity: 0;
}

.send-btn {
    margin-top: 12px;
    padding: 10px 24px;
    border: none;
    border-radius: 9px;
    background: linear-gradient(
        120deg, #6a5bea, #4b35d0
    );
    color: #fff;
    cursor: pointer;
}
</style>
</head>

<body>

<div class="glow-field" id="glowField">
    <textarea id="messageInput"
        placeholder="输入消息..."></textarea>

    <div class="glow-halo" id="glowHalo"></div>
    <canvas class="glow-canvas" id="glowCanvas"></canvas>
</div>

<button class="send-btn" id="sendBtn">发送</button>

<script>

/* ==========================================
   动态光效集中参数配置
   ========================================== */

const GLOW_CONFIG = {

    // 光龙绕边框一圈所需时间（毫秒）
    cycleDuration: 600,

    // 动画正常运行时间（毫秒）
    holdDuration: 500,

    // 动画淡出时间（毫秒）
    fadeOutDuration: 300,

    // 动画淡入时间（毫秒）
    fadeInDuration: 100,

    // 光龙长度，占整个边框周长的比例
    trailLength: 0.45,

    // 内光晕强度：0.0 ~ 1.0
    glowIntensity: 1.0,

    // 光龙整体亮度：0.0 ~ 1.0
    trailIntensity: 1.0,

    // 光龙运动方向：1 顺时针，-1 逆时针
    direction: 1,

    // 光龙主体颜色（RGB）
    trailColor: [91, 61, 231],

    // 光龙外围柔光颜色（RGB）
    bloomColor: [105, 77, 244],

    // 光龙头部高亮颜色（RGB）
    highlightColor: [231, 220, 255],

    // 光龙主体最小和最大线宽（px）
    minLineWidth: 1.2,
    maxLineWidth: 3.8,

    // 光龙外围柔光模糊半径（px）
    bloomBlur: 10,

    // 光龙距离边框外沿的偏移（px）
    edgeInset: 2,

    // 光龙尾部的亮度衰减指数
    trailFalloff: 2.1
};


/* ==========================================
   光效初始化
   ========================================== */

const field = document.getElementById('glowField');
const textarea = document.getElementById('messageInput');
const halo = document.getElementById('glowHalo');
const canvas = document.getElementById('glowCanvas');
const ctx = canvas.getContext('2d');

let width = 0;
let height = 0;
let perimeter = 0;
let pathPoints = [];

let animationFrame = 0;
let startTime = 0;
let active = false;


/* ==========================================
   创建与 textarea 边缘一致的运动路径
   ========================================== */

const SVG_NS = 'http://www.w3.org/2000/svg';

const svg = document.createElementNS(SVG_NS, 'svg');

svg.setAttribute('width', '0');
svg.setAttribute('height', '0');
svg.setAttribute('aria-hidden', 'true');

svg.style.position = 'absolute';
svg.style.pointerEvents = 'none';

const rect = document.createElementNS(SVG_NS, 'rect');

svg.appendChild(rect);
field.appendChild(svg);


/* ==========================================
   更新 Canvas 尺寸和边缘路径
   ========================================== */

function resizeGlow() {

    const dpr = Math.min(
        window.devicePixelRatio || 1, 2
    );

    width = field.clientWidth;
    height = field.clientHeight;

    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const inset = GLOW_CONFIG.edgeInset;

    const radius = Math.max(
        0,
        parseFloat(
            getComputedStyle(field).borderTopLeftRadius
        ) - inset
    );

    rect.setAttribute('x', inset);
    rect.setAttribute('y', inset);

    rect.setAttribute(
        'width', Math.max(1, width - inset * 2)
    );

    rect.setAttribute(
        'height', Math.max(1, height - inset * 2)
    );

    rect.setAttribute('rx', radius);

    perimeter = rect.getTotalLength();

    // 提前缓存运动路径坐标，减少逐帧计算开销
    const count = Math.max(2, Math.ceil(perimeter));

    pathPoints = Array.from(
        { length: count },
        (_, i) => rect.getPointAtLength(
            i * perimeter / count
        )
    );
}

new ResizeObserver(resizeGlow).observe(field);

resizeGlow();


/* ==========================================
   获取边框任意位置的坐标
   ========================================== */

function getPathPoint(distance) {

    const normalized =
        ((distance % perimeter) + perimeter)
        % perimeter;

    const position =
        normalized / perimeter * pathPoints.length;

    const index = Math.floor(position);
    const fraction = position - index;

    const a = pathPoints[index];

    const b = pathPoints[
        (index + 1) % pathPoints.length
    ];

    return {
        x: a.x + (b.x - a.x) * fraction,
        y: a.y + (b.y - a.y) * fraction
    };
}

function rgba(rgb, alpha) {
    return `rgba(${rgb.join(',')},${alpha})`;
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function smoothstep(t) {
    return t * t * (3 - 2 * t);
}


/* ==========================================
   光龙绘制
   ========================================== */

function drawTrail(elapsed) {

    const config = GLOW_CONFIG;

    const phase =
        (elapsed / config.cycleDuration) % 1;

    const head =
        phase * perimeter * config.direction;

    const tail =
        perimeter * config.trailLength;

    const segments = Math.max(
        90, Math.ceil(tail / 3)
    );

    ctx.clearRect(0, 0, width, height);

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // 分三层绘制：外围柔光、主体、头部高亮
    for (let layer = 0; layer < 3; layer++) {

        for (let i = 0; i < segments; i++) {

            const t = i / segments;

            const brightness = Math.pow(
                t, config.trailFalloff
            );

            const a = getPathPoint(
                head - tail * (1 - t)
                * config.direction
            );

            const b = getPathPoint(
                head - tail *
                (1 - (i + 1) / segments)
                * config.direction
            );

            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);

            if (layer === 0) {

                // 外围柔光层
                ctx.lineWidth = 6 + brightness * 4;

                ctx.strokeStyle = rgba(
                    config.bloomColor,
                    brightness * 0.10
                );

                ctx.shadowBlur = config.bloomBlur;

                ctx.shadowColor = rgba(
                    config.bloomColor, 0.8
                );

            } else if (layer === 1) {

                // 光龙主体
                ctx.lineWidth =
                    config.minLineWidth +
                    brightness * (
                        config.maxLineWidth -
                        config.minLineWidth
                    );

                ctx.strokeStyle = rgba(
                    config.trailColor,
                    brightness * 0.96
                );

                ctx.shadowBlur = 4 * brightness;

                ctx.shadowColor = rgba(
                    config.trailColor, 0.8
                );

            } else {

                // 光龙头部高亮
                ctx.lineWidth = 0.7 + brightness * 0.9;

                ctx.strokeStyle = rgba(
                    config.highlightColor,
                    Math.pow(t, 5) * 0.98
                );

                ctx.shadowBlur = 0;
            }

            ctx.stroke();
        }
    }

    ctx.shadowBlur = 0;
}


/* ==========================================
   动画主循环
   ========================================== */

function animateGlow(now) {

    if (!active) return;

    const config = GLOW_CONFIG;
    const elapsed = now - startTime;

    const totalDuration =
        config.holdDuration +
        config.fadeOutDuration;

    // 动画完全结束
    if (elapsed >= totalDuration) {
        stopGlow();
        return;
    }

    // 淡入计算
    const fadeIn = config.fadeInDuration > 0
        ? smoothstep(clamp(
            elapsed / config.fadeInDuration, 0, 1
        ))
        : 1;

    // 淡出计算
    let fadeOut = 1;

    if (elapsed >= config.holdDuration) {

        const progress = config.fadeOutDuration > 0
            ? clamp(
                (elapsed - config.holdDuration)
                / config.fadeOutDuration,
                0, 1
            )
            : 1;

        fadeOut = 1 - smoothstep(progress);
    }

    const opacity = fadeIn * fadeOut;

    // 第一层：内扩散光晕
    halo.style.opacity = clamp(
        opacity * config.glowIntensity, 0, 1
    );

    // 第二层：循环运动的光龙
    canvas.style.opacity = clamp(
        opacity * config.trailIntensity, 0, 1
    );

    // 淡出期间仍维持原速运动
    drawTrail(elapsed);

    animationFrame =
        requestAnimationFrame(animateGlow);
}


/* ==========================================
   对外调用接口
   ========================================== */

// 开启光效
function startGlow() {

    cancelAnimationFrame(animationFrame);

    startTime = performance.now();
    active = true;

    animationFrame =
        requestAnimationFrame(animateGlow);
}

// 立即结束光效并清理画布
function stopGlow() {

    active = false;

    cancelAnimationFrame(animationFrame);

    halo.style.opacity = 0;
    canvas.style.opacity = 0;

    ctx.clearRect(0, 0, width, height);
}


/* ==========================================
   发送按钮绑定示例
   ========================================== */

document.getElementById('sendBtn')
    .addEventListener('click', () => {

        // 此处执行实际发送逻辑

        textarea.value = '';

        // 触发边缘动态光效
        startGlow();
    });

</script>
</body>
</html>

```

## **接入现有系统**

在现有发送逻辑中调用：

```
startGlow();
```

重复点击发送会重新计时，不会产生多个动画循环叠加的问题。

动画在第 500ms 开始淡出，第 800ms 完全结束，淡出期间光龙保持 0.6 秒/圈的运动速度。Canvas 和内光晕均采用绝对定位覆盖层，不占用额外布局空间。

以上为独立实现脚本，尚未接入 Drop2Tunnel 实际前端，也未修改仓库代码。