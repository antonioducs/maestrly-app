import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { AUDIT_TARGETS } from '../../scripts/audit-dependencies.mjs'

const root = path.resolve(import.meta.dirname, '../..')
const workflows = path.join(root, '.github', 'workflows')

function read(relative) {
  return readFileSync(path.join(root, relative), 'utf8')
}

test('GitHub Actions use immutable revisions with version comments', () => {
  for (const file of readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name))) {
    const source = readFileSync(path.join(workflows, file), 'utf8')
    for (const [index, line] of source.split('\n').entries()) {
      const match = /^\s*-\s+uses:\s*([^\s#]+)(?:\s+#\s*(.+))?$/.exec(line)
      if (!match || match[1].startsWith('./') || match[1].startsWith('docker://')) continue
      const separator = match[1].lastIndexOf('@')
      const revision = separator >= 0 ? match[1].slice(separator + 1) : ''
      assert.match(revision, /^[0-9a-f]{40}$/, `${file}:${index + 1} must pin a full commit SHA`)
      assert.match(match[2] ?? '', /^v\d+(?:\.\d+){0,2}\b/, `${file}:${index + 1} must retain a version comment`)
    }
  }
})

test('main ruleset has no bypass and requires every stable check', () => {
  const ruleset = JSON.parse(read('.github/rulesets/main.json'))
  assert.equal(ruleset.name, 'Protect main')
  assert.equal(ruleset.target, 'branch')
  assert.equal(ruleset.enforcement, 'active')
  assert.deepEqual(ruleset.bypass_actors, [])
  assert.deepEqual(ruleset.conditions.ref_name, { exclude: [], include: ['~DEFAULT_BRANCH'] })

  const rules = new Map(ruleset.rules.map((rule) => [rule.type, rule]))
  for (const type of ['deletion', 'non_fast_forward', 'required_linear_history']) assert.ok(rules.has(type), type)
  const pullRequest = rules.get('pull_request')?.parameters
  assert.equal(pullRequest?.required_approving_review_count, 0)
  assert.equal(pullRequest?.required_review_thread_resolution, true)
  assert.deepEqual(pullRequest?.allowed_merge_methods, ['squash'])

  const contexts = rules
    .get('required_status_checks')
    ?.parameters.required_status_checks.map((check) => check.context)
    .sort()
  assert.deepEqual(contexts, ['Dependency policy', 'Linux', 'Secret history', 'Windows', 'macOS'].sort())
})

test('package smoke validates packaging changes and cannot publish', () => {
  const source = read('.github/workflows/package-smoke.yml')
  const triggerBlock = /^on:\n([\s\S]*?)^permissions:/m.exec(source)?.[1] ?? ''
  const triggers = [...triggerBlock.matchAll(/^ {2}([a-z_]+):/gm)].map((match) => match[1]).sort()

  assert.deepEqual(triggers, ['pull_request', 'schedule', 'workflow_dispatch'])
  assert.match(triggerBlock, /^ {2}pull_request:\n {4}branches: \[main\]\n {4}paths:/m)
  assert.doesNotMatch(source, /actions\/upload-artifact|\bgh release\b|--publish|\bnpm publish\b/i)
  const manifest = JSON.parse(read('package.json'))
  const packageScripts = [...source.matchAll(/^\s+package-script: ([A-Za-z0-9:_-]+)$/gm)].map((match) => match[1])
  for (const script of packageScripts) {
    assert.ok(manifest.scripts?.[script], `package smoke references missing root script: ${script}`)
  }

  const packagedDesktopSmoke = read('scripts/smoke-packaged-desktop.mjs')
  assert.match(packagedDesktopSmoke, /const launchTimeoutMs = 300_000/)
  assert.match(packagedDesktopSmoke, /timeout: launchTimeoutMs/)
  assert.match(packagedDesktopSmoke, /firstWindow\(\{ timeout: launchTimeoutMs \}\)/)
})

