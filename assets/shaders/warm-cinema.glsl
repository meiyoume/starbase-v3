// 影院暖色 — 真实色温矩阵偏移（提暖红黄高光、微降蓝通道）+ 轻胶片对比
//
// ⚠ 关键：`MAIN` hook 拿到的是**线性光**，按 sRGB 数值算的增益会被后续
// 色彩管理几乎完全抵消（实测 R-B 变化 0.00）。所以这里挂 `OUTPUT`，
// 那时已经是显示空间，矩阵偏移能 1:1 落到像素上。
//
//!DESC Starbase 影院暖色
//!HOOK OUTPUT
//!BIND HOOKED
//!WIDTH HOOKED.w
//!HEIGHT HOOKED.h

const vec3 WARM_GAIN = vec3(1.075, 1.015, 0.905);  // R+7.5% G+1.5% B-9.5%

vec4 hook() {
    vec2 p = HOOKED_pos;
    vec3 c = HOOKED_tex(p).rgb;

    // ① 色温增益（显示空间直接生效）
    c *= WARM_GAIN;

    // ② 高光暖化：亮部额外偏向橙黄（模拟胶片高光）
    float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
    float hi = smoothstep(0.55, 1.0, luma);
    c.r += hi * 0.030;
    c.g += hi * 0.016;

    // ③ 轻胶片 S 曲线：暗部微压、亮部微提（中灰锚定）
    float l2 = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c += (c - vec3(l2)) * 0.06;                       // 轻提饱和
    c = mix(c * 0.975, c + (1.0 - c) * 0.035, smoothstep(0.30, 0.80, vec3(l2)));

    return vec4(clamp(c, 0.0, 1.0), HOOKED_tex(p).a);
}
