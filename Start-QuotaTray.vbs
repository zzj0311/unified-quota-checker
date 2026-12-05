Set files = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
root = files.GetParentFolderName(WScript.ScriptFullName)
If files.FileExists(files.BuildPath(root, "portable-release.json")) Then
    parent = files.GetParentFolderName(root)
    pointer = files.BuildPath(parent, ".quota-active-release")
    If files.FileExists(pointer) Then
        Set pointerReader = files.OpenTextFile(pointer, 1)
        folder = Trim(pointerReader.ReadAll)
        pointerReader.Close
        Set pattern = New RegExp
        pattern.Pattern = "^unified-quota-checker-v[0-9]+\.[0-9]+\.[0-9]+-windows-x64$"
        If pattern.Test(folder) Then
            candidate = files.BuildPath(parent, folder)
            If files.FileExists(files.BuildPath(candidate, "portable-release.json")) And files.FileExists(files.BuildPath(candidate, ".installed-sha256")) And files.FileExists(files.BuildPath(candidate, "QuotaTray.ps1")) Then
                root = candidate
            End If
        End If
    End If
End If
shell.CurrentDirectory = root
powershell = shell.ExpandEnvironmentStrings("%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe")
command = Chr(34) & powershell & Chr(34) & " -NoLogo -NoProfile -STA -ExecutionPolicy RemoteSigned -File " & Chr(34) & files.BuildPath(root, "QuotaTray.ps1") & Chr(34)
If WScript.Arguments.Named.Exists("Verify") Then
    WScript.Quit shell.Run(command & " -Verify", 0, True)
Else
    shell.Run command, 0, False
End If
