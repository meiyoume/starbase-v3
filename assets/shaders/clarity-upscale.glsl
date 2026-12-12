// 微对比度通透重建 — 局部对比度 + 微细节增强（4K 原画也明显更通透立体）
//
// 与 CAS 互补：CAS 强化**边缘**，这里强化**局部对比度**（宽半径），
// 云层/布料/皮肤纹理会更"浮"出来，且不会产生边缘白边。
//
// ⚠ 挂 `OUTPUT`（显示空间）：`MAIN` 是线性光，用同样的系数几乎看不出差别。
//
//!DESC Starbase 通透重建
//!HOOK OUTPUT
//!BIND HOOKED
//!WIDTH HOOKED.w
//!HEIGHT HOOKED.h

const float CLARITY_AMOUNT = 0.22;   // 局部对比度
const float DETAIL_AMOUNT = 0.14;    // 微细节

vec4 hook() {
    vec2 px = 1.0 / HOOKED_size;
    vec2 p = HOOKED_pos;

    vec3 c = HOOKED_tex(p).rgb;

    // 宽半径（±2px）高斯基准
    vec3 blur = vec3(0.0);
    blur += HOOKED_tex(p + vec2(-2.0 * px.x, 0.0)).rgb * 0.0625;
    blur += HOOKED_tex(p + vec2(-1.0 * px.x, 0.0)).rgb * 0.2500;
    blur += HOOKED_tex(p + vec2( 0.0,        0.0)).rgb * 0.3750;
    blur += HOOKED_tex(p + vec2( 1.0 * px.x, 0.0)).rgb * 0.2500;
    blur += HOOKED_tex(p + vec2( 2.0 * px.x, 0.0)).rgb * 0.0625;

    // 局部对比度：原图 - 低频，再按比例加回
    vec3 localContrast = (c - blur) * CLARITY_AMOUNT;

    // 微细节：±1px 高频
    vec3 near = (HOOKED_tex(p + vec2(-px.x, 0.0)).rgb
               + HOOKED_tex(p + vec2(px.x, 0.0)).rgb
               + HOOKED_tex(p + vec2(0.0, -px.y)).rgb
               + HOOKED_tex(p + vec2(0.0, px.y)).rgb) * 0.25;
    vec3 fine = (c - near) * DETAIL_AMOUNT;

    return vec4(clamp(c + localContrast + fine, 0.0, 1.0), HOOKED_tex(p).a);
}
