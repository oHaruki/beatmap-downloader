import { contextBridge, ipcRenderer } from "electron";
import type {
  DownloadJob,
  DownloadProgressEvent,
  CredentialSaveResult,
  InstalledSongsScan,
  OsuFolderSelection,
  RendererApi,
  SearchFilters,
  SearchResult,
} from "@shared/types";

const api: RendererApi = {
  searchBeatmapsets: (filters: SearchFilters): Promise<SearchResult> =>
    ipcRenderer.invoke("search-beatmapsets", filters),

  cancelSearch: (): Promise<boolean> => ipcRenderer.invoke("cancel-search"),

  chooseOutputFolder: (): Promise<string | null> => ipcRenderer.invoke("choose-output-folder"),

  getOutputFolder: (): Promise<string> => ipcRenderer.invoke("get-output-folder"),

  getDownloadedIds: (outDir: string): Promise<number[]> => ipcRenderer.invoke("get-downloaded-ids", outDir),

  getOsuFolder: (): Promise<OsuFolderSelection | null> => ipcRenderer.invoke("get-osu-folder"),
  getOsuFolderSettings: () => ipcRenderer.invoke("get-osu-folder-settings"),
  setOsuFolderSettings: (settings) => ipcRenderer.invoke("set-osu-folder-settings", settings),

  chooseOsuFolder: (): Promise<OsuFolderSelection | null> => ipcRenderer.invoke("choose-osu-folder"),

  getInstalledBeatmapsetIds: (
    osuFolder: string,
    songsFolder: string,
  ): Promise<InstalledSongsScan> =>
    ipcRenderer.invoke("get-installed-beatmapset-ids", osuFolder, songsFolder),

  hasApiCredentials: (): Promise<boolean> => ipcRenderer.invoke("has-api-credentials"),

  getCredentialSettings: () => ipcRenderer.invoke("get-credential-settings"),
  setApiCredentials: (clientId: string, clientSecret: string, remember: boolean): Promise<CredentialSaveResult> =>
    ipcRenderer.invoke("set-api-credentials", clientId, clientSecret, remember),
  forgetApiCredentials: () => ipcRenderer.invoke("forget-api-credentials"),
  getSearchPresets: () => ipcRenderer.invoke("get-search-presets"),
  saveSearchPresets: (presets) => ipcRenderer.invoke("save-search-presets", presets),
  getDownloadHistory: () => ipcRenderer.invoke("get-download-history"),
  revealDownload: (id) => ipcRenderer.invoke("reveal-download", id),
  exportFailedIds: (ids) => ipcRenderer.invoke("export-failed-ids", ids),
  resolveBeatmapLinks: (text, bareIds) => ipcRenderer.invoke("resolve-beatmap-links", text, bareIds),
  cancelLinkLookup: () => ipcRenderer.invoke("cancel-link-lookup"),
  getDisabledMirrors: () => ipcRenderer.invoke("get-disabled-mirrors"),
  setMirrorEnabled: (id, enabled) => ipcRenderer.invoke("set-mirror-enabled", id, enabled),
  getParallelDownloads: () => ipcRenderer.invoke("get-parallel-downloads"),
  setParallelDownloads: (value) => ipcRenderer.invoke("set-parallel-downloads", value),

  startDownload: (
    jobs: DownloadJob[],
    outDir: string,
    force: boolean,
    installedIds: number[]
  ): Promise<{ done: true }> => ipcRenderer.invoke("start-download", jobs, outDir, force, installedIds),

  cancelDownload: (): Promise<boolean> => ipcRenderer.invoke("cancel-download"),

  getAutoImportEnabled: (): Promise<boolean> => ipcRenderer.invoke("get-auto-import-enabled"),

  setAutoImportEnabled: (enabled: boolean): Promise<boolean> =>
    ipcRenderer.invoke("set-auto-import-enabled", enabled),

  openOutputFolder: (): Promise<string> => ipcRenderer.invoke("open-output-folder"),

  openOsuFolder: (): Promise<string> => ipcRenderer.invoke("open-osu-folder"),

  onDownloadProgress: (callback: (event: DownloadProgressEvent) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: DownloadProgressEvent): void =>
      callback(progress);
    ipcRenderer.on("download-progress", listener);
    return () => ipcRenderer.removeListener("download-progress", listener);
  },

  windowMinimize: (): void => ipcRenderer.send("window-minimize"),
  windowToggleMaximize: (): void => ipcRenderer.send("window-toggle-maximize"),
  windowClose: (): void => ipcRenderer.send("window-close"),
  windowIsMaximized: (): Promise<boolean> => ipcRenderer.invoke("window-is-maximized"),

  onWindowMaximizedChange: (callback: (maximized: boolean) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, maximized: boolean): void => callback(maximized);
    ipcRenderer.on("window-maximized-changed", listener);
    return () => ipcRenderer.removeListener("window-maximized-changed", listener);
  },
};

contextBridge.exposeInMainWorld("api", api);