test('bot fleet workflow builds the server images and runs real containers without publishing', () => {
  const source = read('.github/workflows/bot-fleet.yml')
  const triggerBlock = /^on:\n([\s\S]*?)^permissions:/m.exec(source)?.[1] ?? ''
  const triggers = [...triggerBlock.matchAll(/^ {2}([a-z_]+):/gm)].map((match) => match[1]).sort()
  assert.deepEqual(triggers, ['pull_request', 'push', 'schedule', 'workflow_dispatch'])
  assert.match(source, /^permissions:\n {2}contents: read$/m)
  assert.doesNotMatch(source, /packages: write|docker\/login-action|push: true|ghcr\.io|pull_request_target/)
  assert.match(source, /node scripts\/bot-fleet-images\.mjs --platform linux\/amd64/)
  assert.match(source, /npm run test:e2e:bot-fleet/)
  for (const glob of ['deploy/bot-fleet/**', 'apps/bot-gateway/**', 'packages/bot-fleet-protocol/**', 'apps/desktop/src/main/fleet/**', 'package-lock.json'])
    assert.ok(triggerBlock.includes(`- ${glob}`), glob)
})

test('mobile iOS workflow uploads tagged versions of main and submits only on request, through its environment', () => {
  const source = read('.github/workflows/mobile-ios.yml')
  const mobile = JSON.parse(read('apps/mobile/package.json'))
  const triggerBlock = /^on:\n([\s\S]*?)^permissions:/m.exec(source)?.[1] ?? ''
  const triggers = [...triggerBlock.matchAll(/^ {2}([a-z_]+):/gm)].map((match) => match[1])

  assert.deepEqual(triggers, ['push', 'workflow_dispatch'])
  assert.match(triggerBlock, /^ {2}push:\n {4}tags:\n {6}- "mobile-v\*"\n {2}workflow_dispatch:/m)
  assert.doesNotMatch(triggerBlock, /branches|pull_request/)
  // A tag uploads only the version it names, and only from main.
  const tagStep = /- name: Check the tag\n\s+if: github\.event_name == 'push'\n[\s\S]*?(?=\n {6}- name: )/
  const tagCheck = tagStep.exec(source)?.[0]
  assert.ok(tagCheck, 'tag runs check their tag')
  assert.match(tagCheck, /"\$GITHUB_REF_NAME" != "mobile-v\$version"/)
  assert.match(tagCheck, /git merge-base --is-ancestor HEAD origin\/main/)
  assert.ok(source.indexOf('- name: Check the tag') < source.indexOf('- name: Install dependencies'))
  assert.match(source, /^permissions:\n {2}contents: read$/m)
  assert.match(source, /^concurrency:\n {2}group: mobile-ios\n {2}cancel-in-progress: false$/m)
  assert.match(source, /^ {4}environment: mobile-ios$/m)
  assert.match(source, /- name: Check the app\n\s+run: npm run check:mobile\n/)
  // Every step that publishes waits for the checks, and only the steps that need a credential get it.
  const steps = source.split(/\n(?= {6}- name: )/)
  const checks = steps.findIndex((step) => step.includes('npm run check:mobile'))
  steps.forEach((step, index) => {
    if (/secrets\./.test(step)) assert.ok(index > checks, `credentials before the checks: ${step.split('\n')[0]}`)
  })
  assert.doesNotMatch(source.slice(0, source.indexOf('\n    steps:')), /secrets\./)
  for (const match of source.matchAll(/eas-cli@(\S+)/g)) {
    assert.match(match[1], /^\d+\.\d+\.\d+$/, 'pin the EAS CLI version')
  }
  assert.match(
    source,
    /eas-cli@[\d.]+ build --platform ios --profile production --non-interactive --wait --auto-submit/
  )
  assert.match(
    source,
    /- name: Build on EAS and upload to TestFlight\n\s+if: github\.event_name == 'push' \|\| inputs\.action == 'upload' \|\| inputs\.action == 'upload-and-submit'\n/
  )
  assert.match(triggerBlock, /- upload-local\n/)
  assert.match(triggerBlock, /default: upload\n/)
  assert.match(source, /runs-on: \$\{\{ inputs\.action == 'upload-local' && 'macos-26' \|\| 'ubuntu-24\.04' \}\}/)
  const guard = steps.findIndex((step) => step.includes("if: inputs.action == 'upload-local'\n"))
  assert.ok(guard >= 0 && guard < checks)
  assert.match(steps[guard], /run: test "\$GITHUB_REF" = refs\/heads\/main$/)
  const local = steps.find((step) => step.startsWith('      - name: Build on the GitHub Mac'))
  assert.ok(local)
  assert.match(local, /if: github\.event_name == 'workflow_dispatch' && inputs\.action == 'upload-local'\n/)
  assert.match(local, /build --platform ios --profile production --local --non-interactive --output "\$ipa"/)
  assert.match(local, /submit --platform ios --profile production --non-interactive --path "\$ipa" --wait/)
  assert.doesNotMatch(local, /--auto-submit|--latest|ASC_API_KEY|metadata:push/)
  // Explicitly allow only the two review actions. Both upload modes and tag pushes must stop at TestFlight.
  const manualOnly =
    "if: github\\.event_name == 'workflow_dispatch' && \\(inputs\\.action == 'submit' \\|\\| inputs\\.action == 'upload-and-submit'\\)"
  for (const step of ['Push the store listing', 'Submit to App Review']) {
    assert.match(source, new RegExp(`- name: ${step}\\n\\s+${manualOnly}\\n`))
  }
  assert.match(source, /run: node scripts\/submit-for-review\.mjs/)
  assert.ok(mobile.scripts['eas-build-post-install'], 'EAS builds the fleet protocol before bundling')
})

