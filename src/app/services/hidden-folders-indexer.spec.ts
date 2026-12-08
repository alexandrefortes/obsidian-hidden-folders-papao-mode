import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { App } from 'obsidian'
import { HiddenFoldersIndexer } from './hidden-folders-indexer'

interface FakeAdapter {
    list: (path: string) => Promise<{ files: string[]; folders: string[] }>
}

interface FakeApp {
    vault: {
        adapter: FakeAdapter
        configDir: string
        getAllLoadedFiles: () => []
    }
}

const DEFAULT_CONFIG_DIR = `.${'obsidian'}`

const makeApp = (folders: string[], configDir = DEFAULT_CONFIG_DIR): FakeApp => ({
    vault: {
        adapter: {
            list: () => Promise.resolve({ files: [], folders })
        },
        configDir,
        getAllLoadedFiles: () => []
    }
})

describe('HiddenFoldersIndexer', () => {
    let indexer: HiddenFoldersIndexer

    beforeEach(() => {
        indexer = new HiddenFoldersIndexer(makeApp([]) as unknown as App)
    })

    describe('excluded folders', () => {
        test('is empty by default (nothing skipped)', () => {
            expect(indexer.getExcludedFolders()).toEqual([])
        })

        test('setExcludedFolders trims, drops empty entries and replaces the list', () => {
            indexer.setExcludedFolders([' node_modules ', '', '.git'])
            expect(indexer.getExcludedFolders()).toEqual(['.git', 'node_modules'])
            indexer.setExcludedFolders(['dist'])
            expect(indexer.getExcludedFolders()).toEqual(['dist'])
        })
    })

    describe('extension allowlist', () => {
        test('is empty before settings are applied', () => {
            expect(indexer.getAllowedExtensions()).toEqual([])
        })

        test('setAllowedExtensions normalizes input', () => {
            indexer.setAllowedExtensions(['.MD', 'Canvas ', '  base', '.PDF'])
            expect(indexer.getAllowedExtensions()).toEqual(['base', 'canvas', 'md', 'pdf'])
        })

        test('setAllowedExtensions drops empty entries', () => {
            indexer.setAllowedExtensions(['md', '', '  ', '.'])
            expect(indexer.getAllowedExtensions()).toEqual(['md'])
        })

        test('setAllowedExtensions deduplicates', () => {
            indexer.setAllowedExtensions(['md', 'MD', '.md', 'canvas'])
            expect(indexer.getAllowedExtensions()).toEqual(['canvas', 'md'])
        })

        test('setAllowedExtensions can be called multiple times and replaces the list', () => {
            indexer.setAllowedExtensions(['md'])
            indexer.setAllowedExtensions(['canvas', 'base'])
            expect(indexer.getAllowedExtensions()).toEqual(['base', 'canvas'])
        })
    })

    describe('enabled prefixes', () => {
        test('starts empty', () => {
            expect(indexer.getEnabledPrefixes()).toEqual([])
        })

        test('isBusy returns false for any path when idle', () => {
            expect(indexer.isBusy('.claude')).toBe(false)
            expect(indexer.isBusy('.github')).toBe(false)
        })
    })

    describe('enablePath with missing folder', () => {
        test('resolves silently without throwing', async () => {
            const app = makeApp(['/.claude']) as unknown as App
            const idx = new HiddenFoldersIndexer(app)
            await idx.enablePath('.missing')
            expect(idx.getEnabledPrefixes()).toEqual([])
        })

        test('does not patch the adapter when the folder is missing', async () => {
            const app = makeApp([]) as unknown as App
            const idx = new HiddenFoldersIndexer(app)
            await idx.enablePath('.missing')
            const adapter = app.vault.adapter as unknown as { listRecursiveChild?: unknown }
            expect(adapter.listRecursiveChild).toBeUndefined()
        })

        test('is idempotent when called repeatedly for a missing folder', async () => {
            const app = makeApp([]) as unknown as App
            const idx = new HiddenFoldersIndexer(app)
            await idx.enablePath('.missing')
            await idx.enablePath('.missing')
            expect(idx.getEnabledPrefixes()).toEqual([])
        })
    })

    describe('pathExistsOnDisk', () => {
        test('returns true when the folder is at the vault root', async () => {
            const app = makeApp(['/.claude', '/.github']) as unknown as App
            const idx = new HiddenFoldersIndexer(app)
            expect(await idx.pathExistsOnDisk('.claude')).toBe(true)
            expect(await idx.pathExistsOnDisk('/.claude')).toBe(true)
        })

        test('returns false when the folder is not on disk', async () => {
            const app = makeApp(['/.claude']) as unknown as App
            const idx = new HiddenFoldersIndexer(app)
            expect(await idx.pathExistsOnDisk('.missing')).toBe(false)
        })

        test('returns false for an empty path', async () => {
            const app = makeApp(['/.claude']) as unknown as App
            const idx = new HiddenFoldersIndexer(app)
            expect(await idx.pathExistsOnDisk('')).toBe(false)
            expect(await idx.pathExistsOnDisk('/')).toBe(false)
        })
    })

    describe('listHiddenRootFolders', () => {
        test('returns only folders that start with a dot', async () => {
            const app = makeApp(['/.claude', '/.github', '/Projects', '/Archive']) as unknown as App
            const idx = new HiddenFoldersIndexer(app)
            expect(await idx.listHiddenRootFolders()).toEqual(['.claude', '.github'])
        })

        test('excludes the Obsidian config directory', async () => {
            const app = makeApp([
                '/.claude',
                `/${DEFAULT_CONFIG_DIR}`,
                '/.github'
            ]) as unknown as App
            const idx = new HiddenFoldersIndexer(app)
            expect(await idx.listHiddenRootFolders()).toEqual(['.claude', '.github'])
        })

        test('returns entries sorted alphabetically', async () => {
            const app = makeApp(['/.zeta', '/.alpha', '/.mu']) as unknown as App
            const idx = new HiddenFoldersIndexer(app)
            expect(await idx.listHiddenRootFolders()).toEqual(['.alpha', '.mu', '.zeta'])
        })

        test('normalises leading slashes in folder names', async () => {
            const app = makeApp(['///.claude', '.github']) as unknown as App
            const idx = new HiddenFoldersIndexer(app)
            expect(await idx.listHiddenRootFolders()).toEqual(['.claude', '.github'])
        })

        test('honours a custom configDir', async () => {
            const app = makeApp(['/.claude', '/.custom-config'], '.custom-config') as unknown as App
            const idx = new HiddenFoldersIndexer(app)
            expect(await idx.listHiddenRootFolders()).toEqual(['.claude'])
        })
    })
})

