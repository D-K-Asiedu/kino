import { app, BrowserWindow, protocol, dialog } from 'electron'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import { initDB } from './lib/database'
import { registerIPC } from './lib/ipc'
import { startWatcher } from './lib/watcher'
import { generateDefaultPlaylists } from './lib/playlists'
import { handleStreamRequest, shutdownStreams, warmUpEncoders } from './lib/streaming'
import { pruneSubtitleCache, removeStalePrivateSubtitles } from './lib/subtitles'
import { lockSecure, removeStaleSecureCache, shutdownSecure } from './lib/secure'
import { initialWindowState, trackWindowState } from './lib/windowState'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

process.env.APP_ROOT = path.join(__dirname, '..')

export const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL']
export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron')
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist')

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL ? path.join(process.env.APP_ROOT, 'public') : RENDERER_DIST

// Setup logging to file for debugging production issues
const logPath = app.isPackaged 
  ? path.join(app.getPath('userData'), 'kino-debug.log')
  : path.join(__dirname, '..', 'kino-debug.log')

function writeLog(level: string, message: string, error?: Error) {
  const timestamp = new Date().toISOString()
  const logMessage = `[${timestamp}] [${level}] ${message}${error ? `\n${error.stack}` : ''}\n`
  
  try {
    fs.appendFileSync(logPath, logMessage)
  } catch {
    // Fallback to console if file write fails
    console.log(logMessage)
  }
  
  // Also log to console for dev mode
  if (!app.isPackaged) {
    console.log(logMessage)
  }
}

// Global error handlers
process.on('uncaughtException', (error) => {
  writeLog('ERROR', 'Uncaught Exception:', error)
  dialog.showErrorBox('Kino - Fatal Error', `An unexpected error occurred:\n\n${error.message}\n\nCheck logs at: ${logPath}`)
  app.quit()
})

process.on('unhandledRejection', (reason, promise) => {
  writeLog('ERROR', `Unhandled Rejection at: ${promise}, reason: ${reason}`)
})

// Register the scheme as privileged
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'media',
    privileges: {
      secure: true,
      supportFetchAPI: true,
      bypassCSP: true,
      stream: true
    }
  },
  {
    // On-the-fly conversion for videos Chromium can't decode (HEVC, AC3/E-AC3 audio, ...)
    scheme: 'kino-stream',
    privileges: {
      secure: true,
      supportFetchAPI: true,
      bypassCSP: true,
      stream: true,
      // hls.js loads the playlist and segments with XHR from the app's origin
      corsEnabled: true
    }
  }
])

// Enable experimental features for audio/video tracks
app.commandLine.appendSwitch('enable-experimental-web-platform-features')

let win: BrowserWindow | null

function resolveIconPath() {
  const candidates = [
    path.join(process.env.APP_ROOT!, 'build', 'icon.png'),
    path.join(RENDERER_DIST, 'icon.png'),
    path.join(process.env.APP_ROOT!, 'public', 'icon.png'),
  ]

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate
    }
  }

  writeLog('WARN', `App icon not found. Checked: ${candidates.join(', ')}`)
  return undefined
}

function createWindow() {
  const windowState = initialWindowState()
  win = new BrowserWindow({
    icon: resolveIconPath(),
    ...windowState.bounds,
    minWidth: windowState.minWidth,
    minHeight: windowState.minHeight,
    // Shown once the first frame is drawn, already maximized if it was, so it doesn't jump.
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
    },
  })
  trackWindowState(win, windowState)
  win.once('ready-to-show', () => {
    if (windowState.maximized) win?.maximize()
    win?.show()
  })

  win.webContents.on('did-finish-load', () => {
    win?.webContents.send('main-process-message', (new Date).toLocaleString())
  })
  // Background housekeeping waits until the window is up, so it doesn't slow the launch.
  win.webContents.once('did-finish-load', () => {
    setTimeout(() => {
      warmUpEncoders()
      void pruneSubtitleCache()
    }, 1500)
  })

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL)
  } else {
    win.loadFile(path.join(RENDERER_DIST, 'index.html'))
  }
}

let streamsShutDown = false

app.on('before-quit', (event) => {
  if (streamsShutDown) return
  // Hold the quit until ffmpeg has exited and the HLS temp folder is removed, but never for long.
  event.preventDefault()
  const timeout = new Promise(resolve => setTimeout(resolve, 3000))
  // Streams go first so ffmpeg lets go of decrypted secure-folder files before they're deleted.
  // Anything this misses (timeout, crash) is removed on the next launch.
  const cleanup = shutdownStreams().catch(() => undefined).then(shutdownSecure)
  void Promise.race([cleanup, timeout]).finally(() => {
    streamsShutDown = true
    app.quit()
  })
})

