import { type App, type DataAdapter, normalizePath, TAbstractFile } from 'obsidian'
import { stat } from 'node:fs/promises'
import { extensionNotAllowed } from '../../utils/extensions'
import { isInExcludedFolder } from '../../utils/excluded-folders'
import { log } from '../../utils/log'
import {
    collectEntries,
    type FileCacheEntry,
    type InternalMetadataCache,
    isUsableMetadataCache,
    type MetadataSnapshot,
    parseSnapshot,
    pruneUnclaimed,
    restoreEntries,
    serializeSnapshot
} from './metadata-cache-snapshot'

type ReconcileFn = (fullPath: string, path?: string, silent?: boolean) => Promise<void>
type ListRecursiveChildFn = (parent: string, name: string) => Promise<void>

/**
 * Undocumented internals of the FileSystemAdapter that we rely on.
 * These exist on desktop (FileSystemAdapter) builds of Obsidian.
 * We cast to this shape explicitly rather than polluting the global typings.
 */
interface InternalAdapter extends DataAdapter {
    files?: Record<string, unknown> | null
    watchers?: Record<string, unknown>
    getFullRealPath(path: string): string
    listRecursive(path: string): Promise<void>
    listRecursiveChild: ListRecursiveChildFn
    reconcileFile: ReconcileFn
    reconcileFileInternal(fullPath: string, path: string): Promise<void>
    reconcileFolderCreation(fullPath: string, path: string): Promise<void>
    reconcileDeletion(fullPath: string, path: string, force?: boolean): Promise<void>
    watchHiddenRecursive(path: string): Promise<void>
    stopWatchPath?(path: string): void
    trigger(event: string, ...args: unknown[]): void
}

interface PatchMemo {
    originalListRecursiveChild: ListRecursiveChildFn
    originalReconcileFile: ReconcileFn
    listRecursiveChild: ListRecursiveChildFn
    reconcileFile: ReconcileFn
}

const hasFsENOENT = (err: unknown): boolean =>
    typeof err === 'object' && err !== null && (err as { code?: string }).code === 'ENOENT'

const yieldToEventLoop = (): Promise<void> =>
    new Promise((resolve) => window.setTimeout(resolve, 0))

export function normalizeFolderPrefix(path: string): string {
    return normalizePath(path.replaceAll('\\', '/')).replace(/^\/+|\/+$/g, '')
}

function logicalAdapterPath(path: string): string | undefined {
    // An omitted normalized argument is recoverable only from a vault-relative path.
    if (/^[\\/]/u.test(path) || path.includes(':') || path.split(/[\\/]/u).includes('..')) {
        return undefined
    }
    return normalizeFolderPrefix(path)
}

/**
 * Makes a set of hidden root-level folders visible to Obsidian's vault cache,
 * metadata cache and Bases by bypassing the built-in hidden-path filter that
 * the data adapter normally applies.
 *
 * Strategy:
 *  1. Monkey-patch `adapter.listRecursiveChild` and `adapter.reconcileFile`.
 *     The originals call an internal `ru(path)` check that drops hidden paths
 *     and routes them through `reconcileDeletion`. Our patches skip that
 *     check for whitelisted paths and go straight to `reconcileFileInternal`.
 *  2. Call `reconcileFolderCreation(path, path)` for each enabled folder.
 *     That cascades through `listRecursive` (and therefore through our
 *     patched `listRecursiveChild`) and populates every descendant.
 *  3. Call `watchHiddenRecursive(path)` so fs.watch events fire on future
 *     changes. Obsidian funnels those events into `reconcileFile` — our
 *     patched version — so live updates keep working.
 *
 * On cleanup we remove the injected entries from the vault, stop watchers
 * and restore the original adapter methods.
 *
 * Restarts: Obsidian forgets the metadata-cache entries of hidden files at
 * each startup. The indexer keeps a snapshot of them (see
 * `metadata-cache-snapshot.ts`) and puts them back before step 2, so
 * unchanged files are not read, hashed and parsed again.
 */
export class HiddenFoldersIndexer {
    private readonly enabledPrefixes = new Set<string>()
    private readonly pendingRemovals = new Set<string>()
    private readonly inFlight = new Map<string, Promise<void>>()
    private readonly reconciliations = new Map<Promise<void>, string>()
    private teardownTask: Promise<void> | null = null
    private allowedExtensions: Set<string> = new Set()
    private excludedFolders: Set<string> = new Set()
    private patches: PatchMemo | null = null
    /** Last known metadata-cache entries of hidden files, by path. */
    private savedEntries = new Map<string, FileCacheEntry>()
    /** Entries put back by `restoreMetadata` that no file has claimed yet. */
    private readonly restoredByPrefix = new Map<string, Map<string, FileCacheEntry>>()

