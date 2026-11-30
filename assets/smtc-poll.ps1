# smtc-poll.ps1 — Polls Windows System Media Transport Controls every 2 seconds
# Outputs one JSON line per tick to stdout.
# Spawned by Browzzer Electron main process as a child PowerShell process.

Add-Type -AssemblyName System.Runtime.WindowsRuntime

# Grab the single AsTask<IAsyncOperation<T>> overload we need
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
}

# Load the WinRT type (registers it without storing the result)
[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime] | Out-Null

while ($true) {
    try {
        $manager = Await `
            ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) `
            ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])

        $session = $manager.GetCurrentSession()

        if ($null -ne $session) {
            $media    = Await ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
            $pb       = $session.GetPlaybackInfo()
            $timeline = $session.GetTimelineProperties()

            $obj = [ordered]@{
                status     = [string]$pb.PlaybackStatus   # e.g. "Playing", "Paused", "Stopped"
                title      = if ($media.Title)       { $media.Title }       else { '' }
                artist     = if ($media.Artist)      { $media.Artist }      else { '' }
                album      = if ($media.AlbumTitle)  { $media.AlbumTitle }  else { '' }
                appId      = $session.SourceAppUserModelId
                positionMs = [long]$timeline.Position.TotalMilliseconds
                durationMs = [long]$timeline.EndTime.TotalMilliseconds
            }
            $obj | ConvertTo-Json -Compress
        } else {
            '{"status":"NoSession","title":"","artist":"","album":"","appId":"","positionMs":0,"durationMs":0}'
        }
    } catch {
        '{"status":"Error","title":"","artist":"","album":"","appId":"","positionMs":0,"durationMs":0}'
    }

    [System.Console]::Out.Flush()
    Start-Sleep -Seconds 2
}
