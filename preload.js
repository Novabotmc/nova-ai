const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('api', {
  send: (channel, data) => { if (['start', 'line', 'quit-bot', 'win'].includes(channel)) ipcRenderer.send(channel, data) },
  onBot: fn => ipcRenderer.on('bot', (_, msg) => fn(msg))
})