test('release workflow publishes verified native artifacts only from version tags', () => {
  const source = read('.github/workflows/release.yml')
  const manifest = JSON.parse(read('package.json'))
  const triggerBlock = /^on:\n([\s\S]*?)^permissions:/m.exec(source)?.[1] ?? ''
  const triggers = [...triggerBlock.matchAll(/^ {2}([a-z_]+):/gm)].map((match) => match[1]).sort()

  assert.deepEqual(triggers, ['push'])
  assert.match(triggerBlock, /^ {4}tags:\n {6}- "v\*"$/m)
  assert.doesNotMatch(triggerBlock, /pull_request|pull_request_target|workflow_dispatch/)
  assert.match(source, /^permissions:\n {2}contents: read$/m)
  assert.match(source, /^concurrency:\n {2}group: release-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: false$/m)

  assert.match(source, /^ {2}macos:\n[\s\S]*?^ {4}runs-on: macos-15$/m)
  assert.match(source, /^ {2}macos:\n[\s\S]*?^ {4}environment: release$/m)
  assert.match(source, /npm run package:linux/)
  assert.match(source, /npm run package:win/)
  assert.match(source, /npm run package:release/)
  const invokedScripts = [...source.matchAll(/npm run ([A-Za-z0-9:_-]+)/g)].map((match) => match[1])
  for (const script of invokedScripts) {
    assert.ok(manifest.scripts?.[script], `release workflow references missing root script: ${script}`)
  }
  assert.doesNotMatch(source, /npm run smoke:packaged-(?:desktop|local-ml-runtime)/)
  assert.match(source, /name: release-linux/)
  assert.match(source, /name: release-windows/)
  assert.match(source, /name: release-macos/)
  assert.equal((source.match(/apps\/desktop\/dist/g) ?? []).length, 5)
  assert.doesNotMatch(source, /stage-release-assets\.mjs (?:linux|windows|macos) dist\b/)

  const desktopBuilder = read('apps/desktop/electron-builder.yml')
  assert.match(
    desktopBuilder,
    /^deb:\n {2}packageName: maestrly-app\n {2}artifactName: maestrly-app_\$\{version\}_\$\{arch\}\.\$\{ext\}$/m
  )

  assert.match(
    source,
    /^ {2}publish:\n {4}name: Publish GitHub Release\n {4}needs: \[validate, linux, windows, macos, bot-images-publish\]$/m
  )
  assert.match(source, /^ {2}publish:\n[\s\S]*?^ {4}permissions:\n {6}contents: write$/m)
  const publishBlock = source.slice(source.indexOf('\n  publish:'))
  assert.match(
    publishBlock,
    /name: Create and verify draft release\n\s+env:\n\s+GH_TOKEN: \$\{\{ github\.token \}\}\n\s+GH_REPO: \$\{\{ github\.repository \}\}/
  )
  assert.match(source, /gh release create "\$GITHUB_REF_NAME"/)
  assert.match(source, /--draft/)
  assert.match(source, /--generate-notes/)
  assert.match(source, /sha256sum --check SHA256SUMS\.txt/)

  // The in-app updater reads this metadata from the release, so staging and publishing must include it.
  for (const asset of [
    'latest-linux.yml',
    'latest.yml',
    'latest-mac.yml',
    `Maestrly-App-\${RELEASE_VERSION}-windows-x64.exe.blockmap`,
    `Maestrly-App-\${RELEASE_VERSION}-macos-arm64.zip.blockmap`,
  ]) {
    assert.equal(source.split(`"${asset}"`).length - 1, 2, `${asset} must be listed in both expected arrays`)
  }
  assert.match(source, /if \[\[ "\$verification_count" -ne 11 \]\]/)
  assert.match(source, /Draft release must contain exactly eleven assets\./)
  assert.match(
    read('apps/desktop/electron-builder.yml'),
    /^publish:\n {2}provider: github\n {2}owner: antonioducs\n {2}repo: maestrly-app\n {2}releaseType: release$/m
  )
  for (const file of ['electron-builder.beta.yml', 'electron-builder.dev.yml', 'electron-builder.release.beta.yml']) {
    assert.match(read(`apps/desktop/${file}`), /^publish: null$/m, `${file} must not publish`)
  }
  assert.match(source, /gh release edit "\$GITHUB_REF_NAME" --draft=false/)
  assert.doesNotMatch(source, /--clobber|\bnpm publish\b|\belectron-builder\b|--publish/)

  assert.match(source, /if: always\(\)/)
  assert.match(source, /security delete-keychain/)
  assert.match(source, /developer-id\.p12/)
  assert.match(source, /AuthKey_\$\{APPLE_API_KEY_ID\}\.p8/)
})

