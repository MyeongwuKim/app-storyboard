// 기존 보드의 디바이스 근거를 복원한다. 원문·명령·의존성 값은 저장하거나 모델에 전달하지 않는다.
import fs from 'node:fs'
import path from 'node:path'
import { list, resolveFile } from './files.mjs'

// 문서는 패키지의 README만 내부적으로 확인한다. 일반 소스 열람기의 허용 범위는 넓히지 않는다.
function read(root, file) {
  try {
    const full = path.join(root, file)
    if (file.endsWith('README.md')) {
      if (fs.realpathSync(full) !== full) return ''
    } else resolveFile(root, file)
    const stat = fs.statSync(full)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512000) return ''
    return fs.readFileSync(full, 'utf8')
  } catch {
    return ''
  }
}

// 일치한 문자의 앞쪽 줄바꿈만 세어 실제 조사 위치를 남긴다. 추정한 줄 번호는 채우지 않는다.
function cite(record, key, file, label, text, pattern) {
  const index = text.search(pattern)
  if (index >= 0) record(key, file, label, text.slice(0, index).split('\n').length)
}

// 기존 분석 단계에는 문서와 패키지에서 얻은 범주만 보내고, 실제 소속은 AI가 레이아웃과 대조한다.
function environment(root, record) {
  const manifests = list(root).filter(file => path.basename(file) === 'package.json')
  if (!manifests.includes('package.json')) manifests.unshift('package.json')
  for (const file of manifests.slice(0, 128)) {
    let pkg
    const raw = read(root, file)
    try { pkg = JSON.parse(raw) } catch { pkg = {} }
    const deps = { ...pkg?.dependencies, ...pkg?.devDependencies }
    if (file !== 'package.json' && !['react', 'react-dom', 'react-native-webview', '@capacitor/core', 'electron', '@tauri-apps/api'].some(id => deps[id])) continue
    const doc = path.posix.join(path.posix.dirname(file), 'README.md')
    const text = read(root, doc)
    cite(record, 'mobileFirst', doc, '모바일 우선 문서', text, /mobile[- ]first|모바일\s*(?:중심|우선|전용)/i)
    cite(record, 'desktopFirst', doc, '데스크톱 우선 문서', text, /desktop[- ](?:first|only)|데스크톱\s*(?:중심|우선|전용)/i)
    cite(record, 'mobileDoc', doc, '앱 또는 WebView 문서', text, /mobile app|모바일 앱|webview|웹뷰/i)

    const scan = (key, label, keys, pattern) => {
      const field = keys.find(id => pattern.test(id))
      if (field) cite(record, key, file, label, raw, new RegExp(JSON.stringify(field) + '\\s*:'))
    }
    const scripts = Object.keys(pkg?.scripts || {})
    const members = Object.keys(deps)
    scan(file === 'package.json' ? 'rootEmbedded' : 'embedded', '하이브리드 런타임', members, /^(?:@capacitor\/core|cordova-android|cordova-ios)$/)
    if (file === 'package.json')
      scan('sync', '네이티브 웹 동기화', scripts, /^(?:native:(?:sync|prepare):web|web:sync-mobile|native:web:sync)$/)
    scan('webview', 'WebView 의존성', members, /^react-native-webview$/)
    if (deps['react-native-webview'])
      scan('bundle', '웹 번들 연동', scripts, /^(?:(?:bundle|sync|build):web(?:view)?|web:sync|native:bundle|native:web)$/)
    scan('desktop', '데스크톱 런타임', members, /^(?:electron|@tauri-apps\/api)$/)
  }
}

