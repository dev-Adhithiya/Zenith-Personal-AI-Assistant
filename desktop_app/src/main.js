"use strict";
const { app, BrowserWindow, screen, ipcMain, shell, Tray, Menu, nativeImage, globalShortcut } = require("electron");
const path = require("node:path");
const fs = require("fs");

if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-transparent-visuals');
  app.commandLine.appendSwitch('disable-gpu-compositing');
  app.disableHardwareAcceleration();
}
let tray = null;
let mainWindow = null;
let lastKnownWindowsMediaTrack = null;
let lastKnownWindowsMediaTrackAt = 0;

const { exec, execFile } = require('child_process');

const GEMINI_MODEL_NAME = "gemini-1.5-flash";
const RIPPLE_SYSTEM_PROMPT = "You are Ripple, a highly efficient, local desktop AI assistant living inside a Windows/Mac Dynamic Island. Keep text responses incredibly brief, concise, and conversational. Aim for 1 to 2 short sentences maximum.";

const generateGeminiReply = async (prompt) => {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    return { ok: false, message: "Gemini is not configured. Set GEMINI_API_KEY." };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL_NAME}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const payload = {
    system_instruction: {
      parts: [{ text: RIPPLE_SYSTEM_PROMPT }],
    },
    contents: [
      {
        role: "user",
        parts: [{ text: prompt }],
      },
    ],
    generationConfig: {
      temperature: 0.5,
      maxOutputTokens: 120,
    },
  };

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    console.error("Gemini API error:", response.status, errorText);
    return { ok: false, message: "I ran into an error." };
  }

  const data = await response.json().catch(() => null);
  const text = data?.candidates?.[0]?.content?.parts
    ?.map((part) => part?.text || "")
    .join("")
    .trim();

  if (!text) {
    return { ok: false, message: "I ran into an error." };
  }

  return { ok: true, message: text };
};

const runPowerShell = (script, callbackOrOptions, maybeCallback) => {
  const callback = typeof callbackOrOptions === 'function' ? callbackOrOptions : maybeCallback;
  const options = typeof callbackOrOptions === 'function' ? (maybeCallback || {}) : (callbackOrOptions || {});
  execFile('powershell.exe', ['-NoProfile', '-Command', script], options, callback);
};

const mapWindowsMediaSource = (sourceAppUserModelId = "") => {
  const normalized = String(sourceAppUserModelId).toLowerCase();
  if (!normalized) return "System";
  if (normalized.includes("spotify")) return "Spotify";
  if (normalized.includes("applemusic") || (normalized.includes("apple") && normalized.includes("music"))) return "Apple Music";
  return "System";
};

const mapWindowsPlaybackState = (status = "", statusValue = null, controls = {}) => {
  const normalized = String(status).toLowerCase().trim();
  const numericStatus = Number.isFinite(Number(statusValue)) ? Number(statusValue) : (Number.isFinite(Number(normalized)) ? Number(normalized) : null);

  // Windows.Media.Control.GlobalSystemMediaTransportControlsSessionPlaybackStatus
  // 4 = Playing, 5 = Paused
  if (numericStatus === 4) return "playing";
  if (numericStatus === 5) return "paused";

  if (normalized.includes("play")) return "playing";
  if (normalized.includes("pause") || normalized.includes("stop") || normalized.includes("close")) return "paused";

  // Some players expose ambiguous states but still report actionable controls.
  if (controls.canPause === true) return "playing";
  if (controls.canPlay === true) return "paused";

  return "playing";
};

