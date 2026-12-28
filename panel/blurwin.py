"""Win10 blur + window-shape helper (persistent daemon).

Run:  python -u blurwin.py --daemon
Commands on stdin (one per line):
  blur <hwnd> <state> <color>   state 3 = BLURBEHIND, 0 = off; color = 0xAABBGGRR
  rgn <n> x1 y1 x2 y2 r ...     union of n round rects (physical px, window-relative)
  rgnclear                      remove window region (crisp rectangular window)
  quit

Why the region: Win10 accent blur covers the WHOLE window rectangle and does not
follow border-radius or transparent holes. SetWindowRgn (experimentally verified)
clips the DWM blur too, so we shape the window to card + capsule => no fuzzy
fringe on the top strip / gap / bottom-left / rounded corners.
"""
import ctypes
import ctypes.wintypes as wt
import sys

user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32
try:
    user32.SetProcessDPIAware()
except Exception:
    pass


class ACCENTPOLICY(ctypes.Structure):
    _fields_ = [("AccentState", ctypes.c_int), ("AccentFlags", ctypes.c_int),
                ("GradientColor", ctypes.c_uint), ("AnimationId", ctypes.c_int)]


class WINCOMPATTRDATA(ctypes.Structure):
    _fields_ = [("Attribute", ctypes.c_int), ("Data", ctypes.c_void_p),
                ("SizeOfData", ctypes.c_size_t)]


_swca = user32.SetWindowCompositionAttribute
_swca.argtypes = [wt.HWND, ctypes.POINTER(WINCOMPATTRDATA)]
_swca.restype = ctypes.c_int

_hwnd = None
_last_rgn = None


def do_blur(state, color):
    ap = ACCENTPOLICY()
    ap.AccentState = state
    ap.AccentFlags = 2
    ap.GradientColor = color
    ap.AnimationId = 0
    wd = WINCOMPATTRDATA(19, ctypes.cast(ctypes.pointer(ap), ctypes.c_void_p),
                         ctypes.sizeof(ACCENTPOLICY))
    _swca(_hwnd, ctypes.byref(wd))


def do_rgn(vals):
    total = None
    for i in range(0, len(vals), 5):
        x1, y1, x2, y2, rad = vals[i:i + 5]
        hr = gdi32.CreateRoundRectRgn(x1, y1, x2 + 1, y2 + 1, rad, rad)
        if total is None:
            total = hr
        else:
            gdi32.CombineRgn(total, total, hr, 2)  # RGN_OR
            gdi32.DeleteObject(hr)
    if total is not None:
        user32.SetWindowRgn(_hwnd, total, True)


def main():
    global _hwnd, _last_rgn
    for line in sys.stdin:
        p = line.split()
        if not p:
            continue
        cmd = p[0]
        try:
            if cmd == 'hwnd':
                _hwnd = int(p[1])
                _last_rgn = None
            elif cmd == 'blur':
                h = int(p[1])
                state = int(p[2])
                color = int(p[3], 16) if len(p) > 3 else 0
                if _hwnd != h:
                    _hwnd = h
                    _last_rgn = None
                do_blur(state, color)
            elif cmd == 'rgn':
                if _hwnd is None:
                    continue
                vals = [int(v) for v in p[2:]]
                sig = tuple(vals)
                if sig == _last_rgn:
                    continue
                _last_rgn = sig
                do_rgn(vals)
            elif cmd == 'rgnclear':
                if _hwnd is not None:
                    user32.SetWindowRgn(_hwnd, None, True)
                    _last_rgn = None
            elif cmd == 'quit':
                break
        except Exception as e:  # keep daemon alive no matter what
            sys.stderr.write('blurwin err: %s\n' % e)
            sys.stderr.flush()
    return 0


if __name__ == '__main__':
    sys.exit(main())