    constructor(private readonly app: App) {}

    /**
     * Replace the extension allowlist. Paths with extensions not in this set
     * are skipped during indexing and when fs events fire. Changing the list
     * only affects future operations — already-injected entries are not
     * retroactively removed. Call `sync()` or toggle the folders to re-apply.
     */
    setAllowedExtensions(extensions: readonly string[]): void {
        this.allowedExtensions = new Set(
            extensions.map((e) => e.replace(/^\./, '').trim().toLowerCase()).filter(Boolean)
        )
    }

    /**
     * Read-only view of the current extension allowlist (lowercase, no dots).
     */
    getAllowedExtensions(): readonly string[] {
        return Array.from(this.allowedExtensions).sort()
    }

    /**
     * Replace the excluded folder names. A path below an enabled root with a
     * folder of one of these names is never indexed, and its subtree is not
     * listed. Like the extension allowlist, changes only affect future
     * operations: rebuild the enabled folders to re-apply.
     */
    setExcludedFolders(names: readonly string[]): void {
        this.excludedFolders = new Set(names.map((n) => n.trim()).filter(Boolean))
    }

    /**
     * Read-only view of the excluded folder names, sorted.
     */
    getExcludedFolders(): readonly string[] {
        return Array.from(this.excludedFolders).sort()
    }

    /** Prefixes currently admitting adapter updates, including active indexing. */
    getEnabledPrefixes(): readonly string[] {
        return Array.from(this.enabledPrefixes)
    }

    getManagedPrefixes(): readonly string[] {
        return Array.from(
            new Set([
                ...this.enabledPrefixes,
                ...this.pendingRemovals,
                ...this.restoredByPrefix.keys()
            ])
        )
    }

    /**
     * True while an enable or disable operation is still running for `rawPath`.
     * The UI uses this to avoid launching duplicate background tasks.
     */
    isBusy(rawPath: string): boolean {
        return this.inFlight.has(normalizeFolderPrefix(rawPath))
    }

    /**
     * List hidden folders (names starting with ".") that sit at the vault root,
     * excluding Obsidian's own config directory.
     */
    async listHiddenRootFolders(): Promise<string[]> {
        const listed = await this.app.vault.adapter.list('/')
        const configDir = normalizePath(this.app.vault.configDir)
        return listed.folders
            .map((p) => p.replace(/^\/+/, ''))
            .filter((name) => name.startsWith('.') && name !== configDir)
            .sort()
    }

    /**
     * True when `rawPath` points to an existing folder at the vault root.
     * Uses `adapter.list('/')` because `adapter.exists`/`stat` apply the
     * built-in hidden-path filter and would report `false` for dot-prefixed
     * names even when they are present on disk.
     */
    async pathExistsOnDisk(rawPath: string): Promise<boolean> {
        const path = normalizeFolderPrefix(rawPath)
        if (path.length === 0) return false
        const rootListing = await this.internalAdapter().list('/')
        const available = rootListing.folders.map(normalizeFolderPrefix)
        return available.includes(path)
    }

    /**
     * Load the persisted metadata snapshot. Invalid input gives an empty one.
     */
    loadMetadataSnapshot(raw: unknown): void {
        this.savedEntries = parseSnapshot(raw)
    }

    /**
     * Put the saved metadata-cache entries of the files below `rawPrefixes`
     * back into Obsidian's file cache. Must run before Obsidian's first
     * `cleanupDeletedCache()` (60 s after startup) so that the parsed
     * metadata of those files is not purged, and before the files are
     * injected so that Obsidian sees an unchanged, already-indexed file.
     *
     * Safe to call more than once: live entries are never overwritten.
     * Returns the number of restored entries.
     */
    restoreMetadata(rawPrefixes: readonly string[]): number {
        const cache = this.metadataCacheInternals()
        if (cache === null || this.savedEntries.size === 0) return 0
        // Before initialize(), Obsidian would drop the entries again.
        if (cache.initialized === false) return 0

        let total = 0
        for (const raw of rawPrefixes) {
            const prefix = normalizeFolderPrefix(raw)
            if (prefix.length === 0) continue
            const restored = restoreEntries(
                cache,
                this.savedEntries,
                (p) =>
                    this.isUnderPrefix(p, prefix) &&
                    !isInExcludedFolder(p, this.excludedFolders) &&
                    !extensionNotAllowed(p, this.allowedExtensions)
            )
            if (restored.size === 0) continue
            const pending = this.restoredByPrefix.get(prefix) ?? new Map<string, FileCacheEntry>()
            for (const [p, e] of restored) pending.set(p, e)
            this.restoredByPrefix.set(prefix, pending)
            total += restored.size
        }
        if (total > 0) log(`Restored ${total} metadata-cache entries`, 'debug')
        return total
    }