const parseTrackFromWindowTitle = (title = "") => {
  const cleaned = String(title).trim();
  if (!cleaned) return null;

  const normalized = cleaned.toLowerCase();
  const blockedTitles = new Set(["spotify", "spotify free", "spotify premium", "apple music", "music"]);
  if (blockedTitles.has(normalized)) return null;

  const separators = [" - ", " • ", " — "];
  for (const separator of separators) {
    if (!cleaned.includes(separator)) continue;
    const [left, ...rest] = cleaned.split(separator);
    const right = rest.join(separator)
      .replace(/\s+-\s+Spotify\s*$/i, "")
      .replace(/\s+-\s+Apple\s+Music\s*$/i, "")
      .replace(/^Spotify\s*[-:|]\s*/i, "")
      .replace(/^Apple\s+Music\s*[-:|]\s*/i, "")
      .trim();
    if (left.trim() && right) {
      return {
        name: left.trim(),
        artist: right,
      };
    }
  }

  return {
    name: cleaned,
    artist: "Unknown Artist",
  };
};

const parseWindowsProcessTitleFallback = (rawOutput, preferredSource = null) => {
  if (!rawOutput) return null;

  let parsed;
  try {
    parsed = JSON.parse(rawOutput);
  } catch {
    return null;
  }

  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const normalizedRows = rows
    .map((row) => {
      const processName = String(row.ProcessName || row.processName || "").toLowerCase();
      const source = processName.includes("spotify") ? "Spotify" : processName.includes("apple") ? "Apple Music" : "System";
      const details = parseTrackFromWindowTitle(row.MainWindowTitle || row.mainWindowTitle || "");
      if (!details) return null;
      return {
        source,
        state: "paused",
        isPlaying: false,
        ...details,
      };
    })
    .filter(Boolean);

  if (normalizedRows.length === 0) return null;
  if (preferredSource) {
    const preferred = normalizedRows.find((row) => row.source === preferredSource);
    if (preferred) return preferred;
  }

  return normalizedRows[0];
};

const parseRunningMediaSources = (rawOutput) => {
  if (!rawOutput) return [];

  let parsed;
  try {
    parsed = JSON.parse(rawOutput);
  } catch {
    return [];
  }

  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const sources = rows
    .map((row) => {
      const processName = String(row.ProcessName || row.processName || "").toLowerCase();
      if (processName.includes("spotify")) return "Spotify";
      if (processName.includes("apple")) return "Apple Music";
      return null;
    })
    .filter(Boolean);

  return [...new Set(sources)];
};

const shouldCacheWindowsTrack = (track) => {
  if (!track || track.source === "System") return false;
  const name = String(track.name || "").trim();
  const artist = String(track.artist || "").trim();
  return Boolean(name && name !== "Unknown Title") || Boolean(artist && artist !== "Unknown Artist");
};

ipcMain.handle('set-ignore-mouse-events', (event, ignore, forward) => {
  if (mainWindow) {
    if (process.platform !== 'linux') {
      mainWindow.setIgnoreMouseEvents(ignore, { forward: forward || false });
    } else {
      mainWindow.setFocusable(!ignore);
    }
  }
});

ipcMain.handle('focus-window', () => {
  if (mainWindow) {
    mainWindow.focus();
  }
});

ipcMain.on('send-to-gemini', async (event, userText) => {
  const prompt = typeof userText === "string" ? userText.trim() : "";
  if (!prompt) {
    event.sender.send('gemini-response', "I didn't catch that.");
    return;
  }

  try {
    const result = await generateGeminiReply(prompt);
    event.sender.send('gemini-response', result.message || "Okay.");
  } catch (error) {
    console.error('Gemini request failed:', error);
    event.sender.send('gemini-response', "I ran into an error.");
  }
});

ipcMain.handle('open-external', async (event, url) => {
  await shell.openExternal(url);
});

ipcMain.handle('launch-app', async (event, appName) => {
  const platform = process.platform;
  if (platform === 'darwin') {
    exec(`open -a "${appName}"`);
  } else if (platform === 'win32') {
    exec(`start "" "${appName}"`);
  } else {
    exec(appName);
  }
});

ipcMain.handle('get-displays', () => {
  const displays = screen.getAllDisplays();
  return displays.map(d => ({
    id: d.id,
    label: d.label || `Display ${d.id}`,
    bounds: d.bounds
  }));
});