// 저장된 화면 너비는 증거가 부족할 때만 기본 기기 판단에 사용한다.
export function detectDevices(root, board) {
  root = fs.realpathSync(root)
  const clues = new Map()
  const record = (key, file, label, line) => {
    if (!clues.has(key)) clues.set(key, { file, line, label })
  }
  environment(root, record)
  const files = new Set((board.sources || []).map(s => s.file))
  for (const file of files) {
    if (!/\.(?:[cm]?[jt]sx?|css|s[ac]ss|less)$/i.test(file)) continue
    const text = read(root, file)
    cite(record, 'responsive', file, '화면 폭 분기', text, /@media[^{};]{0,200}\bwidth\s*[:<>]|\b(?:sm|md|lg|xl):(?:hidden|flex|grid|block)\b|matchMedia\([^)]{0,80}width/i)
    cite(record, 'mobile', file, '모바일 레이아웃', text, /\b(?:Mobile(?:TabBar|Nav|Header|Menu)|BottomNavigation)\b|safe-area-inset-bottom|\bmd:hidden\b/i)
    cite(record, 'wide', file, '넓은 화면 레이아웃', text, /\b(?:sidebar|desktop[-_]?nav|DesktopLayout)\b|<aside\b/i)
    cite(record, 'bridge', file, '네이티브 브리지', text, /ReactNativeWebView|Capacitor\.isNativePlatform|window\.\w*Native\?\./)
    cite(record, 'narrowHidden', file, '큰 화면에서 숨김', text, /\b(?:md|lg|xl):hidden\b/)
    cite(record, 'wideVisible', file, '큰 화면에서 표시', text, /\bhidden\b[^"'`\n]{0,80}\b(?:md|lg|xl):(?:block|grid|flex)\b/)
  }
  const has = key => clues.has(key)
  const host = has('embedded') || has('bundle') || (has('webview') && has('sync'))
  const hybrid = has('bridge') || has('rootEmbedded') || (host && (has('mobile') || has('mobileFirst')))
  const mobile = hybrid || has('mobileFirst') || (has('mobile') && has('mobileDoc'))
  const desktop = has('desktop') || has('desktopFirst')
  const both = has('responsive') || (has('mobile') && has('wide')) || (mobile && desktop)
  const saved = board.project.width < 768 ? 'mobile' : 'desktop'
  const primary = mobile === desktop ? saved : mobile ? 'mobile' : 'desktop'
  const type = hybrid ? 'hybrid' : both ? 'responsive' : mobile ? 'mobile-web' : desktop ? 'desktop-web' : 'unknown'
  const viewports = { mobile: {width:390,height:844}, desktop: {width:1440,height:900} }
  viewports[saved] = { width:board.project.width, height:board.project.height }
  const confidence = mobile === desktop ? 'low' : hybrid && has('mobile') ? 'high' : 'medium'
  const differences = []
  if (has('responsive')) differences.push('화면 폭에 따라 스타일 또는 표시 조건이 달라짐')
  if (has('narrowHidden')) differences.push('넓은 화면에서 숨기는 요소 존재')
  if (has('wideVisible')) differences.push('넓은 화면에서 표시하는 요소 존재')
  const unknowns = []
  if (confidence === 'low') unknowns.push('주 사용 디바이스 불명확 · 저장한 기본 크기 유지')
  if (!both) unknowns.push('다른 기기의 레이아웃 미확인')
  if (both && !board.elements?.some(e => e.variants)) unknowns.push('기기별 JSX 분기 재구성 미확인')
  const facts = [...clues.values()].slice(0, 8)
  const evidence = facts.map(({ file, label, line }) => file.slice(0, 152) + ':' + line + ' · ' + label)
  return {
    type, supported: both ? ['mobile','desktop'] : [primary], default: primary, viewports,
    environment: hybrid ? '네이티브 앱 WebView 및 React 웹' : has('desktop') ? '데스크톱 셸 및 React 웹' : 'React 웹',
    differences, unknowns,
    references: facts.map(({ file, line }) => ({ file, line })),
    evidence: evidence.length ? evidence : ['표시 기기 근거 부족 · 저장한 화면 크기 유지'],
    confidence,
  }
}

// 모델 입력에는 저장소 경로나 문서 문장을 포함하지 않는다.
export function deviceHints(root) {
  const labels = new Set()
  environment(fs.realpathSync(root), (_, __, label) => labels.add(label))
  return [...labels]
}
