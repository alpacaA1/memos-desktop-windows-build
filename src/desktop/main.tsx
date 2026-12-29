import React from 'react'
import ReactDOM from 'react-dom/client'
import { DesktopApp } from './DesktopApp'
import { MainInterface } from './MainInterface'
import { ReturnApp } from './ReturnApp'
import { QuickLookPreviewWindow } from './QuickLookPreviewWindow'
import { initTheme } from '../shared/theme'
import { initFonts } from '../shared/settings'
import { startPeriodicBackup } from '../shared/periodic-backup'
import { startAutoWebDavSync } from '../shared/auto-webdav-sync'
import { startExternalMemoBridge } from '../shared/external-memo-sync'
import '../styles/theme.css'
import '../styles/editor.css'
import '../styles/desktop.css'
import '../styles/main-interface.css'
import '../styles/settings-interface.css'
import '../styles/todo-interface.css'
import '../styles/pickers.css'
import '../styles/plan-interface.css'
import '../styles/footprint-interface.css'
import '../styles/return-interface.css'
import '../styles/record-tools.css'
import '../styles/quicklook-preview.css'

const rootElement = document.getElementById('root')
if (rootElement) {
  const view = new URLSearchParams(window.location.search).get('view')
  const captureView = view === 'return-capture'
  const quicklookView = view === 'quicklook-preview'
  if (!captureView && !quicklookView) {
    startPeriodicBackup()
    startAutoWebDavSync()
    startExternalMemoBridge({ isPrimaryWindow: view !== 'library' && view !== 'return' })
  }
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      {quicklookView ? <QuickLookPreviewWindow /> : captureView ? <ReturnApp capture /> : view === 'library' || view === 'return'
        ? <MainInterface initialPage={view === 'return' || new URLSearchParams(window.location.search).get('page') === 'return' ? 'return' : undefined} />
        : <DesktopApp />}
    </React.StrictMode>,
  )
}

void initTheme().catch((err) => {
  console.warn('initTheme error:', err)
})
void initFonts().catch((err) => {
  console.warn('initFonts error:', err)
})
