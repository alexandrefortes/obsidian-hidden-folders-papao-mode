import { registerWhatsNewView } from './whats-new'
import { type App, debounce, Notice, Plugin, TAbstractFile } from 'obsidian'
import { produce } from 'immer'
import type { Draft } from 'immer'
import {
    DEFAULT_ALLOWED_EXTENSIONS,
    DEFAULT_EXCLUDED_FOLDERS,
    createDefaultSettings
} from './types/plugin-settings.intf'
import type { PluginSettings } from './types/plugin-settings.intf'
import { HiddenFoldersAccessSettingsTab } from './settings/settings-tab'
import { HiddenFoldersIndexer, normalizeFolderPrefix } from './services/hidden-folders-indexer'
import { log } from '../utils/log'

const INDEX_PROGRESS_INTERVAL_MS = 500
const COMPLETION_NOTICE_MS = 4000
const ERROR_NOTICE_MS = 8000
/** Per-vault localStorage key of the metadata-cache snapshot. */
export const METADATA_SNAPSHOT_KEY = 'hidden-folders-papao-mode:metadata-snapshot'
const SNAPSHOT_SAVE_DELAY_MS = 5000
const VAULT_TEARDOWN = Symbol.for('hidden-folders-papao-mode:pending-teardown')
type VaultWithTeardown = App['vault'] & { [VAULT_TEARDOWN]?: Promise<void> }
export type NoticeTimers = Pick<
    Window,
    'setInterval' | 'clearInterval' | 'setTimeout' | 'clearTimeout'
>

export class HiddenFoldersAccessPlugin extends Plugin {
    override settings: PluginSettings = produce(createDefaultSettings(), () => {})
    indexer: HiddenFoldersIndexer = new HiddenFoldersIndexer(this.app)
    private indexUpdates: Promise<void> = Promise.resolve()
    private readonly closeIndexNotices = new Set<() => void>()
    private initialized = false
    private unloaded = false

    override async onload(): Promise<void> {
        // Must run before anything can call saveData (fresh-install detection)
        registerWhatsNewView(this)
        log('Initializing plugin', 'debug')
        await this.loadSettings()
        const vault = this.app.vault as VaultWithTeardown
        while (!this.unloaded) {
            const teardown = vault[VAULT_TEARDOWN]
            if (!teardown) break
            await teardown
        }
        if (this.unloaded) return

        this.addSettingTab(new HiddenFoldersAccessSettingsTab(this.app, this))

        // Put the cached metadata of the hidden files back right away: it
        // must happen before Obsidian purges unreferenced metadata (60 s
        // after startup) and before the files are injected on layout ready.
        this.indexer.loadMetadataSnapshot(this.app.loadLocalStorage(METADATA_SNAPSHOT_KEY))
        this.indexer.restoreMetadata(this.settings.enabledFolders)
        this.registerSnapshotTriggers()
        this.initialized = true

        this.addCommand({
            id: 'rescan-hidden-folders',
            name: 'Rescan hidden folders',
            callback: () => {
                this.runBackgroundSync()
            }
        })

        // Wait until the vault layout is ready so that reconcile* calls
        // don't race with Obsidian's own startup scan.
        this.app.workspace.onLayoutReady(() => {
            this.runBackgroundSync()
        })
    }

    override onunload(): void {
        this.unloaded = true
        log('Unloading plugin', 'debug')

        // The vault survives re-evaluation of the plugin bundle.
        const vault = this.app.vault as VaultWithTeardown
        const previous = vault[VAULT_TEARDOWN]
        const current = this.indexer.teardown().catch((err: unknown) => {
            log('Failed to remove hidden folders from the index', 'error', err)
        })
        const cleanup = Promise.all([previous, current]).then(() => {
            if (vault[VAULT_TEARDOWN] === cleanup) delete vault[VAULT_TEARDOWN]
        })
        vault[VAULT_TEARDOWN] = cleanup

        for (const close of this.closeIndexNotices) close()
        this.requestSnapshotSave.cancel()
        // Teardown defers cleanup, so the snapshot still sees the indexed files.
        if (this.initialized) this.saveMetadataSnapshot()
    }

    /**
     * Persist the metadata-cache entries of the indexed hidden files, so the
     * next startup can restore them. localStorage is per vault, synchronous
     * (safe in onunload) and not synced to other devices.
     */
    saveMetadataSnapshot(): void {
        try {
            const snapshot = this.indexer.captureMetadataSnapshot(this.settings.enabledFolders)
            if (snapshot === null) return
            this.app.saveLocalStorage(
                METADATA_SNAPSHOT_KEY,
                snapshot.entries.length > 0 ? snapshot : null
            )
        } catch (err) {
            log('Failed to save the metadata snapshot', 'warn', err)
        }
    }

    private readonly requestSnapshotSave = debounce(
        () => {
            if (!this.unloaded) this.saveMetadataSnapshot()
        },
        SNAPSHOT_SAVE_DELAY_MS,
        true
    )

