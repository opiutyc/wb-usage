"""Foreground watcher for the usage panel.

Prints "1" when the foreground window belongs to WorkBuddy (the main app, not
this panel) or to the panel process itself, "0 <who>" otherwise (who = exe name
of the foreground app + window title, for panel.log). Only prints on change.
"0" is emitted only after the foreground has been away for ~0.35s, so a quick
focus blip (tooltip, taskbar click) does not hide the capsule.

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
user32.GetForegroundWindow.restype = wt.HWND
user32.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int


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


def fg_info(fg, pid):
    """Describe the foreground window for the log: exe basename + title."""
    exe = ''
    path = proc_path(pid)
    if path:
        exe = path.replace('\\', '/').rsplit('/', 1)[-1]
    title = ''
    try:
        buf = ctypes.create_unicode_buffer(80)
        user32.GetWindowTextW(fg, buf, 80)
        title = buf.value.strip()
    except Exception:
        pass
    if title:
        return '%s pid=%d "%s"' % (exe or '?', pid, title[:40])
    return '%s pid=%d' % (exe or '?', pid)


def emit(line):
    sys.stdout.write(line + '\n')
    sys.stdout.flush()


def main():
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    own_pid = int(sys.argv[1]) if len(sys.argv) > 1 else -1
    last = None
    off_since = None
    while True:
        try:
            fg = user32.GetForegroundWindow()
            pid = wt.DWORD(0)
            if fg:
                user32.GetWindowThreadProcessId(fg, ctypes.byref(pid))
            path = proc_path(pid.value).lower()
            on = (pid.value == own_pid) or (path.endswith('workbuddy-app.exe') and 'wb-usage' not in path)
            now = time.time()
            if on:
                off_since = None
                if last is not True:
                    last = True
                    emit('1')
            elif last is not False:
                if off_since is None:
                    off_since = now
                if now - off_since >= 0.35:
                    last = False
                    emit('0 ' + fg_info(fg, pid.value))
        except Exception:
            import traceback
            traceback.print_exc(file=sys.stderr)
            sys.stderr.flush()
        time.sleep(0.15)
    return 0


if __name__ == '__main__':
    sys.exit(main())
