' wb-usage watchdog: make sure the panel is running (called by a Scheduled Task every 10 min).
' If panel\runtime\WorkBuddy-app.exe is not among running processes, start it hidden.
Option Explicit
Dim fso, root, exe, svc, procs, p, running, sh
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
exe = fso.BuildPath(root, "panel\runtime\WorkBuddy-app.exe")
If Not fso.FileExists(exe) Then WScript.Quit 0

running = False
Set svc = GetObject("winmgmts:\\.\root\cimv2")
Set procs = svc.ExecQuery("SELECT ExecutablePath FROM Win32_Process WHERE Name='WorkBuddy-app.exe'")
For Each p In procs
  If Not IsNull(p.ExecutablePath) Then
    If LCase(p.ExecutablePath) = LCase(exe) Then running = True
  End If
Next

If Not running Then
  Set sh = CreateObject("WScript.Shell")
  ' In case the caller inherited WorkBuddy's dev-shell variables.
  On Error Resume Next
  sh.Environment("Process").Remove "ELECTRON_RUN_AS_NODE"
  sh.Environment("Process").Remove "NODE_OPTIONS"
  On Error GoTo 0
  sh.Run """" & exe & """", 0, False
End If