    /**
     * Save the snapshot (debounced) after the metadata of an indexed hidden
     * file changes, or after such a file is deleted or renamed.
     */
    private registerSnapshotTriggers(): void {
        const onPath = (file: TAbstractFile, oldPath?: string): void => {
            if (this.unloaded) return
            if (
                this.indexer.isIndexedPath(file.path) ||
                (oldPath !== undefined && this.indexer.isIndexedPath(oldPath))
            ) {
                this.requestSnapshotSave()
            }
        }
        this.registerEvent(this.app.metadataCache.on('changed', (file) => onPath(file)))
        this.registerEvent(this.app.vault.on('delete', (file) => onPath(file)))
        this.registerEvent(this.app.vault.on('rename', (file, oldPath) => onPath(file, oldPath)))
    }

    async loadSettings(): Promise<void> {
        const loaded = (await this.loadData()) as Partial<PluginSettings> | null

        this.settings = produce(createDefaultSettings(), (draft: Draft<PluginSettings>) => {
            if (loaded && Array.isArray(loaded.enabledFolders)) {
                draft.enabledFolders = Array.from(
                    new Set(
                        loaded.enabledFolders
                            .filter((entry): entry is string => typeof entry === 'string')
                            .map(normalizeFolderPrefix)
                            .filter(Boolean)
                    )
                )
            }
            if (loaded && Array.isArray(loaded.allowedExtensions)) {
                draft.allowedExtensions = loaded.allowedExtensions
                    .filter((entry): entry is string => typeof entry === 'string')
                    .map((e) => e.replace(/^\./, '').trim().toLowerCase())
                    .filter(Boolean)
            } else {
                // Older installs (pre-allowlist) fall back to the defaults.
                draft.allowedExtensions = [...DEFAULT_ALLOWED_EXTENSIONS]
            }
            if (loaded && Array.isArray(loaded.excludedFolders)) {
                draft.excludedFolders = loaded.excludedFolders
                    .filter((entry): entry is string => typeof entry === 'string')
                    .map((e) => e.trim())
                    .filter(Boolean)
            } else {
                // Older installs (pre-skip-list) get the defaults.
                draft.excludedFolders = [...DEFAULT_EXCLUDED_FOLDERS]
            }
        })

        this.indexer.setAllowedExtensions(this.settings.allowedExtensions)
        this.indexer.setExcludedFolders(this.settings.excludedFolders)
    }

    async saveSettings(): Promise<void> {
        await this.saveData(this.settings)
    }

    /** Serializes settings writes; see updateSettings. */
    private settingsWriteChain: Promise<void> = Promise.resolve()

    /**
     * Apply a mutation to the settings (via immer) and persist the result.
     * The single write path — the settings tab and the domain methods below
     * route every edit through here so persistence happens in exactly one
     * place.
     */
    updateSettings(mutator: (draft: Draft<PluginSettings>) => void): Promise<void> {
        // Persist-then-commit: swap memory only after saveData() succeeds, so
        // a rejected write rolls the control back to the on-disk truth.
        // Serialized: writes queue and each mutation derives from the
        // previous COMMITTED state — without this, overlapping calls produce
        // from the same base across the save await and the second commit
        // silently drops the first edit.
        const run = async (): Promise<void> => {
            const next = produce(this.settings, mutator)
            await this.saveData(next)
            this.settings = next
        }
        const p = this.settingsWriteChain.then(run, run)
        this.settingsWriteChain = p.catch(() => {})
        return p
    }

    /**
     * Replace the allowed-extension list and re-apply it to every currently
     * enabled folder. Returns once the new list is persisted — the rebuild of
     * each folder runs in the background with its own progress notice.
     */
    async updateAllowedExtensions(extensions: readonly string[]): Promise<void> {
        const normalized = Array.from(
            new Set(
                extensions.map((e) => e.replace(/^\./, '').trim().toLowerCase()).filter(Boolean)
            )
        ).sort()

        await this.updateSettings((draft) => {
            draft.allowedExtensions = normalized
        })
        // Side effects only after the write landed: a failed persist must not
        // rebuild the index against a filter that was never stored.
        this.indexer.setAllowedExtensions(normalized)
        this.runBackgroundRebuild()
    }

    /**
     * Replace the excluded folder names and re-apply them to every currently
     * enabled folder, like updateAllowedExtensions.
     */
    async updateExcludedFolders(names: readonly string[]): Promise<void> {
        const normalized = Array.from(new Set(names.map((n) => n.trim()).filter(Boolean))).sort()

        await this.updateSettings((draft) => {
            draft.excludedFolders = normalized
        })
        // Side effects only after the write landed (see updateAllowedExtensions).
        this.indexer.setExcludedFolders(normalized)
        this.runBackgroundRebuild()
    }

    /**
     * Update persisted settings and kick off background indexing.
     * Returns as soon as settings are persisted — the actual indexing/cleanup
     * runs asynchronously with per-folder progress notices.
     */
    async updateEnabledFolders(folders: readonly string[]): Promise<void> {
        const deduped = Array.from(
            new Set(folders.map(normalizeFolderPrefix).filter(Boolean))
        ).sort()
        await this.updateSettings((draft) => {
            draft.enabledFolders = deduped
        })
        // Side effect only after the write landed — see updateSettings.
        this.runBackgroundSync()
    }