function makeAdapterApp(root = '', folders = ['.agents']) {
    const indexed = new Set<string>()
    const watchers: Record<string, boolean> = {}
    const adapter = {
        files: {} as Record<string, unknown> | undefined,
        list: mock(() => Promise.resolve({ files: [] as string[], folders })),
        listRecursiveChild: mock((_parent: string, _name: string) => Promise.resolve()),
        reconcileFile: mock((_fullPath: string, _path?: string) => Promise.resolve()),
        reconcileFolderCreation: mock((_fullPath: string, path: string) => {
            indexed.add(path)
            return Promise.resolve()
        }),
        reconcileFileInternal: mock((_fullPath: string, path: string) => {
            indexed.add(path)
            return Promise.resolve()
        }),
        reconcileDeletion: mock((_fullPath: string, path: string) => {
            indexed.delete(path)
            return Promise.resolve()
        }),
        watchHiddenRecursive: mock((path: string) => {
            watchers[path] = true
            return Promise.resolve()
        }),
        stopWatchPath: mock((path: string) => {
            delete watchers[path]
        }),
        trigger: mock(() => {}),
        getFullRealPath: (path: string) => join(root, path),
        watchers
    }
    const app = {
        vault: {
            adapter,
            configDir: DEFAULT_CONFIG_DIR,
            getAllLoadedFiles: () => Array.from(indexed, (path) => ({ path })),
            getAbstractFileByPath: (path: string) => (indexed.has(path) ? { path } : null)
        }
    }
    return { adapter, indexed, indexer: new HiddenFoldersIndexer(app as unknown as App) }
}

