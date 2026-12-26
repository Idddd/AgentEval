param(
  [string]$Image,
  [ValidatePattern('^[a-z0-9][a-z0-9-]{0,80}$')]
  [string]$ReleaseName,
  [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
$taskRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$version = & node (Join-Path $taskRoot 'scripts/marketplace-version.mjs') --release
if ($LASTEXITCODE -ne 0) { throw 'Invalid release metadata.' }
if (!$Image) { $Image = "ghcr.io/idddd/tali-ui-demo:$version" }
if (!$Image.EndsWith(":$version")) { throw "Expected image tag $version" }
$repository = $Image.Substring(0, $Image.LastIndexOf(':'))
if (!$ReleaseName) { $ReleaseName = "marketplace-v3-$($version.Replace('.', '-'))-offline" }
$releaseRoot = Join-Path $taskRoot ".artifacts/releases/$ReleaseName"
if (Test-Path -LiteralPath $releaseRoot) { throw 'Release directory already exists; preserve the previous package or choose a new release path.' }
if (-not $SkipBuild) {
  & docker build --platform linux/amd64 -f (Join-Path $taskRoot 'deploy/Dockerfile.marketplace') --build-arg TALI_UI_DEMO_CHART_VERSION=$version --build-arg TALI_UI_DEMO_IMAGE_REPOSITORY=$repository --build-arg TALI_UI_DEMO_IMAGE_TAG=$version -t $Image $taskRoot
  if ($LASTEXITCODE -ne 0) { throw 'Marketplace image build failed.' }
  & node (Join-Path $taskRoot 'scripts/uat/verify-ui-isolation.mjs') $Image (Join-Path $taskRoot '.artifacts/mock-isolation-runtime.json')
  if ($LASTEXITCODE -ne 0) { throw 'Image isolation verification failed.' }
}
$imageId = & docker image inspect $Image --format '{{.Id}}'
if ($LASTEXITCODE -ne 0) { throw 'Marketplace image is missing.' }
$platform = & docker image inspect $Image --format '{{.Os}}/{{.Architecture}}'
if ($LASTEXITCODE -ne 0 -or $platform -ne 'linux/amd64') { throw 'Offline release requires a Linux amd64 image.' }
$evidence = Get-Content -LiteralPath (Join-Path $taskRoot '.artifacts/mock-isolation-runtime.json') -Raw | ConvertFrom-Json
if ($evidence.imageId -ne $imageId -or $evidence.cases.Count -lt 16 -or @($evidence.cases | Where-Object { $_.uiHealth -ne 200 -or $_.errorStatus -ne 503 }).Count -gt 0) { throw 'Passing isolation evidence does not match the image being packaged.' }
New-Item -ItemType Directory -Path $releaseRoot -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $taskRoot 'deploy/helm/tali-ui-demo') -Destination (Join-Path $releaseRoot 'helm') -Recurse
$chartValues = Join-Path $releaseRoot 'helm/values.yaml'
$values = [IO.File]::ReadAllText($chartValues).Replace('tag: dev', "tag: `"$version`"").Replace('repository: ghcr.io/idddd/tali-ui-demo', "repository: $repository")
[IO.File]::WriteAllText($chartValues, $values)
Copy-Item -LiteralPath (Join-Path $taskRoot 'deploy/values.uat.example.yaml') -Destination (Join-Path $releaseRoot 'values.uat.yaml')
Copy-Item -LiteralPath (Join-Path $taskRoot 'deploy/values.evaluation.example.yaml') -Destination (Join-Path $releaseRoot 'values.evaluation.yaml')
Copy-Item -LiteralPath (Join-Path $taskRoot 'docs/marketplace-guardrail-evaluation.md') -Destination (Join-Path $releaseRoot 'marketplace-guardrail-evaluation.md')
$guide = [IO.File]::ReadAllText((Join-Path $taskRoot 'deploy/v2/UAT-token-config.md'))
[IO.File]::WriteAllText((Join-Path $releaseRoot 'UAT-token-config.md'), $guide.Replace('../values.evaluation.example.yaml','values.evaluation.yaml'))
foreach ($doc in @('2026-11-05-f5-integration.md','2026-11-05-nemo-import.md','2026-11-05-swagger-audit.md')) {
  Copy-Item -LiteralPath (Join-Path $taskRoot "docs/uat/$doc") -Destination (Join-Path $releaseRoot $doc)
}
Copy-Item -LiteralPath (Join-Path $taskRoot 'docs/resource-api.md') -Destination (Join-Path $releaseRoot 'resource-api.md')
Copy-Item -LiteralPath (Join-Path $taskRoot 'docs/integration-api.md') -Destination (Join-Path $releaseRoot 'integration-api.md')
Copy-Item -LiteralPath (Join-Path $taskRoot 'docs/uat/2026-10-29-v3-three-input-fallback.md') -Destination (Join-Path $releaseRoot 'three-input-configuration.md')
Copy-Item -LiteralPath (Join-Path $taskRoot 'deploy/v2/accounts.example.json') -Destination (Join-Path $releaseRoot 'accounts.json')
Copy-Item -LiteralPath (Join-Path $taskRoot "docs/uat/v$version-release-validation.md") -Destination (Join-Path $releaseRoot 'release-validation.md')
Copy-Item -LiteralPath (Join-Path $taskRoot 'scripts/uat/verify-ui-isolation.mjs') -Destination (Join-Path $releaseRoot 'verify-ui-isolation.mjs')
Copy-Item -LiteralPath (Join-Path $taskRoot '.artifacts/mock-isolation-runtime.json') -Destination (Join-Path $releaseRoot 'isolation-test-results.json')
foreach ($name in @('README.md','database.env.example','marketplace.env.example','nemo.env.example','f5.env.example','check-nemo.mjs')) {
  Copy-Item -LiteralPath (Join-Path $taskRoot "deploy/v2/$name") -Destination (Join-Path $releaseRoot $name)
}
$sourceRef = & git -C $taskRoot rev-parse HEAD
$dirty = @(& git -C $taskRoot status --porcelain).Count -gt 0
$manifest = @{ image = $Image; imageId = $imageId; platform = $platform; sourceBase = $sourceRef; sourceIncludesWorkingTreeChanges = $dirty; uiHealthEndpoint = '/api/health'; realDiagnosticsEndpoint = '/api/nmgr/ready'; isolationEvidence = 'isolation-test-results.json'; nemoVerifiedCommit = '9a1971b81b38e2848641289cf7ce51aab544be28'; f5Validation = 'documented-contract-tests-only; target-instance acceptance required'; builtAt = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json
[IO.File]::WriteAllText((Join-Path $releaseRoot 'manifest.json'), $manifest, [Text.UTF8Encoding]::new($false))
& docker save --output (Join-Path $releaseRoot 'marketplace-v3.tar') $Image
if ($LASTEXITCODE -ne 0) { throw 'Image export failed.' }
$checks = Get-ChildItem -LiteralPath $releaseRoot -File -Recurse | Sort-Object FullName | ForEach-Object {
  $relative = $_.FullName.Substring($releaseRoot.Length + 1).Replace('\','/')
  (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant() + '  ' + $relative
}
[IO.File]::WriteAllText((Join-Path $releaseRoot 'SHA256SUMS'), ($checks -join "`n") + "`n", [Text.UTF8Encoding]::new($false))
$zip = $releaseRoot + '.zip'
Compress-Archive -LiteralPath $releaseRoot -DestinationPath $zip -CompressionLevel Optimal
Write-Output "Offline release: $zip"
$zipHash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText(($zip + '.sha256'), "$zipHash  $ReleaseName.zip`n", [Text.UTF8Encoding]::new($false))
Write-Output ('SHA256: ' + $zipHash)
