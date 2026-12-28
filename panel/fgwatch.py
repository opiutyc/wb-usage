"""Foreground watcher for the usage panel.

Prints "1" when the foreground window belongs to WorkBuddy (the main app, not
this panel) or to the panel process itself, "0" otherwise. Only prints on change.

Usage:  python -u fgwatch.py <panel_pid>
"""
import ctypes
import ctypes.wintypes as wt
import sys
import time

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32

PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

kernel32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
kernel32.OpenProcess.restype = wt.HANDLE
kernel32.QueryFullProcessImageNameW.argtypes = [wt.HANDLE, wt.DWORD, wt.LPWSTR, ctypes.POINTER(wt.DWORD)]
kernel32.QueryFullProcessImageNameW.restype = wt.BOOL
kernel32.CloseHandle.argtypes = [wt.HANDLE]
kernel32.CloseHandle.restype = wt.BOOL
user32.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
user32.GetWindowThreadProcessId.restype = wt.DWORD


def proc_path(pid):
    if not pid:
        return ''
    h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        return ''
    try:
        buf = ctypes.create_unicode_buffer(1024)
        size = wt.DWORD(1024)
        if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
            return buf.value
        return ''
    finally:
        kernel32.CloseHandle(h)


def main():
    own_pid = int(sys.argv[1]) if len(sys.argv) > 1 else -1
    last = None
    while True:
        fg = user32.GetForegroundWindow()
        pid = wt.DWORD(0)
        if fg:
            user32.GetWindowThreadProcessId(fg, ctypes.byref(pid))
        path = proc_path(pid.value).lower()
        on = (pid.value == own_pid) or (path.endswith('workbuddy-app.exe') and 'wb-usage' not in path)
        if on != last:
            last = on
            sys.stdout.write('1\n' if on else '0\n')
            sys.stdout.flush()
        time.sleep(0.15)
    return 0


if __name__ == '__main__':
    sys.exit(main())
