param(
    [Parameter(Mandatory)][ValidateSet('Exercise','Verify','Cleanup')][string]$Mode,
    [ValidateRange(1,65535)][int]$Port = 4000,
    [Guid]$ProjectId = [Guid]::Empty,
    [Guid]$RunId = [Guid]::Empty,
    [ValidatePattern('^[A-Z]{2,6}$')][string]$ProjectKey
)
$ErrorActionPreference = 'Stop'
if ($args.Count) { throw 'Unexpected options.' }
if ($Mode -eq 'Exercise') {
    if ($ProjectId -ne [Guid]::Empty -or $RunId -ne [Guid]::Empty) { throw 'Exercise creates a fresh project.' }
    $RunId = [Guid]::NewGuid()
} elseif ($ProjectId -eq [Guid]::Empty -or $RunId -eq [Guid]::Empty) {
    throw 'Provide ProjectId and RunId from the Exercise output.'
}
if ($Mode -eq 'Cleanup' -and -not $ProjectKey) { throw 'Cleanup requires ProjectKey from the Exercise output.' }
$api = "http://127.0.0.1:$Port/api"
$name = 'B45 test ' + $RunId.ToString('N')
$description = 'B45 isolated persistence check'
$unicodeTitle = 'B45 todo B ' + [char]0x0639 + [char]0x0631 + [char]0x0628 + [char]0x064A
$headers = @{}

function Invoke-CheckApi([string]$method,[string]$route,$body,[int]$expectedFailure = 0) {
    $request = @{ Uri = $api + $route; Method = $method; Headers = $headers; MaximumRedirection = 0; TimeoutSec = 20 }
    if ($null -ne $body) {
        $request.ContentType = 'application/json; charset=utf-8'
        $request.Body = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Compress))
    }
    try { $response = Invoke-RestMethod @request } catch {
        $status = [int]$_.Exception.Response.StatusCode
        if ($expectedFailure -ne 0 -and $status -eq $expectedFailure) { return }
        throw "Local API $method $route failed (HTTP status $status)."
    }
    if ($expectedFailure) { throw "Local API $method $route accepted a request expected to fail." }
    $response
}

function Get-TestState([Guid]$id) {
    $route = "/projects/$id"
    $project = (Invoke-CheckApi 'GET' $route).project
    if ($project.id -cne $id.ToString() -or $project.name -cne $name -or $project.description -cne $description) {
        throw 'Project does not match this persistence run.'
    }
    $sprints = @((Invoke-CheckApi 'GET' "$route/sprints").sprints)
    $first = $sprints | Where-Object name -CEQ 'B45 first'
    $second = $sprints | Where-Object name -CEQ 'B45 second'
    $todos = @((Invoke-CheckApi 'GET' "$route/todos").todos)
    $a = $todos | Where-Object title -CEQ 'B45 todo A'
    $b = $todos | Where-Object title -CEQ $unicodeTitle
    $differences = @(
        if ($sprints.Count -ne 2) { 'sprint count' }
        if ($todos.Count -ne 2) { 'todo count' }
        if ($first.status -cne 'completed') { 'first sprint name/status' }
        if ($second.status -cne 'planned') { 'second sprint name/status' }
        if ($second.goal -cne 'B45 edited goal') { 'second sprint goal' }
        if ($first.completedStats.carriedOver -ne 1) { 'carry-over count' }
        if ($a.status -cne 'done' -or -not $a.completedAt) { 'todo A title/completion' }
        if ($a.sprintId -cne $first.id) { 'todo A sprint' }
        if ($b.sprintId -cne $second.id) { 'todo B sprint' }
        if ($a.key -cne ($project.key + '-1')) { 'todo A key' }
        if ($b.key -cne ($project.key + '-2')) { 'todo B title/key' }
    )
    if ($differences.Count) {
        Write-Host ('Exercise differences: ' + ($differences -join ', '))
        throw 'Persisted test sprints or todos differ from the expected state.'
    }
    [pscustomobject]@{ RunId = $RunId; ProjectId = $id; ProjectKey = $project.key;
        CompletedSprint = $first.id; PlannedSprint = $second.id; CompletedTodo = $a.id; CarriedTodo = $b.id }
}