ipcMain.handle('set-display', (event, displayId) => {
  if (mainWindow) {
    const displays = screen.getAllDisplays();
    const targetDisplay = displays.find(d => d.id.toString() === displayId.toString()) || screen.getPrimaryDisplay();

    const { x, y, width, height } = targetDisplay.bounds;
    const isLinux = process.platform === 'linux';

    mainWindow.setBounds({ x, y, width, height });
    if (!isLinux) {
      mainWindow.setFullScreen(true);
    }

    mainWindow.show();
  }
});

ipcMain.handle('update-window-position', (event, xPerc, yPx) => { });

ipcMain.handle('set-auto-launch', (event, enable) => {
  if (process.platform === 'linux') {
    const autostartPath = path.join(app.getPath('home'), '.config', 'autostart');
    const desktopFilePath = path.join(autostartPath, 'ripple.desktop');

    try {
      if (enable) {
        if (!fs.existsSync(autostartPath)) {
          fs.mkdirSync(autostartPath, { recursive: true });
        }
        const desktopFileContent = `[Desktop Entry]
Type=Application
Version=1.0
Name=Ripple
Comment=Ripple Desktop Assistant
Exec="${app.getPath('exe')}"
Icon=${getIconPath()}
Terminal=false
`;
        fs.writeFileSync(desktopFilePath, desktopFileContent);
      } else {
        if (fs.existsSync(desktopFilePath)) {
          fs.unlinkSync(desktopFilePath);
        }
      }
    } catch (e) {
      console.error('Failed to set auto-launch on Linux:', e);
    }
  } else if (process.platform === 'win32') {
    try {
      app.setLoginItemSettings({
        openAtLogin: enable,
        path: app.getPath('exe'),
      });
    } catch (e) {
      console.error('Failed to set login item settings on Windows:', e);
    }
  }
});

const getIconPath = () => {
  const ext = 'png';
  if (app.isPackaged) {
    const resPath = path.join(process.resourcesPath, `icon.${ext}`);
    const assetsPath = path.join(process.resourcesPath, `assets/icons/icon.${ext}`);

    if (fs.existsSync(resPath)) return resPath;
    if (fs.existsSync(assetsPath)) return assetsPath;

    return resPath;
  }
  return path.join(__dirname, `../../src/assets/icons/icon.${ext}`);
};

const createWindow = () => {
  const primaryDisplay = screen.getPrimaryDisplay();
  const { x, y, width, height } = primaryDisplay.bounds;
  const isLinux = process.platform === 'linux';
  const isWindows = process.platform === 'win32';
  const isMac = process.platform === 'darwin';

  const winWidth = width;
  const winHeight = height;
  const winX = x;
  const winY = y;

  const windowType = isWindows ? undefined : 'toolbar';

  mainWindow = new BrowserWindow({
    width: winWidth,
    height: winHeight,
    x: winX,
    y: winY,
    backgroundColor: "#00000000",
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    frame: false,
    ...(isWindows ? {} : { thickFrame: false }),
    hasShadow: false,
    skipTaskbar: true,
    icon: getIconPath(),
    ...(isMac ? { hiddenInMissionControl: true } : {}),
    ...(windowType ? { type: windowType } : {}),
    fullscreen: false,
    visibleOnFullScreen: true,
    acceptFirstMouse: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      devTools: false
    },
    show: false
  });

  if (!isLinux) {
    mainWindow.setFullScreen(true);
  }

  if (!isLinux) {
    mainWindow.setIgnoreMouseEvents(true, { forward: true });
  } else {
    // On Linux, native transparency handles click-through automatically. 
    // Using setIgnoreMouseEvents with forward: true blocks clicks on KDE Plasma and Debian.
    mainWindow.setFocusable(false);
  }

  const showDelay = isLinux ? 500 : 0;

  mainWindow.once('ready-to-show', () => {
    setTimeout(() => {
      if (mainWindow) {
        mainWindow.show();
        if (isLinux) {
          mainWindow.setAlwaysOnTop(true, 'screen-saver');
        }
        mainWindow.focus();
      }
    }, showDelay);
  });

  setTimeout(() => {
    if (mainWindow && !mainWindow.isVisible()) {
      mainWindow.show();
      mainWindow.focus();
    }
  }, 5000);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  try {
    mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } catch (_) {
  }

  if (!app.isPackaged || process.env.NODE_ENV === 'development') {
    mainWindow.loadURL("http://localhost:5173");
  } else {
    const rendererPath = path.join(__dirname, "../renderer/main_window/index.html");
    mainWindow.loadFile(rendererPath);
  }
};