test('release publishes both bot server images for amd64 and arm64 before the GitHub release', () => {
  const source = read('.github/workflows/release.yml')
  const images = source.slice(source.indexOf('\n  bot-images:'), source.indexOf('\n  bot-images-publish:'))
  const merge = source.slice(source.indexOf('\n  bot-images-publish:'), source.indexOf('\n  publish:'))
  assert.match(images, /needs: validate/)
  assert.match(images, /runner: ubuntu-24\.04\n/)
  assert.match(images, /runner: ubuntu-24\.04-arm/)
  for (const text of ['deploy/bot-fleet/gateway.Dockerfile', 'deploy/bot-fleet/bot-instance.Dockerfile', 'repository: maestrly-bot-gateway', 'repository: maestrly-bot-instance', 'push-by-digest=true'])
    assert.ok(images.includes(text), text)
  assert.match(images, /MAESTRLY_VERSION=\$\{\{ needs\.validate\.outputs\.version \}\}/)
  assert.match(images, /org\.opencontainers\.image\.version=\$\{\{ needs\.validate\.outputs\.version \}\}/)
  for (const block of [images, merge]) assert.match(block, /permissions:\n {6}contents: read\n {6}packages: write/)
  assert.equal((source.match(/packages: write/g) ?? []).length, 2)
  assert.match(merge, /imagetools create/)
  assert.match(merge, /linux\/amd64 linux\/arm64/)
  assert.match(source, /tr '\[:upper:\]' '\[:lower:\]'/)
  assert.doesNotMatch(source, /:latest\b/)
})