app.on('window-all-closed', () => {
  // On macOS the app keeps running with no window, and the Secure Folder page never got to lock.
  void lockSecure()
  if (process.platform !== 'darwin') {
    app.quit()
    win = null
  }
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

/**
 * A file (or part of it) as a response body. Handing Response the Node stream directly crashes the
 * app when the player drops the request (next video, seek) just as the file finishes: the wrapper
 * it creates then closes a stream that is already closed, outside any try/catch.
 */
function fileBody(filePath: string, range?: { start: number; end: number }) {
  const file = fs.createReadStream(filePath, range)
  const chunks = file[Symbol.asyncIterator]()
  let cancelled = false
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await chunks.next()
        if (cancelled) return
        if (done) controller.close()
        else controller.enqueue(new Uint8Array(value))
      } catch (error) {
        if (!cancelled) controller.error(error)
      }
    },
    cancel() {
      cancelled = true
      file.destroy()
    },
  })
}

app.whenReady().then(async () => {
  writeLog('INFO', 'App ready, starting initialization...')
  // Decrypted secure-folder videos and their subtitles from runs that didn't quit cleanly.
  void removeStaleSecureCache()
  void removeStalePrivateSubtitles()
  
  try {
    // Register protocol handler
    protocol.handle('media', async (request) => {
      const url = request.url.replace('media://', '')
      const filePath = decodeURIComponent(url)

      try {
        const stats = await fs.promises.stat(filePath)
        const fileSize = stats.size
        const range = request.headers.get('Range')

        const getMimeType = (filename: string) => {
          const ext = path.extname(filename).toLowerCase()
          switch (ext) {
            case '.mp4':
            case '.m4v': return 'video/mp4'
            case '.mkv': return 'video/x-matroska'
            case '.webm': return 'video/webm'
            case '.avi': return 'video/x-msvideo'
            case '.mov': return 'video/quicktime'
            case '.vtt': return 'text/vtt'
            default: return 'application/octet-stream'
          }
        }

        const mimeType = getMimeType(filePath)

        if (range) {
          const parts = range.replace(/bytes=/, "").split("-")
          const start = parseInt(parts[0], 10) || 0
          // Players may ask past the end of the file; serve what exists.
          const end = Math.min(parts[1] ? parseInt(parts[1], 10) : fileSize - 1, fileSize - 1)
          if (start >= fileSize || end < start) {
            return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${fileSize}` } })
          }
          const chunksize = (end - start) + 1

          return new Response(fileBody(filePath, { start, end }), {
            status: 206,
            headers: {
              'Content-Range': `bytes ${start}-${end}/${fileSize}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': chunksize.toString(),
              'Content-Type': mimeType,
            }
          })
        } else {
          return new Response(fileBody(filePath), {
            status: 200,
            headers: {
              'Content-Length': fileSize.toString(),
              'Content-Type': mimeType,
            }
          })
        }
      } catch (error) {
        console.error('Error serving media:', error)
        return new Response('Not Found', { status: 404 })
      }
    })
    protocol.handle('kino-stream', handleStreamRequest)
    writeLog('INFO', 'Media protocol handler registered')

    try {
      initDB()
      writeLog('INFO', 'Database initialized successfully')
    } catch (dbError) {
      writeLog('ERROR', 'Database initialization failed:', dbError as Error)
      throw dbError
    }

    try {
      registerIPC()
      writeLog('INFO', 'IPC handlers registered')
    } catch (ipcError) {
      writeLog('ERROR', 'IPC registration failed:', ipcError as Error)
      throw ipcError
    }

    try {
      startWatcher()
      writeLog('INFO', 'File watcher started')
    } catch (watcherError) {
      writeLog('ERROR', 'Watcher start failed:', watcherError as Error)
      // Non-critical, continue
    }

    try {
      generateDefaultPlaylists()
      writeLog('INFO', 'Default playlists generated')
    } catch (playlistError) {
      writeLog('ERROR', 'Playlist generation failed:', playlistError as Error)
      // Non-critical, continue
    }

    createWindow()
    writeLog('INFO', 'Main window created')
    
  } catch (error) {
    writeLog('ERROR', 'Fatal error during app initialization:', error as Error)
    dialog.showErrorBox('Kino - Startup Error', `Failed to start Kino:\n\n${(error as Error).message}\n\nCheck logs at: ${logPath}`)
    app.quit()
  }
})
