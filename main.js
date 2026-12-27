const { app, BrowserWindow, ipcMain } = require('electron')
const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')
let win, bot

const send = (type, data) => { if (win && !win.isDestroyed()) win.webContents.send('bot', { type, data }) }

ipcMain.on('start', (_, { key, ...config }) => {
  if (bot) return
  const dataDir = app.getPath('userData')
  if (key) fs.writeFileSync(path.join(dataDir, 'klucz.txt'), key.trim())
  // używa Node wbudowanego w Electron, więc .exe działa bez osobnej instalacji
  bot = spawn(process.execPath, [path.join(__dirname, 'bot.js')], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', BOT_CONFIG: JSON.stringify(config), DATA_DIR: dataDir }
  })
  let buffer = ''
  const read = chunk => {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      if (!line.startsWith('@@')) { send('log', line); continue }
      try { send('status', JSON.parse(line.slice(2))) } catch {}
    }
  }
  bot.stdout.setEncoding('utf8').on('data', read)
  bot.stderr.setEncoding('utf8').on('data', d => send('log', d.trim()))
  bot.on('error', err => send('log', 'Nie można uruchomić Node.js: ' + err.message))
  bot.on('close', () => { bot = null; send('closed') })
})
ipcMain.on('line', (_, line) => bot?.stdin.write(line.replace(/\n/g, ' ') + '\n'))
ipcMain.on('quit-bot', () => bot?.kill())

ipcMain.on('win', (_, action) => {
  if (action === 'min') win.minimize()
  if (action === 'max') win.isMaximized() ? win.unmaximize() : win.maximize()
  if (action === 'close') win.close()
})

app.whenReady().then(() => {
  win = new BrowserWindow({
    width: 1000, height: 680, minWidth: 760, minHeight: 520,
    title: 'NovaAI', frame: false, icon: path.join(__dirname, 'icon.ico'), backgroundColor: '#232733', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js') }
  })
  win.loadFile(path.join(__dirname, 'index.html'))
})
app.on('window-all-closed', () => { bot?.kill(); app.quit() })