test('CI is read-only and exposes stable platform names', () => {
  const source = read('.github/workflows/ci.yml')
  const suites = read('.github/workflows/ci-desktop.yml')
  for (const workflow of [source, suites]) assert.match(workflow, /^permissions:\n {2}contents: read$/m)
  assert.match(suites, /^ {2}workflow_call:$/m)
  // Pull requests run every Linux suite; main and manual runs run every suite on every platform.
  const onlyPullRequestsSkip = String.raw`\$\{\{ github\.event_name != 'pull_request' \}\}`
  for (const [job, label, os, complete] of [
    ['linux', 'Linux', 'ubuntu-24.04', 'true'],
    ['macos', 'macOS', 'macos-15', onlyPullRequestsSkip],
    ['windows', 'Windows', 'windows-2025', onlyPullRequestsSkip],
  ]) {
    // A platform's required check passes only when every suite it ran passed.
    const call = `^ {2}${job}:\\n.*\\n {4}uses: \\./\\.github/workflows/ci-desktop\\.yml\\n {4}with:\\n {6}os: ${os}\\n {6}complete: ${complete}$`
    assert.match(source, new RegExp(call, 'm'), label)
    const result = new RegExp(`^ {2}${job}-result:\\n {4}name: ${label}\\n {4}needs: ${job}\\n {4}if: \\$\\{\\{ always\\(\\) \\}\\}\\n`, 'm')
    assert.match(source, result, label)
    assert.match(source, new RegExp(`RESULT: \\$\\{\\{ needs\\.${job}\\.result \\}\\}\\n {8}run: test "\\$RESULT" = success`))
  }
  assert.equal((source.match(/^ {4}name: (Linux|macOS|Windows)$/gm) ?? []).length, 3)
  // Only main runs the complete macOS and Windows suites, so a newer merge must not cancel them.
  assert.match(source, /^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m)
  assert.match(suites, /^ {6}complete:\n {8}description: .+\n {8}required: true\n {8}type: boolean$/m)
  for (const job of ['checks', 'e2e']) assert.match(suites, new RegExp(`^ {2}${job}:\\n {4}name: .+\\n {4}if: inputs\\.complete$`, 'm'))

  // Without the complete suites, two runners still cover every unit test of every workspace and the policy tests.
  const units = suites.slice(suites.indexOf('\n  units:'))
  assert.match(units, /^ {4}if: \$\{\{ !inputs\.complete \}\}$/m)
  assert.match(units, /^ {6}fail-fast: false\n {6}matrix:\n {8}shard: \[1, 2\]$/m)
  const desktop = JSON.parse(read('apps/desktop/package.json')).scripts
  assert.equal(desktop['test:unit'], 'npm run test:unit:suite && npm run test:unit:codex')
  assert.match(units, /run: npm run test:unit:suite --workspace @maestrly\/desktop -- --shard=\$\{\{ matrix\.shard \}\}\/2$/m)
  assert.match(units, /if: matrix\.shard == 1\n {8}run: npm run test:unit:codex --workspace @maestrly\/desktop$/m)
  const others = /if: matrix\.shard == 2\n {8}run: npm test (.+) && npm run test:policy$/m.exec(units)?.[1] ?? ''
  const tested = [...others.matchAll(/--workspace (\S+)/g)].map((match) => match[1]).sort()
  const workspaces = ['apps', 'packages']
    .flatMap((dir) => readdirSync(path.join(root, dir)).map((name) => path.join(dir, name, 'package.json')))
    .filter((file) => existsSync(path.join(root, file)))
    .map((file) => JSON.parse(read(file)))
    .filter((manifest) => manifest.scripts?.test && manifest.name !== '@maestrly/desktop')
    .map((manifest) => manifest.name)
    .sort()
  assert.deepEqual(tested, workspaces)
  assert.match(suites, /check-commits\.mjs --subject-env PR_TITLE/)
  assert.match(suites, /run: npm run test:policy && npm run test:docs/)
  assert.match(suites, /run: npm run check$/m)
  assert.match(suites, /run: xvfb-run -a npm run test:e2e/)
  assert.match(suites, /if: runner\.os != 'Linux'\n {8}run: npm run test:e2e/)
  assert.match(suites, /if: runner\.os == 'Linux'\n {8}run: npm run test:e2e:mobile/)
})

