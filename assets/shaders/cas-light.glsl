// CAS 锐化（轻）— AMD FidelityFX Contrast Adaptive Sharpening，强度 0.35
//
// 用 mpv 用户着色器的标准写法：`HOOKED_tex(HOOKED_pos + 偏移/HOOKED_size)`。
// ⚠ 不能只用 `HOOKED_texOff(vec2(0,0))` 当作"中心点" —— texOff 的语义是
// "相对当前计算像素的偏移"，在 HOOK 阶段配合 `HOOKED_pos` 才有确定值。
//
//!DESC Starbase CAS 锐化
//!HOOK MAIN
//!BIND HOOKED
//!WIDTH HOOKED.w
//!HEIGHT HOOKED.h

// 锐化强度：0.35 / 0.65 / 0.95（三档各自的文件里改这一行）
const float CAS_STRENGTH = 0.35;

vec4 hook() {
    vec2 px = 1.0 / HOOKED_size;
    vec2 p = HOOKED_pos;

    vec3 c = HOOKED_tex(p).rgb;
    vec3 l = HOOKED_tex(p - vec2(px.x, 0.0)).rgb;
    vec3 r = HOOKED_tex(p + vec2(px.x, 0.0)).rgb;
    vec3 u = HOOKED_tex(p - vec2(0.0, px.y)).rgb;
    vec3 d = HOOKED_tex(p + vec2(0.0, px.y)).rgb;

    vec3 mn = min(min(min(l, r), min(u, d)), c);
    vec3 mx = max(max(max(l, r), max(u, d)), c);
    vec3 contrast = mx - mn;

    // 自适应权重：平坦区域接近 1（满强度锐化），强边缘处趋近 0（避免白边）
    vec3 w = 1.0 / (1.0 + 8.0 * contrast);
    vec3 outC = c + CAS_STRENGTH * w * (c * 4.0 - l - r - u - d);

    return vec4(clamp(outC, 0.0, 1.0), HOOKED_tex(p).a);
}
