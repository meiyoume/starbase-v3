# 旧版管线（v4.2.3 及以前）的忠实复刻：960×540 一刀切 + Bilinear 三重 + 4K 输出封顶 720P。
# 只用于验收对照，不参与产品运行。
import os
import json
from fractions import Fraction

import vapoursynth as vs

core = vs.core
core.max_cache_size = 512
_here = os.path.dirname(os.path.abspath(__file__))
_cfg = {}
try:
    with open(os.path.join(_here, 'rife-config.json'), 'r', encoding='utf-8') as _f:
        _cfg = json.load(_f)
except Exception:
    _cfg = {}

_cfg_fps = float(_cfg.get('fps') or 0)
_cfg_src_fps = float(_cfg.get('srcFps') or 0)

_dll = None
for _p in (os.environ.get('PATH') or '').split(os.pathsep):
    if not _p:
        continue
    _c = os.path.join(_p, 'RIFE.dll')
    if os.path.isfile(_c):
        _dll = _c
        break
if _dll is None:
    raise RuntimeError('找不到 RIFE.dll')
if not hasattr(core, 'rife'):
    core.std.LoadPlugin(path=_dll)
_model_dir = os.path.join(os.path.dirname(_dll), 'models', 'rife-v4.6_ensembleFalse')

src = video_in
src_fps = _cfg_src_fps or 24.0
try:
    f = (Fraction(_cfg_fps).limit_denominator(12) / Fraction(src_fps).limit_denominator(12)).limit_denominator(6)
    fn, fd = min(max(1, f.numerator), 8), min(max(1, f.denominator), 4)
except Exception:
    fn, fd = 2, 1

_SRC_W = int(src.width)
_SRC_H = int(src.height)
_FLOW_W = _SRC_W
if _SRC_W > 1000:
    _FLOW_W = 960
_FLOW_H = int(round(_SRC_H * (_FLOW_W / float(_SRC_W)))) // 2 * 2
_SCALE_FLOW = _FLOW_W < _SRC_W - 2
_uhd = (_SRC_W >= 2560 or _SRC_H >= 1440) or _cfg_fps >= 60

if _SCALE_FLOW:
    rgb = core.resize.Bilinear(src, width=_FLOW_W, height=_FLOW_H, format=vs.RGBS, matrix_in_s='709')
else:
    rgb = core.resize.Bilinear(src, format=vs.RGBS, matrix_in_s='709')

interp = core.rife.RIFE(rgb, model=23, factor_num=fn, factor_den=fd,
                        model_path=_model_dir, gpu_thread=3, uhd=_uhd, sc=True,
                        gpu_id=int((_cfg or {}).get('gpuId', -1)))

if _SCALE_FLOW:
    _OUT_W = 1280 if _SRC_W >= 2560 else min(_SRC_W, 1920)
    _OUT_H = int(round(_SRC_H * (_OUT_W / float(_SRC_W)))) // 2 * 2
else:
    _OUT_W = _SRC_W
    _OUT_H = _SRC_H
out = core.resize.Bilinear(interp, width=_OUT_W, height=_OUT_H, format=src.format.id, matrix_s='709')
out = core.std.AssumeFPS(out, fpsnum=int(round(src_fps * fn)), fpsden=fd)
out.set_output()
