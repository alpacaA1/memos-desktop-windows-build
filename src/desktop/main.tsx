import React from 'react'
import ReactDOM from 'react-dom/client'
import { DesktopApp } from './DesktopApp'
import { MainInterface } from './MainInterface'
import { initTheme } from '../shared/theme'
import { startPeriodicBackup } from '../shared/periodic-backup'
import { startAutoWebDavSync } from '../shared/auto-webdav-sync'
import '../styles/theme.css'
import '../styles/editor.css'
import '../styles/desktop.css'
import '../styles/main-interface.css'
import '../styles/settings-interface.css'
import '../styles/todo-interface.css'
import '../styles/pickers.css'
import '../styles/plan-interface.css'

const rootElement = document.getElementById('root')
if (rootElement) {
  startPeriodicBackup()
  startAutoWebDavSync()
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      {new URLSearchParams(window.location.search).get('view') === 'library'
        ? <MainInterface />
        : <DesktopApp />}
    </React.StrictMode>,
  )
}

void initTheme().catch((err) => {
  console.warn('initTheme error:', err)
})
