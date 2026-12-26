// Puts the built app into the disk image people download: out/ListSubscribe.dmg.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

const tool = 'out/tools/bin/dmgbuild', app = `${process.cwd()}/out/mac/ListSubscribe.app`
if (!existsSync(tool)) {
  execFileSync('python3', ['-m', 'venv', 'out/tools'])
  execFileSync('out/tools/bin/pip', ['install', '--quiet', '--disable-pip-version-check', 'dmgbuild==2.0.0'], { stdio: 'inherit' })
}
execFileSync(tool, ['-s', 'mac/disk/settings.py', '-D', `here=${process.cwd()}/mac/disk`, '-D', `app=${app}`, 'ListSubscribe', 'out/ListSubscribe.dmg'], { stdio: 'ignore' })
execFileSync('hdiutil', ['verify', '-quiet', 'out/ListSubscribe.dmg'])
console.log('out/ListSubscribe.dmg')