    /**
     * Build the snapshot to persist. Folders that are enabled and idle are
     * read from Obsidian's file cache. For the other configured folders
     * (missing on disk, or still being enabled or disabled), the previous
     * entries are kept. Entries of folders that are no longer configured are
     * dropped. Returns null when the metadata cache internals are missing.
     */
    captureMetadataSnapshot(configuredFolders: readonly string[]): MetadataSnapshot | null {
        const cache = this.metadataCacheInternals()
        if (cache === null) return null

        const configured = configuredFolders.map(normalizeFolderPrefix).filter(Boolean)
        const live = configured.filter((p) => this.enabledPrefixes.has(p) && !this.inFlight.has(p))
        const ownerOf = (path: string): string | undefined =>
            configured.find((prefix) => this.isUnderPrefix(path, prefix))

        const next = new Map<string, FileCacheEntry>()
        for (const [path, entry] of this.savedEntries) {
            const owner = ownerOf(path)
            if (owner !== undefined && !live.includes(owner)) next.set(path, entry)
        }
        if (live.length > 0) {
            const fresh = collectEntries(cache, (path) =>
                live.some((prefix) => this.isUnderPrefix(path, prefix))
            )
            for (const [path, entry] of fresh) next.set(path, entry)
        }

        this.savedEntries = next
        return serializeSnapshot(next)
    }

    /**
     * True when `path` is inside a folder that is currently enabled.
     */
    isIndexedPath(path: string): boolean {
        return this.isAnyEnabled(normalizeFolderPrefix(path))
    }

    /**
     * Enable indexing for a set of hidden folders. Any folder already enabled
     * is left untouched. Any folder currently enabled but missing from `paths`
     * is disabled.
     */
    async sync(paths: readonly string[]): Promise<void> {
        const wanted = new Set(paths.map(normalizeFolderPrefix).filter(Boolean))
        const prefixes = new Set([...this.getManagedPrefixes(), ...this.inFlight.keys(), ...wanted])
        await Promise.all(
            Array.from(prefixes, (path) =>
                wanted.has(path) ? this.enablePath(path) : this.disablePath(path)
            )
        )
    }

    enablePath(rawPath: string): Promise<void> {
        return this.queueFolderOperation(rawPath, async (path) => {
            if (this.teardownTask !== null || this.enabledPrefixes.has(path)) return
            if (this.pendingRemovals.has(path)) await this.runDisable(path)
            if (this.teardownTask === null) await this.runEnable(path)
        })
    }

    private async runEnable(path: string): Promise<void> {
        const adapter = this.internalAdapter()
        // A configured folder may be missing on disk — the user could have
        // deleted it externally, or it may not be created yet. Skip silently
        // and leave the config untouched so the folder is picked up again on
        // the next sync (restart, toggle, rescan command) if it reappears.
        if (!(await this.pathExistsOnDisk(path))) {
            this.pruneRestored(path)
            log(`Hidden folder "${path}" does not exist on disk — skipping`, 'debug')
            return
        }
        if (this.teardownTask !== null) return

        this.enabledPrefixes.add(path)
        try {
            this.ensurePatched()
            this.restoreMetadata([path])
            // Both arguments use the same logical root path.
            await adapter.reconcileFolderCreation(path, path)
        } catch (err) {
            log(`Failed to reconcile folder "${path}"`, 'error', err)
            try {
                await this.runDisable(path)
            } catch (cleanupError) {
                throw new AggregateError(
                    [err, cleanupError],
                    `Failed to index and clean up "${path}"`
                )
            }
            throw err
        } finally {
            // The cascade injects files synchronously as it walks, so every
            // file that exists has claimed its entry by now.
            this.pruneRestored(path)
        }

        if (this.teardownTask !== null) return
        try {
            await adapter.watchHiddenRecursive(path)
        } catch (err) {
            log(`Failed to start file watcher for "${path}"`, 'warn', err)
        }

        log(`Enabled hidden folder indexing for "${path}"`, 'debug')
    }

    disablePath(rawPath: string): Promise<void> {
        return this.queueFolderOperation(rawPath, (path) => this.runDisable(path))
    }

