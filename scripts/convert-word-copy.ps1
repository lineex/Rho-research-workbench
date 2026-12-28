<#
.SYNOPSIS
Convert one trusted local Word document to a new sibling copy for Rho.
.EXAMPLE
.\scripts\convert-word-copy.ps1 -Path 'D:\project\paper.doc'
Open paper.rho.docx in Rho. After editing, save and export a legacy copy:
.\scripts\convert-word-copy.ps1 -Path 'D:\project\paper.rho.docx'
.DESCRIPTION
Windows desktop Word and PowerShell 7 (pwsh) are required. This runs locally by request,
either manually or from Rho. Keep the original: format conversion can change layout or
lose features, including macros. Check the result in Word before sharing.
#>
#requires -Version 7.0
[CmdletBinding()]
param([Parameter(Mandatory, Position=0)][string]$Path)

$ErrorActionPreference = 'Stop'
$source = Get-Item -LiteralPath $Path
if ($source -isnot [System.IO.FileInfo] -or $source.FullName.StartsWith('\\') -or
    ($source.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
    throw 'Choose a regular local Word file, not a directory, network path or link.'
}
if (Get-Item -LiteralPath $source.FullName -Stream 'Zone.Identifier' -ErrorAction SilentlyContinue) {
    throw 'Review downloaded files in Word before converting. Only trusted local files are supported.'
}
switch ($source.Extension.ToLowerInvariant()) {
    '.doc'  { $suffix = '.rho.docx'; $format = 12 }
    '.docx' { $suffix = '.legacy.doc'; $format = 0 }
    default { throw 'Expected .doc or .docx.' }
}
$destination = Join-Path $source.DirectoryName ($source.BaseName + $suffix)
if (Test-Path -LiteralPath $destination) { throw "Destination already exists: $destination" }
$temporary = Join-Path $source.DirectoryName ('rho-word-temp-' + [guid]::NewGuid().ToString('N') + $suffix)
$before = (Get-FileHash -LiteralPath $source.FullName -Algorithm SHA256).Hash

$app = New-Object -ComObject Word.Application
$owned = $false
$doc = $null
try {
    if ($app.Visible -or $app.Documents.Count -ne 0) { throw 'Expected a separate empty Word instance.' }
    $owned = $true
    $app.AutomationSecurity = 3 # msoAutomationSecurityForceDisable
    $app.DisplayAlerts = 0
    # ConfirmConversions=false, ReadOnly=true, AddToRecentFiles=false.
    Write-Verbose 'Reading the original file in desktop Word.'
    $doc = $app.Documents.Open($source.FullName, $false, $true, $false)
    if ($doc.HasVBProject) { throw 'Macro-enabled documents need a manual review in Word.' }
    $revisions = $doc.Revisions.Count
    $comments = $doc.Comments.Count
    Write-Verbose 'Writing a temporary converted copy.'
    $doc.SaveAs2($temporary, $format, $false, '', $false)
    $doc.Close(0)
    Write-Verbose 'Reopening the copy to verify format, revision and comment counts.'
    $doc = $app.Documents.Open($temporary, $false, $true, $false)
    if ($doc.SaveFormat -ne $format -or $doc.Revisions.Count -ne $revisions -or $doc.Comments.Count -ne $comments) {
        throw 'Word format, revision count or comment count changed. Review the original manually.'
    }
    $doc.Close(0)
    $doc = $null
    if ((Get-FileHash -LiteralPath $source.FullName -Algorithm SHA256).Hash -ne $before) {
        throw 'The original changed during conversion. Please retry.'
    }
    # File.Move without overwrite also protects a copy created during conversion.
    [System.IO.File]::Move($temporary, $destination)
    [pscustomobject]@{ Path = $destination; Revisions = $revisions; Comments = $comments }
} finally {
    if ($null -ne $doc) { try { $doc.Close(0) } catch {} }
    if ($owned) { $app.Quit(0) }
    [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($app)
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
}