test('contribution policy preserves truthful authorship and standard commit metadata', () => {
  const source = read('CONTRIBUTING.md')
  assert.match(source, /truthful (?:commit )?authorship|truthful Git identity/)
  assert.match(source, /Pull requests are welcome from any GitHub account|Anyone may open a pull request/)
  assert.match(source, /bodies.*(?:trailers|attribution)|Bodies.*Co-authored-by/s)
  assert.doesNotMatch(source, /commits must use `antonioducs`|Only the `antonioducs` account may open/)
})

test('packages include synchronized project and runtime license notices', () => {
  const builder = read('apps/desktop/electron-builder.yml')
  assert.match(builder, /- from: \.\.\/\.\.\/LICENSE\n\s+to: LICENSE\.txt/)
  assert.match(builder, /- from: \.\.\/\.\.\/THIRD_PARTY_NOTICES\.md\n\s+to: THIRD_PARTY_NOTICES\.md/)

  const manifest = JSON.parse(read('apps/desktop/package.json'))
  const notices = read('THIRD_PARTY_NOTICES.md')
  const codexNotice = read('apps/desktop/resources/licenses/openai-codex-runtime-NOTICE.txt')
  const codexFetcher = read('scripts/fetch-codex-runtime.mjs')
  assert.ok(notices.includes('`@openai/codex` ' + manifest.devDependencies['@openai/codex']))
  assert.ok(codexNotice.includes('Version: ' + manifest.devDependencies['@openai/codex']))
  assert.ok(codexFetcher.includes(`CODEX_RUNTIME_VERSION = '${manifest.devDependencies['@openai/codex']}'`))
})

test('dependency policy covers the packaged local ML closure', () => {
  const manifest = JSON.parse(read('package.json'))
  assert.equal(manifest.scripts['audit:dependencies'], 'node scripts/audit-dependencies.mjs')

  const desktopManifest = JSON.parse(read('apps/desktop/package.json'))
  assert.equal(desktopManifest.scripts['audit:dependencies'], 'node ../../scripts/audit-dependencies.mjs')

  const localMlTarget = AUDIT_TARGETS.find((target) => target.prefix === 'apps/desktop/runtime-assets/local-ml/')
  assert.deepEqual(localMlTarget, {
    dir: path.join(root, 'apps', 'desktop', 'runtime-assets', 'local-ml'),
    prefix: 'apps/desktop/runtime-assets/local-ml/',
    args: ['--omit=dev'],
  })

  const runtimeManifest = JSON.parse(read('apps/desktop/runtime-assets/local-ml/package.json'))
  assert.equal(runtimeManifest.overrides.sharp, '0.35.5')
})

test('Gitleaks uses only constrained current-tree exceptions', () => {
  const source = read('.gitleaks.toml')
  assert.match(source, /^\[extend\]\nuseDefault = true$/m)
  assert.doesNotMatch(source, /^commits\s*=/m)
  assert.equal(existsSync(path.join(root, '.gitleaksignore')), false)
  assert.equal((source.match(/targetRules = \["generic-api-key"\]/g) ?? []).length, 8)
  assert.equal((source.match(/condition = "AND"/g) ?? []).length, 8)
  assert.equal((source.match(/regexTarget = "line"/g) ?? []).length, 8)
  assert.ok(source.includes('^apps/desktop/test/unit/fleet-instance-server\\.test\\.ts$'))
  assert.ok(source.includes('^tests/policy/repository-governance\\.test\\.mjs$'))
  assert.ok(source.includes("idempotencyKey: '8e0f3c5a-2b6d-4c1e-9f7a-3d5b1c2e4f60',"))
  assert.match(source, /chat-chatgpt-web-\(\?:bridge\|router\)/)
  assert.ok(source.includes('^scripts/test-bot-fleet-backup\\.mjs$'))
  assert.ok(source.includes('^apps/desktop/test/unit/fleet-backup-ipc\\.test\\.ts$'))
  assert.equal((source.match(/^ {2}'''const (?:s3Secret|KEY) = '/gm) ?? []).length, 2)
  assert.doesNotMatch(source, /paths\s*=\s*\[\s*'''\^test\/\.\*'''/)
})