    private queueFolderOperation(
        rawPath: string,
        operation: (path: string) => Promise<void>
    ): Promise<void> {
        const path = normalizeFolderPrefix(rawPath)
        if (!path || this.teardownTask !== null) return Promise.resolve()
        const run = (): Promise<void> => operation(path)
        const previous = this.inFlight.get(path) ?? Promise.resolve()
        const task = previous.then(run, run).finally(() => {
            if (this.inFlight.get(path) === task) this.inFlight.delete(path)
        })
        this.inFlight.set(path, task)
        return task
    }

    private async runDisable(path: string): Promise<void> {
        const adapter = this.internalAdapter()

        if (!this.enabledPrefixes.delete(path) && !this.pendingRemovals.has(path)) {
            this.pruneRestored(path)
            return
        }
        this.pendingRemovals.add(path)
        const pending = Array.from(this.reconciliations)
            .filter(([, entry]) => this.isUnderPrefix(entry, path))
            .map(([task]) => task)
        await Promise.allSettled(pending)

        const failures: unknown[] = []
        const watchers = adapter.watchers ?? {}
        for (const key of Object.keys(watchers)) {
            if (this.isUnderPrefix(key, path)) {
                try {
                    if (!adapter.stopWatchPath) throw new Error('Adapter cannot stop the watcher')
                    adapter.stopWatchPath(key)
                } catch (err) {
                    failures.push(err)
                    log(`Failed to stop watcher for "${key}"`, 'warn', err)
                }
            }
        }

        // Remove entries from the vault cache (bottom-up so parents are emptied
        // before being deleted). Yield to the event loop every chunk so the UI
        // stays responsive for large trees.
        let toRemove: TAbstractFile[] = []
        try {
            toRemove = this.app.vault
                .getAllLoadedFiles()
                .filter((f) => this.isUnderPrefix(f.path, path))
                .sort((a, b) => b.path.length - a.path.length)
        } catch (err) {
            failures.push(err)
        }

        const chunkSize = 250
        for (let i = 0; i < toRemove.length; i++) {
            const file = toRemove[i]
            if (!file) continue
            try {
                adapter.trigger('raw', file.path)
                await adapter.reconcileDeletion(file.path, file.path, true)
            } catch (err) {
                failures.push(err)
                log(`Failed to remove "${file.path}" from vault`, 'warn', err)
            }
            if ((i + 1) % chunkSize === 0) {
                await yieldToEventLoop()
            }
        }

        if (this.teardownTask === null && this.enabledPrefixes.size === 0) {
            this.restorePatches()
        }

        if (failures.length) throw new AggregateError(failures, `Failed to clean up "${path}"`)
        this.pruneRestored(path)
        this.pendingRemovals.delete(path)
        log(`Disabled hidden folder indexing for "${path}"`, 'debug')
    }

    /**
     * Remove all patches and all injected entries. Safe to call on unload.
     */
    teardown(): Promise<void> {
        // Mark teardown before its first await so callbacks cannot admit new work.
        this.teardownTask ??= Promise.resolve().then(async () => {
            await Promise.allSettled(this.inFlight.values())
            await Promise.allSettled(this.reconciliations.keys())
            const failures: unknown[] = []
            try {
                for (const path of this.getManagedPrefixes()) {
                    try {
                        await this.runDisable(path)
                    } catch (err) {
                        failures.push(err)
                    }
                }
            } finally {
                this.restorePatches()
            }
            if (failures.length) throw new AggregateError(failures, 'Hidden folder cleanup failed')
        })
        return this.teardownTask
    }

    /**
     * Remove the restored entries below `prefix` that no injected file
     * claimed (file deleted on disk, or filtered out by the settings).
     */
    private pruneRestored(prefix: string): void {
        const restored = this.restoredByPrefix.get(prefix)
        if (!restored) return
        const cache = this.metadataCacheInternals()
        if (cache !== null) {
            const removed = pruneUnclaimed(
                cache,
                restored,
                (p) => this.app.vault.getAbstractFileByPath(p) !== null
            )
            if (removed > 0) log(`Dropped ${removed} unclaimed metadata-cache entries`, 'debug')
        }
        this.restoredByPrefix.delete(prefix)
    }

    private metadataCacheInternals(): InternalMetadataCache | null {
        const cache: unknown = this.app.metadataCache
        return isUsableMetadataCache(cache) ? cache : null
    }

