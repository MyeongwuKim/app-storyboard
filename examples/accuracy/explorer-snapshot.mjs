// 빌드 없이 현재 소스와 dist를 함께 복사한다. 패키지 간 참조도 복사본 내부에 고정한다.
import assert from 'node:assert/strict'
import {cpSync,mkdirSync,symlinkSync} from 'node:fs'
import {join,resolve} from 'node:path'

const phase = process.argv[2]
assert.ok(['before','pilot','after','final','balanced','modes','modes-fixed','modes-final','modes-release','goal','goal-next','goal-short','hybrid'].includes(phase))
const base = resolve('.app-storyboard/accuracy/explorer',phase)
mkdirSync(base)
const modules = join(base,'node_modules/@app-storyboard')
mkdirSync(modules,{recursive:true})
for(const [name,extra] of Object.entries({core:[],cli:['bin','skills'],'vite-plugin':[],viewer:['server']})){
  const pkg = join('packages',name)
  for(const file of ['dist','src','package.json',...extra]) {
    cpSync(join(pkg,file),join(base,pkg,file),{recursive:true})
  }
  symlinkSync(join('../..',pkg),join(modules,name))
}
if(phase==='before') {
  for(const file of ['measure.mjs','score.mjs','closet-truth.json']) {
    cpSync(join(base,'../../react-general',file),join(base,file))
  }
  cpSync(join(base,'../../closet-1228/auto2-observed.json'),join(base,'auto2-observed.json'))
}