app.whenReady().then(() => {
  if (process.platform === "darwin") {
    app.dock.hide();
  }

  const shortcutRegistered = globalShortcut.register('Alt+Space', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!mainWindow.isVisible()) {
      mainWindow.show();
    }
    mainWindow.webContents.send('trigger-voice-assistant');
    mainWindow.focus();
  });

  if (!shortcutRegistered) {
    console.error('Failed to register global shortcut Alt+Space');
  }

  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });

  try {
    const iconPath = getIconPath();
    const icon = nativeImage.createFromPath(iconPath);
    // Always resize specifically for the tray to ensure it fits the OS requirements (usually 16x16 or 32x32)
    const trayIcon = icon.resize({ width: 16, height: 16 });
    tray = new Tray(trayIcon);
    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Show/Hide Ripple',
        click: () => {
          if (mainWindow) {
            if (mainWindow.isVisible()) {
              mainWindow.hide();
            } else {
              mainWindow.show();
            }
          }
        }
      },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          app.quit();
        }
      }
    ]);
    tray.setToolTip('Ripple');
    tray.setContextMenu(contextMenu);
  } catch (e) {
    console.error('Failed to create tray:', e);
  }
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

//Keep in mind that this part was made by AI



ipcMain.handle('get-system-media', async () => {
  return new Promise((resolve) => {
    const platform = process.platform;

    if (platform === 'darwin') {
      const script = `
            tell application "System Events"
                set spotifyRunning to (name of every process) contains "Spotify"
                set musicRunning to (name of every process) contains "Music"
            end tell
            if spotifyRunning then
                try
                    tell application "Spotify"
                        set mediaState to player state as string
                        set songName to name of current track
                        set artistName to artist of current track
                        set albumName to album of current track
                        try
                            set artUrl to artwork url of current track
                        on error
                            set artUrl to ""
                        end try
                    end tell
                    return "Spotify" & "||" & mediaState & "||" & songName & "||" & artistName & "||" & albumName & "||" & artUrl
                on error
                    return "Error"
                end try
            else if musicRunning then
                try
                    tell application "Music" 
                        set mediaState to player state as string
                        set songName to name of current track
                        set artistName to artist of current track
                        set albumName to album of current track
                    end tell
                    return "Music" & "||" & mediaState & "||" & songName & "||" & artistName & "||" & albumName & "||" & "" 
                on error
                    return "Error"
                end try
            else
                return "None"
            end if
            `;
      exec(`osascript -e '${script}'`, (error, stdout) => {
        if (error) {
          return resolve(null);
        }
        const output = stdout.trim();

        if (!output || output === "None" || output === "Error") return resolve(null);

        const parts = output.split('||');
        if (parts.length >= 4) {
          resolve({
            name: parts[2],
            artist: parts[3],
            album: parts[4],
            artwork_url: parts[5] || null,
            state: parts[1] === 'playing' ? 'playing' : 'paused',
            source: parts[0]
          });
        } else {
          resolve(null);
        }
      });

    } else if (platform === 'win32') {
      const psScript = `
        Add-Type -AssemblyName System.Runtime.WindowsRuntime

        function Wait-AsyncOperation($operation) {
          if (-not $operation) { return $null }
          while ($operation.Status -eq 0) {
            Start-Sleep -Milliseconds 25
          }
          if ($operation.Status -ne 1) { return $null }
          return $operation.GetResults()
        }

        try {
          $managerOp = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]::RequestAsync()
          $manager = Wait-AsyncOperation $managerOp
          if (-not $manager) { return 'null' }
          $sessions = @($manager.GetSessions())
          if (-not $sessions -or $sessions.Count -eq 0) { return 'null' }

          $ranked = $sessions | ForEach-Object {
            $playbackInfo = $_.GetPlaybackInfo()
            $statusText = $playbackInfo.PlaybackStatus.ToString().ToLower()
            $statusValue = [int]$playbackInfo.PlaybackStatus
            $sourceId = $_.SourceAppUserModelId
            $sourceLower = ($sourceId + '').ToLower()
            $score = 0
            if ($statusText -eq 'playing' -or $statusValue -eq 4 -or [bool]$playbackInfo.Controls.IsPauseEnabled) { $score += 100 }
            if ($sourceLower -like '*spotify*') { $score += 50 }
            if ($sourceLower -like '*applemusic*') { $score += 45 }

            [PSCustomObject]@{
              Session = $_
              Status = $statusText
              StatusValue = $statusValue
              Source = $sourceId
              Score = $score
            }
          } | Sort-Object Score -Descending

          $selected = $ranked | Select-Object -First 1
          if (-not $selected) { return 'null' }

          $session = $selected.Session
          $selectedPlaybackInfo = $session.GetPlaybackInfo()
          $statusValue = [int]$selectedPlaybackInfo.PlaybackStatus
          $statusText = $selected.Status
          $props = Wait-AsyncOperation ($session.TryGetMediaPropertiesAsync())
          $thumbnail = if ($props) { $props.Thumbnail } else { $null }
          $artwork = ''
          $title = ''
          $artist = ''
          $album = ''

          if ($props) {
            $title = $props.Title
            $artist = $props.Artist
            $album = $props.AlbumTitle
          }

          $canPlay = $false
          $canPause = $false
          if ($selectedPlaybackInfo -and $selectedPlaybackInfo.Controls) {
            $canPlay = [bool]$selectedPlaybackInfo.Controls.IsPlayEnabled
            $canPause = [bool]$selectedPlaybackInfo.Controls.IsPauseEnabled
          }

          $timelineMoving = $false
          try {
            $t1 = $session.GetTimelineProperties()
            Start-Sleep -Milliseconds 300
            $t2 = $session.GetTimelineProperties()
            if ($t1 -and $t2) {
              $deltaTicks = [Math]::Abs(($t2.Position.Ticks) - ($t1.Position.Ticks))
              if ($deltaTicks -gt 1000000) { $timelineMoving = $true }
            }
          } catch { }

          $isPlaying = $false
          $isPausedSignal = ($statusValue -eq 5) -or ($statusText -eq 'paused') -or ($statusText -match 'pause|stop|close')
          $isPlayingSignal = ($statusValue -eq 4) -or ($statusText -eq 'playing') -or $timelineMoving

          if ($isPausedSignal) {
            $isPlaying = $false
          } elseif ($isPlayingSignal) {
            $isPlaying = $true
          } elseif ($canPause -and -not $canPlay) {
            $isPlaying = $true
          } elseif ($canPlay -and -not $canPause) {
            $isPlaying = $false
          } else {
            # Prefer showing pause icon for ambiguous states while a media session exists.
            $isPlaying = $true
          }

          if ($thumbnail) {
            try {
              $stream = Wait-AsyncOperation ($thumbnail.OpenReadAsync())
              if ($stream) {
                $buffer = New-Object byte[] $stream.Size
                $reader = New-Object Windows.Storage.Streams.DataReader $stream
                $null = Wait-AsyncOperation ($reader.LoadAsync($stream.Size))
                $reader.ReadBytes($buffer)
                $artwork = 'data:image/png;base64,' + [Convert]::ToBase64String($buffer)
                $reader.Close()
                $stream.Close()
              }
            } catch { }
          }

          $info = @{
            Title = $title
            Artist = $artist
            Album = $album
            Status = $statusText
            StatusValue = $statusValue
            Source = $selected.Source
            CanPlay = $canPlay
            CanPause = $canPause
            IsPlaying = $isPlaying
            Artwork = $artwork
          }

          return $info | ConvertTo-Json -Compress
        } catch {
          return 'null'
        }
      `;

      runPowerShell(psScript, { maxBuffer: 5 * 1024 * 1024 }, (error, stdout) => {
        const resolveFromWindowTitleFallback = (preferredSource = null, preferredState = "paused", preferredIsPlaying = false) => {
          const titleFallbackScript = `
            $items = @(Get-Process | Where-Object { $_.ProcessName -in @('Spotify', 'AppleMusic') } | Select-Object ProcessName, MainWindowTitle)
            if ($items.Count -gt 0) {
              $items | ConvertTo-Json -Compress
            } else {
              'null'
            }
          `;

          runPowerShell(titleFallbackScript, { maxBuffer: 1024 * 1024 }, (fallbackErr, fallbackOut) => {
            if (!fallbackErr && fallbackOut && fallbackOut.trim() !== "null" && fallbackOut.trim() !== "'null'") {
              const fallbackTrack = parseWindowsProcessTitleFallback(fallbackOut, preferredSource);
              const runningSources = parseRunningMediaSources(fallbackOut);

              if (fallbackTrack) {
                const resolvedTrack = {
                  ...fallbackTrack,
                  state: preferredState || fallbackTrack.state || "paused",
                  isPlaying: Boolean(preferredIsPlaying),
                };
                if (shouldCacheWindowsTrack(resolvedTrack)) {
                  lastKnownWindowsMediaTrack = {
                    ...resolvedTrack,
                    state: resolvedTrack.state,
                  };
                  lastKnownWindowsMediaTrackAt = Date.now();
                }
                resolve(resolvedTrack);
                return;
              }

              if (runningSources.length > 0) {
                const preferredRunning = preferredSource && runningSources.includes(preferredSource) ? preferredSource : null;
                const activeSource = preferredRunning || runningSources[0];

                if (lastKnownWindowsMediaTrack && lastKnownWindowsMediaTrack.source === activeSource) {
                  const cacheAgeMs = Date.now() - lastKnownWindowsMediaTrackAt;
                  const keepPlayingFromCache = cacheAgeMs < 8000 && lastKnownWindowsMediaTrack.isPlaying === true;
                  const resolvedIsPlaying = preferredIsPlaying || keepPlayingFromCache;
                  resolve({
                    ...lastKnownWindowsMediaTrack,
                    state: resolvedIsPlaying ? "playing" : (preferredState || "paused"),
                    isPlaying: resolvedIsPlaying,
                    source: activeSource,
                  });
                  return;
                }

                resolve({
                  name: "Unknown Title",
                  artist: "Unknown Artist",
                  state: "playing",
                  isPlaying: true,
                  source: activeSource,
                });
                return;
              }
            }

            if (preferredSource && preferredSource !== "System") {
              if (lastKnownWindowsMediaTrack && lastKnownWindowsMediaTrack.source === preferredSource) {
                const cacheAgeMs = Date.now() - lastKnownWindowsMediaTrackAt;
                const keepPlayingFromCache = cacheAgeMs < 8000 && lastKnownWindowsMediaTrack.isPlaying === true;
                const resolvedIsPlaying = preferredIsPlaying || keepPlayingFromCache;
                resolve({
                  ...lastKnownWindowsMediaTrack,
                  state: resolvedIsPlaying ? "playing" : (preferredState || "paused"),
                  isPlaying: resolvedIsPlaying,
                  source: preferredSource,
                });
                return;
              }

              resolve({
                name: "Unknown Title",
                artist: "Unknown Artist",
                state: preferredIsPlaying ? "playing" : preferredState,
                isPlaying: Boolean(preferredIsPlaying),
                source: preferredSource,
              });
              return;
            }

            resolve(null);
          });
        };

        if (error || !stdout || stdout.trim() === "null" || stdout.trim() === "'null'") {
          resolveFromWindowTitleFallback(null, "paused", false);
          return;
        }

        try {
          const data = JSON.parse(stdout);
          const source = mapWindowsMediaSource(data.Source);
          const mappedState = mapWindowsPlaybackState(data.Status, data.StatusValue, {
            canPause: data.CanPause,
            canPlay: data.CanPlay,
          });
          const isPlaying = typeof data.IsPlaying === "boolean" ? data.IsPlaying : mappedState === "playing";
          const state = isPlaying ? "playing" : "paused";

          const title = String(data.Title || "").trim();
          const artist = String(data.Artist || "").trim();
          const hasMetadata = Boolean(title || artist);

          if (!hasMetadata) {
            resolveFromWindowTitleFallback(source, state, isPlaying);
            return;
          }

          const resolvedTrack = {
            name: title || "Unknown Title",
            artist: artist || "Unknown Artist",
            album: data.Album || "",
            artwork_url: data.Artwork || null,
            state,
            isPlaying,
            source,
          };

          if (shouldCacheWindowsTrack(resolvedTrack)) {
            lastKnownWindowsMediaTrack = {
              ...resolvedTrack,
              state: resolvedTrack.state,
            };
            lastKnownWindowsMediaTrackAt = Date.now();
          }

          resolve(resolvedTrack);
        } catch (e) {
          resolveFromWindowTitleFallback(null, "paused", false);
        }
      });

    } else if (platform === 'linux') {
      exec('playerctl metadata --format "{{title}}||{{artist}}||{{album}}||{{status}}"', (err, stdout) => {
        if (err || !stdout) return resolve(null);
        const parts = stdout.trim().split('||');
        resolve({
          name: parts[0],
          artist: parts[1],
          album: parts[2],
          state: parts[3].toLowerCase(),
          source: 'System'
        });
      });
    } else {
      resolve(null);
    }
  });
});

