import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const mode = process.argv[2] || 'build'
if (!['init', 'build', 'release', 'dev'].includes(mode)) throw new Error('用法：node scripts/android.mjs init|build|release|dev')
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(), 'Library/Android/sdk')
const java = process.env.JAVA_HOME || '/Applications/Android Studio.app/Contents/jbr/Contents/Home'
const ndks = join(sdk, 'ndk')
const latestNdk = existsSync(ndks) ? readdirSync(ndks).filter((name) => /^\d+\.\d+\.\d+$/.test(name)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1) : undefined
const ndk = process.env.NDK_HOME || (latestNdk ? join(ndks, latestNdk) : undefined)
if (!ndk || !existsSync(join(ndk, 'source.properties'))) throw new Error('缺少 Android NDK。请配置已有 NDK_HOME，或经确认后安装 NDK 27.2.12479018。此脚本不会自动安装依赖。')
if (!existsSync(java)) throw new Error('请配置 JAVA_HOME，指向 Android Studio 自带的 JBR 或已有 JDK 21。')
const cargoBin = join(homedir(), '.cargo/bin')
const env = { ...process.env, ANDROID_HOME: sdk, NDK_HOME: ndk, JAVA_HOME: java, PATH: [cargoBin, join(java, 'bin'), process.env.PATH || ''].join(delimiter) }
const cli = join(root, 'node_modules/@tauri-apps/cli/tauri.js')
function tauri(args) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status || 1)
}
const generated = join(root, 'src-tauri/gen/android')
if (!existsSync(join(generated, 'app/build.gradle.kts'))) tauri(['android', 'init', '--ci', '--skip-targets-install'])
const gradlePath = join(generated, 'app/build.gradle.kts')
let gradle = readFileSync(gradlePath, 'utf8')
const marker = 'apply(from = "../../../android/plan.gradle.kts")'
if (!gradle.includes(marker)) { gradle += `\n${marker}\n`; writeFileSync(gradlePath, gradle) }
const manifestPath = join(generated, 'app/src/main/AndroidManifest.xml')
let manifest = readFileSync(manifestPath, 'utf8')
if (!manifest.includes('android.intent.action.SEND')) {
  if (!manifest.includes('android:windowSoftInputMode=')) manifest = manifest.replace(/(<activity\b[^>]*)(>)/, '$1 android:windowSoftInputMode="adjustResize"$2')
  manifest = manifest.replace('</activity>', `<intent-filter>\n            <action android:name="android.intent.action.SEND" />\n            <category android:name="android.intent.category.DEFAULT" />\n            <data android:mimeType="text/plain" />\n        </intent-filter>\n        </activity>`)
}
manifest = manifest.includes('android:allowBackup=')
  ? manifest.replace(/android:allowBackup="true"/, 'android:allowBackup="false"')
  : manifest.replace('<application', '<application\n        android:allowBackup="false"')
writeFileSync(manifestPath, manifest)
const wrapperPropsPath = join(generated, 'gradle/wrapper/gradle-wrapper.properties')
if (existsSync(wrapperPropsPath)) {
  const props = readFileSync(wrapperPropsPath, 'utf8')
  if (props.includes('gradle-8.14.3-bin.zip')) writeFileSync(wrapperPropsPath, props.replace('gradle-8.14.3-bin.zip', 'gradle-8.14.3-all.zip'))
}
if (mode === 'init') console.log('安卓工程已初始化，源文件与分享入口已接入。')
else tauri(
  mode === 'build'
    ? ['android', 'build', '--target', 'aarch64', '--apk', '--debug']
    : mode === 'release'
      ? ['android', 'build', '--target', 'aarch64', '--apk']
      : ['android', 'dev'],
)