describe('file admission and teardown', () => {
    test('both adapter entry points admit allowed notes and traverse directories', async () => {
        const root = await mkdtemp(join(tmpdir(), 'hfa-filter-'))
        const { adapter, indexed, indexer } = makeAdapterApp(root)
        try {
            await mkdir(join(root, '.agents', 'skills'), { recursive: true })
            await writeFile(join(root, '.agents', 'README'), 'ordinary fixture')
            await writeFile(join(root, '.agents', '.notes'), 'ordinary fixture')
            await writeFile(join(root, '.agents', 'skills', 'SKILL.MD'), 'ordinary fixture')
            indexer.setAllowedExtensions(['md'])
            await indexer.enablePath('.agents')

            await adapter.listRecursiveChild('.agents', 'skills')
            await adapter.listRecursiveChild('.agents', 'README')
            await adapter.reconcileFile('.agents/.notes', '.agents/.notes')
            await adapter.reconcileFile('.agents/skills/SKILL.MD', '.agents/skills/SKILL.MD')

            expect(indexed).toEqual(
                new Set(['.agents', '.agents/skills', '.agents/skills/SKILL.MD'])
            )
            expect(adapter.trigger).toHaveBeenCalledTimes(2)
        } finally {
            await indexer.teardown()
            await rm(root, { recursive: true, force: true })
        }
    })

    test('teardown waits for watcher setup and closes the resulting watcher', async () => {
        const { adapter, indexed, indexer } = makeAdapterApp()
        const started = Promise.withResolvers<void>()
        const resume = Promise.withResolvers<void>()
        adapter.watchHiddenRecursive.mockImplementationOnce(async (path) => {
            started.resolve()
            await resume.promise
            adapter.watchers[path] = true
        })

        const activation = indexer.enablePath('.agents')
        await started.promise
        const cleanup = indexer.teardown()
        resume.resolve()
        await Promise.all([activation, cleanup])
        await indexer.enablePath('.agents')

        expect(indexed.size).toBe(0)
        expect(adapter.watchers).toEqual({})
        expect(adapter.stopWatchPath).toHaveBeenCalledWith('.agents')
        expect(adapter.watchHiddenRecursive).toHaveBeenCalledTimes(1)
    })

    test('teardown waits for an adapter update already in progress before clearing the index', async () => {
        const { adapter, indexed, indexer } = makeAdapterApp()
        const started = Promise.withResolvers<void>()
        const resume = Promise.withResolvers<void>()
        adapter.reconcileFileInternal.mockImplementationOnce(async (_fullPath, path) => {
            started.resolve()
            await resume.promise
            indexed.add(path)
        })
        await indexer.enablePath('.agents')
        const update = adapter.reconcileFile('.agents/skill.md', '.agents/skill.md')
        await started.promise
        const cleanup = indexer.teardown()
        resume.resolve()
        await Promise.all([update, cleanup])

        expect(indexed.size).toBe(0)
        expect(adapter.reconcileDeletion).toHaveBeenCalledWith(
            '.agents/skill.md',
            '.agents/skill.md',
            true
        )
    })

    test('a disable queued during folder discovery runs after activation', async () => {
        const { adapter, indexed, indexer } = makeAdapterApp()
        const discovery = Promise.withResolvers<{ files: string[]; folders: string[] }>()
        adapter.list.mockImplementationOnce(() => discovery.promise)
        const activation = indexer.enablePath('.agents')
        await Promise.resolve()
        const removal = indexer.disablePath('.agents')
        discovery.resolve({ files: [], folders: ['.agents'] })
        await Promise.all([activation, removal])
        expect(adapter.list).toHaveBeenCalledTimes(1)
        expect(indexed.size).toBe(0)
        expect(adapter.watchers).toEqual({})
    })

    test('an activation queued during removal runs after the index is cleared', async () => {
        const { adapter, indexed, indexer } = makeAdapterApp()
        await indexer.enablePath('.agents')
        const started = Promise.withResolvers<void>()
        const resume = Promise.withResolvers<void>()
        adapter.reconcileDeletion.mockImplementationOnce(async (_fullPath, path) => {
            started.resolve()
            await resume.promise
            indexed.delete(path)
        })
        const removal = indexer.disablePath('.agents')
        await started.promise
        const activation = indexer.enablePath('.agents')
        resume.resolve()
        await Promise.all([removal, activation])
        expect(indexed).toEqual(new Set(['.agents']))
        expect(adapter.watchers).toEqual({ '.agents': true })
        await indexer.teardown()
    })

    test('a later sync can cancel every folder in an earlier sync', async () => {
        const folders = ['.agents', '.notes']
        const { adapter, indexed, indexer } = makeAdapterApp('', folders)
        const discovery = Promise.withResolvers<{ files: string[]; folders: string[] }>()
        adapter.list.mockImplementationOnce(() => discovery.promise)
        const initial = indexer.sync(folders)
        await Promise.resolve()

        const latest = indexer.sync([])
        discovery.resolve({ files: [], folders })
        await Promise.all([initial, latest])

        expect(indexed.size).toBe(0)
        expect(adapter.watchers).toEqual({})
    })

    test('teardown tries each prefix even if one watcher fails to stop', async () => {
        const { adapter, indexed, indexer } = makeAdapterApp('', ['.agents', '.notes'])
        await indexer.enablePath('.agents')
        await indexer.enablePath('.notes')
        adapter.stopWatchPath.mockImplementationOnce(() => {
            throw new Error('test watcher failure')
        })
        const closing = indexer.teardown()
        await indexer.disablePath('.notes')
        const failure = await closing.catch((error: unknown) => error)
        expect(failure).toBeInstanceOf(AggregateError)
        expect((failure as AggregateError).message).toBe('Hidden folder cleanup failed')
        expect(adapter.stopWatchPath.mock.calls).toEqual([['.agents'], ['.notes']])
        expect(indexed.size).toBe(0)
    })

    test('the original adapter handles absent paths and teardown preserves a foreign wrapper', async () => {
        const { adapter, indexer } = makeAdapterApp()
        const original = adapter.reconcileFile
        const originalList = adapter.listRecursiveChild
        await indexer.enablePath('.agents')
        await adapter.reconcileFile('notes.md')
        expect(original).toHaveBeenCalledWith('notes.md', undefined, undefined)
        await adapter.reconcileFile('.agents/notes.md')
        expect(adapter.reconcileFileInternal).toHaveBeenCalledWith(
            '.agents/notes.md',
            '.agents/notes.md'
        )
        await adapter.reconcileFile('C:/vault/.agents/notes.md')
        expect(original).toHaveBeenCalledWith('C:/vault/.agents/notes.md', undefined, undefined)

        const foreignWrapper = mock(() => Promise.resolve())
        adapter.reconcileFile = foreignWrapper
        await indexer.teardown()
        expect(adapter.reconcileFile).toBe(foreignWrapper)
        expect(adapter.listRecursiveChild).toBe(originalList)
    })

    test('a missing path is removed only if the adapter or vault had indexed it', async () => {
        const root = await mkdtemp(join(tmpdir(), 'hfa-deletion-'))
        const { adapter, indexed, indexer } = makeAdapterApp(root)
        try {
            adapter.files = undefined
            await indexer.enablePath('.agents')
            await adapter.reconcileFile('.agents/missing', '.agents/missing')
            expect(adapter.reconcileDeletion).not.toHaveBeenCalled()

            indexed.add('.agents/Uppercase')
            adapter.reconcileDeletion.mockImplementationOnce(() =>
                Promise.reject(new Error('temporary test deletion failure'))
            )
            await adapter.reconcileFile('.agents/Uppercase', '.agents/uppercase')
            expect(adapter.reconcileDeletion).toHaveBeenCalledWith(
                '.agents/Uppercase',
                '.agents/uppercase',
                true
            )
            indexed.add('.agents/stale')
            await adapter.reconcileFile('.agents/stale', '.agents/stale')
            expect(adapter.reconcileDeletion).toHaveBeenCalledWith(
                '.agents/stale',
                '.agents/stale',
                true
            )
        } finally {
            await indexer.teardown()
            await rmdir(root)
        }
    })
})