    /**
     * Enable or disable a single folder. The new list is derived INSIDE the
     * mutator, against the previously COMMITTED state: computing it at the
     * call site would capture a pre-commit snapshot, and two quick toggles on
     * different folders would each build on the same base — the second
     * silently dropping the first (the old optimistic tab was immune because
     * it committed synchronously).
     */
    async setFolderEnabled(folder: string, enabled: boolean): Promise<void> {
        const path = normalizeFolderPrefix(folder)
        if (!path) return
        await this.updateSettings((draft) => {
            const current = new Set(draft.enabledFolders)
            if (enabled) {
                current.add(path)
            } else {
                current.delete(path)
            }
            draft.enabledFolders = Array.from(current).sort()
        })
        // Side effect only after the write landed — see updateSettings.
        this.runBackgroundSync()
    }

    /**
     * Diff the current indexer state against the settings and spawn one background
     * task per folder that needs to be enabled or disabled.
     */
    private runBackgroundSync(): void {
        this.queueIndexUpdate(async () => {
            const desired = new Set(this.settings.enabledFolders)
            const current = new Set(this.indexer.getEnabledPrefixes())
            const tasks = Array.from(desired)
                .filter((path) => !current.has(path))
                .map((path) => this.startEnableTask(path))
            for (const path of this.indexer.getManagedPrefixes()) {
                if (!desired.has(path)) tasks.push(this.startDisableTask(path))
            }
            await Promise.allSettled(tasks)
        })
    }

    /**
     * Force a full disable + re-enable for every configured folder. Used when
     * a setting (allowlist) changes and the existing injected entries need to
     * be rebuilt under the new filter.
     */
    private runBackgroundRebuild(): void {
        this.queueIndexUpdate(async () => {
            await Promise.allSettled(
                this.settings.enabledFolders.map((path) => this.startRebuildTask(path))
            )
        })
    }

    private queueIndexUpdate(update: () => Promise<void>): void {
        this.indexUpdates = this.indexUpdates
            .then(async () => {
                if (!this.unloaded) await update()
            })
            .catch((err: unknown) => {
                log('Failed to update hidden folders', 'error', err)
            })
    }

    private async startRebuildTask(path: string): Promise<void> {
        // Skip silently if the folder is no longer on disk — the config entry
        // is preserved and will be indexed again next time it reappears.
        if (!(await this.indexer.pathExistsOnDisk(path))) {
            log(`Skipping rebuild for missing folder "${path}"`, 'debug')
            return
        }
        await this.runFolderTask(path, 'Rebuilding index for', 'Indexed', async () => {
            await this.indexer.disablePath(path)
            if (!this.unloaded) await this.indexer.enablePath(path)
        })
    }

    private async startEnableTask(path: string): Promise<void> {
        // Skip silently if the configured folder is missing on disk. No notice,
        // no error — the config stays as-is and will be picked up on the next
        // sync (restart, toggle, rescan command) when the folder reappears.
        if (!(await this.indexer.pathExistsOnDisk(path))) {
            log(`Skipping indexing for missing folder "${path}"`, 'debug')
            return
        }
        await this.runFolderTask(path, 'Indexing', 'Indexed', () => this.indexer.enablePath(path))
    }

    private startDisableTask(path: string): Promise<void> {
        return this.runFolderTask(path, 'Removing', 'Removed', () => this.indexer.disablePath(path))
    }

    private async runFolderTask(
        path: string,
        progress: string,
        completed: string,
        operation: () => Promise<void>,
        timers: NoticeTimers = window
    ): Promise<void> {
        if (this.unloaded) return

        const notice = new Notice(`${progress} ${path}…`, 0)
        const tick = timers.setInterval(() => {
            notice.setMessage(`${progress} ${path}… ${this.countLoaded(path)} entries`)
        }, INDEX_PROGRESS_INTERVAL_MS)
        let dismiss: number | undefined
        const close = (): void => {
            timers.clearInterval(tick)
            if (dismiss !== undefined) timers.clearTimeout(dismiss)
            this.closeIndexNotices.delete(close)
            notice.hide()
        }
        this.closeIndexNotices.add(close)

        try {
            await operation()
            if (this.unloaded) return
            this.requestSnapshotSave()
            notice.setMessage(`${completed} ${path} (${this.countLoaded(path)} entries)`)
            dismiss = timers.setTimeout(close, COMPLETION_NOTICE_MS)
        } catch (err) {
            if (this.unloaded) return
            log(`Failed to update the index for "${path}"`, 'error', err)
            const message = err instanceof Error ? err.message : String(err)
            notice.setMessage(`Failed to update the index for ${path}: ${message}`)
            dismiss = timers.setTimeout(close, ERROR_NOTICE_MS)
        } finally {
            if (this.closeIndexNotices.has(close)) timers.clearInterval(tick)
        }
    }

    private countLoaded(prefix: string): number {
        const needle = `${prefix}/`
        return this.app.vault
            .getAllLoadedFiles()
            .filter((f) => f.path === prefix || f.path.startsWith(needle)).length
    }
}
