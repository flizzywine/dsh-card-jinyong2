import { readFile, readdir, writeFile } from 'node:fs/promises'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeZipEntries } from '/Users/cf/Workspace/dsh-tavern/tavern-plugin/lib/domain/zip-entries.js'
import { pluginManifestProblem } from '/Users/cf/Workspace/dsh-tavern/tavern-plugin/lib/domain/plugin-manifest.js'
import { verifyCard } from './verify-card.mjs'

verifyCard()

const here = path.dirname(fileURLToPath(import.meta.url))
const target = process.argv[2] || path.join(here, '金庸群侠传2.dshcard')

const pluginDir = path.join(here, 'plugin')
const pluginManifest = JSON.parse(await readFile(path.join(pluginDir, 'package.json'), 'utf8'))
const manifestProblem = pluginManifestProblem(pluginManifest)
if (manifestProblem) throw new Error(pluginDir + ': ' + manifestProblem)

const card = JSON.parse(await readFile(path.join(here, 'card.json'), 'utf8'))
const iconSrc = path.join(here, 'assets/icon/images/main.png')

const manifest = {
  format: 'dshcard',
  formatVersion: 1,
  card: {
    version: '1.0.0',
    title: '金庸群侠传2',
    author: 'flizzywine',
  },
  requires: { tavernApi: 2 },
  plugins: [
    {
      name: pluginManifest.name,
      path: 'plugins/jinyong2-mvp/',
      purpose: '《金庸群侠传2》（极简版）：序幕救母 + 衡阳田伯光风波 + 刘府金盆洗手，含 2.5D 场景地图、半即时 ATB 逐帧战斗、属性/武功/行囊/秘籍侧栏与四标签条件世界书',
    },
  ],
}

const entries = [
  { path: 'card.json', content: JSON.stringify(card, null, 2) },
  { path: 'dsh.json', content: JSON.stringify(manifest, null, 2) },
]

for (const file of await readdir(pluginDir)) {
  entries.push({
    path: 'plugins/jinyong2-mvp/' + file,
    content: await readFile(path.join(pluginDir, file)),
  })
}

if (fs.existsSync(iconSrc)) {
  entries.push({
    path: 'assets/icon/images/main.png',
    content: await readFile(iconSrc),
  })
}

await writeFile(target, writeZipEntries(entries))
console.log('已生成 ' + target)