    private ensurePatched(): void {
        if (this.patches !== null) return

        const adapter = this.internalAdapter()
        const originalListRecursiveChild = adapter.listRecursiveChild
        const originalReconcileFile = adapter.reconcileFile
        const listRecursiveChild: ListRecursiveChildFn = async (parent, name) => {
            const combined = parent === '' ? name : `${parent}/${name}`
            const normalized = normalizeFolderPrefix(combined)
            if (!this.acceptsReconciliation(normalized)) {
                return originalListRecursiveChild.call(adapter, parent, name)
            }
            // An excluded folder is never reconciled, so its subtree is never listed.
            if (isInExcludedFolder(normalized, this.excludedFolders)) {
                return
            }
            await this.reconcileEntry(adapter, normalized, normalized, true)
        }

        const reconcileFile: ReconcileFn = async (e, t, silent) => {
            const path = t === undefined && typeof e === 'string' ? logicalAdapterPath(e) : t
            if (!this.acceptsReconciliation(path)) {
                return originalReconcileFile.call(adapter, e, t, silent)
            }
            // Watcher events from inside an excluded folder (a package install) are dropped.
            if (isInExcludedFolder(path, this.excludedFolders)) {
                return
            }
            await this.reconcileEntry(adapter, e, path, silent ?? true)
        }

        this.patches = {
            originalListRecursiveChild,
            originalReconcileFile,
            listRecursiveChild,
            reconcileFile
        }
        adapter.listRecursiveChild = listRecursiveChild
        adapter.reconcileFile = reconcileFile
    }

    private restorePatches(): void {
        if (this.patches === null) return
        const adapter = this.internalAdapter()
        if (adapter.listRecursiveChild === this.patches.listRecursiveChild) {
            adapter.listRecursiveChild = this.patches.originalListRecursiveChild
        }
        if (adapter.reconcileFile === this.patches.reconcileFile) {
            adapter.reconcileFile = this.patches.originalReconcileFile
        }
        this.patches = null
    }

    private acceptsReconciliation(path: string | undefined): path is string {
        return typeof path === 'string' && this.teardownTask === null && this.isAnyEnabled(path)
    }

    private async reconcileEntry(
        adapter: InternalAdapter,
        fullPath: string,
        path: string,
        silent: boolean
    ): Promise<void> {
        const task = this.runReconciliation(adapter, fullPath, path, silent)
        this.reconciliations.set(task, path)
        try {
            await task
        } finally {
            this.reconciliations.delete(task)
        }
    }

    private async runReconciliation(
        adapter: InternalAdapter,
        fullPath: string,
        path: string,
        silent: boolean
    ): Promise<void> {
        try {
            if (extensionNotAllowed(path, this.allowedExtensions)) {
                // Only a directory can pass when its own name is outside the file allowlist.
                const entry = await stat(adapter.getFullRealPath(path))
                if (!this.acceptsReconciliation(path)) return
                if (!entry.isDirectory()) {
                    await this.removeIndexedEntry(adapter, fullPath, path, silent)
                    return
                }
            }

            adapter.trigger('raw', path)
            await adapter.reconcileFileInternal(fullPath, path)
        } catch (err) {
            if (hasFsENOENT(err)) {
                if (this.acceptsReconciliation(path)) {
                    await this.removeIndexedEntry(adapter, fullPath, path, silent)
                }
            } else {
                log(`Failed to reconcile "${path}"`, 'warn', err)
            }
        }
    }

    private async removeIndexedEntry(
        adapter: InternalAdapter,
        fullPath: string,
        path: string,
        silent: boolean
    ): Promise<void> {
        try {
            const preservedCase = logicalAdapterPath(fullPath)
            const vault = this.app.vault
            const indexed =
                (adapter.files != null && Object.hasOwn(adapter.files, path)) ||
                vault.getAbstractFileByPath(path) != null ||
                (preservedCase !== undefined &&
                    preservedCase !== path &&
                    vault.getAbstractFileByPath(preservedCase) != null)
            if (indexed) await adapter.reconcileDeletion(fullPath, path, silent)
        } catch (err) {
            log(`Failed to remove "${path}" from the index`, 'warn', err)
        }
    }

    private isAnyEnabled(path: string): boolean {
        for (const prefix of this.enabledPrefixes) {
            if (this.isUnderPrefix(path, prefix)) return true
        }
        return false
    }

    private isUnderPrefix(path: string, prefix: string): boolean {
        if (path === prefix) return true
        return path.startsWith(`${prefix}/`)
    }

    private internalAdapter(): InternalAdapter {
        return this.app.vault.adapter as unknown as InternalAdapter
    }
}