ipcMain.handle('get-bluetooth-status', async () => {
  return new Promise((resolve) => {
    const platform = process.platform;
    if (platform === 'darwin') {
      exec('system_profiler SPBluetoothDataType -json', (error, stdout) => {
        if (error) return resolve(false);
        try {
          const data = JSON.parse(stdout);
          const bluetoothData = data.SPBluetoothDataType[0];
          const hasConnectedDevices = bluetoothData.device_connected && bluetoothData.device_connected.length > 0;
          resolve(hasConnectedDevices);
        } catch (e) {
          resolve(false);
        }
      });
    } else if (platform === 'win32') {
      const psScript = `
        Add-Type -AssemblyName System.Runtime.WindowsRuntime
        $devices = [Windows.Devices.Enumeration.DeviceInformation, Windows.Devices.Enumeration, ContentType = WindowsRuntime]::FindAllAsync('(System.Devices.Aep.ProtocolId:="{e0cbf06c-5021-4943-9112-460f89956c33}") AND (System.Devices.Aep.IsConnected:=$true)').GetAwaiter().GetResult()
        return $devices.Count > 0
      `;
      exec(`powershell -Command "${psScript.replace(/"/g, '\\"')}"`, (error, stdout) => {
        if (error) return resolve(false);
        resolve(stdout.trim().toLowerCase() === 'true');
      });
    } else if (platform === 'linux') {
      exec('bluetoothctl devices Connected', (error, stdout) => {
        if (error) return resolve(false);
        resolve(stdout.trim().length > 0);
      });
    } else {
      resolve(false);
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform === 'linux' && !tray) {
    app.quit();
  }
});

// System Media Controls Handler
ipcMain.handle('control-system-media', async (event, command) => {
  const platform = process.platform;
  if (platform === 'darwin') {
    const script = `
        tell application "System Events"
            set spotifyRunning to (name of every process) contains "Spotify"
            set musicRunning to (name of every process) contains "Music"
        end tell
        if spotifyRunning then
            tell application "Spotify" to ${command} track
        else if musicRunning then
            tell application "Music" to ${command} track
        end if
        `;
    exec(`osascript -e '${script}'`);
  } else if (platform === 'win32') {
    const commandMethodMap = {
      playpause: 'TryTogglePlayPauseAsync',
      next: 'TrySkipNextAsync',
      previous: 'TrySkipPreviousAsync',
      play: 'TryPlayAsync',
      pause: 'TryPauseAsync',
      stop: 'TryStopAsync',
    };

    const methodName = commandMethodMap[command];
    if (!methodName) return;

    const psScript = `
      Add-Type -AssemblyName System.Runtime.WindowsRuntime

      function Wait-AsyncOperation($operation) {
        if (-not $operation) { return $null }
        while ($operation.Status -eq 0) {
          Start-Sleep -Milliseconds 25
        }
        if ($operation.Status -ne 1) { return $null }
        return $operation.GetResults()
      }

      function Send-MediaKey([int]$vk) {
        Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class NativeKey {
  [DllImport("user32.dll", SetLastError=true)]
  public static extern void keybd_event(byte bVk, byte bScan, int dwFlags, int dwExtraInfo);
}
"@
        [NativeKey]::keybd_event([byte]$vk, 0, 0, 0)
        [NativeKey]::keybd_event([byte]$vk, 0, 2, 0)
      }

      try {
        $managerOp = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]::RequestAsync()
        $manager = Wait-AsyncOperation $managerOp
        if (-not $manager) {
          if ('${command}' -eq 'playpause') { Send-MediaKey 0xB3 }
          if ('${command}' -eq 'next') { Send-MediaKey 0xB0 }
          if ('${command}' -eq 'previous') { Send-MediaKey 0xB1 }
          return
        }
        $sessions = @($manager.GetSessions())
        if (-not $sessions -or $sessions.Count -eq 0) {
          if ('${command}' -eq 'playpause') { Send-MediaKey 0xB3 }
          if ('${command}' -eq 'next') { Send-MediaKey 0xB0 }
          if ('${command}' -eq 'previous') { Send-MediaKey 0xB1 }
          return
        }

        $ranked = $sessions | ForEach-Object {
          $playbackInfo = $_.GetPlaybackInfo()
          $statusText = $playbackInfo.PlaybackStatus.ToString().ToLower()
          $statusValue = [int]$playbackInfo.PlaybackStatus
          $sourceId = $_.SourceAppUserModelId
          $sourceLower = ($sourceId + '').ToLower()
          $score = 0
          if ($statusText -eq 'playing' -or $statusValue -eq 4 -or [bool]$playbackInfo.Controls.IsPauseEnabled) { $score += 100 }
          if ($sourceLower -like '*spotify*') { $score += 50 }
          if ($sourceLower -like '*applemusic*') { $score += 45 }

          [PSCustomObject]@{
            Session = $_
            Score = $score
          }
        } | Sort-Object Score -Descending

        $selected = $ranked | Select-Object -First 1
        if (-not $selected) {
          if ('${command}' -eq 'playpause') { Send-MediaKey 0xB3 }
          if ('${command}' -eq 'next') { Send-MediaKey 0xB0 }
          if ('${command}' -eq 'previous') { Send-MediaKey 0xB1 }
          return
        }

        $session = $selected.Session
        $null = Wait-AsyncOperation ($session.${methodName}())
      } catch {
        if ('${command}' -eq 'playpause') { Send-MediaKey 0xB3 }
        if ('${command}' -eq 'next') { Send-MediaKey 0xB0 }
        if ('${command}' -eq 'previous') { Send-MediaKey 0xB1 }
      }
    `;

    runPowerShell(psScript, () => { });
  } else if (platform === 'linux') {
    let cmd = command;
    if (command === 'playpause') cmd = 'play-pause';
    exec(`playerctl ${cmd}`);
  }
});