describe('HiddenFoldersIndexer metadata snapshot', () => {
    interface Entry {
        mtime: number
        size: number
        hash: string
    }

    /**
     * Fake app whose adapter "injects" `onDisk` files when the folder is
     * reconciled, the way Obsidian's cascade does.
     */
    const makeIndexingApp = (onDisk: string[], cachedHashes: string[]) => {
        const vaultFiles = new Set<string>()
        const metadataCache = {
            initialized: true,
            fileCache: {} as Record<string, Entry>,
            metadataCache: Object.fromEntries(cachedHashes.map((h) => [h, {}])) as Record<
                string,
                unknown
            >
        }
        const adapter = {
            list: () => Promise.resolve({ files: [], folders: ['/.claude'] }),
            listRecursiveChild: () => Promise.resolve(),
            reconcileFile: () => Promise.resolve(),
            reconcileFolderCreation: (path: string) => {
                // Obsidian looks up the file cache while it injects each file.
                seenAtInjection = onDisk.map((p) => [p, metadataCache.fileCache[p]?.hash ?? null])
                for (const p of onDisk) if (p.startsWith(`${path}/`)) vaultFiles.add(p)
                return Promise.resolve()
            },
            watchHiddenRecursive: () => Promise.resolve(),
            watchers: {}
        }
        let seenAtInjection: [string, string | null][] = []
        const app = {
            vault: {
                adapter,
                configDir: DEFAULT_CONFIG_DIR,
                getAllLoadedFiles: () => [],
                getAbstractFileByPath: (p: string) => (vaultFiles.has(p) ? { path: p } : null)
            },
            metadataCache
        }
        return { app, metadataCache, injectedHashes: () => seenAtInjection }
    }

    const snapshotOf = (entries: [string, number, number, string][]) => ({ version: 1, entries })

    test('restored entries are in place when the files are injected', async () => {
        const { app, injectedHashes } = makeIndexingApp(['.claude/a.md', '.claude/b.md'], ['ha'])
        const idx = new HiddenFoldersIndexer(app as unknown as App)
        idx.loadMetadataSnapshot(
            snapshotOf([
                ['.claude/a.md', 1, 1, 'ha'],
                ['.claude/b.md', 1, 1, 'purged']
            ])
        )

        expect(idx.restoreMetadata(['.claude'])).toBe(1)
        await idx.enablePath('.claude')

        expect(injectedHashes()).toEqual([
            ['.claude/a.md', 'ha'],
            ['.claude/b.md', null]
        ])
    })

    test('entries of files that were not injected are pruned after enable', async () => {
        const { app, metadataCache } = makeIndexingApp(['.claude/a.md'], ['ha', 'hgone'])
        const idx = new HiddenFoldersIndexer(app as unknown as App)
        idx.loadMetadataSnapshot(
            snapshotOf([
                ['.claude/a.md', 1, 1, 'ha'],
                ['.claude/deleted.md', 1, 1, 'hgone']
            ])
        )
        idx.restoreMetadata(['.claude'])
        expect(metadataCache.fileCache['.claude/deleted.md']).toBeDefined()

        await idx.enablePath('.claude')

        expect(metadataCache.fileCache['.claude/a.md']).toBeDefined()
        expect(metadataCache.fileCache['.claude/deleted.md']).toBeUndefined()
    })

    test('restores nothing before the metadata cache is initialized', () => {
        const { app, metadataCache } = makeIndexingApp([], ['ha'])
        metadataCache.initialized = false
        const idx = new HiddenFoldersIndexer(app as unknown as App)
        idx.loadMetadataSnapshot(snapshotOf([['.claude/a.md', 1, 1, 'ha']]))
        expect(idx.restoreMetadata(['.claude'])).toBe(0)
    })

    test('only restores snapshot paths that match the current filters', () => {
        const { app, metadataCache } = makeIndexingApp([], ['ha', 'hb', 'hc'])
        const idx = new HiddenFoldersIndexer(app as unknown as App)
        idx.setAllowedExtensions(['md'])
        idx.setExcludedFolders(['private'])
        idx.loadMetadataSnapshot(
            snapshotOf([
                ['.claude/a.md', 1, 1, 'ha'],
                ['.claude/README', 1, 1, 'hb'],
                ['.claude/private/b.md', 1, 1, 'hc']
            ])
        )
        expect(idx.restoreMetadata(['.claude'])).toBe(1)
        expect(Object.keys(metadataCache.fileCache)).toEqual(['.claude/a.md'])
    })

    test('capture reads live folders and keeps the saved entries of the others', async () => {
        const { app, metadataCache } = makeIndexingApp(['.claude/a.md'], [])
        const idx = new HiddenFoldersIndexer(app as unknown as App)
        idx.loadMetadataSnapshot(
            snapshotOf([
                ['.claude/old.md', 1, 1, 'hold'],
                ['.agents/x.md', 1, 1, 'hx'],
                ['.unconfigured/y.md', 1, 1, 'hy']
            ])
        )
        await idx.enablePath('.claude')
        metadataCache.fileCache['.claude/a.md'] = { mtime: 5, size: 6, hash: 'ha' }
        metadataCache.fileCache['Notes/n.md'] = { mtime: 1, size: 1, hash: 'hn' }

        const snapshot = idx.captureMetadataSnapshot(['.claude', '.agents'])

        expect(snapshot?.entries).toEqual([
            ['.agents/x.md', 1, 1, 'hx'],
            ['.claude/a.md', 5, 6, 'ha']
        ])
    })

    test('capture returns null when the metadata cache internals are missing', () => {
        const idx = new HiddenFoldersIndexer(makeApp([]) as unknown as App)
        expect(idx.captureMetadataSnapshot(['.claude'])).toBeNull()
    })

    test('isIndexedPath is true only below enabled folders', async () => {
        const { app } = makeIndexingApp([], [])
        const idx = new HiddenFoldersIndexer(app as unknown as App)
        expect(idx.isIndexedPath('.claude/a.md')).toBe(false)
        await idx.enablePath('.claude')
        expect(idx.isIndexedPath('.claude/a.md')).toBe(true)
        expect(idx.isIndexedPath('.claudette/a.md')).toBe(false)
    })
})
