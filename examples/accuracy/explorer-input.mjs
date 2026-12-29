// 외부 개발 서버의 node_modules 링크는 테스트 앱의 고정 소스에 포함하지 않는다.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readdirSync,readFileSync,statSync} from 'node:fs'
import {join,resolve} from 'node:path'

export function verifyInput(unchangedSince,root = resolve('.app-storyboard/accuracy/react-general/input')) {
  const commit = '39e518feab4da1d3197ed667dcffcc5c84b90a06'
  const tree = execFileSync('git',['-C','../closet','ls-tree','-r','-z',commit,'--','apps/web','packages/types'],{encoding:'utf8'})
  const expected = new Map(tree.split('\0').filter(Boolean).map(row=>{
    const [metadata,path] = row.split('\t')
    return [path,metadata.split(' ').at(-1)]
  }))
  const hash = createHash('sha256')
  function visit(directory) {
    for (const item of readdirSync(join(root,directory),{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:1)) {
      const path = join(directory,item.name)
      if(item.isSymbolicLink()&&item.name==='node_modules') continue
      if(item.isDirectory()) {visit(path);continue}
      assert.ok(item.isFile(),path)
      if(unchangedSince) assert.ok(statSync(join(root,path)).ctimeMs<=unchangedSince,path)
      const content = readFileSync(join(root,path))
      const blob = createHash('sha1').update('blob '+content.length+'\0').update(content).digest('hex')
      assert.equal(blob,expected.get(path),path)
      expected.delete(path)
      hash.update(path).update('\0').update(content).update('\0')
    }
  }
  visit('apps/web')
  visit('packages/types')
  assert.equal(expected.size,0)
  return {commit,source:hash.digest('hex')}
}