$email = Read-Host -Prompt 'Existing Kanbot account email'
if ($Mode -eq 'Exercise') {
    Invoke-CheckApi 'POST' '/auth/login' @{ email = $email; password = [Guid]::NewGuid().ToString('N') } 401
    Write-Host 'Incorrect password refused with HTTP 401.'
}
$secure = Read-Host -Prompt 'Existing Kanbot account password' -AsSecureString
try {
    if ($null -eq $secure -or $secure.Length -eq 0) { throw 'The account password is required.' }
    $credential = [System.Management.Automation.PSCredential]::new($email,$secure)
    $login = Invoke-CheckApi 'POST' '/auth/login' @{ email = $email; password = $credential.GetNetworkCredential().Password }
    if (-not $login.token) { throw 'Local login returned no token.' }
    $headers.Authorization = "Bearer $($login.token)"
    Remove-Variable login,credential
} finally {
    if ($null -ne $secure) { $secure.Dispose() }
}

if ($Mode -eq 'Verify') {
    $ai = Invoke-CheckApi 'GET' '/ai/status'
    $reportedMode = if ($ai.mode -cin @('ai','mock')) { $ai.mode } else { 'unknown' }
    Write-Host "Runtime AI mode: $reportedMode; expected Gemini model: $($ai.model -ceq 'gemini-3.5-flash-lite')"
}

if ($Mode -eq 'Cleanup') {
    $route = "/projects/$ProjectId"
    $current = (Invoke-CheckApi 'GET' $route).project
    if ($current.id -cne $ProjectId.ToString() -or $current.name -cne $name -or $current.key -cne $ProjectKey) {
        throw 'Cleanup refused: project ID, run marker or project key did not match.'
    }
    $null = Invoke-CheckApi 'DELETE' $route
    Invoke-CheckApi 'GET' $route $null 404
    Write-Host 'Test project removed.'
    return
}

if ($Mode -eq 'Exercise') {
    Write-Host "RunId=$RunId"
    $project = (Invoke-CheckApi 'POST' '/projects' @{ name = $name }).project
    $ProjectId = [Guid]$project.id
    Write-Host "ProjectId=$ProjectId"
    $route = "/projects/$ProjectId"
    $null = Invoke-CheckApi 'PATCH' $route @{ description = $description }
    $first = (Invoke-CheckApi 'POST' "$route/sprints" @{ name = 'B45 first' }).sprint
    $second = (Invoke-CheckApi 'POST' "$route/sprints" @{ name = 'B45 second' }).sprint
    $null = Invoke-CheckApi 'PATCH' "/sprints/$($second.id)" @{ goal = 'B45 edited goal' }
    $null = Invoke-CheckApi 'POST' "/sprints/$($first.id)/start" @{}
    $a = (Invoke-CheckApi 'POST' "$route/todos" @{ title = 'B45 todo A' }).todo
    $b = (Invoke-CheckApi 'POST' "$route/todos" @{ title = 'B45 todo B' }).todo
    $null = Invoke-CheckApi 'POST' "/todos/$($a.id)/move" @{ sprintId = $first.id; position = 0 }
    $null = Invoke-CheckApi 'POST' "/todos/$($b.id)/move" @{ sprintId = $first.id; position = 0 }
    $board = Invoke-CheckApi 'GET' "/sprints/$($first.id)/todos"
    if (($board.columns.todo.id -join ',') -cne "$($b.id),$($a.id)") { throw 'Todo order differs.' }
    $null = Invoke-CheckApi 'PATCH' "/todos/$($a.id)" @{ status = 'done' }
    $null = Invoke-CheckApi 'PATCH' "/todos/$($b.id)" @{ title = $unicodeTitle }
    $null = Invoke-CheckApi 'POST' "/sprints/$($first.id)/complete" @{ moveUnfinishedTo = $second.id }
}

$state = Get-TestState $ProjectId
$state | ConvertTo-Json -Compress
