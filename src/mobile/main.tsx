import ReactDOM from 'react-dom/client'
import { MobilePlanApp } from './MobilePlanApp'
import { getAppliedTheme, initTheme } from '../shared/theme'
import { prepareMobileStorage, syncAndroidSystemBarTheme } from './platform'
import '../styles/theme.css'
import '../styles/pickers.css'
import './mobile-plan.css'

const root = ReactDOM.createRoot(document.getElementById('root')!)

async function start() {
  await initTheme()
  void syncAndroidSystemBarTheme(getAppliedTheme() === 'dark')
  await prepareMobileStorage()
  root.render(<MobilePlanApp />)
}

void start().catch((error) => {
  root.render(<div className="mobile-plan-app"><main className="mobile-empty" role="alert"><h1>暂时无法打开 Plan</h1><p>{String(error)}</p><button type="button" onClick={() => { void start() }}>重新加载</button></main></div>)
})

const viewport = window.visualViewport
function resizeViewport() { document.documentElement.style.setProperty('--mobile-height', `${viewport?.height || window.innerHeight}px`) }
viewport?.addEventListener('resize', resizeViewport)
window.addEventListener('resize', resizeViewport)
resizeViewport()
